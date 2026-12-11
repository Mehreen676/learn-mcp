import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useToolResult, callResultText } from "./shared";
import "./styles.css";

/**
 * OrdersTable widget — linked to list_orders.
 *
 * Renders the page of orders the tool returned (the signed-in
 * company's orders only — scoping happened server-side, from the
 * verified token). "Next page" calls list_orders back through the
 * host bridge with the returned cursor, over the same authenticated
 * session, so paging can never cross into another company either.
 */

interface OrderRow {
	order_id: string;
	order_date: string;
	customer_id: string;
	customer_name: string;
	items: number;
	total: number;
}

interface ListOrdersResult {
	companyId: string;
	count: number;
	orders: OrderRow[];
	nextCursor: string | null;
}

function OrdersTable() {
	const { app, isConnected, data, error, connectionError, setData } = useToolResult<ListOrdersResult>("OrdersTable");
	const [pageError, setPageError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);

	async function nextPage() {
		if (!app || !data?.nextCursor) return;
		setLoading(true);
		setPageError(null);
		try {
			const result = await app.callServerTool({
				name: "list_orders",
				arguments: { cursor: data.nextCursor, limit: 20 },
			});
			if (result.isError) {
				setPageError(callResultText(result) || "Could not load the next page.");
			} else if (result.structuredContent) {
				setData(result.structuredContent as unknown as ListOrdersResult);
			}
		} catch (err) {
			setPageError(err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}

	return (
		<main>
			<h1>Orders</h1>
			<p className="sub">Your company&rsquo;s orders, oldest first — this table only ever shows your own company&rsquo;s data.</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{!data && !error && <p>{isConnected ? "Waiting for the orders…" : "Connecting…"}</p>}
			{data && data.orders.length === 0 && <p>No orders match those filters for your company.</p>}
			{data && data.orders.length > 0 && (
				<table aria-label="Orders">
					<thead>
						<tr>
							<th>Date</th>
							<th>Order</th>
							<th>Customer</th>
							<th className="num">Items</th>
							<th className="num">Total</th>
						</tr>
					</thead>
					<tbody>
						{data.orders.map((order) => (
							<tr key={order.order_id}>
								<td>{order.order_date}</td>
								<td>{order.order_id}</td>
								<td>{order.customer_name}</td>
								<td className="num">{order.items}</td>
								<td className="num">{order.total}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{pageError && <p className="error">{pageError}</p>}
			{data?.nextCursor && (
				<p>
					<button type="button" onClick={nextPage} disabled={loading || !isConnected}>
						{loading ? "Loading…" : "Next page"}
					</button>
				</p>
			)}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
