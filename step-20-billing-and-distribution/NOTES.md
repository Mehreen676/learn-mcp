**Live MCP URL:** https://learn-mcp-step-20.mehreen6766.workers.dev/mcp — deployed 16 Dec 2026, ChatGPT test PASS 17 Dec 2026 and Claude test PASS 18 Dec 2026 (Free plan, 0/1000 usage, `chatgpt.png` + `claude.png`).

# Step 20 — Billing and Distribution: Charging for Your Server and Listing It

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 20](https://img.shields.io/badge/Step_20-Billing_+_Distribution-6C3483?style=for-the-badge)
![Plans](https://img.shields.io/badge/Plans-Free_·_Pro_·_Team-6C3483?style=for-the-badge)
![Stripe](https://img.shields.io/badge/Stripe-Checkout_+_Webhooks-635BFF?style=for-the-badge)
![Tests](https://img.shields.io/badge/Tests-218%2F218_Passed-2ECC71?style=for-the-badge)

## What I built

Step 19's server as its own Worker `learn-mcp-step-20`, now with
billing and directory-submission materials:

- **Plans in Neon** (migration `0012_billing.sql`, additive): free
  (1,000 tool calls/month), pro ($19, 10,000), team ($49, 100,000).
  `company_billing` holds each company's plan/status; no row means
  free, never unlimited. `checkout_sessions` records every Stripe
  session this server creates, against the company that asked;
  `billing_events` is the processed-event ledger.
- **Usage check on every tool call**: a per-company Durable Object
  `UsageCounter` named `org:<orgId>` counts the month's calls
  atomically (`blockConcurrencyWhile`), checked in the tool wrapper
  before any work — app tools included. At the limit the call is
  refused with a clear, recoverable message and an upgrade link that
  opens **outside** the chat; the refused call spends nothing.
  `get_my_plan` / `upgrade_plan` are exempt so a company at its
  limit can still see its plan and upgrade. Plan is cached in KV
  (`org:<orgId>:plan`, 60s, webhook deletes it); if the database
  cannot be read the company is treated as free, never unlimited.
- **`get_my_plan`** tool + small plan widget: plan, status, usage,
  plan table — **no checkout inside the widget**.
- **`upgrade_plan`** (owner/admin only): first call states the price
  and returns a sealed confirmation token (cost confirmation,
  charges nothing); second call creates the Stripe Checkout session
  on the server, records it against the company, and returns the
  Checkout link as a URL-mode elicitation with the plain link as
  fallback. Card details never pass through the chat.
- **Stripe webhook** `POST /webhooks/stripe`: verifies Stripe's
  signature over the raw body, finds the company **only** from our
  stored session/subscription record through one narrow
  `SECURITY DEFINER` lookup (metadata is ignored — a session recorded
  against company A cannot change company B), processes each event
  once, ignores events older than the last applied change, and only
  then changes the plan. Cancellation returns the company to
  free/canceled and stops queued imports and report publishing at
  their run-time billing check.
- **`DISTRIBUTION.md`**: Claude Connectors Directory + ChatGPT
  plugin directory checklists, privacy policy and terms drafts,
  reviewer test-account plan, screenshots list. ChatGPT listing
  setting: `BILLING_SHOW_UPGRADE_LINK=false` keeps the limits but
  drops the upgrade link/promotion (OpenAI commerce rules).
- **Tests**: 218/218 passing after later audit/eval fixes
  (202/202 at build, including 17 new billing tests) —
  non-admin refused; session-for-A cannot change B even with
  metadata naming B; duplicate event applied once; older event
  ignored; 20 concurrent calls cannot pass a limit of 5 (real
  Durable Object); cancellation stops a queued import; signature
  verification (valid / tampered / wrong secret / stale).

## Roman Urdu mein samjhaya

Is step mein server ko "bechne ke qabil" banaya hai. Teen plans hain:
free, pro, team. Har company ki mahine ki tool calls ek Durable
Object gin-ta hai jiska naam company se banta hai (`org:<orgId>`), to
ek company ka usage doosri ka nahi kha sakta. Har tool call se pehle
server khud check karta hai ke limit khatam to nahi hui — model ya
widget par bharosa nahi. Limit khatam ho to saaf message aata hai aur
upgrade ka link chat ke **bahar** khulta hai. Payment Stripe ki apni
page par hoti hai, card ki detail chat mein kabhi nahi aati. Sirf
company ka owner/admin upgrade kar sakta hai, pehle price bata kar
confirmation li jati hai, phir Checkout link milta hai. Plan asal mein
tab badalta hai jab Stripe ka webhook server ko confirm kare — aur
webhook pehle signature check karta hai, phir company hamari apni
recorded session se dhoondta hai, metadata par bharosa nahi karta.
Ek hi event do dafa aaye to plan ek hi dafa badalta hai, purana event
naye ko undo nahi kar sakta, aur cancellation ke baad queue mein para
kaam ruk jata hai. Saath mein `DISTRIBUTION.md` mein Claude aur
ChatGPT directory ki checklist, privacy/terms draft aur reviewer test
account ka plan tayyar hai.

## Live test evidence (17–18 Dec 2026)

- Deployed 16 Dec 2026 as Worker `learn-mcp-step-20` with its own
  D1/KV/queues; I signed up myself. Hyperdrive: the second
  Cloudflare account is at the Free 10/10 config limit, so the
  Step 15 pair ids are reused and the same Neon branch as the
  earlier steps; migration 0012 is additive.
- **ChatGPT PASS 17 Dec 2026** (`chatgpt.png`): "Using the
  learn-mcp-step-20 tools, show me my current plan and usage."
  returned the plan widget — Free plan, active, usage 0 of 1,000
  tool calls for 2026-12, with the upgrade link outside the chat.
- **Claude PASS 18 Dec 2026** (`claude.png`): the same prompt in
  Claude called `learn-mcp-step-20 · get_my_plan` and returned
  Free plan, status active, usage 0 of 1,000 tool calls for
  2026-12, with the plan table (Free current, Pro $19/month).

## Update — 19/20 Dec 2026 (eval fixes redeployed)

The Step 17 manual-eval fixes were carried into this step and
redeployed on 19/20 Dec 2026 (commits `7306d2c`, `0ed6043`):
`find_products` returns the unit price; new read-only
`open_order_form` tool (**32 → 33 tools**); structured
`not_a_member` and `empty_draft` results instead of generic
errors; clearer `submit_draft` / report tool descriptions.
Tests **218/218** passing. Worker redeployed after confirming
both secrets were set. The Stripe test-mode purchase that was
still TODO at that point was completed on 22 Dec 2026 (below).

## Update — 22 Dec 2026 (Stripe sandbox test purchase done)

- Stripe **sandbox (test mode)** configured: Stockroom Pro
  $19/month and Stockroom Team $49/month products; webhook
  destination to
  `https://learn-mcp-step-20.mehreen6766.workers.dev/webhooks/stripe`
  with 8 events (checkout.session.completed,
  checkout.session.async_payment_succeeded,
  checkout.session.async_payment_failed, checkout.session.expired,
  customer.subscription.updated, customer.subscription.deleted,
  invoice.payment_failed, invoice.payment_succeeded); secrets
  `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
  `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM` uploaded with
  `wrangler secret put` (values never committed or shown in chat).
- First Pro checkout opened the Team $49 price — the two price
  ids had been uploaded swapped. It was **not** paid. Both price
  secrets were re-uploaded correctly and a fresh Pro checkout was
  created.
- Test purchase paid with Stripe's test card; success page shown
  and the webhook confirmed payment, so the plan changed only
  after Stripe's confirmation, as designed.
- `get_my_plan` in ChatGPT then showed **Pro, active, 0 of
  10,000** tool calls. Evidence: `stripe-pro-active.png` in this
  folder, committed and verified on GitHub 22 Dec 2026.
- Honest limit: this is **test mode only** — no real money, no
  live-mode account, no payout. Stripe does not serve businesses
  registered in Pakistan, and no false country/address was used.
  Real charging still needs a supported-country entity or a
  merchant-of-record / local gateway (see `DISTRIBUTION.md`).

## Honest TODOs (abhi baqi hai)

- [x] Stripe **test-mode** purchase — done 22 Dec 2026 (above).
- [x] Post-upgrade screenshot — `stripe-pro-active.png` (above).
      A usage-limit screenshot is still not captured.
- [ ] Directory submission itself is **not** done (checklist only,
  as the step allows); privacy/terms still need stable URLs, a
  support email, and a seeded reviewer test account.
- [ ] Defence recording is not required for this step (milestones
  were 4/8/10/15/18); reflection lines below are DRAFT — rewrite in
  my own words before committing.

## Reflection (DRAFT — apne alfaaz mein dobara likhna hai)

- What I learned: the paid-plan check belongs on the server on every
  call, payment belongs outside the chat, and a webhook must trust
  my own stored record, never metadata.
- What was hard: making the webhook safe with no signed-in user —
  the narrow lookup past RLS, plus duplicate and out-of-order
  events — and proving concurrent calls cannot pass the limit.
- What I will learn next on my own: a real Stripe test-mode purchase
  end to end, then what a directory review actually asks for.
