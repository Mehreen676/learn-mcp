/**
 * The sales-data query layer.
 *
 * Every query here is FIXED SQL written and reviewed in this file, run
 * with parameters — the model chooses a question NAME, never SQL. And
 * every query is scoped by `orgId`, which always comes from the
 * verified access token (see src/index.ts), never from a tool argument.
 *
 * The layer takes a `QueryExecutor`, so the exact same SQL runs in
 * production (node-postgres against Neon, src/db/neon.ts) and in the
 * offline tests (PGlite, a real Postgres engine in the test process).
 * A mock could not catch a wrong SQL statement; a real engine can.
 */

import { emitOrderEvents, emitStockLow } from "./events-outbox";

export interface QueryExecutor {
	query<Row extends Record<string, unknown>>(
		sql: string,
		params?: unknown[],
	): Promise<Row[]>;
	/**
	 * Run `run` inside ONE database transaction on ONE connection
	 * (BEGIN … COMMIT, ROLLBACK on any error). Optional in the type so
	 * read-only callers stay simple; `forTenant` requires it.
	 */
	transaction?<T>(run: (tx: QueryExecutor) => Promise<T>): Promise<T>;
}

/**
 * forTenant — the ONE helper every business tool runs inside
 * (book lesson 19.9). It opens a transaction, sets the company for
 * THIS TRANSACTION ONLY with set_config('app.tenant_id', $1, true)
 * — $1 is the org_id from the verified access token, passed as a
 * parameter, never interpolated and never a tool argument — runs the
 * tool's queries, and commits. Transaction-local means a pooled
 * (Hyperdrive) connection can never hand the next caller a leftover
 * company: when the transaction ends, the setting is gone.
 *
 * Row-level security (migration 0003) reads app.tenant_id, so inside
 * forTenant the database itself hides every other company's rows,
 * behind the org_id filters the queries also carry.
 */
export async function forTenant<T>(
	exec: QueryExecutor,
	orgId: string,
	run: (tx: QueryExecutor) => Promise<T>,
): Promise<T> {
	if (!exec.transaction) {
		throw new Error("forTenant requires a transactional QueryExecutor.");
	}
	return exec.transaction(async (tx) => {
		await tx.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		return run(tx);
	});
}

/**
 * A clear, recoverable tool error. Messages never contain rows or
 * another company's data, and "not found" is identical whether the
 * row is missing or belongs to another company (lesson 19.10).
 */
export class ToolDataError extends Error {}

/** The ten named business questions answer_business_question can run. */
export const QUESTION_NAMES = [
	"monthly_revenue",
	"top_products",
	"best_customers",
	"revenue_by_category",
	"orders_by_month",
	"average_order_value",
	"quantity_sold_by_product",
	"customers_by_city",
	"repeat_customers",
	"largest_orders",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

const LINE_TOTAL = "oi.quantity * oi.unit_price";

/**
 * One fixed, parameterized query per question. `$1` is always the
 * caller's org_id from the verified token. Results are capped so a
 * tool answer stays small enough for a model's context.
 */
export const QUESTIONS: Record<QuestionName, { title: string; sql: string }> = {
	monthly_revenue: {
		title: "Revenue per month",
		sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
			COUNT(DISTINCT o.order_id)::int AS orders,
			SUM(${LINE_TOTAL})::float8 AS revenue
			FROM orders o JOIN order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY month ORDER BY month`,
	},
	top_products: {
		title: "Top products by revenue",
		sql: `SELECT p.name AS product, SUM(oi.quantity)::int AS quantity,
			SUM(${LINE_TOTAL})::float8 AS revenue
			FROM order_items oi JOIN products p
				ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			WHERE oi.org_id = $1
			GROUP BY p.name ORDER BY revenue DESC LIMIT 10`,
	},
	best_customers: {
		title: "Best customers by revenue",
		sql: `SELECT c.name AS customer, c.city,
			COUNT(DISTINCT o.order_id)::int AS orders,
			SUM(${LINE_TOTAL})::float8 AS revenue
			FROM orders o
			JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY c.name, c.city ORDER BY revenue DESC LIMIT 10`,
	},
	revenue_by_category: {
		title: "Revenue by category",
		sql: `SELECT cat.name AS category, SUM(${LINE_TOTAL})::float8 AS revenue
			FROM order_items oi
			JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
			WHERE oi.org_id = $1
			GROUP BY cat.name ORDER BY revenue DESC`,
	},
	orders_by_month: {
		title: "Number of orders per month",
		sql: `SELECT to_char(order_date, 'YYYY-MM') AS month,
			COUNT(*)::int AS orders
			FROM orders WHERE org_id = $1
			GROUP BY month ORDER BY month`,
	},
	average_order_value: {
		title: "Average order value",
		sql: `SELECT COUNT(*)::int AS orders,
			COALESCE(SUM(total), 0)::float8 AS revenue,
			COALESCE(AVG(total), 0)::float8 AS average_order_value
			FROM (
				SELECT o.order_id, SUM(${LINE_TOTAL}) AS total
				FROM orders o JOIN order_items oi
					ON oi.org_id = o.org_id AND oi.order_id = o.order_id
				WHERE o.org_id = $1
				GROUP BY o.order_id
			) AS per_order`,
	},
	quantity_sold_by_product: {
		title: "Quantity sold by product",
		sql: `SELECT p.name AS product, SUM(oi.quantity)::int AS quantity
			FROM order_items oi JOIN products p
				ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			WHERE oi.org_id = $1
			GROUP BY p.name ORDER BY quantity DESC, p.name`,
	},
	customers_by_city: {
		title: "Customers by city",
		sql: `SELECT city, COUNT(*)::int AS customers
			FROM customers WHERE org_id = $1
			GROUP BY city ORDER BY customers DESC, city`,
	},
	repeat_customers: {
		title: "Customers with more than one order",
		sql: `SELECT c.name AS customer, COUNT(DISTINCT o.order_id)::int AS orders,
			SUM(${LINE_TOTAL})::float8 AS revenue
			FROM orders o
			JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY c.name
			HAVING COUNT(DISTINCT o.order_id) > 1
			ORDER BY orders DESC, revenue DESC LIMIT 10`,
	},
	largest_orders: {
		title: "Largest orders by value",
		sql: `SELECT o.order_id, o.order_date::text AS order_date,
			c.name AS customer, SUM(${LINE_TOTAL})::float8 AS total
			FROM orders o
			JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY o.order_id, o.order_date, c.name
			ORDER BY total DESC LIMIT 10`,
	},
};

export interface SchemaTable {
	table: string;
	columns: Array<{ name: string; type: string; nullable: boolean }>;
	primaryKey: string[];
	foreignKeys: Array<{ column: string; references: string }>;
}

/** describe_schema: the normalized tables, their columns and their keys. */
export async function describeSchema(exec: QueryExecutor): Promise<SchemaTable[]> {
	const columns = await exec.query<{
		table_name: string;
		column_name: string;
		data_type: string;
		is_nullable: string;
	}>(
		`SELECT table_name, column_name, data_type, is_nullable
		 FROM information_schema.columns
		 WHERE table_schema = 'public'
		 ORDER BY table_name, ordinal_position`,
	);
	const pks = await exec.query<{ table_name: string; column_name: string }>(
		`SELECT kcu.table_name, kcu.column_name
		 FROM information_schema.table_constraints tc
		 JOIN information_schema.key_column_usage kcu
		   ON kcu.constraint_name = tc.constraint_name
		  AND kcu.table_schema = tc.table_schema
		 WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public'
		 ORDER BY kcu.table_name, kcu.ordinal_position`,
	);
	const fks = await exec.query<{
		table_name: string;
		column_name: string;
		referenced: string;
	}>(
		`SELECT kcu.table_name, kcu.column_name,
			ccu.table_name || '(' || ccu.column_name || ')' AS referenced
		 FROM information_schema.table_constraints tc
		 JOIN information_schema.key_column_usage kcu
		   ON kcu.constraint_name = tc.constraint_name
		  AND kcu.table_schema = tc.table_schema
		 JOIN information_schema.constraint_column_usage ccu
		   ON ccu.constraint_name = tc.constraint_name
		  AND ccu.table_schema = tc.table_schema
		 WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
		 ORDER BY kcu.table_name, kcu.column_name`,
	);
	const tables = new Map<string, SchemaTable>();
	for (const col of columns) {
		if (!tables.has(col.table_name)) {
			tables.set(col.table_name, {
				table: col.table_name,
				columns: [],
				primaryKey: [],
				foreignKeys: [],
			});
		}
		tables.get(col.table_name)!.columns.push({
			name: col.column_name,
			type: col.data_type,
			nullable: col.is_nullable === "YES",
		});
	}
	for (const pk of pks) tables.get(pk.table_name)?.primaryKey.push(pk.column_name);
	for (const fk of fks) {
		tables.get(fk.table_name)?.foreignKeys.push({
			column: fk.column_name,
			references: fk.referenced,
		});
	}
	return [...tables.values()];
}

/** Run one named business question for one company. */
export async function answerQuestion(
	exec: QueryExecutor,
	orgId: string,
	question: QuestionName,
): Promise<Array<Record<string, unknown>>> {
	return forTenant(exec, orgId, (tx) => tx.query(QUESTIONS[question].sql, [orgId]));
}

export interface DesignComparison {
	question: QuestionName;
	flatRows: Array<Record<string, unknown>>;
	normalizedRows: Array<Record<string, unknown>>;
	anomalies: string[];
}

/**
 * The flat version of a question: the same totals computed straight
 * from staging.flat_sales. Only a few questions have a meaningful flat
 * form; the rest fall back to monthly_revenue for the totals comparison
 * and still report the anomaly checks.
 */
const FLAT_QUESTIONS: Partial<Record<QuestionName, string>> = {
	monthly_revenue: `SELECT to_char(order_date, 'YYYY-MM') AS month,
		COUNT(DISTINCT order_id)::int AS orders,
		SUM(quantity * unit_price)::float8 AS revenue
		FROM staging.flat_sales WHERE org_id = $1
		GROUP BY month ORDER BY month`,
	top_products: `SELECT product_name AS product, SUM(quantity)::int AS quantity,
		SUM(quantity * unit_price)::float8 AS revenue
		FROM staging.flat_sales WHERE org_id = $1
		GROUP BY product_name ORDER BY revenue DESC LIMIT 10`,
	best_customers: `SELECT customer_name AS customer, customer_city AS city,
		COUNT(DISTINCT order_id)::int AS orders,
		SUM(quantity * unit_price)::float8 AS revenue
		FROM staging.flat_sales WHERE org_id = $1
		GROUP BY customer_name, customer_city ORDER BY revenue DESC LIMIT 10`,
};

/**
 * compare_designs: run one question both ways and list the concrete
 * anomalies the flat table contains for this company — customers with
 * more than one city, products with more than one price, and cells
 * holding several products at once. In the normalized tables each of
 * these counts is zero by construction (one row per fact, constraints
 * on top), which is the whole lesson of the step.
 */
export async function compareDesigns(
	exec: QueryExecutor,
	orgId: string,
	question: QuestionName,
): Promise<DesignComparison> {
	return forTenant(exec, orgId, async (tx) => compareDesignsInTenant(tx, orgId, question));
}

async function compareDesignsInTenant(
	exec: QueryExecutor,
	orgId: string,
	question: QuestionName,
): Promise<DesignComparison> {
	const flatSql = FLAT_QUESTIONS[question] ?? FLAT_QUESTIONS.monthly_revenue!;
	const flatRows = await exec.query(flatSql, [orgId]);
	const normalizedRows = await exec.query(QUESTIONS[question].sql, [orgId]);

	const anomalies: string[] = [];
	const cityConflicts = await exec.query<{ customer: string; cities: number }>(
		`SELECT customer_name AS customer, COUNT(DISTINCT customer_city)::int AS cities
		 FROM staging.flat_sales WHERE org_id = $1
		 GROUP BY customer_name HAVING COUNT(DISTINCT customer_city) > 1
		 ORDER BY customer_name`,
		[orgId],
	);
	for (const row of cityConflicts) {
		anomalies.push(
			`Update anomaly: customer "${row.customer}" has ${row.cities} different cities in the flat table; in the normalized design customers.city is stored once, so it can only ever have one value.`,
		);
	}
	const priceConflicts = await exec.query<{ product: string; prices: number }>(
		`SELECT product_name AS product, COUNT(DISTINCT unit_price)::int AS prices
		 FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%,%'
		 GROUP BY product_name HAVING COUNT(DISTINCT unit_price) > 1
		 ORDER BY product_name`,
		[orgId],
	);
	for (const row of priceConflicts) {
		anomalies.push(
			`Inconsistent fact: product "${row.product}" is sold at ${row.prices} different prices in the flat table with no way to say which is the catalog price; in the normalized design products.unit_price is stored once (order lines keep the price at the time of sale on purpose).`,
		);
	}
	const multiCells = await exec.query<{ cells: number }>(
		`SELECT COUNT(*)::int AS cells FROM staging.flat_sales
		 WHERE org_id = $1 AND product_name LIKE '%,%'`,
		[orgId],
	);
	if ((multiCells[0]?.cells ?? 0) > 0) {
		anomalies.push(
			`1NF violation: ${multiCells[0]!.cells} flat row(s) hold several products in one cell, so those sales cannot be counted per product at all; the normalized order_items hold exactly one product per row.`,
		);
	}
	const flatTotal = await exec.query<{ revenue: number }>(
		`SELECT COALESCE(SUM(quantity * unit_price), 0)::float8 AS revenue
		 FROM staging.flat_sales WHERE org_id = $1`,
		[orgId],
	);
	const normalizedTotal = await exec.query<{ revenue: number }>(
		`SELECT COALESCE(SUM(quantity * unit_price), 0)::float8 AS revenue
		 FROM order_items WHERE org_id = $1`,
		[orgId],
	);
	if (flatTotal[0] && normalizedTotal[0] && flatTotal[0].revenue !== normalizedTotal[0].revenue) {
		anomalies.push(
			`Totals drift: the flat table's total revenue is ${flatTotal[0].revenue} but the normalized tables total ${normalizedTotal[0].revenue} — the multi-product cells and split rows are counted differently, so the two designs do not even agree on the year's revenue.`,
		);
	}
	return { question, flatRows, normalizedRows, anomalies };
}

// --- Step 07: production data tools ------------------------------------------

/** SQL for create_order, exported so the query check can scan it. */
export const CREATE_ORDER_SQL = {
	customer: `SELECT customer_id FROM customers
		WHERE org_id = $1 AND customer_id = $2`,
	product: `SELECT product_id, name, reorder_point,
			unit_price::float8 AS unit_price FROM products
		WHERE org_id = $1 AND product_id = $2`,
	// Step 21: a sale takes stock off the shelf in the SAME
	// transaction as the order (see createOrder). Ensure + lock the
	// stock row first — the same pattern adjustStock uses in
	// src/db/inventory.ts — so concurrent orders serialize and the
	// insufficient-stock check reads the latest level.
	ensureStock: `INSERT INTO stock_levels (org_id, product_id, quantity_on_hand)
		VALUES ($1, $2, 0) ON CONFLICT (org_id, product_id) DO NOTHING`,
	lockStock: `SELECT quantity_on_hand FROM stock_levels
		WHERE org_id = $1 AND product_id = $2 FOR UPDATE`,
	decrementStock: `UPDATE stock_levels
		SET quantity_on_hand = quantity_on_hand - $3, updated_at = now()
		WHERE org_id = $1 AND product_id = $2`,
	// 'sale' is an allowed movement_type since migration 0013.
	insertSaleMovement: `INSERT INTO stock_movements
			(org_id, movement_id, product_id, movement_type, quantity_delta, reference)
		VALUES ($1, $2, $3, 'sale', $4, $5)`,
	insertOrder: `INSERT INTO orders (org_id, order_id, customer_id, order_date)
		VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE))`,
	insertItem: `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
		VALUES ($1, $2, $3, $4, $5)`,
	readBack: `SELECT o.order_id, o.order_date::text AS order_date,
			o.customer_id, c.name AS customer_name,
			COUNT(oi.product_id)::int AS items,
			COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total
		FROM orders o
		JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
		LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1 AND o.order_id = $2
		GROUP BY o.order_id, o.order_date, o.customer_id, c.name`,
} as const;

/**
 * Every fixed business SQL statement in this layer, for the query
 * check in the test suite: each one MUST carry an org_id filter, so a
 * future query that forgets its company filter fails the tests even
 * though RLS would still hide the other company's rows (lesson 19.12:
 * the data matrix cannot catch that bug; a check of the queries
 * themselves can).
 */
export const BUSINESS_SQL: string[] = [
	...Object.values(QUESTIONS).map((q) => q.sql),
	...Object.values(FLAT_QUESTIONS).filter((sql): sql is string => typeof sql === "string"),
	...Object.values(CREATE_ORDER_SQL),
];

// --- list_orders: filters + cursor pagination --------------------------------

export interface ListOrdersFilters {
	fromDate?: string;
	toDate?: string;
	customerId?: string;
	productId?: string;
	limit: number;
	cursor?: string;
}

export interface OrderSummaryRow {
	[key: string]: unknown;
	order_id: string;
	order_date: string;
	customer_id: string;
	customer_name: string;
	items: number;
	total: number;
}

/** Opaque cursor: base64url of "<order_date>|<order_id>" of the last row of a page. */
export function encodeOrderCursor(row: { order_date: string; order_id: string }): string {
	return Buffer.from(`${row.order_date}|${row.order_id}`, "utf8").toString("base64url");
}

export function decodeOrderCursor(cursor: string): { date: string; orderId: string } {
	let decoded: string;
	try {
		decoded = Buffer.from(cursor, "base64url").toString("utf8");
	} catch {
		throw new ToolDataError("The pagination cursor is not valid. Start again without a cursor.");
	}
	const [date, orderId] = decoded.split("|");
	if (!date || !orderId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
		throw new ToolDataError("The pagination cursor is not valid. Start again without a cursor.");
	}
	return { date, orderId };
}

const LIST_ORDERS_SQL = `SELECT o.order_id, o.order_date::text AS order_date,
		o.customer_id, c.name AS customer_name,
		COUNT(oi.product_id)::int AS items,
		COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS total
	FROM orders o
	JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
	LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
	WHERE o.org_id = $1
		AND ($2::date IS NULL OR o.order_date >= $2::date)
		AND ($3::date IS NULL OR o.order_date <= $3::date)
		AND ($4::text IS NULL OR o.customer_id = $4)
		AND ($5::text IS NULL OR EXISTS (
			SELECT 1 FROM order_items f
			WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $5))
		AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
	GROUP BY o.order_id, o.order_date, o.customer_id, c.name
	ORDER BY o.order_date DESC, o.order_id DESC
	LIMIT $8`;

BUSINESS_SQL.push(LIST_ORDERS_SQL);

/**
 * Server-computed totals over ALL orders matching the list_orders
 * filters (not just the returned page, cursor ignored). This exists
 * so the model never has to borrow whole-company monthly totals from
 * get_sales_summary when answering about one customer: with a
 * customerId filter, filteredTotals and customerMonthly are that
 * customer's own numbers.
 */
export interface FilteredOrderTotals {
	[key: string]: unknown;
	orders: number;
	revenue: number;
}

export interface CustomerMonthlyRow {
	[key: string]: unknown;
	month: string;
	orders: number;
	revenue: number;
}

const FILTERED_TOTALS_SQL = `SELECT COUNT(DISTINCT o.order_id)::int AS orders,
		COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
	FROM orders o
	LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
	WHERE o.org_id = $1
		AND ($2::date IS NULL OR o.order_date >= $2::date)
		AND ($3::date IS NULL OR o.order_date <= $3::date)
		AND ($4::text IS NULL OR o.customer_id = $4)
		AND ($5::text IS NULL OR EXISTS (
			SELECT 1 FROM order_items f
			WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $5))`;

const CUSTOMER_MONTHLY_SQL = `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
		COUNT(DISTINCT o.order_id)::int AS orders,
		COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
	FROM orders o
	JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
	WHERE o.org_id = $1 AND o.customer_id = $2
	GROUP BY month ORDER BY month`;

BUSINESS_SQL.push(FILTERED_TOTALS_SQL, CUSTOMER_MONTHLY_SQL);

export async function listOrders(
	exec: QueryExecutor,
	orgId: string,
	filters: ListOrdersFilters,
): Promise<{
	orders: OrderSummaryRow[];
	nextCursor: string | null;
	filteredTotals: FilteredOrderTotals;
	customerMonthly: CustomerMonthlyRow[] | null;
}> {
	const after = filters.cursor ? decodeOrderCursor(filters.cursor) : null;
	return forTenant(exec, orgId, async (tx) => {
		// Fetch one extra row: its presence means there is a next page.
		const rows = await tx.query<OrderSummaryRow>(LIST_ORDERS_SQL, [
			orgId,
			filters.fromDate ?? null,
			filters.toDate ?? null,
			filters.customerId ?? null,
			filters.productId ?? null,
			after?.date ?? null,
			after?.orderId ?? null,
			filters.limit + 1,
		]);
		const page = rows.slice(0, filters.limit);
		const last = page[page.length - 1];
		const totals = await tx.query<FilteredOrderTotals>(FILTERED_TOTALS_SQL, [
			orgId,
			filters.fromDate ?? null,
			filters.toDate ?? null,
			filters.customerId ?? null,
			filters.productId ?? null,
		]);
		const customerMonthly = filters.customerId
			? await tx.query<CustomerMonthlyRow>(CUSTOMER_MONTHLY_SQL, [orgId, filters.customerId])
			: null;
		return {
			orders: page,
			nextCursor: rows.length > filters.limit && last ? encodeOrderCursor(last) : null,
			filteredTotals: totals[0] ?? { orders: 0, revenue: 0 },
			customerMonthly,
		};
	});
}

// --- get_sales_summary: totals by month, product or customer ------------------

export const SUMMARY_GROUPINGS = ["month", "product", "customer"] as const;
export type SummaryGrouping = (typeof SUMMARY_GROUPINGS)[number];

const SUMMARY_SQL: Record<SummaryGrouping, string> = {
	month: `SELECT to_char(o.order_date, 'YYYY-MM') AS key,
			to_char(o.order_date, 'YYYY-MM') AS label,
			COUNT(DISTINCT o.order_id)::int AS orders,
			COALESCE(SUM(oi.quantity), 0)::int AS quantity,
			COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
		FROM orders o
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
		AND ($2::int IS NULL OR o.order_date >= (date_trunc('month', CURRENT_DATE) - (($2 - 1) || ' months')::interval)::date)
		GROUP BY key, label ORDER BY key`,
	product: `SELECT p.product_id AS key, p.name AS label,
			COUNT(DISTINCT oi.order_id)::int AS orders,
			COALESCE(SUM(oi.quantity), 0)::int AS quantity,
			COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
		FROM order_items oi
		JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
		WHERE oi.org_id = $1
		AND ($2::int IS NULL OR o.order_date >= (date_trunc('month', CURRENT_DATE) - (($2 - 1) || ' months')::interval)::date)
		GROUP BY p.product_id, p.name ORDER BY revenue DESC, p.name`,
	customer: `SELECT c.customer_id AS key, c.name AS label,
			COUNT(DISTINCT o.order_id)::int AS orders,
			COALESCE(SUM(oi.quantity), 0)::int AS quantity,
			COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float8 AS revenue
		FROM orders o
		JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
		AND ($2::int IS NULL OR o.order_date >= (date_trunc('month', CURRENT_DATE) - (($2 - 1) || ' months')::interval)::date)
		GROUP BY c.customer_id, c.name ORDER BY revenue DESC, c.name`,
};

// Totals orders must count each order ONCE. Summing the per-group
// orders double-counts an order with lines in several groups
// (product grouping: one order, two products, counted twice), so
// the distinct count comes from its own query with the same filter.
const SUMMARY_TOTALS_SQL = `SELECT COUNT(DISTINCT o.order_id)::int AS orders
	FROM orders o
	JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
		AND ($2::int IS NULL OR o.order_date >= (date_trunc('month', CURRENT_DATE) - (($2 - 1) || ' months')::interval)::date)`;

BUSINESS_SQL.push(...Object.values(SUMMARY_SQL), SUMMARY_TOTALS_SQL);

export interface SalesSummary {
	groupBy: SummaryGrouping;
	rows: Array<{ key: string; label: string; orders: number; quantity: number; revenue: number }>;
	totals: { orders: number; quantity: number; revenue: number };
}

export async function getSalesSummary(
	exec: QueryExecutor,
	orgId: string,
	groupBy: SummaryGrouping,
	options: { months?: number } = {},
): Promise<SalesSummary> {
	// months = trailing calendar months including the current one
	// (3 = "last quarter"); omitted = all time. Anything else is a
	// caller bug, refused rather than silently treated as all-time.
	const months = options.months ?? null;
	if (months !== null && (!Number.isInteger(months) || months < 1 || months > 120)) {
		throw new ToolDataError("Summary period must be a whole number of months between 1 and 120, or omitted for all time.");
	}
	return forTenant(exec, orgId, async (tx) => {
		const rows = await tx.query<SalesSummary["rows"][number]>(SUMMARY_SQL[groupBy], [orgId, months]);
		const totalsRows = await tx.query<{ orders: number }>(SUMMARY_TOTALS_SQL, [orgId, months]);
		return {
			groupBy,
			rows,
			totals: {
				orders: totalsRows[0]?.orders ?? 0,
				quantity: rows.reduce((sum, row) => sum + row.quantity, 0),
				revenue: rows.reduce((sum, row) => sum + row.revenue, 0),
			},
		};
	});
}

// --- create_order: validated, transactional, tenant-scoped --------------------

export interface CreateOrderInput {
	customerId: string;
	orderDate?: string;
	items: Array<{ productId: string; quantity: number }>;
}

export interface CreatedOrder {
	/**
	 * Step 15/21: outbox events written in the same transaction —
	 * order.created, sales.threshold_reached when the month crossed
	 * the company threshold, and stock.low for any item this sale
	 * left at/below its reorder point.
	 */
	eventIds: Array<{
		eventId: string;
		name: "order.created" | "sales.threshold_reached" | "stock.low";
	}>;
	orderId: string;
	orderDate: string;
	customerId: string;
	customerName: string;
	items: number;
	total: number;
}

/**
 * Create one order for the caller's company, in ONE transaction
 * (through forTenant, so RLS is armed with the caller's company):
 * validate the customer and every product against the caller's own
 * company, copy each product's CURRENT catalog price into
 * unit_price (the price at the time of sale, as designed in step 5),
 * take each item's quantity OFF the shelf (step 21: stock_levels
 * decrement + a 'sale' row in the stock_movements ledger, reference
 * = this order's id), insert the order and its items, and read the
 * order back. If any item has insufficient stock the WHOLE order is
 * refused with a clear error and nothing is written — no order, no
 * items, no movement, no partial decrement. An item this sale leaves
 * at/below its reorder point emits stock.low in the same
 * transaction. Any failure rolls the whole transaction back — no
 * half-written order can survive. "Not found" is identical for a
 * missing id and another company's id, so the tool cannot be used
 * to probe other companies.
 *
 * submit_draft (src/draft.ts) creates its order through this same
 * function, so drafts decrement stock exactly like create_order.
 * Bulk CSV import (src/imports.ts) deliberately does NOT come
 * through here and does NOT decrement: those are historical orders
 * being recorded after the fact, and their stock already left the
 * shelf when the sale originally happened.
 */
export async function createOrder(
	exec: QueryExecutor,
	orgId: string,
	input: CreateOrderInput,
): Promise<CreatedOrder> {
	if (input.items.length === 0) {
		throw new ToolDataError("An order needs at least one item. Add an item and try again.");
	}
	const seen = new Set<string>();
	for (const item of input.items) {
		if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) {
			throw new ToolDataError(
				`Quantity for product ${item.productId} must be a whole number between 1 and 1000.`,
			);
		}
		if (seen.has(item.productId)) {
			throw new ToolDataError(
				`Product ${item.productId} appears twice. Combine its quantities into one item and try again.`,
			);
		}
		seen.add(item.productId);
	}
	const orderId = `ord-${crypto.randomUUID()}`;
	return forTenant(exec, orgId, async (tx) => {
		const customers = await tx.query<{ customer_id: string }>(CREATE_ORDER_SQL.customer, [
			orgId,
			input.customerId,
		]);
		if (customers.length === 0) {
			throw new ToolDataError("Customer not found in your company. Check the customer id and try again.");
		}
		const priced: Array<{
			productId: string;
			name: string;
			reorderPoint: number;
			quantity: number;
			unitPrice: number;
		}> = [];
		for (const item of input.items) {
			const products = await tx.query<{
				product_id: string;
				name: string;
				reorder_point: number;
				unit_price: number;
			}>(CREATE_ORDER_SQL.product, [orgId, item.productId]);
			if (products.length === 0) {
				throw new ToolDataError("Product not found in your company. Check the product id and try again.");
			}
			priced.push({
				productId: item.productId,
				name: products[0]!.name,
				reorderPoint: products[0]!.reorder_point,
				quantity: item.quantity,
				unitPrice: products[0]!.unit_price,
			});
		}
		// Step 21: take the sold units off the shelf BEFORE writing
		// the order, still inside this transaction. Every product was
		// validated above, so a refusal here is only ever about stock.
		// Locking each stock row (adjustStock's pattern) serializes
		// concurrent orders of the same product; the check then reads
		// the latest level, and stock can never go negative. A throw
		// rolls back every decrement already made for earlier items.
		const afterSale: Array<{
			productId: string;
			name: string;
			quantityOnHand: number;
			reorderPoint: number;
		}> = [];
		for (const item of priced) {
			await tx.query(CREATE_ORDER_SQL.ensureStock, [orgId, item.productId]);
			const locked = await tx.query<{ quantity_on_hand: number }>(
				CREATE_ORDER_SQL.lockStock,
				[orgId, item.productId],
			);
			const onHand = locked[0]!.quantity_on_hand;
			if (onHand < item.quantity) {
				throw new ToolDataError(
					`Insufficient stock for ${item.name}: ${onHand} on hand, ${item.quantity} requested. ` +
						"The whole order was refused and nothing was written. " +
						"Reduce the quantity, receive a delivery, or adjust stock first, then try again.",
				);
			}
			await tx.query(CREATE_ORDER_SQL.decrementStock, [orgId, item.productId, item.quantity]);
			await tx.query(CREATE_ORDER_SQL.insertSaleMovement, [
				orgId,
				`mov-${crypto.randomUUID()}`,
				item.productId,
				-item.quantity,
				orderId,
			]);
			afterSale.push({
				productId: item.productId,
				name: item.name,
				quantityOnHand: onHand - item.quantity,
				reorderPoint: item.reorderPoint,
			});
		}
		await tx.query(CREATE_ORDER_SQL.insertOrder, [orgId, orderId, input.customerId, input.orderDate ?? null]);
		for (const item of priced) {
			await tx.query(CREATE_ORDER_SQL.insertItem, [
				orgId,
				orderId,
				item.productId,
				item.quantity,
				item.unitPrice,
			]);
		}
		const rows = await tx.query<{
			order_id: string;
			order_date: string;
			customer_id: string;
			customer_name: string;
			items: number;
			total: number;
		}>(CREATE_ORDER_SQL.readBack, [orgId, orderId]);
		const row = rows[0]!;
		// Step 15: the event rows join THIS transaction (transactional
		// outbox) — commit together or not at all.
		const orderEventIds = await emitOrderEvents(tx, orgId, {
			orderId: row.order_id,
			orderDate: row.order_date,
			customerId: row.customer_id,
			customerName: row.customer_name,
			items: row.items,
			total: row.total,
		});
		// Step 21: a sale that leaves an item at/below its reorder
		// point announces stock.low in the same transaction, deduped
		// per order so a later sale at the same level re-fires.
		const stockLowEventIds = await emitStockLow(tx, orgId, afterSale, orderId);
		return {
			eventIds: [...orderEventIds, ...stockLowEventIds],
			orderId: row.order_id,
			orderDate: row.order_date,
			customerId: row.customer_id,
			customerName: row.customer_name,
			items: row.items,
			total: row.total,
		};
	});
}
