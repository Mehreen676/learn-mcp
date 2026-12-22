**Live MCP URL:** https://learn-mcp-step-13.mehreen6766.workers.dev/mcp

# Step 13 — Durable Jobs with Cloudflare Workflows: Reports That Survive Crashes

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 13](https://img.shields.io/badge/Step_13-Workflows-6C3483?style=for-the-badge)
![Cloudflare Workflows](https://img.shields.io/badge/Cloudflare_Workflows-Durable_Jobs-F38020?style=for-the-badge)
![Cloudflare Queues](https://img.shields.io/badge/Cloudflare_Queues-Bulk_Imports-F38020?style=for-the-badge)
![Durable Objects](https://img.shields.io/badge/Durable_Objects-UserState-6C3483?style=for-the-badge)
![MCP Apps](https://img.shields.io/badge/MCP_Apps-ui%3A%2F%2F_Resources-6C3483?style=for-the-badge)
![Neon](https://img.shields.io/badge/Neon_Postgres-Shared_+_Dedicated_DB-00E599?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-148%2F148_Passed-2ECC71?style=for-the-badge)

## What I built

Step 12's server (multi-tenancy, widgets, skills, per-user drafts,
queue bulk imports), deployed as its own Worker
`learn-mcp-step-13`, plus a **durable sales-report job on Cloudflare
Workflows**. The `SalesReportWorkflow` class lives in the same
Worker that serves `/mcp` (`src/report-workflow.ts`), bound as
`SALES_REPORT_WORKFLOW`. Three new tools drive it:

| Tool | Who | What it does |
|---|---|---|
| `start_sales_report` | Any signed-in user | Starts a Workflow run for one year of the caller's company, records the `reports` row (migration 0008; the report id IS the Workflow instance id) and returns the run id straight away. |
| `get_report_status` | Any signed-in user | Shows the run's state (running, waiting_approval, published, refused, failed), the Workflow instance's own status, and the computed summary once it exists. Another company's run id answers exactly like a missing one. |
| `approve_report` | Admin only | Sends the `approval` event the Workflow's publish step is waiting for. |

The Workflow itself runs as named durable steps: create the report
row, read the year's orders in pages of 100 (one step per page),
compute totals by month, product and customer, save the report to
Neon as `waiting_approval`, then **wait for a manager's approval**
with `step.waitForEvent` (7-day timeout) before the publish step.

## The lesson: durable execution

A job written as named steps whose results are saved survives
crashes and redeploys: a finished step is not run again, a failed
step is retried, and a waiting instance uses no CPU while it waits
for a person. That is why every step here is idempotent — the
report row insert is `ON CONFLICT DO NOTHING`, the page reads and
summary computation are pure reads, saving the summary writes the
same value twice, and publishing an already-published report is a
no-op success.

Queue, Workflow or Durable Object: a Queue (step 12) is many
independent pieces of work; a Workflow is one job with ordered
steps, waits and a status to check; a Durable Object (step 11) is
small per-user state that must always be consistent.

## How isolation works

The Workflow params carry the step 7 tenant envelope stamped from
the verified token, and every step's queries run through the tenant
router, so row-level security applies exactly as for tool calls.
Status and approval tools load the report through the caller's org
scope first, so another company's run id is refused identically to
a missing one.

Authority is re-checked at publish time, inside the Workflow: the
approver must **still** be an admin and the starter must **still**
be a member, read live from the D1 `member` table. A demotion or
removal between approval and publish ends the run as `refused` with
a clear reason and publishes nothing. Tests cover both cases.

## What was verified locally — and what was not

Verified locally: **148/148 tests pass** (`npx vitest run`) and the
typecheck is clean. The new `test/report.test.ts` suite runs the
real migrations (including 0008) and the exact functions each
Workflow step calls, against PGlite: paged reads and the seeded
2025 totals (revenue 351,160, 75 orders, 334 units, September the
strongest month at 72,400, Hyderabad Traders the top customer),
idempotent report-row creation, publish, demoted-approver refusal,
removed-starter refusal, and cross-tenant run-id refusal.

## Update — 11 Dec 2026: deployed and tested live

This step is now deployed and tested end to end in both clients.

- **Where:** my second Cloudflare account (subdomain
  `mehreen6766.workers.dev`), because the first account reached the
  free plan's Hyperdrive config limit at step 11. Live URL:
  https://learn-mcp-step-13.mehreen6766.workers.dev/mcp
- **Neon:** branch `step-13`, created from `step-12`. Migration
  `0008_sales_reports.sql` applied to both tenant databases
  (shared `neondb` and dedicated `enterprise-dedicated`) with
  `npm run db:migrate:all-tenants`.
- **Cloudflare resources:** D1 `learn-mcp-step-13-auth`, KV
  `learn-mcp-step-13-settings`, the Hyperdrive pair (shared +
  dedicated) for the `step-13` branch, queues
  `learn-mcp-step-13-order-imports` and
  `learn-mcp-step-13-order-imports-dlq`, and the Workflow
  `learn-mcp-step-13-sales-report`, registered by the deploy.
- **Company:** org id `45dfb2d8-efe8-4d70-b3fd-58f948cf63b1`
  (Mehreen Asghar Ali's Company), seeded by copying the demo
  company; policy documents copied too (3 documents, 15 passages,
  description embeddings filled for 7 products).
- **Tests:** 148/148 pass locally, typecheck clean.
- **Claude test — PASS:** `start_sales_report` for 2025 created
  report `01996cf1-6e45-472b-aff4-47f0677d8abd`; it paused at
  `waiting_approval` with revenue 351,160, 75 orders, 334 units
  (September strongest at 72,400). After `approve_report`, the
  Workflow published it, and `get_report_status` confirmed the
  same totals. See `claude.png`.
- **ChatGPT test — PASS:** the same report checked from ChatGPT
  with `get_report_status` shows **Published / Complete** with the
  same totals (351,160, 75 orders, 334 units) — the durable job
  finished in the background and both clients see the same result.
  See `chatgpt.png`.

Workflows is included in the Workers free plan, so no paid feature
was needed.

## Account-side setup

- D1 `learn-mcp-step-13-auth` (binding `AUTH_DB`), KV
  `learn-mcp-step-13-settings` (binding `SETTINGS_KV`), and the two
  Hyperdrive configs for the Neon branch `step-13` (shared +
  dedicated, query caching off): ids created at deploy time and
  pasted into `wrangler.jsonc`.
- Queues `learn-mcp-step-13-order-imports` and its `-dlq` (step
  12's feature, this step's own names), created with
  `npx wrangler queues create …`.
- The Workflow `learn-mcp-step-13-sales-report` needs nothing
  created first — deploying registers it from `wrangler.jsonc`.
- Neon branch `step-13` from `step-12`, migrations applied to every
  tenant database with `npm run db:migrate:all-tenants`.
- Only `.dev.vars.example` is committed; the real secret is set
  with `wrangler secret put BETTER_AUTH_SECRET`.

## Roman Urdu mein asaan alfaaz mein

Kuch kaam aik tool call mein khatam nahi hote — saal bhar ki sales
report banana, phir manager ki approval ka intezaar karna. Agar ye
kaam aam request mein karein to time out ho jayega, aur server
restart ho to sab dobara shuru karna parega. Is step mein
**Workflow** aa gaya hai: kaam chhote chhote named steps mein
tuta hua hai, har step ka result save ho jata hai, fail hone par
sirf wahi step dobara chalta hai, aur approval ke intezaar mein job
soya rehta hai, CPU bhi nahi khata. Tool sirf run id de kar jawab
de deta hai, aur model baad mein status pooch sakta hai. Publish
karne se pehle dobara check hota hai ke approve karne wala ab bhi
admin hai aur report shuru karne wala ab bhi company ka member —
agar nahi, to report publish nahi hoti aur wajah likh di jati hai.

## Reflection

- What was hard: workflow banana aur lagana sab se mushkil laga.
- What I learned: approval ke baghair report publish nahi hoti.
- What I will do next time: pehle approval par rukna test karungi.
- Step 13 me mujhe ye samajh aya ke report approval ke baghair publish nahi hoti, workflow beech me ruk kar approval ka wait karta hai. Shuru me workflow banana mushkil laga tha lekin ab samajh aa gaya hai.
