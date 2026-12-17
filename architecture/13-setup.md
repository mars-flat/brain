# Setup & Prerequisites

> Part of [`architecture/`](./README.md). Section numbers (§N) are stable across files — grep them.

## 13. Human-only prerequisites

Everything an agent structurally cannot do: create accounts, accept terms, enter payment details, click "Allow" in a browser, install desktop apps, or toggle web-console settings. Listed by the phase that first needs it, so nothing is gathered before it's used.

### Already satisfied

| Item | Status |
|---|---|
| Docker, git, `gh` | installed |
| `gh` authenticated as `mars-flat` | ✅ — repo creation, pushes, branch protection, Actions config all scriptable |
| `mars-flat/brain` repo | ✅ exists, public (branch-protected `main`, §8.6) |
| **Obsidian + vault** | ✅ `brain/vault/` is an Obsidian vault |
| **OpenAI API key** | ✅ — unblocks P2 |
| **Azure subscription + credit** | ✅ — guard rails in `azure/azure-config.md`; budgets re-spaced 2026-08-27 (§3.2) |
| **Auth0 account** | ✅ tenant created 2026-08-27 — configuration is scripted (`scripts/auth0-setup.ts`), see the P5 steps below |
| **OpenAI usage limit** | ✅ set in the platform dashboard 2026-08-27 — the only cap on model spend, which Azure budgets cannot see (§3.2) |
| **A domain + DNS API** | ✅ since 2026-08-28 — the console edge (§15.1) needs `CONSOLE_DOMAIN`, `CONSOLE_ACME_EMAIL` and a DNS-API token for lego's DNS-01 (Vercel DNS today; the zone had to move off a host without an API). Public DNS points at the tailnet IP; no public IP was added. **2026-12-10:** the DNS-API token is a renewal dependency with its own clock — the first one (`brain-dns`) was minted with a 90-day expiry, lapsed 2026-11-25, and DNS-01 then fails with `403 Not authorized`. Create it without an expiry, or put the rotation in Tasks; the same value sits in the laptop `.env` and the VM `deploy/compose/.env` |

### Needed per phase

| Phase | What you must provide | Blocking? |
|---|---|---|
| **P0** | **Bun installed** — `curl -fsSL https://bun.sh/install \| bash` (installed; CI and the image pin 1.4.0) | done |
| **P1 – P2** | *nothing — all satisfied* | no |
| **P3** | Credentials for any *real* upstream MCP servers you want fronted | No — fake servers cover local dev and all tests |
| ~~**P4**~~ | ~~IdP account (Auth0/Clerk)~~ **Resolved:** local **Keycloak** container is the P4 IdP (owner, §12 Q6) — `docker compose -f deploy/keycloak/compose.yaml up -d` auto-imports the realm. **No account, no browser signup.** | **No** — fully local |
| **P5** | ~~Azure budget adjustment (§3.2); GitHub↔Entra federated credential~~ **done 2026-08-27** (budgets re-spaced; `brain-deploy` app + id-pinned federated credential; `rg-brain` + `brain-vm` provisioned). Remaining human steps: the three below | Only the Auth0 credential blocks finishing P5 |
| **P6** | **Discord application + bot token**, your Discord user ID | 🔴 **Yes** — blocks P6 |
| **W1.6** (optional) | **OpenAI Admin API key** for the dashboard's spend line — regular keys 403 on the costs endpoint (`api.usage.read` is admin-only). Platform → Settings → Organization → Admin keys; lands as `OPENAI_ADMIN_KEY` in laptop `.env` + VM compose `.env` (`.env.example` carries no line for it — add one; compose and the console read it) | No — the card shows a hint instead |
| **Azure section** (optional, §15.4) | **Billing profile reader** on the billing profile for brain-vm's managed identity, so the dashboard can show the live credit balance — portal → Cost Management + Billing → the billing profile → Access control (IAM) → Add. Subscription Reader does not reach billing scope. Plus the `azure:` block in the private vault's `config/console.yaml` **on the VM** | No — the credit tile says it is unavailable; everything else renders |
| **T2** (the mail tick, §16.8, 2026-10-28) | After PRs A–D deploy: **(1)** re-run `bun scripts/auth0-setup.ts` — it creates the `mail-tick` M2M client (`tools:read tools:write`) and prints the id; the secret goes in the VM's `deploy/compose/.env` as `MAIL_TICK_CLIENT_ID` / `MAIL_TICK_CLIENT_SECRET`; **(2)** add the three policy rules for `<client_id>@clients` to the private vault's `config/policy.yaml` (allow `tasks.propose`, allow `g-*.mail_modify_labels`, deny every other write/admin — the example vault carries the synthetic block) and `docker compose restart gateway`; **(3)** create the `brain/triaged` and `brain/archived` labels once in each Gmail account (a session: `g-x.mail_create_label`); **(4)** optional `config/mail-tick.json` in the private vault (`{"accounts":{"g-x":{"lanes":[…],"hint":"…"}}}`) and `MAIL_TICK_CONFIG=/data/vault/config/mail-tick.json` in `.env`; **(5)** `bash deploy/vm/provision.sh` (writes the units) then by hand `docker compose exec -T gateway bun /app/packages/mail-tick/src/main.ts --dry-run --since 3d`, read it, then the same without `--dry-run`, then `systemctl enable --now brain-mail-tick.timer`. | **No** — proposals from any session work on deploy; the tick waits on (1)–(5) |
| **T1** (tasks, §16) | Three owner-run steps after the merge deploys: **(1)** the `tasks` server entry in the private vault's `config/servers.yaml` **on the VM** (the VM is the only writer, §3.1; copy the example vault's entry — `TASKS_DB_PATH`/`TASKS_TZ` come from compose) and `docker compose restart gateway`; **(2)** re-run `bun scripts/auth0-setup.ts` with a Management credential — it creates the `tasks-reminder` M2M client (`tools:read` only) and prints the id; the secret goes in the laptop `.env` as `TASKS_REMINDER_CLIENT_SECRET`. The script's audience must be the canonical resource URL: it reads `GATEWAY_AUDIENCE`, falling back to `BRAIN_HOOK_AUDIENCE`, and since 2026-09-18 refuses to run with the bare-name default when a URL-identified API already exists (that day's re-run without either variable recreated the retired bare-name API and granted three clients against it — cleaned up by hand); **(3)** on the Mac, `bun packages/tasks-reminder/src/install.ts --client-id <id>` (gateway URL and audience default from `.claude/brain-harness.json`). ~~Optional: `TASKS_TZ=<IANA zone>` in the VM compose `.env`~~ (set to the owner's zone 2026-09-18, §12 Q13) | **No** — the console tab works on deploy; the `tasks.*` tools wait on (1), the reminder on (1)–(3) |

### The three P5 human steps — all done 2026-08-27

1. ~~**Auth0 Management credential**~~ ✅ — the Machine-to-Machine app is named **`mgmt-setup`** in the dashboard (earlier text here said `brain-mgmt`; corrected 2026-10-28), kept for re-runs: its id and secret sit in the laptop `.env` as `AUTH0_MGMT_CLIENT_ID` / `AUTH0_MGMT_CLIENT_SECRET` beside `AUTH0_DOMAIN`, and bun loads `.env` from the repo root, so `bun scripts/auth0-setup.ts` runs with nothing typed. `scripts/auth0-setup.ts` configured the tenant (API + scopes, brain-cli PKCE, brain-hook, agent-runtime, tasks-reminder, mail-tick, grants); end-to-end auth verified from the laptop. The same credential can read a new client's secret through the Management API (`GET /api/v2/clients/<id>?fields=client_secret`), which is how the mail-tick secret reached the VM without being displayed (2026-10-28).
2. ~~**Tailscale**~~ ✅ — brain-vm is `<vm>.<tailnet>.ts.net` (the real name stays out of this public file, §9.2; it lives in the laptop's gitignored `.claude/brain-harness.json` and the VM's compose `.env`). At P5 `tailscale serve` fronted the gateway with TLS; since 2026-08-28 Caddy on the console domain does (§15.1) and `tailscale serve` is off. Tailscale SSH enabled for ops.
3. ~~**GHCR package visibility**~~ ✅ — public; deploys pull.

**Post-P5 hardening (recommended):** a fresh Auth0 tenant lets *anyone* create a tenant user (open database signups + Google social login are on by default), and any authenticated user of a first-party app can mint scoped tokens. The tailnet already stops outsiders from *reaching* the gateway, so this is defense-in-depth, not an open door. These are **tenant-level connection settings, not per-app** — the surface they protect is `brain-cli`'s login page. **Order matters — create your user before locking the door:** (1) User Management → Users → Create User (email + password, connection `Username-Password-Authentication`) — the account the owner logs into the brain with; (2) Authentication → Database → Username-Password-Authentication → **Disable Sign Ups**; (3) Authentication → Social → **google-oauth2** → delete it or untick all apps (skip if the owner prefers logging in *with* Google — then the first login creates the Google-backed user instead of step 1, and the connection stays). Longer-term, the §4.5 policy can additionally pin `principal` to the owner's `sub`.

### Setting up the Discord bot (P6)

Fifteen minutes, all in the browser.

**1. Create the application.** [discord.com/developers/applications](https://discord.com/developers/applications) → **New Application** → name it (this is what shows in the member list).

**2. Get the bot token.** **Bot** tab → **Reset Token** → copy immediately. Shown once. This is `DISCORD_BOT_TOKEN`.

**3. Leave privileged intents OFF.** On the same tab you'll see *Message Content Intent*. `MESSAGE_CONTENT` gates reading message text in **guild channels**; DMs to your bot are exempt. Since the plan is DM-only (§12 q5), leave it off — fewer permissions, and it avoids the verification requirements that kick in at scale. If you later want the bot reading a channel, that's when you enable it.

**4. Generate the invite URL.** **OAuth2 → URL Generator** → scope **`bot`** → permissions: *Send Messages*, *Read Message History*, *Embed Links*. That's enough; the Approve/Deny buttons in §6.2 are message components and need no extra permission.

**5. Create a private server and invite the bot.** This step is non-obvious and people get stuck on it: **Discord will not let you DM a bot unless you share a server with it.** So make a throwaway server (**+** in the sidebar → *Create My Own*), open the invite URL from step 4, and add the bot there. Once you share that server, DMs work. You can also just talk to it in a channel on that server — with one member it's equivalent, though §6.5 rates guild channels `low` trust and DMs `medium`, so DM if you want write operations to need one less confirmation.

**6. Copy your user ID for the allowlist.** Discord **Settings → Advanced → Developer Mode** ON, then right-click your own name → **Copy User ID**. This is `DISCORD_USER_ID`. §6.2 ignores every other sender outright, so this value is what makes the bot invisible to anyone else.

```bash
# vault/.env
DISCORD_BOT_TOKEN=...      # step 2 — rotate via Reset Token if ever exposed
DISCORD_USER_ID=...        # step 6 — the entire allowlist
DISCORD_GUILD_ID=...       # optional, if using a channel rather than DMs
```

*(Nothing reads these yet — P6 is unbuilt and `.env.example` carries no `DISCORD_*` lines. The names are the plan, recorded here so the walkthrough is complete when the day comes.)*

> **The token is a full bot credential.** Anyone holding it controls the bot. It lives in `vault/.env`, which is gitignored inside a repo that is itself gitignored (§9.1) — but if it ever leaks, Reset Token immediately invalidates the old one.

### Things only you can ever do, at any phase

- **Re-consent each Google account once for filter control** (2026-09-18): `bun scripts/google-auth.ts <short-name> <email>` again — the scope set grew by `gmail.settings.basic`. Until then that account's `mail_*_filter` tools 403; everything else keeps working on the old token. **Where the token lands:** the script runs `brain secret set google/<short-name>` against whatever `BRAIN_VAULT_PATH` names *on the machine running it* — the laptop. Under one vault, one writer (§3.1) the laptop clone never reaches the VM, so the token has to be set on the VM as well: Tailscale SSH in and run `docker compose exec -T gateway bun /app/packages/cli/src/main.ts secret set google/<short-name>` with the refresh token on stdin — the same command as W2's owner-run secrets copy (the VM's store has its own master key at `/data/vault/secrets/master.key`; records do not transfer between stores). An earlier version of this line said the VM would "pick it up on its next vault pull"; nothing pulls, and following it strands the token on the laptop.
- **Click "Allow" on OAuth consent screens.** The gateway generates the URL and handles everything after the redirect — but the consent itself is a human act. This is by design, not a limitation.
- **Accept terms of service** for any provider.
- **Enter payment details** anywhere.
- **Approve `brain lint` proposals** and review the `quarantine/` folder. Deliberate: §5.9 emits proposals, never mutations.
- **Confirm Time Machine covers `~/brain`** and isn't excluding it (§9.1). Until this is true, the vault is one disk failure from total loss.

### Things you might assume you need but don't

| Assumption | Reality |
|---|---|
| A vector DB or embedding provider | §1 — none, unless `brain eval` later demands it |
| A domain, ever | ~~Not needed — no public IP means no TLS~~ **Needed since 2026-08-28** for the console edge (§15.1): a real hostname in a browser wants a real certificate. Public DNS → tailnet IP, DNS-01 certificate, still no public IP. The *public* webhook only returns with WhatsApp |
| `age` installed for secret encryption | **Dropped.** `secrets-file` uses `node:crypto` (scrypt + AES-256-GCM) instead — one less install, one less binary in the container, no behaviour lost |
| `better-sqlite3`, a test runner, a transpiler | **All dropped** — `bun:sqlite`, `bun test`, and native TS replace them (§10) |
| Real upstream credentials for development | Fake MCP servers cover P3 and every test |
| A second GitHub repo for the vault | ~~§9.1 — local git repo, no remote until P5~~ done 2026-08-27: private `mars-flat/brain-vault` |
| Azure adapters (Key Vault, Storage Queue, Blob) | One VM runs fine on `secrets-file` / `queue-sqlite`; `ObjectStore` has no adapter because nothing needs one. Build the ports, skip the adapters (§3) |
| Caddy, TLS certs, a static IP | ~~Dropped~~ **Caddy and a Let's Encrypt certificate are back** for the console edge (2026-08-28, §15.1 — `deploy/compose/Caddyfile`, `deploy/vm/certs.sh`, daily renewal timer). The static IP stays dropped: the edge is reachable only over the tailnet |

---

---

[← Index](./README.md)
