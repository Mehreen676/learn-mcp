import type { QueryExecutor } from "./queries";
import type { OrderCreatedPayload, ThresholdReachedPayload } from "../events";

/**
 * Writing events into the transactional outbox (step 15), inside
 * the transaction that created the order. Kept in the db layer so
 * create_order (src/db/queries.ts) and the bulk-import consumer
 * (src/imports.ts) emit through the exact same code path.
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

