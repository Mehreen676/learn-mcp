import type { SalesSummary } from "./db/queries";

/**
 * Step 19: generative UI — approved parts, not open screens.
 *
 * The model maps the user's plain-language intent to ONE named
 * intent; the server then composes the screen from a small library
 * of approved blocks (KPI cards, bar chart, table) filled with the
 * caller's own company's live Neon data. The model never writes
 * HTML and never supplies numbers: every value here comes from a
 * tenant-scoped query, so a dashboard can only ever show the
 * signed-in company's data (book lesson 20.10, "approved parts").
 */

export const DASHBOARD_INTENTS = [
	"overview",
	"monthly_trend",
	"top_customers",
	"top_products",
	"forecast",
] as const;
export type DashboardIntent = (typeof DASHBOARD_INTENTS)[number];

export interface KpiBlock {
	kind: "kpi";
	label: string;
	value: string;
}
export interface ChartBlock {
	kind: "chart";
	title: string;
	rows: Array<{ label: string; revenue: number }>;
}
export interface TableBlock {
	kind: "table";
	title: string;
	columns: string[];
	rows: string[][];
}
export type DashboardBlock = KpiBlock | ChartBlock | TableBlock;

export interface Dashboard {
	intent: DashboardIntent;
	title: string;
	blocks: DashboardBlock[];
	note: string;
	/** Human label for the period the numbers cover, e.g. "all time". */
	period: string;
}

const TITLES: Record<DashboardIntent, string> = {
	overview: "Sales overview",
	monthly_trend: "Monthly sales trend",
	top_customers: "Top customers",
	top_products: "Top products",
	forecast: "Sales forecast (estimate)",
};

function fmt(n: number): string {
	return Math.round(n).toLocaleString("en-US");
}

function kpis(summary: SalesSummary): KpiBlock[] {
	const avg = summary.totals.orders ? summary.totals.revenue / summary.totals.orders : 0;
	return [
		{ kind: "kpi", label: "Total revenue", value: fmt(summary.totals.revenue) },
		{ kind: "kpi", label: "Orders", value: fmt(summary.totals.orders) },
		{ kind: "kpi", label: "Units sold", value: fmt(summary.totals.quantity) },
		{ kind: "kpi", label: "Average order value", value: fmt(avg) },
	];
}

function table(title: string, summary: SalesSummary, limit = 10): TableBlock {
	return {
		kind: "table",
		title,
		columns: ["Name", "Orders", "Units", "Revenue"],
		rows: summary.rows
			.slice(0, limit)
			.map((r) => [r.label, fmt(r.orders), fmt(r.quantity), fmt(r.revenue)]),
	};
}

/**
 * Next-three-months estimate: mean of the last three months that
 * have data, labelled an estimate everywhere it appears. A simple,
 * explainable rule the learner can defend — not a black box.
 */
export function forecastNextMonths(monthly: SalesSummary): Array<{ label: string; revenue: number }> {
	const rows = monthly.rows.filter((r) => /^\d{4}-\d{2}$/.test(r.key));
	if (rows.length === 0) return [];
	const last = rows.slice(-3);
	const mean = last.reduce((s, r) => s + r.revenue, 0) / last.length;
	const [y, m] = rows[rows.length - 1].key.split("-").map(Number);
	return [1, 2, 3].map((offset) => {
		const date = new Date(Date.UTC(y, m - 1 + offset, 1));
		const label = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
		return { label, revenue: Math.round(mean) };
	});
}

/** Compose the approved blocks for one intent from live summaries. */
export function buildDashboard(
	intent: DashboardIntent,
	data: { month: SalesSummary; customer: SalesSummary; product: SalesSummary },
	options: { periodLabel?: string } = {},
): Dashboard {
	const period = options.periodLabel ?? "all time";
	const base = { intent, title: TITLES[intent], period };
	// Empty-data honesty: say so plainly instead of showing bare
	// headings over zeroed KPIs as if that were a real result.
	const empty = data.month.rows.length === 0 && data.month.totals.orders === 0;
	const liveNote = empty
		? `No sales data yet for your company in this period (${period}). Once orders exist, this dashboard fills in automatically.`
		: `Live data for your company only, covering ${period}.`;
	switch (intent) {
		case "overview":
			return {
				...base,
				blocks: [
					...kpis(data.month),
					{ kind: "chart", title: "Revenue by month", rows: data.month.rows },
					table("Top customers", data.customer, 5),
				],
				note: liveNote,
			};
		case "monthly_trend":
			return {
				...base,
				blocks: [
					...kpis(data.month),
					{ kind: "chart", title: "Revenue by month", rows: data.month.rows },
					table("Months", data.month, 24),
				],
				note: liveNote,
			};
		case "top_customers":
			return {
				...base,
				blocks: [...kpis(data.customer), table("Customers by revenue", data.customer)],
				note: liveNote,
			};
		case "top_products":
			return {
				...base,
				blocks: [
					...kpis(data.product),
					{ kind: "chart", title: "Revenue by product", rows: data.product.rows.slice(0, 8) },
					table("Products by revenue", data.product),
				],
				note: liveNote,
			};
		case "forecast": {
			const forecast = forecastNextMonths(data.month);
			return {
				...base,
				blocks: [
					...kpis(data.month),
					{
						kind: "chart",
						title: "Recent months + forecast (estimate)",
						rows: [...data.month.rows.slice(-6), ...forecast],
					},
					{
						kind: "table",
						title: "Forecast (estimate, mean of last 3 months)",
						columns: ["Month", "Estimated revenue"],
						rows: forecast.map((f) => [f.label, fmt(f.revenue)]),
					},
				],
				note: empty ? liveNote : `Forecast is a simple estimate (mean of the last three months with data, ${period}), not a promise.`,
			};
		}
	}
}
