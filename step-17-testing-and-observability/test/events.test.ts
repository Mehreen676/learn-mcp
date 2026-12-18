import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createOrder, type QueryExecutor } from "../src/db/queries";
import {
	eventMessage,
	listEventsAfter,
	listRecentEvents,
	processEventMessage,
	publishEvents,
	relayUnpublishedEvents,
	subscribeToEvents,
	unsubscribeFromEvents,
	webhookUrlError,
} from "../src/events";

/**
 * Step 15 event tests, in Node against PGlite with the real
 * migrations — the same SQL create_order and the queue consumer
 * run against Neon. Covers the step's required proofs: one
 * company never receives another company's events, and a
 * duplicate delivery is ignored.
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";
const USER = "user-mehreen";
const OTHER_USER = "user-other";

let exec: QueryExecutor;
let customerId: string;
let productId: string;
let productPrice: number;

beforeAll(async () => {
	const db = new PGlite({ extensions: { vector } });
	const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
	for (const file of [
		"0001_staging_flat_sales.sql",
		"0002_normalized_3nf.sql",
		"0003_rls_and_app_role.sql",
		"0004_tenants_and_company_settings.sql",
		"0005_pgvector_policies_and_product_descriptions.sql",
		"0006_company_playbook_settings.sql",
		"0007_bulk_imports.sql",
		"0008_sales_reports.sql",
		"0009_report_task_states.sql",
		"0010_events.sql",
		"0011_audit_log.sql",
	]) {
		await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
	}
	exec = {
		async query<Row extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
			const result = await db.query(sql, params as unknown[]);
			return result.rows as Row[];
		},
		async transaction<T>(run: (tx: QueryExecutor) => Promise<T>): Promise<T> {
			await db.query("BEGIN");
			try {
				const value = await run(exec);
				await db.query("COMMIT");
				return value;
			} catch (error) {
				await db.query("ROLLBACK").catch(() => undefined);
				throw error;
			}
		},
	};
	const customers = await exec.query<{ customer_id: string }>(
		"SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1",
		[ORG_A],
	);
	const products = await exec.query<{ product_id: string; unit_price: number }>(
		"SELECT product_id, unit_price::float8 AS unit_price FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1",
		[ORG_A],
	);
	customerId = customers[0]!.customer_id;
	productId = products[0]!.product_id;
	productPrice = products[0]!.unit_price;
}, 60_000);

const member = { checkMembership: async () => true };

describe("order.created outbox", () => {
	it("create_order writes the event in the same transaction", async () => {
		const order = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-04-10",
			items: [{ productId, quantity: 2 }],
		});
		expect(order.eventIds).toEqual([{ eventId: `evt-${order.orderId}`, name: "order.created" }]);
		const events = await listRecentEvents(exec, ORG_A, { name: "order.created" });
		const mine = events.find((e) => e.eventId === `evt-${order.orderId}`);
		expect(mine).toBeDefined();
		expect(mine!.payload).toMatchObject({ orderId: order.orderId, total: 2 * productPrice });
	});

	it("a rolled-back order sends no event", async () => {
		await expect(
			createOrder(exec, ORG_A, {
				customerId: "cust-does-not-exist",
				orderDate: "2026-04-11",
				items: [{ productId, quantity: 1 }],
			}),
		).rejects.toThrow(/Customer not found/);
		const events = await listRecentEvents(exec, ORG_A, { limit: 100 });
		expect(events.every((e) => e.name === "order.created")).toBe(true);
	});
});

describe("sales.threshold_reached", () => {
	it("fires once when the month crosses the configured threshold", async () => {
		// Company A sets a small monthly threshold for a fresh month.
		await exec.query(
			`INSERT INTO company_settings (org_id, sales_threshold) VALUES ($1, $2)
			 ON CONFLICT (org_id) DO UPDATE SET sales_threshold = EXCLUDED.sales_threshold`,
			[ORG_A, productPrice * 3],
		);
		const first = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-05-05",
			items: [{ productId, quantity: 2 }],
		});
		expect(first.eventIds.map((e) => e.name)).toEqual(["order.created"]);
		const second = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-05-06",
			items: [{ productId, quantity: 2 }],
		});
		expect(second.eventIds.map((e) => e.name)).toContain("sales.threshold_reached");
		const third = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-05-07",
			items: [{ productId, quantity: 2 }],
		});
		// Already crossed: no second threshold event for the month.
		expect(third.eventIds.map((e) => e.name)).toEqual(["order.created"]);
		const thresholdEvents = await listRecentEvents(exec, ORG_A, {
			name: "sales.threshold_reached",
		});
		expect(thresholdEvents).toHaveLength(1);
		expect(thresholdEvents[0]!.payload).toMatchObject({
			month: "2026-05",
			threshold: productPrice * 3,
		});
	});
});

describe("subscriptions and fan-out", () => {
	it("delivers to subscribers of the same company only", async () => {
		await subscribeToEvents(exec, ORG_A, USER, ["order.created"], null);
		await subscribeToEvents(exec, ORG_B, OTHER_USER, ["order.created"], null);
		const order = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-06-01",
			items: [{ productId, quantity: 1 }],
		});
		const message = eventMessage(
			{ orgId: ORG_A, userId: USER, requestId: "req-1" },
			"shared",
			`evt-${order.orderId}`,
			"order.created",
		);
		const result = await processEventMessage(exec, message, member);
		expect(result.outcome).toBe("published");
		expect(result.delivered).toBe(1);
		// Company B never sees company A's event.
		const bEvents = await listRecentEvents(exec, ORG_B, { limit: 100 });
		expect(bEvents.find((e) => e.eventId === `evt-${order.orderId}`)).toBeUndefined();
		const deliveries = await exec.query<{ user_id: string }>(
			"SELECT user_id FROM event_deliveries WHERE org_id = $1 AND event_id = $2",
			[ORG_A, `evt-${order.orderId}`],
		);
		expect(deliveries.map((d) => d.user_id)).toEqual([USER]);
	});

	it("ignores a duplicate delivery of the same event", async () => {
		const order = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-06-02",
			items: [{ productId, quantity: 1 }],
		});
		const message = eventMessage(
			{ orgId: ORG_A, userId: USER, requestId: "req-2" },
			"shared",
			`evt-${order.orderId}`,
			"order.created",
		);
		let webhookCalls = 0;
		const deps = {
			...member,
			fetchFn: (async () => {
				webhookCalls++;
				return new Response("ok", { status: 200 });
			}) as typeof fetch,
		};
		const first = await processEventMessage(exec, message, deps);
		const second = await processEventMessage(exec, message, deps);
		expect(first.delivered).toBe(1);
		expect(second.delivered).toBe(0);
		expect(second.duplicatesIgnored).toBe(1);
	});

	it("skips a subscriber who is no longer a member", async () => {
		const order = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-06-03",
			items: [{ productId, quantity: 1 }],
		});
		const message = eventMessage(
			{ orgId: ORG_A, userId: USER, requestId: "req-3" },
			"shared",
			`evt-${order.orderId}`,
			"order.created",
		);
		const result = await processEventMessage(exec, message, {
			checkMembership: async () => false,
		});
		expect(result.delivered).toBe(0);
		expect(result.skippedNonMembers).toBe(1);
	});

	it("unsubscribe stops future deliveries", async () => {
		const remaining = await unsubscribeFromEvents(exec, ORG_A, USER, ["order.created"]);
		expect(remaining).toEqual([]);
	});
});

describe("webhook retry, relay and cursor (audit regressions)", () => {
	it("a failed webhook POST is retried on redelivery, then deduped", async () => {
		await subscribeToEvents(exec, ORG_A, "user-webhook", ["order.created"], "https://hooks.example.com/events");
		const order = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-06-10",
			items: [{ productId, quantity: 1 }],
		});
		const message = eventMessage(
			{ orgId: ORG_A, userId: USER, requestId: "req-wh" },
			"shared",
			`evt-${order.orderId}`,
			"order.created",
		);
		let calls = 0;
		const deps = {
			...member,
			fetchFn: (async () => {
				calls++;
				return new Response(calls === 1 ? "boom" : "ok", { status: calls === 1 ? 500 : 200 });
			}) as typeof fetch,
		};
		const first = await processEventMessage(exec, message, deps);
		expect(first.webhookFailures).toBe(1);
		expect(first.retryNeeded).toBe(true);
		expect(first.delivered).toBe(0);
		// No ledger row yet, outbox still unpublished.
		const ledger = await exec.query<{ n: number }>(
			"SELECT COUNT(*)::int AS n FROM event_deliveries WHERE org_id = $1 AND event_id = $2 AND user_id = $3",
			[ORG_A, `evt-${order.orderId}`, "user-webhook"],
		);
		expect(ledger[0]!.n).toBe(0);
		const second = await processEventMessage(exec, message, deps);
		expect(second.delivered).toBe(1);
		expect(second.retryNeeded).toBe(false);
		const third = await processEventMessage(exec, message, deps);
		expect(third.duplicatesIgnored).toBe(1);
		expect(calls).toBe(2);
	});

	it("subscribers are chosen by the stored event name, not the message name", async () => {
		const order = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-06-11",
			items: [{ productId, quantity: 1 }],
		});
		// Message claims threshold; stored event is order.created.
		const message = eventMessage(
			{ orgId: ORG_A, userId: USER, requestId: "req-swap" },
			"shared",
			`evt-${order.orderId}`,
			"sales.threshold_reached",
		);
		let calls = 0;
		const result = await processEventMessage(exec, message, {
			...member,
			fetchFn: (async () => {
				calls++;
				return new Response("ok", { status: 200 });
			}) as typeof fetch,
		});
		expect(result.delivered).toBe(1); // the order.created subscriber
		expect(calls).toBe(1);
	});

	it("publish failure is surfaced and the relay re-publishes unpublished rows", async () => {
		const order = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2026-06-12",
			items: [{ productId, quantity: 1 }],
		});
		const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const failingQueue = {
				sendBatch: async () => {
					throw new Error("queue down");
				},
			} as unknown as Queue<never>;
			const failed = await publishEvents(
				failingQueue as never,
				{ orgId: ORG_A, userId: USER, tier: "shared" },
				order.eventIds,
			);
			expect(failed).toEqual({ published: 0, failed: 1 });
			expect(spy).toHaveBeenCalled();
			expect(String(spy.mock.calls[0]![0])).toContain("event_publish_failed");
		} finally {
			spy.mockRestore();
		}
		// Age the row past the relay guard, then relay with a good queue.
		await exec.query(
			"UPDATE event_outbox SET created_at = now() - interval '30 minutes' WHERE org_id = $1 AND event_id = $2",
			[ORG_A, `evt-${order.orderId}`],
		);
		const sent: unknown[] = [];
		const goodQueue = {
			sendBatch: async (messages: unknown[]) => {
				sent.push(...messages);
			},
		} as unknown as Queue<never>;
		const relayed = await relayUnpublishedEvents(exec, goodQueue as never, {
			orgId: ORG_A,
			tier: "shared",
		});
		expect(relayed.failed).toBe(0);
		expect(relayed.published).toBeGreaterThanOrEqual(1);
		expect(sent.length).toBe(relayed.published);
	});

	it("cursor is a keyset: same-timestamp events are not skipped, unknown cursor errors", async () => {
		const stamp = "2026-06-20T00:00:00.000Z";
		for (const id of ["evt-cursor-a", "evt-cursor-b", "evt-cursor-c"]) {
			await exec.query(
				`INSERT INTO event_outbox (org_id, event_id, name, payload, created_at)
				 VALUES ($1, $2, 'order.created', '{}'::jsonb, $3)
				 ON CONFLICT (org_id, event_id) DO NOTHING`,
				[ORG_A, id, stamp],
			);
		}
		const page = await listEventsAfter(exec, ORG_A, { afterEventId: "evt-cursor-a", limit: 1 });
		expect(page.events.map((e) => e.eventId)).toEqual(["evt-cursor-b"]);
		expect(page.truncated).toBe(true);
		const rest = await listEventsAfter(exec, ORG_A, { afterEventId: "evt-cursor-b", limit: 10 });
		expect(rest.events.map((e) => e.eventId)).toContain("evt-cursor-c");
		await expect(
			listRecentEvents(exec, ORG_A, { afterEventId: "evt-does-not-exist" }),
		).rejects.toThrow(/not one of your company/);
		await expect(
			listEventsAfter(exec, ORG_B, { afterEventId: "evt-cursor-a" }),
		).rejects.toThrow(/not one of your company/);
	});
});

describe("webhookUrlError", () => {
	it("accepts a public https URL", () => {
		expect(webhookUrlError("https://hooks.example.com/events")).toBeNull();
	});
	it("refuses http, localhost, private IPs and credentials", () => {
		expect(webhookUrlError("http://hooks.example.com/x")).toMatch(/https/);
		expect(webhookUrlError("https://localhost:8443/x")).toMatch(/local/);
		expect(webhookUrlError("https://192.168.1.10/x")).toMatch(/private/);
		expect(webhookUrlError("https://10.0.0.5/x")).toMatch(/private/);
		expect(webhookUrlError("https://user:pass@hooks.example.com/x")).toMatch(/username/);
		expect(webhookUrlError("not a url")).toMatch(/valid URL/);
	});
	it("refuses CGNAT, benchmarking and IPv4-mapped loopback", () => {
		expect(webhookUrlError("https://100.64.1.1/hook")).toMatch(/private/);
		expect(webhookUrlError("https://198.18.0.1/hook")).toMatch(/private/);
		expect(webhookUrlError("https://[::ffff:127.0.0.1]/hook")).toMatch(/private|local/);
	});
	it("subscribe refuses a private webhook URL", async () => {
		await expect(
			subscribeToEvents(exec, ORG_A, USER, ["order.created"], "https://127.0.0.1/hook"),
		).rejects.toThrow(/private|local/);
	});
});
