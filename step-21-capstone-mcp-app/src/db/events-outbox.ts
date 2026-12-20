import type { QueryExecutor } from "./queries";
import type { OrderCreatedPayload, ThresholdReachedPayload } from "../events";

/**
 * Writing events into the transactional outbox (step 15), inside
 * the transaction that created the order. Kept in the db layer so
 * create_order (src/db/queries.ts) and the bulk-import consumer
 * (src/imports.ts) emit through the exact same code path. The
 * stock.low emitter (step 21) lives here too, so both the sales
 * layer (a sale dropping stock) and the inventory layer
 * (src/db/inventory.ts) share it without a circular import:
 * inventory.ts imports queries.ts, so queries.ts cannot import
 * inventory.ts.
 */

// --- Emitting (inside the caller's transaction) ------------------------------

/**
 * Write the order.created event (and sales.threshold_reached when
 * this order crosses the company's monthly threshold) into the
 * outbox, INSIDE the transaction that created the order. Returns
 * the event ids written, so the caller can publish them to the
 * queue after the commit. Deterministic ids (evt-<orderId>,
 * evt-threshold-<month>-<threshold>) plus ON CONFLICT DO NOTHING
 * make a retried transaction emit each event at most once.
 */
export async function emitOrderEvents(
	tx: QueryExecutor,
	orgId: string,
	order: {
		orderId: string;
		orderDate: string;
		customerId: string;
		customerName: string;
		items: number;
		total: number;
	},
): Promise<Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }>> {
	const written: Array<{ eventId: string; name: "order.created" | "sales.threshold_reached" }> = [];
	const orderEventId = `evt-${order.orderId}`;
	const inserted = await tx.query<{ event_id: string }>(
		`INSERT INTO event_outbox (org_id, event_id, name, payload)
		 VALUES ($1, $2, 'order.created', $3::jsonb)
		 ON CONFLICT (org_id, event_id) DO NOTHING
		 RETURNING event_id`,
		[
			orgId,
			orderEventId,
			JSON.stringify({
				orderId: order.orderId,
				orderDate: order.orderDate,
				customerId: order.customerId,
				customerName: order.customerName,
				items: order.items,
				total: order.total,
				suggestedAction:
					"Tell the user a new order arrived; call get_sales_summary (month) or list_orders for detail.",
			} satisfies OrderCreatedPayload),
		],
	);
	if (inserted.length > 0) written.push({ eventId: orderEventId, name: "order.created" });

	// Threshold: the company's configured monthly target (0 = off).
	const settings = await tx.query<{ sales_threshold: number }>(
		`SELECT sales_threshold::float8 AS sales_threshold
		 FROM company_settings WHERE org_id = $1`,
		[orgId],
	);
	const threshold = settings[0]?.sales_threshold ?? 0;
	if (threshold > 0) {
		const month = order.orderDate.slice(0, 7);
		const totals = await tx.query<{ total: number }>(
			`SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total
			 FROM orders o
			 JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			 WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`,
			[orgId, month],
		);
		const after = totals[0]?.total ?? 0;
		const before = after - order.total;
		if (before < threshold && after >= threshold) {
			const thresholdEventId = `evt-threshold-${month}-${threshold}`;
			const rows = await tx.query<{ event_id: string }>(
				`INSERT INTO event_outbox (org_id, event_id, name, payload)
				 VALUES ($1, $2, 'sales.threshold_reached', $3::jsonb)
				 ON CONFLICT (org_id, event_id) DO NOTHING
				 RETURNING event_id`,
				[
					orgId,
					thresholdEventId,
					JSON.stringify({
						month,
						total: after,
						threshold,
						suggestedAction:
							"Celebrate briefly, then offer to start a sales report task (generate_sales_report) or show the sales chart widget (get_sales_summary by month).",
					} satisfies ThresholdReachedPayload),
				],
			);
			if (rows.length > 0) {
				written.push({ eventId: thresholdEventId, name: "sales.threshold_reached" });
			}
		}
	}
	return written;
}


/**
 * Emit stock.low into the transactional outbox (step 15 machinery)
 * for products at/below their reorder point, INSIDE the caller's
 * transaction. The event id is deterministic per product + level, so
 * the same low level is announced once; when the level changes, a
 * new event can fire. Payload is ids/numbers only — never notes.
 */
export async function emitStockLow(
	tx: QueryExecutor,
	orgId: string,
	products: Array<{ productId: string; name: string; quantityOnHand: number; reorderPoint: number }>,
	dedupeKey?: string,
): Promise<Array<{ eventId: string; name: "stock.low" }>> {
	const written: Array<{ eventId: string; name: "stock.low" }> = [];
	for (const product of products) {
		if (product.quantityOnHand > product.reorderPoint) continue;
		// Deterministic per product + level, so repeated purchase
		// orders at the same low level announce once. A stock-changing
		// caller passes its movement/PO/order id as dedupeKey, so a
		// product that restocks and later drops back to the same level
		// through a NEW movement re-fires instead of being deduped
		// forever.
		const eventId =
			`evt-stock-low-${product.productId}-${product.quantityOnHand}-${product.reorderPoint}` +
			(dedupeKey ? `-${dedupeKey}` : "");
		const inserted = await tx.query<{ event_id: string }>(
			`INSERT INTO event_outbox (org_id, event_id, name, payload)
			 VALUES ($1, $2, 'stock.low', $3::jsonb)
			 ON CONFLICT (org_id, event_id) DO NOTHING
			 RETURNING event_id`,
			[
				orgId,
				eventId,
				JSON.stringify({
					productId: product.productId,
					quantityOnHand: product.quantityOnHand,
					reorderPoint: product.reorderPoint,
					suggestedAction:
						"Tell the user this product is at or below its reorder point; call low_stock_report for the full list and create_purchase_order to reorder.",
				}),
			],
		);
		if (inserted.length > 0) written.push({ eventId, name: "stock.low" });
	}
	return written;
}
