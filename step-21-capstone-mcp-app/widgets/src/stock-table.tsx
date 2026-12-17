import { createRoot } from "react-dom/client";
import { useToolResult } from "./shared";
import "./styles.css";

/**
 * StockTable widget (step 21) — linked to get_stock_levels (and
 * list_products). Renders only what the tool handed it: the signed-in
 * company's products, scoped server-side from the verified token.
 * All values are React text nodes, so a product name can never inject
 * markup. Low rows are flagged, never hidden.
 */

interface ProductRow {
	productId: string;
	name: string;
	sku: string | null;
	category: string;
	unit: string;
	reorderPoint: number;
	quantityOnHand: number;
	lowStock: boolean;
}

interface StockResult {
	companyId: string;
	count: number;
	products: ProductRow[];
}

function StockTable() {
	const { data, error, connectionError, isConnected } =
		useToolResult<StockResult>("StockTable");
	return (
		<main>
			<h1>Stock levels</h1>
			<p className="sub">Your company's stock on hand, lowest first. Rows at or below the reorder point are marked LOW.</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{!data && !error && <p>{isConnected ? "Loading stock…" : "Connecting…"}</p>}
			{data && data.products.length === 0 && <p>No products match. Add stock or try without the low-stock filter.</p>}
			{data && data.products.length > 0 && (
				<table>
					<thead>
						<tr>
							<th>Product</th>
							<th>SKU</th>
							<th className="num">On hand</th>
							<th className="num">Reorder at</th>
							<th>Status</th>
						</tr>
					</thead>
					<tbody>
						{data.products.map((p) => (
							<tr key={p.productId}>
								<td>{p.name}</td>
								<td>{p.sku ?? "—"}</td>
								<td className="num">{p.quantityOnHand} {p.unit}</td>
								<td className="num">{p.reorderPoint}</td>
								<td>{p.quantityOnHand === 0 ? "OUT" : p.lowStock ? "LOW" : "OK"}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<StockTable />);
