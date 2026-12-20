import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import {
	BUSINESS_SQL,
	ToolDataError,
	answerQuestion,
	compareDesigns,
	createOrder,
	describeSchema,
	getSalesSummary,
	listOrders,
	type QueryExecutor,
} from "../src/db/queries";

/**
 * Business-data tests for Step 07, run in Node against PGlite — a real
 * Postgres engine running in the test process — NOT a mock.
 *
 * The suite applies the exact migration files in db/migrations/ (the
 * same files `npm run db:migrate:neon` applies to a Neon branch) and
 * then calls the exact query functions the MCP tools call, through the
 * same QueryExecutor interface the production Neon executor implements.
 * A wrong SQL statement fails here exactly as it would fail on Neon.
 * The suite runs fully offline: no Neon account, no DATABASE_URL.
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
	for (const file of ["0001_staging_flat_sales.sql", "0002_normalized_3nf.sql", "0003_rls_and_app_role.sql", "0004_tenants_and_company_settings.sql", "0005_pgvector_policies_and_product_descriptions.sql", "0006_company_playbook_settings.sql", "0007_bulk_imports.sql", "0008_sales_reports.sql", "0009_report_task_states.sql", "0010_events.sql", "0011_audit_log.sql",
		// Step 21: create_order decrements stock_levels and writes
		// 'sale' movements, so the inventory migration is part of
		// the schema these tests run against.
		"0013_inventory.sql"]) {
		await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
	}
	exec = {
		async query<Row extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
			const result = await db.query(sql, params as unknown[]);
			return result.rows as Row[];
		},
		// One PGlite connection, used sequentially: BEGIN…COMMIT around
		// the callback, ROLLBACK on error — the same contract the
		// production pg executor implements on one Client.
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

describe("describe_schema", () => {
	it("returns the five 3NF tables plus the tenants registry, company_settings, step 08's policy tables and step 21's inventory tables, each keyed by (org_id, …)", async () => {
		const tables = await describeSchema(exec);
		const byName = new Map(tables.map((t) => [t.table, t]));
		expect([...byName.keys()].sort()).toEqual([
			"audit_log",
			"categories",
			"company_settings",
			"customers",
			"event_deliveries",
			"event_outbox",
			"event_subscriptions",
			"import_rows",
			"imports",
			"order_items",
			"orders",
			"policy_documents",
			"policy_passages",
			"products",
			"purchase_order_items",
			"purchase_orders",
			"reports",
			"stock_levels",
			"stock_movements",
			"suppliers",
			"tenants",
		]);
		for (const table of tables) {
			expect(table.primaryKey[0]).toBe("org_id");
		}
		expect(byName.get("customers")!.primaryKey).toEqual(["org_id", "customer_id"]);
		expect(byName.get("order_items")!.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
	});

	it("shows the foreign keys that link the tables", async () => {
		const tables = await describeSchema(exec);
		const byName = new Map(tables.map((t) => [t.table, t]));
		const orderFks = byName.get("orders")!.foreignKeys;
		expect(orderFks.some((fk) => fk.column === "customer_id" && fk.references.startsWith("customers("))).toBe(true);
		const itemFks = byName.get("order_items")!.foreignKeys;
		expect(itemFks.some((fk) => fk.column === "order_id" && fk.references.startsWith("orders("))).toBe(true);
		expect(itemFks.some((fk) => fk.column === "product_id" && fk.references.startsWith("products("))).toBe(true);
		// products -> categories is the 3NF move: category is not a column
		// of products' own facts, it is a link to the categories table.
		const productColumns = byName.get("products")!.columns.map((c) => c.name);
		expect(productColumns).toContain("category_id");
		expect(productColumns).not.toContain("category_name");
	});
});

describe("answer_business_question for company A", () => {
	it("monthly_revenue covers all 12 months of 2025 with the seeded totals", async () => {
		const rows = await answerQuestion(exec, ORG_A, "monthly_revenue");
		expect(rows).toHaveLength(12);
		expect(rows[0]).toMatchObject({ month: "2025-01", revenue: 52200 });
		expect(rows[8]).toMatchObject({ month: "2025-09", revenue: 72400 });
		const total = rows.reduce((sum, row) => sum + (row.revenue as number), 0);
		expect(total).toBe(351160);
	});

	it("top_products ranks Desi Ghee 1kg first by revenue", async () => {
		const rows = await answerQuestion(exec, ORG_A, "top_products");
		expect(rows[0]).toMatchObject({ product: "Desi Ghee 1kg", revenue: 111000 });
		expect(rows[1]).toMatchObject({ product: "Basmati Rice 5kg", revenue: 98900 });
	});

	it("best_customers ranks Hyderabad Traders first and gives Karachi Foods ONE city", async () => {
		const rows = await answerQuestion(exec, ORG_A, "best_customers");
		expect(rows[0]).toMatchObject({ customer: "Hyderabad Traders", revenue: 135000 });
		const karachi = rows.filter((row) => row.customer === "Karachi Foods");
		// In the flat table Karachi Foods appears with two cities; the
		// normalized answer has exactly one row, with the one city.
		expect(karachi).toHaveLength(1);
		expect(karachi[0]).toMatchObject({ city: "Karachi", revenue: 104800 });
	});

	it("revenue_by_category totals match the year's revenue", async () => {
		const rows = await answerQuestion(exec, ORG_A, "revenue_by_category");
		const byCategory = new Map(rows.map((row) => [row.category as string, row.revenue as number]));
		expect(byCategory.get("Grains")).toBe(133460);
		expect(byCategory.get("Dairy")).toBe(111000);
		expect([...byCategory.values()].reduce((a, b) => a + b, 0)).toBe(351160);
	});

	it("average_order_value is computed over company A's 75 orders", async () => {
		const rows = await answerQuestion(exec, ORG_A, "average_order_value");
		expect(rows).toHaveLength(1);
		expect(rows[0]!.orders).toBe(75);
		expect(rows[0]!.revenue).toBe(351160);
		expect(rows[0]!.average_order_value).toBeCloseTo(351160 / 75, 2);
	});

	it("customers_by_city lists each of company A's four cities once", async () => {
		const rows = await answerQuestion(exec, ORG_A, "customers_by_city");
		expect(rows).toHaveLength(4);
		expect(rows.every((row) => row.customers === 1)).toBe(true);
	});
});

describe("tenant isolation", () => {
	it("company B's questions return only company B's data", async () => {
		const monthly = await answerQuestion(exec, ORG_B, "monthly_revenue");
		const totalB = monthly.reduce((sum, row) => sum + (row.revenue as number), 0);
		expect(totalB).toBe(79510);

		const best = await answerQuestion(exec, ORG_B, "best_customers");
		const names = best.map((row) => row.customer as string);
		expect(names).toContain("Quetta Stores");
		expect(names).not.toContain("Karachi Foods");
		expect(names).not.toContain("Hyderabad Traders");

		const cities = await answerQuestion(exec, ORG_B, "customers_by_city");
		expect(cities.map((row) => row.city).sort()).toEqual(["Peshawar", "Quetta"]);
	});

	it("company A's answers never mention company B's customers", async () => {
		const best = await answerQuestion(exec, ORG_A, "best_customers");
		const names = best.map((row) => row.customer as string);
		expect(names).not.toContain("Quetta Stores");
		expect(names).not.toContain("Peshawar Foods");
	});

	it("an unknown company gets empty answers, not somebody else's data", async () => {
		const rows = await answerQuestion(exec, "org-does-not-exist", "monthly_revenue");
		expect(rows).toHaveLength(0);
	});
});

describe("compare_designs", () => {
	it("demonstrates the flat table's anomalies for company A", async () => {
		const comparison = await compareDesigns(exec, ORG_A, "monthly_revenue");
		const joined = comparison.anomalies.join("\n");
		// Update anomaly: Karachi Foods has two cities in the flat table.
		expect(joined).toContain("Karachi Foods");
		expect(joined).toContain("2 different cities");
		// Inconsistent fact: Basmati Rice 5kg has two prices in the flat table.
		expect(joined).toContain("Basmati Rice 5kg");
		expect(joined).toContain("different prices");
		// 1NF violation: a cell holding several products.
		expect(joined).toContain("1NF violation");
		// Totals drift: flat 348260 vs normalized 351160.
		expect(joined).toContain("348260");
		expect(joined).toContain("351160");
		expect(comparison.normalizedRows).toHaveLength(12);
	});

	it("flat best_customers splits Karachi Foods into two rows; normalized does not", async () => {
		const comparison = await compareDesigns(exec, ORG_A, "best_customers");
		const flatKarachi = comparison.flatRows.filter((row) => row.customer === "Karachi Foods");
		const normalizedKarachi = comparison.normalizedRows.filter(
			(row) => row.customer === "Karachi Foods",
		);
		expect(flatKarachi.length).toBeGreaterThanOrEqual(2);
		expect(normalizedKarachi).toHaveLength(1);
	});

	it("company B's comparison shows its own anomaly and not company A's", async () => {
		const comparison = await compareDesigns(exec, ORG_B, "monthly_revenue");
		const joined = comparison.anomalies.join("\n");
		expect(joined).toContain("Quetta Stores");
		expect(joined).not.toContain("Karachi Foods");
	});
});

// --- Step 07: production data tools -------------------------------------------

async function idOf(table: string, column: string, org: string, name: string): Promise<string> {
	const rows = await exec.query<Record<string, string>>(
		`SELECT ${column} AS id FROM ${table} WHERE org_id = $1 AND name = $2`,
		[org, name],
	);
	return rows[0]!.id;
}

describe("list_orders", () => {
	it("pages through all of company A's orders with no duplicates or gaps", async () => {
		const seen: string[] = [];
		let cursor: string | undefined;
		let pages = 0;
		do {
			const page = await listOrders(exec, ORG_A, { limit: 10, cursor });
			pages++;
			expect(page.orders.length).toBeLessThanOrEqual(10);
			seen.push(...page.orders.map((o) => o.order_id));
			cursor = page.nextCursor ?? undefined;
			expect(pages).toBeLessThan(20);
		} while (cursor);
		expect(seen).toHaveLength(75);
		expect(new Set(seen).size).toBe(75);
	});

	it("returns newest orders first", async () => {
		const page = await listOrders(exec, ORG_A, { limit: 10 });
		const dates = page.orders.map((o) => o.order_date);
		expect(dates).toEqual([...dates].sort().reverse());
		expect(dates[0]!.startsWith("2025-12")).toBe(true);
	});

	it("respects the date-range and customer filters", async () => {
		const january = await listOrders(exec, ORG_A, {
			limit: 50, fromDate: "2025-01-01", toDate: "2025-01-31",
		});
		const monthly = await answerQuestion(exec, ORG_A, "monthly_revenue");
		expect(january.orders).toHaveLength(monthly[0]!.orders as number);
		expect(january.orders.every((o) => o.order_date.startsWith("2025-01"))).toBe(true);

		const karachiId = await idOf("customers", "customer_id", ORG_A, "Karachi Foods");
		const karachi = await listOrders(exec, ORG_A, { limit: 50, customerId: karachiId });
		expect(karachi.orders.length).toBeGreaterThan(0);
		expect(karachi.orders.every((o) => o.customer_id === karachiId)).toBe(true);
	});

	it("customer filter returns that customer's own totals and monthly revenue", async () => {
		// Regression (ChatGPT eval 4): the model presented whole-company
		// monthly totals as Karachi Foods' pattern. The server now
		// returns the customer's own numbers with the filtered list.
		const karachiId = await idOf("customers", "customer_id", ORG_A, "Karachi Foods");
		const karachi = await listOrders(exec, ORG_A, { limit: 5, customerId: karachiId });
		const byCustomer = await getSalesSummary(exec, ORG_A, "customer");
		const row = byCustomer.rows.find((r) => r.label === "Karachi Foods")!;
		expect(karachi.filteredTotals).toEqual({ orders: row.orders, revenue: 104800 });
		expect(karachi.customerMonthly).not.toBeNull();
		expect(karachi.customerMonthly!.reduce((s, m) => s + m.revenue, 0)).toBe(104800);
		// Exact seeded pattern for Karachi Foods only. March IS 50200:
		// every March order in the seed belongs to Karachi Foods, so
		// that month coincidentally equals the whole-company March
		// total — the other months prove the scoping (the company has
		// orders in all 12 months, Karachi Foods in only these five).
		expect(karachi.customerMonthly).toEqual([
			{ month: "2025-03", orders: 7, revenue: 50200 },
			{ month: "2025-06", orders: 1, revenue: 3200 },
			{ month: "2025-07", orders: 6, revenue: 34800 },
			{ month: "2025-09", orders: 1, revenue: 5800 },
			{ month: "2025-11", orders: 6, revenue: 10800 },
		]);
		const all = await listOrders(exec, ORG_A, { limit: 5 });
		expect(all.filteredTotals).toEqual({ orders: 75, revenue: 351160 });
		expect(all.customerMonthly).toBeNull();
	});

	it("respects the product filter and rejects a bad cursor", async () => {
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const page = await listOrders(exec, ORG_A, { limit: 50, productId: riceId });
		expect(page.orders.length).toBeGreaterThan(0);
		await expect(listOrders(exec, ORG_A, { limit: 5, cursor: "not-a-cursor" })).rejects.toBeInstanceOf(ToolDataError);
	});

	it("company B pages only its own 25 orders", async () => {
		const page = await listOrders(exec, ORG_B, { limit: 50 });
		expect(page.orders).toHaveLength(25);
		expect(page.nextCursor).toBeNull();
	});
});

describe("get_sales_summary", () => {
	it("by month matches company A's seeded totals", async () => {
		const summary = await getSalesSummary(exec, ORG_A, "month");
		expect(summary.rows).toHaveLength(12);
		expect(summary.totals).toMatchObject({ orders: 75, revenue: 351160 });
		expect(summary.rows[0]).toMatchObject({ key: "2025-01", revenue: 52200 });
	});

	it("by product and by customer match the seeded totals", async () => {
		const byProduct = await getSalesSummary(exec, ORG_A, "product");
		expect(byProduct.rows[0]).toMatchObject({ label: "Desi Ghee 1kg", revenue: 111000 });
		expect(byProduct.totals.revenue).toBe(351160);
		// Regression: totals.orders counts each order once even when
		// its lines span several products (summing per-product orders
		// double-counted multi-line orders).
		expect(byProduct.totals.orders).toBe(75);

		const byCustomer = await getSalesSummary(exec, ORG_A, "customer");
		expect(byCustomer.rows[0]).toMatchObject({ label: "Hyderabad Traders", revenue: 135000 });
		expect(byCustomer.totals).toMatchObject({ orders: 75, revenue: 351160 });

		const b = await getSalesSummary(exec, ORG_B, "customer");
		expect(b.totals.revenue).toBe(79510);
		expect(b.rows.map((r) => r.label)).not.toContain("Karachi Foods");
	});

	it("a trailing-months period filters instead of silently returning all time", async () => {
		// Seeded orders are in 2025; a 1-month window ending today
		// (2026+) must not return the all-time totals.
		const recent = await getSalesSummary(exec, ORG_A, "month", { months: 1 });
		expect(recent.totals.orders).toBeLessThan(75);
		await expect(getSalesSummary(exec, ORG_A, "month", { months: 0 })).rejects.toThrow(
			/whole number of months/,
		);
	});
});

describe("create_order", () => {
	it("writes the order and its items atomically, priced from the catalog", async () => {
		const customerId = await idOf("customers", "customer_id", ORG_A, "Karachi Foods");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const oilId = await idOf("products", "product_id", ORG_A, "Cooking Oil 3L");
		const created = await createOrder(exec, ORG_A, {
			customerId,
			orderDate: "2025-12-20",
			items: [
				{ productId: riceId, quantity: 2 },
				{ productId: oilId, quantity: 1 },
			],
		});
		expect(created).toMatchObject({ customerName: "Karachi Foods", items: 2, total: 2 * 1450 + 980 });
		const items = await exec.query<{ quantity: number; unit_price: string }>(
			"SELECT quantity, unit_price FROM order_items WHERE org_id = $1 AND order_id = $2 ORDER BY product_id",
			[ORG_A, created.orderId],
		);
		expect(items).toHaveLength(2);
		const summary = await getSalesSummary(exec, ORG_A, "month");
		expect(summary.totals.orders).toBe(76);
		expect(summary.totals.revenue).toBe(351160 + 3880);
	});

	it("another company's customer fails and leaves NO partial rows", async () => {
		const bCustomer = await idOf("customers", "customer_id", ORG_B, "Quetta Stores");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		const before = await exec.query<{ n: number }>(
			"SELECT (SELECT COUNT(*) FROM orders WHERE org_id = $1)::int AS n", [ORG_A],
		);
		await expect(
			createOrder(exec, ORG_A, { customerId: bCustomer, items: [{ productId: riceId, quantity: 1 }] }),
		).rejects.toThrow("Customer not found");
		const after = await exec.query<{ n: number }>(
			"SELECT (SELECT COUNT(*) FROM orders WHERE org_id = $1)::int AS n", [ORG_A],
		);
		expect(after[0]!.n).toBe(before[0]!.n);
	});

	it("another company's product fails mid-order and rolls back fully", async () => {
		const customerId = await idOf("customers", "customer_id", ORG_A, "Lahore Mart");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		// An unknown product id (which is also exactly what another
		// company's private product would look like — "not found" is
		// identical either way): the first item is valid, the second is
		// not, and NOTHING may remain written.
		const badId = "prod-does-not-exist";
		const counts = async () => {
			const rows = await exec.query<{ orders: number; items: number }>(
				`SELECT (SELECT COUNT(*) FROM orders WHERE org_id = $1)::int AS orders,
					(SELECT COUNT(*) FROM order_items WHERE org_id = $1)::int AS items`,
				[ORG_A],
			);
			return rows[0]!;
		};
		const before = await counts();
		await expect(
			createOrder(exec, ORG_A, {
				customerId,
				items: [
					{ productId: riceId, quantity: 1 },
					{ productId: badId, quantity: 1 },
				],
			}),
		).rejects.toThrow("Product not found");
		expect(await counts()).toEqual(before);
	});

	it("rejects duplicate products and bad quantities before writing", async () => {
		const customerId = await idOf("customers", "customer_id", ORG_A, "Lahore Mart");
		const riceId = await idOf("products", "product_id", ORG_A, "Basmati Rice 5kg");
		await expect(
			createOrder(exec, ORG_A, {
				customerId,
				items: [
					{ productId: riceId, quantity: 1 },
					{ productId: riceId, quantity: 2 },
				],
			}),
		).rejects.toThrow("appears twice");
		await expect(
			createOrder(exec, ORG_A, { customerId, items: [{ productId: riceId, quantity: 0 }] }),
		).rejects.toThrow("between 1 and 1000");
	});
});

describe("row-level security (data matrix, lesson 19.12)", () => {
	const TABLES = ["customers", "audit_log",
			"categories", "products", "orders", "order_items"] as const;

	async function countAsApp(tenant: string | null, table: string): Promise<number> {
		await pg.query("BEGIN");
		try {
			await pg.query("SET LOCAL ROLE stockroom_app");
			if (tenant) {
				await pg.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
			}
			// Deliberately NO org_id filter: RLS alone must do the hiding.
			const result = await pg.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`);
			await pg.query("COMMIT");
			return result.rows[0]!.n;
		} catch (error) {
			await pg.query("ROLLBACK").catch(() => undefined);
			throw error;
		}
	}

	it("the connector role has no BYPASSRLS, is not a superuser, and holds only the grants the tools need", async () => {
		const roles = await pg.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
			"SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'stockroom_app'",
		);
		expect(roles.rows).toHaveLength(1);
		expect(roles.rows[0]).toMatchObject({ rolbypassrls: false, rolsuper: false });

		const priv = async (table: string, privilege: string) => {
			const rows = await pg.query<{ ok: boolean }>(
				"SELECT has_table_privilege('stockroom_app', $1, $2) AS ok",
				[table, privilege],
			);
			return rows.rows[0]!.ok;
		};
		for (const table of TABLES) {
			expect(await priv(table, "SELECT")).toBe(true);
			expect(await priv(table, "UPDATE")).toBe(false);
			expect(await priv(table, "DELETE")).toBe(false);
			expect(await priv(table, "TRUNCATE")).toBe(false);
		}
		expect(await priv("orders", "INSERT")).toBe(true);
		expect(await priv("order_items", "INSERT")).toBe(true);
		expect(await priv("customers", "INSERT")).toBe(false);
	});

	it("every business table is RLS-enabled and FORCED, with a policy", async () => {
		const rows = await pg.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
			`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
			 WHERE relname = ANY($1) ORDER BY relname`,
			[[...TABLES]],
		);
		expect(rows.rows).toHaveLength(TABLES.length);
		for (const row of rows.rows) {
			expect(row.relrowsecurity).toBe(true);
			expect(row.relforcerowsecurity).toBe(true);
		}
		const policies = await pg.query<{ n: number }>(
			"SELECT COUNT(*)::int AS n FROM pg_policies WHERE tablename = ANY($1)",
			[[...TABLES]],
		);
		expect(policies.rows[0]!.n).toBe(TABLES.length);
	});

	it("as the app role, each company sees exactly its own rows in every table — with no org filter in the query", async () => {
		for (const table of TABLES) {
			const truth = async (org: string) => {
				const rows = await pg.query<{ n: number }>(
					`SELECT COUNT(*)::int AS n FROM ${table} WHERE org_id = $1`,
					[org],
				);
				return rows.rows[0]!.n;
			};
			expect(await countAsApp(ORG_A, table)).toBe(await truth(ORG_A));
			expect(await countAsApp(ORG_B, table)).toBe(await truth(ORG_B));
			// Failing closed: no company set → no rows at all.
			expect(await countAsApp(null, table)).toBe(0);
		}
	});

	it("WITH CHECK refuses a write for another company, as the app role", async () => {
		await pg.query("BEGIN");
		await pg.query("SET LOCAL ROLE stockroom_app");
		await pg.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
		await expect(
			pg.query(
				"INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'ord-hack', $2, DATE '2025-01-01')",
				[ORG_B, "cust-whatever"],
			),
		).rejects.toThrow();
		await pg.query("ROLLBACK");
	});

	it("the app role cannot create schema objects", async () => {
		await pg.query("SET ROLE stockroom_app");
		try {
			await expect(pg.query("CREATE TABLE rls_escape (id int)")).rejects.toThrow();
		} finally {
			await pg.query("RESET ROLE");
		}
	});
});

describe("the query check (the bug the data matrix cannot catch)", () => {
	it("every fixed business SQL statement carries an org_id filter", () => {
		// Planted bug #3 in the step's story: a tool query with no org_id
		// in its WHERE clause. RLS still hides the other company's rows,
		// so the data matrix above passes — only this check of the
		// queries themselves catches it.
		expect(BUSINESS_SQL.length).toBeGreaterThanOrEqual(20);
		for (const sql of BUSINESS_SQL) {
			expect(sql).toContain("org_id");
		}
	});
});
