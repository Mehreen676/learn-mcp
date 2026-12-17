/**
 * Seed script: copy the demo company's sales + inventory data into YOUR company.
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
 *
 * Step 07 note — row-level security is FORCED on every business table,
 * so this script sets the company the same way the tools do, with
 * set_config('app.tenant_id', …, true) per transaction. One
 * transaction can only hold one company, so the copy runs in two
 * phases: read the source company's rows in a transaction scoped to
 * the SOURCE company, then insert them in a second transaction
 * scoped to the TARGET company (the policies' WITH CHECK requires
 * the inserted rows' org_id to be the target).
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

// Parents before children, so the composite foreign keys hold.
const TABLES: Array<{ table: string; columns: string[] }> = [
	{ table: "customers", columns: ["customer_id", "name", "email", "city"] },
	{ table: "categories", columns: ["category_id", "name"] },
	{ table: "products", columns: ["product_id", "category_id", "name", "unit_price", "description", "sku", "unit", "reorder_point", "cost_price"] },
	// Step 21 inventory: suppliers before purchase orders, products
	// before stock levels / order lines / movements (FK order).
	{ table: "suppliers", columns: ["supplier_id", "name", "email", "phone", "lead_time_days", "notes"] },
	{ table: "stock_levels", columns: ["product_id", "quantity_on_hand"] },
	{ table: "purchase_orders", columns: ["po_id", "supplier_id", "status", "notes", "expected_date"] },
	{ table: "purchase_order_items", columns: ["po_id", "product_id", "quantity_ordered", "quantity_received", "unit_cost"] },
	{ table: "stock_movements", columns: ["movement_id", "product_id", "movement_type", "quantity_delta", "reference", "notes"] },
	{ table: "orders", columns: ["order_id", "customer_id", "order_date"] },
	{ table: "order_items", columns: ["order_id", "product_id", "quantity", "unit_price"] },
	{
		table: "staging.flat_sales",
		columns: [
			"order_id", "order_date", "customer_name", "customer_email", "customer_city",
			"product_name", "category_name", "unit_price", "quantity",
		],
	},
];

await client.connect();
try {
	// Phase 1: read the source company's rows, scoped to the source.
	await client.query("BEGIN");
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [sourceOrgId]);
	const staged: Array<{ spec: (typeof TABLES)[number]; rows: Array<Record<string, unknown>> }> = [];
	for (const spec of TABLES) {
		const result = await client.query(
			`SELECT ${spec.columns.join(", ")} FROM ${spec.table} WHERE org_id = $1`,
			[sourceOrgId],
		);
		staged.push({ spec, rows: result.rows as Array<Record<string, unknown>> });
	}
	await client.query("COMMIT");

	// Phase 2: insert them under the target company, scoped to it.
	await client.query("BEGIN");
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);
	for (const { spec, rows } of staged) {
		const placeholders = spec.columns.map((_, i) => `$${i + 2}`).join(", ");
		for (const row of rows) {
			await client.query(
				`INSERT INTO ${spec.table} (org_id, ${spec.columns.join(", ")})
				 VALUES ($1, ${placeholders}) ON CONFLICT DO NOTHING`,
				[targetOrgId, ...spec.columns.map((column) => row[column])],
			);
		}
	}
	await client.query("COMMIT");
	console.log(`Copied company ${sourceOrgId} -> ${targetOrgId}`);
} finally {
	await client.end();
}
