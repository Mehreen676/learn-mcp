/**
 * Embeddings (step 08) — text turned into a 1,024-number vector so
 * texts with similar meaning get similar numbers, searched with
 * pgvector's cosine distance in the same Neon database, under the
 * same RLS, as the rest of the business data (AGENTS.md: no separate
 * vector database).
 *
 * The embedding service sits behind the `Embedder` interface, exactly
 * like step 05's QueryExecutor pattern, so it is swappable by
 * dependency injection:
 *   - production: `WorkersAiEmbedder` calls the Worker's `AI`
 *     binding with `@cf/baai/bge-m3` (1,024 dimensions);
 *   - tests / CI / the local eval run: `DeterministicEmbedder`, a
 *     seeded, vocabulary-aware test embedder that needs no network
 *     and no Cloudflare login (book field guide F4). It is a
 *     token-hash bag-of-words vector: every word (plus the synonyms
 *     below) votes for fixed positions in a 1,024-dimension vector,
 *     L2-normalized, so cosine similarity genuinely ranks passages
 *     that share vocabulary — and therefore meaning, for the seed
 *     policies — above passages that do not. It is NOT a language
 *     model: it cannot judge paraphrases with no shared words. That
 *     is exactly why the measured/production run uses the real model.
 *
 * The question and the passages MUST be embedded by the same model:
 * vectors from different models live in different spaces, so mixing
 * them makes every distance meaningless.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

/**
 * The lowest cosine similarity search_sales_policy / find_products
 * accept. Below it the tool abstains instead of offering the closest
 * wrong passage (book lesson 19.15). Chosen with the deterministic
 * embedder against evals/retrieval.json: the weakest correct passage
 * scored 0.433 and the strongest off-topic match scored 0.109, so
 * 0.25 sits between them with margin on both sides. With the real bge-m3 model
 * the same constant is the starting point — re-run
 * `npm run eval:retrieval` against the real model after deploy and
 * record any change in NOTES.md.
 */
export const SIMILARITY_THRESHOLD = 0.25;

export interface Embedder {
	readonly name: string;
	embed(texts: string[]): Promise<number[][]>;
}

/** Fail loudly unless every vector has exactly 1,024 numbers. */
export function assertEmbeddingDimensions(vectors: number[][]): void {
	for (const vector of vectors) {
		if (vector.length !== EMBEDDING_DIMENSIONS) {
			throw new Error(
				`Embedding has ${vector.length} dimensions, expected ${EMBEDDING_DIMENSIONS} (${EMBEDDING_MODEL}). ` +
					"Refusing to store or search with a vector that does not match the vector(1024) column.",
			);
		}
	}
}

/** pgvector's text form for a vector: "[0.1,0.2,…]". */
export function vectorLiteral(vector: number[]): string {
	assertEmbeddingDimensions([vector]);
	return `[${vector.map((n) => Number(n.toFixed(6))).join(",")}]`;
}

/** Parse a vector coming back from Postgres (pg returns "[…]" text for vector columns). */
export function parseVector(value: unknown): number[] {
	if (Array.isArray(value)) return value.map(Number);
	if (typeof value === "string") {
		return value
			.replace(/^\[/, "")
			.replace(/\]$/, "")
			.split(",")
			.filter((part) => part.trim().length > 0)
			.map(Number);
	}
	throw new Error("Cannot parse an embedding value returned by the database.");
}

export function cosineSimilarity(a: number[], b: number[]): number {
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i++) {
		dot += (a[i] ?? 0) * (b[i] ?? 0);
		normA += (a[i] ?? 0) ** 2;
		normB += (b[i] ?? 0) ** 2;
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// --- The deterministic test embedder ------------------------------------------

/**
 * Synonym groups for the test embedder: words in one group all vote
 * for the same extra token, so a question phrased in the user's words
 * ("sent back", "buying on credit") still lands near the policy's
 * words ("returned", "credit terms"). The real bge-m3 model learns
 * this from language; the test embedder is given it explicitly —
 * which is also its limit, documented above.
 */
const SYNONYM_GROUPS: string[][] = [
	["return", "returned", "returns", "returning", "refund", "refunds", "back", "sent"],
	["discount", "discounts", "rebate"],
	["credit", "invoice", "invoices", "payment", "pay", "paid", "advance"],
	["cold", "refrigerated", "refrigerator", "freezer", "chilled", "cooling"],
	["keep", "keeping", "store", "storage", "stored"],
	["vaccine", "vaccines", "medicine", "medicines", "medical"],
	["damaged", "damage", "broken", "faulty"],
	["opened", "open", "unsealed"],
	["unopened", "sealed"],
	["customer", "customers", "client", "buyer"],
	["late", "overdue", "delayed"],
	["approval", "approved", "approve", "permission"],
];

const SYNONYMS = new Map<string, string>();
for (const group of SYNONYM_GROUPS) {
	for (const word of group) SYNONYMS.set(word, group[0]!);
}

const STOP_WORDS = new Set([
	"a", "an", "the", "is", "are", "can", "i", "we", "do", "does", "to", "of", "for", "in", "on",
	"and", "or", "it", "its", "my", "our", "your", "their", "them", "they", "what", "when", "how",
	"many", "much", "long", "get", "give", "given", "something", "anything", "me", "us", "be", "been",
	"have", "has", "had", "with", "without", "by", "at", "from", "into", "after", "before", "if",
]);

export function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9%\s]/g, " ")
		.split(/\s+/)
		.filter((token) => token.length > 1 && !STOP_WORDS.has(token))
		.map((token) => token.replace(/s$/, (m) => (token.endsWith("ss") ? m : "")) || token)
		.map((token) => SYNONYMS.get(token) ?? token);
}

/** FNV-1a hash — deterministic across runs and machines (the "seed"). */
function hashToken(token: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < token.length; i++) {
		hash ^= token.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

export class DeterministicEmbedder implements Embedder {
	readonly name = "deterministic-test-embedder";

	async embed(texts: string[]): Promise<number[][]> {
		return texts.map((text) => {
			const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
			for (const token of tokenize(text)) {
				// Each token votes for two positions (its hash and a
				// salted second hash), which keeps collisions rare.
				vector[hashToken(token) % EMBEDDING_DIMENSIONS]! += 1;
				vector[hashToken(`#${token}`) % EMBEDDING_DIMENSIONS]! += 0.5;
			}
			const norm = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
			if (norm > 0) {
				for (let i = 0; i < vector.length; i++) vector[i] = vector[i]! / norm;
			}
			return vector;
		});
	}
}

// --- The production embedder: Workers AI via the AI binding -------------------

/** The minimal surface of the Workers AI binding this server uses. */
export interface AiBinding {
	run(model: string, input: { text: string[] }): Promise<{ data?: number[][] }>;
}

export class WorkersAiEmbedder implements Embedder {
	readonly name = EMBEDDING_MODEL;
	constructor(private readonly ai: AiBinding) {}

	async embed(texts: string[]): Promise<number[][]> {
		if (texts.length === 0) return [];
		const result = await this.ai.run(EMBEDDING_MODEL, { text: texts });
		const vectors = result.data ?? [];
		if (vectors.length !== texts.length) {
			throw new Error(
				`Workers AI returned ${vectors.length} embeddings for ${texts.length} texts. Refusing to continue.`,
			);
		}
		assertEmbeddingDimensions(vectors);
		return vectors;
	}
}

/**
 * Pick the embedder for a Worker request: the real model through the
 * AI binding when it is bound; the deterministic test embedder when
 * EMBEDDER=test is set (local runs and CI). Fails loudly when neither
 * is available, rather than silently searching with the wrong model.
 */
export function embedderFromEnv(env: { AI?: AiBinding; EMBEDDER?: string }): Embedder {
	if (env.EMBEDDER === "test") return new DeterministicEmbedder();
	if (env.AI) return new WorkersAiEmbedder(env.AI);
	throw new Error(
		"No embedder is configured: bind Workers AI as AI in wrangler.jsonc, or set EMBEDDER=test for the deterministic test embedder (local/CI only).",
	);
}
