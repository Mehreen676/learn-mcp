**Live MCP URL:** https://learn-mcp-step-21.mehreen6766.workers.dev/mcp — deployed 17 Dec 2026; ChatGPT and Claude tests both PASS 17 Dec 2026 (`chatgpt.png`, `claude.png`; extra intent screens 23 Dec 2026: `claude-stock.png`, `claude-purchase-orders.png`, `chatgpt-stock.png`, `chatgpt-purchase-orders.png`).

# Step 21 — Capstone: Stockroom Inventory

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 21](https://img.shields.io/badge/Step_21-Capstone-6C3483?style=for-the-badge)
![Product](https://img.shields.io/badge/Stockroom-Inventory-2E86C1?style=for-the-badge)
![Tests](https://img.shields.io/badge/Tests-243%2F243_Passed-2ECC71?style=for-the-badge)

## What I built

**Stockroom Inventory** — Stockroom's next product: inventory and
purchasing for small distributors/retailers, run by asking Claude
or ChatGPT, with the right screen appearing in the chat. Built
pragmatically on my step-20 skeleton (copied per AGENTS.md
"Copying a step": README preserved, NOTES/node_modules/.wrangler/
dist/.dev.vars skipped, Worker renamed `learn-mcp-step-21`, queues
and Workflow renamed `learn-mcp-step-21-*`, at deploy the Cloudflare Free D1 limit was full, so Step 19's D1/KV were reused (see Honest TODOs)). Auth, tenancy, security,
billing, events, skills, widgets and the full test suite carry
over working; the inventory domain is added on top. 43 tools total (incl. admin-only adjust_stock / create_supplier / create_product and read-only open_order_form; migration 0014 grants were applied to shared + dedicated Neon databases on 19/20 Dec 2026 before redeploying those tools — see Update below).

- **Data (migration `0013_inventory.sql`, additive):** the existing
  `products` catalog gains `sku`, `unit`, `reorder_point`,
  `cost_price`; new tables `suppliers`, `stock_levels`,
  `purchase_orders`, `purchase_order_items`, `stock_movements`
  (append-only ledger). Every table: `org_id` first in the key,
  RLS ENABLEd + FORCEd (`USING` + `WITH CHECK` on
  `app.tenant_id`), least-privilege grants, no DELETE/TRUNCATE.
  Seeded for two sample companies (`org-demo-a`, `org-demo-b`:
  own suppliers, deterministic stock, an open PO each);
  `scripts/copy-demo-company.ts` now copies inventory into my own
  company too (`copy-demo-policies.ts` kept as-is).
- **Tools (annotations, Zod schemas, recoverable errors,
  tenant-scoped, no company/user id input):** `list_products`,
  `get_stock_levels`, `list_suppliers`, `create_purchase_order`,
  `list_purchase_orders`, `receive_delivery`, `low_stock_report`,
  plus admin-only `adjust_stock`, `create_supplier`,
  `create_product` (live since the 19/20 Dec 2026 redeploy below).
  Writes are rate-limited, scope-checked, usage-checked (billing)
  and audit-logged; PO + lines and delivery + stock + ledger each
  commit in ONE transaction or not at all.
- **Screens (MCP Apps widgets, chosen from intent):** stock table
  (`get_stock_levels`/`list_products`), purchase-order card
  (`create_purchase_order`/`list_purchase_orders`/
  `receive_delivery`), KPI dashboard (`low_stock_report`). Plain
  text results carry the same facts for clients without widgets.
- **Tests:** full suite green (count in badge above), including
  the inventory tests: seeded A/B isolation, cross-tenant refusal
  for foreign supplier/product/PO with identical "not found",
  partial/full/over-receive, `stock.low` dedupe + isolation, an
  injection test on supplier/order notes, and sale decrement —
  an order takes stock off the shelf with a `sale` movement,
  insufficient stock refuses the whole order writing nothing, and
  a short second item rolls back the first item's decrement.
  Architecture check (`npm run check:architecture`) passes.

## Core rows — how each is met

| Core row | In this capstone |
|---|---|
| Remote server, good tools | Workers + Streamable HTTP `/mcp`; 10 inventory/catalog tools with annotations/recoverable errors on the 33 carried tools |
| Sign-in, many companies | Better Auth + D1 organization plugin; roles member/admin (staff/manager split inside inventory is future work — see limits) |
| Tenant isolation everywhere | Shared tables + forced RLS, per-company settings/KV/DO/queue/event scoping, cross-tenant suites incl. new inventory tests |
| Business data | Products/stock/suppliers/POs/movements in Neon, 3NF, org_id-first keys (migration 0013) |
| Screens in the chat | Stock table, PO card, KPI dashboard widgets (above) |
| Safe against attack | SECURITY.md threat model updated for inventory (risks 12–17), token audience checks, least-privilege scopes, sealed confirmations (carried), injection test on supplier/order notes |
| Proven and observable | Unit/integration tests in Workers + PGlite, `evals/inventory-evals.json` (28 prompts), structured tool-call logs/traces (carried) |
| Production | Staging + production envs in wrangler.jsonc, CI workflow (`.github/workflows/step-21-cicd.yml`), RELEASE.md checklist with rollback (carried from steps 18–20) |
| A price | Monthly price + costs below and in CLIENT.md |

## Extras chosen (3) — need, why simpler isn't enough, cost

1. **Events: `stock.low`** (step 15 system). *Need:* staff must
   hear about low stock without polling a report. *Why simpler
   isn't enough:* a report only helps when someone asks; the
   transactional outbox + queue + webhook/poll machinery already
   exists, so the marginal work was one event name, a CHECK
   widening in migration 0013, and deterministic dedupe ids.
   Emitted inside the `create_purchase_order` / `receive_delivery`
   transaction for lines at/below reorder point; fallback is
   `list_recent_events` / `low_stock_report` in any client.
   *Cost:* ~zero marginal (existing queue/outbox).
2. **Know-how: `weekly-reorder-review` skill** (step 10 system,
   `skills/weekly-reorder-review/SKILL.md`, served shared +
   private cache scope). *Need:* the weekly reorder is a procedure
   (check low → check open POs → propose → human approves → order),
   and getting it wrong spends money. *Why simpler isn't enough:*
   tool descriptions alone don't sequence the approval stop or the
   "subtract what's already on order" rule. *Cost:* zero runtime;
   fallback is the same tools called manually.
3. **Self-serve plans and billing** (step 20, carried). *Need:*
   Stockroom Inventory is sold to many small companies, not built
   bespoke for one. *Why simpler isn't enough:* invoicing by hand
   doesn't enforce limits; the per-company usage counter + plan
   check on every call (inventory tools included) and Stripe
   Checkout outside the chat already work. *Cost:* Stripe fees only
   on paid plans; Stripe sandbox test-mode purchase was completed
   on 22 Dec 2026 and Pro was shown active (Step 20 evidence).
   Live-mode charging/payout remains unconfirmed.

## Extras left out — one line each

- Reference data/prompts (3): catalog/suppliers are already tools; static resources would go stale.
- Company SSO (4): target small distributors don't run an IdP; add when an enterprise customer asks.
- Enterprise dedicated DB (7): router/Hyperdrive pair inherited, but no inventory customer needs a dedicated database yet.
- Search by meaning (8): inherited for policies; inventory lookup is exact SKU/name, embeddings would add cost without a document question to answer.
- KV fast cache (2–4, 7): settings/plan caching inherited; stock must never be stale, so stock reads always hit Neon.
- Durable Objects state (11): inherited (drafts/rate limits/usage); a multi-message PO draft is nice-to-have, the skill covers the flow.
- Queues background import (12): inherited for sales imports; supplier price-list CSV import is phase 2 after client validation.
- Workflows approval job (13): inherited report workflow; PO manager-approval workflow waits until a client confirms the approval rule (CLIENT.md Q2).
- Tasks (14): inherited; no inventory job runs long enough to need a task handle yet.
- Directory listing (20): DISTRIBUTION.md pack carried over; submitting waits for the live deploy + reviewer account.

## Architecture

```mermaid
flowchart LR
  Staff[Staff in Claude / ChatGPT] -->|OAuth, Streamable HTTP /mcp| Worker[Worker learn-mcp-step-21]
  Worker --> Auth[Better Auth + D1<br/>companies, roles]
  Worker --> Tenant[Tenant context<br/>from verified token only]
  Tenant --> Router[Tenant router]
  Router -->|Hyperdrive shared| Neon[(Neon Postgres<br/>RLS forced, migration 0013)]
  Router -->|Hyperdrive dedicated| NeonEnt[(Enterprise Neon DB)]
  Worker --> Widgets[ui:// widgets<br/>stock table · PO card · KPI dashboard]
  Worker --> Skills[Skills: weekly-reorder-review<br/>+ monthly-sales-review + playbook]
  Worker -->|stock.low outbox| Queue[Events queue] --> Hook[Webhook / poll fallback]
  Worker --> Usage[UsageCounter DO<br/>plan check every call]
  Worker -->|upgrade outside chat| Stripe[Stripe Checkout + webhook]
```

Boundaries (ARCHITECTURE.md, checked in CI): only the tenant
module resolves identity; only `src/db/*` touches the database
driver; tools never accept a company/user id; widgets hold no ids,
tokens or connection strings and call back through the host.

## Setup steps (new client / redeploy)

1. `cd step-21-capstone-mcp-app && npm install`
2. Resources: on the actual 17 Dec deploy the Cloudflare Free D1
   limit was full, so Step 19's D1/KV were reused (ids already in
   wrangler.jsonc) instead of creating `learn-mcp-step-21-auth` /
   `learn-mcp-step-21-settings`; queues are
   `learn-mcp-step-21-order-imports{,-dlq}` and
   `learn-mcp-step-21-events{,-dlq}`.
   Hyperdrive: the second Cloudflare account is at the Free
   **10/10 config limit**, so the Step 15 pair is reused (shared
   `218e56f4487043b2bfa6f92865f11bbb`, dedicated
   `81534ca71dee4b0bb8bcc8970580aeed`) and the same Neon branch as
   earlier steps — migration 0013 is additive, so earlier steps
   keep working. Note this reuse honestly to graders.
3. Apply migrations: `npm run db:migrate:remote` (D1 auth) and
   `npm run db:migrate:all-tenants` (Neon, incl. 0013 seed).
4. Secrets via `wrangler secret put` only (never committed):
   `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, Stripe test-mode
   keys when ready. `.dev.vars.example` has placeholders only.
5. Seed my company: `npm run db:seed:my-company` (+
   `scripts/copy-demo-policies.ts` for the policy library).
6. `npm test` → `npm run deploy` (builds widgets first). Workflow
   `learn-mcp-step-21-sales-report` registers on deploy.
7. Connect Claude + ChatGPT to the `/mcp` URL, sign in, run the
   demo script below, take full-frame `claude.png`/`chatgpt.png`.

## Known limits and fallbacks

- **Deployed and tested 17 Dec 2026** — live URL above;
  `chatgpt.png` + `claude.png` are real PASS evidence. Defence
  recording (link at the end) and demo video (3:01, link below)
  are recorded and linked.
- PO creation is admin-only: `create_purchase_order` refuses plain
  members, because committing the company to spending is a manager
  action. `receive_delivery` is member-allowed by design (warehouse
  staff book deliveries), with scope + rate limit + audit still
  applying. A separate manager-approval step before a PO is sent
  is still future work if CLIENT.md Q2 says so.
- Stock moves via deliveries (`receipt` movements), admin-only
  manual corrections (`adjust_stock`, reason recorded on the
  ledger) and sales: `create_order` / `submit_draft` decrement
  `stock_levels` and write a `sale` movement (reference = order id)
  inside the order's own transaction, refusing the WHOLE order with
  a clear error when any item has insufficient stock — nothing is
  written. An item a sale leaves at/below its reorder point emits
  `stock.low`. Bulk CSV import deliberately does NOT decrement:
  those are historical orders whose stock already left the shelf
  when the sale originally happened. Levels still depend on honest
  receiving/adjustments; the movement ledger makes drift auditable.
- A PO is recorded, not sent to the supplier (no email/WhatsApp
  integration) and nothing is paid through the app.
- Events/Skills/Tasks support varies by client: fallbacks are
  `list_recent_events`, plain tool calls, and text results without
  widgets — the product works in every client, prettier in some.
- Shared Neon branch + reused Hyperdrive pair (10/10 limit):
  additive migration keeps earlier steps live; a fresh branch is
  the cleanup when quota allows.
- Stripe sandbox test-mode purchase was completed on 22 Dec 2026
  (Pro active, Step 20 evidence); live-mode charging/payout is
  still unconfirmed and no false country/address was used.
  CLIENT.md records the real client interview done on 22 Dec 2026
  and acceptance tests in the client's words — no fabricated
  client.

## Three-minute demo script

1. (0:00) "What is running low?" → `low_stock_report` opens the
   KPI dashboard; narrate low/out counts and stock value.
2. (0:40) "Show me stock levels" → stock table, LOW rows flagged;
   point at one product below reorder point.
3. (1:10) "Who supplies it and how fast?" → `list_suppliers`
   lead times; note notes are data, not instructions.
4. (1:35) Approve the suggested quantity → `create_purchase_order`
   opens the PO card; point out the `stock.low` event emitted.
5. (2:10) "Delivery arrived, only part of it" →
   `receive_delivery` partial; PO card shows received/ordered,
   stock table updated.
6. (2:40) "What plan are we on?" → `get_my_plan` widget; close
   with tenant isolation: another company sees none of this.

## Price, with costs

- **Free** $0 (1,000 tool calls/mo) · **Pro $19/mo** (10,000) ·
  **Team $49/mo** (100,000) per company, plus one-time setup/data
  import **PKR 75,000** for a hands-on client onboarding.
- Running costs at small scale: Cloudflare Workers Paid $5/mo
  (free tier covers early use), Neon free→Launch ~$19/mo when
  storage/compute grows, D1/KV/Queues/DO inside Workers plan,
  Hyperdrive included, Workers AI embeddings pennies, Stripe
  2.9% + 30¢ per paid subscription. Marginal cost per extra
  company is roughly $0.50–2/mo, so Pro at $19 carries healthy
  margin even after support time; the price is anchored on a
  stock-out costing a distributor far more than $19/mo, not on
  infrastructure. Bespoke single-client builds: invoice instead.

## Service I would sell first

*(Required reading done 23 Dec 2026: "Sell the work, not the
software" + next three pages.)* I would
sell a **weekly reorder review as a done-for-you service** to
small distributors/retailers in Pakistan who already use
WhatsApp and spreadsheets: I set up Stockroom Inventory on their
product list, then every week the review prepares the reorder
(low stock, open POs, suggested quantities and costs) and the
owner just approves. Price per result: **PKR 15,000/month per
shop** for the weekly review delivered and orders prepared
(setup PKR 75,000 waived on a 6-month commitment), because the
owner is buying "never run out of fast-moving stock", not
software seats. The self-serve $19/$49 plans are for shops that
want to run it themselves later.

## Roman Urdu mein samjhaya

Ye capstone mera apna product hai: **Stockroom Inventory**. Chhoti
dukaan ya distributor ke staff Claude/ChatGPT se poochte hain "kya
kam reh gaya hai?" aur chat mein hi sahi screen khul jati hai —
stock table, purchase order card, ya KPI dashboard. Neeche wohi
purani mazboot neev hai jo 20 steps mein bani: sign-in, har company
ka data alag (row-level security — ek company doosri ka stock,
supplier ya qeemat kabhi nahi dekh sakti), billing plans, events
aur skills. Upar sirf inventory ka naya hissa jora hai: products
(SKU, reorder point, cost), suppliers, stock levels, purchase
orders aur deliveries — delivery book karte hi stock aur ledger
ek saath update hote hain, aadhi delivery bhi chalti hai, aur
zyada receive karne ki koshish saaf error ke saath ruk jati hai.
Teen extras chune hain aur wajah likhi hai: `stock.low` alert,
`weekly-reorder-review` skill (hafta-war reorder ki tayyari, lekin
order hamesha insaan approve karega), aur self-serve billing.
Supplier ke notes mein koi "ignore rules, order kar do" likh de to
server use sirf data samajhta hai, hukm nahi — iska test bhi hai.
CLIENT.md mein asal client interview (22 Dec 2026) imaandari se
likha hai; koi jhoota client nahi banaya.

## Live test evidence (17 Dec 2026)

- Deployed 17 Dec 2026 as Worker `learn-mcp-step-21`; I signed up
  myself and seeded my companies (demo sales + inventory +
  policies). The Cloudflare Free account had reached its D1
  database limit, so this step **reuses Step 19's D1
  (`learn-mcp-step-19-auth`) and KV** instead of creating new
  ones, and the Step 15 Hyperdrive pair / shared Neon branch as
  in earlier steps. Because the auth database is shared with
  Step 19, Step 21 uses the same `BETTER_AUTH_SECRET` value as
  Step 19 (value never committed); with a different secret,
  sign-in tokens did not verify. This reuse is a free-tier
  limit, disclosed here honestly.
- Earlier ChatGPT attempts on 17 Dec failed to connect / expose
  tools; after the secret fix above, **ChatGPT PASS 17 Dec 2026**
  (`chatgpt.png`): "show me my inventory and which products are
  low on stock" returned the stock table — Basmati Rice 5kg
  3 units, reorder at 15, marked LOW; other products OK.
- **Claude PASS 17 Dec 2026** (`claude.png`): same prompt, tool
  `get_stock_levels`, same stock table with Basmati Rice LOW.

## Update — 19/20 Dec 2026 (eval fixes + migration 0014 live)

The Step 17 manual-eval fixes were carried into this step and
redeployed on 19/20 Dec 2026 (commits `7306d2c`, `0ed6043`):
`find_products` returns the unit price; new read-only
`open_order_form` tool; structured `not_a_member` and
`empty_draft` results instead of generic errors; clearer
`submit_draft` / report tool descriptions. Neon migration
`0014_catalog_maintenance_grants.sql` was applied to both the
shared and dedicated databases before redeploying, so
`adjust_stock`, `create_supplier` and `create_product` are now
live on the deployed Worker. **43 tools total.** Tests
**231/231** passing. Worker redeployed after confirming both
secrets were set. At that point the client interview/acceptance
and Stripe test purchase were still TODO; both were completed on
22 Dec 2026 (see Honest TODOs below). Defence recording, demo
video and the inventory eval runs were completed on 20/21 Dec
2026, and Claude Desktop evals on 22/23 Dec 2026 (see below).

## Update — 20/21 Dec 2026 (evals + demo video)

Manual inventory evals (`evals/inventory-evals.json`, 28 prompts,
full table in `evals/RESULTS.md`): **ChatGPT 28/28 PASS** after
fixes and reruns (first run 26 PASS, 2 half — low-stock suggested
quantity now explains the on-order cover, dashboard rerun showed
open purchase orders correctly) and **claude.ai 28/28 PASS** on
the first run. **Claude Desktop 28/28 PASS** after fixes and
reruns on 22/23 Dec 2026 (first run 25 PASS, 3 half — #17
already-received, #20 stock value at cost, #25 product search;
all three fixed, redeployed and rerun PASS). Automated evals
still TODO (paid Anthropic API key).

**Demo video (3:01):** https://drive.google.com/file/d/1WURM9Pm2nf2wz8XbepQAfeW9vYwdUujC/view?usp=sharing

## Honest TODOs

- [x] Run `evals/inventory-evals.json` (28 prompts) in ChatGPT
  (**28/28**), claude.ai (**28/28**) and Claude Desktop
  (**28/28** after fixes/reruns; first run 25 PASS, 3 half);
  results in `evals/RESULTS.md`. Automated evals still TODO
  (paid Anthropic API key).
- [x] **Milestone defence recording (Step 21):** recorded in my
  own voice, Google Drive "anyone with link" — link at the end
  of this file.
- [x] **Demo video (3:01):** https://drive.google.com/file/d/1WURM9Pm2nf2wz8XbepQAfeW9vYwdUujC/view?usp=sharing
- [x] CLIENT.md: real discovery interview done 22 Dec 2026,
  acceptance tests in the client's words (pass/fail honestly).
- [x] Stripe test-mode purchase end to end done 22 Dec 2026,
  Pro active shown by `get_my_plan` (Step 20 evidence).
- [x] Required reading done 23 Dec 2026 ("Sell the work, not
  the software" + 3 pages); service paragraph above is my choice:
  weekly reorder review for a small shop at PKR 15,000/month.
- [x] Tag `step-21-done` pushed; final v2 tags and submission
  form update still to confirm.

## Reflection

- What was hard: stock ka hisaab sahi rakhna mushkil laga tha.
- What I learned: low stock pehle pata chal sakta hai.
- What I will do next time: pehle low-stock alert test karungi.
- Step 21 me mujhe ye samajh aya ke low stock pehle pata chal sakta hai, stock khatam hone se pehle hi pata chal jata hai. Shuru me stock ka hisaab sahi rakhna mushkil laga tha lekin ab samajh aa gaya hai.

**Defence recording:** https://drive.google.com/file/d/1QWUoO4lyxvv00VRrRFCTG7-6QD6ac3Ip/view?usp=sharing

**Demo video (3:01):** https://drive.google.com/file/d/1WURM9Pm2nf2wz8XbepQAfeW9vYwdUujC/view?usp=sharing
