/**
 * Console configuration. Identity (issuer, client) comes from env — local
 * dev uses the compose Keycloak, production uses Auth0; same code. The
 * links/expiries shown on the dashboard come from the PRIVATE vault
 * (`config/console.yaml`), never from this public repo (§9.2).
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveTz } from "@brain/tasks";

export interface ConsoleConfig {
  vaultPath: string;
  port: number;
  host: string;
  /** Public base URL (what the browser sees), e.g. https://example.com */
  baseUrl: string;
  issuer: string;
  clientId: string;
  /** Absent for public+PKCE clients (dev Keycloak); set for Auth0. */
  clientSecret?: string;
  sessionSecret: string;
  /** OIDC subs allowed in. Empty = any authenticated user (dev only). */
  allowedSubs: string[];
  /** Unauthenticated PRM endpoint of the gateway, for the health tile. */
  gatewayPrmUrl: string;
  /** Gateway upstream-status endpoint (internal; Caddy never routes it). */
  gatewayHealthUrl: string;
  sessionTtlMs: number;
  /** The tasks store (§16.3) — its own SQLite file, beside the vault, never inside it. */
  tasksDbPath: string;
  /** IANA zone for the tasks tab's day boundaries (§16.3); UTC when unset. */
  tasksTz: string;
}

export function loadConfig(env: Record<string, string | undefined>): ConsoleConfig {
  const vaultPath = env.BRAIN_VAULT_PATH;
  if (!vaultPath) throw new Error("console: BRAIN_VAULT_PATH is required (§9.1)");
  const port = Number(env.CONSOLE_PORT ?? 8091);
  const sessionSecret = env.CONSOLE_SESSION_SECRET;
  if (!sessionSecret || sessionSecret.length < 16)
    throw new Error("console: CONSOLE_SESSION_SECRET (>=16 chars) is required");
  return {
    vaultPath,
    port,
    host: env.CONSOLE_HOST ?? "127.0.0.1",
    baseUrl: (env.CONSOLE_BASE_URL ?? `http://127.0.0.1:${port}`).replace(/\/$/, ""),
    issuer: env.CONSOLE_ISSUER ?? "http://localhost:8081/realms/brain",
    clientId: env.CONSOLE_CLIENT_ID ?? "brain-cli",
    clientSecret: env.CONSOLE_CLIENT_SECRET || undefined,
    sessionSecret,
    allowedSubs: (env.CONSOLE_ALLOWED_SUB ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    gatewayPrmUrl:
      env.CONSOLE_GATEWAY_PRM_URL ?? "http://127.0.0.1:8090/.well-known/oauth-protected-resource",
    gatewayHealthUrl:
      env.CONSOLE_GATEWAY_HEALTH_URL ??
      `${new URL(env.CONSOLE_GATEWAY_PRM_URL ?? "http://127.0.0.1:8090/").origin}/healthz/upstreams`,
    sessionTtlMs: 7 * 24 * 3600_000,
    tasksDbPath: env.TASKS_DB_PATH ?? join(dirname(resolve(vaultPath)), "tasks", "tasks.db"),
    tasksTz: resolveTz(env.TASKS_TZ),
  };
}

interface ConsoleLink {
  title: string;
  url: string;
  group?: string;
  note?: string;
}

export interface ExpiryItem {
  name: string;
  /** YYYY-MM-DD */
  expires: string;
  note?: string;
}

/** A credential/token the owner holds for an external service. */
export interface ServiceToken {
  name: string;
  /** YYYY-MM-DD; absent = does not expire (or expiry unknown — say so in note). */
  expires?: string;
  note?: string;
}

/**
 * One external SaaS the system depends on (Azure, Auth0, …). Everything
 * here is owner-private truth (accounts, expiry dates) and so lives in the
 * vault, never this repo (§9.2/§9.4). `probe` names a built-in live check
 * the dashboard runs server-side; services without one render config-only.
 */
export interface ServiceEntry {
  name: string;
  /** Which identity the owner uses to sign in to this service. */
  account?: string;
  /** The service's official console/portal URL. */
  console?: string;
  /** Built-in live probe: azure | oidc | openai | vercel. */
  probe?: string;
  /** Azure probe only: the subscription id to query. */
  subscription?: string;
  tokens?: ServiceToken[];
  note?: string;
}

/**
 * A machine the owner intends to run. It renders as "proposed" with its
 * estimate until a VM exists in `resource_group`, then as that live VM —
 * so planning a machine and tracking it are the same config entry (§15.4).
 */
export interface PlannedMachine {
  name: string;
  resource_group: string;
  /** ARM SKU name, e.g. Standard_F4as_v7; the rate is looked up live. */
  size: string;
  region: string;
  /** Human summary of the size, e.g. "4 cores · 16 GB". */
  specs?: string;
  /** Planned hours on per day; absent = 24. */
  hours_per_day?: number;
  /** Intended daily off window, HH:MM in an IANA zone. Display only. */
  schedule?: { stop: string; start: string; tz: string };
  /** Flat monthly costs that bill whether or not the VM is on. */
  extras?: Array<{ name: string; monthly_cad: number }>;
  /** Alternatives worth showing next to the plan. */
  compare?: Array<{ label: string; hours_per_day: number }>;
}

/** The dashboard's azure section (§15.4). */
export interface AzureConfig {
  /** Defaults to the azure service entry's subscription. */
  subscription?: string;
  /** Billing profile resource id; needed for the live credit balance. */
  billing_profile?: string;
  /** YYYY-MM-DD fallback while the billing profile is unreadable. */
  credit_expires?: string;
  /** What each budget does at its limit, by budget name. */
  budget_notes?: Record<string, string>;
  planned?: PlannedMachine[];
}

export interface VaultConsoleConfig {
  links: ConsoleLink[];
  expiries: ExpiryItem[];
  services: ServiceEntry[];
  azure: AzureConfig;
}

/** `config/console.yaml` in the private vault; absent file = empty config. */
export function loadVaultConsoleConfig(vaultPath: string): VaultConsoleConfig {
  const file = join(vaultPath, "config", "console.yaml");
  if (!existsSync(file)) return { links: [], expiries: [], services: [], azure: {} };
  const raw = Bun.YAML.parse(readFileSync(file, "utf8")) as {
    links?: ConsoleLink[];
    expiries?: ExpiryItem[];
    services?: ServiceEntry[];
    azure?: AzureConfig;
  } | null;
  return {
    links: raw?.links ?? [],
    expiries: raw?.expiries ?? [],
    services: raw?.services ?? [],
    azure: raw?.azure ?? {},
  };
}
