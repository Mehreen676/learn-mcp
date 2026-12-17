import {
	skillEntry,
	type Skill,
	type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import type { TenantContext } from "../tenant";
import {
	DEFAULT_PLAYBOOK_BUNDLE,
	renderPlaybookSkill,
	type CompanyPlaybookBundle,
} from "../db/playbook";
import { MONTHLY_SALES_REVIEW_SKILL_MD } from "./monthly-sales-review-content";
import { WEEKLY_REORDER_REVIEW_SKILL_MD } from "./weekly-reorder-review-content";

/**
 * Skills over MCP (step 10) — the server side of the extension.
 *
 * The Skills extension itself (`io.modelcontextprotocol/skills`,
 * shipped in MCP SDK v2 as @modelcontextprotocol/server/ext/skills)
 * provides the wire surface: the `skills/list` and `skills/get`
 * methods, the `skill://` resource template that serves skill files
 * through `resources/read`, the entry format (frontmatter + a
 * SHA-256 digest and size per file, so a client can tell when a
 * skill's content changed and ask the user to approve it again) and
 * the `cacheScope` / `ttlMs` result fields. What the extension does
 * NOT decide — what this module decides — is WHICH skills each
 * caller may see, and with what cache scope:
 *
 *   - `monthly-sales-review` is SHARED: the same content for every
 *     signed-in company. It holds no company's data — it only
 *     teaches the model how to use this server's (already
 *     company-scoped) tools and widgets well.
 *   - `company-playbook` is PER COMPANY: generated at serve time
 *     from the caller's company's settings (src/db/playbook.ts) and
 *     served under a URI that names the company —
 *     `skill://<orgId>/company-playbook/SKILL.md`. The source is
 *     built per request from the VERIFIED tenant context, and its
 *     get/read only ever answer for the caller's own orgId: a URI
 *     naming another company is simply "no skill is served there",
 *     the same identical not-found the data layer gives a guessed
 *     row id (book lesson 19.10). There is no input anywhere that
 *     can name a company — the context comes from the token.
 *
 * The extension is configured with cacheHint
 * { ttlMs: 0, cacheScope: "private" } (see src/index.ts), so every
 * skills/list, skills/get and skill-file read that depends on the
 * caller is marked private: no shared cache may hand one company's
 * list or playbook to another (AGENTS.md, "Multi-tenancy").
 *
 * The playbook loader is injected so the same source runs in the
 * Worker (loader = the tenant router + the settings cache) and in
 * the offline tests (loader = PGlite). When no database is
 * reachable the loader resolves to the DEFAULT bundle rather than
 * failing the whole skills surface — the skill still lists, with
 * the company's (empty) default playbook, exactly as
 * get_company_settings answers with defaults when a company has no
 * settings row yet.
 */

export const SHARED_SKILL_NAME = "monthly-sales-review";
export const SHARED_SKILL_URI = `skill://${SHARED_SKILL_NAME}/SKILL.md`;
/** Step 21 capstone: the shared Stockroom Inventory reorder skill. */
export const REORDER_SKILL_NAME = "weekly-reorder-review";
export const REORDER_SKILL_URI = `skill://${REORDER_SKILL_NAME}/SKILL.md`;
export const PLAYBOOK_SKILL_NAME = "company-playbook";

/** The caller's own playbook URI — the only playbook URI this source serves. */
export function playbookSkillUri(orgId: string): string {
	return `skill://${orgId}/${PLAYBOOK_SKILL_NAME}/SKILL.md`;
}

export interface SkillSourceDeps {
	ctx: TenantContext;
	/** Load the CALLER's company's playbook bundle (never another's). */
	loadPlaybook: () => Promise<CompanyPlaybookBundle>;
}

export function createSkillSource(deps: SkillSourceDeps): SkillSource {
	const { ctx } = deps;
	const ownPlaybookUri = playbookSkillUri(ctx.orgId);

	let sharedEntryPromise: Promise<Skill> | null = null;
	let reorderEntryPromise: Promise<Skill> | null = null;
	let playbookPromise: Promise<{ entry: Skill; content: string }> | null = null;

	function sharedEntry(): Promise<Skill> {
		sharedEntryPromise ??= skillEntry(SHARED_SKILL_NAME, {
			"SKILL.md": MONTHLY_SALES_REVIEW_SKILL_MD,
		});
		return sharedEntryPromise;
	}

	function reorderEntry(): Promise<Skill> {
		reorderEntryPromise ??= skillEntry(REORDER_SKILL_NAME, {
			"SKILL.md": WEEKLY_REORDER_REVIEW_SKILL_MD,
		});
		return reorderEntryPromise;
	}

	function playbook(): Promise<{ entry: Skill; content: string }> {
		playbookPromise ??= (async () => {
			let bundle: CompanyPlaybookBundle;
			try {
				bundle = await deps.loadPlaybook();
			} catch {
				// No database reachable (offline runs): serve the
				// default playbook rather than failing skills/list.
				bundle = { ...DEFAULT_PLAYBOOK_BUNDLE };
			}
			const content = renderPlaybookSkill(ctx.orgId, bundle);
			const entry = await skillEntry(`${ctx.orgId}/${PLAYBOOK_SKILL_NAME}`, {
				"SKILL.md": content,
			});
			return { entry, content };
		})();
		return playbookPromise;
	}

	async function contentFor(uri: string): Promise<string | undefined> {
		if (uri === SHARED_SKILL_URI) {
			return MONTHLY_SALES_REVIEW_SKILL_MD;
		}
		if (uri === REORDER_SKILL_URI) {
			return WEEKLY_REORDER_REVIEW_SKILL_MD;
		}
		if (uri === ownPlaybookUri) {
			return (await playbook()).content;
		}
		return undefined;
	}

	return {
		async list() {
			const [shared, reorder, own] = await Promise.all([
				sharedEntry(),
				reorderEntry(),
				playbook(),
			]);
			return { skills: [shared, reorder, own.entry] };
		},
		async get(uri) {
			if (uri === SHARED_SKILL_URI) {
				return sharedEntry();
			}
			if (uri === REORDER_SKILL_URI) {
				return reorderEntry();
			}
			if (uri === ownPlaybookUri) {
				return (await playbook()).entry;
			}
			return undefined;
		},
		async read(uri) {
			const content = await contentFor(uri);
			return content === undefined
				? undefined
				: { text: content, mimeType: "text/markdown" };
		},
		async listResources() {
			// What resources/list shows for skills: the two SKILL.md
			// files THIS caller may read. (The extension filters to
			// the skill:// base URI; the per-company filtering is
			// ours — the playbook resource named here is always the
			// caller's own.)
			return [
				{
					uri: SHARED_SKILL_URI,
					name: SHARED_SKILL_NAME,
					description:
						"The shared monthly-sales-review skill: how to prepare a monthly sales review with this server's tools and widgets.",
					mimeType: "text/markdown",
				},
				{
					uri: REORDER_SKILL_URI,
					name: REORDER_SKILL_NAME,
					description:
						"The shared weekly-reorder-review skill: how to run the weekly stock check and propose reorders with the Stockroom Inventory tools.",
					mimeType: "text/markdown",
				},
				{
					uri: ownPlaybookUri,
					name: PLAYBOOK_SKILL_NAME,
					description:
						"Your company's own playbook skill, generated from your company's settings. Served only to your company.",
					mimeType: "text/markdown",
				},
			];
		},
	};
}
