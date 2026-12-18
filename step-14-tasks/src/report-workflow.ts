import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import { neonExecutor } from "./db/neon";
import { routeExecutor, type TenantRoutes } from "./db/router";
import type { QueryExecutor } from "./db/queries";
import {
	computeReportSummary,
	createReportRow,
	markReportCancelled,
	markReportFailed,
	markReportRefused,
	publishReport,
	setReportStatus,
	readOrdersPage,
	saveReportSummary,
	type OrdersPage,
	type PublishOutcome,
	type ReportParams,
	type ReportSummary,
} from "./report";
import { memberRole } from "./tenant";

/**
 * Step 13: the generate_sales_report Workflow.
 *
 * One durable job, defined and bound inside the same Worker that
 * serves /mcp. Each named step's result is saved by Cloudflare, so
 * a crash or redeploy resumes the job instead of restarting it, and
 * a failed step is retried — which is why every step here is
 * idempotent (see src/report.ts).
 *
 * Steps:
 *  1. create-report-row — the reports row (report_id = instance id).
 *  2. read-orders-page-N — the year's orders in pages of 100, one
 *     durable step per page.
 *  3. compute-summaries — month/product/customer totals.
 *  4. save-report — store the summary, status waiting_approval.
 *  5. wait-for-approval — step.waitForEvent pauses the instance
 *     (no CPU while it waits) until approve_report sends the
 *     "approval" event, or the timeout ends the run as refused.
 *  6. publish — re-checks authority at run time, then publishes.
 *
 * The tenant envelope arrives as Workflow params, stamped from the
 * verified token by start_sales_report; every query runs through
 * the tenant router for that envelope's tier, so RLS applies exactly
 * as it does for tool calls.
 */

export interface ReportWorkflowEnv {
	AUTH_DB: D1Database;
	HYPERDRIVE?: Hyperdrive;
	HYPERDRIVE_DEDICATED?: Hyperdrive;
}

function routesFromEnv(env: ReportWorkflowEnv): TenantRoutes {
	return {
		shared: env.HYPERDRIVE?.connectionString
			? neonExecutor(env.HYPERDRIVE.connectionString)
			: null,
		dedicated: env.HYPERDRIVE_DEDICATED?.connectionString
			? neonExecutor(env.HYPERDRIVE_DEDICATED.connectionString)
			: null,
	};
}

export function executorForParams(
	env: ReportWorkflowEnv,
	params: ReportParams,
): QueryExecutor {
	const exec = routeExecutor(
		{
			orgId: params.envelope.orgId,
			userId: params.envelope.userId,
			role: "member",
			tier: params.tier,
			clientId: "",
		},
		routesFromEnv(env),
	);
	if (!exec) {
		throw new Error(
			"The sales database is not configured for this report's company tier (Hyperdrive binding missing).",
		);
	}
	return exec;
}

export class SalesReportWorkflow extends WorkflowEntrypoint<
	ReportWorkflowEnv,
	ReportParams
> {
	async run(
		event: Readonly<WorkflowEvent<ReportParams>>,
		step: WorkflowStep,
	): Promise<{ reportId: string; status: string }> {
		try {
			return await this.runReport(event, step);
		} catch (error) {
			// A step exhausted its retries (or the run failed some
			// other unexpected way): mark the row failed so it never
			// sits in "running" forever, then rethrow so the Workflow
			// instance itself also ends failed. Best effort — if the
			// database is the thing that is down, this cannot land.
			try {
				const exec = executorForParams(this.env, event.payload);
				await markReportFailed(
					exec,
					event.payload.envelope.orgId,
					event.instanceId,
					"Failed: the report job hit an unexpected error and its retries ran out, so the report was not published. Start a new report to try again.",
				);
			} catch {
				// Nothing more can be recorded; the rethrow below is
				// the honest signal.
			}
			throw error;
		}
	}

	private async runReport(
		event: Readonly<WorkflowEvent<ReportParams>>,
		step: WorkflowStep,
	): Promise<{ reportId: string; status: string }> {
		const params = event.payload;
		const { orgId, userId } = params.envelope;
		const reportId = event.instanceId;
		const exec = executorForParams(this.env, params);
		const retry = {
			retries: { limit: 3, delay: "5 seconds" as const, backoff: "exponential" as const },
			timeout: "2 minutes" as const,
		};

		await step.do("create-report-row", retry, async () => {
			await createReportRow(exec, orgId, userId, reportId, params.year, params.endYear);
			return { reportId };
		});

		// Step 14: a report covering more than a year first waits for
		// the starter to confirm (the task's input_required state).
		if (params.confirmLargeReport) {
			await step.do("mark-waiting-confirmation", retry, async () => {
				await setReportStatus(exec, orgId, reportId, "waiting_confirmation");
				return { status: "waiting_confirmation" };
			});
			const confirmation = await step.waitForEvent<{ confirmed: boolean; userId: string }>(
				"wait-for-confirmation",
				{ type: "confirm-large-report", timeout: "24 hours" },
			).catch(() => null);
			const confirmedByStarter =
				confirmation?.payload.confirmed === true &&
				confirmation.payload.userId === userId &&
				(await memberRole(this.env.AUTH_DB, orgId, userId)) !== null;
			if (!confirmedByStarter) {
				// Decline, confirmation timeout, a confirmer who is not
				// the starter, or a starter removed meanwhile: the task
				// ends CANCELLED, not failed.
				const reason =
					confirmation === null
						? "Cancelled: the large report was not confirmed within 24 hours, so it was not run."
						: "Cancelled: the large report was not confirmed by the user who started it (or that user is no longer a member of the company), so it was not run.";
				await step.do("mark-cancelled", retry, async () => {
					await markReportCancelled(exec, orgId, reportId, reason);
					return { status: "cancelled" };
				});
				return { reportId, status: "cancelled" };
			}
			await step.do("mark-confirmed", retry, async () => {
				await setReportStatus(exec, orgId, reportId, "running");
				return { status: "running" };
			});
		}

		let cursor: string | null = null;
		let ordersRead = 0;
		for (let page = 1; page <= 100; page++) {
			const pageCursor = cursor;
			const result: OrdersPage = await step.do(`read-orders-page-${page}`, retry, async () =>
				readOrdersPage(exec, orgId, params.year, pageCursor, 100, params.endYear ?? params.year),
			);
			ordersRead += result.orders;
			cursor = result.nextCursor;
			if (!cursor) break;
		}

		const summary: ReportSummary = await step.do("compute-summaries", retry, async () =>
			computeReportSummary(exec, orgId, params.year, ordersRead, params.endYear ?? params.year),
		);

		await step.do("save-report", retry, async () => {
			await saveReportSummary(exec, orgId, reportId, summary);
			return { status: "waiting_approval" };
		});

		// Pause until an admin approves (approve_report sends this
		// event) or the wait times out. While paused the instance
		// uses no CPU and survives redeploys.
		const approval = await step
			.waitForEvent<{ approvedBy: string }>("wait-for-approval", {
				type: "approval",
				timeout: "7 days",
			})
			.catch(() => null);

		if (!approval) {
			const reason =
				"Refused: no admin approved this report within 7 days, so it was not published.";
			await step.do("mark-approval-timeout", retry, async () => {
				await markReportRefused(exec, orgId, reportId, reason);
				return { status: "refused" };
			});
			return { reportId, status: "refused" };
		}

		const published: PublishOutcome = await step.do("publish", retry, async () =>
			publishReport(exec, orgId, reportId, approval.payload.approvedBy, {
				memberRole: (org, user) => memberRole(this.env.AUTH_DB, org, user),
			}),
		);
		return {
			reportId,
			status: published.outcome === "refused" ? "refused" : "published",
		};
	}
}
