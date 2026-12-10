**Live MCP URL:** _TODO after deploying to my own Cloudflare account: `https://learn-mcp-step-07.mehreen676.workers.dev/mcp`_

# Step 07 — Multi-Tenant MCP Servers and Databases

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 07](https://img.shields.io/badge/Step_07-Multi--Tenancy-6C3483?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Hyperdrive](https://img.shields.io/badge/Cloudflare_Hyperdrive-Shared_+_Dedicated-F38020?style=for-the-badge)
![Neon](https://img.shields.io/badge/Neon_Postgres-Shared_+_Dedicated_DB-00E599?style=for-the-badge)
![D1](https://img.shields.io/badge/Cloudflare_D1-Auth_DB-F38020?style=for-the-badge)
![KV](https://img.shields.io/badge/Workers_KV-Settings_Cache-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-66%2F66_Passed-2ECC71?style=for-the-badge)

## What I built

Step 06's production sales server, deployed as its own Worker
`learn-mcp-step-07`, made **multi-tenant by design**: one deployment
now serves many companies, each company kept apart by an isolation
model chosen for its kind, with **one tenant context** carried
through every call. The full decision record is in
[`TENANCY.md`](TENANCY.md); the short version:

- **The isolation decision.** Most companies (the **shared tier**)
  stay on step 06's arrangement — shared tables in one Neon
  database, `org_id` on every row, forced row-level security, the
  company set per transaction. One **enterprise tier** company (the
  large retailer) gets its **own dedicated Neon database**. Schema
  per tenant was compared and rejected (details and the full
  comparison table in TENANCY.md).
- **One tenant context per request** (`src/tenant.ts`): the module
  resolves `{ orgId, userId, role, tier }` once per request and
  hands it to every handler. The company and user come **only from
  the verified token** (the user picked the company when they
  connected; a token speaks for one company for its whole life, and
  there is no switch-company tool). Membership and role are
  **re-checked against D1 on every request**, so a removed member's
  next call is refused and a demoted admin loses admin tools on the
  next call. The **tier** is read from the organization record (D1
  migration `0001_tenant_tier.sql`; existing companies default to
  `shared`). No tool, resource or prompt takes a company or user id
  as input — a test scans every tool's schema and proves it.
- **Tenant-scoped helpers** every later step reuses:
  `tenantKey(ctx, …)` builds KV keys as `org:<orgId>:…` (and refuses
  unsafe parts), `tenantObjectName(ctx)` builds Durable Object names
  (`org:<orgId>`, or `org:<orgId>:user:<userId>`), and the
  `TenantEnvelope` type (`{ orgId, userId, requestId }`, with
  `makeTenantEnvelope` / `assertEnvelopeMatches`) stamps queue
  messages, Workflow params, tasks and events so background work
  carries its company and is re-checked when handled.
- **Company tools** (five new, twelve total): `list_my_companies`
  (only the caller's companies, with role + tier, the token's
  company marked active, and the honest instruction that switching
  companies means reconnecting), `get_company_settings` and
  admin-only `update_company_settings`, and admin-only
  `invite_member` and `remove_member`.

## How the router picks a database

```
verified token ──► tenant module (src/tenant.ts)
                   { orgId, userId, role, tier } — membership + role
                   re-read from D1 member table, tier from the
                   organization record, on EVERY request
                        │
                        ▼
              tenant router (src/db/router.ts)
                   tier = shared     ──► HYPERDRIVE binding
                                          ──► shared Neon database
                                              (branch step-07),
                                              shared tables + RLS
                   tier = enterprise ──► HYPERDRIVE_DEDICATED binding
                                          ──► that company's OWN
                                              Neon database,
                                              same migrations,
                                              same RLS inside
                        │
                        ▼
              tools run inside forTenant on the routed executor —
              tool code never knows which tier it is serving
```

- The Worker holds **no connection string** (AGENTS.md, from step
  7): Neon is reached only through the two Hyperdrive configs, both
  with **query caching off**. Only the migration scripts use the
  owner's connection string, read from the environment.
- The **same numbered migrations run on every tenant database**:
  `npm run db:migrate:all-tenants` (new script) applies
  `db/migrations/` to the shared database and every dedicated one,
  each recording its own `schema_migrations`. Migration **0004**
  adds the `tenants` registry (one row per company a database
  serves: `org_id`, `tier`, `database_binding`) and
  `company_settings`, both RLS-forced with the tenant policy;
  `stockroom_app` may only read `tenants`, and gets
  SELECT/INSERT/UPDATE on `company_settings` (still no DELETE, no
  TRUNCATE).
- A company's **settings** (currency, fiscal-year start month,
  sales threshold) live in its own database's `company_settings`
  row and are **cached in Workers KV** (this step's own namespace,
  `learn-mcp-step-07-settings`) under the tenant-scoped key
  `org:<orgId>:settings`. An admin's update writes the row inside
  `forTenant` and **deletes the cache key**, so the next read is
  fresh — and one company's cached settings are unreachable from
  another company, because the key is built from the caller's own
  context and no input can name a key.

## A company's life: invite, switch, remove

- **Invite** (`invite_member`, admin only) writes a **pending
  invitation** row in D1, scoped to the caller's company — through
  the auth database directly, because the organization plugin's
  endpoints expect a signed-in browser session, not the connector's
  OAuth token, so the tool checks the caller's admin role itself.
  The honest limits (also in TENANCY.md): **the server sends no
  email**, and an invitation can be accepted only by a signed-in
  user whose **verified email matches** it. Inviting someone who is
  already a member is a clear error.
- **Switch:** there is deliberately no switch tool. To work in
  another company the user disconnects and reconnects, choosing
  that company at sign-in; `list_my_companies` explains this.
- **Remove** (`remove_member`, admin only, target named by email —
  the same identifier invitations use) deletes the membership row.
  Because membership is re-checked per request, the removed
  person's **very next call is refused with 403**, even though
  their token has not expired — this closes the gap book lesson
  18.14 leaves open. An admin cannot remove themselves, and company
  B's admin removing company A's member by email gets the plain
  "not a member of your company" answer, with the membership
  untouched.
- **Per-company SSO** (the retailer's own sign-in) is the README's
  optional extension: TENANCY.md documents how Better Auth's SSO
  plugin would link the retailer's OIDC provider to its
  organization, and how it differs from step 04's sign-in. It is
  **documented, not built** — registering a provider honestly needs
  the retailer's real IdP to test against, and an untested provider
  record would be decoration. Nothing in this step's isolation
  depends on it.

## Proving the data stays apart: `test/tenancy/`

The cross-tenant suite acts as one company and tries every way
across the line; **every attempt must fail**, in two halves:

- **Node (`test/tenancy/tenancy.test.ts`, 12 tests)** — two real
  Postgres instances (PGlite) with the same migrations 0001–0004:
  the shared database holding only the shared company, the
  dedicated one only the enterprise company. The router sends each
  company to its own database (75 orders / revenue **351160**
  shared; 25 / **79510** enterprise); each database's `tenants`
  registry names only its own company; a shared-tier context aimed
  at the dedicated database finds nothing (and vice versa); guessed
  order ids read as not-found in both directions; `create_order`
  with the other company's customer fails identically; a query with
  its WHERE clause removed is still scoped by RLS (75 as the shared
  company, **0** as the enterprise company inside the shared
  database, mirrored 25 / 0 in the dedicated one); a forged
  `order://<id>` resource URI resolves to nothing; the tenant
  helpers are unit-tested (key prefixing, unsafe parts refused,
  envelope mismatch refused); direct KV key access across companies
  finds nothing; settings updates land only in the writer's own
  database and clear only the writer's cache key.
- **Workers (`test/tenancy/tenancy-workers.test.ts`, 9 tests)** —
  through the real Worker against local D1 + KV: a token claiming a
  company the user doesn't belong to is refused with **HTTP 403**
  before any tool runs; `list_my_companies` returns only the
  caller's companies (a two-company user sees both, token's company
  active, in both directions); no tool's schema accepts a company or
  user id; a member cannot invite / remove / update settings (403),
  an admin's invitation lands only in their own company; a foreign
  admin cannot remove another company's member; a removed member's
  next call is 403; a demoted admin loses the admin tool on the
  next call; self-removal is refused; the two companies' settings
  sit in the real KV binding under distinct org-prefixed keys.

## Files in this step

- `TENANCY.md` — **new:** the decision record (isolation-model
  comparison, the shared + dedicated choice, the data-touch map,
  the company's life, the SSO extension, the test results).
- `src/tenant.ts` — **new:** the tenant module (context resolution,
  `tenantKey`, `tenantObjectName`, `TenantEnvelope`,
  `makeTenantEnvelope`, `assertEnvelopeMatches`, admin helpers).
- `src/db/router.ts` — **new:** the tenant router (context → the
  shared or dedicated executor; binding name per tier).
- `src/db/settings.ts` — **new:** per-company settings (Postgres
  source of truth, KV cache, cache cleared on update, registry read).
- `src/index.ts` — the Worker: tenant context resolved per request
  and handed to all **twelve** tools; the executor now comes from
  the router (Hyperdrive only, no `DATABASE_URL` fallback); the
  five company tools added.
- `src/db/neon.ts` — the production executor, Hyperdrive-only now.
- `src/db/queries.ts` — step 06's query layer, unchanged in
  behaviour (it already took the company from its caller).
- `db/migrations/0004_tenants_and_company_settings.sql` — **new:**
  the `tenants` registry + `company_settings`, RLS-forced, minimal
  grants, demo companies registered as shared-tier.
- `migrations/0001_tenant_tier.sql` — **new (D1):** the `tier`
  column on `organization` (`shared` default, `enterprise` for a
  dedicated company).
- `scripts/migrate-all-tenants.ts` — **new:** runs the numbered
  migrations across every tenant database (owner strings from the
  environment only). `scripts/migrate.ts` and
  `scripts/copy-demo-company.ts` are unchanged.
- `test/tenancy/tenancy.test.ts`,
  `test/tenancy/tenancy-workers.test.ts` — **new:** the
  cross-tenant suite above.
- `test/business.test.ts` — step 06's suite, adapted: migration
  0004 applied, `describe_schema` now also returns `tenants` and
  `company_settings`. `test/index.test.ts` — adapted: D1 migration
  0001 applied, twelve tools listed, the settings tools join the
  "clear error when no database is reachable" check.
- `vitest.config.ts` — the two projects now include the tenancy
  files; local placeholder connection strings for BOTH Hyperdrive
  bindings.
- `wrangler.jsonc` — this step's own Worker `learn-mcp-step-07`,
  `compatibility_date: "2026-12-03"`, the `AUTH_DB` D1 binding
  (placeholder id), TWO Hyperdrive bindings (`HYPERDRIVE`,
  `HYPERDRIVE_DEDICATED`, placeholder ids), the `SETTINGS_KV` KV
  binding (placeholder id), the `BETTER_AUTH_URL` var, and **no
  connection string anywhere**.
- `package.json` / `package-lock.json` — the pinned step 06 stack,
  unchanged versions (`better-auth` family **1.7.29**, `agents`
  0.34.1, `@modelcontextprotocol/server` **2.4.0**, `pg` **8.16.3**,
  `zod` 4.6.7); **no new dependencies**; one new script
  (`db:migrate:all-tenants`).
- `.dev.vars.example` — placeholders only: `BETTER_AUTH_SECRET`,
  `BETTER_AUTH_URL`, the two Hyperdrive local connection-string
  variables, and the migration scripts' owner strings explained.
  There is no `DATABASE_URL` secret for the Worker any more.

## Setup values this step uses

These are configuration values, each with a placeholder in the
committed files:

- **Neon branch** — this step uses its own branch **`step-07`**,
  created from the `step-06` branch (the shared database). Apply the
  business migrations (now including 0004) with
  `DATABASE_URL=<that branch's OWNER connection string> npm run db:migrate:neon`.
- **Dedicated Neon database** — the enterprise company's own
  database (its own Neon database/branch on the account); apply the
  same migrations to it and to the shared branch with
  `SHARED_DATABASE_URL=<shared owner string> DEDICATED_DATABASE_URLS=<dedicated owner string> npm run db:migrate:all-tenants`,
  then register the enterprise company in its `tenants` table with
  tier `enterprise` / binding `HYPERDRIVE_DEDICATED` and set its
  organization `tier` to `enterprise` in D1.
- **Hyperdrive config ids** — `wrangler.jsonc` carries
  `TODO_REPLACE_WITH_YOUR_SHARED_HYPERDRIVE_CONFIG_ID` and
  `TODO_REPLACE_WITH_YOUR_DEDICATED_HYPERDRIVE_CONFIG_ID`. Create
  each config against its database's connection string **as the
  `stockroom_app` role** (password set account-side, a secret that
  appears nowhere in this repo), with **query caching off**, and
  paste the ids in place of the placeholders.
- **D1 database id** — `wrangler.jsonc` carries
  `TODO_REPLACE_WITH_YOUR_D1_DATABASE_ID` for `AUTH_DB` (database
  name `learn-mcp-step-07-auth`); create it with
  `npx wrangler d1 create learn-mcp-step-07-auth`, paste the id,
  and apply both auth migrations (`npm run db:migrate:local` /
  `db:migrate:remote`).
- **KV namespace id** — `wrangler.jsonc` carries
  `TODO_REPLACE_WITH_YOUR_KV_NAMESPACE_ID` for `SETTINGS_KV`
  (namespace `learn-mcp-step-07-settings`); create it with
  `npx wrangler kv namespace create learn-mcp-step-07-settings` and
  paste the id.
- **`BETTER_AUTH_SECRET` / `BETTER_AUTH_URL`** — as in step 06: a
  long random secret via `wrangler secret put BETTER_AUTH_SECRET`;
  the URL var is
  `https://learn-mcp-step-07.mehreen676.workers.dev`.

## How to run and test

```bash
cd step-07-multi-tenancy
npm install
npm run db:migrate:local   # create the local D1 auth tables (0000 + 0001 tier)
SHARED_DATABASE_URL=<shared owner string> DEDICATED_DATABASE_URLS=<dedicated owner string> npm run db:migrate:all-tenants   # business tables + RLS + tenants/settings on every tenant database
npm run dev                # local Worker on http://localhost:8787, MCP at /mcp
npm test                   # 66 tests: Workers-runtime suites + PGlite business/tenancy suites
npm run typecheck          # wrangler types && tsc
npm run deploy             # wrangler deploy — once the setup values above are in place
```

## Verified locally (2026-12-04, before deployment)

- `npm run typecheck` — passes (exit 0).
- `npm test` — **66 of 66 tests pass, fully offline**:
  - **15 Workers-runtime tests** (`test/index.test.ts`): step 06's
    suite adapted — 401s with the discovery challenge, discovery
    documents (CIMD advertised, DCR fallback), exactly **twelve**
    tools listed, the eight database tools (now including both
    settings tools) answering with a clear recoverable error when
    no real database is reachable, member-vs-admin
    `list_company_members`, sign-up creating user + company + admin
    membership, the CIMD transport cases.
  - **9 Workers tenancy tests** (`test/tenancy/tenancy-workers.test.ts`):
    the auth-layer half of the cross-tenant suite (see above).
  - **30 Node tests** (`test/business.test.ts`) against PGlite with
    the real migrations 0001–0004: step 06's suite still passes
    (schema — now seven public tables including `tenants` and
    `company_settings` — the ten questions, pagination, summaries,
    atomic `create_order`, the RLS data matrix, the query check).
  - **12 Node tenancy tests** (`test/tenancy/tenancy.test.ts`): the
    data-layer half of the cross-tenant suite (see above) — two
    databases, the router, RLS with the WHERE clause removed,
    settings isolation, and the tenant helpers.
- `wrangler dev` smoke test with direct HTTP calls, the Worker
  pointed at **two genuinely running local Postgres instances**
  (two PGlite socket servers, all four real migrations applied to
  each, the shared one holding only `org-demo-a`, the dedicated one
  only `org-demo-b` — local stand-ins for Neon, **not** Neon
  connections; the Hyperdrive paths were exercised through
  Miniflare's local Hyperdrive emulation, one binding per database):
  - Without a token, `/mcp` answered **HTTP 401** with the
    `WWW-Authenticate` discovery challenge.
  - With the shared company's admin token: `tools/list` returned
    the twelve tools; `list_orders` returned the shared database's
    orders; `get_company_settings` returned the defaults (USD);
    `update_company_settings` set currency **PKR** / threshold
    **1000**, and the next read returned the new values.
  - With the enterprise company's admin token — routed through the
    **dedicated** binding to the second database: `list_orders`
    returned that database's own orders (B-2001…), `get_sales_summary`
    totalled **79510** over its 25 orders, and
    `get_company_settings` returned its own untouched **USD**
    defaults — the shared company's PKR update did not leak across.
  - `list_my_companies` for the shared admin showed its company as
    shared tier and active, with the reconnect-to-switch note.
  - The dev server and both local Postgres instances were stopped
    afterwards, and the smoke artifacts (`.dev.vars`, `.wrangler`,
    seed files) were removed.
- **Not verified locally, by nature:** real Neon databases (the
  shared branch and the dedicated enterprise database), real
  Hyperdrive configs, the real KV namespace, and the real
  Claude/ChatGPT OAuth sign-in against the deployed server — all
  account-side setup, listed above with placeholder ids in the
  committed config. Everything those depend on — discovery, JWKS,
  token verification, per-request membership/role/tier resolution,
  the router, the exact SQL, RLS policies and KV keying — is covered
  by the tests and the smoke test above. Per-company SSO is
  documented in TENANCY.md as the optional extension and is not
  built (see above).

## Roman Urdu me samjhaya gaya (judges ko explain karne ke liye)

- **Ye hai kya?** Ab ek hi server **bohat si companies** ko serve
  karta hai, aur har company ka data dusri se **bilkul alag** hai.
  Ye step multi-tenancy ko poori architecture bana deta hai.
- **Tenant context kya hai?** Har request ke shuru me server
  **verified token** se nikaalta hai: ye kis company ka banda hai,
  us ka role kya hai, aur company kis tier par hai. Ye teen cheezen
  har tool ko milti hain. Company kabhi tool ke argument se nahi
  aati — model chahe jo marzi bheje, company token wali hi rahegi.
- **Shared aur dedicated me farq?** Chhoti companies **shared
  database** me rehti hain: ek hi table set, har row par company ka
  naam (`org_id`), aur database ki apni policy (RLS) jo dusri
  company ki rows chhupa deti hai — sasta aur asaan. Bari enterprise
  company ko **apna alag database** milta hai: us ka data dusri
  database me hai hi nahi. Dono par **same migrations** chalti hain,
  aur beech me **router** hai jo tier dekh kar sahi database chunta
  hai — tools ko pata hi nahi chalta ke wo kis tier par hain.
- **Member remove ho to?** Har request par membership **dobara
  check** hoti hai, is liye admin jis ko remove kare, us ki **agli
  hi call 403** par ruk jati hai — token expire hone ka intezaar
  nahi. Demote kiya gaya admin bhi agli call par admin tools kho
  deta hai.
- **Settings aur cache?** Har company ki apni settings (currency,
  fiscal year, threshold) us ke apne database me hain, aur tez
  parhne ke liye KV cache me — lekin cache ki chaabi bhi company se
  banti hai: `org:<company>:settings`. Dusri company ki chaabi
  alag hai, is liye us ka cached jawab kabhi pehli ko nahi mil
  sakta. Admin update kare to cache wali copy **delete** ho jati
  hai, purani value kabhi nahi bachti.
- **Proof kya hai?** Cross-tenant test suite: do companies (ek
  shared, ek dedicated) ek dusre ka data chori karne ki **har
  koshish** karti hain — guessed order ids, jali resource URI, KV
  key, WHERE clause hata kar seedhi query, dusri company ka token
  claim, removal ke baad access. **Har koshish fail** hoti hai, tab
  hi test pass hota hai.

## What I learned / What confused me

<!-- DRAFT reflection lines — rewrite in your own words before tagging. -->
- What I learned (DRAFT): isolation is a property of the whole
  path, not one layer — the token, the per-request membership
  check, the router, the RLS policy, the KV key and the background
  envelope each carry the company, and a leak only needs one of
  them to forget it; giving most companies shared tables and only
  the enterprise company its own database keeps the cost where the
  money is.
- What was hard and how I got past it (DRAFT): seeing why a removed
  member's token would otherwise keep working until it expires, and
  why "switch company" must be a reconnect rather than a tool — the
  fix was to resolve one tenant context per request from the token
  plus a fresh membership lookup, and to make the router the only
  place a tier becomes a database, then prove both with tests that
  attack the boundary from every side.
- What I will learn next on my own (DRAFT): how step 8 adds
  semantic search (pgvector) under this same tenant context, so a
  company only ever searches its own documents, and how the tenant
  envelope gets used for real when queues and workflows arrive.

**Update — 10 Dec 2026:** This step is committed and tagged
`step-07-done`. Client tests are complete in **both** clients —
Claude (screenshot `claude.png` in this folder) and **ChatGPT**: the
server was added as a custom MCP server in ChatGPT (Plugins → Add
custom MCP server, OAuth sign-in with my own account), and in a chat
inside the "Mehreen MCP Tests" project the sales tools were called
live, returning total 2025 revenue of **351,160 across 75 orders
(334 units sold)**, with September the highest month at 72,400 — the
same totals as in Claude. Screenshot saved as `chatgpt.png` in this
folder.
