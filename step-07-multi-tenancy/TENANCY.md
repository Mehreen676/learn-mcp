# TENANCY.md — Step 07 decision record: how Stockroom keeps companies apart

**Decision:** one deployment serves every company. Most companies
(the **shared tier**) live in one shared Neon database, in shared
tables guarded by row-level security. A company that pays for — or
must comply its way into — stronger isolation (the **enterprise
tier**) gets its **own dedicated Neon database** behind the tenant
router. Stockroom's large retailer is the first enterprise company:
its own database, and its own sign-in is the optional SSO extension
recorded below. This file compares the three isolation models,
records why this mix was chosen, maps every place the server touches
company data to the tenant context, and records the cross-tenant
test results.

## The three isolation models, compared

| | Shared schema + RLS ("pool") | Schema per tenant ("bridge") | Database per tenant ("silo") |
|---|---|---|---|
| **Isolation** | One database, one set of tables; every row carries `org_id` and a forced RLS policy hides other companies' rows. Strong when the policy, the role (NOBYPASSRLS) and the per-transaction tenant setting are all correct — and proven by tests, because a bug is possible. | One database, one schema per company. Tables are physically separate, so a missing filter reads your own schema only — but connection/search-path mistakes can still point a session at the wrong schema. | One database (here: one Neon database) per company. The strongest boundary: another company's rows are not in the building. A routing mistake finds an empty or own-only database. |
| **Cost** | Lowest: one database, one connection pool, one of everything. | Low–medium: one database, but per-schema bookkeeping grows with every company. | Highest per company: a database, a Hyperdrive config and a backup schedule each. Only worth it for companies that pay enterprise prices. |
| **Migrations** | Run once, for everyone, atomically. | Run once per schema — a loop that can half-fail and leave schemas on different versions. | Run once per database — the same loop problem, plus version drift between databases. Needs a runner that migrates every tenant database (`scripts/migrate-all-tenants.ts`). |
| **Noisy neighbours** | A heavy company shares CPU, connections and cache with everyone; mitigations are per-company limits and summaries/pagination. | Same shared engine, so the same problem, slightly easier to spot per schema. | A heavy company slows only itself. This is the enterprise tier's second selling point, after isolation. |
| **Backups** | One backup for everyone; restoring ONE company means filtering rows out of a shared restore. | One database backup; a single schema can be restored more surgically. | Per-company backup and restore: the cleanest story for a company with its own retention rules. |
| **Compliance** | Acceptable to most small customers when RLS is forced, the connector role cannot bypass it, and isolation is test-proven. Some regulated customers will not accept shared tables at any proof level. | A middle answer some auditors prefer ("their tables are separate"), with most of the shared model's operational cost. | The answer for a customer whose contract or regulator says "our data in our own database" — data residency and deletion are per-database facts. |

## The choice, per kind of customer

- **Shared tier (default): shared schema + RLS.** Stockroom's many
  small distributors get this. It is the step 06 arrangement,
  unchanged: shared tables, `org_id` on every row, FORCE RLS with
  the company set per transaction by `forTenant`, the
  least-privilege `stockroom_app` role, Hyperdrive query caching
  off. Cost stays flat as companies are added, and one migration
  updates everyone.
- **Enterprise tier: a dedicated Neon database per company.** The
  large retailer gets its own database, its own Hyperdrive config
  (binding `HYPERDRIVE_DEDICATED`), and the same numbered migrations
  applied by `npm run db:migrate:all-tenants`. Inside that database
  the same RLS policies and the same `forTenant` helper still run —
  a dedicated database is a stronger boundary, not a reason to drop
  the in-database one.
- **Schema per tenant: rejected for this server.** It pays most of
  the shared model's operational costs (one engine, noisy
  neighbours, per-schema migration loops) for an isolation gain
  that RLS + tests already deliver, and it complicates every query
  with schema selection. If a future customer's auditor asks for
  "separate tables" by name, this is the model to revisit.

## How routing works

1. Better Auth issues the access token with an `org_id` claim — the
   company the user chose when they connected. A token speaks for
   one company for its whole life; there is no switch-company tool.
2. The tenant module (`src/tenant.ts`) resolves
   `{ orgId, userId, role, tier }` ONCE per request: orgId/userId
   from the verified token, role from a fresh `member` lookup
   (removal and demotion take effect on the very next call), tier
   from the organization record (D1 migration `0001_tenant_tier.sql`).
3. The tenant router (`src/db/router.ts`) turns the context into an
   executor: `shared` → the `HYPERDRIVE` binding; `enterprise` → the
   `HYPERDRIVE_DEDICATED` binding. The Worker holds no connection
   string; only the migration scripts use the owner's string, from
   the environment.
4. Every tool receives the context and the routed executor. No tool
   knows which tier it is serving, and no tool accepts a company or
   user id as input.
5. The Postgres `tenants` table (migration 0004) mirrors the routing
   registry into each database — one row per company that database
   serves, with its tier and binding name — so an auditor opening a
   database can see exactly which companies it holds.

## Every place this server touches company data

| Place | How it gets the tenant |
|---|---|
| Sales tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`) | The tenant context from the token; queries run inside `forTenant` on the routed executor, each also carrying its own `org_id` filter. |
| `list_company_members`, `invite_member`, `remove_member` | D1 auth data, filtered by the context's `orgId`; admin role from the same per-request membership lookup. `remove_member` names its target by email (the identifier `invite_member` uses), never by an id from another company. |
| `list_my_companies` | D1 membership rows for the context's `userId` only; marks the token's company active and explains that switching means reconnecting. |
| Company settings | Postgres `company_settings` row for the context's `orgId` (RLS-forced), cached in KV. |
| KV cache | Keys built ONLY by `tenantKey(ctx, …)` → `org:<orgId>:settings`. An update deletes the caller's own key. No code path builds a key from input. |
| Durable Objects (step 11) | Names built by `tenantObjectName(ctx)` → `org:<orgId>` or `org:<orgId>:user:<userId>`. (Helper built and unit-tested here; first used in step 11.) |
| Queues / Workflows / tasks / events (steps 12–15) | Every message carries a `TenantEnvelope` (`{ orgId, userId, requestId }`, `makeTenantEnvelope`); handlers re-check it with `assertEnvelopeMatches` AND re-check membership/role before consequential actions. (Type + helpers built and unit-tested here.) |
| Logs and errors | Log/error text carries messages and the company id of the CALLER where useful — never rows, and "not found" is identical for missing and foreign ids. |
| Resources and prompts | This step's server exposes none (the step 03 notes resources ended with the KV notes design); the cross-tenant suite still tests the resource-URI pattern — an id parsed out of a forged `order://<id>` URI is only ever looked up inside the caller's own tenant transaction, where it finds nothing. |

## A company's life

- **Create:** signing up creates a personal company with the user as
  admin (step 04, unchanged); it starts on the shared tier.
- **Invite:** `invite_member` (admin only) writes a pending
  invitation row through the auth database, scoped to the caller's
  company. **The limit, written down as the README requires:** the
  plugin's own endpoints expect a signed-in browser session, not the
  connector's OAuth token, so the tool writes the invitation record
  directly (checking the caller's admin role itself); the server
  sends **no email**; and an invitation can be accepted only by a
  signed-in user of this server whose **verified email matches** the
  invitation. Until that accept page is used, an invitation is a
  record, not an account.
- **Work in another company:** reconnect and choose the company at
  sign-in. `list_my_companies` says exactly this; no tool changes
  the company a token speaks for.
- **Remove:** `remove_member` (admin only) deletes the membership
  row; because membership is re-checked on every request, the
  removed person's next call is refused with 403 — their token's
  remaining lifetime does not matter.
- **Close:** deleting the organization (an owner-side operation)
  cascades its memberships and invitations in D1; the company's
  business rows are removed by an owner-run cleanup in its database
  (shared: its `org_id` rows; enterprise: the whole database can be
  dropped — one of the silo model's real advantages).

## Optional extension: per-company SSO (documented, not built here)

Better Auth's SSO plugin (`@better-auth/sso`) can link one
company's own OIDC identity provider to its organization, so the
enterprise retailer's staff sign in through the retailer's IdP and
land in the retailer's company with the member role. How it differs
from step 04: step 04's sign-in is this server's own email/password
+ OAuth for everyone; per-company SSO adds a PER-ORGANIZATION
provider record on top, chosen by the company's domain/organization
at sign-in time. A person who belongs to two companies signs in once
and still picks a company per connection — SSO decides WHO they
are, the token's `org_id` decides WHICH company the connection
speaks for, and membership is still re-checked per request.

It is **not built in this step**: registering a provider honestly
requires the retailer's real IdP (discovery URL, client credentials)
to test against, and a fake provider record that was never exercised
would be decoration, not a feature. The step's isolation guarantees
do not depend on it: SSO changes how a user proves who they are,
never which company's data a request may touch.

## Cross-tenant test results (recorded 2026-12-04, fully offline)

`test/tenancy/` — every attempt must fail, and does:

- **Node suite (`tenancy.test.ts`, 12 tests)** — two PGlite
  databases with the same migrations 0001–0004, the shared one
  holding only the shared company, the dedicated one only the
  enterprise company: the router sends each company to its own
  database (75 orders / 351160 shared; 25 orders / 79510
  enterprise); each database's `tenants` registry names only its own
  company with the right tier and binding; a shared-tier context
  aimed at the dedicated database finds nothing (and vice versa);
  guessed order ids from the other company read as not-found in both
  directions and across tiers; `create_order` with the other
  company's customer fails with the identical "not found"; a query
  with its WHERE clause removed, run as `stockroom_app`, is still
  scoped by RLS (75 as the shared company, 0 as the enterprise
  company in the shared database, 25 / 0 mirrored in the dedicated
  one); a forged `order://<id>` resource URI resolves to nothing;
  `tenantKey` / `tenantObjectName` / `TenantEnvelope` unit tests
  pass, including a mismatched envelope being refused; a Map-backed
  KV proves direct key access across companies finds nothing (the
  enterprise company gets its own USD defaults, never the shared
  company's PKR); settings updates land only in the writer's own
  database and clear only the writer's cache key.
- **Workers suite (`tenancy-workers.test.ts`, 9 tests)** — through
  the real Worker and MCP endpoint against local D1 + KV: a token
  for company A presented while claiming company B is refused with
  HTTP 403 before any tool runs; `list_my_companies` returns only
  the caller's companies (a two-company user sees both, with the
  token's company active, in both connection directions); a schema
  scan proves no tool accepts a company or user id as input; a
  member cannot invite, remove or update settings (403 each), an
  admin's invitation is written against their own company only, and
  inviting an existing member is refused; company B's admin cannot
  remove company A's member by email (identical "not a member of
  your company", membership untouched); a removed member's very next
  call with the same token is refused with 403; a demoted admin
  loses `update_company_settings` on the next call; an admin cannot
  remove themselves; the real KV binding holds the two companies'
  settings under distinct `org:<orgId>:settings` keys with no
  un-prefixed key to collide on.

Full suite: **66 of 66 tests pass** (`npm test`), typecheck exits 0.
A `wrangler dev` smoke test with two local Postgres instances behind
the two Hyperdrive local connection strings confirmed the routing
live through the Worker: the shared company's admin read the shared
database's orders and updated its settings to PKR, while the
enterprise company's admin — through the dedicated route — read its
own database's orders (summary total 79510) and its own untouched
USD settings.
