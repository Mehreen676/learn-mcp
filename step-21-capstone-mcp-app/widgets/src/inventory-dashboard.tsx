import { createRoot } from "react-dom/client";
import { useToolResult } from "./shared";
import "./styles.css";

/**
 * InventoryDashboard widget (step 21) — linked to low_stock_report.
 * KPI cards (products, units, low/out counts, open POs, stock value
 * at cost) plus the low-stock table with suggested reorder
 * quantities. Server-composed numbers, caller's company only, all
 * rendered as React text.
 */

interface Kpis {
	totalProducts: number;
	unitsOnHand: number;
	lowStockCount: number;
	outOfStockCount: number;
	openPurchaseOrders: number;
	stockValueAtCost: number;
}

interface LowRow {
	productId: string;
	name: string;
	quantityOnHand: number;
	reorderPoint: number;
	suggestedQuantity: number;
	suggestedReorderQty?: number;
	onOrderQty?: number;
	grossTopUpQty?: number;
	suggestionReason?: string;
	estimatedCost: number;
}

interface DashboardResult {
	companyId: string;
	kpis: Kpis;
	lowStock: LowRow[];
}

function InventoryDashboard() {
	const { data, error, connectionError, isConnected } =
		useToolResult<DashboardResult>("InventoryDashboard");
	const cards: Array<[string, string]> = data
		? [
				["Products", String(data.kpis.totalProducts)],
				["Units on hand", data.kpis.unitsOnHand.toLocaleString("en-US")],
				["Low stock", String(data.kpis.lowStockCount)],
				["Out of stock", String(data.kpis.outOfStockCount)],
				["Open purchase orders", String(data.kpis.openPurchaseOrders)],
				["Stock value (at cost)", data.kpis.stockValueAtCost.toLocaleString("en-US")],
			]
		: [];
	return (
		<main>
			<h1>Inventory dashboard</h1>
			<p className="sub">Your company's stock health and what to reorder next.</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{!data && !error && <p>{isConnected ? "Building your dashboard…" : "Connecting…"}</p>}
			{data && (
				<>
					<div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
						{cards.map(([label, value]) => (
							<div
								key={label}
								style={{
									border: "1px solid var(--border, #8884)",
									borderRadius: 12,
									padding: "10px 14px",
									minWidth: 120,
								}}
							>
								<div className="sub">{label}</div>
								<div style={{ fontSize: 22, fontWeight: 700 }}>{value}</div>
							</div>
						))}
					</div>
					<h2>Reorder next</h2>
					{data.lowStock.length === 0 ? (
						<p>Nothing is at or below its reorder point.</p>
					) : (
						<table>
							<thead>
								<tr>
									<th>Product</th>
									<th className="num">On hand</th>
									<th className="num">Reorder at</th>
									<th className="num">On order</th>
									<th className="num">Suggested new order</th>
									<th className="num">Est. cost</th>
								</tr>
							</thead>
							<tbody>
								{data.lowStock.map((row) => (
									<tr key={row.productId}>
										<td>{row.name}{row.suggestionReason && (row.suggestedReorderQty ?? row.suggestedQuantity) === 0 ? <div className="sub">{row.suggestionReason}</div> : null}</td>
										<td className="num">{row.quantityOnHand}</td>
										<td className="num">{row.reorderPoint}</td>
										<td className="num">{row.onOrderQty ?? 0}</td>
										<td className="num">{row.suggestedReorderQty ?? row.suggestedQuantity}</td>
										<td className="num">{row.estimatedCost}</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
				</>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<InventoryDashboard />);
