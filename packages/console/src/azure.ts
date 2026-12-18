/**
 * The azure section (§15.4): credits, spend, budgets, and one card per
 * machine — including machines that do not exist yet. A `planned` entry in
 * the private `config/console.yaml` renders as "proposed" with its estimate;
 * the moment a VM appears in that entry's resource group the same card
 * switches to live state, hours and cost, with no code or config change.
 *
 * Everything is read-only ARM: the VM's managed identity (IMDS), falling
 * back to the az CLI on a dev laptop. Reader on the subscription covers
 * machines, budgets and costs; the credit balance lives at billing scope and
 * needs its own "Billing profile reader" grant — without it that one tile
 * says so and the rest of the section is unaffected.
 *
 * Three facts that are not obvious from the code:
 *  - Cost Management lags (hours to a day) and throttles hard, so its two
 *    queries cache for 4 h and run one after the other, budgets and credit
 *    cache for 30 min, power state for 2, and a failed refetch keeps the
 *    last good value rather than blanking the card.
 *  - A rejected Cost Management request still counts against its quota, so
 *    a 429 is waited out (five minutes, doubling to two hours, never less
 *    than Azure asks) instead of retried: a quick retry prolongs the
 *    throttle it is waiting for.
 *  - Days in cost data are UTC days; the pace skips today and yesterday
 *    because both can still be filling in.
 *  - Budgets and costs are in the billing currency, the credit lot in USD.
 */

import type { AzureConfig, PlannedMachine, ServiceEntry } from "./config.ts";
import { esc } from "./html.ts";

type Grade = "ok" | "warn" | "bad";

const ARM = "https://management.azure.com";
const DAY_MS = 86_400_000;
const HOURS_PER_MONTH = 730;
const DAYS_PER_MONTH = HOURS_PER_MONTH / 24;

// ── data ─────────────────────────────────────────────────────────────────

export interface Machine {
  name: string;
  group: string;
  size: string;
  region: string;
  /** PowerState suffix: running | deallocated | stopped | … | "?" */
  state: string;
  /** Pay-as-you-go hourly rate in CAD; null when the price lookup failed. */
  hourly: number | null;
}

export interface Budget {
  name: string;
  amount: number;
  grain: string;
  spent: number;
  /** Names of the action groups it fires — non-empty means it *does* something. */
  fires: string[];
}

export interface ResourceCost {
  group: string;
  /** Last path segment of the resource id. */
  resource: string;
  category: string;
  unit: string;
  cost: number;
  quantity: number;
}

export interface DayCost {
  /** YYYY-MM-DD, UTC */
  day: string;
  group: string;
  cost: number;
}

export interface Credit {
  balance: number;
  original: number;
  currency: string;
  /** YYYY-MM-DD */
  expires: string | null;
  /** Billing currency per unit of credit currency. */
  fx: number | null;
}

/** One independently degradable slice: a value, why it is missing, or both (stale). */
export interface Part<T> {
  value?: T;
  error?: string;
}

export interface AzureSnapshot {
  machines: Part<Machine[]>;
  budgets: Part<Budget[]>;
  resources: Part<ResourceCost[]>;
  days: Part<DayCost[]>;
  credit: Part<Credit>;
  /** Hourly CAD rate per planned machine name. */
  plannedRates: Record<string, number | null>;
}

// ── ARM access ───────────────────────────────────────────────────────────

/** IMDS on the VM (managed identity), else the az CLI on a dev laptop. */
async function armToken(): Promise<{ token: string; via: string } | null> {
  try {
    const res = await fetch(
      "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F",
      { headers: { Metadata: "true" }, signal: AbortSignal.timeout(3000) },
    );
    if (res.ok) {
      const token = ((await res.json()) as { access_token?: string }).access_token;
      if (token) return { token, via: "managed identity" };
    }
  } catch {}
  try {
    const az = Bun.spawnSync([
      "az",
      "account",
      "get-access-token",
      "--resource",
      "https://management.azure.com",
      "--query",
      "accessToken",
      "-o",
      "tsv",
    ]);
    const token = az.exitCode === 0 ? az.stdout.toString().trim() : "";
    if (token) return { token, via: "az cli" };
  } catch {}
  return null;
}

/** Azure said "not now"; carries how long its headers asked us to stay away. */
export class Throttled extends Error {
  constructor(readonly retryAfterMs: number) {
    super("throttled by Azure (429)");
  }
}

/** The longest wait any header of a 429 asks for, in ms; 0 when none says.
 *  Cost Management sends one `x-ms-ratelimit-…-retry-after` per exhausted
 *  quota (qpu, entity, tenant, clienttype) rather than the standard header. */
export function retryAfterMs(headers: Headers): number {
  let seconds = 0;
  headers.forEach((value, name) => {
    if (name === "retry-after" || /^x-ms-ratelimit-.+-retry-after$/.test(name)) {
      const n = Number(value);
      if (Number.isFinite(n)) seconds = Math.max(seconds, n);
    }
  });
  return seconds * 1000;
}

async function arm<T>(token: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${ARM}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`no access (${res.status})`);
  if (res.status === 429) throw new Throttled(retryAfterMs(res.headers));
  if (!res.ok) throw new Error(`ARM ${res.status} on ${path.split("?")[0]?.split("/").pop()}`);
  return (await res.json()) as T;
}

// ── fetchers ─────────────────────────────────────────────────────────────

const TTL = {
  machines: 2 * 60_000,
  /** Budgets and credit: the Consumption API, which is not the throttled one. */
  costs: 30 * 60_000,
  /** Cost Management queries. Its data moves a few times a day at most. */
  query: 4 * 3_600_000,
  rates: 6 * 3_600_000,
  retry: 30_000,
};

/** After a 429: wait this long, doubling per throttle in a row up to the cap. */
const BACKOFF = { floor: 5 * 60_000, cap: 2 * 3_600_000 };
/** A manual refresh refetches a Cost Management query no younger than this. */
const FORCE_FLOOR = 15 * 60_000;

/** A quota shared by several parts: one 429 closes it for all of them, so
 *  the second query is not sent into a throttle the first just found. */
interface Gate {
  until: number;
  fails: number;
  error: string;
}
const costGate: Gate = { until: 0, fails: 0, error: "" };

/** How long to leave a throttled quota alone after its nth 429 in a row. */
export function throttleDelay(retryAfter: number, fails: number): number {
  return Math.max(retryAfter, Math.min(BACKOFF.cap, BACKOFF.floor * 2 ** (fails - 1)));
}

const cache = new Map<string, { at: number; ttl: number; hold: number; part: Part<unknown> }>();

/** Manual dashboard refresh (§15.4). Marks stale rather than dropping, so a
 *  throttled refetch still has the last good value to fall back on. A Cost
 *  Management part still on hold stays as it is: the button never spends
 *  that quota faster than FORCE_FLOOR, nor at all during a throttle. */
export function clearAzureCache(): void {
  const now = Date.now();
  for (const hit of cache.values()) if (now >= hit.hold) hit.at = 0;
}

/** Tests only: forget every cached part and reopen the gate. */
export function resetAzureCache(): void {
  cache.clear();
  Object.assign(costGate, { until: 0, fails: 0, error: "" });
}

async function part<T>(
  key: string,
  ttl: number,
  make: () => Promise<T>,
  gate?: Gate,
): Promise<Part<T>> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.part as Part<T>;
  const last = hit?.part.value as T | undefined;
  const stale = (error: string): Part<T> =>
    last === undefined ? { error } : { value: last, error };
  // Azure asked for quiet on this quota: answer from memory, send nothing.
  if (gate && Date.now() < gate.until) return stale(gate.error);
  let next: Part<T>;
  let wait = ttl;
  try {
    next = { value: await make() };
    if (gate) gate.fails = 0;
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 120);
    next = stale(error);
    wait = TTL.retry;
    if (e instanceof Throttled) {
      if (gate) gate.fails += 1;
      wait = throttleDelay(e.retryAfterMs, gate?.fails ?? 1);
      if (gate) Object.assign(gate, { until: Date.now() + wait, error });
    }
  }
  const at = Date.now();
  const hold = gate ? at + (next.error ? wait : FORCE_FLOOR) : 0;
  cache.set(key, { at, ttl: wait, hold, part: next });
  return next;
}

/** Public retail price (no auth), Linux pay-as-you-go, CAD per hour. */
async function hourlyRate(size: string, region: string): Promise<number | null> {
  const found = await part(`rate:${size}/${region}`, TTL.rates, async () => {
    const filter = `serviceName eq 'Virtual Machines' and armRegionName eq '${region}' and armSkuName eq '${size}' and priceType eq 'Consumption'`;
    const res = await fetch(
      `https://prices.azure.com/api/retail/prices?currencyCode='CAD'&$filter=${encodeURIComponent(filter)}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) throw new Error(`prices ${res.status}`);
    const data = (await res.json()) as {
      Items?: Array<{ retailPrice: number; productName: string; meterName: string }>;
    };
    const linux = (data.Items ?? []).find(
      (i) =>
        // "Cloud Services" meters share the SKU name at roughly twice the price.
        !/Windows|Cloud ?Services/.test(i.productName) && !/Spot|Low Priority/.test(i.meterName),
    );
    if (!linux) throw new Error("no price");
    return linux.retailPrice;
  });
  return found.value ?? null;
}

async function fetchMachines(token: string, sub: string): Promise<Machine[]> {
  const vms = await arm<{
    value: Array<{
      id: string;
      name: string;
      location: string;
      properties?: { hardwareProfile?: { vmSize?: string } };
    }>;
  }>(
    token,
    `/subscriptions/${sub}/providers/Microsoft.Compute/virtualMachines?api-version=2024-07-01`,
  );
  return Promise.all(
    vms.value.map(async (vm) => {
      const size = vm.properties?.hardwareProfile?.vmSize ?? "?";
      const [state, hourly] = await Promise.all([
        arm<{ statuses?: Array<{ code: string }> }>(
          token,
          `${vm.id}/instanceView?api-version=2024-07-01`,
        )
          .then(
            (iv) =>
              iv.statuses
                ?.find((s) => s.code.startsWith("PowerState/"))
                ?.code.slice("PowerState/".length) ?? "?",
          )
          .catch(() => "?"),
        hourlyRate(size, vm.location),
      ]);
      const group = /\/resourceGroups\/([^/]+)/i.exec(vm.id)?.[1] ?? "?";
      return {
        name: vm.name,
        group: group.toLowerCase(),
        size,
        region: vm.location,
        state,
        hourly,
      };
    }),
  );
}

async function fetchBudgets(token: string, sub: string): Promise<Budget[]> {
  const res = await arm<{
    value: Array<{
      name: string;
      properties: {
        amount: number;
        timeGrain: string;
        currentSpend?: { amount: number };
        notifications?: Record<string, { enabled?: boolean; contactGroups?: string[] }>;
      };
    }>;
  }>(token, `/subscriptions/${sub}/providers/Microsoft.Consumption/budgets?api-version=2023-05-01`);
  return res.value
    .map((b) => ({
      name: b.name,
      amount: b.properties.amount,
      grain: b.properties.timeGrain,
      spent: b.properties.currentSpend?.amount ?? 0,
      fires: [
        ...new Set(
          Object.values(b.properties.notifications ?? {})
            .filter((n) => n.enabled !== false)
            .flatMap((n) => n.contactGroups ?? [])
            .map((id) => id.split("/").pop() ?? id),
        ),
      ],
    }))
    .sort((a, b) => (a.grain === b.grain ? a.amount - b.amount : a.grain === "Monthly" ? -1 : 1));
}

/** Cost Management answers as columns + rows; index the rows by column name. */
async function costQuery(
  token: string,
  sub: string,
  body: unknown,
): Promise<Array<Record<string, string | number>>> {
  const res = await arm<{
    properties: { columns: Array<{ name: string }>; rows: Array<Array<string | number>> };
  }>(
    token,
    `/subscriptions/${sub}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`,
    body,
  );
  const names = res.properties.columns.map((c) => c.name);
  return res.properties.rows.map((r) =>
    Object.fromEntries(names.map((n, i) => [n, r[i] as string | number])),
  );
}

const SUM_COST = { totalCost: { name: "Cost", function: "Sum" } };
const dim = (name: string) => ({ type: "Dimension", name });

async function fetchResources(token: string, sub: string): Promise<ResourceCost[]> {
  const rows = await costQuery(token, sub, {
    type: "ActualCost",
    timeframe: "MonthToDate",
    dataset: {
      granularity: "None",
      aggregation: { ...SUM_COST, quantity: { name: "UsageQuantity", function: "Sum" } },
      grouping: [dim("ResourceId"), dim("MeterCategory"), dim("UnitOfMeasure")],
    },
  });
  return rows.map((r) => {
    const id = String(r.ResourceId ?? "");
    return {
      group: (/\/resourcegroups\/([^/]+)/i.exec(id)?.[1] ?? "?").toLowerCase(),
      resource: id.split("/").pop() ?? id,
      category: String(r.MeterCategory ?? "?"),
      unit: String(r.UnitOfMeasure ?? ""),
      cost: Number(r.Cost ?? 0),
      quantity: Number(r.UsageQuantity ?? 0),
    };
  });
}

async function fetchDays(token: string, sub: string, now: Date): Promise<DayCost[]> {
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const from = new Date(Math.min(monthStart, now.getTime() - 8 * DAY_MS));
  const rows = await costQuery(token, sub, {
    type: "ActualCost",
    timeframe: "Custom",
    timePeriod: { from: `${isoDay(from)}T00:00:00Z`, to: `${isoDay(now)}T23:59:59Z` },
    dataset: {
      granularity: "Daily",
      aggregation: SUM_COST,
      grouping: [dim("ResourceGroupName")],
    },
  });
  return rows.map((r) => ({
    day: String(r.UsageDate).replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3"),
    group: String(r.ResourceGroupName ?? "?").toLowerCase(),
    cost: Number(r.Cost ?? 0),
  }));
}

async function fetchCredit(token: string, profile: string): Promise<Credit> {
  const base = `${profile}/providers/Microsoft.Consumption`;
  const [lots, summary] = await Promise.all([
    arm<{
      value: Array<{
        properties: {
          originalAmount?: { value: number; currency: string };
          closedBalance?: { value: number };
          expirationDate?: string;
        };
      }>;
    }>(token, `${base}/lots?api-version=2023-05-01`),
    arm<{
      properties: {
        balanceSummary?: {
          estimatedBalance?: { value: number; currency: string };
          estimatedBalanceInBillingCurrency?: { exchangeRate?: number };
        };
      };
    }>(token, `${base}/credits/balanceSummary?api-version=2023-05-01`),
  ]);
  const open = lots.value
    .map((l) => l.properties)
    .filter((l) => (l.closedBalance?.value ?? 0) > 0)
    .sort((a, b) => (a.expirationDate ?? "9").localeCompare(b.expirationDate ?? "9"));
  const s = summary.properties.balanceSummary;
  if (!s?.estimatedBalance) throw new Error("no credit balance reported");
  return {
    balance: s.estimatedBalance.value,
    currency: s.estimatedBalance.currency,
    original: open.reduce((n, l) => n + (l.originalAmount?.value ?? 0), 0),
    expires: open[0]?.expirationDate?.slice(0, 10) ?? null,
    fx: s.estimatedBalanceInBillingCurrency?.exchangeRate ?? null,
  };
}

async function credential(): Promise<{ token: string; via: string } | null> {
  const auth = await part("token", 10 * 60_000, async () => {
    const t = await armToken();
    if (!t) throw new Error("no ARM credential");
    return t;
  });
  return auth.error ? null : (auth.value ?? null);
}

async function snapshot(sub: string, cfg: AzureConfig, now: Date): Promise<AzureSnapshot | null> {
  const auth = await credential();
  if (!auth) return null;
  const { token } = auth;
  // The two Cost Management queries go one after the other, never together:
  // if the first is throttled, the gate keeps the second from being sent.
  const resourcesFirst = part("resources", TTL.query, () => fetchResources(token, sub), costGate);
  const [machines, budgets, resources, days, credit, rates] = await Promise.all([
    part("machines", TTL.machines, () => fetchMachines(token, sub)),
    part("budgets", TTL.costs, () => fetchBudgets(token, sub)),
    resourcesFirst,
    resourcesFirst.then(() => part("days", TTL.query, () => fetchDays(token, sub, now), costGate)),
    part("credit", TTL.costs, () => {
      if (!cfg.billing_profile) throw new Error("azure.billing_profile is not configured");
      return fetchCredit(token, cfg.billing_profile);
    }),
    Promise.all(
      (cfg.planned ?? []).map(async (p) => [p.name, await hourlyRate(p.size, p.region)] as const),
    ),
  ]);
  return {
    machines,
    budgets,
    resources,
    days,
    credit,
    plannedRates: Object.fromEntries(rates),
  };
}

// ── arithmetic ───────────────────────────────────────────────────────────

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);
const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);
const money = (n: number): string =>
  n.toLocaleString("en-CA", { maximumFractionDigits: 0, minimumFractionDigits: 0 });
const cents = (n: number): string => n.toFixed(2);

const extrasOf = (p: PlannedMachine): number => sum((p.extras ?? []).map((e) => e.monthly_cad));

/** Full-month estimate for a planned machine, CAD; null without a price. */
export function planMonthly(
  p: PlannedMachine,
  hourly: number | null,
  hoursPerDay = p.hours_per_day ?? 24,
): number | null {
  return hourly === null ? null : hourly * hoursPerDay * DAYS_PER_MONTH + extrasOf(p);
}

/** Average CAD per day over the seven most recent *settled* UTC days. */
export function dailyPace(days: DayCost[], now: Date, group?: string): number {
  const at = (back: number) => isoDay(new Date(now.getTime() - back * DAY_MS));
  const from = at(8);
  const to = at(2);
  return (
    sum(
      days
        .filter((d) => d.day >= from && d.day <= to && (!group || d.group === group))
        .map((d) => d.cost),
    ) / 7
  );
}

export interface Outlook {
  /** CAD spent this month so far. */
  spent: number;
  /** CAD by month end at the current pace. */
  monthEnd: number;
  /** CAD for a full month with every planned machine included. */
  fullMonth: number;
  /** Names still only proposed, and so in fullMonth but not in monthEnd. */
  proposed: string[];
}

const liveFor = (p: PlannedMachine, machines: Machine[]): Machine | undefined =>
  machines.find((m) => m.group === p.resource_group.toLowerCase());

export function outlook(snap: AzureSnapshot, cfg: AzureConfig, now: Date): Outlook | null {
  const days = snap.days.value;
  if (!days) return null;
  const month = isoDay(now).slice(0, 7);
  const spent = sum(days.filter((d) => d.day.startsWith(month)).map((d) => d.cost));
  const machines = snap.machines.value ?? [];
  let pace = dailyPace(days, now);
  let plannedOnTop = 0;
  const proposed: string[] = [];
  for (const p of cfg.planned ?? []) {
    const estimate = planMonthly(p, snap.plannedRates[p.name] ?? null);
    if (estimate === null) continue;
    if (!liveFor(p, machines)) {
      plannedOnTop += estimate;
      proposed.push(p.name);
      continue;
    }
    // A machine younger than the pace window would read as nearly free, so
    // until it has history the estimate is the floor.
    const seen = dailyPace(days, now, p.resource_group.toLowerCase());
    pace += Math.max(0, estimate / DAYS_PER_MONTH - seen);
  }
  const monthEndsAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const daysLeft = (monthEndsAt - now.getTime()) / DAY_MS;
  return {
    spent,
    monthEnd: spent + pace * daysLeft,
    fullMonth: pace * DAYS_PER_MONTH + plannedOnTop,
    proposed,
  };
}

/** Minutes until the next HH:MM in an IANA zone (wall clock; ignores a DST jump in between). */
export function minutesUntil(hhmm: string, tz: string, now: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  const diff = h * 60 + m - (get("hour") * 60 + get("minute"));
  return diff <= 0 ? diff + 1440 : diff;
}

const inWords = (min: number): string =>
  min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m`;

// ── rendering ────────────────────────────────────────────────────────────

const STYLE = `
  #azure { --z-1:#2a78d6; --z-2:#1baf7a; --z-3:#6f6a60; }
  @media (prefers-color-scheme: dark) { #azure { --z-1:#3987e5; --z-2:#199e70; --z-3:#98928a; } }
  #azure .stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(10rem,1fr)); gap:.7rem; }
  #azure .stat .n { font-size:1.7rem; font-weight:600; line-height:1.2; }
  #azure .stat .l { color:var(--muted); font-size:.78rem; }
  #azure .half { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(24rem,100%),1fr)); gap:.7rem; }
  #azure .card h3 { margin:0 0 .5rem; }
  #azure .legend { display:flex; flex-wrap:wrap; gap:.2rem 1.1rem; font-size:.78rem; color:var(--muted); margin:.2rem 0 .5rem; }
  #azure .legend i { display:inline-block; width:.62rem; height:.62rem; border-radius:2px; margin-right:.35rem; }
  #azure .legend i.tick { width:2px; height:.8rem; border-radius:0; background:var(--fg); vertical-align:-.1rem; }
  #azure .legend i.tick.plan { background:repeating-linear-gradient(var(--fg) 0 3px, transparent 3px 5px); }
  #azure .meter { margin:.75rem 0; }
  #azure .meter .top { display:flex; justify-content:space-between; gap:1rem; font-size:.9rem; }
  #azure .meter .top span:last-child { white-space:nowrap; }
  #azure .track { position:relative; height:.6rem; margin:.3rem 0 .25rem; border-radius:3px; background:var(--line); }
  #azure .track b { display:block; height:100%; border-radius:3px; background:var(--accent); min-width:2px; }
  #azure .track b.warn { background:var(--warn); } #azure .track b.bad { background:var(--bad); }
  #azure .track i { position:absolute; top:-.2rem; height:1rem; width:2px; background:var(--fg); }
  #azure .track i.plan { background:repeating-linear-gradient(var(--fg) 0 3px, transparent 3px 5px); }
  #azure .small { font-size:.82rem; }
  #azure td.num, #azure th.num { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
  #azure tr.total td { font-weight:600; border-bottom:none; }
  #azure .head { display:flex; align-items:baseline; gap:.5rem; flex-wrap:wrap; }
  #azure .head h3 { margin:0; } #azure .head .chip { margin:0; }
  #azure .chip.ok { color:var(--ok); border-color:var(--ok); }
`;

const why = (error: string | undefined): string =>
  error ? `<span class="warn">unavailable: ${esc(error)}</span>` : "";

function stat(n: string, label: string, cls = ""): string {
  return `<div class="card stat"><div class="n${cls ? ` ${cls}` : ""}">${n}</div><div class="l">${label}</div></div>`;
}

function statRow(snap: AzureSnapshot, cfg: AzureConfig, look: Outlook | null, now: Date): string {
  const tiles: string[] = [];
  const credit = snap.credit.value;
  const expires = credit?.expires ?? cfg.credit_expires ?? null;
  const daysLeft = expires ? Math.floor((Date.parse(expires) - now.getTime()) / DAY_MS) : null;

  tiles.push(
    credit
      ? stat(
          `$${money(credit.balance)}`,
          `${esc(credit.currency)} credits left${credit.original ? ` of $${money(credit.original)}` : ""}`,
        )
      : stat("–", `credits left · ${why(snap.credit.error)}`),
  );
  if (expires && daysLeft !== null)
    tiles.push(
      stat(
        daysLeft < 0 ? "expired" : `${daysLeft}d`,
        `until credits expire · ${esc(expires)}<br>then the card is charged`,
        daysLeft < 30 ? "bad" : daysLeft < 120 ? "warn" : "",
      ),
    );
  tiles.push(
    look
      ? stat(
          `$${money(look.spent)}`,
          `CAD this month so far<br>about $${money(look.monthEnd)} by month end`,
        )
      : stat("–", `this month · ${why(snap.days.error)}`),
  );
  if (credit?.fx && look && daysLeft !== null && daysLeft > 0) {
    const used = (look.fullMonth / credit.fx) * (daysLeft / DAYS_PER_MONTH);
    const left = credit.balance - used;
    const withPlan = look.proposed.length ? `with ${look.proposed.map(esc).join(", ")}, ` : "";
    if (left >= 0)
      tiles.push(
        stat(
          `$${money(left)}`,
          `${esc(credit.currency)} unused at expiry<br>${withPlan}about $${money(look.fullMonth)} CAD a month`,
        ),
      );
    else {
      const months = credit.balance / (look.fullMonth / credit.fx);
      tiles.push(
        stat(
          `${months.toFixed(1)} mo`,
          `until credits run out, before they expire<br>${withPlan}about $${money(look.fullMonth)} CAD a month`,
          "bad",
        ),
      );
    }
  }
  return `<div class="stats">${tiles.join("")}</div>`;
}

function budgetCard(snap: AzureSnapshot, cfg: AzureConfig, look: Outlook | null): string {
  const budgets = snap.budgets.value;
  if (!budgets) return `<div class="card"><h3>budgets</h3><p>${why(snap.budgets.error)}</p></div>`;
  const meters = budgets
    .map((b) => {
      const pct = (n: number) => (b.amount > 0 ? Math.min(100, (n / b.amount) * 100) : 0);
      const used = b.amount > 0 ? (b.spent / b.amount) * 100 : 0;
      const cls: Grade = used >= 90 ? "bad" : used >= 60 ? "warn" : "ok";
      const monthly = b.grain === "Monthly" && look !== null;
      const ticks = monthly
        ? `<i style="left:${pct(look.monthEnd).toFixed(1)}%" title="month end at this pace: $${money(look.monthEnd)}"></i>${
            look.proposed.length
              ? `<i class="plan" style="left:${pct(look.fullMonth).toFixed(1)}%" title="a full month with ${esc(look.proposed.join(", "))}: $${money(look.fullMonth)}"></i>`
              : ""
          }`
        : "";
      const over =
        monthly && look.monthEnd > b.amount
          ? `<span class="bad">on pace to pass it this month</span> · `
          : monthly && look.fullMonth > b.amount
            ? `<span class="warn">a full month would pass it</span> · `
            : "";
      const does = b.fires.length
        ? `fires <code>${esc(b.fires.join(", "))}</code> at the limit`
        : "email only";
      const note = cfg.budget_notes?.[b.name] ?? does;
      return `<div class="meter">
        <div class="top"><span>${esc(b.name)}</span><span>$${money(b.spent)} of $${money(b.amount)} <span class="muted">${esc(b.grain.toLowerCase())} · ${used.toFixed(0)}%</span></span></div>
        <div class="track" role="img" aria-label="${esc(b.name)}: ${used.toFixed(0)}% used"><b class="${cls === "ok" ? "" : cls}" style="width:${pct(b.spent).toFixed(1)}%"></b>${ticks}</div>
        <div class="small muted">${over}${cfg.budget_notes?.[b.name] ? esc(note) : note}</div></div>`;
    })
    .join("");
  const legend = look
    ? `<div class="legend"><span><i class="tick"></i>month end at this pace · $${money(look.monthEnd)}</span>${
        look.proposed.length
          ? `<span><i class="tick plan"></i>full month with ${esc(look.proposed.join(", "))} · $${money(look.fullMonth)}</span>`
          : ""
      }</div>`
    : "";
  return `<div class="card"><h3>budgets <span class="muted small">CAD</span></h3>${legend}${meters || `<p class="warn">no budgets — nothing caps this subscription</p>`}</div>`;
}

/** Resource groups in a fixed colour order, so a group never changes hue. */
function series(snap: AzureSnapshot, cfg: AzureConfig): Array<{ label: string; groups: string[] }> {
  const planned = (cfg.planned ?? []).map((p) => p.resource_group.toLowerCase());
  const main = (snap.machines.value ?? []).map((m) => m.group).find((g) => !planned.includes(g));
  const out: Array<{ label: string; groups: string[] }> = [];
  if (main)
    out.push({
      label: (snap.machines.value ?? []).find((m) => m.group === main)?.name ?? main,
      groups: [main],
    });
  else out.push({ label: "–", groups: [] });
  out.push({ label: (cfg.planned ?? []).map((p) => p.name).join(", "), groups: planned });
  return out;
}

function dailyCard(snap: AzureSnapshot, cfg: AzureConfig, now: Date): string {
  const days = snap.days.value;
  if (!days) return `<div class="card"><h3>daily spend</h3><p>${why(snap.days.error)}</p></div>`;
  const month = isoDay(now).slice(0, 7);
  const count = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const today = now.getUTCDate();
  const [first, second] = series(snap, cfg);
  const bucket = (g: string): number =>
    first?.groups.includes(g) ? 0 : second?.groups.includes(g) ? 1 : 2;
  const table = Array.from({ length: count }, () => [0, 0, 0] as [number, number, number]);
  for (const d of days) {
    if (!d.day.startsWith(month)) continue;
    const row = table[Number(d.day.slice(8)) - 1];
    const k = bucket(d.group) as 0 | 1 | 2;
    if (row) row[k] += d.cost;
  }
  const names = [first?.label ?? "–", second?.label ?? "", "everything else"];
  const totals = [0, 1, 2].map((k) => sum(table.map((r) => r[k] as number)));
  const top = Math.max(1, ...table.map((r) => sum(r)));
  const max = [1, 2, 5, 10, 15, 20, 30, 50, 100, 200, 500, 1000].find((n) => n >= top) ?? top;

  const pitch = 16;
  const left = 30;
  const base = 112;
  const plotH = 100;
  const width = left + count * pitch + 2;
  const parts: string[] = [0, 0.5, 1].map((f) => {
    const y = base - f * plotH;
    return `<line x1="${left}" y1="${y}" x2="${width}" y2="${y}" stroke="var(--line)"/><text x="${left - 5}" y="${y + 3}" text-anchor="end" fill="var(--muted)" font-size="9">$${max * f}</text>`;
  });
  for (const [i, row] of table.entries()) {
    const x = left + i * pitch + 3;
    const day = i + 1;
    if (day === 1 || day % 5 === 0)
      parts.push(
        `<text x="${x + 5}" y="${base + 12}" text-anchor="middle" fill="var(--muted)" font-size="9">${day}</text>`,
      );
    if (day > today) continue;
    let y = base;
    const segs: string[] = [];
    for (const [k, cost] of row.entries()) {
      const h = (cost / max) * plotH;
      if (h < 0.3) continue;
      y -= h;
      // The gap between stacked segments comes out of the upper one, so the
      // column's top still sits at the day's true total.
      const gap = segs.length > 0 && h > 3 ? 2 : 0;
      segs.push(
        `<rect x="${x}" y="${y.toFixed(1)}" width="10" height="${(h - gap).toFixed(1)}" fill="var(--z-${k + 1})"${day === today ? ` opacity=".5"` : ""}/>`,
      );
    }
    const detail = row
      .map((c, k) => (c >= 0.005 ? `${names[k]} $${cents(c)}` : ""))
      .filter(Boolean)
      .join(" · ");
    parts.push(
      `<g><title>${month}-${String(day).padStart(2, "0")}${day === today ? " (still filling in)" : ""} — ${esc(detail || "nothing")}</title><rect x="${x - 3}" y="0" width="${pitch}" height="${base}" fill="transparent"/>${segs.join("")}</g>`,
    );
  }
  const legend = [0, 1, 2]
    .filter((k) => k === 0 || (k === 1 && names[1]) || (totals[k] as number) >= 0.01)
    .map(
      (k) =>
        `<span><i style="background:var(--z-${k + 1})"></i>${esc(names[k] as string)} · $${cents(totals[k] as number)}</span>`,
    )
    .join("");
  return `<div class="card"><h3>daily spend <span class="muted small">CAD, this month</span></h3>
    <div class="legend">${legend}</div>
    <div class="scroll"><svg viewBox="0 0 ${width} 128" style="width:100%;min-width:24rem;height:auto;display:block" role="img" aria-label="azure spend per day this month">${parts.join("")}</svg></div>
    <p class="small muted">UTC days. Azure reports cost late, so the last day or two can still grow.</p></div>`;
}

/** Month-to-date lines for one resource group, biggest first. */
function costLines(resources: ResourceCost[], group: string) {
  const mine = resources.filter((r) => r.group === group);
  const by = new Map<string, number>();
  for (const r of mine) by.set(r.category, (by.get(r.category) ?? 0) + r.cost);
  return {
    total: sum(mine.map((r) => r.cost)),
    hours: sum(
      mine
        .filter((r) => r.category === "Virtual Machines" && /hour/i.test(r.unit))
        .map((r) => r.quantity),
    ),
    lines: [...by.entries()].sort((a, b) => b[1] - a[1]),
  };
}

const row = (a: string, b: string, cls = ""): string =>
  `<tr${cls ? ` class="${cls}"` : ""}><td>${a}</td><td class="num">${b}</td></tr>`;

const sizeName = (s: string): string => esc(s.replace(/^Standard_/, ""));

function stateChip(state: string): string {
  // "stopped" without deallocation keeps the meter running — that is the
  // one off-state worth colouring.
  if (state === "running") return `<span class="chip ok">running</span>`;
  if (state === "stopped") return `<span class="chip warn">stopped, still billing</span>`;
  if (state === "deallocated") return `<span class="chip">off, not billing</span>`;
  return `<span class="chip warn">${esc(state === "?" ? "state unknown" : state)}</span>`;
}

function scheduleLine(p: PlannedMachine, live: Machine | null, now: Date): string {
  const s = p.schedule;
  if (!s) return "";
  const window = `off ${esc(s.stop)}–${esc(s.start)} <span class="muted">${esc(s.tz)}</span>`;
  if (!live) return `<p class="small">planned schedule: ${window}</p>`;
  const stop = minutesUntil(s.stop, s.tz, now);
  const start = minutesUntil(s.start, s.tz, now);
  const shouldBeOff = start < stop;
  const mismatch =
    shouldBeOff && live.state === "running"
      ? ` · <span class="warn">running inside its off window</span>`
      : "";
  return `<p class="small">schedule: ${window} · ${shouldBeOff ? `starts in ${inWords(start)}` : `stops in ${inWords(stop)}`}${mismatch}</p>`;
}

function machineCard(
  m: Machine,
  plan: PlannedMachine | undefined,
  snap: AzureSnapshot,
  now: Date,
): string {
  const resources = snap.resources.value;
  const c = resources ? costLines(resources, m.group) : null;
  const estimate = plan ? planMonthly(plan, snap.plannedRates[plan.name] ?? null) : null;
  const rate = m.hourly === null ? "" : ` · $${m.hourly.toFixed(3)}/h while on`;
  const planHours = plan
    ? ` <span class="muted">of ~${money((plan.hours_per_day ?? 24) * DAYS_PER_MONTH)} planned a month</span>`
    : "";
  const body = c
    ? `<table class="slim">
        ${row(`hours on this month${planHours}`, money(c.hours))}
        ${c.lines
          .filter(([, cost]) => cost >= 0.005)
          .map(([cat, cost]) => row(esc(cat.toLowerCase()), `$${cents(cost)}`))
          .join("")}
        ${row("this month so far", `$${cents(c.total)}`, "total")}
      </table>${
        estimate
          ? `<div class="meter"><div class="top small"><span class="muted">against the plan</span><span>$${money(c.total)} of ~$${money(estimate)}</span></div>
             <div class="track"><b class="${c.total > estimate ? "bad" : ""}" style="width:${Math.min(100, (c.total / estimate) * 100).toFixed(1)}%"></b></div></div>`
          : ""
      }`
    : `<p>${why(snap.resources.error)}</p>`;
  return `<div class="card"><div class="head"><h3>${esc(plan?.name ?? m.name)}</h3>${stateChip(m.state)}</div>
    <p class="small muted">${plan && plan.name !== m.name ? `${esc(m.name)} · ` : ""}${sizeName(m.size)}${plan?.specs && plan.size === m.size ? ` · ${esc(plan.specs)}` : ""} · ${esc(m.region)}${rate}</p>
    ${plan ? scheduleLine(plan, m, now) : ""}${body}</div>`;
}

function proposedCard(p: PlannedMachine, hourly: number | null, now: Date): string {
  const hours = p.hours_per_day ?? 24;
  const total = planMonthly(p, hourly);
  const vm = hourly === null ? null : hourly * hours * DAYS_PER_MONTH;
  const est = (n: number | null): string =>
    n === null ? `<span class="warn">no price</span>` : `~$${money(n)}`;
  return `<div class="card"><div class="head"><h3>${esc(p.name)}</h3><span class="chip">proposed, not created</span></div>
    <p class="small muted">${sizeName(p.size)}${p.specs ? ` · ${esc(p.specs)}` : ""} · ${esc(p.region)}${hourly === null ? "" : ` · $${hourly.toFixed(3)}/h while on`}</p>
    ${scheduleLine(p, null, now)}
    <table class="slim">
      ${row(`vm, ${hours}h a day`, est(vm))}
      ${(p.extras ?? []).map((e) => row(esc(e.name), est(e.monthly_cad))).join("")}
      ${row("estimated per month", est(total), "total")}
    </table>
    ${
      p.compare?.length
        ? `<p class="small muted">instead: ${p.compare
            .map((c) => `${esc(c.label)} ${est(planMonthly(p, hourly, c.hours_per_day))}`)
            .join(" · ")}</p>`
        : ""
    }
    <p class="small muted">goes live here by itself once a vm exists in <code>${esc(p.resource_group)}</code>.</p></div>`;
}

/** Pure: everything the section shows, from one snapshot. */
export function renderAzure(snap: AzureSnapshot, cfg: AzureConfig, now: Date): string {
  const look = outlook(snap, cfg, now);
  const machines = snap.machines.value ?? [];
  const planned = cfg.planned ?? [];
  const claimed = new Set<Machine>();
  const plannedCards = planned.map((p) => {
    const live = liveFor(p, machines);
    if (!live) {
      // Without a roster "not created" would be a guess.
      if (!snap.machines.value)
        return `<div class="card"><h3>${esc(p.name)}</h3><p>${why(snap.machines.error)}</p></div>`;
      return proposedCard(p, snap.plannedRates[p.name] ?? null, now);
    }
    claimed.add(live);
    return machineCard(live, p, snap, now);
  });
  const others = machines
    .filter((m) => !claimed.has(m))
    .map((m) => machineCard(m, undefined, snap, now));
  const rosterError =
    !snap.machines.value && planned.length === 0
      ? `<div class="card"><h3>machines</h3><p>${why(snap.machines.error)}</p></div>`
      : "";
  const stale = (
    [
      ["machines", snap.machines],
      ["budgets", snap.budgets],
      ["costs", snap.resources],
      ["daily spend", snap.days],
      ["credits", snap.credit],
    ] as const
  )
    .filter(([, p]) => p.value !== undefined && p.error)
    .map(([name, p]) => `${name} (${esc(p.error ?? "")})`);
  return `<style>${STYLE}</style><div id="azure">
    ${stale.length ? `<p class="warn small">showing the last good numbers for ${stale.join(", ")}</p>` : ""}
    ${statRow(snap, cfg, look, now)}
    <div class="half">${budgetCard(snap, cfg, look)}${dailyCard(snap, cfg, now)}</div>
    <div class="half">${others.join("")}${plannedCards.join("")}${rosterError}</div>
  </div>`;
}

// ── entry points ─────────────────────────────────────────────────────────

/** `azure.subscription`, else the one the azure service card already names. */
export function azureSubscription(cfg: AzureConfig, services: ServiceEntry[]): string | undefined {
  return cfg.subscription ?? services.find((s) => s.probe === "azure")?.subscription;
}

/** The whole section, or "" when no subscription is configured. */
export async function azureSection(
  cfg: AzureConfig,
  services: ServiceEntry[],
  now = new Date(),
): Promise<string> {
  const sub = azureSubscription(cfg, services);
  if (!sub) return "";
  const heading = `<h2 id="azure-section">azure</h2>`;
  const snap = await snapshot(sub, cfg, now);
  if (!snap)
    return `${heading}<div class="card"><p><span class="warn">no ARM credential</span> <span class="muted">— needs the VM's managed identity, or az login in dev</span></p></div>`;
  return heading + renderAzure(snap, cfg, now);
}

/** The service card's one-liner; the detail lives in the section above it. */
export async function azureProbe(subscription: string): Promise<{ html: string; cls: Grade }> {
  const auth = await credential();
  if (!auth)
    return {
      html: `<span class="warn">no ARM credential</span> <span class="muted">— needs the VM's managed identity (or az login in dev); showing config only</span>`,
      cls: "warn",
    };
  const machines = await part("machines", TTL.machines, () =>
    fetchMachines(auth.token, subscription),
  );
  if (!machines.value) throw new Error(machines.error ?? "no machine roster");
  const n = machines.value.length;
  return {
    html: `<span class="ok">ARM live</span> <span class="muted">via ${auth.via} · ${n} vm${n === 1 ? "" : "s"}</span> · <a href="#azure-section">details</a>`,
    cls: "ok",
  };
}
