import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useToolResult, callResultText } from "./shared";
import "./styles.css";

/**
 * OrderForm widget — linked to create_order.
 *
 * The widget opens with the result of the create_order call the model
 * made (shown as a confirmation), and its form submits ANOTHER order
 * by calling create_order back through the standard ext-apps bridge
 * (`app.callServerTool`). The host forwards that call over the same
 * authenticated MCP session, so the SAME server-side Zod validation
 * and the SAME tenant scoping run: the customer and products must
 * belong to the caller's company, quantities are 1–1000, and a failed
 * validation writes nothing and returns the server's clear error
 * text, which the form shows. The form collects customer and product
 * ids only — never a company id (the server takes the company from
 * the verified token, and no field here could override that).
 */

interface CreateOrderResult {
	companyId: string;
	orderId?: string;
	orderDate: string;
	customerId: string;
	customerName: string;
	items: number;
	total: number;
}

interface ItemRow {
	productId: string;
	quantity: string;
}

function OrderForm() {
	const { app, isConnected, data, error, connectionError } = useToolResult<CreateOrderResult>("OrderForm");
	const [customerId, setCustomerId] = useState("");
	const [orderDate, setOrderDate] = useState("");
	const [items, setItems] = useState<ItemRow[]>([{ productId: "", quantity: "1" }]);
	const [created, setCreated] = useState<CreateOrderResult | null>(null);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	function setItem(index: number, patch: Partial<ItemRow>) {
		setItems((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
	}

	async function submit(event: React.FormEvent) {
		event.preventDefault();
		if (!app) return;
		setSubmitting(true);
		setSubmitError(null);
		try {
			const result = await app.callServerTool({
				name: "create_order",
				arguments: {
					customerId: customerId.trim(),
					...(orderDate ? { orderDate } : {}),
					items: items.map((row) => ({
						productId: row.productId.trim(),
						quantity: Number.parseInt(row.quantity, 10),
					})),
				},
			});
			if (result.isError) {
				// The server's validated, recoverable error — shown as-is.
				setSubmitError(callResultText(result) || "The order was not created.");
			} else if (result.structuredContent) {
				setCreated(result.structuredContent as unknown as CreateOrderResult);
			}
		} catch (err) {
			setSubmitError(err instanceof Error ? err.message : String(err));
		} finally {
			setSubmitting(false);
		}
	}

	// open_order_form opens this widget with no order behind it:
	// only a result carrying a real orderId is a confirmation.
	const confirmation = created ?? (data?.orderId ? data : null);

	return (
		<main>
			<h1>New order</h1>
			<p className="sub">The order is created for your company only — the server takes the company from your sign-in, never from this form.</p>
			{connectionError && <p className="error">Could not connect to the host: {connectionError}</p>}
			{error && <p className="error">{error}</p>}
			{confirmation && (
				<div className="success" role="status">
					Created order {confirmation.orderId} for {confirmation.customerName} on {confirmation.orderDate}:{" "}
					{confirmation.items} item(s), total {confirmation.total}.
				</div>
			)}
			<form onSubmit={submit}>
				<label htmlFor="customer">Customer id (from your company)</label>
				<input id="customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)} required maxLength={200} />
				<label htmlFor="date">Order date (optional, YYYY-MM-DD)</label>
				<input id="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} pattern="\d{4}-\d{2}-\d{2}" placeholder="YYYY-MM-DD" />
				{items.map((row, index) => (
					<div className="row" key={index}>
						<div>
							<label htmlFor={`product-${index}`}>Product id</label>
							<input id={`product-${index}`} value={row.productId} onChange={(e) => setItem(index, { productId: e.target.value })} required maxLength={200} />
						</div>
						<div>
							<label htmlFor={`qty-${index}`}>Quantity (1–1000)</label>
							<input id={`qty-${index}`} type="number" min={1} max={1000} value={row.quantity} onChange={(e) => setItem(index, { quantity: e.target.value })} required />
						</div>
					</div>
				))}
				<p>
					<button type="button" onClick={() => setItems((rows) => [...rows, { productId: "", quantity: "1" }])} disabled={items.length >= 50}>
						Add item
					</button>{" "}
					<button type="submit" disabled={submitting || !isConnected}>
						{submitting ? "Creating…" : "Create order"}
					</button>
				</p>
			</form>
			{submitError && <p className="error" role="alert">{submitError}</p>}
		</main>
	);
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
