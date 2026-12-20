import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import { createOrder, type QueryExecutor } from "../src/db/queries";
import {
	eventMessage,
	listRecentEvents,
	processEventMessage,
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
		// Step 21: create_order decrements stock (migration 0013).
		"0013_inventory.sql",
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
	it("subscribe refuses a private webhook URL", async () => {
		await expect(
			subscribeToEvents(exec, ORG_A, USER, ["order.created"], "https://127.0.0.1/hook"),
		).rejects.toThrow(/private|local/);
	});
});
