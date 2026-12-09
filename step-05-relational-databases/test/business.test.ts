import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import {
	answerQuestion,
	compareDesigns,
	describeSchema,
	type QueryExecutor,
} from "../src/db/queries";

/**
 * Business-data tests for Step 05, run in Node against PGlite — a real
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

beforeAll(async () => {
	const db = new PGlite();
	const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
	for (const file of ["0001_staging_flat_sales.sql", "0002_normalized_3nf.sql"]) {
		await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
	}
	exec = {
		async query<Row extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
			const result = await db.query(sql, params as unknown[]);
			return result.rows as Row[];
		},
	};
}, 60_000);

describe("describe_schema", () => {
	it("returns the five 3NF tables, each keyed by (org_id, …)", async () => {
		const tables = await describeSchema(exec);
		const byName = new Map(tables.map((t) => [t.table, t]));
		expect([...byName.keys()].sort()).toEqual([
			"categories",
			"customers",
			"order_items",
			"orders",
			"products",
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
