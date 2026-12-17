/**
 * Read the seed policy documents from db/policies/<orgId>/<document>.md.
 * Shared by `npm run embed`, `npm run eval:retrieval` and the search
 * tests, so all three load exactly the same documents. Node-only —
 * the Worker never reads the filesystem; documents reach it through
 * the add_policy_document tool instead.
 */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface PolicyFile {
	orgId: string;
	documentId: string;
	content: string;
}

export async function readPolicyFiles(): Promise<PolicyFile[]> {
	const policiesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "policies");
	const files: PolicyFile[] = [];
	for (const orgId of (await readdir(policiesDir)).sort()) {
		const orgDir = join(policiesDir, orgId);
		for (const file of (await readdir(orgDir)).sort()) {
			if (!file.endsWith(".md")) continue;
			files.push({
				orgId,
				documentId: file.replace(/\.md$/, ""),
				content: await readFile(join(orgDir, file), "utf8"),
			});
		}
	}
	return files;
}

/** Load every seed policy file + every product description into one database. */
export async function loadSeedPoliciesAndProducts(
	exec: import("../src/db/queries").QueryExecutor,
	embedder: import("../src/db/embeddings").Embedder,
): Promise<{ documents: number; products: number }> {
	const { storePolicyDocument, embedProductDescriptions } = await import("../src/db/search");
	const files = await readPolicyFiles();
	const orgs = [...new Set(files.map((file) => file.orgId))];
	for (const file of files) {
		await storePolicyDocument(exec, file.orgId, embedder, file.documentId, file.content);
	}
	let products = 0;
	for (const orgId of orgs) {
		products += await embedProductDescriptions(exec, orgId, embedder, true);
	}
	return { documents: files.length, products };
}
