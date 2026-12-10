**Live MCP URL:** _TODO after deploying to my own Cloudflare account: `https://learn-mcp-step-05.mehreen676.workers.dev/mcp`_

# Step 05 — Relational Databases and Normal Forms with Neon

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 05](https://img.shields.io/badge/Step_05-Relational_Databases_+_Neon-6C3483?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Neon](https://img.shields.io/badge/Neon_Postgres-Business_DB-00E599?style=for-the-badge)
![D1](https://img.shields.io/badge/Cloudflare_D1-Auth_DB-F38020?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-29%2F29_Passed-2ECC71?style=for-the-badge)

## What I built

Step 04's authenticated server, deployed as its own Worker
`learn-mcp-step-05`, now with a **real business database**: Neon
Postgres. Auth is unchanged — Better Auth (OAuth) with Cloudflare D1
(binding `AUTH_DB`, database `learn-mcp-step-05-auth`) holding **only**
auth data — and the **KV notes tools are replaced by sales data**, as
this step requires: the `NOTES` KV binding and the four notes tools,
the `note://` resource and the `summarize_notes` prompt are gone.

- **The connection** is node-postgres (`pg` 8.16.3), the driver Neon
  recommends for Workers (step 6 puts Hyperdrive in front of it). The
  connection string is the **`DATABASE_URL` secret** — set with
  `wrangler secret put DATABASE_URL`, in `.dev.vars` locally, and
  **never** in `wrangler.jsonc` or git. Every `pg` Client gets an
  `error` listener, so a dropped connection is logged instead of
  crashing the request. `pg` is imported dynamically, only when a
  business tool is actually called.
- **A migration runner in this project** (`scripts/migrate.ts`,
  `npm run db:migrate:neon`) applies the numbered SQL files in
  `db/migrations/` in order and records which ones ran in a
  `schema_migrations` table, so every database ends up the same.
- **Migration 0001** loads the flat spreadsheet into
  `staging.flat_sales`: a year of sales (100 rows), one row per order
  line, repeating the customer's name/email/city and the product's
  name/category/price on every row — including rows written
  deliberately wrong (see the anomalies below). Two demo companies are
  seeded (`org-demo-a`: Karachi Foods, Lahore Mart, Islamabad Fresh,
  Hyderabad Traders; `org-demo-b`: Quetta Stores, Peshawar Foods) so
  tenant scoping is testable.
- **Migration 0002** normalizes that table to **3NF** (walkthrough
  below) into `customers`, `categories`, `products`, `orders` and
  `order_items`, and moves the data.
- **Three read-only tools** sit on top (plus step 04's admin-only
  `list_company_members`): `describe_schema`,
  `answer_business_question` and `compare_designs` — each scoped to
  the signed-in user's company, each running **fixed, parameterized
  SQL I wrote and reviewed**. The model picks a question *name*; it
  can never supply SQL.

## The normalization walkthrough (1NF → 2NF → 3NF)

**The flat table's problems, shown by queries on the seeded data:**

- **Update anomaly:** Karachi Foods is written with city `Karachi` on
  most rows and `Lahore` on one (order A-9001). A customer's city lives
  on every order row, so there is no single place to fix it — the
  customer simply *has* two cities.
- **Insert anomaly:** a new customer who has not ordered yet cannot be
  recorded at all — a flat row only exists when there is an order line
  on it.
- **Delete anomaly:** delete the last order line for Desi Ghee 1kg and
  the product itself (its name, category and price) disappears with
  it, because the order lines were the only place it was written down.
- **Inconsistent fact:** Basmati Rice 5kg costs 1450.00 on most rows
  and 1600.00 on one (order A-9002). Which is the price? The flat table
  cannot say.

**1NF — one value per cell, no repeating groups.** The flat table
breaks this directly: one row's product cell holds
`"Basmati Rice 5kg, Cooking Oil 3L"` (and its category cell
`"Grains, Oils"`). Migration 0002 first builds
`staging.flat_sales_1nf`, exploding those rows so every cell holds
exactly one value.

**2NF — every fact depends on the whole key.** In the 1NF table an
order line's key is (company, order, product), but the customer's name
and city depend only on the *customer*, and the category depends only
on the *product* — partial dependencies. So customers, products and
categories become their own tables, keyed by their own ids.

**3NF — no fact depends on another non-key column.** Category depended
on product name (a non-key column), so categories become a table of
their own and `products.category_id` points at it. Now each fact is
stored exactly once, in the table it describes: a customer's city
lives in one row of `customers`, a product's price in one row of
`products`.

**The copy we keep on purpose:** `order_items.unit_price` copies the
product's price **at the time of sale**. That breaks 3NF deliberately —
if the catalog price changes next year, last year's invoices must not
change with it.

**Tenancy and constraints:** `org_id` is part of **every** primary key
(for example `PRIMARY KEY (org_id, order_id)`) and every foreign key
includes `org_id`, so a row can never point at another company's row.
`NOT NULL`, `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)` and
`UNIQUE (org_id, email)` / `UNIQUE (org_id, name)` make the database
itself enforce the design.

## The schema (ER diagram)

```mermaid
erDiagram
    categories ||--o{ products : "org_id, category_id"
    customers ||--o{ orders : "org_id, customer_id"
    orders ||--|{ order_items : "org_id, order_id"
    products ||--o{ order_items : "org_id, product_id"
    customers {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
    }
    categories {
        text org_id PK
        text category_id PK
        text name UK
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text name UK
        numeric unit_price
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        text order_id PK,FK
        text product_id PK,FK
        integer quantity
        numeric unit_price "price at time of sale"
    }
```

## The ten business questions

`answer_business_question` takes exactly one of these names; each is
one fixed, parameterized query in `src/db/queries.ts`, scoped with
`WHERE org_id = $1` where `$1` is the caller's company:

| # | Question | What it answers |
|---|----------|-----------------|
| 1 | `monthly_revenue` | Revenue and order count per month |
| 2 | `top_products` | Products ranked by revenue |
| 3 | `best_customers` | Customers ranked by revenue |
| 4 | `revenue_by_category` | Revenue per category |
| 5 | `orders_by_month` | How many orders in each month |
| 6 | `average_order_value` | Orders, total revenue, average order value |
| 7 | `quantity_sold_by_product` | Units sold per product |
| 8 | `customers_by_city` | How many customers in each city |
| 9 | `repeat_customers` | Customers with more than one order |
| 10 | `largest_orders` | The biggest orders by value |

`describe_schema` reads the live design back from
`information_schema` (tables, columns, primary and foreign keys).
`compare_designs` runs one question against `staging.flat_sales` and
against the normalized tables, and reports the concrete anomalies it
finds in the flat table for the caller's company: customers with more
than one city, products with more than one price, multi-product cells,
and the totals drift between the two designs (for the demo company:
flat total **348260** vs normalized total **351160** — the flat table
cannot even agree with itself about the year's revenue).

## How org scoping works

Exactly as in step 04: the signed access token carries the user's id
(`sub`) and their company (`org_id` claim, added by Better Auth at
issuance); `requireMcpAuth` verifies the token; the role is re-looked-up
in the D1 `member` table on every request. The tools close over that
verified identity and pass **only** its `orgId` to the query layer as
`$1`. No tool accepts a company or user id as an argument, so there is
no way to ask for another company's sales. A seed script
(`scripts/copy-demo-company.ts`, `npm run db:seed:my-company`, with
`TARGET_ORG_ID` set to my own company id) copies the demo company's
rows into my own company so my signed-in account sees the data through
the tools.

## Files in this step

- `src/index.ts` — the Worker: routing (pages, Better Auth, protected
  `/mcp`), identity resolution, and the MCP server (the three sales
  tools + `list_company_members`).
- `src/db/queries.ts` — the query layer: `describe_schema`'s queries,
  the ten fixed question queries, and `compare_designs`, all taking a
  `QueryExecutor` and an `orgId`.
- `src/db/neon.ts` — the production executor: `pg` against Neon via
  `DATABASE_URL`, with the error listener on every Client.
- `src/auth.ts`, `src/auth-schema.ts`, `src/auth-cli.ts`,
  `src/cimd-fetch.ts`, `src/pages.ts` — Better Auth from step 04,
  renamed to step 05 (D1 for auth only).
- `db/migrations/0001_staging_flat_sales.sql` — the flat table + the
  year of seeded sales for two companies, anomalies included.
- `db/migrations/0002_normalized_3nf.sql` — the 1NF explosion and the
  3NF tables, constraints, keys, and the data move.
- `scripts/migrate.ts` — the numbered-migration runner for Neon.
- `scripts/copy-demo-company.ts` — copies the demo company into my own
  company (see above).
- `migrations/0000_auth_schema.sql` — the D1 auth migration from
  step 04 (Better Auth's 15 tables).
- `test/index.test.ts` — Workers-runtime integration tests (auth,
  discovery, tool list, role checks, CIMD transport).
- `test/business.test.ts` — Node tests that run the **real migrations
  and the real query code** against PGlite, a real Postgres engine in
  the test process (see below).
- `wrangler.jsonc` — this step's own Worker `learn-mcp-step-05`,
  `compatibility_date: "2026-12-03"`, the `zod/v4` alias, the `AUTH_DB`
  D1 binding (placeholder id — see setup below), the `BETTER_AUTH_URL`
  var, and **no KV binding and no connection string**.
- `package.json` / `package-lock.json` — pinned versions: the step 04
  auth stack (`better-auth` / `@better-auth/mcp` / `@better-auth/cimd`
  **1.7.29**, `drizzle-orm` 0.45.4, `agents` 0.34.1,
  `@modelcontextprotocol/server` **2.4.0**, `zod` 4.6.7), plus
  `pg` **8.16.3** with `@types/pg` 8.15.6, and dev tools
  `@electric-sql/pglite` 0.6.1 + `@electric-sql/pglite-socket` 0.3.1
  (the offline test engine and its local socket server), `tsx` 4.20.6,
  TypeScript 7.0.2, Wrangler 4.170.0, Vitest 5.1.2.
- `.dev.vars.example` — placeholders only: `BETTER_AUTH_SECRET`,
  `BETTER_AUTH_URL` and `DATABASE_URL`. No real secret is committed
  anywhere.

## Setup values this step uses

These are configuration values, each with a placeholder in the
committed files:

- **D1 database id** — `wrangler.jsonc` carries
  `TODO_REPLACE_WITH_YOUR_D1_DATABASE_ID` for the `AUTH_DB` binding
  (database name `learn-mcp-step-05-auth`). Create the database with
  `npx wrangler d1 create learn-mcp-step-05-auth` and paste the
  `database_id` it prints in place of the placeholder; the auth schema
  is applied with `npm run db:migrate:remote`.
- **Neon project and branch** — this step uses its own Neon branch
  named **`step-05`**. Create the project and the branch in the Neon
  console, apply the business migrations to it with
  `DATABASE_URL=<that branch's connection string> npm run db:migrate:neon`.
- **`DATABASE_URL`** — the connection string of the `step-05` branch.
  It is a secret: set it with `npx wrangler secret put DATABASE_URL`
  for the deployed Worker and in `.dev.vars` (copied from
  `.dev.vars.example`, git-ignored) for local runs. It never appears
  in `wrangler.jsonc`.
- **`BETTER_AUTH_SECRET`** — a long random string (generate one with
  `openssl rand -base64 32`), set as a Worker secret with
  `npx wrangler secret put BETTER_AUTH_SECRET`. Locally it lives in
  `.dev.vars`. If it is absent entirely, the code falls back to a
  clearly labelled local-development-only value so the offline tests
  and `wrangler dev` run; that fallback is never a real secret.
- **`BETTER_AUTH_URL`** — the Worker's public base URL. In
  `wrangler.jsonc` it is the var
  `https://learn-mcp-step-05.mehreen676.workers.dev`; `.dev.vars`
  overrides it locally with `http://localhost:8787`.

## How to run and test

```bash
cd step-05-relational-databases
npm install
npm run db:migrate:local   # create the local D1 auth tables
DATABASE_URL=<branch connection string> npm run db:migrate:neon   # Neon business tables + seed
npm run dev                # local Worker on http://localhost:8787, MCP at /mcp
npm test                   # 29 tests: Workers-runtime auth suite + PGlite business suite
npm run typecheck          # wrangler types && tsc
npm run deploy             # wrangler deploy — once the setup values above are in place
```

## Verified locally (2026-12-04, before deployment)

- `npm run typecheck` — passes (exit 0).
- `npm test` — **29 of 29 tests pass, fully offline**:
  - **15 Workers-runtime tests** (`test/index.test.ts`, the step 04
    pattern against local Miniflare D1): unauthenticated and
    garbage-token `/mcp` requests get **401** with the discovery
    challenge; both discovery documents are correct (CIMD advertised,
    DCR fallback present); an authenticated user sees exactly the four
    tools (the notes tools are gone); the three sales tools answer
    with a clear recoverable error naming the missing `DATABASE_URL`
    secret when it is not configured; a member calling
    `list_company_members` gets the 403-style error while an admin gets
    the company's members; sign-up creates the user, a personal
    company and an admin membership; the CIMD transport cases pass.
  - **14 Node tests** (`test/business.test.ts`): the suite applies the
    real `db/migrations/` files to **PGlite** (a real Postgres engine
    in the test process — not a mock, so a wrong SQL statement fails
    here) and calls the same query functions the tools call. They
    cover: `describe_schema` returns the five 3NF tables with
    `(org_id, …)` primary keys and the foreign keys between them;
    company A's `monthly_revenue` covers all 12 months of 2025 and
    totals **351160** (January 52200, September 72400);
    `top_products` ranks Desi Ghee 1kg first (111000);
    `best_customers` ranks Hyderabad Traders first (135000) and gives
    Karachi Foods exactly **one** row with city Karachi (104800);
    `revenue_by_category` totals match the year; `average_order_value`
    is computed over company A's 75 orders; **tenant isolation** —
    company B's answers total 79510 over its own 25 orders and name
    only Quetta Stores and Peshawar Foods, company A's answers never
    mention them, and an unknown company gets empty answers;
    `compare_designs` demonstrates the flat table's anomalies (Karachi
    Foods' two cities, Basmati Rice's two prices, the 1NF-violating
    multi-product cell, and the 348260 vs 351160 totals drift), and
    shows company B only its own anomaly (Quetta Stores).
- `wrangler dev` smoke test with the **MCP Inspector CLI** and direct
  HTTP calls, with the Worker pointed at a **genuinely running local
  Postgres** (PGlite served over its socket server, with the real
  migrations applied — a local stand-in for Neon, **not** a Neon
  connection; no Neon account was used):
  - Without a token, `/mcp` answered **HTTP 401** with the
    `WWW-Authenticate` discovery challenge.
  - With a token (seeded JWKS key + seeded admin of `org-demo-a`,
    exactly as in the tests), the Inspector's `tools/list` returned
    the four tools, and the three sales tools answered for real
    through the Worker's `pg` executor: `describe_schema` listed the
    five tables with their keys; `answer_business_question`
    (`monthly_revenue`) returned the 12 months totalling 351160;
    `compare_designs` listed the four anomalies above. (The local
    socket server dropped one connection once mid-smoke-test; the
    retried call answered correctly. That is a limit of the
    single-connection local stand-in, not of the query code, which the
    test suite runs 14 times in-process without a drop.)
  - The dev server was stopped afterwards.
- **Not verified locally, by nature:** a real Neon branch (creating
  the project/branch and its connection string is account-side setup,
  listed above), and the real Claude/ChatGPT OAuth sign-in against
  the deployed server. Everything those depend on — discovery, JWKS,
  token verification, role checks, and the exact SQL the tools run —
  is covered by the tests and the smoke test above.

## Roman Urdu me samjhaya gaya (judges ko explain karne ke liye)

- **Ye hai kya?** Step 04 ka sign-in wala server ab ek asal business
  database se juda hai: **Neon Postgres**. Notes wale KV tools khatam
  — ab server Stockroom ki **sales** ke sawalon ke jawab deta hai.
- **D1 aur Neon me farq kya hai?** D1 sirf **sign-in ka record** rakhta
  hai (users, companies, tokens). Sales ka data **Neon** me hai, kyun
  ke business sawal (joins, totals, grouping) SQL ka kaam hai aur
  Postgres us me sab se mazboot hai.
- **Flat table (spreadsheet) kharab kyun hai?** Ek hi table me har
  order line par customer ka naam, sheher aur product ki qeemat dobara
  likhi jati hai. Karachi Foods ka sheher ek row par Karachi aur dusri
  par Lahore ho gaya; Basmati ki qeemat kahin 1450 kahin 1600. Ek fact
  kai jagah likho ge to wo aapas me takrayega hi — yehi **anomalies**
  hain: update, insert aur delete anomaly.
- **Normal forms kya hain?** Teen asaan usool: **1NF** — har cell me
  sirf ek value (ek cell me do products nahi). **2NF** — har fact pure
  key par depend kare (customer ka sheher order ka hissa nahi,
  customer ka fact hai). **3NF** — koi fact kisi dusre non-key column
  par depend na kare (category product ke naam se nahi, apni table se
  aati hai). Nateeja: har fact **ek hi jagah** store hota hai.
- **Ek copy jaan boojh kar rakhi hai:** `order_items.unit_price` —
  sale ke waqt ki qeemat. Catalog ki qeemat kal badal jaye to purani
  invoice nahi badalni chahiye, is liye ye copy qasdan hai.
- **Tools kaise kaam karte hain?** Teen read-only tools hain:
  `describe_schema` design batata hai, `answer_business_question` das
  (10) tay-shuda sawalon me se ek ka jawab deta hai, `compare_designs`
  flat aur normalized dono par wohi sawal chala kar anomalies dikhata
  hai. Model **SQL nahi likh sakta** — sirf sawal ka naam chunta hai,
  SQL mera likha hua fixed hai.
- **Company ka data alag kaise rehta hai?** Har business row par
  `org_id` hai, har primary key me `org_id` shamil hai, aur har query
  `WHERE org_id = $1` se scoped hai — jahan `$1` hamesha **verified
  token** se aata hai, tool ke argument se kabhi nahi. Dusri company
  ka data mangna mumkin hi nahi.

## What I learned / What confused me

<!-- DRAFT reflection lines — rewrite in your own words before tagging. -->
- What I learned (DRAFT): normalization is not tidiness for its own
  sake — every anomaly in the flat table (two cities, two prices,
  totals that drift) came from storing one fact in many places, and
  each normal form is just the rule that removes one class of that
  duplication; the one deliberate exception, the price at the time of
  sale, taught me when a copy is a feature, not a bug.
- What was hard and how I got past it (DRAFT): trusting SQL I could
  not eyeball — the fix was testing the real migrations and the real
  query code against a real Postgres engine (PGlite) in the test run,
  with expected totals computed from the seed, instead of mocking the
  database and only testing that a mock was called.
- What I will learn next on my own (DRAFT): how row-level security
  (step 6) moves the org scoping from my WHERE clauses into the
  database itself, and when a query is slow enough to deserve an
  index — and how to prove it with EXPLAIN instead of guessing.

**Update — 9 Dec 2026:** This step is committed and tagged
`step-05-done`. Client tests are complete in **both** clients —
Claude (screenshot `claude.png` in this folder) and **ChatGPT**: the
server was added as a custom MCP server in ChatGPT (Plugins → Add
custom MCP server, OAuth sign-in with my own account), and in a chat
inside the "Mehreen MCP Tests" project the sales tools were called
live, returning total 2025 revenue of **351,160 across 75 orders** —
the same totals as in Claude. Screenshot saved as `chatgpt.png` in
this folder.
