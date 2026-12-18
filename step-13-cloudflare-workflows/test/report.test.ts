import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/queries";
import {
	computeReportSummary,
	createReportRow,
	getReport,
	markReportFailed,
	publishReport,
	readOrdersPage,
	saveReportSummary,
} from "../src/report";

/**
 * Step 13 sales-report tests, in Node against PGlite with the real
 * migrations — the same functions each Workflow step calls. The
 * authority re-check is injected, standing in for the D1 member
 * lookup the Workflow passes.
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";
const STARTER = "user-starter";
const ADMIN = "user-admin";

let exec: QueryExecutor;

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
}, 60_000);

async function buildReport(reportId: string): Promise<void> {
	await createReportRow(exec, ORG_A, STARTER, reportId, 2025);
	let cursor: string | null = null;
	let ordersRead = 0;
	for (let page = 0; page < 10; page++) {
		const result = await readOrdersPage(exec, ORG_A, 2025, cursor, 30);
		ordersRead += result.orders;
		cursor = result.nextCursor;
		if (!cursor) break;
	}
	const summary = await computeReportSummary(exec, ORG_A, 2025, ordersRead);
	await saveReportSummary(exec, ORG_A, reportId, summary);
}

describe("report steps", () => {
	it("reads the year in pages and computes the seeded 2025 totals", async () => {
		await buildReport("run-totals");
		const report = await getReport(exec, ORG_A, "run-totals");
		expect(report.status).toBe("waiting_approval");
		expect(report.summary?.ordersRead).toBe(75);
		expect(report.summary?.totals).toEqual({ orders: 75, quantity: 334, revenue: 351160 });
		expect(report.summary?.byMonth).toHaveLength(12);
		expect(report.summary?.byMonth[8]).toMatchObject({ label: "2025-09", revenue: 72400 });
		expect(report.summary?.byCustomer[0]).toMatchObject({
			label: "Hyderabad Traders",
			revenue: 135000,
		});
	});

	it("createReportRow is idempotent under a retried first step", async () => {
		await createReportRow(exec, ORG_A, STARTER, "run-totals", 2025);
		const rows = await exec.query<{ n: number }>(
			"SELECT COUNT(*)::int AS n FROM reports WHERE org_id = $1 AND report_id = $2",
			[ORG_A, "run-totals"],
		);
		expect(rows[0]!.n).toBe(1);
	});
});

describe("publishReport authority at run time", () => {
	const roles =
		(map: Record<string, string | null>) =>
		async (_orgId: string, userId: string) =>
			map[userId] ?? null;

	it("publishes when the approver is still admin and the starter still a member", async () => {
		await buildReport("run-publish");
		const outcome = await publishReport(exec, ORG_A, "run-publish", ADMIN, {
			memberRole: roles({ [ADMIN]: "admin", [STARTER]: "member" }),
		});
		expect(outcome.outcome).toBe("published");
		const report = await getReport(exec, ORG_A, "run-publish");
		expect(report.status).toBe("published");
		expect(report.approvedBy).toBe(ADMIN);
		// A retried publish step is a no-op success.
		const again = await publishReport(exec, ORG_A, "run-publish", ADMIN, {
			memberRole: roles({}),
		});
		expect(again.outcome).toBe("already-published");
	});

	it("refuses when the approver was demoted between approval and publish", async () => {
		await buildReport("run-demoted");
		const outcome = await publishReport(exec, ORG_A, "run-demoted", ADMIN, {
			memberRole: roles({ [ADMIN]: "member", [STARTER]: "member" }),
		});
		expect(outcome.outcome).toBe("refused");
		const report = await getReport(exec, ORG_A, "run-demoted");
		expect(report.status).toBe("refused");
		expect(report.refusalReason).toMatch(/no longer an admin/);
	});

	it("refuses when the starter was removed from the company", async () => {
		await buildReport("run-removed");
		const outcome = await publishReport(exec, ORG_A, "run-removed", ADMIN, {
			memberRole: roles({ [ADMIN]: "admin", [STARTER]: null }),
		});
		expect(outcome.outcome).toBe("refused");
		const report = await getReport(exec, ORG_A, "run-removed");
		expect(report.refusalReason).toMatch(/no longer a member/);
	});
});

describe("tenant isolation", () => {
	it("another company's run id answers exactly like a missing one", async () => {
		await expect(getReport(exec, ORG_B, "run-totals")).rejects.toThrow(
			/Report run not found in your company/,
		);
		await expect(getReport(exec, ORG_B, "run-missing")).rejects.toThrow(
			/Report run not found in your company/,
		);
	});
});

describe("markReportFailed", () => {
	it("marks a running report failed with a reason, never overwriting published", async () => {
		await createReportRow(exec, ORG_A, STARTER, "run-failed", 2025);
		await markReportFailed(exec, ORG_A, "run-failed", "Failed: retries ran out.");
		const failed = await getReport(exec, ORG_A, "run-failed");
		expect(failed.status).toBe("failed");
		expect(failed.refusalReason).toMatch(/retries ran out/);

		await markReportFailed(exec, ORG_A, "run-publish", "Failed: too late.");
		const published = await getReport(exec, ORG_A, "run-publish");
		expect(published.status).toBe("published");
	});
});
