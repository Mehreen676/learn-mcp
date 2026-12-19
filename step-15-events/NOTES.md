**Live MCP URL:** https://learn-mcp-step-15.mehreen6766.workers.dev/mcp

# Step 15 — Events: Server Khud Bataye Jab Kuch Ho

**Name:** Mehreen Asghar Ali
**GitHub:** Mehreen676 — **Fork:** https://github.com/Mehreen676/learn-mcp

![Hackathon](https://img.shields.io/badge/🏆_FDE_Hackathon-Pakistan-6C3483?style=for-the-badge)
![Step 15](https://img.shields.io/badge/Step_15-Events-6C3483?style=for-the-badge)
![MCP Events](https://img.shields.io/badge/MCP_Events-io.modelcontextprotocol%2Fevents-6C3483?style=for-the-badge)
![Cloudflare Queues](https://img.shields.io/badge/Cloudflare_Queues-Event_Fan--Out-F38020?style=for-the-badge)
![Durable Objects](https://img.shields.io/badge/Durable_Objects-UserState-F38020?style=for-the-badge)
![Neon](https://img.shields.io/badge/Neon_Postgres-Transactional_Outbox-00E599?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-175%2F175_Passed-2ECC71?style=for-the-badge)

## What I built

Step 14's server, deployed as its own Worker `learn-mcp-step-15`,
with the **MCP Events extension** (`io.modelcontextprotocol/events`,
Beta) on the sales data. Managers no longer have to ask every hour —
the server tells them when something happens.

Two events, with small payloads (IDs and totals, never full records
or personal data):

- **`order.created`** — order id, date, customer id + name, items,
  total. Emitted whenever `create_order`, `submit_draft`, or a bulk
  import row creates an order.
- **`sales.threshold_reached`** — month, month total, threshold.
  Emitted once when a month's revenue crosses the company's
  configured threshold (`company_settings.sales_threshold`, set by
  an admin with `update_company_settings`; 0 = off).

How an event travels:

1. **Transactional outbox** (migration `0010_events.sql`): the order
   and its event row are written in ONE Neon transaction. A
   rolled-back order never sends an event; a committed order never
   loses one.
2. **Queue**: after the commit, the tool publishes the event id to
   the `learn-mcp-step-15-events` Queue (step 12's pattern), so a
   slow webhook never blocks `create_order`. If publishing fails,
   the failure is logged, the outbox row stays unpublished, a
   15-minute scheduled relay re-publishes unpublished rows, and
   `list_recent_events` returns the event either way.
3. **Fan-out**: the consumer loads the event in the envelope
   company's scope, finds that company's subscribers for the
   stored event name, re-checks each is still a member, POSTs to
   their webhook if they gave one, and records the delivery in
   the `event_deliveries` ledger ONLY after that POST succeeds —
   so a failed webhook is retried on redelivery instead of being
   permanently suppressed, and a successful one is not POSTed
   twice. It also mirrors the event into the user's `UserState`
   Durable Object.

Tools: `subscribe_to_events` (optional https webhook),
`unsubscribe_from_events`, and `list_recent_events` — the fallback
every client can use today, with an `afterEventId` cursor.
`events/list` and `events/poll` are also registered by hand
following the extension shape (occurrences
`{eventId, name, timestamp, data, cursor}`), because the installed
MCP SDK v2 ships no Events runtime — the same honest pattern as
Tasks in step 14.

**Where subscriptions live — the trade-off:** the fan-out index is
the `event_subscriptions` table in Neon (company-scoped,
RLS-forced), because the consumer must find EVERY subscriber of a
company and Durable Objects cannot be enumerated. Each user's own
choices are also mirrored in their `UserState` object, together
with the last threshold event sent to them and a bounded seen-set
of event ids. A company-wide event therefore fans out from one
indexed table instead of hunting through per-user objects, while no
user's object ever holds another member's choices.

**Webhook hardening:** https only, no credentials in the URL,
localhost / private / reserved IP hosts refused by my own check
(not relying on the platform), redirects never followed, and the
URL is re-validated at delivery time.

**Event → task/widget flow:** every payload carries a
`suggestedAction`. On `sales.threshold_reached` the model can offer
a sales report task (`generate_sales_report`, step 14) or show the
sales chart widget (`get_sales_summary` by month, step 9). An event
never authorizes anything by itself — follow-up tool calls go
through the normal auth and tenant checks, and payloads are treated
as untrusted data.

## Client support (checked 11 Dec 2026)

From the step README and the extension docs: Events is Beta, with
poll / push / webhook delivery. Claude lists no Events support yet
and ChatGPT is webhook-only, so in both clients the rest of the
server works normally and `list_recent_events` is the evidence path;
webhook delivery is real for clients that register a callback. Push
(`events/stream`) is not offered: this stateless Worker holds no
long-lived per-client stream, so the event types advertise
`["poll", "webhook"]`.

## How to trigger and confirm an event

1. `subscribe_to_events` with `["order.created", "sales.threshold_reached"]`.
2. Admin: `update_company_settings` with a small `salesThreshold`
   (for example 1000) if you want the threshold event.
3. `create_order` for any customer — the answer names the emitted
   event ids.
4. `list_recent_events` — the events are there, newest first, with
   `published: true` once the queue consumer has fanned them out.

## Roman Urdu me samajh

Pehle model ko har cheez khud poochni parti thi. Ab server khud
bata deta hai: naya order aya, ya is month ki sales target cross kar
gayi. Order aur us ka event ek hi transaction me likhe jate hain —
order fail ho to event bhi nahi jata, order save ho jaye to event
kabhi ghayab nahi hota. Phir queue ke zariye event har subscriber
tak pohanchta hai, lekin sirf usi company ke logon ko; dusri company
ka event kabhi nazar nahi ata. Har event ki apni ID hai, to agar
queue wahi event dobara bhej de to system use pehchan kar ignore kar
deta hai — duplicate delivery se koi nuqsan nahi hota.

## Account-side setup (deploy checklist)

- Neon branch: **step-13 branch reused** (free-plan branch limit is
  full; migration 0010 is additive — three new tables only — so
  steps 13 and 14 on the same branch are unaffected).
- D1 `learn-mcp-step-15-auth`, KV `learn-mcp-step-15-settings`,
  Hyperdrive pair `learn-mcp-step-15-shared` / `-dedicated`
  (step-13 branch + enterprise database, as `stockroom_app`,
  caching off).
- Queues: `learn-mcp-step-15-order-imports` + `-dlq`,
  `learn-mcp-step-15-events` + `-dlq`.
- Workflow `learn-mcp-step-15-sales-report` (deploy registers it).
- `BETTER_AUTH_SECRET` via `wrangler secret put`; `.dev.vars` local
  only, never committed.

## Tests

175/175 passing locally, typecheck clean. The new tests prove: the
outbox row joins the order's transaction, a rolled-back order sends
no event, the threshold fires exactly once per crossing, one
company never receives another company's events, a duplicate
delivery is ignored, a removed member is skipped at delivery time,
and private/local webhook URLs are refused.

## Update — 11 Dec 2026

Deployed and tested live on 11 Dec 2026.

- **Cloudflare:** second account (mehreen6766.workers.dev), Worker
  `learn-mcp-step-15`. D1 `learn-mcp-step-15-auth`, KV
  `learn-mcp-step-15-settings`, queues
  `learn-mcp-step-15-order-imports` + `-dlq` and
  `learn-mcp-step-15-events` + `-dlq`, workflow
  `learn-mcp-step-15-sales-report`.
- **Hyperdrive pair:** shared `218e56f4487043b2bfa6f92865f11bbb`,
  dedicated `81534ca71dee4b0bb8bcc8970580aeed`. This account is now
  at the 10/10 Hyperdrive free-plan limit, so Steps 16–18 reuse
  this pair (same branch and databases).
- **Neon:** step-13 branch reused (free-plan branch limit full);
  migration `0010_events.sql` is additive, so Steps 13 and 14 on
  the same branch are unaffected. Org id
  `c46ec8c9-5905-428b-9fdc-cc0a025c2a4d`; seeded from org-demo-a,
  policies copied (3 documents, 15 passages, 7 product
  embeddings).
- **Tests:** 167/167 passing, typecheck clean.
- **Claude test — PASS:** 2025 totals 351,160 revenue / 75 orders /
  334 units. Subscribed to `order.created` +
  `sales.threshold_reached` with threshold 1,000. An order of 2,900
  dated 2025-12-05 fired `order.created`; an order of 1,450 dated
  2026-12-11 fired `order.created` plus `sales.threshold_reached`
  (`evt-threshold-2026-12-1000`, December 2026 revenue 1,450
  crossing the 1,000 threshold). See `claude.png`.
- **ChatGPT test — PASS:** the same 3 events listed via
  `list_recent_events`, all published, newest first. See
  `chatgpt.png`.

**Defence recording (milestone step):** TODO — recording link yahan
lagana hai (Google Drive, anyone with the link).

## Reflection (DRAFT — apne alfaz me badalna hai)

- DRAFT: Maine seekha ke event bhejna sirf notification nahi hai —
  outbox pattern se event aur data hamesha saath commit hote hain.
- DRAFT: Mushkil ye thi ke subscriptions kahan rakhen; table ko
  fan-out index aur Durable Object ko per-user copy bana kar hal nikala.
- DRAFT: Agla step khud seekhna hai ke webhook signatures (Standard
  Webhooks HMAC) kese lagate hain.

**Defence recording:** https://drive.google.com/file/d/14CpgYiECGlftpSveoiFwBxyt1F9mwW3e/view?usp=sharing
