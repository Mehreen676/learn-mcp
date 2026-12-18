**Live MCP URL:** https://learn-mcp-step-06.mehreen676.workers.dev/mcp

# Step 06 — Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 06](https://img.shields.io/badge/Step_06-Neon_Production_+_Hyperdrive_+_RLS-6C3483?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Hyperdrive](https://img.shields.io/badge/Cloudflare_Hyperdrive-Pooled_Postgres-F38020?style=for-the-badge)
![Neon](https://img.shields.io/badge/Neon_Postgres-Business_DB-00E599?style=for-the-badge)
![D1](https://img.shields.io/badge/Cloudflare_D1-Auth_DB-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-45%2F45_Passed-2ECC71?style=for-the-badge)

## What I built

Step 05's authenticated sales server, deployed as its own Worker
`learn-mcp-step-06`, made **production-ready** for Stockroom's first
paying customers. Auth is unchanged — Better Auth (OAuth) with
Cloudflare D1 (binding `AUTH_DB`, database `learn-mcp-step-06-auth`)
holding **only** auth data, identity (user, company `org_id`, role)
resolved from the **verified token** on every request. Step 05's three
read-only tools keep working, and this step adds:

- **Hyperdrive in front of Neon.** The `HYPERDRIVE` binding in
  `wrangler.jsonc` (its real config id is committed there) pools
  Postgres connections for the Worker, so many short concurrent tool
  calls share a few connections instead of exhausting Neon's.
  **Query caching is OFF** for this database: a cache that cannot see
  the per-transaction company setting could hand one company another
  company's cached rows (book lesson 19.9). The executor prefers
  `HYPERDRIVE.connectionString` and falls back to the temporary
  `DATABASE_URL` secret — step 06's interim arrangement from
  AGENTS.md — which is deleted once Hyperdrive is live; from step 7
  the Worker reaches Neon only through Hyperdrive.
- **A Neon branch per step:** this step's branch is `step-06`, created
  from the `step-05` branch, so step 05 keeps working while graded.
- **Three production tools** (details below): `list_orders`
  (filters + cursor pagination), `get_sales_summary` (totals by
  month, product or customer) and `create_order` (validated,
  transactional, tenant-scoped) — seven tools in total with
  `describe_schema`, `answer_business_question`, `compare_designs`
  and the admin-only `list_company_members`.
- **Row-level security + a least-privilege role** in migration 0003
  (details below): the database itself now keeps each company's rows
  apart, behind the org filters my queries already carry.

## The three production tools

- **`list_orders`** — pages through the caller's company's orders,
  oldest first, with optional filters (`fromDate`, `toDate`,
  `customerId`, `productId`). Pagination is **cursor-based**: each
  page returns at most `limit` orders (default 20, max 50) plus an
  opaque `nextCursor` encoding the last row's `(order_date,
  order_id)`; the ordering is stable, so walking the cursor visits
  every order exactly once — no duplicates, no gaps, and never a
  whole table dumped into the model's context.
- **`get_sales_summary`** — one fixed, parameterized query per
  grouping (`month`, `product`, `customer`) returning orders, units
  and revenue per group plus overall totals. For the demo company:
  75 orders and revenue **351160** for 2025, Desi Ghee 1kg first by
  product (111000), Hyderabad Traders first by customer (135000).
- **`create_order`** — the first **write** tool (annotations:
  `readOnlyHint: false`, `destructiveHint: false`,
  `idempotentHint: false`). Zod validates the shape first (customer
  id, 1–50 items, each product at most once, quantities 1–1000);
  then, inside **one transaction**, the code validates the customer
  and every product against the caller's own company, copies each
  product's **current catalog price** into `order_items.unit_price`
  (the price at the time of sale, as designed in step 5), inserts the
  order and its items, and reads the order back. Any failure rolls
  the whole transaction back — a half-written order cannot survive.
  "Not found" is **identical** whether an id is missing or belongs
  to another company, so the tool cannot be used to probe other
  companies' data (lesson 19.10), and errors never contain rows.

## Row-level security and the least-privilege role (migration 0003)

- **Two roles.** The **owner** runs migrations and seed scripts. The
  **connector role `stockroom_app`** is what the Worker connects as
  through Hyperdrive. It is created **in the SQL migration** — never
  in the Neon console or API, because a console/API role joins
  `neon_superuser` and gets `BYPASSRLS`, which would skip every
  policy. The migration creates it `NOSUPERUSER NOCREATEDB
  NOCREATEROLE NOBYPASSRLS`, with **no password in the file** (the
  password is set account-side when the Hyperdrive origin connection
  string is created). A test reads `rolbypassrls` / `rolsuper` for
  the role and fails if either is ever true.
- **Least privilege.** `stockroom_app` gets `SELECT` on every
  business table and `INSERT` on `orders` and `order_items` only —
  no `UPDATE`, no `DELETE`, no schema `CREATE`, and **no `TRUNCATE`
  on anything** (RLS does not apply to `TRUNCATE`, so the right is
  revoked explicitly; the migration grants it to nobody).
- **Policies.** Every business table — `customers`, `categories`,
  `products`, `orders`, `order_items`, and the staging tables that
  `compare_designs` reads — gets `ENABLE ROW LEVEL SECURITY` +
  `FORCE ROW LEVEL SECURITY` (forced, so even the table's owner is
  subject to the policies) and **one policy for all roles** (not only
  the connector role — under FORCE, a connector-only policy would
  leave the owner's own seed and migration scripts seeing nothing):
  `USING (org_id = current_setting('app.tenant_id', true))` with the
  **same `WITH CHECK`**, so reads hide other companies' rows and
  writes for another company are refused.
- **Failing closed.** When no company is set,
  `current_setting('app.tenant_id', true)` returns NULL,
  `org_id = NULL` is never true, and a query sees and writes
  **nothing**.
- **The gaps RLS does not cover** (lesson 19.10) are closed the same
  way as in the code: the company is part of every key (step 5),
  "not found" errors are identical, there are no `SECURITY DEFINER`
  functions and no views at all in this schema for the connector to
  read, neither role is granted `TRUNCATE`, Hyperdrive query caching
  is off, and logs/errors carry messages, never rows.

## How org context flows into the database

```
verified token ──► resolveIdentity (sub, org_id, role from D1 member)
                        │  identity.orgId — never a tool argument
                        ▼
              forTenant(exec, orgId, run)
                        │  ONE transaction on ONE connection:
                        │  SELECT set_config('app.tenant_id', $1, true)
                        │  … the tool's queries (each also carries
                        │     its own WHERE org_id = $1 filter) …
                        │  COMMIT (ROLLBACK on any error)
                        ▼
        RLS policies compare every row's org_id with app.tenant_id
```

`forTenant` (in `src/db/queries.ts`) is the **one** helper every
business tool runs inside — step 05's `answer_business_question` and
`compare_designs` were moved inside it too. Because the setting is
transaction-local (`set_config(..., true)`), a pooled Hyperdrive
connection can never leak the previous caller's company into the
next call (lesson 19.9). The production executor's `transaction`
holds a single `pg` Client for the whole BEGIN…COMMIT, which is
what makes that guarantee real under pooling. Scripts set the
company the same way: `scripts/copy-demo-company.ts` reads the
source company in a transaction scoped to the source, then inserts
in a second transaction scoped to the target (one transaction can
only hold one company, and `WITH CHECK` requires the target).

## Proving the data stays apart (lesson 19.12)

The test suite plants and catches the step's three bugs, in the
order the README teaches:

1. **A policy whose `WITH CHECK` is true** would let a company write
   rows for another company. The data matrix catches this class: as
   `stockroom_app` with company A set, an `INSERT` carrying company
   B's `org_id` is refused by the real policy, and the suite asserts
   the refusal. (A policy with no `WITH CHECK` at all would not leak
   — PostgreSQL then checks new rows with `USING`.)
2. **A query outside `forTenant`** (no company set) is caught by the
   matrix too: the same unfiltered `SELECT COUNT(*)` per table, run
   as the app role with **no** tenant set, returns **0** for every
   table — failing closed.
3. **A tool query with no `org_id` in its WHERE clause** is the bug
   the matrix **cannot** catch: RLS still hides the other company's
   rows, so every matrix answer stays correct. It is caught instead
   by a **check of the queries themselves**: the suite asserts every
   fixed business SQL statement exported in `BUSINESS_SQL` (the ten
   questions, the flat comparisons, list, summary and create_order
   SQL) contains an `org_id` filter. Defence in depth means both
   checks exist: the database enforces the boundary, and the query
   check keeps the code honest if the database layer ever changes.

The matrix itself: for **every** business table, connected as
`stockroom_app`, with the tenant set from the token only and a query
with **deliberately no org filter**, company A sees exactly company
A's row count, company B sees exactly company B's, and no tenant
sees zero — isolation proven at the database layer, not just by the
WHERE clauses.

## Files in this step

- `src/index.ts` — the Worker: routing, identity resolution, and the
  MCP server (seven tools). The executor prefers the `HYPERDRIVE`
  binding and falls back to the temporary `DATABASE_URL` secret.
- `src/db/queries.ts` — the query layer: step 05's fixed questions
  plus `forTenant`, `listOrders` (cursor pagination), `getSalesSummary`,
  `createOrder`, the exported `CREATE_ORDER_SQL` / `BUSINESS_SQL`
  for the query check, and `ToolDataError` for clear recoverable
  errors that carry no rows.
- `src/db/neon.ts` — the production executor: `pg` against Neon via
  Hyperdrive (or the temporary `DATABASE_URL`), one Client per query,
  and `transaction` holding one Client for BEGIN…COMMIT.
- `db/migrations/0001_staging_flat_sales.sql`,
  `0002_normalized_3nf.sql` — step 05's migrations, unchanged.
- `db/migrations/0003_rls_and_app_role.sql` — **new:** the
  `stockroom_app` connector role (NOBYPASSRLS, minimal grants, no
  TRUNCATE) and ENABLE + FORCE RLS with the tenant policy on every
  business table.
- `scripts/migrate.ts` — the numbered-migration runner (unchanged).
- `scripts/copy-demo-company.ts` — the seed copy, reworked for RLS:
  two transactions, each scoped with `set_config` (see above).
- `test/business.test.ts` — Node/PGlite suite: the real migrations
  (now including 0003) and the real query code, plus the new
  production-tool, RLS-matrix and query-check suites.
- `test/index.test.ts` — Workers-runtime suite (auth, discovery,
  seven-tool list, role checks, CIMD transport).
- `vitest.config.ts` — the two projects, plus a **local-only
  placeholder** Hyperdrive local connection string so Miniflare can
  start the Workers project offline (no real database or credentials;
  overridable from the environment).
- `wrangler.jsonc` — this step's own Worker `learn-mcp-step-06`,
  `compatibility_date: "2026-12-03"`, the `AUTH_DB` D1 binding and
  the `HYPERDRIVE` binding (their real ids are committed in
  `wrangler.jsonc`), the
  `BETTER_AUTH_URL` var, and **no connection string anywhere**.
- `package.json` / `package-lock.json` — the pinned step 05 stack,
  unchanged (`better-auth` family **1.7.29**, `agents` 0.34.1,
  `@modelcontextprotocol/server` **2.4.0**, `pg` **8.16.3**, `zod`
  4.6.7); **no new dependencies** in this step.
- `.dev.vars.example` — placeholders only: `BETTER_AUTH_SECRET`,
  `BETTER_AUTH_URL`, `DATABASE_URL`, and the Hyperdrive local
  connection-string environment variable explained.

## Setup values this step uses

The resource ids below are already committed in `wrangler.jsonc`
(they are identifiers, not secrets); secret values are set
account-side and never committed:

- **Neon branches** — this step uses its own branch **`step-06`**,
  created from the `step-05` branch; a **dev branch** is created from
  it for local experiments. Apply the business migrations (now
  including 0003) to a branch with
  `DATABASE_URL=<that branch's OWNER connection string> npm run db:migrate:neon`
  — migrations always run as the owner, never as `stockroom_app`.
- **Hyperdrive config id** — the real id for the `HYPERDRIVE`
  binding is committed in `wrangler.jsonc`. The config was created
  against the `step-06` branch's
  connection string **as the `stockroom_app` role** (set that role's
  password account-side first with `ALTER ROLE stockroom_app
  PASSWORD '…'` — the password is a secret and appears nowhere in
  this repo), with **query caching off**.
- **`DATABASE_URL`** — temporary for this step: point the secret at
  the `step-06` branch until the Hyperdrive config exists
  (`npx wrangler secret put DATABASE_URL`, and in `.dev.vars`
  locally); the Worker prefers Hyperdrive when the binding is set,
  and the secret is deleted once Hyperdrive is live.
- **Local Hyperdrive development** — `wrangler dev` reaches the
  database through the binding's local connection string, which must
  include the password: set
  `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in the
  environment or a git-ignored file — never in `wrangler.jsonc`.
- **D1 database id** — the real id for `AUTH_DB` (database name
  `learn-mcp-step-06-auth`) is committed in `wrangler.jsonc`.
- **`BETTER_AUTH_SECRET` / `BETTER_AUTH_URL`** — as in step 05: a
  long random secret via `wrangler secret put BETTER_AUTH_SECRET`.
  There is no fallback secret in the code: if it is absent the
  Worker refuses to start auth and says so (fail-closed). The offline
  tests inject a clearly labelled test-only value through the
  Miniflare bindings in `vitest.config.ts`.
  the URL var is
  `https://learn-mcp-step-06.mehreen676.workers.dev`.

## How to run and test

```bash
cd step-06-neon-production
npm install
npm run db:migrate:local   # create the local D1 auth tables
DATABASE_URL=<step-06 branch owner connection string> npm run db:migrate:neon   # business tables + RLS
npm run dev                # local Worker on http://localhost:8787, MCP at /mcp
npm test                   # 45 tests: Workers-runtime auth suite + PGlite business suite
npm run typecheck          # wrangler types && tsc
npm run deploy             # wrangler deploy — once the setup values above are in place
```

## Verified locally (2026-12-04, before deployment)

- `npm run typecheck` — passes (exit 0).
- `npm test` — **45 of 45 tests pass, fully offline**:
  - **15 Workers-runtime tests** (`test/index.test.ts`): unauthenticated
    and garbage-token `/mcp` requests get **401** with the discovery
    challenge; both discovery documents are correct (CIMD advertised,
    DCR fallback present); an authenticated user sees exactly the
    **seven** tools; the six sales tools answer with a clear
    recoverable error when no real database is reachable; a member
    calling `list_company_members` gets the 403-style error while an
    admin gets the company's members; sign-up creates the user, a
    personal company and an admin membership; the CIMD transport
    cases pass.
  - **30 Node tests** (`test/business.test.ts`) against **PGlite**
    (a real Postgres engine in the test process) with the real
    migrations 0001–0003 and the real query code: step 05's 14 tests
    still pass (schema, the ten questions with company A's total
    **351160**, tenant isolation by WHERE clause, `compare_designs`
    anomalies); `list_orders` walks all **75** of company A's orders
    in pages of 10 with no duplicates or gaps, respects the date,
    customer and product filters, rejects a bad cursor, and pages
    only company B's own 25 orders for B; `get_sales_summary` matches
    the seeded totals per grouping (month: 12 rows, 75 orders,
    351160; product: Desi Ghee first, 111000; customer: Hyderabad
    Traders first, 135000; company B: 79510); `create_order` writes
    order + items atomically at catalog prices (2 × Basmati 1450 +
    1 × Cooking Oil 980 = **3880**, totals move to 76 orders /
    355040), another company's customer fails with "Customer not
    found" and leaves the order count unchanged, a bad second item
    rolls back **fully** (orders and items counts identical before
    and after), and duplicate products / bad quantities are rejected
    before any write; the **RLS data matrix** proves
    `stockroom_app` has `rolbypassrls = false` and only the minimal
    grants (no UPDATE/DELETE/TRUNCATE anywhere, INSERT only on
    orders/order_items), every business table is RLS-enabled and
    FORCED with a policy, unfiltered counts as the app role return
    exactly each company's own rows and **zero** with no tenant set,
    a cross-company `INSERT` is refused by `WITH CHECK`, and the app
    role cannot create schema objects; the **query check** asserts
    every fixed business SQL statement carries an `org_id` filter.
- `wrangler dev` smoke test with direct HTTP calls, the Worker
  pointed at a **genuinely running local Postgres** (PGlite served
  over its socket server, with all three real migrations applied —
  a local stand-in for Neon, **not** a Neon connection; no Neon or
  Hyperdrive account was used, and the Hyperdrive path was exercised
  through Miniflare's local Hyperdrive emulation against that same
  local Postgres):
  - Without a token, `/mcp` answered **HTTP 401** with the
    `WWW-Authenticate` discovery challenge.
  - With a token (seeded JWKS key + seeded admin of `org-demo-a`,
    exactly as in the tests), `tools/list` returned the seven tools,
    and the new tools answered for real through the Worker:
    `list_orders` returned the first page with a `nextCursor`,
    `get_sales_summary` (month) returned the 12 seeded months, and
    `create_order` created an order for Hyderabad Traders
    (3 × Green Tea 250g at 620 = **1860**) and returned its id and
    total.
  - The dev server and the local Postgres were stopped afterwards,
    and the smoke artifacts (`.dev.vars`, `.wrangler`) were removed.
- **Not verified locally, by nature:** a real Neon branch and a real
  Hyperdrive config (creating the branch, the role password and the
  config is account-side setup, listed above — the binding's real id
  is committed in `wrangler.jsonc`), and the real Claude/ChatGPT OAuth sign-in against
  the deployed server. Everything those depend on — discovery, JWKS,
  token verification, role checks, and the exact SQL and RLS
  policies the tools run — is covered by the tests and the smoke
  test above.

## Roman Urdu me samjhaya gaya (judges ko explain karne ke liye)

- **Ye hai kya?** Step 05 ka sales server ab **production ke liye
  tayyar** hai: tez connections, bare data ko page kar ke dikhana,
  totals ke summary sawal, aur pehla **write tool** — naya order
  banana — wo bhi poori hifazat ke saath.
- **Hyperdrive kya hai?** Cloudflare ka connection pool: Worker ki
  har chhoti request ke liye naya database connection kholna mehnga
  aur khatarnak hai (Neon ke connections khatam ho sakte hain).
  Hyperdrive kuch connections ko **reuse** karta hai, is liye bohat
  si requests tez aur mehfooz chalti hain. Is ka **query cache off**
  rakha hai — cache ko company ka pata nahi hota, wo ek company ka
  cached jawab dusri ko de sakta hai.
- **Least-privilege role kya hai?** Worker ek khaas role
  `stockroom_app` se connect hota hai jo sirf utna kar sakta hai
  jitna tools ko chahiye: parhna sab, likhna sirf orders. Schema
  badalna, delete karna, table saaf karna (TRUNCATE) — kuch nahi.
  Ye role **SQL migration** me bana hai, Neon console me nahi, kyun
  ke console wala role BYPASSRLS le kar aata hai aur saari hifazat
  khatam kar deta.
- **Row-level security (RLS) kya hai?** Database ke andar lagi hui
  policy: har table par kanoon hai ke sirf usi company ki rows
  dikhengi jis company ka naam is transaction me set hai
  (`app.tenant_id`). Ye naam **verified token** se aata hai, tool ke
  argument se kabhi nahi, aur sirf **ek transaction** ke liye rehta
  hai — pooled connection agle caller ko purani company nahi de
  sakta. Agar main apni query me `WHERE org_id` likhna **bhool** bhi
  jaun, to bhi database dusri company ka data nahi dikhayega. Aur
  agar company set hi nahi, to **kuch bhi nahi dikhta** — fail
  closed.
- **create_order mehfooz kyun hai?** Sab kuch **ek transaction** me
  hota hai: pehle check ke customer aur products **meri hi company**
  ke hain, phir order aur us ki items ek saath likhe jate hain. Koi
  check fail ho to **rollback** — aadha order kabhi save nahi hota.
  "Not found" wala jawab missing id aur dusri company ke id ke liye
  **bilkul ek jaisa** hai, taake koi dusri company ka data tol na
  sake.
- **Pagination kyun?** Hazaaron orders ek jawab me bhejna model ke
  context ko bhar deta hai. `list_orders` page by page deta hai —
  cursor agle page ka pata hai, har order **ek hi dafa** aata hai,
  na duplicate na gap.
- **Proof kya hai?** Tests me data matrix hai: app role se, bina
  org filter wali query se, har table par sirf apni company ki rows
  milti hain, aur ek planted bug (org filter wali query ghayab) ko
  pakarne ke liye queries ki apni check bhi hai — kyun ke RLS us bug
  ko chhupa deti, matrix use nahi pakar sakti.

## What I learned / What confused me

<!-- DRAFT reflection lines — rewrite in your own words before tagging. -->
- What I learned (DRAFT): safety that lives only in my WHERE clauses
  is one forgotten filter away from a leak — moving the boundary
  into the database (forced RLS, a role that cannot bypass it, the
  company set per transaction) means the guarantee holds even when
  my code has a bug, and pagination plus summaries are what make a
  data tool usable by a model at all.
- What was hard and how I got past it (DRAFT): understanding why a
  role created in the Neon console would silently defeat every
  policy (it joins neon_superuser and gets BYPASSRLS), and why the
  tenant setting must be transaction-local so a pooled connection
  cannot leak it — the fix in both cases was to create the role in
  the migration with NOBYPASSRLS and to set the company only through
  the one forTenant helper, then prove both with tests that connect
  as the app role itself.
- What I will learn next on my own (DRAFT): how step 7 turns this
  per-transaction tenant context into a full multi-tenant
  architecture (shared tables for most companies, dedicated
  databases for enterprise ones) without the tools ever knowing
  which tier they are serving.

**Update — 9 Dec 2026:** This step is committed and tagged
`step-06-done`. Client tests are complete in **both** clients —
Claude (screenshot `claude.png` in this folder) and **ChatGPT**: the
server was added as a custom MCP server in ChatGPT (Plugins → Add
custom MCP server, OAuth sign-in with my own account), and in a chat
inside the "Mehreen MCP Tests" project the sales tools were called
live, returning total 2025 revenue of **351,160 across 75 orders
(334 units sold)** — the same totals as in Claude. Screenshot saved
as `chatgpt.png` in this folder.
