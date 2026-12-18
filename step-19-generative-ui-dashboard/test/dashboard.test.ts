import { describe, expect, it } from "vitest";
import { buildDashboard, forecastNextMonths } from "../src/dashboard";
import type { SalesSummary } from "../src/db/queries";

function summary(groupBy: SalesSummary["groupBy"], rows: SalesSummary["rows"]): SalesSummary {
	return {
		groupBy,
		rows,
		totals: {
			orders: rows.reduce((s, r) => s + r.orders, 0),
			quantity: rows.reduce((s, r) => s + r.quantity, 0),
			revenue: rows.reduce((s, r) => s + r.revenue, 0),
		},
	};
}

const month = summary("month", [
	{ key: "2025-10", label: "2025-10", orders: 6, quantity: 30, revenue: 18600 },
	{ key: "2025-11", label: "2025-11", orders: 6, quantity: 24, revenue: 10800 },
	{ key: "2025-12", label: "2025-12", orders: 6, quantity: 18, revenue: 12960 },
]);
const customer = summary("customer", [
	{ key: "c1", label: "Hyderabad Traders", orders: 20, quantity: 100, revenue: 135000 },
]);
const product = summary("product", [
	{ key: "p1", label: "Basmati Rice 5kg", orders: 30, quantity: 90, revenue: 130500 },
]);
const data = { month, customer, product };

describe("step 19 dashboard (generative UI, approved parts)", () => {
	it("overview composes KPI + chart + table blocks", () => {
		const d = buildDashboard("overview", data);
		expect(d.blocks.filter((b) => b.kind === "kpi")).toHaveLength(4);
		expect(d.blocks.some((b) => b.kind === "chart")).toBe(true);
		expect(d.blocks.some((b) => b.kind === "table")).toBe(true);
	});

	it("different intents produce different screens", () => {
		const a = buildDashboard("top_customers", data);
		const b = buildDashboard("top_products", data);
		expect(a.title).not.toBe(b.title);
		expect(JSON.stringify(a.blocks)).toContain("Hyderabad Traders");
		expect(JSON.stringify(b.blocks)).toContain("Basmati Rice 5kg");
	});

	it("forecast is the mean of the last three months, labelled estimate", () => {
		const f = forecastNextMonths(month);
		expect(f.map((x) => x.label)).toEqual(["2026-01", "2026-02", "2026-03"]);
		expect(f[0].revenue).toBe(Math.round((18600 + 10800 + 12960) / 3));
		const d = buildDashboard("forecast", data);
		expect(d.note).toContain("estimate");
	});

	it("empty data still composes a safe dashboard", () => {
		const empty = summary("month", []);
		const d = buildDashboard("overview", { month: empty, customer: empty, product: empty });
		expect(d.blocks.length).toBeGreaterThan(0);
		expect(forecastNextMonths(empty)).toEqual([]);
		// And it says so plainly instead of bare zeroed headings.
		expect(d.note).toContain("No sales data yet");
		expect(d.period).toBe("all time");
	});

	it("the note states the period covered, so all-time is never sold as a quarter", () => {
		const d = buildDashboard("monthly_trend", data, { periodLabel: "the last 3 months" });
		expect(d.period).toBe("the last 3 months");
		expect(d.note).toContain("the last 3 months");
		const allTime = buildDashboard("overview", data);
		expect(allTime.note).toContain("all time");
	});
});
