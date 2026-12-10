/**
 * `npm run eval:retrieval` — measure retrieval on the fixed question
 * set in evals/retrieval.json (book lesson 19.16).
 *
 * Fully offline: it builds a local PGlite database (with the pgvector
 * extension), applies the same numbered migrations Neon gets, loads
 * the seed policies and product descriptions with the DETERMINISTIC
 * test embedder, and runs every question through the same
 * searchSalesPolicy the tool calls. It reports:
 *   - found-in-top-three: of the answerable questions, how many have
 *     their expected document + line in the returned passages;
 *   - abstention accuracy: of the off-topic questions, how many the
 *     search correctly abstained on (and that no answerable question
 *     was wrongly abstained on).
 * The exit code is non-zero unless both are perfect on this seed set,
 * so CI fails when a change makes retrieval worse. After deploy, the
 * same set should also be run against the real bge-m3 model (embed
 * with the real model, then search with it) before trusting the
 * threshold — see NOTES.md.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { DeterministicEmbedder, SIMILARITY_THRESHOLD } from "../src/db/embeddings";
import type { QueryExecutor } from "../src/db/queries";
import { searchSalesPolicy } from "../src/db/search";
import { loadSeedPoliciesAndProducts } from "./policy-files";

interface EvalQuestion {
	company: string;
	question: string;
	expected: { document: string; line: number } | "abstain";
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const evalSet = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")) as {
	questions: EvalQuestion[];
};

const db = new PGlite({ extensions: { vector } });
const exec: QueryExecutor = {
	async query<Row extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
		const result = await db.query(sql, params as unknown[]);
		return result.rows as Row[];
	},
	async transaction<T>(run: (tx: QueryExecutor) => Promise<T>): Promise<T> {
		await db.query("BEGIN");
		try {
			const value = await run(exec);
			await db.query("COMMIT");
			return value;
		} catch (error) {
			await db.query("ROLLBACK").catch(() => undefined);
			throw error;
		}
	},
};

for (const file of [
	"0001_staging_flat_sales.sql",
	"0002_normalized_3nf.sql",
	"0003_rls_and_app_role.sql",
	"0004_tenants_and_company_settings.sql",
	"0005_pgvector_policies_and_product_descriptions.sql",
	"0006_company_playbook_settings.sql",
]) {
	await db.exec(readFileSync(join(root, "db", "migrations", file), "utf8"));
}

const embedder = new DeterministicEmbedder();
const loaded = await loadSeedPoliciesAndProducts(exec, embedder);
console.log(
	`Retrieval eval — embedder: ${embedder.name}, threshold: ${SIMILARITY_THRESHOLD}, ` +
		`loaded ${loaded.documents} documents and ${loaded.products} product descriptions.\n`,
);

let answerable = 0;
let found = 0;
let shouldAbstain = 0;
let abstainedCorrectly = 0;
let wronglyAbstained = 0;

for (const item of evalSet.questions) {
	const result = await searchSalesPolicy(exec, item.company, embedder, item.question);
	if (item.expected === "abstain") {
		shouldAbstain++;
		if (result.abstained) {
			abstainedCorrectly++;
			console.log(`ABSTAIN ✓  [${item.company}] ${item.question}`);
		} else {
			console.log(
				`ABSTAIN ✗  [${item.company}] ${item.question}\n           returned: ${result.passages.map((p) => `${p.document}:${p.line} (${p.similarity})`).join(", ")}`,
			);
		}
	} else {
		const expected = item.expected;
		answerable++;
		if (result.abstained) {
			wronglyAbstained++;
			console.log(`MISS    ✗  [${item.company}] ${item.question}\n           abstained, expected ${expected.document}:${expected.line}`);
			continue;
		}
		const hit = result.passages.some(
			(passage) => passage.document === expected.document && passage.line === expected.line,
		);
		if (hit) found++;
		console.log(
			`${hit ? "FOUND   ✓" : "MISS    ✗"}  [${item.company}] ${item.question}\n           top: ${result.passages.map((p) => `${p.document}:${p.line} (${p.similarity})`).join(", ")}${hit ? "" : ` — expected ${item.expected.document}:${item.expected.line}`}`,
		);
	}
}

console.log(
	`\nFound in top three: ${found}/${answerable} (${answerable ? Math.round((found / answerable) * 100) : 100}%)` +
		`\nCorrect abstentions: ${abstainedCorrectly}/${shouldAbstain} (${shouldAbstain ? Math.round((abstainedCorrectly / shouldAbstain) * 100) : 100}%)` +
		`\nWrongly abstained (answerable questions): ${wronglyAbstained}`,
);

await db.close();
if (found !== answerable || abstainedCorrectly !== shouldAbstain) {
	console.error("\nRetrieval eval FAILED: retrieval got worse on the fixed question set.");
	process.exit(1);
}
console.log("\nRetrieval eval PASSED.");
