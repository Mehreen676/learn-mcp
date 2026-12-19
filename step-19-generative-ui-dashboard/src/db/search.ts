/**
 * Search by meaning (step 08): tenant-scoped semantic search over
 * policy passages and product descriptions, in the same database and
 * under the same forced RLS as every other business query.
 *
 * Every function here runs inside `forTenant` — the company comes
 * from the verified token (passed in as the TenantContext / orgId by
 * the tool layer, never from a tool argument), the transaction sets
 * `app.tenant_id`, and RLS hides every other company's passages even
 * if a query forgot its org filter. The queries ALSO carry the org
 * filter, like every query in src/db/queries.ts, and are listed in
 * SEARCH_SQL for the org-filter test scan.
 *
 * Retrieval contract (book lesson 19.15): a search returns up to
 * three passages, each with its document, line and similarity, so the
 * model can cite its source — or it ABSTAINS: no passages,
 * `abstained: true`, and a message telling the model to say the
 * policies don't cover the question. The closest wrong passage is
 * never offered as an answer.
 */
import { isAdmin, adminOnlyError, type TenantContext } from "../tenant";
import { SIMILARITY_THRESHOLD, vectorLiteral, type Embedder } from "./embeddings";
import { ToolDataError, forTenant, type QueryExecutor } from "./queries";

export const ABSTAIN_MESSAGE =
	"No passage in your company's policies is close enough to this question to answer it safely. " +
	"Tell the user: \"The policies don't cover this.\" Do not guess, do not answer from general knowledge, " +
	"and do not cite any other passage. Suggest they ask a manager of their company.";

export const MAX_POLICY_DOCUMENT_CHARS = 20_000;

export interface PolicyPassage {
	document: string;
	line: number;
	text: string;
	similarity: number;
}

export interface PolicySearchResult {
	passages: PolicyPassage[];
	abstained: boolean;
	message: string | null;
	threshold: number;
}

export interface ProductMatch {
	productId: string;
	name: string;
	description: string;
	/** Current catalog price (products.unit_price), in the company's currency. */
	unitPrice: number;
	similarity: number;
}

export interface ProductSearchResult {
	products: ProductMatch[];
	abstained: boolean;
	message: string | null;
	threshold: number;
}

/**
 * Split a policy document into one passage per rule. Rules are the
 * numbered lines ("1. …", "2) …"); a "# …" heading names the
 * document's title and is not a passage. A document with no numbered
 * lines falls back to one passage per non-empty line, so a plainly
 * written document still loads — with line numbers a person can cite.
 */
export function splitDocument(content: string): { title: string; passages: Array<{ line: number; text: string }> } {
	const lines = content.split(/\r?\n/);
	let title = "";
	const numbered: Array<{ line: number; text: string }> = [];
	const plain: string[] = [];
	for (const raw of lines) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith("#")) {
			if (!title) title = line.replace(/^#+\s*/, "");
			continue;
		}
		const match = line.match(/^(\d+)[.)]\s+(.*)$/);
		if (match) numbered.push({ line: Number(match[1]), text: match[2]!.trim() });
		else plain.push(line);
	}
	if (numbered.length > 0) return { title, passages: numbered };
	return { title, passages: plain.map((text, index) => ({ line: index + 1, text })) };
}

const SEARCH_POLICY_SQL = `SELECT document_id AS document, line, content AS text,
		1 - (embedding <=> $2::vector) AS similarity
	FROM policy_passages
	WHERE org_id = $1 AND embedding IS NOT NULL
	ORDER BY embedding <=> $2::vector
	LIMIT 3`;

const FIND_PRODUCTS_SQL = `SELECT product_id, name, description, unit_price::float8 AS unit_price,
		1 - (description_embedding <=> $2::vector) AS similarity
	FROM products
	WHERE org_id = $1 AND description_embedding IS NOT NULL
	ORDER BY description_embedding <=> $2::vector
	LIMIT 3`;

/** Every fixed search SQL statement, for the org-filter test scan. */
export const SEARCH_SQL: string[] = [SEARCH_POLICY_SQL, FIND_PRODUCTS_SQL];

type PassageRow = { document: string; line: number; text: string; similarity: number | string };
type ProductRow = { product_id: string; name: string; description: string | null; unit_price: number | string; similarity: number | string };

function roundSimilarity(value: number | string): number {
	return Math.round(Number(value) * 1000) / 1000;
}

/** search_sales_policy: the three nearest passages for the caller's company, or an abstention. */
export async function searchSalesPolicy(
	exec: QueryExecutor,
	orgId: string,
	embedder: Embedder,
	question: string,
): Promise<PolicySearchResult> {
	const [vector] = await embedder.embed([question]);
	const literal = vectorLiteral(vector!);
	const rows = await forTenant(exec, orgId, (tx) =>
		tx.query<PassageRow>(SEARCH_POLICY_SQL, [orgId, literal]),
	);
	const passages = rows
		.map((row) => ({
			document: row.document,
			line: Number(row.line),
			text: row.text,
			similarity: roundSimilarity(row.similarity),
		}))
		.filter((passage) => passage.similarity >= SIMILARITY_THRESHOLD);
	if (passages.length === 0) {
		return { passages: [], abstained: true, message: ABSTAIN_MESSAGE, threshold: SIMILARITY_THRESHOLD };
	}
	return { passages, abstained: false, message: null, threshold: SIMILARITY_THRESHOLD };
}

/** find_products: products whose descriptions are nearest in meaning to the query, company-scoped. */
export async function findProducts(
	exec: QueryExecutor,
	orgId: string,
	embedder: Embedder,
	query: string,
): Promise<ProductSearchResult> {
	const [vector] = await embedder.embed([query]);
	const literal = vectorLiteral(vector!);
	const rows = await forTenant(exec, orgId, (tx) =>
		tx.query<ProductRow>(FIND_PRODUCTS_SQL, [orgId, literal]),
	);
	const products = rows
		.map((row) => ({
			productId: row.product_id,
			name: row.name,
			// A product seeded without description text has NULL here; the
			// output schema promises a string, so never emit null.
			description: row.description ?? "",
			unitPrice: Number(row.unit_price),
			similarity: roundSimilarity(row.similarity),
		}))
		.filter((product) => product.similarity >= SIMILARITY_THRESHOLD);
	if (products.length === 0) {
		return {
			products: [],
			abstained: true,
			message:
				"No product in your company's catalog is close enough in meaning to that description. " +
				"Tell the user the catalog doesn't seem to cover it; do not invent a product.",
			threshold: SIMILARITY_THRESHOLD,
		};
	}
	return { products, abstained: false, message: null, threshold: SIMILARITY_THRESHOLD };
}

/**
 * Store one document for one company, replacing its previous version,
 * in ONE forTenant transaction: upsert the document row, delete its
 * old passages, insert the new embedded passages. RLS WITH CHECK
 * refuses any row naming another company.
 */
export async function storePolicyDocument(
	exec: QueryExecutor,
	orgId: string,
	embedder: Embedder,
	documentId: string,
	content: string,
): Promise<{ document: string; passages: number }> {
	const { title, passages } = splitDocument(content);
	if (passages.length === 0) {
		throw new ToolDataError("The document has no rules in it. Write at least one numbered rule and try again.");
	}
	const vectors = await embedder.embed(passages.map((passage) => passage.text));
	await forTenant(exec, orgId, async (tx) => {
		await tx.query(
			`INSERT INTO policy_documents (org_id, document_id, title, source_text, updated_at)
			 VALUES ($1, $2, $3, $4, now())
			 ON CONFLICT (org_id, document_id) DO UPDATE SET
				title = EXCLUDED.title, source_text = EXCLUDED.source_text, updated_at = EXCLUDED.updated_at`,
			[orgId, documentId, title || documentId, content],
		);
		await tx.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
		for (const [index, passage] of passages.entries()) {
			await tx.query(
				`INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
				 VALUES ($1, $2, $3, $4, $5::vector)`,
				[orgId, documentId, passage.line, passage.text, vectorLiteral(vectors[index]!)],
			);
		}
	});
	return { document: documentId, passages: passages.length };
}

/**
 * add_policy_document (admin only): the role check lives here, in the
 * data layer, as well as in the tool, so no caller can reach the
 * write without it. Members get the same 403-style error text as
 * every other admin-only tool in this server.
 */
export async function addPolicyDocument(
	exec: QueryExecutor,
	ctx: TenantContext,
	embedder: Embedder,
	documentId: string,
	content: string,
): Promise<{ document: string; passages: number }> {
	if (!isAdmin(ctx)) {
		throw new ToolDataError(adminOnlyError(ctx, "add_policy_document"));
	}
	if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(documentId)) {
		throw new ToolDataError(
			"document must be a short document id in lowercase letters, digits and hyphens, such as \"discounts\" or \"credit-terms\".",
		);
	}
	if (content.length > MAX_POLICY_DOCUMENT_CHARS) {
		throw new ToolDataError(
			`The document is too large (${content.length} characters; the limit is ${MAX_POLICY_DOCUMENT_CHARS}). Split it into smaller documents and add them one at a time.`,
		);
	}
	return storePolicyDocument(exec, ctx.orgId, embedder, documentId, content);
}

/** Embed every product description that has none yet (or all, with `force`), for one company. */
export async function embedProductDescriptions(
	exec: QueryExecutor,
	orgId: string,
	embedder: Embedder,
	force = false,
): Promise<number> {
	const products = await forTenant(exec, orgId, (tx) =>
		tx.query<{ product_id: string; description: string }>(
			`SELECT product_id, description FROM products
			 WHERE org_id = $1 AND description IS NOT NULL
			 ${force ? "" : "AND description_embedding IS NULL"}
			 ORDER BY product_id`,
			[orgId],
		),
	);
	if (products.length === 0) return 0;
	const vectors = await embedder.embed(products.map((product) => product.description));
	await forTenant(exec, orgId, async (tx) => {
		for (const [index, product] of products.entries()) {
			await tx.query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2", [
				orgId,
				product.product_id,
				vectorLiteral(vectors[index]!),
			]);
		}
	});
	return products.length;
}
