import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import { requireBetterAuthSecret } from "../src/auth-secret";
import { defaultOrganizationId } from "../src/auth";
import migrationSql from "../migrations/0000_auth_schema.sql?raw";

/**
 * Integration tests for the Step 04 notes server, run in the Workers
 * runtime, fully offline. They call the Worker's own HTTP endpoints
 * exactly as a client would, against the local (Miniflare) NOTES KV
 * namespace and AUTH_DB D1 database from this step's wrangler config.
 *
 * How authentication is tested without a browser: the suite applies
 * the real D1 migration, seeds users / organizations / members
 * directly in D1, and inserts its own Ed25519 signing key into the
 * `jwks` table — the same table Better Auth's jwt plugin reads its
 * keys from. It then signs access-token JWTs with that key (issuer and
 * audience read from the server's own discovery documents, with the
 * `org_id` claim Better Auth adds at issuance), so /mcp verifies them
 * through the exact production path (`requireMcpAuth`). No OAuth
 * browser flow is run; the real Claude/ChatGPT sign-in can only be
 * exercised against the deployed server.
 *
 * Seeded people:
 * - Ayesha Admin  — admin of Company A
 * - Bilal Member  — member of Company A (same company, different user)
 * - Chen Other    — admin of Company B
 */

// The Workers test harness delivers requests to the Worker's own fetch
// handler; using example.com (as in Cloudflare's own examples) is what gives
// the request a Host header the MCP handler can validate.
const BASE = "https://example.com";
const MCP_URL = `${BASE}/mcp`;

const ORG_A = "org-a-test";
const ORG_B = "org-b-test";
const ADMIN_ID = "user-ayesha-admin";
const MEMBER_ID = "user-bilal-member";
const OTHER_ID = "user-chen-other";
const KEY_ID = "test-signing-key-1";

let issuer = "";
let resource = "";
let signKey: CryptoKey;
let adminToken = "";
let memberToken = "";
let otherToken = "";

function base64url(data: ArrayBuffer | Uint8Array | string): string {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** Sign an access token the way Better Auth's OAuth server would issue it. */
async function signAccessToken(userId: string, orgId: string): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const header = { alg: "EdDSA", kid: KEY_ID, typ: "at+jwt" };
	const payload = {
		iss: issuer,
		aud: resource,
		sub: userId,
		org_id: orgId,
		client_id: "test-mcp-client",
		azp: "test-mcp-client",
		scope: "openid profile email",
		iat: now,
		exp: now + 3600,
		jti: crypto.randomUUID(),
	};
	const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
	const signature = await crypto.subtle.sign("Ed25519", signKey, new TextEncoder().encode(signingInput));
	return `${signingInput}.${base64url(signature)}`;
}

async function seedDatabase(): Promise<void> {
	// Apply the real Better Auth migration to the local D1 database:
	// split the drizzle file at its statement breakpoints and run the
	// statements as one D1 batch.
	const statements = migrationSql
		.split("--> statement-breakpoint")
		.map((statement: string) => statement.trim())
		.filter((statement: string) => statement.length > 0);
	await env.AUTH_DB.batch(statements.map((statement: string) => env.AUTH_DB.prepare(statement)));

	// A signing keypair whose public half lives in the jwks table,
	// exactly where Better Auth's jwt plugin keeps its keys.
	const keyPair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
	signKey = keyPair.privateKey;
	const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
	const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
	const now = Date.now();
	await env.AUTH_DB.prepare(
		"INSERT INTO jwks (id, public_key, private_key, created_at, alg, crv) VALUES (?, ?, ?, ?, 'EdDSA', 'Ed25519')",
	)
		.bind(KEY_ID, JSON.stringify(publicJwk), JSON.stringify(privateJwk), now)
		.run();

	const insertUser =
		"INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)";
	const insertOrg = "INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)";
	const insertMember =
		"INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)";
	await env.AUTH_DB.batch([
		env.AUTH_DB.prepare(insertUser).bind(ADMIN_ID, "Ayesha Admin", "ayesha@example.com", now, now),
		env.AUTH_DB.prepare(insertUser).bind(MEMBER_ID, "Bilal Member", "bilal@example.com", now, now),
		env.AUTH_DB.prepare(insertUser).bind(OTHER_ID, "Chen Other", "chen@example.com", now, now),
		env.AUTH_DB.prepare(insertOrg).bind(ORG_A, "Company A", "company-a-test", now),
		env.AUTH_DB.prepare(insertOrg).bind(ORG_B, "Company B", "company-b-test", now),
		env.AUTH_DB.prepare(insertMember).bind("member-1", ORG_A, ADMIN_ID, "admin", now),
		env.AUTH_DB.prepare(insertMember).bind("member-2", ORG_A, MEMBER_ID, "member", now),
		env.AUTH_DB.prepare(insertMember).bind("member-3", ORG_B, OTHER_ID, "admin", now),
	]);
}

beforeAll(async () => {
	await seedDatabase();

	// Read issuer and resource from the server's own discovery
	// documents, so the forged tokens match what the server advertises.
	const protectedResource = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource`);
	expect(protectedResource.status).toBe(200);
	const protectedDoc = (await protectedResource.json()) as {
		resource: string;
		authorization_servers: string[];
	};
	resource = protectedDoc.resource;
	issuer = protectedDoc.authorization_servers[0];

	adminToken = await signAccessToken(ADMIN_ID, ORG_A);
	memberToken = await signAccessToken(MEMBER_ID, ORG_A);
	otherToken = await signAccessToken(OTHER_ID, ORG_B);
}, 60_000);

// --- MCP request helpers ------------------------------------------------------

interface JsonRpcResponse {
	jsonrpc: string;
	id: number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		isError?: boolean;
		tools?: Array<{ name: string }>;
		resources?: Array<{ uri: string; name: string }>;
		contents?: Array<{ uri: string; text?: string }>;
		messages?: Array<{ content: { text?: string } }>;
	};
	error?: { code: number; message: string };
}

let nextId = 1;

async function rpc(
	method: string,
	params: Record<string, unknown> | undefined,
	token: string,
): Promise<JsonRpcResponse> {
	const id = nextId++;
	const response = await exports.default.fetch(MCP_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	const text = await response.text();
	if ((response.headers.get("Content-Type") ?? "").includes("text/event-stream")) {
		const messages = text
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => JSON.parse(line.slice("data:".length)) as JsonRpcResponse)
			.filter((message) => message.id === id);
		if (messages.length === 0) {
			throw new Error(`No JSON-RPC response for id ${id} in SSE stream: ${text}`);
		}
		return messages[messages.length - 1];
	}
	return JSON.parse(text) as JsonRpcResponse;
}

async function callTool(
	name: string,
	args: Record<string, unknown>,
	token: string,
): Promise<NonNullable<JsonRpcResponse["result"]>> {
	const response = await rpc("tools/call", { name, arguments: args }, token);
	if (response.error) {
		throw new Error(`tools/call ${name} failed: ${response.error.message}`);
	}
	if (!response.result) {
		throw new Error(`tools/call ${name} returned no result`);
	}
	return response.result;
}

function resultText(result: NonNullable<JsonRpcResponse["result"]>): string {
	return (result.content ?? []).map((item) => item.text ?? "").join("\n");
}

interface NoteShape {
	id: string;
	account: string;
	kind: string;
	text: string;
}

async function createNote(token: string, account: string, text: string, kind?: string): Promise<NoteShape> {
	const result = await callTool("create_note", { account, text, ...(kind ? { kind } : {}) }, token);
	expect(result.isError).not.toBe(true);
	return result.structuredContent as unknown as NoteShape;
}

describe("step 04 MCP server (OAuth + per-user notes)", () => {
	it("rejects an unauthenticated /mcp request with 401 and a discovery challenge", async () => {
		const response = await exports.default.fetch(MCP_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(response.status).toBe(401);
		const challenge = response.headers.get("WWW-Authenticate") ?? "";
		expect(challenge).toContain("Bearer");
		// The challenge must point clients at the protected-resource
		// metadata, which is how they discover where to sign in.
		expect(challenge).toContain("resource_metadata");
		expect(challenge).toContain("/.well-known/oauth-protected-resource");
	});

	it("rejects a request with a garbage token with 401", async () => {
		const response = await exports.default.fetch(MCP_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Authorization: "Bearer not-a-real-token",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(response.status).toBe(401);
	});

	it("serves the OAuth discovery metadata endpoints", async () => {
		const protectedResponse = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource`);
		expect(protectedResponse.status).toBe(200);
		const protectedDoc = (await protectedResponse.json()) as {
			resource: string;
			authorization_servers: string[];
			bearer_methods_supported?: string[];
		};
		expect(protectedDoc.resource).toBe(resource);
		expect(protectedDoc.resource.endsWith("/mcp")).toBe(true);
		expect(protectedDoc.authorization_servers).toEqual([issuer]);
		expect(protectedDoc.bearer_methods_supported).toContain("header");

		const serverResponse = await exports.default.fetch(
			`${BASE}/api/auth/.well-known/oauth-authorization-server`,
		);
		expect(serverResponse.status).toBe(200);
		const serverDoc = (await serverResponse.json()) as {
			issuer: string;
			authorization_endpoint: string;
			token_endpoint: string;
			jwks_uri: string;
			registration_endpoint?: string;
			client_id_metadata_document_supported?: boolean;
		};
		expect(serverDoc.issuer).toBe(issuer);
		expect(serverDoc.authorization_endpoint).toContain("/oauth2/authorize");
		expect(serverDoc.token_endpoint).toContain("/oauth2/token");
		expect(serverDoc.jwks_uri).toContain("/jwks");
		// CIMD is advertised, and DCR stays available as the fallback.
		expect(serverDoc.client_id_metadata_document_supported).toBe(true);
		expect(serverDoc.registration_endpoint).toContain("/oauth2/register");
	});

	it("lists the five tools for an authenticated user", async () => {
		const response = await rpc("tools/list", undefined, adminToken);
		const names = (response.result?.tools ?? []).map((tool) => tool.name);
		expect(names).toEqual(
			expect.arrayContaining(["create_note", "list_notes", "get_note", "delete_note", "list_company_members"]),
		);
		expect(names).toHaveLength(5);
	});

	it("keeps the step 03 primitives working for the signed-in user", async () => {
		const account = `Karachi Foods ${crypto.randomUUID().slice(0, 8)}`;
		const note = await createNote(adminToken, account, "Called Ali, wants a price list on Friday", "call");

		const list = await callTool("list_notes", { account }, adminToken);
		const ids = ((list.structuredContent?.notes ?? []) as Array<{ id: string }>).map((n) => n.id);
		expect(ids).toContain(note.id);

		const got = await callTool("get_note", { id: note.id }, adminToken);
		expect((got.structuredContent as unknown as NoteShape).text).toBe(
			"Called Ali, wants a price list on Friday",
		);

		const resources = await rpc("resources/list", undefined, adminToken);
		expect((resources.result?.resources ?? []).map((r) => r.uri)).toContain(`note://${note.id}`);

		const read = await rpc("resources/read", { uri: `note://${note.id}` }, adminToken);
		expect(read.error).toBeUndefined();
		expect(read.result?.contents?.[0]?.text).toBe("Called Ali, wants a price list on Friday");

		const prompt = await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, adminToken);
		expect(prompt.error).toBeUndefined();
		const promptText = (prompt.result?.messages ?? []).map((m) => m.content.text ?? "").join("\n");
		expect(promptText).toContain("Called Ali, wants a price list on Friday");

		const deleted = await callTool("delete_note", { id: note.id }, adminToken);
		expect(deleted.structuredContent?.deleted).toBe(true);
	});

	it("one user cannot list, read, or delete another user's notes — even in the same company", async () => {
		const account = `Secret Account ${crypto.randomUUID().slice(0, 8)}`;
		const note = await createNote(adminToken, account, "Ayesha's private note about pricing");

		// Bilal is in the SAME company but is a different user: his list
		// must not contain Ayesha's note.
		const memberList = await callTool("list_notes", { account }, memberToken);
		expect(memberList.structuredContent?.count).toBe(0);

		// Reading it by id fails as not-found (its existence is not leaked).
		const memberGet = await callTool("get_note", { id: note.id }, memberToken);
		expect(memberGet.isError).toBe(true);

		// The resource is invisible to him too.
		const memberRead = await rpc("resources/read", { uri: `note://${note.id}` }, memberToken);
		expect(memberRead.error).toBeDefined();
		const memberResources = await rpc("resources/list", undefined, memberToken);
		expect((memberResources.result?.resources ?? []).map((r) => r.uri)).not.toContain(`note://${note.id}`);

		// Deleting it fails, and the note is still there for its owner.
		const memberDelete = await callTool("delete_note", { id: note.id }, memberToken);
		expect(memberDelete.isError).toBe(true);
		const adminGet = await callTool("get_note", { id: note.id }, adminToken);
		expect(adminGet.isError).not.toBe(true);

		// And a user from another company is equally shut out.
		const otherList = await callTool("list_notes", { account }, otherToken);
		expect(otherList.structuredContent?.count).toBe(0);
	});

	it("a member calling list_company_members gets a clear 403-style error", async () => {
		const result = await callTool("list_company_members", {}, memberToken);
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("403 Forbidden");
		expect(resultText(result)).toContain("admin-only");
		expect(resultText(result)).toContain('"member"');
	});

	it("an admin calling list_company_members gets the company's members and roles", async () => {
		const result = await callTool("list_company_members", {}, adminToken);
		expect(result.isError).not.toBe(true);
		const structured = result.structuredContent as unknown as {
			companyId: string;
			count: number;
			members: Array<{ userId: string; email: string; role: string }>;
		};
		expect(structured.companyId).toBe(ORG_A);
		expect(structured.count).toBe(2);
		const byEmail = new Map(structured.members.map((m) => [m.email, m.role]));
		expect(byEmail.get("ayesha@example.com")).toBe("admin");
		expect(byEmail.get("bilal@example.com")).toBe("member");
		// Company B's user is not in Company A's list.
		expect(byEmail.has("chen@example.com")).toBe(false);
	});

	it("signing up creates the user, a personal company, and an admin membership", async () => {
		const email = `new-${crypto.randomUUID().slice(0, 8)}@example.com`;
		const response = await exports.default.fetch(`${BASE}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "New User", email, password: "test-password-123" }),
		});
		expect(response.status).toBe(200);

		const userRow = await env.AUTH_DB.prepare("SELECT id FROM user WHERE email = ?")
			.bind(email)
			.first<{ id: string }>();
		expect(userRow).not.toBeNull();
		const membership = await env.AUTH_DB.prepare(
			"SELECT organization_id AS organizationId, role FROM member WHERE user_id = ?",
		)
			.bind(userRow!.id)
			.first<{ organizationId: string; role: string }>();
		expect(membership).not.toBeNull();
		expect(membership!.role).toBe("admin");
		const org = await env.AUTH_DB.prepare("SELECT name FROM organization WHERE id = ?")
			.bind(membership!.organizationId)
			.first<{ name: string }>();
		expect(org?.name).toContain("New User");
	});
});

describe("CIMD metadata fetch transport", () => {
	it.each([301, 302, 303, 307, 308])("refuses an HTTP %i redirect instead of following it", async (status) => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(null, { status, headers: { Location: "https://elsewhere.example/client.json" } })) as typeof fetch;
		try {
			await expect(fetchClientMetadataResource("https://client.example/client.json")).rejects.toThrow(
				"redirect",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("lets a 304 Not Modified response through (CIMD cache revalidation)", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => new Response(null, { status: 304 })) as typeof fetch;
		try {
			const response = await fetchClientMetadataResource("https://client.example/client.json", {
				headers: { "If-None-Match": '"abc123"' },
			});
			expect(response.status).toBe(304);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("refuses non-HTTPS URLs and special-use hosts before fetching", async () => {
		await expect(fetchClientMetadataResource("http://client.example/client.json")).rejects.toThrow("HTTPS");
		await expect(fetchClientMetadataResource("https://127.0.0.1/client.json")).rejects.toThrow("special-use");
		await expect(fetchClientMetadataResource("https://localhost/client.json")).rejects.toThrow("special-use");
	});
});

describe("fail-closed auth secret and deterministic default company", () => {
	it("refuses to run auth when BETTER_AUTH_SECRET is missing or blank", () => {
		// No committed fallback: a missing binding must fail loudly,
		// never silently sign tokens with a publicly known value.
		expect(() => requireBetterAuthSecret(undefined)).toThrow("BETTER_AUTH_SECRET is not set");
		expect(() => requireBetterAuthSecret("")).toThrow("BETTER_AUTH_SECRET is not set");
		expect(() => requireBetterAuthSecret("   ")).toThrow("BETTER_AUTH_SECRET is not set");
		expect(requireBetterAuthSecret("a-real-secret-value")).toBe("a-real-secret-value");
	});

	it("picks the earliest membership as the default company, deterministically", async () => {
		// Two memberships inserted newest-first: the default must be
		// the earliest-joined company (the personal company created at
		// sign-up), not whichever row an unordered limit(1) returns.
		const now = Date.now();
		const userId = `user-default-org-${crypto.randomUUID()}`;
		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				"INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
			).bind(userId, "Default Org Tester", `${userId}@example.com`, now, now),
			env.AUTH_DB.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)").bind(
				"org-joined-later", "Joined Later", `joined-later-${userId}`, now),
			env.AUTH_DB.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)").bind(
				"org-joined-first", "Joined First", `joined-first-${userId}`, now),
			env.AUTH_DB.prepare(
				"INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
			).bind(`member-later-${userId}`, "org-joined-later", userId, "member", now + 60_000),
			env.AUTH_DB.prepare(
				"INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
			).bind(`member-first-${userId}`, "org-joined-first", userId, "admin", now),
		]);
		expect(await defaultOrganizationId(env.AUTH_DB, userId)).toBe("org-joined-first");
	});
});
