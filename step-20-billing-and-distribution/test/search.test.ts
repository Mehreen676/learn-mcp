import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import { DeterministicEmbedder, SIMILARITY_THRESHOLD } from "../src/db/embeddings";
import type { QueryExecutor } from "../src/db/queries";
import { SEARCH_SQL, addPolicyDocument, findProducts, searchSalesPolicy, splitDocument } from "../src/db/search";
import type { TenantContext } from "../src/tenant";
import { loadSeedPoliciesAndProducts, readPolicyFiles } from "../scripts/policy-files";

/**
 * Step 08 search tests, in Node against PGlite with its REAL pgvector
 * extension (@electric-sql/pglite-pgvector) — the same vector(1024)
 * columns, the same `<=>` cosine operator and the same search SQL
 * that run on Neon. Embeddings come from the deterministic test
 * embedder, so the suite is fully offline and repeatable.
 *
 * Both demo companies live in this one (shared) database, exactly as
 * in production's shared tier: every search must return only the
 * caller's company's passages, enforced by the org filter AND by
 * forced RLS inside forTenant.
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";

const adminA: TenantContext = { orgId: ORG_A, userId: "user-a-admin", role: "admin", tier: "shared", clientId: "test" };
const memberA: TenantContext = { orgId: ORG_A, userId: "user-a-member", role: "member", tier: "shared", clientId: "test" };

const embedder = new DeterministicEmbedder();
let exec: QueryExecutor;
let pg: PGlite;

const MIGRATIONS = [
	"0001_staging_flat_sales.sql",
	"0002_normalized_3nf.sql",
	"0003_rls_and_app_role.sql",
	"0004_tenants_and_company_settings.sql",
	"0005_pgvector_policies_and_product_descriptions.sql",
	"0006_company_playbook_settings.sql",
	"0010_events.sql",
	"0011_audit_log.sql",
];

beforeAll(async () => {
	const db = new PGlite({ extensions: { vector } });
	pg = db;
	const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
	for (const file of MIGRATIONS) {
		await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
	}
	exec = {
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
	await loadSeedPoliciesAndProducts(exec, embedder);
}, 120_000);

describe("the seed policies", () => {
	it("give the two companies different discount limits", async () => {
		const files = await readPolicyFiles();
		const a = files.find((f) => f.orgId === ORG_A && f.documentId === "discounts")!;
		const b = files.find((f) => f.orgId === ORG_B && f.documentId === "discounts")!;
		expect(a.content).toContain("up to 20 percent");
		expect(b.content).toContain("up to 10 percent");
		expect(a.content).not.toBe(b.content);
	});

	it("split into one passage per numbered rule", () => {
		const { title, passages } = splitDocument("# Discounts\n\n1. First rule.\n2. Second rule.\n");
		expect(title).toBe("Discounts");
		expect(passages).toEqual([
			{ line: 1, text: "First rule." },
			{ line: 2, text: "Second rule." },
		]);
	});

	it("every search SQL statement carries its org filter", () => {
		for (const sql of SEARCH_SQL) {
			expect(sql).toContain("org_id = $1");
		}
	});
});

describe("the retrieval question set (evals/retrieval.json)", () => {
	const evalSet = JSON.parse(
		readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "evals", "retrieval.json"), "utf8"),
	) as {
		questions: Array<{
			company: string;
			question: string;
			expected: { document: string; line: number } | "abstain";
		}>;
	};

	it("has twelve questions, six per company, one abstention each", () => {
		expect(evalSet.questions).toHaveLength(12);
		for (const org of [ORG_A, ORG_B]) {
			const forOrg = evalSet.questions.filter((q) => q.company === org);
			expect(forOrg).toHaveLength(6);
			expect(forOrg.filter((q) => q.expected === "abstain")).toHaveLength(1);
		}
	});

	for (const item of evalSet.questions) {
		it(`[${item.company}] ${item.question}`, async () => {
			const result = await searchSalesPolicy(exec, item.company, embedder, item.question);
			if (item.expected === "abstain") {
				expect(result.abstained).toBe(true);
				expect(result.passages).toHaveLength(0);
				expect(result.message).toContain("policies don't cover");
			} else {
				const expected = item.expected;
				expect(result.abstained).toBe(false);
				expect(
					result.passages.some((p) => p.document === expected.document && p.line === expected.line),
				).toBe(true);
				for (const passage of result.passages) {
					expect(passage.similarity).toBeGreaterThanOrEqual(SIMILARITY_THRESHOLD);
				}
			}
		});
	}
});

describe("tenant isolation for search", () => {
	it("the same discount question returns each company's own limit", async () => {
		const question = "What is the biggest discount a loyal customer can get?";
		const a = await searchSalesPolicy(exec, ORG_A, embedder, question);
		const b = await searchSalesPolicy(exec, ORG_B, embedder, question);
		expect(a.passages.map((p) => p.text).join(" ")).toContain("20 percent");
		expect(b.passages.map((p) => p.text).join(" ")).toContain("10 percent");
		expect(b.passages.map((p) => p.text).join(" ")).not.toContain("20 percent");
	});

	it("a query matching the other company's exact words still returns nothing of theirs", async () => {
		// Company B's discounts line 5 is unique to B ("winter sale").
		const asA = await searchSalesPolicy(exec, ORG_A, embedder, "Seasonal discounts annual winter sale");
		for (const passage of asA.passages) {
			expect(passage.text).not.toContain("winter sale");
		}
		// And the raw rows visible inside A's tenant transaction, as the
		// app role with NO org filter in the query, are only A's (RLS).
		await pg.query("BEGIN");
		try {
			await pg.query("SET LOCAL ROLE stockroom_app");
			await pg.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
			const result = await pg.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM policy_passages");
			const aOnly = await pg.query<{ n: number }>(
				"SELECT COUNT(*)::int AS n FROM policy_passages WHERE content LIKE '%winter sale%'",
			);
			await pg.query("COMMIT");
			expect(result.rows[0]!.n).toBe(15);
			expect(aOnly.rows[0]!.n).toBe(0);
		} catch (error) {
			await pg.query("ROLLBACK").catch(() => undefined);
			throw error;
		}
	});
});

describe("find_products", () => {
	it("finds the cold-storage product by meaning, for the right company only", async () => {
		for (const org of [ORG_A, ORG_B]) {
			const result = await findProducts(exec, org, embedder, "something for keeping vaccines cold");
			expect(result.abstained).toBe(false);
			expect(result.products[0]!.name).toBe("Insulated Cold Storage Box");
			// Eval 6 fix: the catalog price rides along with the match.
			expect(result.products[0]!.unitPrice).toBeGreaterThan(0);
		}
		// The product exists in both catalogs, but each search ran in its
		// own tenant transaction: the ids are company-specific.
		const a = await findProducts(exec, ORG_A, embedder, "something for keeping vaccines cold");
		const b = await findProducts(exec, ORG_B, embedder, "something for keeping vaccines cold");
		expect(a.products[0]!.productId).not.toBe(b.products[0]!.productId);
	});

	it("abstains for something the catalog does not sell", async () => {
		const result = await findProducts(exec, ORG_A, embedder, "a birthday cake with candles and balloons");
		expect(result.abstained).toBe(true);
		expect(result.products).toHaveLength(0);
	});
});

describe("add_policy_document", () => {
	const replacement = "# Discounts\n\n1. A standard discount of up to 12 percent may be given to any customer without approval.\n2. No discount above 12 percent is allowed for any customer.\n";

	it("refuses a member with the 403-style admin-only error", async () => {
		await expect(addPolicyDocument(exec, memberA, embedder, "discounts", replacement)).rejects.toThrow(
			"403 Forbidden: add_policy_document is an admin-only tool",
		);
	});

	it("refuses an oversized document", async () => {
		await expect(
			addPolicyDocument(exec, adminA, embedder, "huge", `# Huge\n\n1. ${"x".repeat(21_000)}`),
		).rejects.toThrow("too large");
	});

	it("as admin, replaces the document: old passages gone, new ones searchable", async () => {
		const stored = await addPolicyDocument(exec, adminA, embedder, "discounts", replacement);
		expect(stored).toEqual({ document: "discounts", passages: 2 });

		const result = await searchSalesPolicy(exec, ORG_A, embedder, "What is the biggest discount a loyal customer can get?");
		expect(result.passages.length).toBeGreaterThan(0);
		expect(result.passages.map((p) => p.text).join(" ")).toContain("12 percent");
		expect(result.passages.map((p) => p.text).join(" ")).not.toContain("20 percent");

		// Company B's discounts are untouched by company A's replacement.
		const b = await searchSalesPolicy(exec, ORG_B, embedder, "What is the biggest discount a loyal customer can get?");
		expect(b.passages.map((p) => p.text).join(" ")).toContain("10 percent");
		expect(b.passages.map((p) => p.text).join(" ")).not.toContain("12 percent");
	});
});
