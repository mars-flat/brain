/**
 * The azure section's arithmetic and its proposed → live switch, from
 * synthetic snapshots — no network, no Azure account.
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  type AzureSnapshot,
  azureSection,
  clearAzureCache,
  dailyPace,
  minutesUntil,
  outlook,
  planMonthly,
  renderAzure,
  resetAzureCache,
  retryAfterMs,
  throttleDelay,
} from "../src/azure.ts";
import type { AzureConfig, PlannedMachine } from "../src/config.ts";

const NOW = new Date("2027-01-21T12:00:00Z");

const plan: PlannedMachine = {
  name: "second",
  resource_group: "RG-Second", // ARM and cost data disagree on case; matching must not
  size: "Standard_X4",
  region: "nowhere",
  hours_per_day: 12,
  schedule: { stop: "02:00", start: "10:00", tz: "UTC" },
  extras: [{ name: "disk", monthly_cad: 20 }],
  compare: [{ label: "24/7", hours_per_day: 24 }],
};
const cfg: AzureConfig = { planned: [plan], credit_expires: "2028-01-21" };

const dayList = (group: string, cost: number, from = 1) =>
  Array.from({ length: 21 - from + 1 }, (_, i) => ({
    day: `2027-01-${String(from + i).padStart(2, "0")}`,
    group,
    cost,
  }));

const snap = (over: Partial<AzureSnapshot> = {}): AzureSnapshot => ({
  plannedRates: { second: 0.5 },
  machines: {
    value: [
      { name: "base", group: "rg-base", size: "S", region: "r", state: "running", hourly: 0.05 },
    ],
  },
  budgets: {
    value: [{ name: "cap", amount: 400, grain: "Monthly", spent: 42, fires: ["stop-all"] }],
  },
  resources: {
    value: [
      {
        group: "rg-base",
        resource: "base",
        category: "Virtual Machines",
        unit: "1 Hour",
        cost: 42,
        quantity: 492,
      },
    ],
  },
  days: { value: dayList("rg-base", 2) },
  credit: {
    value: {
      balance: 9000,
      original: 10000,
      currency: "USD",
      expires: "2028-01-21",
      fx: 1.5,
    },
  },
  ...over,
});

const secondVm = {
  name: "second-vm",
  group: "rg-second",
  size: "Standard_X4",
  region: "nowhere",
  state: "running",
  hourly: 0.5,
};
const withSecond = (over: Partial<AzureSnapshot> = {}): AzureSnapshot =>
  snap({ machines: { value: [...(snap().machines.value ?? []), secondVm] }, ...over });

describe("azure arithmetic", () => {
  test("a plan is hours at the live rate plus what bills while it is off", () => {
    expect(planMonthly(plan, 0.5)).toBeCloseTo(0.5 * 365 + 20);
    expect(planMonthly(plan, 0.5, 24)).toBeCloseTo(0.5 * 730 + 20);
    expect(planMonthly(plan, null)).toBeNull();
  });

  test("pace ignores today and yesterday, which are still filling in", () => {
    const days = dayList("a", 2).map((d) => (d.day >= "2027-01-20" ? { ...d, cost: 0 } : d));
    expect(dailyPace(days, NOW)).toBeCloseTo(2);
  });

  test("a proposed machine counts toward a full month, never toward this month's end", () => {
    const o = outlook(snap(), cfg, NOW);
    expect(o?.spent).toBeCloseTo(42);
    expect(o?.monthEnd).toBeCloseTo(42 + 2 * 10.5);
    expect(o?.fullMonth).toBeCloseTo(2 * (730 / 24) + 202.5);
    expect(o?.proposed).toEqual(["second"]);
  });

  test("a brand-new machine is projected from its plan until it has history", () => {
    const o = outlook(withSecond(), cfg, NOW);
    expect(o?.proposed).toEqual([]);
    expect(o?.fullMonth).toBeCloseTo(2 * (730 / 24) + 202.5);
  });

  test("a machine running past its plan is projected from what it really costs", () => {
    const days = [...dayList("rg-base", 2), ...dayList("rg-second", 12)];
    const o = outlook(withSecond({ days: { value: days } }), cfg, NOW);
    expect(o?.fullMonth).toBeCloseTo(14 * (730 / 24));
  });

  test("next stop is wall-clock in the schedule's zone and wraps midnight", () => {
    expect(minutesUntil("02:00", "UTC", NOW)).toBe(14 * 60);
    expect(minutesUntil("02:00", "America/Toronto", NOW)).toBe(19 * 60);
  });
});

describe("azure section", () => {
  test("no VM in the planned group renders as proposed, with its estimate", () => {
    const html = renderAzure(snap(), cfg, NOW);
    expect(html).toContain("proposed, not created");
    expect(html).toContain("~$203");
    expect(html).toContain("24/7 ~$385");
    expect(html).toContain("planned schedule");
  });

  test("the same config goes live by itself once a VM appears in the group", () => {
    const html = renderAzure(
      withSecond({
        resources: {
          value: [
            {
              group: "rg-second",
              resource: "second-vm",
              category: "Virtual Machines",
              unit: "1 Hour",
              cost: 30,
              quantity: 60,
            },
            {
              group: "rg-second",
              resource: "second-disk",
              category: "Storage",
              unit: "1/Month",
              cost: 5,
              quantity: 0.3,
            },
          ],
        },
      }),
      cfg,
      NOW,
    );
    expect(html).not.toContain("proposed");
    expect(html).toContain("second-vm");
    expect(html).toContain("$35.00"); // the disk counts, not just the VM
    expect(html).toContain("stops in 14h 00m");
  });

  test("stopped is called out as still billing; deallocated is not", () => {
    const state = (s: string) =>
      renderAzure(snap({ machines: { value: [{ ...secondVm, state: s }] } }), cfg, NOW);
    expect(state("stopped")).toContain("stopped, still billing");
    expect(state("deallocated")).toContain("off, not billing");
  });

  test("running inside the off window is flagged", () => {
    const html = renderAzure(withSecond(), cfg, new Date("2027-01-21T05:00:00Z"));
    expect(html).toContain("running inside its off window");
  });

  test("no billing access loses the balance only — expiry falls back to config", () => {
    const html = renderAzure(snap({ credit: { error: "no access (403)" } }), cfg, NOW);
    expect(html).toContain("unavailable: no access (403)");
    expect(html).toContain("2028-01-21");
    expect(html).toContain("cap");
  });

  test("an unreadable roster never claims a machine does not exist", () => {
    const html = renderAzure(snap({ machines: { error: "ARM 500" } }), cfg, NOW);
    expect(html).not.toContain("not created");
    expect(html).toContain("ARM 500");
  });

  test("a failed refetch shows the last good numbers and says so", () => {
    const days = { value: dayList("rg-base", 2), error: "throttled by Azure (429)" };
    const html = renderAzure(snap({ days }), cfg, NOW);
    expect(html).toContain("last good numbers for daily spend");
  });

  test("a budget the plan would blow through warns before the machine exists", () => {
    const budgets = {
      value: [{ name: "cap", amount: 180, grain: "Monthly", spent: 42, fires: ["stop-all"] }],
    };
    expect(renderAzure(snap({ budgets }), cfg, NOW)).toContain("a full month would pass it");
  });

  test("credits that will not last to expiry say how long they do last", () => {
    const credit = {
      value: { balance: 500, original: 10000, currency: "USD", expires: "2028-01-21", fx: 1.5 },
    };
    expect(renderAzure(snap({ credit }), cfg, NOW)).toContain("until credits run out");
  });

  test("names from config and ARM are escaped", () => {
    const html = renderAzure(
      snap({ machines: { value: [{ ...secondVm, name: "<b>x</b>", group: "other" }] } }),
      { planned: [{ ...plan, name: "<i>y</i>" }] },
      NOW,
    );
    expect(html).not.toContain("<b>x</b>");
    expect(html).not.toContain("<i>y</i>");
  });

  test("no subscription configured means no section at all", async () => {
    expect(await azureSection({}, [])).toBe("");
  });
});

describe("Cost Management throttling", () => {
  const MIN = 60_000;
  const realFetch = globalThis.fetch;
  const cfg: AzureConfig = { subscription: "sub" };
  let costCalls = 0;
  let throttled = true;
  const at = (ms: number) => setSystemTime(new Date(NOW.getTime() + ms));
  const view = () => azureSection(cfg, []);

  beforeEach(() => {
    resetAzureCache();
    costCalls = 0;
    throttled = true;
    at(0);
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);
      if (url.includes("169.254.169.254")) return json({ access_token: "t" });
      if (!url.includes("Microsoft.CostManagement/query")) return json({ value: [] });
      costCalls += 1;
      return throttled
        ? json(
            {},
            {
              status: 429,
              headers: { "x-ms-ratelimit-microsoft.costmanagement-clienttype-retry-after": "31" },
            },
          )
        : json({ properties: { columns: [], rows: [] } });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    setSystemTime();
    resetAzureCache();
  });

  test("the wait is the longest any header asks for", () => {
    const headers = new Headers({
      "retry-after": "5",
      "x-ms-ratelimit-microsoft.costmanagement-clienttype-retry-after": "31",
      "x-ms-ratelimit-microsoft.costmanagement-qpu-remaining": "QueriesPerHour:597",
    });
    expect(retryAfterMs(headers)).toBe(31_000);
    expect(retryAfterMs(new Headers())).toBe(0);
  });

  test("the backoff starts at five minutes, doubles, caps at two hours, and never undercuts Azure", () => {
    expect(throttleDelay(31_000, 1)).toBe(5 * MIN);
    expect(throttleDelay(31_000, 2)).toBe(10 * MIN);
    expect(throttleDelay(31_000, 12)).toBe(120 * MIN);
    expect(throttleDelay(30 * MIN, 1)).toBe(30 * MIN);
  });

  test("a 429 is waited out, not retried, and the second query is never sent into it", async () => {
    expect(await view()).toContain("throttled by Azure (429)");
    expect(costCalls).toBe(1); // the first query found the throttle; the second stayed home

    at(1 * MIN);
    await view();
    clearAzureCache(); // the refresh button does not break the wait either
    await view();
    expect(costCalls).toBe(1);

    at(5 * MIN + 1000);
    await view();
    expect(costCalls).toBe(2); // one retry after five minutes, throttled again

    at(14 * MIN);
    await view();
    expect(costCalls).toBe(2); // the second wait is ten minutes
  });

  test("once Azure answers, both queries run and then keep for four hours", async () => {
    throttled = false;
    await view();
    expect(costCalls).toBe(2);

    at(1 * MIN);
    clearAzureCache();
    await view();
    expect(costCalls).toBe(2); // a manual refresh this soon does not spend the quota

    at(20 * MIN);
    clearAzureCache();
    await view();
    expect(costCalls).toBe(4); // past the floor, it does

    at(4 * 60 * MIN);
    await view();
    expect(costCalls).toBe(4);

    at(4 * 60 * MIN + 21 * MIN);
    await view();
    expect(costCalls).toBe(6);
  });
});
