# Changelog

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
