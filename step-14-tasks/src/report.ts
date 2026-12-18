import { forTenant, ToolDataError, type QueryExecutor } from "./db/queries";
import type { TenantEnvelope, TenantTier } from "./tenant";

/**
 * Step 13: durable sales-report jobs (Cloudflare Workflows).
 *
 * The Workflow class itself lives in src/report-workflow.ts; every
 * database operation it performs lives here as plain functions over
 * a QueryExecutor, so the exact SQL is tested offline against
 * PGlite and each Workflow step is a thin, retry-safe wrapper:
 *  - createReportRow: INSERT ... ON CONFLICT DO NOTHING (a retried
 *    first step never duplicates the report).
 *  - readOrdersPage: a pure read; retrying it changes nothing.
 *  - computeReportSummary: pure reads (month/product/customer
 *    totals for one year).
 *  - saveReportSummary: UPDATE to waiting_approval; running it
 *    twice writes the same summary.
 *  - publishReport: re-checks authority at run time (approver still
 *    admin, starter still member) and flips waiting_approval ->
 *    published; a retry after publishing is a no-op success.
 *
 * report_id IS the Workflow instance id. Every read is org-scoped
 * (RLS + org filter), so another company's run id answers exactly
 * like a missing one.
 */

export interface ReportParams {
	envelope: TenantEnvelope;
	tier: TenantTier;
	year: number;
	/** Step 14: last year of a multi-year report (defaults to year). */
	endYear?: number;
	/** Step 14: when true the Workflow first waits for a confirm event. */
	confirmLargeReport?: boolean;
}

export interface ReportSummaryRow {
	key: string;
	label: string;
	orders: number;
	quantity: number;
	revenue: number;
}

export interface ReportSummary {
	year: number;
	ordersRead: number;
	totals: { orders: number; quantity: number; revenue: number };
	byMonth: ReportSummaryRow[];
	byProduct: ReportSummaryRow[];
	byCustomer: ReportSummaryRow[];
}

export type ReportStatus =
	| "running"
	| "waiting_confirmation"
	| "waiting_approval"
	| "published"
	| "refused"
	| "failed"
	| "cancelled";

export interface ReportRecord {
	reportId: string;
	year: number;
	endYear: number | null;
	status: ReportStatus;
	summary: ReportSummary | null;
	approvedBy: string | null;
	refusalReason: string | null;
	startedBy: string;
}

export async function createReportRow(
	exec: QueryExecutor,
	orgId: string,
	userId: string,
	reportId: string,
	year: number,
	endYear?: number,
): Promise<void> {
	await forTenant(exec, orgId, (tx) =>
		tx.query(
			`INSERT INTO reports (org_id, report_id, user_id, year, end_year)
			 VALUES ($1, $2, $3, $4, $5)
			 ON CONFLICT (org_id, report_id) DO NOTHING`,
			[orgId, reportId, userId, year, endYear ?? null],
		),
	);
}

/** Move a report to a lifecycle status (step 14 task states). */
export async function setReportStatus(
	exec: QueryExecutor,
	orgId: string,
	reportId: string,
	status: ReportStatus,
): Promise<void> {
	await forTenant(exec, orgId, (tx) =>
		tx.query(
			`UPDATE reports SET status = $3, updated_at = now()
			 WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('published', 'cancelled')`,
			[orgId, reportId, status],
		),
	);
}

export interface OrdersPage {
	orders: number;
	revenue: number;
	nextCursor: string | null;
}

/**
 * Read one page of the year's orders (oldest first, cursor by
 * order_id). The Workflow calls this as one durable step per page,
 * so a crash mid-year resumes at the next page instead of starting
 * over.
 */
export async function readOrdersPage(
	exec: QueryExecutor,
	orgId: string,
	year: number,
	cursor: string | null,
	pageSize = 100,
	endYear: number = year,
): Promise<OrdersPage> {
	return forTenant(exec, orgId, async (tx) => {
		const rows = await tx.query<{ order_id: string; revenue: number }>(
			`SELECT o.order_id,
				COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
			 FROM orders o
			 LEFT JOIN order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			 WHERE o.org_id = $1
				AND EXTRACT(YEAR FROM o.order_date) BETWEEN $2 AND $5
				AND ($3::text IS NULL OR o.order_id > $3)
			 GROUP BY o.order_id
			 ORDER BY o.order_id
			 LIMIT $4`,
			[orgId, year, cursor, pageSize, endYear],
		);
		return {
			orders: rows.length,
			revenue: rows.reduce((sum, row) => sum + row.revenue, 0),
			nextCursor: rows.length === pageSize ? rows[rows.length - 1]!.order_id : null,
		};
	});
}

const SUMMARY_SQL = {
	month: `SELECT to_char(o.order_date, 'YYYY-MM') AS key,
			to_char(o.order_date, 'YYYY-MM') AS label,
			COUNT(DISTINCT o.order_id)::int AS orders,
			SUM(oi.quantity)::int AS quantity,
			SUM(oi.quantity * oi.unit_price)::float8 AS revenue
		FROM orders o JOIN order_items oi
			ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1 AND EXTRACT(YEAR FROM o.order_date) BETWEEN $2 AND $3
		GROUP BY key, label ORDER BY key`,
	product: `SELECT p.product_id AS key, p.name AS label,
			COUNT(DISTINCT oi.order_id)::int AS orders,
			SUM(oi.quantity)::int AS quantity,
			SUM(oi.quantity * oi.unit_price)::float8 AS revenue
		FROM order_items oi
		JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
		JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		WHERE oi.org_id = $1 AND EXTRACT(YEAR FROM o.order_date) BETWEEN $2 AND $3
		GROUP BY p.product_id, p.name ORDER BY revenue DESC LIMIT 10`,
	customer: `SELECT c.customer_id AS key, c.name AS label,
			COUNT(DISTINCT o.order_id)::int AS orders,
			SUM(oi.quantity)::int AS quantity,
			SUM(oi.quantity * oi.unit_price)::float8 AS revenue
		FROM orders o
		JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1 AND EXTRACT(YEAR FROM o.order_date) BETWEEN $2 AND $3
		GROUP BY c.customer_id, c.name ORDER BY revenue DESC LIMIT 10`,
} as const;

export async function computeReportSummary(
	exec: QueryExecutor,
	orgId: string,
	year: number,
	ordersRead: number,
	endYear: number = year,
): Promise<ReportSummary> {
	return forTenant(exec, orgId, async (tx) => {
		const byMonth = (await tx.query(SUMMARY_SQL.month, [orgId, year, endYear])) as unknown as ReportSummaryRow[];
		const byProduct = (await tx.query(SUMMARY_SQL.product, [orgId, year, endYear])) as unknown as ReportSummaryRow[];
		const byCustomer = (await tx.query(SUMMARY_SQL.customer, [orgId, year, endYear])) as unknown as ReportSummaryRow[];
		return {
			year,
			ordersRead,
			totals: {
				orders: byMonth.reduce((sum, row) => sum + row.orders, 0),
				quantity: byMonth.reduce((sum, row) => sum + row.quantity, 0),
				revenue: byMonth.reduce((sum, row) => sum + row.revenue, 0),
			},
			byMonth,
			byProduct,
			byCustomer,
		};
	});
}

export async function saveReportSummary(
	exec: QueryExecutor,
	orgId: string,
	reportId: string,
	summary: ReportSummary,
): Promise<void> {
	await forTenant(exec, orgId, (tx) =>
		tx.query(
			`UPDATE reports
			 SET summary = $3::jsonb,
				status = CASE WHEN status = 'running' THEN 'waiting_approval' ELSE status END,
				updated_at = now()
			 WHERE org_id = $1 AND report_id = $2`,
			[orgId, reportId, JSON.stringify(summary)],
		),
	);
}

export async function getReport(
	exec: QueryExecutor,
	orgId: string,
	reportId: string,
): Promise<ReportRecord> {
	return forTenant(exec, orgId, async (tx) => {
		const rows = await tx.query<{
			year: number;
			end_year: number | null;
			status: ReportStatus;
			summary: ReportSummary | string | null;
			approved_by: string | null;
			refusal_reason: string | null;
			user_id: string;
		}>(
			`SELECT year, end_year, status, summary, approved_by, refusal_reason, user_id
			 FROM reports WHERE org_id = $1 AND report_id = $2`,
			[orgId, reportId],
		);
		if (rows.length === 0) {
			throw new ToolDataError(
				"Report run not found in your company. Check the run id from start_sales_report and try again.",
			);
		}
		const row = rows[0]!;
		return {
			reportId,
			year: row.year,
			endYear: row.end_year,
			status: row.status,
			summary:
				row.summary === null
					? null
					: typeof row.summary === "string"
						? (JSON.parse(row.summary) as ReportSummary)
						: row.summary,
			approvedBy: row.approved_by,
			refusalReason: row.refusal_reason,
			startedBy: row.user_id,
		};
	});
}

export interface PublishDeps {
	/** Current role of a user in the company, or null if not a member. */
	memberRole: (orgId: string, userId: string) => Promise<string | null>;
}

export type PublishOutcome =
	| { outcome: "published" }
	| { outcome: "already-published" }
	| { outcome: "refused"; reason: string };

/**
 * The publish step. Authority is re-checked HERE, at run time: the
 * approver must STILL be an admin and the starter must STILL be a
 * member. A demotion or removal between approval and publish ends
 * the run as refused with a clear reason and publishes nothing.
 */
export async function publishReport(
	exec: QueryExecutor,
	orgId: string,
	reportId: string,
	approvedBy: string,
	deps: PublishDeps,
): Promise<PublishOutcome> {
	const report = await getReport(exec, orgId, reportId);
	if (report.status === "published") return { outcome: "already-published" };

	const approverRole = await deps.memberRole(orgId, approvedBy);
	const starterRole = await deps.memberRole(orgId, report.startedBy);
	let reason: string | null = null;
	if (approverRole !== "admin") {
		reason =
			"Refused: the approver is no longer an admin of the company, so the report was not published.";
	} else if (starterRole === null) {
		reason =
			"Refused: the user who started this report is no longer a member of the company, so the report was not published.";
	}
	if (reason) {
		await forTenant(exec, orgId, (tx) =>
			tx.query(
				`UPDATE reports SET status = 'refused', refusal_reason = $3, updated_at = now()
				 WHERE org_id = $1 AND report_id = $2 AND status <> 'published'`,
				[orgId, reportId, reason],
			),
		);
		return { outcome: "refused", reason };
	}

	await forTenant(exec, orgId, (tx) =>
		tx.query(
			`UPDATE reports SET status = 'published', approved_by = $3, updated_at = now()
			 WHERE org_id = $1 AND report_id = $2`,
			[orgId, reportId, approvedBy],
		),
	);
	return { outcome: "published" };
}

export async function markReportRefused(
	exec: QueryExecutor,
	orgId: string,
	reportId: string,
	reason: string,
): Promise<void> {
	await forTenant(exec, orgId, (tx) =>
		tx.query(
			`UPDATE reports SET status = 'refused', refusal_reason = $3, updated_at = now()
			 WHERE org_id = $1 AND report_id = $2 AND status <> 'published'`,
			[orgId, reportId, reason],
		),
	);
}

/**
 * Mark a report failed (Workflow retries exhausted, or the Workflow
 * could not be created after the row was recorded) so it never sits
 * in "running" forever. Terminal states are never overwritten.
 */
export async function markReportFailed(
	exec: QueryExecutor,
	orgId: string,
	reportId: string,
	reason: string,
): Promise<void> {
	await forTenant(exec, orgId, (tx) =>
		tx.query(
			`UPDATE reports SET status = 'failed', refusal_reason = $3, updated_at = now()
			 WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('published', 'cancelled', 'refused')`,
			[orgId, reportId, reason],
		),
	);
}

/**
 * Mark a report task cancelled with a reason (starter declined, did
 * not confirm in time, or was removed while input was required).
 * Cancelled is a task lifecycle end, not a failure. Published and
 * already-cancelled reports are never overwritten.
 */
export async function markReportCancelled(
	exec: QueryExecutor,
	orgId: string,
	reportId: string,
	reason: string,
): Promise<void> {
	await forTenant(exec, orgId, (tx) =>
		tx.query(
			`UPDATE reports SET status = 'cancelled', refusal_reason = $3, updated_at = now()
			 WHERE org_id = $1 AND report_id = $2 AND status NOT IN ('published', 'cancelled')`,
			[orgId, reportId, reason],
		),
	);
}

/**
 * Authority re-check for a task waiting on its starter's
 * confirmation: if the starter is no longer a member of the company,
 * the task ends CANCELLED now — it does not sit in input_required
 * until the confirmation timeout and then fail. Returns true when
 * the task was cancelled this way.
 */
export async function cancelReportIfStarterRemoved(
	exec: QueryExecutor,
	orgId: string,
	report: ReportRecord,
	deps: PublishDeps,
): Promise<boolean> {
	if (report.status !== "waiting_confirmation") return false;
	const starterRole = await deps.memberRole(orgId, report.startedBy);
	if (starterRole !== null) return false;
	await markReportCancelled(
		exec,
		orgId,
		report.reportId,
		"Cancelled: the user who started this task is no longer a member of the company, so the report was not run.",
	);
	return true;
}
