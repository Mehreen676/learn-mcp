# SECURITY.md — Threat Model and Hardening (Step 16)

**Server:** `learn-mcp-step-16` (Stockroom multi-tenant sales MCP server)
**Author:** Mehreen Asghar Ali
**Date:** 11 Dec 2026

## Assets

- Each company's sales data in Neon (orders, customers, products,
  policies, reports, events) — the crown jewels; companies must
  never see each other's.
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
| 6 | Over-powerful tools / missing scopes | `TOOL_SCOPES`: least scope per tool (read/write/admin), enforced with 403 on every call. The auth server issues `mcp:*` scopes to clients that request them (a read-only token stays read-only); OIDC-only tokens get a ceiling derived from the caller's live role (`effectiveScopes`), so the guard is never dead. Hiding a tool is never the protection — every handler re-checks role itself. | `test/security.test.ts` "scopes per tool" |
| 7 | Malformed / oversized input | Zod schema on every tool (lengths, ranges, enums, formats), server-side re-validation in the data layer, CSV header/row validation, webhook URL validation. | Existing suites (imports, business, tenancy "no tool accepts a company or user id"); `test/events.test.ts` webhook URL refusals |
| 8 | SSRF via webhook | https only, no URL credentials, localhost/private/reserved hosts refused by our own check, redirects never followed, re-validated at delivery. | `test/events.test.ts` `webhookUrlError` |
| 9 | Secrets in code/logs/results | Secrets only via `wrangler secret put` / git-ignored `.dev.vars`, with NO committed fallback — a missing `BETTER_AUTH_SECRET`/`CONFIRMATION_SECRET` fails closed; `.dev.vars.example` placeholders only; errors carry no rows or secrets; audit detail masks emails. Rotation: `BETTER_AUTH_SECRET`/`CONFIRMATION_SECRET` — `wrangler secret put` new value, redeploy (old sessions/confirmations invalidate); Neon `stockroom_app` password — `ALTER ROLE` in SQL Editor, then recreate Hyperdrive configs and retest; Workers AI token — delete in Cloudflare dashboard, issue new. | `test/security.test.ts` "secret hygiene" source scan |
| 10 | Abuse / cost | Per-user write rate limit 20/min in the UserState DO (step 11), checked before every write tool; queue batch caps; import row cap 5,000. | `test/durable-objects.test.ts` rate-limit tests |
| 11 | No accountability | Audit log (migration 0011): every write/admin tool call — including scope-denied and thrown ones — records org, user, tool, result, time; RLS-scoped, masked detail. An audit failure is surfaced as a structured `audit_log_failed` log line, never silently swallowed. | `test/security.test.ts` "audit log" |

## What the scope guard does and does not check

`scopeError` (our wrapper, same idea as SDK `requireScopes`)
checks the call's effective scopes against the tool's least
scope: the token's `mcp:*` scopes when it carries them, otherwise
a ceiling derived from the caller's live role. It does NOT check
who the user is or their company — that is the tenant module's
per-request database check, which runs regardless of scopes. A
token with `mcp:admin` held by a plain member still fails every
admin tool in the handler, and a read-only token held by an admin
still cannot write.

## Residual risks (honest list)

- Clients that only request OIDC scopes are enforced against a
  role-derived ceiling, not a client-chosen least-privilege
  scope; whether Claude/ChatGPT request `mcp:*` scopes now that
  the server issues them still needs a live reconnect to verify.
  Until then an OIDC-only admin token carries the full admin
  ceiling — least-privilege per client is not yet provable.
- `add_policy_document` (replace) and `clear_draft` are
  destructive-hinted but do not yet ask for sealed confirmation
  like `remove_member` does (which is now single-use).
- Webhook deliveries are HMAC-SHA256 signed (`v1=` over
  `timestamp.body`, 5-minute replay window) ONLY when the
  `WEBHOOK_SIGNING_SECRET` Worker secret is set; until it is set
  on the deployed Worker, deliveries go unsigned and receivers
  should treat payloads as untrusted and re-fetch with tools.
  Verify with `verifyWebhookSignature` in `src/security.ts`.
- Push event delivery (`events/stream`) is not offered by this
  stateless Worker; poll + webhook only.
- The audit log is written after the action in a separate
  transaction: a crash between the two, or a database outage,
  can lose a row — but the loss is logged, not silent.
