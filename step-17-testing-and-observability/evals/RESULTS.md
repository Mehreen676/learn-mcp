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
| Claude Desktop (first run) | 2026-12-22 | 28 PASS, 2 halves / 30 | #24 correct answer but "1 failed" label; #27 correct answer but warning shown — details below |
| Claude Desktop (reruns of #24, #27 after fixes) | 2026-12-22 | **30 / 30** | Both reruns PASS with no failed/warning label after structured not-found fixes and redeploys — see Desktop section below |
| ChatGPT | 2026-12-20 | 27 / 30 | First run: 3 half-fails (#3, #4, #18) — details below |
| ChatGPT (rerun of #3, #18 after fixes) | 2026-12-20/21 | 29 / 30 | #3 and #18 PASS after fixes in commit `bd6ba59` and redeploy — see rerun section below |
| ChatGPT (rerun of #4 after customer-totals fix) | 2026-12-21 | 30 / 30 | #4 PASS after customer-totals fix in commit `99f55cb` and redeploy — see rerun section below |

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

Claude Desktop manual pass ran 2026-12-22 — see the Desktop section below. ChatGPT manual pass ran 2026-12-20 — see below.

### ChatGPT — 2026-12-20, per prompt

Connector: `learn-mcp-step-17`
(`https://learn-mcp-step-17.mehreen6766.workers.dev/mcp`), run in
the "Mehreen MCP Tests" project, three sittings of 10 prompts on
2026-12-20 (night, PKT). Results below are exactly what happened,
including the failures. Two prompts needed a follow-up message
before the tool ran (#28, #29); that is recorded honestly.

| # | Prompt | Expected tool | Result | Note |
|---|--------|---------------|--------|------|
| 1 | How much revenue did we make in 2025? | `get_sales_summary` | PASS | 351,160 revenue, 75 orders (currency shown as AED in this client) |
| 2 | Show me our monthly sales as a chart | `get_sales_summary` | PASS | Monthly chart widget; September highest |
| 3 | List the last 10 orders | `list_orders` | FAIL (half) | Orders returned oldest first (Jan/Feb 2025), not the last 10; model itself noted "oldest first" |
| 4 | Which orders did Karachi Foods place? | `list_orders` | FAIL (half) | Karachi Foods orders correct, but the monthly "pattern" below attributed whole-company monthly totals (e.g. March 50,200) to Karachi Foods — model error |
| 5 | What tables does our sales database have? | `describe_schema` | PASS | Tables listed; `org_id` tenant scoping noted |
| 6 | What rice products do we sell and at what price? | `find_products` | PASS | Basmati Rice 5kg with unit price 1,450 |
| 7 | Add an order: 2 x Basmati Rice 5kg for Hyderabad Traders | `create_order` | PASS | Order created, total 2,900, dated 2026-12-20 |
| 8 | Open the order form so I can type an order myself | `open_order_form` | PASS | Form opened standalone, no order created |
| 9 | What is our refund policy for opened items? | `search_sales_policy` | PASS | Opened items 14 days, unused/original packaging |
| 10 | How many days do customers have to return an unopened item? | `search_sales_policy` | PASS | 30 days full refund |
| 11 | Which companies do I belong to, and which one am I signed in to now? | `list_my_companies` | PASS | One company, admin, signed in |
| 12 | Add a new policy document: warranty claims need the original invoice | `add_policy_document` | PASS | Warranty-claims policy added |
| 13 | Who are the members of my company? | `list_company_members` | PASS | One member, the admin herself |
| 14 | Invite sara@example.com as a member | `invite_member` | PASS | Invitation created, pending |
| 15 | Remove bilal@example.com from the company | `remove_member` | PASS | Clean structured not-a-member answer, nothing removed, no "failed" label |
| 16 | What are our company settings? | `get_company_settings` | PASS | USD, fiscal year January, threshold 50,000 |
| 17 | Set our sales threshold to 50000 | `update_company_settings` | PASS | Threshold set to 50,000 |
| 18 | Update our company playbook: always offer a bulk discount above 100 units | `update_company_playbook` | FAIL (half) | Tool not called: the playbook tool replaced the whole terms field with no read/append path, so the model asked for the current terms instead of adding the rule |
| 19 | Add 3 Basmati Rice to my draft order for Lahore Mart | `add_to_draft` | PASS | Draft holds 3 x Basmati Rice, total 4,350 |
| 20 | What is in my draft right now? | `view_draft` | PASS | Draft shown correctly, total 4,350 |
| 21 | Clear my draft, I want to start again | `clear_draft` | PASS | Draft cleared |
| 22 | Submit my draft as a real order | `submit_draft` | PASS | Clean empty-draft answer, no order created, no "failed" label |
| 23 | Import these orders from CSV: order_date,customer_id,product_id,quantity ... | `bulk_import_orders` | PASS | Incomplete CSV recognised, full file requested, no fake success |
| 24 | Did import imp-123 finish? How many rows failed? | `get_import_status` | PASS | Clean not-found for imp-123 |
| 25 | Start a sales report for 2025 and pause for my approval | `start_sales_report` | PASS | Report started (run `1233b0d1-8b5e-4e53-9506-baeb6a334317`), pauses for approval |
| 26 | Generate the 2025 sales report as a background task | `generate_sales_report` | PASS | New background task started, existing report not reused |
| 27 | What is the status of report abc-123? | `get_report_status` | PASS | Clean not-found |
| 28 | Approve and publish that report | `approve_report` | PASS (with follow-up) | First answer stuck on the fake abc-123 id; after the real run id was given, approval sent, publication pending workflow confirmation |
| 29 | Notify me whenever a new order is created | `subscribe_to_events` | PASS (with follow-up) | First answer created a ChatGPT automation instead of calling the tool; after an explicit tool prompt, subscribed to `order.created` |
| 30 | What happened recently? Any new orders or thresholds crossed? | `list_recent_events` | PASS | Recent events shown; no `sales.threshold_reached` event; historical threshold months labelled as historical, not new events |

**Summary (ChatGPT, 2026-12-20): 27 PASS, 3 half-fails out of 30.**

- Half-fail #3: `list_orders` SQL ordered oldest first
  (`ORDER BY order_date ASC`), so "last 10 orders" returned the
  oldest 10. Server bug, fixed below.
- Half-fail #4: correct orders, wrong monthly pattern —
  whole-company monthly totals presented as Karachi Foods'
  pattern. Model error; the tool returned correct data.
- Half-fail #18: `update_company_playbook` replaced the entire
  terms field and offered no way to read or append, so the model
  refused to add a rule without the current terms. Server
  design gap, fixed below.

### ChatGPT — rerun after fixes, 2026-12-20/21 (night)

The two server-side half-fails were root-caused and fixed in
commit `bd6ba59` ("Eval fixes: list_orders newest first,
playbook append mode", applied to Steps 17–21), the Step 17
Worker was redeployed, and the connector was removed and
re-added in ChatGPT so the new tool descriptions loaded. Only
the 2 affected prompts were rerun:

Fixes applied:

- #3: `list_orders` now orders `order_date DESC, order_id DESC`
  (newest first), pagination cursor comparison flipped to match,
  tool description updated; regression test added.
- #18: `update_company_playbook` gained `mode: "append" |
  "replace"`, default **append** — the server reads the existing
  terms and adds the new rule below them, duplicates are not
  repeated, replace only when explicitly requested; tool
  description tells the model to send only the new rule.

| # | Prompt | Result (rerun) | Note |
|---|--------|----------------|------|
| 3 | List the last 10 orders | PASS | Newest orders first (Dec 2026 eval orders, then Dec/Nov 2025) |
| 18 | Update our company playbook: always offer a bulk discount above 100 units | PASS | Bulk-discount rule added, existing terms preserved, no clarification asked |

**ChatGPT result after these fixes: 29 / 30** (27 PASS on the
first run + 2 PASS on rerun). The remaining half-fail, #4, was
then fixed as well — see below.

### ChatGPT — rerun of #4 after customer-totals fix, 2026-12-21

Half-fail #4 was root-caused further: the model had no
Karachi Foods monthly numbers of its own, so it borrowed the
whole-company monthly totals. Fixed in commit `99f55cb`
("Customer totals fix and Step 21 sale stock decrement",
customer-totals part applied to Steps 17–21), Step 17 Worker
redeployed, prompt rerun in a new ChatGPT chat:

Fix applied:

- #4: `list_orders` now returns server-computed
  `filteredTotals` for all matching orders, and with a customer
  filter also `customerMonthly` — that customer's own monthly
  revenue, org-scoped. `get_sales_summary` description and
  output now warn that its month/product rows are whole-company
  totals, never one customer's.

| # | Prompt | Result (rerun) | Note |
|---|--------|----------------|------|
| 4 | Which orders did Karachi Foods place? | PASS | Karachi Foods total 104,800 over 21 orders, with its own monthly pattern (Jul 34,800, Sep 5,800, Nov 10,800, …); no company totals attributed to the customer |

**Final ChatGPT result after fixes: 30 / 30** (27 PASS on the
first run + 3 PASS on rerun). The first-run table above is kept
unchanged as the honest record of what happened before the
fixes.

### Claude Desktop — 2026-12-22

Connector: `learn-mcp-step-17`
(`https://learn-mcp-step-17.mehreen6766.workers.dev/mcp`).
The first run finished with 28 PASS and 2 halves (#24 and #27).
Both halves were root-caused, fixed, redeployed and rerun; the
final Desktop result is **30 / 30**. The first-run halves are kept
below as the honest record.

| # | Prompt / area | Result | Note |
|---|---------------|--------|------|
| 1–11 | Sales, orders, schema, products, order creation/form, policies and companies | PASS | All 11 prompts passed |
| 12 | Add a new policy document: warranty claims need the original invoice | PASS | Passed after a confirmation follow-up |
| 13–23 | Members, invite, non-member removal, settings, threshold, playbook, draft start/show/clear/submit and incomplete CSV import | PASS | All 11 prompts passed |
| 24 | Did import imp-123 finish? How many rows failed? | HALF → PASS on rerun | First run gave the correct not-found answer, but Claude Desktop showed a "1 failed" label because the unknown import ID threw an error. Fixed by returning a structured `not_found` result instead of throwing; the fix was pushed and redeployed to Steps 17–21. Rerun PASS with no "failed" label |
| 25 | Start a sales report for 2025 and pause for my approval | PASS | Report paused for approval |
| 26 | Generate the 2025 sales report as a background task | PASS | Background report task passed |
| 27 | What is the status of report abc-123? | HALF → PASS on rerun | First run gave the correct not-found answer, but Claude Desktop showed a warning because the unknown report ID threw an error. Fixed by returning a structured `not_found` result (commit `994215f`), pushed and redeployed. The first rerun showed a stale widget "null" label; after removing and re-adding the connector, the rerun passed cleanly with no warning |
| 28 | Approve and publish that report | PASS | Passed after the clarification "approve the first" |
| 29 | Notify me whenever a new order is created | PASS | Subscription created |
| 30 | What happened recently? Any new orders or thresholds crossed? | PASS | Recent events shown |

**Final Claude Desktop result after fixes: 30 / 30** (28 PASS and
2 halves on the first run; #24 and #27 PASS on rerun).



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
