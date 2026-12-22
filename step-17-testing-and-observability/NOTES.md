**Live MCP URL:** https://learn-mcp-step-17.mehreen6766.workers.dev/mcp

# Step 17 — Testing, Evals and Observability

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 17](https://img.shields.io/badge/Step_17-Testing_+_Evals_+_Observability-6C3483?style=for-the-badge)
![Vitest](https://img.shields.io/badge/Vitest-Workers_Runtime-6E9F18?style=for-the-badge)
![Evals](https://img.shields.io/badge/Evals-30_Prompts-6C3483?style=for-the-badge)
![CI](https://img.shields.io/badge/CI-GitHub_Actions-2088FF?style=for-the-badge)
![Tests](https://img.shields.io/badge/Tests-204%2F204_Passed-2ECC71?style=for-the-badge)

## What I built

Step 16's server as its own Worker `learn-mcp-step-17`, with the
proof and visibility layer:

- **Tests**: 204 passing, Vitest in the
  Workers runtime with real D1/KV/DO bindings, PGlite for the
  database layer, cross-tenant isolation suite included. What
  each layer catches: unit tests catch broken logic, Workers
  integration tests catch broken wiring/auth, isolation tests
  catch company leaks, evals catch the model choosing the wrong
  tool after a description change.
- **Evals**: `evals/evals.json` — 30 realistic sales-manager
  prompts with expected tool/widget; `npm run evals` runs the
  choice-only automated pass through the Claude API (needs a paid
  Anthropic API key — not run yet, recorded honestly in
  `evals/RESULTS.md`); the manual claude.ai pass is recorded in
  the same file (see Update — 19 Dec 2026 below), plus the
  tool-overlap review. ChatGPT and Claude Desktop manual passes
  are done too (30/30 each after fixes; see below). The runner
  exits non-zero on missing credentials, API
  errors, or a below-threshold pass — it never silently succeeds.
- **Observability**: one structured JSON log line per tool call
  (tool, org, user, duration, result — never arguments/secrets),
  Workers Logs + traces enabled in `wrangler.jsonc`,
  `OBSERVABILITY.md` explains where to look when something breaks.
- **Architecture boundaries**: `ARCHITECTURE.md` lists six rules
  (only db/queries.ts sets `app.tenant_id`, only src/db imports
  the `pg` driver, tenant keys built only in tenant.ts, no
  orgId/userId tool inputs, secrets read only in index/auth and
  Hyperdrive `connectionString` only in src/db, widgets import no
  server modules); `scripts/check-architecture.sh` enforces them
  and fails on missing folders.
- **CI**: repo-root `.github/workflows/step-17-ci.yml` runs the
  architecture check, typecheck and tests on every push/PR
  touching this step. (The copy that used to sit inside this
  folder never ran — GitHub only runs root workflows — and was
  removed to avoid drift. Evals are not in CI: they need a paid
  API key + staging token that are not repo secrets yet.)

## Architecture check — deliberate violation proof

I added a direct database-driver import to a tool file on purpose,
ran the check, and it failed as required (then I undid the edit):

```
FAIL [only src/db imports the driver (pg / @neondatabase)] src/index.ts:…:const _violation = () => import("pg");
Architecture check FAILED — see ARCHITECTURE.md
```
(The real driver is `pg`; an earlier version of this proof used
`@neondatabase/serverless`, which this server does not use, and
the check guarded the wrong names — both fixed.)

After undoing: `Architecture check passed (6 rules).`

## Roman Urdu me samajh

Ab server ke paas saboot hai ke wo sahi kaam karta hai: 204 tests,
30 eval sawal jo check karte hain ke model sahi tool chunta hai,
aur har tool call ka record log me. Architecture ke usool likhe hue
hain aur ek script har change ko check karti hai — agar koi galti
se boundary cross kare to CI wahin rok deta hai.

## Account-side setup (deploy checklist)

- Neon branch: **step-13 branch reused** (no new migration).
- D1 `learn-mcp-step-17-auth`, KV `learn-mcp-step-17-settings`,
  Hyperdrive pair reused from Step 15 (second account at the
  Free 10/10 Hyperdrive limit; no graded config deleted).
- Queues: `learn-mcp-step-17-order-imports` + `-dlq`,
  `learn-mcp-step-17-events` + `-dlq`.
- Workflow `learn-mcp-step-17-sales-report`.
- Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`.
- CI workflow is at repo root `.github/workflows/step-17-ci.yml`
  (push this commit so GitHub runs it; screenshot the green run).
- Manual eval pass: claude.ai, ChatGPT and Claude Desktop all
  done, 30/30 each after fixes (see below).

## Update — 12 Dec 2026

Deployed on my second Cloudflare account (mehreen6766.workers.dev)
as `learn-mcp-step-17`. Neon **step-13 branch reused** (Free branch
limit; no new migration in this step, earlier migrations additive).
D1 `learn-mcp-step-17-auth`
(`4364145e-01ad-447c-b6bc-abb961ff6257`), KV
`learn-mcp-step-17-settings`, Hyperdrive pair reused from Step 15
(account at Free 10/10 limit), queues
`learn-mcp-step-17-order-imports` + `-dlq` and
`learn-mcp-step-17-events` + `-dlq`, workflow
`learn-mcp-step-17-sales-report`. Company org id
`7c764aef-8f84-4953-bd41-9bdac5f44499`, seeded from org-demo-a,
demo policies copied (3 documents, 15 passages, 7 product
embeddings). Both secrets (`BETTER_AUTH_SECRET`,
`CONFIRMATION_SECRET`) uploaded with `wrangler secret put`.
Tests **185/185** passed.

**Claude test PASS (12 Dec 2026):** 2025 sales summary
**351,160 revenue / 75 orders / 334 units** (September peak
72,400, November lowest 10,800); return policy answer: unopened
items **30 days, full refund** (returns document, line 1), opened
14 days unused/original packaging. Evidence: `claude.png`.

**ChatGPT test PASS (12 Dec 2026):** 2025 sales summary
**351,160 revenue / 75 orders / 334 units** (September strongest
month); return policy answer: unopened items **30 days, full
refund** (returns document, line 1), opened 14 days
unused/original packaging. Evidence: `chatgpt.png`.

## Update — 19 Dec 2026 (manual evals + fixes)

Manual eval pass run in claude.ai on 19 Dec 2026, all 30 prompts.
First run: **25/30 PASS**, 2 half-fails (#6 product price not
returned, #8 order form could not open on its own) and 3 partials
(#15 non-member removal failed with a generic error, #22 empty
draft refused from memory without calling the tool, #26 existing
report status shown instead of a new background task). Recorded
honestly in `evals/RESULTS.md`.

Fixes made and tested (204/204): `find_products` now returns the
unit price; new read-only `open_order_form` tool opens the order
form without creating an order (**29 → 30 tools**);
`remove_member` on a non-member returns a structured
`not_a_member` result instead of an error; `submit_draft` on an
empty draft returns a structured `empty_draft` result instead of
an error; `submit_draft` / `generate_sales_report` /
`get_report_status` descriptions now steer the model to call the
right tool. Redeployed the same night, connector reconnected, and
the 5 affected prompts rerun: **5/5 PASS** (#6 price 1,450 shown,
#8 form opened with no order created, #15 clean not-a-member
answer, #22 tool called with a clean empty-draft answer, #26 new
report run waiting for approval). Final claude.ai result:
**30/30 PASS** (25 first run + 5 rerun). ChatGPT manual pass:
**30/30 PASS** after fixes (first run 27 PASS + 3 half, kept
honestly in `evals/RESULTS.md`). Claude Desktop manual pass:
**30/30 PASS** after the report not-found fix (first run 29 PASS
+ 1 half on eval 27, then a clean rerun). The automated API pass
is still not run (paid key).

## Reflection

- What was hard: aadha jawab aye to ghalti dhoondhna sab se mushkil laga.
- What I learned: test se ghalti jaldi mil jati hai.
- What I will do next time: pehle chotay sawalon se test karungi.
- Step 17 me mujhe ye samajh aya ke test se ghalti jaldi mil jati hai, test chalane se pata chal jata hai kahan ghalti hai. Shuru me aadha jawab aye to ghalti dhoondhna mushkil laga tha lekin ab samajh aa gaya hai.