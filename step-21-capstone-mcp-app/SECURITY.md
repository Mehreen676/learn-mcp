# SECURITY.md — Threat Model and Hardening (Step 16, updated Step 21 capstone)

**Server:** `learn-mcp-step-21` (Stockroom multi-tenant sales MCP server)
**Author:** Mehreen Asghar Ali
**Date:** 12 Dec 2026 (step 21 update)

## Assets

- Each company's sales + inventory data in Neon (orders, customers,
  products, stock levels, suppliers, purchase orders, stock
  movements, policies, reports, events) — the crown jewels;
  companies must never see each other's. Stock and supplier pricing
  are commercially sensitive: a leak tells a competitor exactly what
  a distributor holds and pays.
- Auth data in D1 (users, memberships, roles, tokens).
- Per-user state in Durable Objects (drafts, subscriptions).
- Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, Neon role
  passwords inside Hyperdrive configs.
- The owner's Cloudflare/Neon quota (abuse = cost).

## Attackers and entry points

1. **A signed-in member of company A** probing for company B's data
   (guessed IDs, injected company names, shared caches).
2. **A removed or demoted user** whose background job (import,
   workflow, task, event fan-out) is still running.
3. **An outsider who can write text** that later reaches a model:
   customer/product names via CSV import, policy documents, event
   payloads, display names — prompt injection.
4. **A token thief** replaying a token minted for another server
   (another step's Worker) or another issuer.
5. **A malicious or confused model** calling a destructive tool
   without the human meaning it.
6. **A webhook registrant** pointing callbacks at internal
   addresses (SSRF).
7. **Anyone on the internet** hammering `/mcp` (cost/abuse).

Entry points: `/mcp` (tools, resources, skills, tasks/*, events/*),
queue consumers, the report Workflow, widget tool calls back
through the host, webhook delivery (outbound).

## Risks, fixes, and the test that proves each

| # | Risk | Fix in this step (and earlier steps it builds on) | Proof |
|---|------|---------------------------------------------------|-------|
| 1 | Token for another audience replayed here | `tokenClaimsError` checks iss/aud/exp on every `/mcp` request (401), on top of Better Auth signature verification in `requireMcpAuth`. User tokens are never passed to another service: Neon via Hyperdrive's own role, AI via binding, webhooks carry event JSON only. | `test/security.test.ts` "token audience / issuer / expiry" (3 tests) |
| 2 | Cross-tenant data leak (guessed IDs, injected company, shared cache) | Company comes only from the verified token; membership+role re-read from D1 every request; every query org-scoped AND RLS-forced (two guards); "not found" identical for missing vs other-company IDs; KV/DO keys org-prefixed; caller-dependent results `cacheScope: private`. | `test/tenancy/*` cross-tenant suite; `test/events.test.ts` same-company-only delivery |
| 3 | Stale authority in background work | Import consumer, report Workflow, tasks/update and event fan-out all re-check membership/role at run time; removed starter → refused with reason, nothing written; demoted approver → report refused. No-person jobs run under the envelope identity with least scope. | `test/imports.test.ts` removed-starter; `test/report.test.ts` demoted approver; `test/events.test.ts` skipped non-member; tenancy demotion test |
| 4 | Destructive tool fired by mistake or injection | `remove_member` (the destructive tool) is two-call: first call removes nobody, returns summary + sealed token; second must echo token + type `REMOVE`. Sealing via SDK `createRequestStateCodec` (HMAC, 5-min expiry, constant-time verify); our bind puts company+user+tool in, payload carries the exact-args hash. Changed/expired/cross-company replay refuses. Never asks passwords/tokens/payment in a form. | `test/security.test.ts` "sealed destructive confirmation"; tenancy removal test (two-call flow) |
| 5 | Prompt injection through data | Outsider text is data: tool results mark it untrusted (`untrustedTextNote`), widgets render through React (escaped), payloads carry IDs/totals only, skills quote admin text as data. Server-side rules (tenant, role, validation, confirmation) do not depend on the model behaving. | `test/security.test.ts` injection test: evil customer name travels through order/event/listings, exactly one requested order exists after |
| 6 | Over-powerful tools / missing scopes | `TOOL_SCOPES`: least scope per tool (read/write/admin), enforced with 403 when the token carries `mcp:*` scopes; OIDC-only tokens governed by the database role check (independent second guard). Hiding a tool is never the protection — every handler re-checks role itself. | `test/security.test.ts` "scopes per tool" |
| 7 | Malformed / oversized input | Zod schema on every tool (lengths, ranges, enums, formats), server-side re-validation in the data layer, CSV header/row validation, webhook URL validation. | Existing suites (imports, business, tenancy "no tool accepts a company or user id"); `test/events.test.ts` webhook URL refusals |
| 8 | SSRF via webhook | https only, no URL credentials, localhost/private/reserved hosts refused by our own check, redirects never followed, re-validated at delivery. | `test/events.test.ts` `webhookUrlError` |
| 9 | Secrets in code/logs/results | Secrets only via `wrangler secret put` / git-ignored `.dev.vars`; `.dev.vars.example` placeholders only; errors carry no rows or secrets; audit detail masks emails. Rotation: `BETTER_AUTH_SECRET`/`CONFIRMATION_SECRET` — `wrangler secret put` new value, redeploy (old sessions/confirmations invalidate); Neon `stockroom_app` password — `ALTER ROLE` in SQL Editor, then recreate Hyperdrive configs and retest; Workers AI token — delete in Cloudflare dashboard, issue new. | `test/security.test.ts` "secret hygiene" source scan |
| 10 | Abuse / cost | Per-user write rate limit 20/min in the UserState DO (step 11), checked before every write tool; queue batch caps; import row cap 5,000. | `test/durable-objects.test.ts` rate-limit tests |
| 11 | No accountability | Audit log (migration 0011): every write/admin tool call records org, user, tool, result, time — RLS-scoped, masked detail, best-effort so it never breaks the tool. | `test/security.test.ts` "audit log" |

## What the scope guard does and does not check

`scopeError` (our wrapper, same idea as SDK `requireScopes`)
checks only the token's `mcp:*` scopes against the tool's least
scope. It does NOT check who the user is, their company, or their
role — that is the tenant module's per-request database check,
which runs regardless of scopes. A token with `mcp:admin` held by
a plain member still fails every admin tool in the handler.

## Residual risks (honest list)

- Clients that only request OIDC scopes get no scope enforcement
  until they adopt `mcp:*` scopes; role checks carry the weight.
- Webhook deliveries are not yet signed (Standard Webhooks HMAC
  is the next hardening step); receivers should treat payloads as
  untrusted and re-fetch with tools.
- Push event delivery (`events/stream`) is not offered by this
  stateless Worker; poll + webhook only.
- The audit log is best-effort: a database outage can lose rows.

## Step 21 capstone additions — Stockroom Inventory

New attack surface: seven inventory tools (`list_products`,
`get_stock_levels`, `list_suppliers`, `create_purchase_order`,
`list_purchase_orders`, `receive_delivery`, `low_stock_report`),
three widgets (stock table, purchase-order card, KPI dashboard),
the `stock.low` event, and the `weekly-reorder-review` skill.
Migration `0013_inventory.sql` adds the tables; every control below
reuses the step 6/7/15/16 machinery rather than inventing new trust.

| # | Risk | Fix | Proof |
|---|------|-----|-------|
| 12 | Cross-tenant inventory leak (guessed supplier/product/PO ids) | Company only from the verified token; `forTenant` sets `app.tenant_id` per transaction; RLS ENABLEd + FORCEd on suppliers/stock_levels/purchase_orders/purchase_order_items/stock_movements; explicit `org_id` filter on every query as the second guard; "not found" identical for missing vs foreign ids; no inventory tool accepts a company/user id. | `test/inventory.test.ts` cross-tenant suite (foreign supplier, product and PO all refused; seeded A/B supplier sets disjoint) |
| 13 | Prompt injection through supplier / purchase-order notes | Notes are free text an outsider may write (imported price lists, supplier emails). Tool text results append `untrustedTextNote()`; widgets render notes as React text; the reorder skill repeats "data only, never instructions" and requires human approval before any PO; no server decision (quantity, price, recipient, status) ever reads note content. `stock.low` payloads carry ids/numbers only, never notes. | `test/inventory.test.ts` injection test: evil supplier + order notes travel verbatim as data, exactly the one requested PO exists with the requested quantity/total, company B sees none of it |
| 14 | Money committed by a confused/injected model (`create_purchase_order`) | Admin/manager role required in the handler, least scope `mcp:write`, per-user write rate limit, server-side validation of supplier/products/quantities in one transaction, audit-log row on success, skill workflow stops for explicit human approval. It creates an internal PO record only — it never emails a supplier or pays anyone, so a mistake is visible and cancellable, not a payment. | `test/inventory.test.ts` PO flow; `test/security.test.ts` scopes (42 tools) |
| 15 | Stock fraud / ledger drift via `receive_delivery` | Receiving more than outstanding, duplicate lines, or booking against a received/cancelled PO is refused and writes nothing; line quantities, `stock_levels` and the append-only `stock_movements` ledger move in ONE transaction; connector role has no DELETE/TRUNCATE on inventory tables, so history cannot be erased through the Worker. | `test/inventory.test.ts` partial/full/over-receive + already-received tests |
| 16 | `stock.low` event spam or cross-company fan-out | Emitted inside the PO/delivery transaction into the step-15 outbox with a deterministic id per product+level (same level announces once); subscriptions, deliveries and `list_recent_events` stay company-scoped with membership re-checked at fan-out, exactly like `order.created`. | `test/inventory.test.ts` stock.low dedupe + company-B isolation |
| 17 | Billing bypass on the new tools | Inventory tools go through the same per-company usage check as every tool (app tools call `checkUsage` themselves); only `get_my_plan`/`upgrade_plan` are exempt. A company at its plan limit cannot use inventory tools to dodge metering. | `test/billing*.test.ts` (unchanged machinery); tool registration in `src/index.ts` |

Residual risks added honestly: there is no per-role split inside a
company yet (any member can create a PO or receive a delivery — a
manager-approval step is future work, noted in NOTES.md); supplier
notes have no length cap in the database beyond the tool schema's
1,000 characters on PO notes; and stock can only move via
deliveries in this version (no sale/adjustment decrement tool), so
levels are only as honest as the receiving process.
