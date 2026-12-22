**# Stockroom MCP Server — Privacy Policy**

Stockroom connects your company's sales data to AI assistants
(Claude, ChatGPT) that you authorize. When you connect, you sign in
with OAuth and choose one company; that connection can only ever
access that company's data.

**What we store:** your account email and company membership
(sign-in database); your company's sales records, settings, policy
documents and event subscriptions (Neon Postgres, row-level
security per company); draft orders and rate-limit counters
(per-user Durable Objects); monthly tool-call usage counts per
company; and billing records — plan, subscription status and
Stripe customer/subscription ids. Card details never touch our
server: payment is handled by Stripe on Stripe's pages.

**What we do not do:** we do not sell personal data; we do not use
your company data to train models; tool arguments and secrets are
not written to logs (structured logs carry tool name, company id,
user id, duration and result only).

**Sharing:** data is shared only with the infrastructure providers
that run the service (Cloudflare, Neon) and Stripe for payments,
and with the AI assistant you connected, at your direction.

**Retention & deletion:** company data is kept while the company
account exists. To delete your account and company data, contact
the support email below; deletion removes the sign-in record and
the company's rows.

**Contact:** A support email will be published here before any public directory submission.
