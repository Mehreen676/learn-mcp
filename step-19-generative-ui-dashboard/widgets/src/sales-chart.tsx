import { createRoot } from "react-dom/client";
import { useToolResult } from "./shared";
import "./styles.css";

/**
 * SalesChart widget — linked to get_sales_summary.
 *
 * Draws the summary rows (per month, product or customer) as a bar
 * chart with plain divs/SVG-free markup, so the bundle stays small
 * and needs no chart library. The numbers are the tool's totals for
 * the signed-in company only; the widget adds no data of its own.
 * A text table of the same rows sits under the chart for
 * accessibility (screen readers and narrow frames).
 */

interface SummaryRow {
	key: string;
	label: string;
	orders: number;
	quantity: number;
	revenue: number;
}

interface SalesSummaryResult {
	companyId: string;
	groupBy: string;
	rows: SummaryRow[];
	totals: { orders: number; quantity: number; revenue: number };
}

function SalesChart() {
	const { data, error, connectionError, isConnected } = useToolResult<SalesSummaryResult>("SalesChart");
	const max = data ? Math.max(1, ...data.rows.map((row) => row.revenue)) : 1;

	return (
		<main>
			<h1>Sales summary{data ? ` by ${data.groupBy}` : ""}</h1>
			<p className="sub">Revenue per group for your company only.</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{!data && !error && <p>{isConnected ? "Waiting for the summary…" : "Connecting…"}</p>}
			{data && data.rows.length === 0 && <p>No sales data for your company yet.</p>}
			{data && data.rows.length > 0 && (
				<>
					<div role="img" aria-label={`Bar chart of revenue by ${data.groupBy}`}>
						{data.rows.map((row) => (
							<div className="bar-row" key={row.key}>
								<span>{row.label}</span>
								<span className="bar-track">
									<span className="bar-fill" style={{ display: "block", width: `${Math.max(1, (row.revenue / max) * 100)}%` }} />
								</span>
								<span>{row.revenue}</span>
							</div>
						))}
					</div>
					<table aria-label="Sales summary data">
						<thead>
							<tr>
								<th>{data.groupBy}</th>
								<th className="num">Orders</th>
								<th className="num">Units</th>
								<th className="num">Revenue</th>
							</tr>
						</thead>
						<tbody>
							{data.rows.map((row) => (
								<tr key={row.key}>
									<td>{row.label}</td>
									<td className="num">{row.orders}</td>
									<td className="num">{row.quantity}</td>
									<td className="num">{row.revenue}</td>
								</tr>
							))}
						</tbody>
						<tfoot>
							<tr>
								<th>Total</th>
								<th className="num">{data.totals.orders}</th>
								<th className="num">{data.totals.quantity}</th>
								<th className="num">{data.totals.revenue}</th>
							</tr>
						</tfoot>
					</table>
				</>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
