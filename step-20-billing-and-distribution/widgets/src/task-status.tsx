import { createRoot } from "react-dom/client";
import { useToolResult } from "./shared";
import "./styles.css";

/**
 * TaskStatus widget (step 14) — linked to get_report_status.
 *
 * Shows a sales-report task's progress (running / waiting for
 * confirmation / waiting for approval) and, once computed, the
 * finished report's totals and monthly rows. It renders only the
 * structured result the server handed it for the signed-in company;
 * the widget holds no company id or token, and hosts without MCP
 * Apps simply show the tool's text summary instead.
 */

interface SummaryRow {
	key: string;
	label: string;
	orders: number;
	quantity: number;
	revenue: number;
}

interface ReportStatusResult {
	companyId: string;
	runId: string;
	year: number | null;
	endYear: number | null;
	status: string;
	workflowStatus: string | null;
	summary: {
		year: number;
		ordersRead: number;
		totals: { orders: number; quantity: number; revenue: number };
		byMonth: SummaryRow[];
		byProduct: SummaryRow[];
		byCustomer: SummaryRow[];
	} | null;
	approvedBy: string | null;
	refusalReason: string | null;
}

const STATUS_LABEL: Record<string, string> = {
	running: "Running…",
	waiting_confirmation: "Waiting for your confirmation",
	waiting_approval: "Computed — waiting for admin approval",
	published: "Published",
	refused: "Refused",
	failed: "Failed",
	cancelled: "Cancelled",
	not_found: "Not found in your company",
};

function TaskStatus() {
	const { data, error, connectionError, isConnected } =
		useToolResult<ReportStatusResult>("TaskStatus");

	return (
		<main>
			<h1>Sales report task{data?.year ? ` — ${data.year}${data.endYear && data.endYear !== data.year ? `-${data.endYear}` : ""}` : ""}</h1>
			<p className="sub">Durable report job for your company only.</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{!data && !error && <p>{isConnected ? "Waiting for the task status…" : "Connecting…"}</p>}
			{data && (
				<>
					<p>
						<strong>Status:</strong> {STATUS_LABEL[data.status] ?? data.status}
						<br />
						<strong>Run id:</strong> {data.runId}
					</p>
					{data.refusalReason && <p className="error">{data.refusalReason}</p>}
					{data.summary && (
						<>
							<p>
								<strong>Revenue:</strong> {data.summary.totals.revenue} ·{" "}
								<strong>Orders:</strong> {data.summary.totals.orders} ·{" "}
								<strong>Units:</strong> {data.summary.totals.quantity}
							</p>
							<table aria-label="Monthly report totals">
								<thead>
									<tr>
										<th>Month</th>
										<th className="num">Orders</th>
										<th className="num">Revenue</th>
									</tr>
								</thead>
								<tbody>
									{data.summary.byMonth.map((row) => (
										<tr key={row.key}>
											<td>{row.label}</td>
											<td className="num">{row.orders}</td>
											<td className="num">{row.revenue}</td>
										</tr>
									))}
								</tbody>
							</table>
						</>
					)}
					{!data.summary && data.status === "running" && (
						<p>The job is reading orders and computing totals. Ask again in a few seconds.</p>
					)}
				</>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
