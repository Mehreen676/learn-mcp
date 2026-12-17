# Changelog

## Step 21 — Capstone: Stockroom Inventory
- Inventory domain on the step-20 skeleton (migration 0013, additive):
  products gain sku/unit/reorder_point/cost_price; new RLS-forced
  suppliers, stock_levels, purchase_orders, purchase_order_items,
  stock_movements; seeded for org-demo-a / org-demo-b.
- Tools: list_products, get_stock_levels, list_suppliers,
  create_purchase_order, list_purchase_orders, receive_delivery,
  low_stock_report (39 tools total). Widgets: stock table,
  purchase-order card, inventory KPI dashboard.
- Extras: stock.low events (existing outbox/queue/webhook system),
  weekly-reorder-review skill, self-serve plans/billing from step 20.
- evals/inventory-evals.json: 25 realistic inventory prompts.
  CLIENT.md: honest TODO template (no fabricated client).

## Step 20 — Billing and distribution
- Plans free/pro/team in Neon (migration 0012), per-company monthly
  usage counter Durable Object (org:<orgId>) checked on every tool
  call, get_my_plan widget (no checkout inside), upgrade_plan
  (owner/admin only, cost confirmation, Stripe Checkout link outside
  the chat), signed Stripe webhook with idempotency + out-of-order
  guard, cancellation stops queued imports/reports at run time.
- DISTRIBUTION.md: Claude + ChatGPT directory checklists, privacy/
  terms drafts, reviewer test-account plan, screenshots list,
  BILLING_SHOW_UPGRADE_LINK=false setting for a ChatGPT listing.
- 202 tests (17 new billing tests), 33-prompt eval set.

## Step 19 — Deploy and test (11 Dec 2026)
- Staging environment (`learn-mcp-step-19-staging`) with own
  resources and secrets; production stays top-level config.
- CI/CD workflow: tests → staging deploy → eval gate → manual
  production approval.
- Cross-client test plan (TEST-PLAN.md), release checklist with
  rollback (RELEASE.md).

## Step 17 — Testing, evals, observability
- 185 tests, 30-prompt eval set, structured tool-call logs,
  Workers Logs + traces, ARCHITECTURE.md + check script, CI.

## Step 16 — Security hardening
- SECURITY.md threat model, token aud/iss/exp checks, per-tool
  scopes, sealed destructive confirmation, audit log.

## Step 15 — Events
- order.created + sales.threshold_reached via transactional
  outbox and queue fan-out; subscriptions, poll + webhook.
