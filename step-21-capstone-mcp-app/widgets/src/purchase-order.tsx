import { createRoot } from "react-dom/client";
import { useToolResult } from "./shared";
import "./styles.css";

/**
 * PurchaseOrder widget (step 21) — linked to create_purchase_order,
 * list_purchase_orders and receive_delivery. Shows the purchase
 * order card(s) the tool returned for the signed-in company only.
 * Supplier/order notes render as plain text (data, never markup or
 * instructions).
 */

interface PoItem {
	productId: string;
	productName: string;
	quantityOrdered: number;
	quantityReceived: number;
	unitCost: number;
	lineTotal: number;
}

interface PurchaseOrder {
	poId: string;
	supplierName: string;
	status: string;
	notes: string | null;
	expectedDate: string | null;
	items: PoItem[];
	total: number;
}

interface PoResult {
	companyId: string;
	purchaseOrder?: PurchaseOrder;
	purchaseOrders?: PurchaseOrder[];
	count?: number;
}

function Card({ po }: { po: PurchaseOrder }) {
	return (
		<section className="success">
			<h2>{po.poId} — {po.supplierName}</h2>
			<p className="sub">
				Status: {po.status}
				{po.expectedDate ? ` · expected ${po.expectedDate}` : ""} · total {po.total.toLocaleString("en-US")}
			</p>
			{po.notes && <p>{po.notes}</p>}
			<table>
				<thead>
					<tr>
						<th>Product</th>
						<th className="num">Ordered</th>
						<th className="num">Received</th>
						<th className="num">Unit cost</th>
						<th className="num">Line total</th>
					</tr>
				</thead>
				<tbody>
					{po.items.map((item) => (
						<tr key={item.productId}>
							<td>{item.productName}</td>
							<td className="num">{item.quantityOrdered}</td>
							<td className="num">{item.quantityReceived}</td>
							<td className="num">{item.unitCost}</td>
							<td className="num">{item.lineTotal}</td>
						</tr>
					))}
				</tbody>
			</table>
		</section>
	);
}

function PurchaseOrderWidget() {
	const { data, error, connectionError, isConnected } =
		useToolResult<PoResult>("PurchaseOrder");
	const orders = data?.purchaseOrders ?? (data?.purchaseOrder ? [data.purchaseOrder] : []);
	return (
		<main>
			<h1>Purchase orders</h1>
			<p className="sub">Your company's purchase orders and what has been received against them.</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{!data && !error && <p>{isConnected ? "Loading purchase orders…" : "Connecting…"}</p>}
			{data && orders.length === 0 && <p>No purchase orders match.</p>}
			{orders.map((po) => (
				<Card key={po.poId} po={po} />
			))}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<PurchaseOrderWidget />);
