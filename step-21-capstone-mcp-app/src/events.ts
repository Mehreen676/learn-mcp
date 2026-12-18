import { z } from "zod";
import { ToolDataError, forTenant, type QueryExecutor } from "./db/queries";
import { makeTenantEnvelope, type TenantEnvelope } from "./tenant";

/**
 * Step 15: Events (io.modelcontextprotocol/events, Beta).
 *
 * Two business events on the sales server:
 *   order.created            — an order was created (id, total,
 *                              customer name; never full personal
 *                              data, never the whole record).
 *   stock.low                — a product is at/below its reorder
 *                              point (step 21 capstone; emitted in
 *                              the create_purchase_order /
 *                              receive_delivery transaction).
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
 *      outbox row simply stays unpublished — list_recent_events
 *      still returns it, and nothing is lost.
 *   3. Fan-out: the queue consumer loads the event through the
 *      envelope company's scope, finds that company's subscribers
 *      for the event name, re-checks each subscriber is still a
 *      member, records the delivery (the deduplication ledger —
 *      an at-least-once redelivery is ignored), and POSTs to the
 *      subscriber's webhook when they gave one.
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

export const EVENT_NAMES = ["order.created", "sales.threshold_reached", "stock.low"] as const;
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

/** stock.low payload (step 21): product, level and reorder point. */
export interface StockLowPayload {
	productId: string;
	/** Older stored events only; new payloads are ids/numbers only. */
	productName?: string;
	quantityOnHand: number;
	reorderPoint: number;
	suggestedAction: string;
}

export type EventPayload =
	| OrderCreatedPayload
	| ThresholdReachedPayload
	| StockLowPayload;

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
 * list_recent_events / events/poll: the caller's company's events,
 * newest first, optionally only those after a cursor event id.
 * Another company's events are unreachable — org scope + RLS.
 */
export async function listRecentEvents(
	exec: QueryExecutor,
	orgId: string,
	options: { limit?: number; name?: EventName; afterEventId?: string } = {},
): Promise<StoredEvent[]> {
	const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
	return forTenant(exec, orgId, async (tx) => {
		let after: string | null = null;
		if (options.afterEventId) {
			const cursor = await tx.query<{ created_at: string }>(
				`SELECT created_at FROM event_outbox WHERE org_id = $1 AND event_id = $2`,
				[orgId, options.afterEventId],
			);
			after = cursor[0]?.created_at ?? null;
		}
		const rows = await tx.query<EventRow>(
			`SELECT event_id, name, payload, created_at, published_at
			 FROM event_outbox
			 WHERE org_id = $1
			   AND ($2::text IS NULL OR name = $2)
			   AND ($3::timestamptz IS NULL OR created_at > $3::timestamptz)
			 ORDER BY created_at DESC, event_id DESC
			 LIMIT $4`,
			[orgId, options.name ?? null, after, limit],
		);
		return rows.map(toStoredEvent);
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
		const isPrivate =
			a === 10 ||
			a === 127 ||
			a === 0 ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 169 && b === 254) ||
			a >= 224;
		if (isPrivate) return "The webhook URL must not point at a private or reserved IP address.";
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
	/** Mirror delivery into the user's Durable Object (optional). */
	recordInUserState?: (orgId: string, userId: string, event: StoredEvent) => Promise<void>;
}

export interface EventFanoutResult {
	outcome: "published" | "missing";
	delivered: number;
	duplicatesIgnored: number;
	skippedNonMembers: number;
	webhookFailures: number;
}

/**
 * Deliver one event to its company's subscribers. Idempotent:
 * the event_deliveries primary key means a redelivered queue
 * message delivers nothing twice. A subscriber removed from the
 * company since subscribing is skipped (authority re-checked at
 * delivery time, step 12's rule). Webhooks are POSTed with
 * redirects refused; a failing webhook is counted, never fatal
 * to the other subscribers.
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
	};

	const loaded = await forTenant(exec, orgId, async (tx) => {
		const events = await tx.query<EventRow>(
			`SELECT event_id, name, payload, created_at, published_at
			 FROM event_outbox WHERE org_id = $1 AND event_id = $2`,
			[orgId, message.eventId],
		);
		if (events.length === 0) return null;
		const subscribers = await tx.query<{ user_id: string; webhook_url: string | null }>(
			`SELECT user_id, webhook_url FROM event_subscriptions
			 WHERE org_id = $1 AND event_name = $2 ORDER BY user_id`,
			[orgId, message.name],
		);
		return { event: toStoredEvent(events[0]!), subscribers };
	});
	if (!loaded) return result;
	result.outcome = "published";
	const { event, subscribers } = loaded;

	for (const subscriber of subscribers) {
		if (!(await deps.checkMembership(orgId, subscriber.user_id))) {
			result.skippedNonMembers++;
			continue;
		}
		const recorded = await forTenant(exec, orgId, async (tx) => {
			const rows = await tx.query<{ event_id: string }>(
				`INSERT INTO event_deliveries (org_id, event_id, user_id)
				 VALUES ($1, $2, $3)
				 ON CONFLICT (org_id, event_id, user_id) DO NOTHING
				 RETURNING event_id`,
				[orgId, event.eventId, subscriber.user_id],
			);
			return rows.length > 0;
		});
		if (!recorded) {
			result.duplicatesIgnored++;
			continue;
		}
		result.delivered++;
		if (deps.recordInUserState) {
			await deps.recordInUserState(orgId, subscriber.user_id, event).catch(() => undefined);
		}
		if (subscriber.webhook_url) {
			// Re-validate at delivery time: a URL stored earlier
			// must still pass today's checks.
			if (webhookUrlError(subscriber.webhook_url) !== null) {
				result.webhookFailures++;
				continue;
			}
			try {
				const response = await fetchFn(subscriber.webhook_url, {
					method: "POST",
					redirect: "manual",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						eventId: event.eventId,
						name: event.name,
						timestamp: event.createdAt,
						data: event.payload,
					}),
				});
				if (response.status < 200 || response.status >= 300) result.webhookFailures++;
			} catch {
				result.webhookFailures++;
			}
		}
	}

	await forTenant(exec, orgId, async (tx) => {
		await tx.query(
			`UPDATE event_outbox SET published_at = COALESCE(published_at, now())
			 WHERE org_id = $1 AND event_id = $2`,
			[orgId, event.eventId],
		);
	});
	return result;
}

/**
 * Publish freshly-written outbox events to the queue, best-effort:
 * the outbox row is the durable record, so a queue failure here
 * loses nothing (list_recent_events still returns the event).
 */
export async function publishEvents(
	queue: Queue<EventMessage> | undefined,
	identity: { orgId: string; userId: string; tier: "shared" | "enterprise" },
	events: Array<{ eventId: string; name: EventName }>,
): Promise<void> {
	if (!queue || events.length === 0) return;
	const envelope = makeTenantEnvelope(identity);
	await queue
		.sendBatch(
			events.map((event) => ({
				body: eventMessage(envelope, identity.tier, event.eventId, event.name),
			})),
		)
		.catch(() => undefined);
}
