import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import {
	RATE_LIMIT_MAX_CALLS,
	submitDraftOrder,
	type AddToDraftInput,
	type DraftOrder,
	type DraftStore,
	type RateLimitResult,
} from "../src/draft";
import { getSalesSummary, type QueryExecutor } from "../src/db/queries";

/**
 * Step 11 draft-submit tests, run in Node against PGlite — a real
 * Postgres engine running in the test process — NOT a mock.
 *
 * The submit flow (src/draft.ts: submitDraftOrder) is the part of
 * step 11 that touches Neon, so it is tested here against the exact
 * migration files and the exact create_order logic the tools use.
 * The Durable Object itself cannot run in Node, so the draft store
 * here is a small in-memory stand-in with the SAME contract as the
 * production DurableObjectDraftStore (same interface, same merge and
 * rate-limit behaviour, minus the object). The object — its naming,
 * isolation, atomic counter and alarm — is proven in the Workers
 * runtime in test/durable-objects.test.ts.
 *
 * Demo companies from the seed: org-demo-a (4 customers, 75 orders)
 * and org-demo-b (2 customers, 25 orders).
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";

let exec: QueryExecutor;
let pg: PGlite;

beforeAll(async () => {
	const db = new PGlite({ extensions: { vector } });
	pg = db;
	const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
	for (const file of ["0001_staging_flat_sales.sql", "0002_normalized_3nf.sql", "0003_rls_and_app_role.sql", "0004_tenants_and_company_settings.sql", "0005_pgvector_policies_and_product_descriptions.sql", "0006_company_playbook_settings.sql"]) {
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
}, 60_000);

async function idOf(table: string, column: string, org: string, name: string): Promise<string> {
	const rows = await exec.query<Record<string, string>>(
		`SELECT ${column} AS id FROM ${table} WHERE org_id = $1 AND name = $2`,
		[org, name],
	);
	return rows[0]!.id;
}

/**
 * The in-memory stand-in for the UserState object: the same
 * DraftStore contract the production store implements — same merge
 * rule (a repeated product adds to its quantity), same limits, same
 * fixed-window rate count — so the submit flow is exercised exactly
 * as the tools exercise it, minus the Workers runtime.
 */
class InMemoryDraftStore implements DraftStore {
	private draft: DraftOrder | null = null;
	private windowStart = 0;
	private count = 0;

	async getDraft(): Promise<DraftOrder | null> {
		return this.draft;
	}

	async addToDraft(input: AddToDraftInput): Promise<DraftOrder> {
		if (!this.draft) {
			if (!input.customerId) {
				throw new Error("A draft needs a customer first.");
			}
			this.draft = { customerId: input.customerId, orderDate: input.orderDate ?? null, items: [] };
		} else if (input.customerId && input.customerId !== this.draft.customerId) {
			throw new Error("This draft is already for a different customer.");
		}
		const line = this.draft.items.find((item) => item.productId === input.productId);
		if (line) {
			line.quantity += input.quantity;
		} else {
			this.draft.items.push({ productId: input.productId, quantity: input.quantity });
		}
		return this.draft;
	}

	async clearDraft(): Promise<void> {
		this.draft = null;
	}

	// Atomic claim, same contract as the Durable Object: the read and
	// the delete happen together with no await between them, so a
	// second concurrent submit sees an empty draft.
	async takeDraft(): Promise<DraftOrder | null> {
		const draft = this.draft;
		this.draft = null;
		return draft;
	}

	async restoreDraft(draft: DraftOrder): Promise<boolean> {
		if (this.draft) return false;
		this.draft = draft;
		return true;
	}

	async checkRateLimit(nowMs: number = Date.now()): Promise<RateLimitResult> {
		if (nowMs - this.windowStart >= 60_000) {
			this.windowStart = nowMs;
			this.count = 0;
		}
		if (this.count >= RATE_LIMIT_MAX_CALLS) {
			return { allowed: false, retryAfterMs: this.windowStart + 60_000 - nowMs, remaining: 0 };
		}
		this.count += 1;
		return { allowed: true, retryAfterMs: 0, remaining: RATE_LIMIT_MAX_CALLS - this.count };
	}
}

async function orderCount(org: string): Promise<number> {
	const rows = await exec.query<{ n: number }>(
		"SELECT COUNT(*)::int AS n FROM orders WHERE org_id = $1",
		[org],
	);
	return rows[0]!.n;
}

describe("submit_draft end to end", () => {
	it("creates the order in Neon and clears the draft — only after the order is saved", async () => {
		const customerId = await idOf("customers", "customer_id", ORG_A, "Karachi Foods");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const oilId = await idOf("products", "product_id", ORG_A, "Cooking Oil 3L");
		const store = new InMemoryDraftStore();
		await store.addToDraft({ customerId, orderDate: "2025-12-20", productId: riceId, quantity: 2 });
		await store.addToDraft({ productId: oilId, quantity: 1 });
		// Same product again: the draft merges it, so the order has two lines, not three.
		await store.addToDraft({ productId: riceId, quantity: 1 });

		const before = await orderCount(ORG_A);
		const created = await submitDraftOrder(exec, ORG_A, store);
		expect(created).toMatchObject({ customerName: "Karachi Foods", items: 2, total: 3 * 1450 + 980 });
		expect(created.orderDate).toBe("2025-12-20");
		expect(await orderCount(ORG_A)).toBe(before + 1);
		// The order is saved — and only now is the draft gone.
		expect(await store.getDraft()).toBeNull();
		// Company B got nothing from company A's draft.
		expect(await orderCount(ORG_B)).toBe(25);
		const summary = await getSalesSummary(exec, ORG_A, "month");
		expect(summary.totals.orders).toBe(before + 1);
	});

	it("an empty draft is refused", async () => {
		const store = new InMemoryDraftStore();
		await expect(submitDraftOrder(exec, ORG_A, store)).rejects.toThrow("empty");
	});

	it("an unknown customer fails and the draft is KEPT, with no partial rows", async () => {
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const store = new InMemoryDraftStore();
		await store.addToDraft({ customerId: "cust-does-not-exist", productId: riceId, quantity: 1 });
		const before = await orderCount(ORG_A);
		await expect(submitDraftOrder(exec, ORG_A, store)).rejects.toThrow("Customer not found");
		expect(await orderCount(ORG_A)).toBe(before);
		// The draft survived the failure: the user can fix the
		// customer id and submit again instead of rebuilding it.
		expect((await store.getDraft())?.customerId).toBe("cust-does-not-exist");
	});

	it("another company's customer fails and the draft is KEPT, with no partial rows", async () => {
		const bCustomer = await idOf("customers", "customer_id", ORG_B, "Quetta Stores");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const store = new InMemoryDraftStore();
		await store.addToDraft({ customerId: bCustomer, productId: riceId, quantity: 1 });
		const beforeA = await orderCount(ORG_A);
		const beforeB = await orderCount(ORG_B);
		// "Not found" is identical for a missing id and another
		// company's id, so the draft cannot be used to probe them.
		await expect(submitDraftOrder(exec, ORG_A, store)).rejects.toThrow("Customer not found");
		expect(await orderCount(ORG_A)).toBe(beforeA);
		expect(await orderCount(ORG_B)).toBe(beforeB);
		expect((await store.getDraft())?.customerId).toBe(bCustomer);
	});

	it("an unknown product fails mid-order and the draft is KEPT, with no partial rows", async () => {
		const customerId = await idOf("customers", "customer_id", ORG_A, "Lahore Mart");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const store = new InMemoryDraftStore();
		await store.addToDraft({ customerId, productId: riceId, quantity: 1 });
		await store.addToDraft({ productId: "prod-does-not-exist", quantity: 1 });
		const before = await orderCount(ORG_A);
		await expect(submitDraftOrder(exec, ORG_A, store)).rejects.toThrow("Product not found");
		expect(await orderCount(ORG_A)).toBe(before);
		expect((await store.getDraft())?.items).toHaveLength(2);
	});

	it("a submitted draft cannot be submitted twice", async () => {
		const customerId = await idOf("customers", "customer_id", ORG_A, "Karachi Foods");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const store = new InMemoryDraftStore();
		await store.addToDraft({ customerId, productId: riceId, quantity: 1 });
		const created = await submitDraftOrder(exec, ORG_A, store);
		expect(created.orderId).toMatch(/^ord-/);
		// The first submit cleared the draft, so the second has nothing to submit.
		await expect(submitDraftOrder(exec, ORG_A, store)).rejects.toThrow("empty");
	});
});

describe("concurrent submit_draft", () => {
	it("two simultaneous submits create exactly one order", async () => {
		const customerId = await idOf("customers", "customer_id", ORG_A, "Karachi Foods");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const store = new InMemoryDraftStore();
		await store.addToDraft({ customerId, productId: riceId, quantity: 1 });
		const before = await orderCount(ORG_A);
		const results = await Promise.allSettled([
			submitDraftOrder(exec, ORG_A, store),
			submitDraftOrder(exec, ORG_A, store),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const rejected = results.filter((r) => r.status === "rejected");
		expect(rejected).toHaveLength(1);
		expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/empty/);
		expect(await orderCount(ORG_A)).toBe(before + 1);
		expect(await store.getDraft()).toBeNull();
	});
});
