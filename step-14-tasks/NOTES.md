**Live MCP URL:** https://learn-mcp-step-14.mehreen6766.workers.dev/mcp

# Step 14 — Long-Running Work with Tasks: The Standard Face of the Report Job

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 14](https://img.shields.io/badge/Step_14-MCP_Tasks-6C3483?style=for-the-badge)
![MCP Tasks](https://img.shields.io/badge/MCP_Tasks-io.modelcontextprotocol%2Ftasks-6C3483?style=for-the-badge)
![Cloudflare Workflows](https://img.shields.io/badge/Cloudflare_Workflows-Durable_Jobs-F38020?style=for-the-badge)
![Cloudflare Queues](https://img.shields.io/badge/Cloudflare_Queues-Bulk_Imports-F38020?style=for-the-badge)
![MCP Apps](https://img.shields.io/badge/MCP_Apps-TaskStatus_Widget-6C3483?style=for-the-badge)
![Neon](https://img.shields.io/badge/Neon_Postgres-Shared_+_Dedicated_DB-00E599?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-157%2F157_Passed-2ECC71?style=for-the-badge)

## What I built

Step 13's server, deployed as its own Worker `learn-mcp-step-14`,
with the **MCP Tasks extension** (`io.modelcontextprotocol/tasks`)
put on top of the same `generate_sales_report` Workflow. Every task
IS one Workflow instance: the taskId is the instance id and the
`reports` row id, so any copy of this stateless Worker can answer
for it.

- `generate_sales_report` starts the Workflow and returns a task
  handle straight away. A report covering **more than one year**
  first pauses: the task moves to `input_required` with an
  elicitation form stating the range, and only runs once the
  starter confirms.
- `tasks/get` maps the report row to the task lifecycle —
  `working`, `input_required`, `completed` (with the finished
  report as the result), `failed` (with the refusal reason as the
  error), `cancelled` — with a status message and a suggested
  polling interval.
- `tasks/update` delivers the confirmation answer to the waiting
  Workflow (`step.waitForEvent`). Only the user who started the
  task may confirm it, and they must still be a member when the
  answer arrives; otherwise the task is cancelled with a clear
  reason instead of continuing.
- `tasks/cancel` terminates the Workflow run and marks the report
  `cancelled` (a published report cannot be cancelled, and
  cancelling never overwrites one).
- The step 13 tools — `start_sales_report`, `get_report_status`,
  `approve_report` — stay as the fallback for clients without Tasks
  support, and `get_report_status` now opens the new **TaskStatus
  widget** (`ui://widgets/task-status.html`) showing progress and
  then the finished report.

The installed MCP SDK v2 carries the Tasks wire types but no Tasks
runtime, so the `tasks/*` methods are registered by hand with the
low-level `setRequestHandler`, following the extension schema's
shapes (`src/tasks.ts` holds the mapping; `src/index.ts` the
handlers). Migration 0009 adds the `waiting_confirmation` and
`cancelled` report states and the `end_year` column.

## The lesson: a standard handle for long work

In step 13 the model had to call my own status tool to check on a
job. Tasks is the standard way to do the same thing: the call
returns a durable handle, the client polls `tasks/get`, answers
`input_required` with `tasks/update`, and can cancel — without
every server inventing its own start-and-check tools, and without
holding a connection open. The engine underneath does not change:
the Workflow still does the durable work, and Tasks is its
protocol face.

## How isolation works

Every `tasks/*` handler first loads the report through the
caller's org scope: another company's taskId is refused exactly
like a missing one, for `tasks/get`, `tasks/update` and
`tasks/cancel` alike, so a guessed id reveals nothing. The
confirmation is bound to the starter: a different user — even in
the same company — cannot confirm someone else's task, and the
starter's membership is re-checked when the answer arrives and
again inside the Workflow before it continues.

## What was verified locally — and what was not

Verified locally: **157/157 tests pass** (`npx vitest run`,
including the rebuilt TaskStatus widget bundle) and the typecheck
is clean. The new `test/tasks.test.ts` suite covers the lifecycle
mapping (working / input_required with its elicitation form /
completed with the report result / failed / cancelled), the
confirmation parser failing closed on decline and unexpected
shapes, the waiting-confirmation and cancelled database states,
cancel never overwriting a published report, and cross-tenant
task-id refusal.

## Update — 11 Dec 2026 (deployed and tested)

Deployed live in my second Cloudflare account (the first account
reached the Hyperdrive free-plan limit at step 11, so steps 11–14
run on the `mehreen6766.workers.dev` subdomain). Resources: D1
`learn-mcp-step-14-auth`, KV `learn-mcp-step-14-settings`, the
Hyperdrive pair (shared + dedicated), queues
`learn-mcp-step-14-order-imports` + `-dlq`, and the Workflow
`learn-mcp-step-14-sales-report` registered by the deploy.

Neon: the free plan's branch limit was reached, so this step
**reuses the `step-13` branch** instead of creating a new one —
migration 0009 is additive (new report states + `end_year`), so
step 13 is unaffected. Migrations applied to both tenant
databases. My company (org id
`45303380-c6da-4d5f-af35-b7bd0696936d`) was seeded from the demo
company, and the policy documents copied (3 documents, 15
passages, 7 product embeddings). Tests: **157/157 pass**.

- **Claude test — PASS** (`claude.png`): `generate_sales_report`
  for 2025 started report `cd848712-95ab-4564-8b9c-73ee203cf636`;
  it paused at `waiting_approval`, I approved it, and it
  **published** with revenue **351,160**, **75 orders**, **334
  units**. The TaskStatus widget ("Sales report task — 2025")
  showed the published status and totals. A single-year report
  needs no confirmation, so no elicitation form appeared — that
  pause is only for ranges longer than one year.
- **ChatGPT test — PASS** (`chatgpt.png`): the same report read
  back as **Published / Complete** with the same totals
  (351,160 / 75 / 334), TaskStatus widget included — cross-client
  proof the task state lives on the server, not in one client.

## Account-side setup

- D1 `learn-mcp-step-14-auth` (binding `AUTH_DB`), KV
  `learn-mcp-step-14-settings` (binding `SETTINGS_KV`), and the two
  Hyperdrive configs (shared + dedicated, query caching off) —
  created and pasted into `wrangler.jsonc` at deploy time.
- Queues `learn-mcp-step-14-order-imports` and its `-dlq`, created
  with `npx wrangler queues create …`.
- The Workflow `learn-mcp-step-14-sales-report` needs nothing
  created first — deploying registers it from `wrangler.jsonc`.
- Neon branch `step-13` reused (free-plan branch limit),
  migrations applied to every tenant database with
  `npm run db:migrate:all-tenants`.
- Only `.dev.vars.example` is committed; the real secret is set
  with `wrangler secret put BETTER_AUTH_SECRET`.

## Roman Urdu mein asaan alfaaz mein

Step 13 mein report ki khabar lene ke liye model ko mera apna
status tool chalana parta tha. Is step mein wahi kaam **standard
MCP Tasks** se hota hai: tool foran aik task handle de deta hai,
client `tasks/get` se poochta rehta hai ke kaam kahan tak pohancha,
aur jab report aik saal se zyada ki ho to task ruk kar poochta hai
"pakka chalaoon?" — jawab `tasks/update` se jata hai, aur sirf wahi
user jawab de sakta hai jis ne task shuru kiya tha. `tasks/cancel`
se kaam roka bhi ja sakta hai. Neeche engine wahi Workflow hai;
Tasks sirf us ka standard chehra hai, taake har client bina mere
khaas tools ke bhi lamba kaam track kar sake. Dusri company ka task
id bilkul aise hi refuse hota hai jaise wo ho hi na.

## Reflection

- What was hard: task ko cancel ya update karna sab se mushkil laga.
- What I learned: task ka status kabhi bhi check ho sakta hai.
- What I will do next time: pehle status sahi dikhna test karungi.
- Step 14 me mujhe ye samajh aya ke task ka status kabhi bhi check ho sakta hai, task kahan tak pohncha hai ye screen par nazar aata hai. Shuru me task cancel ya update karna mushkil laga tha lekin ab samajh aa gaya hai.
