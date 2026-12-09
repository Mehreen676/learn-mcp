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

export interface QueryExecutor {
	query<Row extends Record<string, unknown>>(
		sql: string,
		params?: unknown[],
	): Promise<Row[]>;
}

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
	return exec.query(QUESTIONS[question].sql, [orgId]);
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
	const flatSql = FLAT_QUESTIONS[question] ?? FLAT_QUESTIONS.monthly_revenue!;
	const flatRows = await exec.query(flatSql, [orgId]);
	const normalizedRows = await answerQuestion(exec, orgId, question);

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
