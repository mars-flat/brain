# The Web Console

> Part of [`architecture/`](./README.md). Section numbers (§N) are stable across files — grep them.

## 15. `packages/console` — the authenticated vault viewer + ops dashboard

Added post-P5 (W1, 2026-08-27). Behind one login on one real domain: the
root redirects to **`/tasks`** — the owner made tasks the front door on
2026-09-18 (§16.4), the graph having held it since 2026-08-28; `/graph` is
the **typed graph**; `/vault` is the **live vault**, rendered read-only, with the
node index and the episode timeline behind one nodes/episodes toggle;
`/dashboard` is the **ops hub** for everything running behind the brain. The concrete
hostname, tenant, and tailnet names are deployment config and never appear
in this public repo (§9.2/§9.4) — examples below use placeholders.

### 15.1 Exposure model: a real domain that only the tailnet can reach

The §3.1 posture (zero public ingress) survives contact with a public
domain: public DNS points `console.example.com` at the VM's **tailnet IP**.
Anyone can resolve the name; only tailnet devices can route to it. TLS is a
real Let's Encrypt certificate obtained via **DNS-01** (which needs a DNS
API, not reachability — the domain's DNS host must have one; GoDaddy's is
closed to small accounts, which forces the zone onto an API-capable host
first). Caddy fronts 443 and proxies to the loopback-bound services — it
subsumes `tailscale serve`, and `GATEWAY_RESOURCE` migrates to the real
domain. *Implemented:* Caddy runs under the compose profile `edge`
(production-only; dev stacks never interpolate it), serving a certificate
that `deploy/vm/certs.sh` obtains and renews via lego DNS-01 with a
daily systemd timer — vanilla Caddy image, no DNS plugin build. *The
renewal never worked until 2026-12-10:* the script spoke lego v4's CLI to
the pinned v5 image (flags before the subcommand, a `renew` verb v5 does
not have), so every timer run since 2026-09-01 exited 1 unseen and the
first certificate expired on 2026-11-26, taking `/mcp` and the console
down for every client. Three things changed: the v5 invocation
(`lego run …`, which obtains and renews), `caddy reload --force` (a plain
reload is a no-op on an unchanged Caddyfile, so Caddy would have kept the
old certificate in memory), and the cadence — monthly left no retry
inside lego's 30-day renewal window. The DNS-API token is the other half:
the original one carried a 90-day expiry and lapsed the day before the
certificate did (§13). Documented escalation if a no-tailnet device ever matters:
Cloudflare Tunnel + Access, addable without touching the app.

The window to know about: between the registry delegation flip and the new
DNS host serving the zone, fresh resolver lookups SERVFAIL. It cannot be
pre-warmed; schedule migrations for quiet hours.

### 15.2 Auth: OIDC session on top of the network gate

Same trust chain as the gateway (§4.3), different grant: the console is a
**confidential authorization-code + PKCE client** against the same IdP
tenant; the id_token verifies against the issuer JWKS (jose); the session
is a stateless HMAC cookie (HttpOnly, SameSite=Lax, 7d) so deploys never
log the owner out. `CONSOLE_ALLOWED_SUB` (a comma-separated list of
subjects, in practice one) pins the console to the owner's identity — any
other authenticated user gets a 403 at `/callback` *that shows their sub*
(pinning requires learning the sub once); a cookie carrying an unpinned
sub gets a plain 403 on every other route. Dev stack runs the same code
against the compose Keycloak; only env differs. Logout clears the cookie
and lands on a **local** signed-out page rather than bouncing to `/login`
— the IdP's SSO cookie would silently re-login and make the button a
no-op; ending the IdP session too is offered as an explicit link
(`end_session_endpoint` from discovery, when the issuer publishes one).

### 15.3 The viewer: render the source of truth, don't mirror it

No static site generator, no Obsidian Publish, no rebuild step: the console
reads the same `/data/vault` (and FTS5 index) the consolidator maintains,
via `@brain/brainstore` — parsing, wikilink vocabulary, and search already
existed; the viewer is a thin server-rendered layer (marked + a CSS file's
worth of style, CSP `default-src 'self'; style-src 'unsafe-inline';
img-src 'self' data:; form-action 'self'` — inline `style=` attributes are
admitted for the hand-rolled SVGs, nothing else is — zero external assets). Node pages
show summary/body with `[[wikilinks]]` resolved to viewer links, typed
edges both directions, pins, and provenance; plus index-by-type, the
episode timeline, and FTS5 search. The index and timeline share the one
`/vault` tab behind a segmented nodes/episodes toggle — episodes stopped
being a standalone section (owner's call, 2026-08-28; the old `/episodes`
route 302s to the vault tab). The graph tab at `/graph` (owner-requested,
2026-08-28 — ends the §15.5 deferral; it was the root route from that day
until 2026-09-18, when the owner made tasks the front door and the root
became a redirect to `/tasks`, §16.4) renders the typed graph itself: a hand-rolled force
layout on a canvas, no library — the CSP admits only same-origin scripts,
and at vault scale O(n²) repulsion is nothing. Data ships as `/graph.json`
from `loadGraph()`; nodes are sized by degree, colored by a fixed
type→slot mapping from a CVD-validated categorical palette (both console
surfaces; identity never rides color alone — hover cards, a
type-toggle legend, and the index page as the table view). Superseded
nodes render faded. Hover traces a node's edges — direction-colored,
labeled, with a summary-bearing card — **without touching opacity**: the
owner wants the graph steady under the cursor (2026-08-28), so the eased
dim serves only the search filter, and base edge opacity sits higher
instead. Click opens the node page. An
Obsidian-style settings panel (localStorage-persisted) drives display
(arrows, node size, link width, label density, animate) and forces
(repel, link distance, center pull), plus a node search filter. **The console never writes the vault** — the single-writer
consolidator remains the vault's only writer (§5.7); read-only there is a
code-level discipline (SQLite WAL needs fs write access even for readers).
*Amended 2026-09-18:* the console does write one thing — the **tasks
store**, its own SQLite file beside the vault (§3.1) — through the one
write path described in §15.7. The vault rule is unchanged.

*Design rules (2026-10-27):* the look and feel of every console surface
— tokens, layout patterns, the button hierarchy, the script policy that
keeps the forms-first baseline — is the `brain-console-design` skill
(`.claude/skills/`), by the same logic as `architecture-sync`: judgment
that the code cannot carry. The owner's direction it encodes: a clean
operational dashboard, never a landing page.

### 15.4 The dashboard: links + live truth + expiry radar

Tiles are server-side fetches, briefly cached, individually degradable — an
unreachable source renders a warning, never a broken page: gateway health
(PRM probe), vault stats + last commit/push, consolidation queue and batch
depth (§5.8 tables), last deploy (GitHub API), and **credential expiries**.
Links and expiry items come from the private vault (`config/console.yaml`),
not the repo. The expiry tile grades urgency (green/amber/red by days
left); the standing items it exists for: the DNS-API token (~90d) and the
VM's Tailscale node key (~180d unless expiry is disabled per-machine).

Two sections grew out of that config file (W1.6, 2026-08-28):

**Service cards** — one card per external SaaS the system leans on, from a
`services:` list in the same private config: the account the owner signs
in with, the official console link, per-credential expiry rows (same
grading), and an optional **live probe** the console runs server-side.
Probes exist only where no new secret is needed: `azure` confirms ARM
answers via the VM's system-assigned managed identity (IMDS; falls back to
the az CLI on a dev laptop) and links to the azure section below, which
holds the detail. `oidc` checks
the console's own issuer discovery; `openai`/`vercel` validate keys the
env already carries (compose passes them through, absent = config-only).
The openai card adds month-to-date spend when `OPENAI_ADMIN_KEY` is set —
the costs endpoint rejects regular keys (403, `api.usage.read` is
admin-only), so this is a separate, optional credential (§13). Probe
results cache 5 min on success but only 30 s on failure, so a probe that
failed once at container start recovers fast instead of pinning the card.
A manual "refresh all cards" button drops every tile and probe cache —
server-throttled to one forced refresh per minute so upstream APIs never
see a button-mash.
The managed identity needs a one-time Reader grant at subscription scope —
an owner-run `az role assignment create` (IAM changes stay human).

**The azure section** (2026-12-17, owner-requested) — credits, budgets,
daily spend, and one card per machine, from the `azure:` block of the same
private config. Two ideas carry it. **(1) A planned machine and a tracked
machine are one config entry.** `planned:` names a resource group, a size
and the intended hours; while no VM exists there the card reads
"proposed" with its estimate, and when one appears the same card shows
live state, hours and cost against that estimate — nothing to redeploy.
The resource group is the join key because it also collects the disk and
IP a VM name would miss. **(2) Every slice degrades alone.** Machines,
budgets, costs and credits are separate fetches, and a failed refetch keeps
the last good value with a note, because Cost Management throttles hard;
its two queries cache 4 h and are sent one after the other, budgets and
credit cache 30 min, power state 2. A 429 from Cost Management is waited
out, never retried: five minutes, doubling to two hours, and never less
than its retry-after headers ask, because a rejected request still counts
against the quota (measured 2026-12-17: the per-client quota read zero
while the hourly one was 597 of 600). One throttled query holds the other
back, and the refresh button refetches a cost query at most every 15 min
and not at all during a wait. Month-end and runway figures are the
console's own arithmetic (the last seven settled days, floored at the plan
for a machine too new to have history), not Azure's forecast, which cannot
know about a machine that does not exist. An earlier revision of this
chapter said the sponsorship subscription reports spend as zero; it now
reports real CAD figures. Subscription Reader covers everything except the
credit balance, which lives at billing scope and needs a separate *Billing
profile reader* grant (§13); without it that one tile says so. The
`schedule` field is display only — the console never starts or stops a VM.

**Gateway call analytics** (W1.7, 2026-08-28, owner-requested) — a
mini-Datadog section: stat tiles, hourly ok/error/blocked bars, top tools
with latency percentiles, and the latest calls, over a trailing 7-day
window. The source is the gateway's own hash-chained audit log (§4.2),
read straight from `_index/audit.jsonl` on the vault mount — no new
endpoint, no cache to warm, and the panel keeps working while the gateway
is down. The gateway now stamps `ms` (upstream duration) on call/error
audit events to feed it. Two deliberate scope lines: **7 days is the view
window, not retention** — the owner asked for 7-day logs; deleting audit
lines would break the hash chain's nothing-was-ever-removed proof, so the
file stays append-only (~KBs/year at real volume) and the window lives in
the renderer. And the panel sees only *this* gateway's MCP traffic —
direct CLI runs and the consolidator never transit it; their trail stays
the ledger and vault git history. (Until 2026-09-17 laptop sessions inside
`~/brain` didn't transit it either — their project-scope stdio gateway kept
a per-machine audit chain in a gitignored `_index/`, never synced, which the
owner confirmed on 2026-09-01; that gateway is gone since the one-writer
change, so every session's calls now land here.) Charts are server-rendered inline SVG themed by the
page's CSS variables (the CSP admits no chart library); the outcome trio
is CVD-validated against both surfaces, with legend labels, per-bucket
titles, and the table as non-color carriers.

**MCP upstream status** — deliberately separate from service cards (SaaS ≠
MCP servers): the roster comes from the same private `servers.yaml` the
gateway reads, live state from a new unauthenticated gateway endpoint
`GET /healthz/upstreams` (pool status: up/down, tool count, last error).
Internal in practice — the edge routes only `/mcp*` and PRM to the
gateway, so the endpoint never leaves the compose network. A roster row
the gateway doesn't report renders "not loaded" (restart to pick up
config); an unreachable gateway degrades the whole section to roster-only.

### 15.5 Deliberately not built

Secret *reveals* in the browser wait until the need is proven — `brain
secret` on the box covers it, and the master key stays off the VM's web
path meanwhile. The sketch, preserved here from the retired draft: the
page carries names and metadata only; a reveal is click → fresh IdP
re-auth (`max_age=300`, the web analog of §4.3 step-up) → value fetched
over the authed channel with `Cache-Control: no-store` → clipboard-copy
button → wiped from the DOM after ~30 s, never rendered into initial HTML
or a GET URL; every reveal appends who/which/when — never the value — to
the hash-chained audit (§4). Also skipped: SPAs, ~~graph
visualizations (v1)~~ *(deferral ended 2026-08-28: the owner asked; built
server-light in §15.3 — the pages stay server-rendered, the graph is the
one canvas)*, and any new secret storage.

### 15.6 The architecture tab

`/architecture` renders the whole system as one server-side SVG — no
external assets, themed by the page's CSS variables, hand-authored from
small box/arrow helpers in `architecture.ts`. It deliberately duplicates
the §2 mermaid overview at higher fidelity (edge, auth, deploy, and cost
planes included): the console is where the owner actually looks, and a
map you can open next to the dashboard earns its duplication. Hostnames
and accounts stay out — the file is public (§9.4), so the diagram uses
placeholders where the truth is private. When the architecture moves,
this page is part of keeping the docs true (`architecture-sync`).

---

---

### 15.7 The one write path

Added 2026-09-18 with the tasks tab; recorded here because it changed a
console invariant, not because of what it writes (the tab itself is
package documentation — `packages/tasks/README.md` §16.4). "The console
never writes" became "the console never writes **the vault**". The tasks
store is the one thing it writes, and that path carries its own defence,
because `SameSite=Lax` on the session cookie is most of CSRF protection
but not all of it:

- **POST and 303-redirect**, so a refresh never repeats a write — the
  pattern the dashboard's refresh button already used. Forms work without
  script.
- **A token in every mutating form**, bound to the session: an HMAC of
  `sub` + expiry under the session secret, so there is nothing to store
  server-side.
- **Same-origin proof on every POST** via `Origin` (or `Referer`), and
  `form-action 'self'` in the CSP.
- A POST failing either check is a 403 page, never a write. Store rule
  violations come back as a notice on the page the user came from; the
  store's transactions mean a refused write is a no-op, never a half-write.
  Ids are opaque UUIDs, rejected by regex before SQL.

Any future console write — there is none planned — goes through the same
three checks or does not ship.

---

[← Index](./README.md)
