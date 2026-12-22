# Distribution — Claude Connectors Directory + ChatGPT plugin directory

Step 20 submission materials for the Stockroom MCP server
(`learn-mcp-step-20`). This file is the completed checklist and the
drafts a directory reviewer needs. **Nothing has been submitted** —
listing is a later, deliberate decision; a custom connector URL is
the right route for a single client, a public listing is for many
customers finding the server themselves.

## What is being listed

- **Name:** Stockroom — sales data, orders, reports and policy search
  for your company, inside Claude / ChatGPT.
- **Server:** remote MCP server on Cloudflare Workers, OAuth sign-in
  (Better Auth), one company per connection, row-level security in
  Neon. MCP endpoint (live, redeployed 21 Dec 2026):
  `https://learn-mcp-step-20.mehreen6766.workers.dev/mcp`
- **Plans:** Free 1,000 tool calls/month · Pro $19/month, 10,000 ·
  Team $49/month, 100,000. Usage is counted per company on the
  server and checked on every tool call; payment is Stripe Checkout
  outside the chat (`get_my_plan` / `upgrade_plan`, owner/admin only).

## Claude Connectors Directory checklist

Based on Anthropic's directory submission + review-criteria docs
(https://claude.com/docs/connectors/building/submission):

- [x] Remote MCP server over HTTPS with OAuth; no API keys pasted in chat
- [x] Every tool has a clear name, description, input/output schema
      and annotations (read-only / destructive hints)
- [x] Tenant isolation: a connection speaks for exactly one company;
      cross-tenant tests pass; no tool takes a company/user id
- [x] Destructive actions confirm first (sealed two-call confirmation)
- [x] Billing enforced on the server; checkout outside the chat;
      no card details in any tool, form or widget
- [x] Privacy policy published at a stable URL: https://github.com/Mehreen676/learn-mcp/blob/main/step-20-billing-and-distribution/PRIVACY.md
- [x] Terms published at a stable URL: https://github.com/Mehreen676/learn-mcp/blob/main/step-20-billing-and-distribution/TERMS.md
- [ ] Test account for reviewers (plan below) — TODO: create + seed
- [ ] Screenshots (list below) — TODO: capture from the live server
- [ ] Support contact email + documentation URL — TODO: decide
- [x] Stripe sandbox (test mode) account + products + webhook —
      Stockroom Pro $19/month and Stockroom Team $49/month created,
      webhook destination pointed at this Worker's
      `/webhooks/stripe` with 8 events, and one end-to-end test
      purchase completed 22 Dec 2026 (see "Stripe status" below).
      Live mode / real charges are still TODO.

## ChatGPT plugin directory checklist

Based on OpenAI's plugin submission guide and plugin guidelines
(https://developers.openai.com/plugins/deploy/submission):

- [x] Same remote MCP server; widgets use only the standard MCP Apps
      bridge (no client-specific APIs), so they render in ChatGPT too
- [x] **Commerce rule:** a listed ChatGPT plugin may not show plans,
      promote upgrades or link to checkout. The server has a setting
      for exactly this: deploy the ChatGPT-listing build with
      `BILLING_SHOW_UPGRADE_LINK=false` in wrangler.jsonc vars.
      Limits still apply and are still enforced on every call; the
      limit message and `get_my_plan` then show usage only, with no
      upgrade link or promotion (covered by a test in
      test/billing.test.ts). `upgrade_plan` stays owner/admin-only
      and returns a Checkout link only when an admin explicitly asks
      — TODO: confirm against the current guidelines at submission
      time whether to hide the tool entirely in the listing build.
- [ ] Test account for reviewers (same plan as below)
- [ ] Screenshots in ChatGPT (list below)
- [x] Privacy policy + terms at stable URLs (PRIVACY.md / TERMS.md in this folder)

## Stripe status (honest status, 22 Dec 2026)

The billing code is complete and covered by tests: plans, per-company
usage counting and limits enforced on every tool call, owner/admin-only
`upgrade_plan`, Stripe Checkout outside the chat, and webhook signature
verification with subscription/invoice lifecycle handling (paid gate,
past_due recovery, no resurrection after cancel).

**Test purchase done (sandbox / test mode, 22 Dec 2026).** A Stripe
sandbox account was configured with Stockroom Pro ($19/month) and
Stockroom Team ($49/month) products, a webhook destination to
`https://learn-mcp-step-20.mehreen6766.workers.dev/webhooks/stripe`
with 8 events (checkout.session.completed,
checkout.session.async_payment_succeeded,
checkout.session.async_payment_failed, checkout.session.expired,
customer.subscription.updated, customer.subscription.deleted,
invoice.payment_failed, invoice.payment_succeeded), and the four
secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`) uploaded with
`wrangler secret put` — no secret value is committed to this repo.
The first Pro checkout opened the Team $49 price because the two
price ids had been uploaded swapped; it was **not** paid. Both price
secrets were re-uploaded correctly, a fresh Pro checkout was paid
with Stripe's test card, the success page and webhook confirmed, and
`get_my_plan` in ChatGPT then showed **Pro, active, 0 of 10,000**
tool calls. Evidence: `stripe-pro-active.png` in this folder.
No real money moved; this is test mode only.

What has **not** happened: live mode. Stripe is not available to
businesses registered in Pakistan (Pakistan is not on Stripe's
supported-countries list), so no live-mode account, real charge or
payout is claimed. Registering with a false country or address was
not done and will not be.

Before charging real customers, one of these must happen first:
a Stripe account through a legitimately registered entity in a
supported country, or a merchant-of-record / local gateway that serves
Pakistan-based businesses (for example Paddle for software, or a
Pakistani gateway such as Safepay/PayFast for local customers) wired
behind the same plan/usage code. The plan and limit logic does not
change either way; only the checkout + webhook adapter does.

## Privacy policy (draft — publish before submitting)

> **Stockroom MCP Server — Privacy Policy (draft)**
>
> Stockroom connects your company's sales data to AI assistants
> (Claude, ChatGPT) that you authorize. When you connect, you sign in
> with OAuth and choose one company; that connection can only ever
> access that company's data.
>
> **What we store:** your account email and company membership
> (sign-in database); your company's sales records, settings, policy
> documents and event subscriptions (Neon Postgres, row-level
> security per company); draft orders and rate-limit counters
> (per-user Durable Objects); monthly tool-call usage counts per
> company; and billing records — plan, subscription status and
> Stripe customer/subscription ids. Card details never touch our
> server: payment is handled by Stripe on Stripe's pages.
>
> **What we do not do:** we do not sell personal data; we do not use
> your company data to train models; tool arguments and secrets are
> not written to logs (structured logs carry tool name, company id,
> user id, duration and result only).
>
> **Sharing:** data is shared only with the infrastructure providers
> that run the service (Cloudflare, Neon) and Stripe for payments,
> and with the AI assistant you connected, at your direction.
>
> **Retention & deletion:** company data is kept while the company
> account exists. To delete your account and company data, contact
> the support email below; deletion removes the sign-in record and
> the company's rows.
>
> **Contact:** TODO — support email.

## Terms of service (draft — publish before submitting)

> **Stockroom MCP Server — Terms (draft)**
>
> 1. The service provides MCP tools over your company's sales data.
>    You are responsible for the accuracy of data you import and for
>    who you invite to your company.
> 2. Plans limit monthly tool calls per company (Free 1,000 · Pro
>    10,000 · Team 100,000). Calls over the limit are refused with a
>    clear message and do not count against the limit. Limits reset
>    monthly (UTC).
> 3. Paid plans are billed monthly through Stripe. Upgrades take
>    effect when Stripe confirms payment to our server. Cancellation
>    returns the company to the Free plan; work queued on a paid
>    plan stops at its next run-time check after cancellation.
> 4. Only a company owner or admin may change the company's plan.
> 5. The service is provided "as is" during the bootcamp/demo phase;
>    no uptime guarantee. TODO: review with a lawyer before charging
>    real customers.

## Test account plan for reviewers

- Create a dedicated reviewer company (never a real customer's):
  sign up through `/sign-in`, create the organization, seed it with
  the demo sales data (`npm run db:seed:my-company` +
  `scripts/copy-demo-policies.ts` with the reviewer org id). Putting
  it on the Pro plan through a Stripe sandbox test upgrade (the
  sandbox is configured and a test purchase has been proven — see
  "Stripe status" above); reviewers can also see the Free plan,
  usage counting and the limit message on a second company.
- Reviewer login: a dedicated email + password created only for
  review, shared through the directory's test-account field — never
  committed to this repo. Rotate/disable it after review.
- Include 3–5 example prompts: "How did we do this month?",
  "Show me the dashboard", "What is our discount policy?",
  "What plan are we on?", "Upgrade us to Pro" (admin account).
- Note for reviewers: usage limits are per company per month; the
  free plan refuses calls past 1,000 with a recoverable message.

## Screenshots needed

For each directory (Claude and ChatGPT), full-frame, nothing private:

1. `show_dashboard` overview widget with demo data.
2. `list_orders` OrdersTable widget.
3. `get_my_plan` plan widget (usage + plan table).
4. A usage-limit message being reached (free plan), showing the
   recoverable text — and, for Claude, the outside-the-chat upgrade
   link; for ChatGPT, the same message with **no** upgrade link
   (`BILLING_SHOW_UPGRADE_LINK=false`).
5. `get_my_plan` again after a Stripe test-mode upgrade to Pro —
   **captured 22 Dec 2026** as `stripe-pro-active.png` in this
   folder (ChatGPT, Pro active, 0 of 10,000, after the sandbox test
   purchase and webhook confirmation).
6. Step checklist names: commit the Claude pair as `claude.png` and
   the ChatGPT pair as `chatgpt.png` in this folder (limit reached +
   get_my_plan after upgrade), extra shots with clear names.

## Still missing before an actual submission

1. ~~Live deploy of step 20 + confirmed `/mcp` URL~~ — done; the
   endpoint above is live (redeployed 21 Dec 2026).
2. ~~Stripe sandbox products/prices, webhook endpoint, and one
   end-to-end test purchase~~ — done 22 Dec 2026 (see "Stripe
   status" above). Still missing for real charges: a live payment
   account that can legally serve a Pakistan-based business (Stripe
   via a supported-country entity, or a merchant-of-record / local
   gateway).
3. ~~Privacy/terms published at stable URLs~~ — done 23 Dec 2026 (PRIVACY.md / TERMS.md). Support email still to be decided before submission.
4. Reviewer test account created and seeded.
5. Screenshots captured in Claude and ChatGPT.
6. Re-check both directories' current criteria at submission time —
   they change; this checklist is a snapshot, not a guarantee.
