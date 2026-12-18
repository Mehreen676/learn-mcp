import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/queries";
import {
	cancelReportIfStarterRemoved,
	computeReportSummary,
	createReportRow,
	markReportCancelled,
	markReportFailed,
	getReport,
	saveReportSummary,
	setReportStatus,
	type ReportRecord,
} from "../src/report";
import { parseConfirmation, reportToTask } from "../src/tasks";

/**
 * Step 14 MCP Tasks tests: the mapping from a report row to the
 * Tasks lifecycle, the confirmation parser, and the database states
 * behind tasks/get + tasks/cancel (PGlite, real migrations). The
 * tasks/* handlers in src/index.ts are thin wrappers over these:
 * org-scoped getReport first (another company's taskId refused),
 * then reportToTask / parseConfirmation / setReportStatus.
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";
const STARTER = "user-starter";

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
		"0009_report_task_states.sql",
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

function record(overrides: Partial<ReportRecord>): ReportRecord {
	return {
		reportId: "task-1",
		year: 2025,
		endYear: 2025,
		status: "running",
		summary: null,
		approvedBy: null,
		refusalReason: null,
		startedBy: STARTER,
		...overrides,
	};
}

describe("reportToTask lifecycle mapping", () => {
	it("running and waiting_approval map to working with a progress message", () => {
		expect(reportToTask(record({ status: "running" }), "running").status).toBe("working");
		const waiting = reportToTask(record({ status: "waiting_approval" }), "waiting");
		expect(waiting.status).toBe("working");
		expect(waiting.statusMessage).toMatch(/approve_report/);
	});

	it("waiting_confirmation maps to input_required with an elicitation form", () => {
		const task = reportToTask(
			record({ status: "waiting_confirmation", year: 2024, endYear: 2025 }),
			"waiting",
		);
		expect(task.status).toBe("input_required");
		expect(task.inputRequests).toHaveProperty("confirm");
		const confirm = task.inputRequests!.confirm as {
			method: string;
			params: { requestedSchema: { properties: Record<string, unknown> } };
		};
		expect(confirm.method).toBe("elicitation/create");
		expect(confirm.params.requestedSchema.properties).toHaveProperty("confirmed");
	});

	it("published maps to completed with the report as the result", async () => {
		const summary = await computeReportSummary(exec, ORG_A, 2025, 75);
		const task = reportToTask(record({ status: "published", summary }), "complete");
		expect(task.status).toBe("completed");
		const structured = task.result!.structuredContent as {
			summary: { totals: { revenue: number } };
		};
		expect(structured.summary.totals.revenue).toBe(351160);
	});

	it("refused maps to failed with an error; cancelled stays cancelled", () => {
		const refused = reportToTask(
			record({ status: "refused", refusalReason: "Refused: not confirmed." }),
			"complete",
		);
		expect(refused.status).toBe("failed");
		expect(refused.error?.message).toMatch(/not confirmed/);
		expect(reportToTask(record({ status: "cancelled" }), "terminated").status).toBe(
			"cancelled",
		);
	});
});

describe("parseConfirmation", () => {
	it("accepts the elicitation accept shape and a plain boolean", () => {
		expect(
			parseConfirmation({ confirm: { action: "accept", content: { confirmed: true } } }),
		).toBe(true);
		expect(parseConfirmation({ confirm: true })).toBe(true);
	});

	it("fails closed on decline, cancel, and anything unexpected", () => {
		expect(
			parseConfirmation({ confirm: { action: "decline", content: { confirmed: true } } }),
		).toBe(false);
		expect(
			parseConfirmation({ confirm: { action: "accept", content: { confirmed: false } } }),
		).toBe(false);
		expect(parseConfirmation({})).toBe(false);
		expect(parseConfirmation(undefined)).toBe(false);
		expect(parseConfirmation("yes")).toBe(false);
	});
});

describe("task states in the database", () => {
	it("a multi-year report waits for confirmation, then runs, then can be cancelled", async () => {
		await createReportRow(exec, ORG_A, STARTER, "task-multi", 2024, 2025);
		await setReportStatus(exec, ORG_A, "task-multi", "waiting_confirmation");
		let report = await getReport(exec, ORG_A, "task-multi");
		expect(report.endYear).toBe(2025);
		expect(reportToTask(report, "waiting").status).toBe("input_required");

		await setReportStatus(exec, ORG_A, "task-multi", "running");
		await setReportStatus(exec, ORG_A, "task-multi", "cancelled");
		report = await getReport(exec, ORG_A, "task-multi");
		expect(reportToTask(report, "terminated").status).toBe("cancelled");
	});

	it("cancelling never overwrites a published report", async () => {
		await createReportRow(exec, ORG_A, STARTER, "task-done", 2025, 2025);
		const summary = await computeReportSummary(exec, ORG_A, 2025, 75);
		await saveReportSummary(exec, ORG_A, "task-done", summary);
		await exec.query(
			"UPDATE reports SET status = 'published' WHERE org_id = $1 AND report_id = $2",
			[ORG_A, "task-done"],
		);
		await setReportStatus(exec, ORG_A, "task-done", "cancelled");
		const report = await getReport(exec, ORG_A, "task-done");
		expect(report.status).toBe("published");
	});

	it("another company's task id is refused exactly like a missing one", async () => {
		await expect(getReport(exec, ORG_B, "task-multi")).rejects.toThrow(
			/Report run not found in your company/,
		);
		await expect(getReport(exec, ORG_B, "task-missing")).rejects.toThrow(
			/Report run not found in your company/,
		);
	});
});

describe("authority re-check while input_required", () => {
	it("a starter removed during waiting_confirmation ends the task cancelled, not failed", async () => {
		await createReportRow(exec, ORG_A, STARTER, "task-removed-starter", 2024, 2025);
		await setReportStatus(exec, ORG_A, "task-removed-starter", "waiting_confirmation");
		const waiting = await getReport(exec, ORG_A, "task-removed-starter");
		expect(reportToTask(waiting, "waiting").status).toBe("input_required");

		const cancelled = await cancelReportIfStarterRemoved(exec, ORG_A, waiting, {
			memberRole: async () => null,
		});
		expect(cancelled).toBe(true);
		const report = await getReport(exec, ORG_A, "task-removed-starter");
		expect(report.status).toBe("cancelled");
		const task = reportToTask(report, "terminated");
		expect(task.status).toBe("cancelled");
		expect(task.statusMessage).toMatch(/no longer a member/);
		expect(task.error).toBeUndefined();
	});

	it("a starter who is still a member (even demoted to member) keeps waiting", async () => {
		await createReportRow(exec, ORG_A, STARTER, "task-demoted-starter", 2024, 2025);
		await setReportStatus(exec, ORG_A, "task-demoted-starter", "waiting_confirmation");
		const waiting = await getReport(exec, ORG_A, "task-demoted-starter");
		const cancelled = await cancelReportIfStarterRemoved(exec, ORG_A, waiting, {
			memberRole: async () => "member",
		});
		expect(cancelled).toBe(false);
		expect((await getReport(exec, ORG_A, "task-demoted-starter")).status).toBe(
			"waiting_confirmation",
		);
	});

	it("decline/timeout cancellation and failure marking keep their reasons and states", async () => {
		await createReportRow(exec, ORG_A, STARTER, "task-declined", 2024, 2025);
		await setReportStatus(exec, ORG_A, "task-declined", "waiting_confirmation");
		await markReportCancelled(
			exec,
			ORG_A,
			"task-declined",
			"Cancelled: the large report was not confirmed within 24 hours, so it was not run.",
		);
		const declined = await getReport(exec, ORG_A, "task-declined");
		expect(reportToTask(declined, "complete").status).toBe("cancelled");
		expect(reportToTask(declined, "complete").statusMessage).toMatch(/not confirmed/);

		await createReportRow(exec, ORG_A, STARTER, "task-failed", 2025, 2025);
		await markReportFailed(exec, ORG_A, "task-failed", "Failed: retries ran out.");
		const failed = await getReport(exec, ORG_A, "task-failed");
		expect(failed.status).toBe("failed");
		expect(reportToTask(failed, "errored").status).toBe("failed");
		// A cancelled task is not overwritten by a later failure mark.
		await markReportFailed(exec, ORG_A, "task-declined", "Failed: too late.");
		expect((await getReport(exec, ORG_A, "task-declined")).status).toBe("cancelled");
	});
});
