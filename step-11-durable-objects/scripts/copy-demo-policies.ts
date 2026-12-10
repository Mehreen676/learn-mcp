/**
 * Follow-up seed: copy the demo company's POLICY LIBRARY (documents +
 * embedded passages) and its product-description embeddings into YOUR
 * company.
 *
 * Why this exists: `db:seed:my-company` copies the sales data, and
 * `npm run embed` embeds the policy documents — but only under the demo
 * org ids (`org-demo-a` / `org-demo-b`), because that is where the seed
 * files live. Your own company therefore starts with an EMPTY policy
 * library, and `search_sales_policy` honestly abstains for it. Run this
 * once, after both the seed and the embed, to give your company the
 * same library the demo company has:
 *
 *   DATABASE_URL=<your step-08 shared owner connection string>
 *   TARGET_ORG_ID=<your company id>
 *   npx tsx scripts/copy-demo-policies.ts
 *
 * Row-level security is FORCED on the policy tables, so — exactly like
 * copy-demo-company.ts — the copy runs in two phases: read the source
 * company's rows in a transaction scoped to the SOURCE company, then
 * insert them in a second transaction scoped to the TARGET company.
 * The embeddings are copied as-is: they were computed by the real model
 * during `npm run embed`, and a copied vector is the same vector.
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
	// Phase 1: read the source company's library, scoped to the source.
	await client.query("BEGIN");
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [sourceOrgId]);
	const documents = (
		await client.query(
			"SELECT document_id, title, source_text FROM policy_documents WHERE org_id = $1",
			[sourceOrgId],
		)
	).rows as Array<{ document_id: string; title: string; source_text: string }>;
	const passages = (
		await client.query(
			"SELECT document_id, line, content, embedding FROM policy_passages WHERE org_id = $1",
			[sourceOrgId],
		)
	).rows as Array<{ document_id: string; line: number; content: string; embedding: string }>;
	const productEmbeddings = (
		await client.query(
			"SELECT name, description_embedding FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL",
			[sourceOrgId],
		)
	).rows as Array<{ name: string; description_embedding: string }>;
	await client.query("COMMIT");

	if (documents.length === 0) {
		console.error(
			`No policy documents found under ${sourceOrgId}. Run 'npm run embed' first, then re-run this script.`,
		);
		process.exit(1);
	}

	// Phase 2: insert them under the target company, scoped to it.
	await client.query("BEGIN");
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);
	for (const doc of documents) {
		await client.query(
			`INSERT INTO policy_documents (org_id, document_id, title, source_text)
			 VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
			[targetOrgId, doc.document_id, doc.title, doc.source_text],
		);
	}
	for (const passage of passages) {
		await client.query(
			`INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
			 VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
			[targetOrgId, passage.document_id, passage.line, passage.content, passage.embedding],
		);
	}
	let updatedProducts = 0;
	for (const product of productEmbeddings) {
		const result = await client.query(
			`UPDATE products SET description_embedding = $1
			 WHERE org_id = $2 AND name = $3 AND description_embedding IS NULL`,
			[product.description_embedding, targetOrgId, product.name],
		);
		updatedProducts += result.rowCount ?? 0;
	}
	await client.query("COMMIT");

	console.log(
		`Copied ${documents.length} policy document(s) and ${passages.length} passage(s) ` +
			`from ${sourceOrgId} to ${targetOrgId}; filled description embeddings for ${updatedProducts} product(s).`,
	);
} finally {
	await client.end();
}
