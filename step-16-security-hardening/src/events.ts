import { z } from "zod";
import { ToolDataError, forTenant, type QueryExecutor } from "./db/queries";
import { makeTenantEnvelope, type TenantEnvelope } from "./tenant";
import { signWebhookPayload } from "./security";

/**
 * Step 15: Events (io.modelcontextprotocol/events, Beta).
 *
 * Two business events on the sales server:
 *   order.created            — an order was created (id, total,
 *                              customer name; never full personal
 *                              data, never the whole record).
 *   sales.threshold_reached  — a month's revenue crossed the
 *                              company's configured threshold
 *                              (company_settings.sales_threshold,
 *                              set by an admin through
 *                              update_company_settings; 0 = off).
 *
 * How an event travels, and why:
 *   1. Transactional outbox (migration 0010): create_order writes
 *      the order AND the event row in ONE Neon transaction, so a
 *      rolled-back order never sends an event and a committed one
 *      never loses it.
 *   2. Queue: after the commit the tool publishes the event id to
 *      the events Queue (step 12's pattern), so a slow webhook
 *      never blocks create_order. If the publish itself fails, the
 *      failure is logged (structured, never silent), the outbox row
 *      stays unpublished, and the scheduled relay
 *      (relayUnpublishedEvents, cron) re-publishes unpublished rows
 *      — list_recent_events returns them either way.
 *   3. Fan-out: the queue consumer loads the event through the
 *      envelope company's scope, finds that company's subscribers
 *      for the event name, re-checks each subscriber is still a
 *      member, POSTs to the subscriber's webhook when they gave
 *      one, and records the delivery in the deduplication ledger
 *      ONLY after that POST succeeds — so a failed webhook is
 *      retried on queue redelivery instead of being permanently
 *      suppressed by its own ledger row, while a successful one is
 *      never POSTed twice.
 *
 * Where subscriptions live — the trade-off the step asks about:
 * the fan-out index is the event_subscriptions table in Neon
 * (company-scoped, RLS-forced), because the consumer must find
 * EVERY subscriber of a company and Durable Objects cannot be
 * enumerated. Each user's own choices are ALSO mirrored in their
 * UserState Durable Object (step 11), with the last threshold
 * event they were sent, so the per-user state the README asks for
 * is strongly consistent and survives reconnects. A company-wide
 * event (sales.threshold_reached) therefore fans out from one
 * indexed table instead of hunting through per-user objects,
 * while no user's object ever holds another member's choices.
 *
 * Client support (checked 11 Dec 2026 against the extension
 * docs): the installed MCP SDK v2 ships no Events runtime (only
 * Skills under dist/ext), Claude lists no Events support yet and
 * ChatGPT is webhook-only. So, exactly like Tasks in step 14,
 * events/list and events/poll are registered by hand below the
 * tool layer, webhook delivery is real, and list_recent_events is
 * the fallback every client can use today.
 *
 * Payloads are untrusted data for the receiving model: small,
 * IDs and totals only, with a suggestedAction naming the tool the
 * model MAY call next (step 5's event → task/widget flow). An
 * event never authorizes anything by itself; follow-up tool calls
 * go through the normal auth and tenant checks.
 */

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/** order.created payload: identify and triage, never the full record. */
export interface OrderCreatedPayload {
	orderId: string;
	orderDate: string;
	customerId: string;
	customerName: string;
	items: number;
	total: number;
	suggestedAction: string;
}

/** sales.threshold_reached payload: month, total and threshold. */
export interface ThresholdReachedPayload {
	month: string;
	total: number;
	threshold: number;
	suggestedAction: string;
}

export type EventPayload = OrderCreatedPayload | ThresholdReachedPayload;

export interface StoredEvent {
	eventId: string;
	name: EventName;
	payload: EventPayload;
	createdAt: string;
	published: boolean;
}

/** The queue message: tenant envelope + which event to fan out. */
export const EventMessageSchema = z.object({
	envelope: z.object({
		orgId: z.string().min(1),
		userId: z.string().min(1),
		requestId: z.string().min(1),
	}),
	tier: z.enum(["shared", "enterprise"]),
	eventId: z.string().min(1).max(200),
	name: z.enum(EVENT_NAMES),
});
export type EventMessage = z.infer<typeof EventMessageSchema>;

export function eventMessage(
	envelope: TenantEnvelope,
	tier: "shared" | "enterprise",
	eventId: string,
	name: EventName,
): EventMessage {
	return { envelope, tier, eventId, name };
}

export { emitOrderEvents } from "./db/events-outbox";

// --- Reading (the fallback every client can use) -----------------------------

type EventRow = {
	event_id: string;
	name: EventName;
	payload: EventPayload;
	created_at: string;
	published_at: string | null;
	[key: string]: unknown;
};

function toStoredEvent(row: EventRow): StoredEvent {
	return {
		eventId: row.event_id,
		name: row.name,
		payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
		createdAt: new Date(row.created_at).toISOString(),
		published: row.published_at !== null,
	};
}

/**
 * list_recent_events: the caller's company's events, newest first,
 * optionally only those after a cursor event id. The cursor is a
 * keyset on (created_at, event_id) — events sharing the cursor's
 * timestamp (one bulk-import transaction stamps them identically)
 * are not skipped. An unknown/foreign cursor is an error, never a
 * silent jump to the newest page. Another company's events are
 * unreachable — org scope + RLS.
 */
export async function listRecentEvents(
	exec: QueryExecutor,
	orgId: string,
	options: { limit?: number; name?: EventName; afterEventId?: string } = {},
): Promise<StoredEvent[]> {
	const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
	return forTenant(exec, orgId, async (tx) => {
		let after: { created_at: string; event_id: string } | null = null;
		if (options.afterEventId) {
			const cursor = await tx.query<{ created_at: string; event_id: string }>(
				`SELECT created_at, event_id FROM event_outbox WHERE org_id = $1 AND event_id = $2`,
				[orgId, options.afterEventId],
			);
			if (!cursor[0]) {
				throw new ToolDataError(
					"That event cursor is not one of your company's events. Start again without a cursor.",
				);
			}
			after = cursor[0];
		}
		const rows = await tx.query<EventRow>(
			`SELECT event_id, name, payload, created_at, published_at
			 FROM event_outbox
			 WHERE org_id = $1
			   AND ($2::text IS NULL OR name = $2)
			   AND ($3::timestamptz IS NULL OR (created_at, event_id) > ($3::timestamptz, $4::text))
			 ORDER BY created_at DESC, event_id DESC
			 LIMIT $5`,
			[orgId, options.name ?? null, after?.created_at ?? null, after?.event_id ?? null, limit],
		);
		return rows.map(toStoredEvent);
	});
}

/**
 * events/poll: occurrences AFTER the cursor, OLDEST first, so a
 * backlog larger than the limit is paged through in order instead
 * of the middle being skipped. `truncated` is true when more
 * events wait beyond this page (fetched as limit + 1).
 */
export async function listEventsAfter(
	exec: QueryExecutor,
	orgId: string,
	options: { limit?: number; name?: EventName; afterEventId?: string } = {},
): Promise<{ events: StoredEvent[]; truncated: boolean }> {
	const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
	return forTenant(exec, orgId, async (tx) => {
		let after: { created_at: string; event_id: string } | null = null;
		if (options.afterEventId) {
			const cursor = await tx.query<{ created_at: string; event_id: string }>(
				`SELECT created_at, event_id FROM event_outbox WHERE org_id = $1 AND event_id = $2`,
				[orgId, options.afterEventId],
			);
			if (!cursor[0]) {
				throw new ToolDataError(
					"That event cursor is not one of your company's events. Start again without a cursor.",
				);
			}
			after = cursor[0];
		}
		const rows = await tx.query<EventRow>(
			`SELECT event_id, name, payload, created_at, published_at
			 FROM event_outbox
			 WHERE org_id = $1
			   AND ($2::text IS NULL OR name = $2)
			   AND ($3::timestamptz IS NULL OR (created_at, event_id) > ($3::timestamptz, $4::text))
			 ORDER BY created_at ASC, event_id ASC
			 LIMIT $5`,
			[orgId, options.name ?? null, after?.created_at ?? null, after?.event_id ?? null, limit + 1],
		);
		return {
			events: rows.slice(0, limit).map(toStoredEvent),
			truncated: rows.length > limit,
		};
	});
}

// --- Subscriptions -----------------------------------------------------------

export interface Subscription {
	eventName: EventName;
	webhookUrl: string | null;
	createdAt: string;
}

/**
 * Webhook URL hardening, checked by us — never trusting the
 * platform to block internal addresses: https only, no
 * credentials in the URL, and the host must not be localhost, a
 * private/reserved IP literal, or a *.local / *.internal name.
 * Delivery additionally refuses redirects (redirect: "manual").
 * Returns an error message, or null when the URL is acceptable.
 */
export function webhookUrlError(raw: string): string | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return "The webhook URL is not a valid URL.";
	}
	if (url.protocol !== "https:") return "The webhook URL must start with https://.";
	if (url.username || url.password) return "The webhook URL must not contain a username or password.";
	const host = url.hostname.toLowerCase();
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host === "::1" ||
		host.startsWith("[::1]")
	) {
		return "The webhook URL must not point at a local or internal address.";
	}
	const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
	if (ipv4) {
		const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
		const c = Number(ipv4[3]);
		const isPrivate =
			a === 10 ||
			a === 127 ||
			a === 0 ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 169 && b === 254) ||
			(a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
			(a === 192 && b === 0 && c === 0) || // 192.0.0.0/24
			(a === 198 && (b === 18 || b === 19)) || // benchmarking 198.18.0.0/15
			a >= 224;
		if (isPrivate) return "The webhook URL must not point at a private or reserved IP address.";
	}
	if (host.includes("::ffff:")) {
		// IPv4-mapped IPv6 (::ffff:127.0.0.1) — judge the embedded IPv4.
		const mapped = host.split("::ffff:")[1]?.replace(/\]$/, "") ?? "";
		if (webhookUrlError(`https://${mapped}/`) !== null) {
			return "The webhook URL must not point at a private or reserved IP address.";
		}
	}
	if (host.includes(":")) {
		// IPv6 literal: only accept clearly global unicast (2xxx/3xxx).
		const first = host.replace(/^\[|\]$/g, "").split(":")[0] ?? "";
		if (!/^[23][0-9a-f]{0,3}$/i.test(first)) {
			return "The webhook URL must not point at a private or reserved IP address.";
		}
	}
	return null;
}

export async function subscribeToEvents(
	exec: QueryExecutor,
	orgId: string,
	userId: string,
	eventNames: EventName[],
	webhookUrl: string | null,
): Promise<Subscription[]> {
	if (eventNames.length === 0) {
		throw new ToolDataError("Name at least one event to subscribe to.");
	}
	if (webhookUrl !== null) {
		const error = webhookUrlError(webhookUrl);
		if (error) throw new ToolDataError(error);
	}
	return forTenant(exec, orgId, async (tx) => {
		for (const name of eventNames) {
			await tx.query(
				`INSERT INTO event_subscriptions (org_id, user_id, event_name, webhook_url)
				 VALUES ($1, $2, $3, $4)
				 ON CONFLICT (org_id, user_id, event_name)
				 DO UPDATE SET webhook_url = EXCLUDED.webhook_url, updated_at = now()`,
				[orgId, userId, name, webhookUrl],
			);
		}
		return listSubscriptionsIn(tx, orgId, userId);
	});
}

export async function unsubscribeFromEvents(
	exec: QueryExecutor,
	orgId: string,
	userId: string,
	eventNames: EventName[],
): Promise<Subscription[]> {
	return forTenant(exec, orgId, async (tx) => {
		for (const name of eventNames) {
			await tx.query(
				`DELETE FROM event_subscriptions
				 WHERE org_id = $1 AND user_id = $2 AND event_name = $3`,
				[orgId, userId, name],
			);
		}
		return listSubscriptionsIn(tx, orgId, userId);
	});
}

async function listSubscriptionsIn(
	tx: QueryExecutor,
	orgId: string,
	userId: string,
): Promise<Subscription[]> {
	const rows = await tx.query<{
		event_name: EventName;
		webhook_url: string | null;
		created_at: string;
	}>(
		`SELECT event_name, webhook_url, created_at FROM event_subscriptions
		 WHERE org_id = $1 AND user_id = $2 ORDER BY event_name`,
		[orgId, userId],
	);
	return rows.map((row) => ({
		eventName: row.event_name,
		webhookUrl: row.webhook_url,
		createdAt: new Date(row.created_at).toISOString(),
	}));
}

export async function listMySubscriptions(
	exec: QueryExecutor,
	orgId: string,
	userId: string,
): Promise<Subscription[]> {
	return forTenant(exec, orgId, (tx) => listSubscriptionsIn(tx, orgId, userId));
}

// --- Fan-out (the queue consumer) --------------------------------------------

export interface EventFanoutDeps {
	/** Re-check a subscriber is still a member at delivery time. */
	checkMembership: (orgId: string, userId: string) => Promise<boolean>;
	/** Injectable for tests; production passes global fetch. */
	fetchFn?: typeof fetch;
	/** When set, deliveries are HMAC-signed (see security.ts). */
	webhookSigningSecret?: string;
	/** Mirror delivery into the user's Durable Object (optional). */
	recordInUserState?: (orgId: string, userId: string, event: StoredEvent) => Promise<void>;
}

export interface EventFanoutResult {
	outcome: "published" | "missing";
	delivered: number;
	duplicatesIgnored: number;
	skippedNonMembers: number;
	webhookFailures: number;
	/**
	 * True when at least one webhook POST failed transiently: the
	 * queue consumer must retry the message (the ledger only holds
	 * successes, so redelivery re-POSTs just the failures) and the
	 * outbox row stays unpublished for the relay/DLQ path.
	 */
	retryNeeded: boolean;
}

/**
 * Deliver one event to its company's subscribers. Subscribers are
 * chosen by the STORED event's name, never the queue message's —
 * a mismatched message cannot deliver a payload to the wrong
 * subscribers. Idempotent per subscriber: the event_deliveries
 * ledger is written only after a successful webhook POST (or
 * immediately when there is no webhook), so an at-least-once
 * redelivery re-POSTs failures and ignores successes. A
 * subscriber removed from the company since subscribing is
 * skipped (authority re-checked at delivery time, step 12's
 * rule). Webhooks are POSTed with redirects refused and a
 * five-second timeout; a failing webhook is counted and flags
 * retryNeeded, never fatal to the other subscribers. A stored
 * URL that no longer passes the SSRF checks is a permanent
 * configuration failure: counted, ledgered (retrying cannot fix
 * it), and logged.
 */
export async function processEventMessage(
	exec: QueryExecutor,
	message: EventMessage,
	deps: EventFanoutDeps,
): Promise<EventFanoutResult> {
	const { orgId } = message.envelope;
	const fetchFn = deps.fetchFn ?? fetch;
	const result: EventFanoutResult = {
		outcome: "missing",
		delivered: 0,
		duplicatesIgnored: 0,
		skippedNonMembers: 0,
		webhookFailures: 0,
		retryNeeded: false,
	};

	const loaded = await forTenant(exec, orgId, async (tx) => {
		const events = await tx.query<EventRow>(
			`SELECT event_id, name, payload, created_at, published_at
			 FROM event_outbox WHERE org_id = $1 AND event_id = $2`,
			[orgId, message.eventId],
		);
		if (events.length === 0) return null;
		const event = toStoredEvent(events[0]!);
		const subscribers = await tx.query<{ user_id: string; webhook_url: string | null }>(
			`SELECT user_id, webhook_url FROM event_subscriptions
			 WHERE org_id = $1 AND event_name = $2 ORDER BY user_id`,
			[orgId, event.name],
		);
		return { event, subscribers };
	});
	if (!loaded) return result;
	result.outcome = "published";
	const { event, subscribers } = loaded;

	const alreadyDelivered = async (userId: string): Promise<boolean> =>
		forTenant(exec, orgId, async (tx) => {
			const rows = await tx.query<{ event_id: string }>(
				`SELECT event_id FROM event_deliveries
				 WHERE org_id = $1 AND event_id = $2 AND user_id = $3`,
				[orgId, event.eventId, userId],
			);
			return rows.length > 0;
		});
	const recordDelivery = async (userId: string): Promise<boolean> =>
		forTenant(exec, orgId, async (tx) => {
			const rows = await tx.query<{ event_id: string }>(
				`INSERT INTO event_deliveries (org_id, event_id, user_id)
				 VALUES ($1, $2, $3)
				 ON CONFLICT (org_id, event_id, user_id) DO NOTHING
				 RETURNING event_id`,
				[orgId, event.eventId, userId],
			);
			return rows.length > 0;
		});

	for (const subscriber of subscribers) {
		if (!(await deps.checkMembership(orgId, subscriber.user_id))) {
			result.skippedNonMembers++;
			continue;
		}
		if (await alreadyDelivered(subscriber.user_id)) {
			result.duplicatesIgnored++;
			continue;
		}
		if (subscriber.webhook_url) {
			// Re-validate at delivery time: a URL stored earlier
			// must still pass today's checks.
			if (webhookUrlError(subscriber.webhook_url) !== null) {
				result.webhookFailures++;
				console.error(
					JSON.stringify({
						event: "event_webhook_url_refused",
						orgId,
						eventId: event.eventId,
						userId: subscriber.user_id,
					}),
				);
				await recordDelivery(subscriber.user_id);
				continue;
			}
			let ok = false;
			try {
				const body = JSON.stringify({
					eventId: event.eventId,
					name: event.name,
					timestamp: event.createdAt,
					data: event.payload,
				});
				const headers: Record<string, string> = {
					"Content-Type": "application/json",
				};
				if (deps.webhookSigningSecret) {
					const ts = Math.floor(Date.now() / 1000);
					headers["x-stockroom-timestamp"] = String(ts);
					headers["x-stockroom-signature"] = await signWebhookPayload(
						deps.webhookSigningSecret,
						ts,
						body,
					);
				}
				const response = await fetchFn(subscriber.webhook_url, {
					method: "POST",
					redirect: "manual",
					signal: AbortSignal.timeout(5000),
					headers,
					body,
				});
				ok = response.status >= 200 && response.status < 300;
			} catch {
				ok = false;
			}
			if (!ok) {
				// No ledger row: queue redelivery (and, after the
				// DLQ, the scheduled relay) will POST again.
				result.webhookFailures++;
				result.retryNeeded = true;
				continue;
			}
		}
		if (!(await recordDelivery(subscriber.user_id))) {
			result.duplicatesIgnored++;
			continue;
		}
		result.delivered++;
		if (deps.recordInUserState) {
			await deps.recordInUserState(orgId, subscriber.user_id, event).catch(() => undefined);
		}
	}

	if (!result.retryNeeded) {
		await forTenant(exec, orgId, async (tx) => {
			await tx.query(
				`UPDATE event_outbox SET published_at = COALESCE(published_at, now())
				 WHERE org_id = $1 AND event_id = $2`,
				[orgId, event.eventId],
			);
		});
	}
	return result;
}

/**
 * Publish freshly-written outbox events to the queue. The outbox
 * row is the durable record, so a queue failure here does not
 * lose the event — but it is never silent either: the failure is
 * logged structured (event ids only) and reported in the return
 * value, and the scheduled relay below re-publishes the still-
 * unpublished row. Callers whose main work already committed
 * (create_order) surface this in logs, not as a tool error that
 * would pretend the order did not happen.
 */
export async function publishEvents(
	queue: Queue<EventMessage> | undefined,
	identity: { orgId: string; userId: string; tier: "shared" | "enterprise" },
	events: Array<{ eventId: string; name: EventName }>,
): Promise<{ published: number; failed: number }> {
	if (events.length === 0) return { published: 0, failed: 0 };
	if (!queue) {
		console.error(
			JSON.stringify({
				event: "event_publish_failed",
				orgId: identity.orgId,
				eventIds: events.map((e) => e.eventId),
				reason: "EVENTS_QUEUE binding missing",
			}),
		);
		return { published: 0, failed: events.length };
	}
	const envelope = makeTenantEnvelope(identity);
	try {
		await queue.sendBatch(
			events.map((event) => ({
				body: eventMessage(envelope, identity.tier, event.eventId, event.name),
			})),
		);
		return { published: events.length, failed: 0 };
	} catch (error) {
		console.error(
			JSON.stringify({
				event: "event_publish_failed",
				orgId: identity.orgId,
				eventIds: events.map((e) => e.eventId),
				errorType: error instanceof Error ? error.name : "unknown",
			}),
		);
		return { published: 0, failed: events.length };
	}
}

/**
 * Outbox relay (scheduled/cron): re-publish this company's
 * unpublished events older than `olderThanMinutes` — the recovery
 * path for a failed publish, a crashed consumer, or a DLQ'd
 * message. Safe to run repeatedly: the delivery ledger dedupes
 * successes, and failed webhooks are exactly what needs another
 * attempt. The age guard avoids racing a publish still in flight.
 */
export async function relayUnpublishedEvents(
	exec: QueryExecutor,
	queue: Queue<EventMessage> | undefined,
	identity: { orgId: string; tier: "shared" | "enterprise" },
	options: { olderThanMinutes?: number; limit?: number } = {},
): Promise<{ found: number; published: number; failed: number }> {
	const olderThan = options.olderThanMinutes ?? 10;
	const limit = Math.min(Math.max(options.limit ?? 100, 1), 100);
	const rows = await forTenant(exec, identity.orgId, (tx) =>
		tx.query<{ event_id: string; name: EventName }>(
			`SELECT event_id, name FROM event_outbox
			 WHERE org_id = $1 AND published_at IS NULL
			   AND created_at < now() - ($2::int * interval '1 minute')
			 ORDER BY created_at ASC, event_id ASC
			 LIMIT $3`,
			[identity.orgId, olderThan, limit],
		),
	);
	if (rows.length === 0) return { found: 0, published: 0, failed: 0 };
	const result = await publishEvents(
		queue,
		{ orgId: identity.orgId, userId: "system-relay", tier: identity.tier },
		rows.map((row) => ({ eventId: row.event_id, name: row.name })),
	);
	return { found: rows.length, ...result };
}
