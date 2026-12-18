import type { ReportRecord } from "./report";

/**
 * Step 14: the MCP Tasks extension face of the step 13 Workflow.
 *
 * Tasks (io.modelcontextprotocol/tasks) is the standard way for a
 * client to start long work, poll it with tasks/get, answer it with
 * tasks/update when it needs input, and cancel it with tasks/cancel.
 * Here every task IS one generate_sales_report Workflow instance:
 * the taskId is the Workflow instance id (and the reports row id),
 * so any copy of this stateless Worker can answer for it, and the
 * step 13 tools (start_sales_report / get_report_status /
 * approve_report) stay as the fallback for clients without Tasks.
 *
 * The installed MCP SDK (v2) carries the Tasks wire types but no
 * Tasks runtime, so src/index.ts registers the tasks/* methods by
 * hand with the low-level setRequestHandler; the shapes below
 * follow the extension schema (CreateTaskResult / DetailedTask).
 *
 * Ownership: every tasks/* handler first loads the report through
 * the caller's org scope — another company's taskId answers exactly
 * like a missing one, so a guessed id reveals nothing.
 */

export type TaskStatus =
	| "working"
	| "input_required"
	| "completed"
	| "failed"
	| "cancelled";

export interface TaskView {
	taskId: string;
	status: TaskStatus;
	statusMessage: string;
	createdAt: string;
	lastUpdatedAt: string;
	ttlMs: number | null;
	pollIntervalMs: number;
	inputRequests?: Record<string, unknown>;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
}

const POLL_INTERVAL_MS = 3000;

function baseTask(report: ReportRecord, now: Date): Omit<TaskView, "status" | "statusMessage"> {
	return {
		taskId: report.reportId,
		createdAt: now.toISOString(),
		lastUpdatedAt: now.toISOString(),
		ttlMs: null,
		pollIntervalMs: POLL_INTERVAL_MS,
	};
}

function yearRange(report: ReportRecord): string {
	return report.endYear && report.endYear !== report.year
		? `${report.year}-${report.endYear}`
		: `${report.year}`;
}

/** Map a report row (+ Workflow status) to the Tasks lifecycle. */
export function reportToTask(
	report: ReportRecord,
	workflowStatus: string | null,
	now: Date = new Date(),
): TaskView {
	const base = baseTask(report, now);
	switch (report.status) {
		case "waiting_confirmation":
			return {
				...base,
				status: "input_required",
				statusMessage:
					`This report covers more than a year (${yearRange(report)}). ` +
					"Confirm to run it, or cancel the task.",
				inputRequests: {
					confirm: {
						method: "elicitation/create",
						params: {
							mode: "form",
							message:
								`Generate the ${yearRange(report)} sales report? ` +
								"It covers more than a year of orders and may take a while.",
							requestedSchema: {
								type: "object",
								properties: {
									confirmed: {
										type: "boolean",
										title: "Generate this report",
										description: "True to run the report, false to cancel it.",
									},
								},
								required: ["confirmed"],
							},
						},
					},
				},
			};
		case "published": {
			const summary = report.summary;
			return {
				...base,
				status: "completed",
				statusMessage: `Sales report for ${yearRange(report)} published.`,
				result: {
					content: [
						{
							type: "text",
							text: summary
								? `Sales report ${report.reportId} (${yearRange(report)}) published: ` +
									`revenue ${summary.totals.revenue}, ${summary.totals.orders} orders, ${summary.totals.quantity} units.`
								: `Sales report ${report.reportId} (${yearRange(report)}) published.`,
						},
					],
					structuredContent: {
						runId: report.reportId,
						year: report.year,
						endYear: report.endYear,
						status: report.status,
						summary,
					},
				},
			};
		}
		case "refused":
		case "failed":
			return {
				...base,
				status: "failed",
				statusMessage: report.refusalReason ?? "The report run failed.",
				error: {
					code: -32000,
					message: report.refusalReason ?? "The report run failed.",
				},
			};
		case "cancelled":
			return {
				...base,
				status: "cancelled",
				statusMessage:
					report.refusalReason ??
					"The report task was cancelled; its Workflow run was terminated.",
			};
		case "waiting_approval":
			return {
				...base,
				status: "working",
				statusMessage:
					"Report computed and saved; waiting for an admin to approve it with approve_report before publishing.",
			};
		default:
			return {
				...base,
				status: "working",
				statusMessage:
					workflowStatus === "waiting"
						? "Report job is waiting inside its Workflow."
						: "Report job is running: reading orders and computing totals.",
			};
	}
}

/**
 * Read the confirmation out of a tasks/update inputResponses map.
 * Accepts the elicitation shape ({ confirm: { action: "accept",
 * content: { confirmed: true } } }) and a plain boolean. Anything
 * else counts as "not confirmed" — fail closed.
 */
export function parseConfirmation(inputResponses: unknown): boolean {
	if (!inputResponses || typeof inputResponses !== "object") return false;
	const confirm = (inputResponses as Record<string, unknown>).confirm;
	if (confirm === true) return true;
	if (!confirm || typeof confirm !== "object") return false;
	const record = confirm as Record<string, unknown>;
	if (record.action === "decline" || record.action === "cancel") return false;
	const content = record.content;
	if (content && typeof content === "object") {
		return (content as Record<string, unknown>).confirmed === true;
	}
	return record.confirmed === true;
}
