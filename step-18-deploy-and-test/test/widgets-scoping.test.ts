import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import {
	ToolDataError,
	createOrder,
	getSalesSummary,
	listOrders,
	type QueryExecutor,
} from "../src/db/queries";

/**
 * Step 10 widget scoping tests, in Node against PGlite — the same
 * step-08 wiring as test/business.test.ts (the real migrations, the
 * exact query functions the MCP tools call, fully offline).
 *
 * The three widgets render whatever their tool hands them, and the
 * OrderForm submits through the same create_order tool. So the
 * tenant guarantee for the UI is exactly the guarantee of these
 * handlers: a company A session's list_orders page and
 * get_sales_summary contain ONLY company A data, and the create path
 * the form drives rejects another company's customer and invalid
 * quantities the same way the plain tool call does. If any of these
 * failed, the widget would faithfully render a leak.
 *
 * Demo companies from the seed: org-demo-a (75 orders) and
 * org-demo-b (25 orders), with disjoint customer names.
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";

let exec: QueryExecutor;

beforeAll(async () => {
	const db = new PGlite({ extensions: { vector } });
	const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
	for (const file of ["0001_staging_flat_sales.sql", "0002_normalized_3nf.sql", "0003_rls_and_app_role.sql", "0004_tenants_and_company_settings.sql", "0005_pgvector_policies_and_product_descriptions.sql", "0006_company_playbook_settings.sql", "0010_events.sql", "0011_audit_log.sql"]) {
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

async function allOrders(orgId: string) {
	const orders = [];
	let cursor: string | undefined;
	do {
		const page = await listOrders(exec, orgId, { limit: 50, cursor });
		orders.push(...page.orders);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return orders;
}

async function idOf(table: string, column: string, orgId: string, name: string): Promise<string> {
	const rows = await exec.query<{ id: string }>(
		`SELECT ${column} AS id FROM ${table} WHERE org_id = $1 AND name = $2`,
		[orgId, name],
	);
	expect(rows).toHaveLength(1);
	return rows[0].id;
}

describe("widget-linked tools keep tenant scoping (what the widgets render)", () => {
	it("the OrdersTable data for company A contains only company A orders", async () => {
		const aOrders = await allOrders(ORG_A);
		const bOrders = await allOrders(ORG_B);
		expect(aOrders.length).toBe(75);
		expect(bOrders.length).toBe(25);
		const bCustomers = new Set(bOrders.map((order) => order.customer_name));
		// No order a company A widget could render belongs to company B.
		expect(aOrders.every((order) => !bCustomers.has(order.customer_name))).toBe(true);
		const aIds = new Set(aOrders.map((order) => order.order_id));
		expect(bOrders.every((order) => !aIds.has(order.order_id))).toBe(true);
	});

	it("the SalesChart data for company A totals only company A sales", async () => {
		const a = await getSalesSummary(exec, ORG_A, "customer");
		const b = await getSalesSummary(exec, ORG_B, "customer");
		expect(a.totals.orders).toBe(75);
		expect(b.totals.orders).toBe(25);
		const bLabels = new Set(b.rows.map((row) => row.label));
		expect(a.rows.every((row) => !bLabels.has(row.label))).toBe(true);
	});

	it("the OrderForm's create path rejects company B's customer for company A, and writes nothing", async () => {
		const bCustomer = await idOf("customers", "customer_id", ORG_B, "Quetta Stores");
		const aProduct = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		await expect(
			createOrder(exec, ORG_A, { customerId: bCustomer, items: [{ productId: aProduct, quantity: 1 }] }),
		).rejects.toBeInstanceOf(ToolDataError);
		expect((await allOrders(ORG_A)).length).toBe(75);
	});

	it("the OrderForm's create path rejects an invalid quantity the same way as a direct call", async () => {
		const aCustomer = await idOf("customers", "customer_id", ORG_A, "Karachi Foods");
		const aProduct = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		await expect(
			createOrder(exec, ORG_A, { customerId: aCustomer, items: [{ productId: aProduct, quantity: 0 }] }),
		).rejects.toBeInstanceOf(ToolDataError);
		expect((await allOrders(ORG_A)).length).toBe(75);
	});
});
