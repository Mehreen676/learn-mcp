/**
 * Seed script: copy the demo company's sales data into YOUR company.
 *
 * The migrations load the sample data under the demo org ids
 * (`org-demo-a` / `org-demo-b`). Your signed-in account belongs to your
 * own company (its id is in your access token's org_id claim), so run
 * this once with that id to see the data through the tools:
 *
 *   DATABASE_URL=postgres://… TARGET_ORG_ID=<your company id> npm run db:seed:my-company
 *
 * Because every primary key includes org_id, the same customer /
 * product / order ids can be reused under your company without
 * colliding with the demo company's rows.
 */
import { Client } from "pg";

const databaseUrl = process.env.DATABASE_URL;
const targetOrgId = process.env.TARGET_ORG_ID;
const sourceOrgId = process.env.SOURCE_ORG_ID ?? "org-demo-a";
if (!databaseUrl || !targetOrgId) {
	console.error("Set DATABASE_URL and TARGET_ORG_ID in the environment and re-run.");
	process.exit(1);
}

const client = new Client({ connectionString: databaseUrl });
client.on("error", (error: Error) => {
	console.error("Neon connection error:", error.message);
});

await client.connect();
try {
	// Parents before children, so the composite foreign keys hold. Each
	// insert substitutes the target org id for the source one (org_id is
	// part of every key, so the rows cannot simply be copied as-is).
	await client.query("BEGIN");
	const copy = async (sql: string) => {
		await client.query(sql, [sourceOrgId, targetOrgId]);
	};
	await copy(
		`INSERT INTO customers (org_id, customer_id, name, email, city)
		 SELECT $2, customer_id, name, email, city FROM customers WHERE org_id = $1
		 ON CONFLICT DO NOTHING`,
	);
	await copy(
		`INSERT INTO categories (org_id, category_id, name)
		 SELECT $2, category_id, name FROM categories WHERE org_id = $1
		 ON CONFLICT DO NOTHING`,
	);
	await copy(
		`INSERT INTO products (org_id, product_id, category_id, name, unit_price)
		 SELECT $2, product_id, category_id, name, unit_price FROM products WHERE org_id = $1
		 ON CONFLICT DO NOTHING`,
	);
	await copy(
		`INSERT INTO orders (org_id, order_id, customer_id, order_date)
		 SELECT $2, order_id, customer_id, order_date FROM orders WHERE org_id = $1
		 ON CONFLICT DO NOTHING`,
	);
	await copy(
		`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
		 SELECT $2, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $1
		 ON CONFLICT DO NOTHING`,
	);
	// Also copy the flat table, so compare_designs works for your company.
	await copy(
		`INSERT INTO staging.flat_sales
			(org_id, order_id, order_date, customer_name, customer_email, customer_city,
			 product_name, category_name, unit_price, quantity)
		 SELECT $2, order_id, order_date, customer_name, customer_email, customer_city,
			 product_name, category_name, unit_price, quantity
		 FROM staging.flat_sales WHERE org_id = $1`,
	);
	await client.query("COMMIT");
	console.log(`Copied company ${sourceOrgId} -> ${targetOrgId}`);
} finally {
	await client.end();
}
