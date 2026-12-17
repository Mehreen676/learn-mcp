/**
 * `npm run embed` — load the seed sales policies and the product
 * descriptions into the tenant databases, embedded.
 *
 * For each company folder in db/policies/, this splits each document
 * into one passage per numbered rule, embeds every passage, and
 * stores it with storePolicyDocument (replacing that document's
 * previous version); then it embeds every product description.
 *
 * Which embedder, and which databases:
 *   - Embedder: if WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are
 *     set, the REAL bge-m3 model, called over the Workers AI REST API
 *     (this script runs on your machine, outside the Worker, so it
 *     cannot use the AI binding). The token lives only in a
 *     git-ignored file you source yourself — and it is deliberately
 *     named WORKERS_AI_API_TOKEN, NOT CLOUDFLARE_API_TOKEN, because
 *     Wrangler would pick a CLOUDFLARE_API_TOKEN it finds up and use
 *     it for deploys too. Without those two variables the script uses
 *     the deterministic test embedder (local runs; its vectors are
 *     for tests, never a substitute for the real model's in
 *     production).
 *   - Databases: the OWNER connection strings from the environment,
 *     SHARED_DATABASE_URL for the shared database and
 *     DEDICATED_DATABASE_URLS (comma-separated) for dedicated ones —
 *     the same variables as `npm run db:migrate:all-tenants`. The
 *     Worker itself never holds a connection string; only these
 *     owner-side scripts do, and they are never printed.
 *
 * The question and the passages must be embedded by the SAME model:
 * if you embed the seed with the test embedder and later search with
 * the real model (or the other way round), every distance is
 * meaningless. Re-run this script with the real model before the
 * production search is used.
 */
import { DeterministicEmbedder, EMBEDDING_MODEL, type Embedder } from "../src/db/embeddings";
import { neonExecutor } from "../src/db/neon";
import { loadSeedPoliciesAndProducts } from "./policy-files";

class WorkersAiRestEmbedder implements Embedder {
	readonly name = EMBEDDING_MODEL;
	constructor(
		private readonly accountId: string,
		private readonly token: string,
	) {}

	async embed(texts: string[]): Promise<number[][]> {
		if (texts.length === 0) return [];
		const response = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${this.accountId}/ai/run/${EMBEDDING_MODEL}`,
			{
				method: "POST",
				headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
				body: JSON.stringify({ text: texts }),
			},
		);
		if (!response.ok) {
			throw new Error(`Workers AI request failed with HTTP ${response.status}. Check WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.`);
		}
		const body = (await response.json()) as { result?: { data?: number[][] } };
		const vectors = body.result?.data ?? [];
		if (vectors.length !== texts.length) {
			throw new Error(`Workers AI returned ${vectors.length} embeddings for ${texts.length} texts.`);
		}
		return vectors;
	}
}

const token = process.env.WORKERS_AI_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const embedder: Embedder =
	token && accountId ? new WorkersAiRestEmbedder(accountId, token) : new DeterministicEmbedder();
console.log(`Embedder: ${embedder.name}${embedder instanceof DeterministicEmbedder ? " (deterministic test embedder — no WORKERS_AI_API_TOKEN/CLOUDFLARE_ACCOUNT_ID set)" : ""}`);

const targets: Array<{ label: string; url: string }> = [];
if (process.env.SHARED_DATABASE_URL) targets.push({ label: "shared", url: process.env.SHARED_DATABASE_URL });
for (const [index, url] of (process.env.DEDICATED_DATABASE_URLS ?? "")
	.split(",")
	.map((value) => value.trim())
	.filter(Boolean)
	.entries()) {
	targets.push({ label: `dedicated-${index + 1}`, url });
}
if (targets.length === 0) {
	console.error(
		"No tenant databases given. Set SHARED_DATABASE_URL and/or DEDICATED_DATABASE_URLS in the environment and re-run.",
	);
	process.exit(1);
}

for (const target of targets) {
	const exec = neonExecutor(target.url);
	const { documents, products } = await loadSeedPoliciesAndProducts(exec, embedder);
	console.log(`[${target.label}] embedded ${documents} policy document(s) and ${products} product description(s).`);
}
console.log("Done. Every passage and description was embedded with the embedder named above — search must use the same one.");
