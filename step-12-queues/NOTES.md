**Live MCP URL:** https://learn-mcp-step-12.mehreen6766.workers.dev/mcp

# Step 12 — Background Work with Queues: Bulk Imports That Answer Straight Away

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 12](https://img.shields.io/badge/Step_12-Queues-6C3483?style=for-the-badge)
![Cloudflare Queues](https://img.shields.io/badge/Cloudflare_Queues-Producer_+_Consumer-F38020?style=for-the-badge)
![Durable Objects](https://img.shields.io/badge/Durable_Objects-UserState-6C3483?style=for-the-badge)
![MCP Apps](https://img.shields.io/badge/MCP_Apps-ui%3A%2F%2F_Resources-6C3483?style=for-the-badge)
![Cloudflare](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Neon](https://img.shields.io/badge/Neon_Postgres-Shared_+_Dedicated_DB-00E599?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-142%2F142_Passed-2ECC71?style=for-the-badge)

## What I built

Step 11's multi-tenant sales server (Better Auth + D1 auth, the
tenant module and router, data/company/search tools, the three
React MCP Apps widgets, pgvector search, Skills over MCP, per-user
Durable Object drafts), deployed as its own Worker
`learn-mcp-step-12`, plus **background bulk imports on Cloudflare
Queues**: the same Worker is producer and consumer. Two new tools:

| Tool | Who | What it does |
|---|---|---|
| `bulk_import_orders` | Any signed-in user | Takes CSV text whose header is exactly `order_date,customer_id,product_id,quantity`, records the import in Neon (`imports` table, migration 0007), splits the rows into batches of 50, sends them to the `learn-mcp-step-12-order-imports` queue and answers straight away with the import id. |
| `get_import_status` | Any signed-in user | Reports the caller's own import: running/finished/refused, rows done, rows failed with reasons (first 20), rows pending. Another company's import id answers exactly like a missing one. |

The Worker's `queue()` consumer writes each batch through the
tenant router (so row-level security applies), records every row's
outcome in `import_rows`, and acks per message. Messages that
exhaust their retries land on the
`learn-mcp-step-12-order-imports-dlq` dead-letter queue, whose
consumer (the same Worker) marks their rows failed with a reason —
an import always finishes instead of waiting forever.

## The lesson: at-least-once delivery means idempotent writes

A queue can deliver the same message more than once, so every
consumer write is keyed to be safe to repeat: each row is recorded
under `(import_id, row_number)` and the order it creates carries
the deterministic id `imp-<import_id>-<row_number>`, inserted with
`ON CONFLICT DO NOTHING`. Delivering the same batch twice creates
no duplicate orders — a test proves exactly that.

Errors are split by kind. Row-level problems (unknown customer or
product, bad date, bad quantity) are recorded as failed rows with a
reason and the message is acked, because retrying would never fix
them. Only unexpected database failures throw, so the queue retries
those (3 retries, then the dead-letter queue).

## How isolation works

Every queue message carries the step 7 tenant envelope
(`orgId`, `userId`, `requestId`) stamped from the **verified
token**, plus the tier so the consumer routes to the same database.
The CSV never names a company — a `company` column makes the
header invalid, so a file can never choose where its rows land.

Authority is re-checked at run time: before writing, the consumer
looks the starter up in the D1 `member` table again. If they were
removed from the company mid-import, the remaining batches are
refused, the import is marked `refused` with a reason, and nothing
is written. A test removes the user mid-import and asserts exactly
that.

## What was verified locally — and what was not

Verified locally: **142/142 tests pass** (`npx vitest run`) and the
typecheck is clean. The new `test/imports.test.ts` suite runs the
real migrations (including 0007) and the real consumer code
against PGlite: CSV parsing and header refusal, good rows imported
while bad rows are recorded with reasons, duplicate delivery
creating no duplicate orders, a removed starter's batches refused,
dead-letter rows marked failed, and cross-tenant import ids
refused.

The live deployment and the Claude/ChatGPT tests are recorded in
the dated update below.

### File uploads, looking ahead

In this step the CSV travels as text inside the tool call, so it
passes through the model's context and is capped (200,000
characters / 5,000 rows, with a clear error past that). When
clients support MCP's File Uploads extension, `bulk_import_orders`
would instead hand the client a pre-signed upload target (for
example Cloudflare R2 under an `org:<orgId>:` key), the client
would send the file there directly over HTTPS, and the tool would
queue batches read from that object — the bytes would never pass
through the model, and the size cap could grow.

## Account-side setup (done — real ids in the committed files)

- D1 `learn-mcp-step-12-auth` (binding `AUTH_DB`), KV
  `learn-mcp-step-12-settings` (binding `SETTINGS_KV`), and the two
  Hyperdrive configs for the Neon branch `step-12` (shared +
  dedicated, query caching off): created, with their real ids in
  `wrangler.jsonc`.
- Queues `learn-mcp-step-12-order-imports` and
  `learn-mcp-step-12-order-imports-dlq`: created with
  `npx wrangler queues create …`; they bind by name, no ids.
- Neon branch `step-12` created from `step-11`, migrations applied
  to every tenant database with `npm run db:migrate:all-tenants`.
- Only `.dev.vars.example` is committed; the real secret is set
  with `wrangler secret put BETTER_AUTH_SECRET`.

## Update — 11 Dec 2026

Deployed live and tested in both clients.

- **Deployment:** second Cloudflare account (subdomain
  `mehreen6766.workers.dev`), because the first account reached the
  free-plan Hyperdrive limit at Step 11. Live URL:
  https://learn-mcp-step-12.mehreen6766.workers.dev/mcp
- **Resources created:** Neon branch `step-12` (from `step-11`),
  D1 `learn-mcp-step-12-auth`, KV `learn-mcp-step-12-settings`,
  the Hyperdrive pair (shared + dedicated), and the queues
  `learn-mcp-step-12-order-imports` and
  `learn-mcp-step-12-order-imports-dlq` (the deploy output showed
  the producer and both consumers bound).
- **Database:** migration `0007_bulk_imports.sql` applied to both
  tenant databases ("Migrations are current on 2 tenant
  database(s)"). Signed up as Mehreen Asghar Ali; company org id
  `c82c50c4-23c7-49ca-a08d-84b0a3f05a4e`. Demo company seeded into
  my org, and policies copied: 3 policy documents, 15 passages,
  filled description embeddings for 7 products.
- **Tests:** 142/142 pass locally and on my laptop.
- **Claude test — PASS:** 2025 totals before the import were
  exactly 351,160 revenue, 75 orders, 334 units. Then
  `bulk_import_orders` imported 2 CSV rows (Karachi Foods, Basmati
  Rice 5kg, quantities 2 and 1, dated 2025-12-01 and 2025-12-02)
  as import `imp-df4b345d-7299-4a3c-9045-989ccdf262d8`;
  `get_import_status` reported it finished: **2 of 2 rows done,
  0 failed, 0 pending**. Evidence: `claude.png`.
- **ChatGPT test — PASS:** connected the same server as a custom
  MCP plugin and asked for the 2025 totals plus the status of the
  same import id. Totals after the import: **355,510 revenue, 77
  orders, 337 units** (the two imported rows added 4,350 revenue,
  2 orders and 3 units), and the same import showed **Finished,
  2/2** — the queue's work is visible from the other client, which
  proves the import really landed in Neon and is not client-local
  state. Evidence: `chatgpt.png`.

## Roman Urdu mein asaan alfaaz mein

Pichle steps mein har tool call usi waqt kaam khatam karke jawab
deta tha. Magar agar customer hazaron orders ki CSV file le aye to
aik hi call mein sab likhna mumkin nahi — time out ho jayega aur
aadha kaam reh jayega. Is step mein **queue** aa gayi hai: tool
sirf rows ko queue mein daal kar foran import id de deta hai, aur
peeche background mein consumer aik aik batch Neon mein likhta
rehta hai. Agar koi message dobara aa jaye to duplicate order nahi
banta, kyunke har row ki pehchan import id aur row number se hoti
hai. Jo rows ghalat hon, unki wajah likh kar bata di jati hai, aur
jo message baar baar fail ho wo dead-letter queue mein chala jata
hai taake import hamesha ke liye atka na rahe. Company hamesha
sign-in se aati hai, file se kabhi nahi — aur agar import shuru
karne wala user beech mein company se nikaal diya jaye to baqi rows
likhi hi nahi jateen.

## Reflection

- What was hard: do queues banana aur lagana sab se mushkil laga.
- What I learned: bara kaam background me ho sakta hai.
- What I will do next time: pehle chota import test karungi.
- Step 12 me mujhe ye samajh aya ke bara kaam background me ho sakta hai, do queues se fail wala kaam alag ho jata hai. Shuru me queues lagana mushkil laga tha lekin ab samajh aa gaya hai.
