# OBSERVABILITY.md — Where to look when something breaks (Step 17)

**Server:** `learn-mcp-step-18` · **Author:** Mehreen Asghar Ali

## Structured logs (Workers Logs)

Every tool call writes one JSON line:

```json
{"event":"tool_call","tool":"create_order","orgId":"…","userId":"…","durationMs":142,"result":"ok"}
```

`result` is `ok`, `error` (tool returned an error result,
including scope-denied) or `threw`; failures also carry an
`errorType` (the error class name, never the message). The line
is written by the tool-registration wrapper, so every call logs
exactly once. No arguments, secrets or personal data beyond ids.
Audit gaps surface the same way: `audit_log_failed` /
`audit_log_unavailable` error lines (tool/org/user/result only).
Enabled in `wrangler.jsonc` (`observability.logs`), searched in
Cloudflare dashboard → Workers → learn-mcp-step-18 → Logs.
Filter examples: `event = tool_call AND result != ok`,
`tool = bulk_import_orders`.

## Traces

`observability.traces` is enabled (head sampling 1.0 while the
server is small). Dashboard → Workers → learn-mcp-step-18 →
Traces: one trace per request, showing the Worker, D1, KV, queue
and workflow spans Cloudflare instruments automatically, so a
slow tool call can be followed into the database call that ate
the time.

## Metrics

Dashboard → Workers → learn-mcp-step-18 → Metrics: requests,
errors, CPU time, subrequests. A spike in errors with flat
requests usually means a downstream (Neon/Hyperdrive) problem,
not traffic.

## Who did what (audit log)

Tool-call logs answer "what ran"; the step-16 `audit_log` table
answers "who changed what" for write/admin tools, per company,
with masked detail. Query it in the Neon SQL editor (owner role)
or through any tenant-scoped read.

## Background work

- Queue imports: `get_import_status` tool + queue metrics in
  dashboard → Queues → learn-mcp-step-18-order-imports (DLQ depth
  above 0 means poison messages — check logs for the import id).
- Report workflow: `get_report_status` tool + dashboard →
  Workflows → learn-mcp-step-18-sales-report instance view.
- Events: `list_recent_events` tool; `event_deliveries` is the
  success ledger (a failed webhook has NO row and is retried on
  queue redelivery, then by the 15-minute scheduled relay).
  Publish/DLQ/relay failures log structured lines:
  `event_publish_failed`, `event_dead_lettered`, `event_relay`.

## First five minutes of an incident

1. Logs: filter `result != ok`, note the tool and error pattern.
2. Traces: open one failing trace, find the slow/failing span.
3. Metrics: is it traffic, errors, or CPU?
4. Audit log: did a write just before it change something?
5. If Neon: check branch compute status in the Neon console
   (free tier sleeps; first query after sleep is slow, not down).
