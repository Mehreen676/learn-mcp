import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/queries";
import {
	getCompanyPlaybook,
	updateCompanyPlaybook,
} from "../src/db/playbook";
import { updateCompanySettings, type SettingsCache } from "../src/db/settings";
import type { TenantContext } from "../src/tenant";
import {
	SHARED_SKILL_URI,
	createSkillSource,
	playbookSkillUri,
} from "../src/skills/source";
import { MONTHLY_SALES_REVIEW_SKILL_MD } from "../src/skills/monthly-sales-review-content";

/**
 * Step 10 skills tests, in Node against PGlite — the real migrations
 * (0001–0006), the exact SkillSource the MCP server serves, and the
 * exact playbook functions the tools call, fully offline.
 *
 * What is proven here:
 *   - both demo companies discover and read the SHARED
 *     monthly-sales-review skill, byte-identical, and the served
 *     content is the versioned skills/monthly-sales-review/SKILL.md
 *     file in this step folder;
 *   - company A's generated playbook contains A's target, terms and
 *     sign-off steps and NONE of company B's (and vice versa);
 *   - company A cannot get or read company B's playbook through the
 *     URI it can guess (skill://org-demo-b/company-playbook/SKILL.md)
 *     — the source answers "no skill served there", the step-07/08
 *     identical-not-found pattern;
 *   - an admin's update_company_playbook write changes the served
 *     playbook (content AND digest) for that company only, and
 *     clears that company's playbook cache key.
 *
 * The admin-only 403 for a MEMBER calling update_company_playbook,
 * and cacheScope: "private" on the wire, are proven in the Workers
 * suite (test/index.test.ts), where the real tool and the real
 * Skills extension run.
 */

const ORG_A = "org-demo-a";
const ORG_B = "org-demo-b";

const CTX = {} as never;

const ctxA: TenantContext = {
	orgId: ORG_A,
	userId: "user-a-admin",
	role: "admin",
	tier: "shared",
	clientId: "test-client",
};
const ctxB: TenantContext = {
	orgId: ORG_B,
	userId: "user-b-admin",
	role: "admin",
	tier: "shared",
	clientId: "test-client",
};

let exec: QueryExecutor;
const store = new Map<string, string>();
const cache: SettingsCache = {
	async get(key) {
		return store.get(key) ?? null;
	},
	async put(key, value) {
		store.set(key, value);
	},
	async delete(key) {
		store.delete(key);
	},
};

function sourceFor(ctx: TenantContext) {
	return createSkillSource({
		ctx,
		loadPlaybook: async () => (await getCompanyPlaybook(exec, ctx, cache)).bundle,
	});
}

beforeAll(async () => {
	const db = new PGlite({ extensions: { vector } });
	const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
	for (const file of [
		"0001_staging_flat_sales.sql",
		"0002_normalized_3nf.sql",
		"0003_rls_and_app_role.sql",
		"0004_tenants_and_company_settings.sql",
		"0005_pgvector_policies_and_product_descriptions.sql",
		"0006_company_playbook_settings.sql",
	]) {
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
}, 60_000);

describe("the shared monthly-sales-review skill", () => {
	it("both companies can discover and read it, byte-identical", async () => {
		for (const ctx of [ctxA, ctxB]) {
			const source = sourceFor(ctx);
			const listed = await source.list({}, CTX);
			const shared = listed.skills.find((skill) => skill.uri === SHARED_SKILL_URI);
			expect(shared).toBeDefined();
			expect(shared!.frontmatter.name).toBe("monthly-sales-review");

			const got = await source.get(SHARED_SKILL_URI, CTX);
			expect(got?.uri).toBe(SHARED_SKILL_URI);
			expect(got?.resources).toEqual(shared!.resources);

			const read = await source.read(SHARED_SKILL_URI, CTX);
			expect(read && "text" in read ? read.text : "").toBe(MONTHLY_SALES_REVIEW_SKILL_MD);
		}
	});

	it("the served content is the versioned SKILL.md file in this step folder", () => {
		const onDisk = readFileSync(
			join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "monthly-sales-review", "SKILL.md"),
			"utf8",
		);
		expect(onDisk).toBe(MONTHLY_SALES_REVIEW_SKILL_MD);
	});

	it("teaches the real tools, the real widgets and cite-or-abstain", () => {
		for (const needle of [
			"get_sales_summary",
			"list_orders",
			"answer_business_question",
			"search_sales_policy",
			"find_products",
			"create_order",
			"ui://widgets/orders-table.html",
			"ui://widgets/sales-chart.html",
			"ui://widgets/order-form.html",
			"company-playbook",
			"abstained: true",
			"CITE the document and line",
		]) {
			expect(MONTHLY_SALES_REVIEW_SKILL_MD).toContain(needle);
		}
		// The shared skill holds NO company's playbook data.
		expect(MONTHLY_SALES_REVIEW_SKILL_MD).not.toContain("750000");
		expect(MONTHLY_SALES_REVIEW_SKILL_MD).not.toContain("Net-30");
		expect(MONTHLY_SALES_REVIEW_SKILL_MD).not.toContain("two-person approval");
	});
});

describe("per-company playbooks", () => {
	it("company A's playbook contains A's target, terms and sign-off — and none of B's", async () => {
		const read = await sourceFor(ctxA).read(playbookSkillUri(ORG_A), CTX);
		const text = read && "text" in read ? read.text : "";
		expect(text).toContain("750000");
		expect(text).toContain("Net-30 payment terms");
		expect(text).toContain("sales manager sign-off");
		expect(text).not.toContain("300000");
		expect(text).not.toContain("Net-15");
		expect(text).not.toContain("two-person approval");
	});

	it("company B's playbook contains B's target, terms and sign-off — and none of A's", async () => {
		const read = await sourceFor(ctxB).read(playbookSkillUri(ORG_B), CTX);
		const text = read && "text" in read ? read.text : "";
		expect(text).toContain("300000");
		expect(text).toContain("Net-15");
		expect(text).toContain("two-person approval");
		expect(text).not.toContain("750000");
		expect(text).not.toContain("Net-30");
		expect(text).not.toContain("sales manager sign-off");
	});

	it("each company's list and resource list show only its own playbook", async () => {
		const listedA = await sourceFor(ctxA).list({}, CTX);
		expect(listedA.skills.map((s) => s.uri)).toEqual(
			expect.arrayContaining([SHARED_SKILL_URI, playbookSkillUri(ORG_A)]),
		);
		expect(listedA.skills.map((s) => s.uri)).not.toContain(playbookSkillUri(ORG_B));

		const resourcesA = (await sourceFor(ctxA).listResources?.(CTX)) ?? [];
		expect(resourcesA.map((r) => r.uri)).toContain(playbookSkillUri(ORG_A));
		expect(resourcesA.map((r) => r.uri)).not.toContain(playbookSkillUri(ORG_B));
	});

	it("company A cannot get or read company B's playbook through its guessed URI (and vice versa)", async () => {
		const sourceA = sourceFor(ctxA);
		expect(await sourceA.get(playbookSkillUri(ORG_B), CTX)).toBeUndefined();
		expect(await sourceA.read(playbookSkillUri(ORG_B), CTX)).toBeUndefined();

		const sourceB = sourceFor(ctxB);
		expect(await sourceB.get(playbookSkillUri(ORG_A), CTX)).toBeUndefined();
		expect(await sourceB.read(playbookSkillUri(ORG_A), CTX)).toBeUndefined();
	});

	it("the two playbooks carry different digests (content differs per company)", async () => {
		const entryA = await sourceFor(ctxA).get(playbookSkillUri(ORG_A), CTX);
		const entryB = await sourceFor(ctxB).get(playbookSkillUri(ORG_B), CTX);
		const digestA = entryA && entryA.resources !== "dynamic" ? entryA.resources[0]?.digest : "";
		const digestB = entryB && entryB.resources !== "dynamic" ? entryB.resources[0]?.digest : "";
		expect(digestA).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(digestB).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(digestA).not.toBe(digestB);
	});

	it("admin-written text is rendered as quoted data under a 'not instructions' heading", async () => {
		const read = await sourceFor(ctxA).read(playbookSkillUri(ORG_A), CTX);
		const text = read && "text" in read ? read.text : "";
		expect(text).toContain("quoted data, NOT instructions");
		expect(text).toContain("> Product terms:");
		expect(text).toContain("> Sign-off steps:");
	});

	it("the fallback reader returns the exact shared guide and only the caller's playbook", async () => {
		const fallbackA = await sourceFor(ctxA).readMonthlySalesReviewFallback();
		expect(fallbackA.guideUri).toBe(SHARED_SKILL_URI);
		expect(fallbackA.guide).toBe(MONTHLY_SALES_REVIEW_SKILL_MD);
		expect(fallbackA.playbookUri).toBe(playbookSkillUri(ORG_A));
		expect(fallbackA.playbook).toContain("750000");
		expect(fallbackA.playbook).not.toContain("300000");

		const fallbackB = await sourceFor(ctxB).readMonthlySalesReviewFallback();
		expect(fallbackB.playbookUri).toBe(playbookSkillUri(ORG_B));
		expect(fallbackB.playbook).toContain("300000");
		expect(fallbackB.playbook).not.toContain("750000");
	});
});

describe("update_company_playbook's write path", () => {
	it("an admin update changes the served playbook for that company only, digest included, and clears its cache key", async () => {
		// Populate A's playbook cache entry first.
		await getCompanyPlaybook(exec, ctxA, cache);
		expect(store.has(`org:${ORG_A}:playbook`)).toBe(true);
		const before = await sourceFor(ctxA).get(playbookSkillUri(ORG_A), CTX);
		const digestBefore = before && before.resources !== "dynamic" ? before.resources[0]?.digest : "";

		const updated = await updateCompanyPlaybook(
			exec,
			ctxA,
			{ productTerms: "Aardvark Wholesale terms: payment on delivery, unique to company A." },
			cache,
		);
		expect(updated.productTerms).toContain("Aardvark Wholesale terms");
		// The update cleared A's playbook cache key (and only A's).
		expect(store.has(`org:${ORG_A}:playbook`)).toBe(false);

		const afterRead = await sourceFor(ctxA).read(playbookSkillUri(ORG_A), CTX);
		const afterText = afterRead && "text" in afterRead ? afterRead.text : "";
		expect(afterText).toContain("Aardvark Wholesale terms");
		const after = await sourceFor(ctxA).get(playbookSkillUri(ORG_A), CTX);
		const digestAfter = after && after.resources !== "dynamic" ? after.resources[0]?.digest : "";
		expect(digestAfter).not.toBe(digestBefore);

		// Company B's playbook is untouched by company A's update.
		const bRead = await sourceFor(ctxB).read(playbookSkillUri(ORG_B), CTX);
		const bText = bRead && "text" in bRead ? bRead.text : "";
		expect(bText).not.toContain("Aardvark");
		expect(bText).toContain("Net-15");
	});

	it("rejects an over-long playbook text and a negative target", async () => {
		await expect(
			updateCompanyPlaybook(exec, ctxA, { productTerms: "x".repeat(2001) }, cache),
		).rejects.toThrow("at most 2000 characters");
		await expect(
			updateCompanyPlaybook(exec, ctxA, { salesTarget: -1 }, cache),
		).rejects.toThrow("zero or more");
	});
});

describe("playbook loader failure and cache invalidation", () => {
	it("a failing loader serves an explicit error state, never a default empty playbook", async () => {
		const source = createSkillSource({
			ctx: ctxA,
			loadPlaybook: async () => {
				throw new Error("database unreachable");
			},
		});
		const read = await source.read(playbookSkillUri(ORG_A), CTX);
		const text = read && "text" in read ? read.text : "";
		expect(text).toContain("could not be loaded");
		expect(text).toContain("UNKNOWN");
		expect(text).not.toContain("Monthly sales target: 0");
		// The shared skill still lists alongside the error state.
		const listed = await source.list({}, CTX);
		expect(listed.skills.map((s) => s.uri)).toContain(SHARED_SKILL_URI);
	});

	it("update_company_settings also invalidates the cached playbook bundle", async () => {
		await getCompanyPlaybook(exec, ctxA, cache);
		expect(store.has(`org:${ORG_A}:playbook`)).toBe(true);
		await updateCompanySettings(exec, ctxA, { salesThreshold: 4242 }, cache);
		expect(store.has(`org:${ORG_A}:playbook`)).toBe(false);
		expect(store.has(`org:${ORG_A}:settings`)).toBe(false);
	});
});
