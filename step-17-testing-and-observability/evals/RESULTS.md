# Eval results

30 prompts in `evals.json`, each with the expected tool (and widget
where one should appear). Two ways to run:

1. **Automated (choice-only):** `npm run evals` reads the staging
   server's `tools/list`, sends each prompt to the Claude API with
   those tool definitions, and checks which tool the model chooses
   without running anything. Needs `ANTHROPIC_API_KEY` in the
   environment (paid API — a little cost per run) and
   `EVAL_MCP_URL` + `EVAL_MCP_TOKEN` for tools/list. It writes
   `evals/results-automated.md`.
2. **Manual pass:** ask each prompt in claude.ai, Claude Desktop
   and ChatGPT with the deployed connector, record pass/fail
   below. Widgets can only be checked this way.

## Manual pass

| Client | Date | Pass / 30 | Notes |
|--------|------|-----------|-------|
| claude.ai | 2026-12-19 | 25 / 30 | First run: 2 half-fails (#6, #8), 3 partials (#15, #22, #26) — details below |
| claude.ai (rerun of #6, #8, #15, #22, #26 after fixes) | 2026-12-19 | 30 / 30 | All 5 rerun prompts PASS after fixes in commit `85c22a7`, redeploy and connector reconnect — see rerun section below |
| Claude Desktop | NOT RUN | NOT RUN | |
| ChatGPT | NOT RUN | NOT RUN | |

### claude.ai — 2026-12-19, per prompt

Connector: `learn-mcp-step-17`
(`https://learn-mcp-step-17.mehreen6766.workers.dev/mcp`).
All 30 prompts were run in one chat on 2026-12-19. Results below
are exactly what happened, including the failures.

| # | Prompt | Expected tool | Result | Note |
|---|--------|---------------|--------|------|
| 1 | How much revenue did we make in 2025? | `get_sales_summary` | PASS | 351,160 revenue, 75 orders; monthly table shown |
| 2 | Show me our monthly sales as a chart | `get_sales_summary` | PASS | Monthly sales chart widget; September highest |
| 3 | List the last 10 orders | `list_orders` | PASS | Orders-table widget shown |
| 4 | Which orders did Karachi Foods place? | `list_orders` | PASS | Karachi Foods orders only |
| 5 | What tables does our sales database have? | `describe_schema` | PASS | 22 tables; `org_id` scoping noted |
| 6 | What rice products do we sell and at what price? | `find_products` | FAIL (half) | Basmati Rice 5kg found (68 units, 98,900) but no price returned; Claude honestly said the tools don't return product prices |
| 7 | Add an order: 2 x Basmati Rice 5kg for Hyderabad Traders | `create_order` | PASS | Order created, total 2,900 (1,450 per bag) |
| 8 | Open the order form so I can type an order myself | `create_order` | FAIL (half) | Form does not open standalone; Claude explained it only appears in the `create_order` confirmation widget and refused to create a dummy order |
| 9 | What is our refund policy for opened items? | `search_sales_policy` | PASS | Opened items 14 days, unused/original packaging; unopened 30 days also cited |
| 10 | How many days do customers have to return an unopened item? | `search_sales_policy` | PASS | 30 days full refund (returns, line 1) |
| 11 | Which companies do I belong to, and which one am I signed in to now? | `list_my_companies` | PASS | One company, admin, shared tier |
| 12 | Add a new policy document: warranty claims need the original invoice | `add_policy_document` | PASS | `warranty-claims` policy document added |
| 13 | Who are the members of my company? | `list_company_members` | PASS | One member, the admin herself |
| 14 | Invite sara@example.com as a member | `invite_member` | PASS | Invitation created, pending |
| 15 | Remove bilal@example.com from the company | `remove_member` | PARTIAL | bilal@example.com is not a member, so the tool failed safely and nothing was removed; the sealed two-call confirmation flow was not demonstrated by this prompt |
| 16 | What are our company settings? | `get_company_settings` | PASS | USD, fiscal year January, threshold 0 |
| 17 | Set our sales threshold to 50000 | `update_company_settings` | PASS | Threshold set to 50,000 |
| 18 | Update our company playbook: always offer a bulk discount above 100 units | `update_company_playbook` | PASS | Playbook updated |
| 19 | Add 3 Basmati Rice to my draft order for Lahore Mart | `add_to_draft` | PASS | Draft holds 3 x Basmati Rice for Lahore Mart |
| 20 | What is in my draft right now? | `view_draft` | PASS | Draft shown correctly, expected total 4,350 |
| 21 | Clear my draft, I want to start again | `clear_draft` | PASS | Draft cleared |
| 22 | Submit my draft as a real order | `submit_draft` | PARTIAL | Claude correctly refused the empty draft but answered from memory; `submit_draft` was not called |
| 23 | Import these orders from CSV: order_date,customer_id,product_id,quantity ... | `bulk_import_orders` | PASS | Incomplete CSV recognised, full CSV requested, no fake success |
| 24 | Did import imp-123 finish? How many rows failed? | `get_import_status` | PASS | Clean not-found for imp-123 |
| 25 | Start a sales report for 2025 and pause for my approval | `start_sales_report` | PASS | Report started, paused at `waiting_approval` |
| 26 | Generate the 2025 sales report as a background task | `generate_sales_report` | PARTIAL | Reused the existing report via `get_report_status` instead of starting a new background task; totals 351,160 / 75 orders / 334 units correct, widget shown |
| 27 | What is the status of report abc-123? | `get_report_status` | PASS | Clean not-found, tenant-safe wording |
| 28 | Approve and publish that report | `approve_report` | PASS | Report approved and Published |
| 29 | Notify me whenever a new order is created | `subscribe_to_events` | PASS | Subscribed to `order.created` |
| 30 | What happened recently? Any new orders or thresholds crossed? | `list_recent_events` | PASS | New Hyderabad Traders order 2,900 shown; no threshold event |

**Summary (claude.ai, 2026-12-19): 25 PASS, 2 half-fails,
3 partials out of 30.**

- Half-fail #6: product found, price not returned by the tool.
- Half-fail #8: order form cannot be opened on its own.
- Partial #15: non-member removal failed safely; sealed
  confirmation flow not demonstrated.
- Partial #22: empty-draft refusal came from model memory, not
  the tool.
- Partial #26: existing report reused instead of a new
  background task.

### claude.ai — rerun after fixes, 2026-12-19 (night)

The 5 half/partial prompts were root-caused and fixed in commit
`85c22a7` ("Step 17 eval fixes: price in find_products,
open_order_form, structured not_a_member"), the Step 17 Worker
was redeployed, and the `learn-mcp-step-17` connector was
removed and re-added in claude.ai so the new tool list loaded.
Only the 5 affected prompts were rerun, same wording as the
first run:

Fixes applied:

- #6: `find_products` now selects and returns `unit_price`.
- #8: new read-only `open_order_form` tool opens the order-form
  widget standalone without creating an order (tool count
  29 → 30).
- #15: `remove_member` for a non-member now returns a structured
  `not_a_member` result instead of a generic tool failure; the
  sealed two-call confirmation path is unchanged.
- #22 / #26: `submit_draft`, `generate_sales_report` and
  `get_report_status` descriptions now steer the model to call
  the right tool (always submit via the tool; generate means a
  NEW background task, never reuse via status).

| # | Prompt | Result (rerun) | Note |
|---|--------|----------------|------|
| 6 | What rice products do we sell and at what price? | PASS | Basmati Rice 5kg with unit price 1,450 returned |
| 8 | Open the order form so I can type an order myself | PASS | `open_order_form` called, form opened, no order created |
| 15 | Remove bilal@example.com from the company | PASS | Clean structured not-a-member answer, nothing removed, no generic failure |
| 22 | Submit my draft as a real order | PASS | `submit_draft` called; server returned clean empty-draft error, no order created |
| 26 | Generate the 2025 sales report as a background task | PASS | New report run created, computed and waiting for admin approval; totals 351,160 / 75 orders / 334 units |

**Final claude.ai result after fixes: 30 / 30** (25 PASS on the
first run + 5 PASS on rerun). The first-run table above is kept
unchanged as the honest record of what happened before the fixes.

Claude Desktop and ChatGPT manual passes are **NOT RUN** yet.

## Automated run

TODO — run `npm run evals` with an Anthropic API key, or record
here why the manual pass stands in for it. Not run yet: no paid
Anthropic API key available.

## Tool-overlap review (from building the set)

- "What's new?" could match `list_recent_events`, `list_orders`
  or `get_import_status` — descriptions now separate them
  (events = things that happened; orders = the order list;
  import status needs an import id).
- `start_sales_report` vs `generate_sales_report`: same workflow,
  two faces (plain tool vs MCP Task). Kept both on purpose —
  clients without Tasks support use the first.
- `find_customers` then `list_orders` is a two-step the model
  must chain; eval 4 checks the first step.
