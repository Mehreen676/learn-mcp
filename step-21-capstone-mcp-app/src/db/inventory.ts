/**
 * Stockroom Inventory data layer (step 21 capstone).
 *
 * Same rules as the sales query layer (src/db/queries.ts): fixed,
 * parameterized SQL only; every function runs inside forTenant, so
 * the company comes from the verified token, is set per transaction
 * for row-level security, and is ALSO an explicit org_id filter on
 * every query (two guards). No function accepts a company id from a
 * tool argument — orgId is the tenant context. "Not found" is
 * identical for a missing id and another company's id, so these
 * tools cannot probe other companies (book lesson 19.10).
 *
 * Supplier / purchase-order notes are free text an outsider may have
 * written. They are returned as data only; the tool layer marks them
 * untrusted (untrustedTextNote) and no server decision ever depends
 * on their content (see SECURITY.md and the injection test in
 * test/inventory.test.ts).
 */

import { ToolDataError, forTenant, type QueryExecutor } from "./queries";

export interface ProductRow {
	productId: string;
	name: string;
	sku: string | null;
	category: string;
	unit: string;
	unitPrice: number;
	costPrice: number | null;
	reorderPoint: number;
	quantityOnHand: number;
	lowStock: boolean;
}

export interface SupplierRow {
	supplierId: string;
	name: string;
	email: string | null;
	phone: string | null;
	leadTimeDays: number;
	notes: string | null;
	openPurchaseOrders: number;
}

export interface PurchaseOrderItem {
	productId: string;
	productName: string;
	quantityOrdered: number;
	quantityReceived: number;
	unitCost: number;
	lineTotal: number;
}

export interface PurchaseOrderRow {
	poId: string;
	supplierId: string;
	supplierName: string;
	status: string;
	notes: string | null;
	expectedDate: string | null;
	createdAt: string;
	items: PurchaseOrderItem[];
	total: number;
}

export interface LowStockRow extends ProductRow {
	suggestedQuantity: number;
	estimatedCost: number;
}

export interface InventoryKpis {
	totalProducts: number;
	unitsOnHand: number;
	lowStockCount: number;
	outOfStockCount: number;
	openPurchaseOrders: number;
	stockValueAtCost: number;
}

const PRODUCT_SELECT = `
	SELECT p.product_id, p.name, p.sku, c.name AS category, p.unit,
		p.unit_price::float8 AS unit_price,
		p.cost_price::float8 AS cost_price,
		p.reorder_point,
		COALESCE(s.quantity_on_hand, 0) AS quantity_on_hand
	FROM products p
	JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
	LEFT JOIN stock_levels s
		ON s.org_id = p.org_id AND s.product_id = p.product_id
	WHERE p.org_id = $1`;

type RawProduct = {
	product_id: string;
	name: string;
	sku: string | null;
	category: string;
	unit: string;
	unit_price: number;
	cost_price: number | null;
	reorder_point: number;
	quantity_on_hand: number;
	[key: string]: unknown;
};

function toProduct(row: RawProduct): ProductRow {
	return {
		productId: row.product_id,
		name: row.name,
		sku: row.sku,
		category: row.category,
		unit: row.unit,
		unitPrice: row.unit_price,
		costPrice: row.cost_price,
		reorderPoint: row.reorder_point,
		quantityOnHand: row.quantity_on_hand,
		lowStock: row.quantity_on_hand <= row.reorder_point,
	};
}

function clampLimit(limit: number | undefined, fallback = 50): number {
	return Math.min(Math.max(limit ?? fallback, 1), 100);
}

/** list_products: the caller's catalog with current stock, optional search. */
export async function listProducts(
	exec: QueryExecutor,
	orgId: string,
	options: { search?: string; limit?: number } = {},
): Promise<ProductRow[]> {
	// Escape ILIKE wildcards so a search for "%" or "_" is literal
	// text, not a match-everything pattern.
	const search = options.search?.replace(/[\\%_]/g, (ch) => `\\${ch}`) ?? null;
	return forTenant(exec, orgId, async (tx) => {
		const rows = await tx.query<RawProduct>(
			`${PRODUCT_SELECT}
			 AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%' ESCAPE '\\'
				OR p.sku ILIKE '%' || $2 || '%' ESCAPE '\\')
			 ORDER BY p.name LIMIT $3`,
			[orgId, search, clampLimit(options.limit)],
		);
		return rows.map(toProduct);
	});
}

/** get_stock_levels: stock on hand per product, lowest first. */
export async function getStockLevels(
	exec: QueryExecutor,
	orgId: string,
	options: { lowStockOnly?: boolean; limit?: number } = {},
): Promise<ProductRow[]> {
	return forTenant(exec, orgId, async (tx) => {
		const rows = await tx.query<RawProduct>(
			`${PRODUCT_SELECT}
			 AND ($2::boolean IS NOT TRUE
				OR COALESCE(s.quantity_on_hand, 0) <= p.reorder_point)
			 ORDER BY COALESCE(s.quantity_on_hand, 0) ASC, p.name LIMIT $3`,
			[orgId, options.lowStockOnly ?? false, clampLimit(options.limit)],
		);
		return rows.map(toProduct);
	});
}

/** list_suppliers: the caller's suppliers with open-PO counts. */
export async function listSuppliers(
	exec: QueryExecutor,
	orgId: string,
	options: { limit?: number } = {},
): Promise<SupplierRow[]> {
	return forTenant(exec, orgId, async (tx) => {
		const rows = await tx.query<{
			supplier_id: string;
			name: string;
			email: string | null;
			phone: string | null;
			lead_time_days: number;
			notes: string | null;
			open_pos: number;
		}>(
			`SELECT sup.supplier_id, sup.name, sup.email, sup.phone,
				sup.lead_time_days, sup.notes,
				COUNT(po.po_id) FILTER (
					WHERE po.status IN ('draft', 'ordered', 'partially_received')
				)::int AS open_pos
			 FROM suppliers sup
			 LEFT JOIN purchase_orders po
				ON po.org_id = sup.org_id AND po.supplier_id = sup.supplier_id
			 WHERE sup.org_id = $1
			 GROUP BY sup.supplier_id, sup.name, sup.email, sup.phone,
				sup.lead_time_days, sup.notes
			 ORDER BY sup.name LIMIT $2`,
			[orgId, clampLimit(options.limit)],
		);
		return rows.map((row) => ({
			supplierId: row.supplier_id,
			name: row.name,
			email: row.email,
			phone: row.phone,
			leadTimeDays: row.lead_time_days,
			notes: row.notes,
			openPurchaseOrders: row.open_pos,
		}));
	});
}

async function readPurchaseOrder(
	tx: QueryExecutor,
	orgId: string,
	poId: string,
): Promise<PurchaseOrderRow | null> {
	const heads = await tx.query<{
		po_id: string;
		supplier_id: string;
		supplier_name: string;
		status: string;
		notes: string | null;
		expected_date: string | null;
		created_at: string;
	}>(
		`SELECT po.po_id, po.supplier_id, sup.name AS supplier_name,
			po.status, po.notes,
			to_char(po.expected_date, 'YYYY-MM-DD') AS expected_date,
			po.created_at
		 FROM purchase_orders po
		 JOIN suppliers sup
			ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
		 WHERE po.org_id = $1 AND po.po_id = $2`,
		[orgId, poId],
	);
	if (heads.length === 0) return null;
	const lines = await tx.query<{
		product_id: string;
		product_name: string;
		quantity_ordered: number;
		quantity_received: number;
		unit_cost: number;
	}>(
		`SELECT poi.product_id, p.name AS product_name,
			poi.quantity_ordered, poi.quantity_received,
			poi.unit_cost::float8 AS unit_cost
		 FROM purchase_order_items poi
		 JOIN products p ON p.org_id = poi.org_id AND p.product_id = poi.product_id
		 WHERE poi.org_id = $1 AND poi.po_id = $2
		 ORDER BY p.name`,
		[orgId, poId],
	);
	const head = heads[0]!;
	const items = lines.map((line) => ({
		productId: line.product_id,
		productName: line.product_name,
		quantityOrdered: line.quantity_ordered,
		quantityReceived: line.quantity_received,
		unitCost: line.unit_cost,
		lineTotal: Math.round(line.quantity_ordered * line.unit_cost * 100) / 100,
	}));
	return {
		poId: head.po_id,
		supplierId: head.supplier_id,
		supplierName: head.supplier_name,
		status: head.status,
		notes: head.notes,
		expectedDate: head.expected_date,
		createdAt: new Date(head.created_at).toISOString(),
		items,
		total: Math.round(items.reduce((sum, item) => sum + item.lineTotal, 0) * 100) / 100,
	};
}

/**
 * Emit stock.low into the transactional outbox (step 15 machinery)
 * for products at/below their reorder point, INSIDE the caller's
 * transaction. The event id is deterministic per product + level, so
 * the same low level is announced once; when the level changes, a
 * new event can fire. Payload is ids/numbers only — never notes.
 */
async function emitStockLow(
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
		// caller passes its movement/PO id as dedupeKey, so a product
		// that restocks and later drops back to the same level through
		// a NEW movement re-fires instead of being deduped forever.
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

export interface CreatePurchaseOrderInput {
	supplierId: string;
	items: Array<{ productId: string; quantity: number; unitCost?: number }>;
	notes?: string;
	expectedDate?: string;
}

/**
 * create_purchase_order: validate supplier + products against the
 * caller's company, copy each line's cost (given, else the product's
 * cost_price, else 70% of catalog price), write header + lines in
 * one transaction, and emit stock.low for any ordered product that
 * is already at/below its reorder point. Nothing is written when
 * validation fails.
 */
export async function createPurchaseOrder(
	exec: QueryExecutor,
	orgId: string,
	input: CreatePurchaseOrderInput,
): Promise<{ purchaseOrder: PurchaseOrderRow; eventIds: Array<{ eventId: string; name: "stock.low" }> }> {
	if (input.items.length === 0) {
		throw new ToolDataError("A purchase order needs at least one item. Add an item and try again.");
	}
	const seen = new Set<string>();
	for (const item of input.items) {
		if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000) {
			throw new ToolDataError(
				`Quantity for product ${item.productId} must be a whole number between 1 and 10000.`,
			);
		}
		if (item.unitCost !== undefined && (!Number.isFinite(item.unitCost) || item.unitCost < 0)) {
			throw new ToolDataError(`Unit cost for product ${item.productId} must be zero or more.`);
		}
		if (seen.has(item.productId)) {
			throw new ToolDataError(
				`Product ${item.productId} appears twice. Combine its quantities into one item and try again.`,
			);
		}
		seen.add(item.productId);
	}
	const poId = `po-${crypto.randomUUID()}`;
	return forTenant(exec, orgId, async (tx) => {
		const suppliers = await tx.query<{ supplier_id: string }>(
			`SELECT supplier_id FROM suppliers WHERE org_id = $1 AND supplier_id = $2`,
			[orgId, input.supplierId],
		);
		if (suppliers.length === 0) {
			throw new ToolDataError("Supplier not found in your company. Check the supplier id and try again.");
		}
		const priced: Array<{
			productId: string;
			name: string;
			quantity: number;
			unitCost: number;
			quantityOnHand: number;
			reorderPoint: number;
		}> = [];
		for (const item of input.items) {
			const rows = await tx.query<RawProduct>(
				`${PRODUCT_SELECT} AND p.product_id = $2`,
				[orgId, item.productId],
			);
			if (rows.length === 0) {
				throw new ToolDataError("Product not found in your company. Check the product id and try again.");
			}
			const product = toProduct(rows[0]!);
			priced.push({
				productId: product.productId,
				name: product.name,
				quantity: item.quantity,
				unitCost:
					item.unitCost ??
					product.costPrice ??
					Math.round(product.unitPrice * 0.7 * 100) / 100,
				quantityOnHand: product.quantityOnHand,
				reorderPoint: product.reorderPoint,
			});
		}
		await tx.query(
			`INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, notes, expected_date)
			 VALUES ($1, $2, $3, 'ordered', $4, $5::date)`,
			[orgId, poId, input.supplierId, input.notes ?? null, input.expectedDate ?? null],
		);
		for (const item of priced) {
			await tx.query(
				`INSERT INTO purchase_order_items
					(org_id, po_id, product_id, quantity_ordered, unit_cost)
				 VALUES ($1, $2, $3, $4, $5)`,
				[orgId, poId, item.productId, item.quantity, item.unitCost],
			);
		}
		const eventIds = await emitStockLow(tx, orgId, priced);
		const purchaseOrder = await readPurchaseOrder(tx, orgId, poId);
		return { purchaseOrder: purchaseOrder!, eventIds };
	});
}

/** list_purchase_orders: newest first, optional status filter. */
export async function listPurchaseOrders(
	exec: QueryExecutor,
	orgId: string,
	options: { status?: string; limit?: number } = {},
): Promise<PurchaseOrderRow[]> {
	return forTenant(exec, orgId, async (tx) => {
		const heads = await tx.query<{ po_id: string }>(
			`SELECT po_id FROM purchase_orders
			 WHERE org_id = $1 AND ($2::text IS NULL OR status = $2)
			 ORDER BY created_at DESC, po_id DESC LIMIT $3`,
			[orgId, options.status ?? null, clampLimit(options.limit, 20)],
		);
		const orders: PurchaseOrderRow[] = [];
		for (const head of heads) {
			const order = await readPurchaseOrder(tx, orgId, head.po_id);
			if (order) orders.push(order);
		}
		return orders;
	});
}

export interface ReceiveDeliveryInput {
	poId: string;
	/** Omit to receive everything still outstanding on the order. */
	items?: Array<{ productId: string; quantity: number }>;
}

/**
 * receive_delivery: book a delivery against a purchase order in one
 * transaction — line quantities, stock_levels and the stock_movements
 * ledger move together or not at all. Receiving more than ordered,
 * or against a received/cancelled order, is a clear recoverable
 * error and writes nothing. Products still at/below reorder point
 * after the delivery emit stock.low.
 */
export async function receiveDelivery(
	exec: QueryExecutor,
	orgId: string,
	input: ReceiveDeliveryInput,
): Promise<{ purchaseOrder: PurchaseOrderRow; eventIds: Array<{ eventId: string; name: "stock.low" }> }> {
	return forTenant(exec, orgId, async (tx) => {
		// Lock the PO row first: concurrent/retried receives against
		// the same order serialize here instead of both reading the
		// same outstanding quantities and double-counting stock.
		await tx.query(
			"SELECT po_id FROM purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE",
			[orgId, input.poId],
		);
		const order = await readPurchaseOrder(tx, orgId, input.poId);
		if (!order) {
			throw new ToolDataError("Purchase order not found in your company. Check the purchase order id and try again.");
		}
		if (order.status === "received" || order.status === "cancelled") {
			throw new ToolDataError(
				`Purchase order ${input.poId} is already ${order.status}, so no delivery can be booked against it.`,
			);
		}
		const wanted = new Map<string, number>();
		if (input.items && input.items.length > 0) {
			for (const item of input.items) {
				if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000) {
					throw new ToolDataError(
						`Quantity for product ${item.productId} must be a whole number between 1 and 10000.`,
					);
				}
				if (wanted.has(item.productId)) {
					throw new ToolDataError(
						`Product ${item.productId} appears twice. Combine its quantities into one item and try again.`,
					);
				}
				wanted.set(item.productId, item.quantity);
			}
		} else {
			for (const line of order.items) {
				const outstanding = line.quantityOrdered - line.quantityReceived;
				if (outstanding > 0) wanted.set(line.productId, outstanding);
			}
		}
		if (wanted.size === 0) {
			throw new ToolDataError("Nothing is outstanding on this purchase order, so there is nothing to receive.");
		}
		const byProduct = new Map(order.items.map((line) => [line.productId, line]));
		for (const [productId, quantity] of wanted) {
			const line = byProduct.get(productId);
			if (!line) {
				throw new ToolDataError(
					`Product ${productId} is not on purchase order ${input.poId}. Check the product id and try again.`,
				);
			}
			const outstanding = line.quantityOrdered - line.quantityReceived;
			if (quantity > outstanding) {
				throw new ToolDataError(
					`Cannot receive ${quantity} of ${line.productName}: only ${outstanding} still outstanding on this purchase order.`,
				);
			}
		}
		for (const [productId, quantity] of wanted) {
			await tx.query(
				`UPDATE purchase_order_items
				 SET quantity_received = quantity_received + $3
				 WHERE org_id = $1 AND po_id = $2 AND product_id = $4`,
				[orgId, input.poId, quantity, productId],
			);
			await tx.query(
				`INSERT INTO stock_levels (org_id, product_id, quantity_on_hand, updated_at)
				 VALUES ($1, $2, $3, now())
				 ON CONFLICT (org_id, product_id) DO UPDATE
				 SET quantity_on_hand = stock_levels.quantity_on_hand + EXCLUDED.quantity_on_hand,
					updated_at = now()`,
				[orgId, productId, quantity],
			);
			await tx.query(
				`INSERT INTO stock_movements
					(org_id, movement_id, product_id, movement_type, quantity_delta, reference)
				 VALUES ($1, $2, $3, 'receipt', $4, $5)`,
				[orgId, `mov-${crypto.randomUUID()}`, productId, quantity, input.poId],
			);
		}
		const updated = await readPurchaseOrder(tx, orgId, input.poId);
		const fullyReceived = updated!.items.every(
			(line) => line.quantityReceived >= line.quantityOrdered,
		);
		await tx.query(
			`UPDATE purchase_orders
			 SET status = $3, received_at = CASE WHEN $3 = 'received' THEN now() ELSE received_at END
			 WHERE org_id = $1 AND po_id = $2`,
			[orgId, input.poId, fullyReceived ? "received" : "partially_received"],
		);
		const finalOrder = await readPurchaseOrder(tx, orgId, input.poId);
		const levels = await getStockLevelsInTx(tx, orgId, [...wanted.keys()]);
		const eventIds = await emitStockLow(tx, orgId, levels, input.poId);
		return { purchaseOrder: finalOrder!, eventIds };
	});
}

async function getStockLevelsInTx(
	tx: QueryExecutor,
	orgId: string,
	productIds: string[],
): Promise<ProductRow[]> {
	const rows = await tx.query<RawProduct>(
		`${PRODUCT_SELECT} AND p.product_id = ANY($2::text[])`,
		[orgId, productIds],
	);
	return rows.map(toProduct);
}

/**
 * low_stock_report: every product at/below its reorder point, with a
 * suggested reorder quantity (top up to twice the reorder point) and
 * its estimated cost, plus the KPI totals the dashboard widget shows.
 */
export async function lowStockReport(
	exec: QueryExecutor,
	orgId: string,
	options: { limit?: number } = {},
): Promise<{ kpis: InventoryKpis; lowStock: LowStockRow[] }> {
	return forTenant(exec, orgId, async (tx) => {
		const kpiRows = await tx.query<{
			total_products: number;
			units_on_hand: number;
			low_stock_count: number;
			out_of_stock_count: number;
			open_pos: number;
			stock_value: number;
		}>(
			`SELECT
				(SELECT COUNT(*)::int FROM products WHERE org_id = $1) AS total_products,
				COALESCE(SUM(s.quantity_on_hand), 0)::int AS units_on_hand,
				COUNT(*) FILTER (
					WHERE COALESCE(s.quantity_on_hand, 0) <= p.reorder_point
				)::int AS low_stock_count,
				COUNT(*) FILTER (
					WHERE COALESCE(s.quantity_on_hand, 0) = 0
				)::int AS out_of_stock_count,
				(SELECT COUNT(*)::int FROM purchase_orders
				 WHERE org_id = $1
				 AND status IN ('draft', 'ordered', 'partially_received')) AS open_pos,
				COALESCE(SUM(
					s.quantity_on_hand * COALESCE(p.cost_price, p.unit_price * 0.7)
				), 0)::float8 AS stock_value
			 FROM products p
			 LEFT JOIN stock_levels s
				ON s.org_id = p.org_id AND s.product_id = p.product_id
			 WHERE p.org_id = $1`,
			[orgId],
		);
		const kpi = kpiRows[0]!;
		const rows = await tx.query<RawProduct>(
			`${PRODUCT_SELECT}
			 AND COALESCE(s.quantity_on_hand, 0) <= p.reorder_point
			 ORDER BY COALESCE(s.quantity_on_hand, 0) ASC, p.name LIMIT $2`,
			[orgId, clampLimit(options.limit)],
		);
		// Subtract what is already on order: suggesting a full top-up
		// on top of an open PO double-orders the same shortage.
		const onOrderRows = await tx.query<{ product_id: string; on_order: number }>(
			`SELECT poi.product_id,
				COALESCE(SUM(poi.quantity_ordered - poi.quantity_received), 0)::int AS on_order
			 FROM purchase_order_items poi
			 JOIN purchase_orders po ON po.org_id = poi.org_id AND po.po_id = poi.po_id
			 WHERE poi.org_id = $1
			 AND po.status IN ('draft', 'ordered', 'partially_received')
			 GROUP BY poi.product_id`,
			[orgId],
		);
		const onOrder = new Map(onOrderRows.map((r) => [r.product_id, r.on_order]));
		const lowStock = rows.map((row) => {
			const product = toProduct(row);
			const suggestedQuantity = Math.max(
				product.reorderPoint * 2 - product.quantityOnHand - (onOrder.get(product.productId) ?? 0),
				0,
			);
			const unitCost =
				product.costPrice ?? Math.round(product.unitPrice * 0.7 * 100) / 100;
			return {
				...product,
				suggestedQuantity,
				estimatedCost: Math.round(suggestedQuantity * unitCost * 100) / 100,
			};
		});
		return {
			kpis: {
				totalProducts: kpi.total_products,
				unitsOnHand: kpi.units_on_hand,
				lowStockCount: kpi.low_stock_count,
				outOfStockCount: kpi.out_of_stock_count,
				openPurchaseOrders: kpi.open_pos,
				stockValueAtCost: Math.round(kpi.stock_value * 100) / 100,
			},
			lowStock,
		};
	});
}

// --- Manual stock adjustment + catalog maintenance (audit fix K) ----------
// adjustStock needs NO migration: stock_movements already allows
// 'adjustment' and grants already cover stock_levels/stock_movements.
// createSupplier/createProduct need migration 0014 (INSERT grants).

export interface AdjustStockInput {
	productId: string;
	/** Signed correction: negative for shrinkage/sale/count-down. */
	quantityDelta: number;
	/** Why — recorded on the movement ledger, required. */
	reason: string;
}

export interface AdjustStockResult {
	product: ProductRow;
	previousQuantity: number;
	movementId: string;
	eventIds: Array<{ eventId: string; name: "stock.low" }>;
}

/**
 * adjust_stock: a manual correction with a reason (shrinkage,
 * damage, stock-count fix, a sale taken off the shelf). Stock level
 * and the append-only movement ledger move in one transaction; the
 * result can never go negative; a drop to/below the reorder point
 * emits stock.low. Tenant-scoped, identical not-found for foreign ids.
 */
export async function adjustStock(
	exec: QueryExecutor,
	orgId: string,
	input: AdjustStockInput,
): Promise<AdjustStockResult> {
	if (!Number.isInteger(input.quantityDelta) || input.quantityDelta === 0 || Math.abs(input.quantityDelta) > 10000) {
		throw new ToolDataError("Quantity change must be a non-zero whole number between -10000 and 10000.");
	}
	const reason = input.reason.trim();
	if (reason.length < 3 || reason.length > 500) {
		throw new ToolDataError("Give a short reason for the adjustment (3-500 characters); it is recorded on the stock ledger.");
	}
	const movementId = `mov-${crypto.randomUUID()}`;
	return forTenant(exec, orgId, async (tx) => {
		const rows = await tx.query<RawProduct>(
			`${PRODUCT_SELECT} AND p.product_id = $2`,
			[orgId, input.productId],
		);
		if (rows.length === 0) {
			throw new ToolDataError("Product not found in your company. Check the product id and try again.");
		}
		// Ensure + lock the stock row so concurrent adjustments
		// serialize and the negative check reads the latest level.
		await tx.query(
			`INSERT INTO stock_levels (org_id, product_id, quantity_on_hand)
			 VALUES ($1, $2, 0) ON CONFLICT (org_id, product_id) DO NOTHING`,
			[orgId, input.productId],
		);
		const locked = await tx.query<{ quantity_on_hand: number }>(
			"SELECT quantity_on_hand FROM stock_levels WHERE org_id = $1 AND product_id = $2 FOR UPDATE",
			[orgId, input.productId],
		);
		const previousQuantity = locked[0]!.quantity_on_hand;
		const nextQuantity = previousQuantity + input.quantityDelta;
		if (nextQuantity < 0) {
			throw new ToolDataError(
				`Cannot adjust by ${input.quantityDelta}: only ${previousQuantity} on hand, and stock cannot go negative. Check the count and try again.`,
			);
		}
		await tx.query(
			"UPDATE stock_levels SET quantity_on_hand = $3, updated_at = now() WHERE org_id = $1 AND product_id = $2",
			[orgId, input.productId, nextQuantity],
		);
		await tx.query(
			`INSERT INTO stock_movements
				(org_id, movement_id, product_id, movement_type, quantity_delta, reference, notes)
			 VALUES ($1, $2, $3, 'adjustment', $4, 'manual-adjustment', $5)`,
			[orgId, movementId, input.productId, input.quantityDelta, reason],
		);
		const product = { ...toProduct(rows[0]!), quantityOnHand: nextQuantity, lowStock: nextQuantity <= rows[0]!.reorder_point };
		const eventIds = await emitStockLow(tx, orgId, [product], movementId);
		return { product, previousQuantity, movementId, eventIds };
	});
}

export interface CreateSupplierInput {
	name: string;
	email?: string;
	phone?: string;
	leadTimeDays?: number;
	notes?: string;
}

/** create_supplier: add a supplier to the caller's company. */
export async function createSupplier(
	exec: QueryExecutor,
	orgId: string,
	input: CreateSupplierInput,
): Promise<SupplierRow> {
	const name = input.name.trim();
	if (!name || name.length > 200) throw new ToolDataError("Supplier name must be 1-200 characters.");
	const leadTimeDays = input.leadTimeDays ?? 7;
	if (!Number.isInteger(leadTimeDays) || leadTimeDays < 0 || leadTimeDays > 365) {
		throw new ToolDataError("Lead time must be a whole number of days between 0 and 365.");
	}
	const supplierId = `sup-${crypto.randomUUID()}`;
	return forTenant(exec, orgId, async (tx) => {
		const existing = await tx.query<{ supplier_id: string }>(
			"SELECT supplier_id FROM suppliers WHERE org_id = $1 AND name = $2",
			[orgId, name],
		);
		if (existing.length > 0) {
			throw new ToolDataError(`A supplier named "${name}" already exists in your company. Use list_suppliers to find it.`);
		}
		await tx.query(
			`INSERT INTO suppliers (org_id, supplier_id, name, email, phone, lead_time_days, notes)
			 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[orgId, supplierId, name, input.email ?? null, input.phone ?? null, leadTimeDays, input.notes ?? null],
		);
		return {
			supplierId,
			name,
			email: input.email ?? null,
			phone: input.phone ?? null,
			leadTimeDays,
			notes: input.notes ?? null,
			openPurchaseOrders: 0,
		};
	});
}

export interface CreateProductInput {
	name: string;
	categoryName: string;
	unitPrice: number;
	sku?: string;
	unit?: string;
	costPrice?: number;
	reorderPoint?: number;
	openingQuantity?: number;
}

/**
 * create_product: add a product (creating its category if new) with
 * an optional opening stock count, recorded as an 'opening' movement.
 */
export async function createProduct(
	exec: QueryExecutor,
	orgId: string,
	input: CreateProductInput,
): Promise<ProductRow> {
	const name = input.name.trim();
	const categoryName = input.categoryName.trim();
	if (!name || name.length > 200) throw new ToolDataError("Product name must be 1-200 characters.");
	if (!categoryName || categoryName.length > 200) throw new ToolDataError("Category name must be 1-200 characters.");
	if (!Number.isFinite(input.unitPrice) || input.unitPrice < 0) throw new ToolDataError("Unit price must be zero or more.");
	if (input.costPrice !== undefined && (!Number.isFinite(input.costPrice) || input.costPrice < 0)) {
		throw new ToolDataError("Cost price must be zero or more.");
	}
	const reorderPoint = input.reorderPoint ?? 10;
	if (!Number.isInteger(reorderPoint) || reorderPoint < 0 || reorderPoint > 100000) {
		throw new ToolDataError("Reorder point must be a whole number between 0 and 100000.");
	}
	const openingQuantity = input.openingQuantity ?? 0;
	if (!Number.isInteger(openingQuantity) || openingQuantity < 0 || openingQuantity > 100000) {
		throw new ToolDataError("Opening quantity must be a whole number between 0 and 100000.");
	}
	const productId = `prod-${crypto.randomUUID()}`;
	return forTenant(exec, orgId, async (tx) => {
		const dupName = await tx.query<{ product_id: string }>(
			"SELECT product_id FROM products WHERE org_id = $1 AND name = $2",
			[orgId, name],
		);
		if (dupName.length > 0) throw new ToolDataError(`A product named "${name}" already exists in your company.`);
		if (input.sku) {
			const dupSku = await tx.query<{ product_id: string }>(
				"SELECT product_id FROM products WHERE org_id = $1 AND sku = $2",
				[orgId, input.sku],
			);
			if (dupSku.length > 0) throw new ToolDataError(`SKU "${input.sku}" is already used by another product in your company.`);
		}
		let category = await tx.query<{ category_id: string }>(
			"SELECT category_id FROM categories WHERE org_id = $1 AND name = $2",
			[orgId, categoryName],
		);
		if (category.length === 0) {
			const categoryId = `cat-${crypto.randomUUID()}`;
			await tx.query(
				"INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)",
				[orgId, categoryId, categoryName],
			);
			category = [{ category_id: categoryId }];
		}
		await tx.query(
			`INSERT INTO products (org_id, product_id, category_id, name, unit_price, sku, unit, reorder_point, cost_price)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
			[
				orgId,
				productId,
				category[0]!.category_id,
				name,
				input.unitPrice,
				input.sku ?? null,
				input.unit ?? "unit",
				reorderPoint,
				input.costPrice ?? null,
			],
		);
		await tx.query(
			"INSERT INTO stock_levels (org_id, product_id, quantity_on_hand) VALUES ($1, $2, $3)",
			[orgId, productId, openingQuantity],
		);
		if (openingQuantity > 0) {
			await tx.query(
				`INSERT INTO stock_movements
					(org_id, movement_id, product_id, movement_type, quantity_delta, reference)
				 VALUES ($1, $2, $3, 'opening', $4, 'create-product')`,
				[orgId, `mov-${crypto.randomUUID()}`, productId, openingQuantity],
			);
		}
		const rows = await tx.query<RawProduct>(`${PRODUCT_SELECT} AND p.product_id = $2`, [orgId, productId]);
		return toProduct(rows[0]!);
	});
}
