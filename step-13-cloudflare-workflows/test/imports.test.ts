import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/queries";
import {
	chunkImportRows,
	createImport,
	getImportStatus,
	markImportQueueingFailed,
	parseImportCsv,
	processDeadLetterBatch,
	processImportBatch,
	type ImportMessage,
} from "../src/imports";

/**
 * Step 12 bulk-import tests, in Node against PGlite (a real Postgres
 * engine) with the real migrations — the same SQL the queue consumer
 * runs against Neon. The membership re-check is injected, standing
 * in for the D1 member-table lookup the Worker passes.
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";
const USER = "user-mehreen";

let exec: QueryExecutor;
let customerId: string;
let productId: string;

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
	const products = await exec.query<{ product_id: string }>(
		"SELECT product_id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1",
		[ORG_A],
	);
	customerId = customers[0]!.customer_id;
	productId = products[0]!.product_id;
}, 60_000);

function message(importId: string, csv: string, orgId = ORG_A): ImportMessage {
	return {
		envelope: { orgId, userId: USER, requestId: "req-test" },
		tier: "shared",
		importId,
		rows: parseImportCsv(csv),
	};
}

const member = { checkMembership: async () => true };
const removed = { checkMembership: async () => false };

describe("parseImportCsv", () => {
	it("parses rows with 1-based row numbers", () => {
		const rows = parseImportCsv(
			`order_date,customer_id,product_id,quantity\n2026-01-05,${customerId},${productId},2\n2026-01-06,${customerId},${productId},3`,
		);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({ rowNumber: 1, quantity: "2" });
		expect(rows[1]!.rowNumber).toBe(2);
	});

	it("refuses a header with a company column — the file never chooses the company", () => {
		expect(() =>
			parseImportCsv("order_date,company,customer_id,product_id,quantity\n2026-01-05,org-demo-b,c,p,1"),
		).toThrow(/header must be exactly/);
	});

	it("refuses an empty CSV and a header with no rows", () => {
		expect(() => parseImportCsv("")).toThrow(/empty/);
		expect(() => parseImportCsv("order_date,customer_id,product_id,quantity")).toThrow(/no data rows/);
	});

	it("chunks into batches of 50", () => {
		const rows = parseImportCsv(
			"order_date,customer_id,product_id,quantity\n" +
				Array.from({ length: 120 }, () => `2026-01-05,${customerId},${productId},1`).join("\n"),
		);
		expect(chunkImportRows(rows).map((b) => b.length)).toEqual([50, 50, 20]);
	});
});

describe("processImportBatch", () => {
	it("imports good rows, records bad rows with reasons, and reports status", async () => {
		const csv = [
			"order_date,customer_id,product_id,quantity",
			`2026-02-01,${customerId},${productId},2`,
			`2026-02-02,cust-does-not-exist,${productId},1`,
			`not-a-date,${customerId},${productId},1`,
			`2026-02-03,${customerId},${productId},0`,
		].join("\n");
		const importId = await createImport(exec, ORG_A, USER, 4);
		const result = await processImportBatch(exec, message(importId, csv), member);
		expect(result).toMatchObject({ outcome: "processed", rowsDone: 1, rowsFailed: 3 });

		const status = await getImportStatus(exec, ORG_A, importId);
		expect(status.status).toBe("finished");
		expect(status.rowsDone).toBe(1);
		expect(status.rowsFailed).toBe(3);
		expect(status.failures.map((f) => f.rowNumber)).toEqual([2, 3, 4]);
		expect(status.failures[0]!.reason).toMatch(/not found in your company/);
	});

	it("is idempotent: delivering the same batch twice creates no duplicate orders", async () => {
		const csv = `order_date,customer_id,product_id,quantity\n2026-03-01,${customerId},${productId},5`;
		const importId = await createImport(exec, ORG_A, USER, 1);
		const msg = message(importId, csv);
		await processImportBatch(exec, msg, member);
		const second = await processImportBatch(exec, msg, member);
		expect(second).toMatchObject({ outcome: "processed", rowsDone: 0, rowsFailed: 0 });

		const orders = await exec.query<{ n: number }>(
			"SELECT COUNT(*)::int AS n FROM orders WHERE org_id = $1 AND order_id = $2",
			[ORG_A, `imp-${importId}-1`],
		);
		expect(orders[0]!.n).toBe(1);
		const status = await getImportStatus(exec, ORG_A, importId);
		expect(status).toMatchObject({ status: "finished", rowsDone: 1, rowsFailed: 0 });
	});

	it("refuses remaining rows when the starter was removed mid-import", async () => {
		const csv = `order_date,customer_id,product_id,quantity\n2026-04-01,${customerId},${productId},1`;
		const importId = await createImport(exec, ORG_A, USER, 1);
		const result = await processImportBatch(exec, message(importId, csv), removed);
		expect(result.outcome).toBe("refused");

		const status = await getImportStatus(exec, ORG_A, importId);
		expect(status.status).toBe("refused");
		expect(status.refusalReason).toMatch(/no longer a member/);
		const orders = await exec.query<{ n: number }>(
			"SELECT COUNT(*)::int AS n FROM orders WHERE org_id = $1 AND order_id = $2",
			[ORG_A, `imp-${importId}-1`],
		);
		expect(orders[0]!.n).toBe(0);
	});

	it("acks an unknown import without writing (forged or stale envelope)", async () => {
		const csv = `order_date,customer_id,product_id,quantity\n2026-05-01,${customerId},${productId},1`;
		const result = await processImportBatch(exec, message("imp-nope", csv), member);
		expect(result.outcome).toBe("unknown-import");
	});

	it("dead-letter handling marks rows failed so the import finishes", async () => {
		const csv = `order_date,customer_id,product_id,quantity\n2026-06-01,${customerId},${productId},1`;
		const importId = await createImport(exec, ORG_A, USER, 1);
		await processDeadLetterBatch(exec, message(importId, csv));
		const status = await getImportStatus(exec, ORG_A, importId);
		expect(status).toMatchObject({ status: "finished", rowsDone: 0, rowsFailed: 1 });
		expect(status.failures[0]!.reason).toMatch(/dead-letter/);
	});
});

describe("tenant isolation", () => {
	it("another company's import id answers exactly like a missing one", async () => {
		const importId = await createImport(exec, ORG_A, USER, 1);
		await expect(getImportStatus(exec, ORG_B, importId)).rejects.toThrow(
			/Import not found in your company/,
		);
		await expect(getImportStatus(exec, ORG_B, "imp-missing")).rejects.toThrow(
			/Import not found in your company/,
		);
	});

	it("a batch stamped for company B cannot write into company A's import", async () => {
		const csv = `order_date,customer_id,product_id,quantity\n2026-07-01,${customerId},${productId},1`;
		const importId = await createImport(exec, ORG_A, USER, 1);
		const result = await processImportBatch(exec, message(importId, csv, ORG_B), member);
		expect(result.outcome).toBe("unknown-import");
		const status = await getImportStatus(exec, ORG_A, importId);
		expect(status.rowsDone).toBe(0);
		expect(status.rowsPending).toBe(1);
	});
});

describe("queueing failure compensation", () => {
	it("marks the import refused with every row failed, and a late batch writes nothing", async () => {
		const csv = `order_date,customer_id,product_id,quantity\n2026-08-01,${customerId},${productId},1`;
		const importId = await createImport(exec, ORG_A, USER, 1);
		await markImportQueueingFailed(
			exec,
			ORG_A,
			importId,
			parseImportCsv(csv),
			"Refused: the import could not be queued, so no rows were written. Try the import again.",
		);
		const status = await getImportStatus(exec, ORG_A, importId);
		expect(status.status).toBe("refused");
		expect(status.rowsFailed).toBe(1);
		expect(status.rowsPending).toBe(0);
		// A batch that somehow was queued finds its row already
		// recorded and creates no order.
		const late = await processImportBatch(exec, message(importId, csv), member);
		expect(late.rowsDone).toBe(0);
		const orders = await exec.query<{ n: number }>(
			"SELECT COUNT(*)::int AS n FROM orders WHERE org_id = $1 AND order_id = $2",
			[ORG_A, `imp-${importId}-1`],
		);
		expect(orders[0]!.n).toBe(0);
	});
});
