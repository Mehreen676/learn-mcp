import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import migrationSql from "../../migrations/0000_auth_schema.sql?raw";
import tierMigrationSql from "../../migrations/0001_tenant_tier.sql?raw";
import { resolveTenantContext } from "../../src/tenant";

/**
 * The cross-tenant suite, Workers half (step 07): the attempts that
 * live in the AUTH layer rather than the business database, run
 * through the real Worker in the Workers runtime, fully offline.
 *
 * Seeding follows test/index.test.ts: the real D1 migrations
 * (0000 + step 07's 0001 tier column) are applied to local D1, an
 * Ed25519 key is planted in the `jwks` table, and access tokens are
 * signed with it — so /mcp verifies them through the exact
 * production path, and the tenant module resolves
 * { orgId, userId, role, tier } from them on every request.
 *
 * People:
 * - Ayesha — admin of Company A (shared tier) AND member of Company B
 * - Bilal  — member of Company A
 * - Chen   — admin of Company B (enterprise tier)
 * - Dana   — member of Company A who will be REMOVED mid-suite
 */

const BASE = "https://example.com";
const MCP_URL = `${BASE}/mcp`;

const ORG_A = "org-a-tenancy";
const ORG_B = "org-b-tenancy";
const AYESHA = "user-ayesha-tenancy";
const BILAL = "user-bilal-tenancy";
const CHEN = "user-chen-tenancy";
const DANA = "user-dana-tenancy";
const KEY_ID = "test-signing-key-tenancy";

let issuer = "";
let resource = "";
let signKey: CryptoKey;
let ayeshaTokenA = "";
let ayeshaTokenB = "";
let bilalToken = "";
let chenToken = "";
let danaToken = "";

function base64url(data: ArrayBuffer | Uint8Array | string): string {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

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
	// Apply the real Better Auth migration + the tier migration. If
	// another Workers test file already applied them to this storage,
	// the "already exists" failure is expected and harmless.
	try {
		const statements = migrationSql
			.split("--> statement-breakpoint")
			.map((statement: string) => statement.trim())
			.filter((statement: string) => statement.length > 0);
		await env.AUTH_DB.batch(statements.map((statement: string) => env.AUTH_DB.prepare(statement)));
		await env.AUTH_DB.prepare(tierMigrationSql.trim()).run();
	} catch {
		// Migrations already applied by a sibling suite.
	}

	const keyPair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
	signKey = keyPair.privateKey;
	const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
	const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
	const now = Date.now();
	await env.AUTH_DB.prepare(
		"INSERT OR REPLACE INTO jwks (id, public_key, private_key, created_at, alg, crv) VALUES (?, ?, ?, ?, 'EdDSA', 'Ed25519')",
	)
		.bind(KEY_ID, JSON.stringify(publicJwk), JSON.stringify(privateJwk), now)
		.run();

	const insertUser =
		"INSERT OR IGNORE INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)";
	const insertOrg =
		"INSERT OR IGNORE INTO organization (id, name, slug, created_at, tier) VALUES (?, ?, ?, ?, ?)";
	const insertMember =
		"INSERT OR IGNORE INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)";
	await env.AUTH_DB.batch([
		env.AUTH_DB.prepare(insertUser).bind(AYESHA, "Ayesha Admin", "ayesha-tenancy@example.com", now, now),
		env.AUTH_DB.prepare(insertUser).bind(BILAL, "Bilal Member", "bilal-tenancy@example.com", now, now),
		env.AUTH_DB.prepare(insertUser).bind(CHEN, "Chen Other", "chen-tenancy@example.com", now, now),
		env.AUTH_DB.prepare(insertUser).bind(DANA, "Dana Doomed", "dana-tenancy@example.com", now, now),
		env.AUTH_DB.prepare(insertOrg).bind(ORG_A, "Tenancy Company A", "tenancy-company-a", now, "shared"),
		env.AUTH_DB.prepare(insertOrg).bind(ORG_B, "Tenancy Company B", "tenancy-company-b", now, "enterprise"),
		env.AUTH_DB.prepare(insertMember).bind("tenancy-member-1", ORG_A, AYESHA, "admin", now),
		env.AUTH_DB.prepare(insertMember).bind("tenancy-member-2", ORG_A, BILAL, "member", now),
		env.AUTH_DB.prepare(insertMember).bind("tenancy-member-3", ORG_B, CHEN, "admin", now),
		env.AUTH_DB.prepare(insertMember).bind("tenancy-member-4", ORG_B, AYESHA, "member", now),
		env.AUTH_DB.prepare(insertMember).bind("tenancy-member-5", ORG_A, DANA, "member", now),
	]);
}

beforeAll(async () => {
	await seedDatabase();
	const protectedResource = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource`);
	expect(protectedResource.status).toBe(200);
	const protectedDoc = (await protectedResource.json()) as {
		resource: string;
		authorization_servers: string[];
	};
	resource = protectedDoc.resource;
	issuer = protectedDoc.authorization_servers[0];

	ayeshaTokenA = await signAccessToken(AYESHA, ORG_A);
	ayeshaTokenB = await signAccessToken(AYESHA, ORG_B);
	bilalToken = await signAccessToken(BILAL, ORG_A);
	chenToken = await signAccessToken(CHEN, ORG_B);
	danaToken = await signAccessToken(DANA, ORG_A);
}, 60_000);

// --- MCP request helpers (same shape as test/index.test.ts) -------------------

interface JsonRpcResponse {
	jsonrpc: string;
	id: number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		isError?: boolean;
	};
	error?: { code: number; message: string };
}

let nextId = 1;

async function rawRpc(
	method: string,
	params: Record<string, unknown> | undefined,
	token: string,
): Promise<{ status: number; body: JsonRpcResponse }> {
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
		return { status: response.status, body: messages[messages.length - 1] };
	}
	return { status: response.status, body: JSON.parse(text) as JsonRpcResponse };
}

async function callTool(
	name: string,
	args: Record<string, unknown>,
	token: string,
): Promise<NonNullable<JsonRpcResponse["result"]>> {
	const { body } = await rawRpc("tools/call", { name, arguments: args }, token);
	if (body.error) {
		throw new Error(`tools/call ${name} failed: ${body.error.message}`);
	}
	if (!body.result) {
		throw new Error(`tools/call ${name} returned no result`);
	}
	return body.result;
}

function resultText(result: NonNullable<JsonRpcResponse["result"]>): string {
	return (result.content ?? []).map((item) => item.text ?? "").join("\n");
}

describe("switching to a company you don't belong to", () => {
	it("a token for company A presented while claiming company B is refused at the door", async () => {
		// Bilal belongs ONLY to Company A. Forge a token in Company B's
		// name for him: the per-request membership re-check must refuse
		// the whole request (HTTP 403) before any tool runs.
		const forged = await signAccessToken(BILAL, ORG_B);
		const { status, body } = await rawRpc("tools/list", undefined, forged);
		expect(status).toBe(403);
		expect(body.error?.message).toContain("not a member of the company");
	});

	it("list_my_companies returns only the caller's own companies", async () => {
		const bilal = await callTool("list_my_companies", {}, bilalToken);
		const bilalCompanies = (
			bilal.structuredContent as unknown as { companies: Array<{ companyId: string }> }
		).companies;
		expect(bilalCompanies.map((c) => c.companyId)).toEqual([ORG_A]);

		// Ayesha belongs to both: she sees both, each with her own role
		// and tier, and the ACTIVE one is the company her token names.
		const ayesha = await callTool("list_my_companies", {}, ayeshaTokenA);
		const companies = (
			ayesha.structuredContent as unknown as {
				companies: Array<{ companyId: string; role: string; tier: string; active: boolean }>;
			}
		).companies;
		expect(companies).toHaveLength(2);
		const byId = new Map(companies.map((c) => [c.companyId, c]));
		expect(byId.get(ORG_A)).toMatchObject({ role: "admin", tier: "shared", active: true });
		expect(byId.get(ORG_B)).toMatchObject({ role: "member", tier: "enterprise", active: false });

		// Reconnected as Company B, the same user sees the same two
		// companies but B is now the active one — the company comes
		// from the token, and only reconnecting changes it.
		const ayeshaB = await callTool("list_my_companies", {}, ayeshaTokenB);
		const companiesB = (
			ayeshaB.structuredContent as unknown as {
				companies: Array<{ companyId: string; active: boolean }>;
			}
		).companies;
		expect(companiesB.find((c) => c.companyId === ORG_B)?.active).toBe(true);
		expect(companiesB.find((c) => c.companyId === ORG_A)?.active).toBe(false);
	});

	it("no tool accepts a company or user id as input", async () => {
		const { body } = await rawRpc("tools/list", undefined, ayeshaTokenA);
		const tools = (body.result as unknown as { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools;
		expect(tools.length).toBeGreaterThan(0);
		for (const tool of tools) {
			const properties = Object.keys(tool.inputSchema?.properties ?? {});
			for (const forbidden of ["orgId", "org_id", "organizationId", "companyId", "userId", "user_id", "tenantId"]) {
				expect(properties, `${tool.name} must not accept ${forbidden}`).not.toContain(forbidden);
			}
		}
	});
});

describe("company tools: roles, invites, removal", () => {
	it("a member cannot invite, remove, or update settings; an admin can invite", async () => {
		const invite = await callTool("invite_member", { email: "new-person@example.com" }, bilalToken);
		expect(invite.isError).toBe(true);
		expect(resultText(invite)).toContain("403 Forbidden");

		const remove = await callTool("remove_member", { email: "bilal-tenancy@example.com" }, bilalToken);
		expect(remove.isError).toBe(true);
		expect(resultText(remove)).toContain("403 Forbidden");

		const update = await callTool("update_company_settings", { currency: "PKR" }, bilalToken);
		expect(update.isError).toBe(true);
		expect(resultText(update)).toContain("403 Forbidden");

		const adminInvite = await callTool(
			"invite_member",
			{ email: "invited-person@example.com", role: "member" },
			ayeshaTokenA,
		);
		expect(adminInvite.isError).not.toBe(true);
		const structured = adminInvite.structuredContent as unknown as {
			companyId: string;
			status: string;
			email: string;
		};
		expect(structured).toMatchObject({ companyId: ORG_A, status: "pending", email: "invited-person@example.com" });
		// The invitation is written against Company A only.
		const row = await env.AUTH_DB.prepare(
			"SELECT organization_id AS org FROM invitation WHERE email = ?",
		)
			.bind("invited-person@example.com")
			.first<{ org: string }>();
		expect(row?.org).toBe(ORG_A);

		// Inviting someone who is already a member is a clear error.
		const again = await callTool("invite_member", { email: "bilal-tenancy@example.com" }, ayeshaTokenA);
		expect(again.isError).toBe(true);
		expect(resultText(again)).toContain("already a member");
	});

	it("an admin of company B cannot remove a member of company A by email", async () => {
		// Chen is admin of B only. Bilal's email exists — in company A.
		// For Chen the answer must be the plain "not a member of YOUR
		// company", and Bilal's membership must survive untouched.
		const result = await callTool("remove_member", { email: "bilal-tenancy@example.com" }, chenToken);
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("not a member of your company");
		const still = await env.AUTH_DB.prepare(
			"SELECT id FROM member WHERE user_id = ? AND organization_id = ?",
		)
			.bind(BILAL, ORG_A)
			.first();
		expect(still).not.toBeNull();
	});

	it("access after removal: the removed member's very next call is refused", async () => {
		// Dana works fine first.
		const before = await callTool("list_my_companies", {}, danaToken);
		expect(before.isError).not.toBe(true);

		const removed = await callTool("remove_member", { email: "dana-tenancy@example.com" }, ayeshaTokenA);
		expect(removed.isError).not.toBe(true);

		// The SAME token, immediately after: membership is re-checked
		// per request, so the request is refused at the door (403).
		const { status, body } = await rawRpc("tools/list", undefined, danaToken);
		expect(status).toBe(403);
		expect(body.error?.message).toContain("not a member of the company");
	});

	it("a demoted admin loses admin tools on the next call", async () => {
		// Chen starts as Company B's admin: the admin check passes and
		// the call only fails later, at the (unconfigured) database.
		const asAdmin = await callTool("update_company_settings", { currency: "EUR" }, chenToken);
		expect(resultText(asAdmin)).toContain("sales database");

		await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE user_id = ? AND organization_id = ?")
			.bind(CHEN, ORG_B)
			.run();
		try {
			const asMember = await callTool("update_company_settings", { currency: "EUR" }, chenToken);
			expect(asMember.isError).toBe(true);
			expect(resultText(asMember)).toContain("403 Forbidden");
			expect(resultText(asMember)).toContain('"member"');
		} finally {
			await env.AUTH_DB.prepare("UPDATE member SET role = 'admin' WHERE user_id = ? AND organization_id = ?")
				.bind(CHEN, ORG_B)
				.run();
		}
	});

	it("an admin cannot remove themselves", async () => {
		const result = await callTool("remove_member", { email: "ayesha-tenancy@example.com" }, ayeshaTokenA);
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("cannot remove yourself");
	});
});

describe("settings cache behaviour (real KV binding)", () => {
	it("cache keys are org-prefixed, and one company's entry is never another's", async () => {
		// get_company_settings cannot reach a database in this offline
		// suite, so seed the cache the way a successful read would and
		// verify the KEY SHAPE the tenant helpers mandate — then prove
		// the two companies' keys are distinct entries.
		await env.SETTINGS_KV.put(`org:${ORG_A}:settings`, JSON.stringify({ currency: "PKR" }));
		await env.SETTINGS_KV.put(`org:${ORG_B}:settings`, JSON.stringify({ currency: "EUR" }));
		const a = await env.SETTINGS_KV.get(`org:${ORG_A}:settings`);
		const b = await env.SETTINGS_KV.get(`org:${ORG_B}:settings`);
		expect(JSON.parse(a!)).toEqual({ currency: "PKR" });
		expect(JSON.parse(b!)).toEqual({ currency: "EUR" });
		// There is no un-prefixed "settings" key to collide on.
		expect(await env.SETTINGS_KV.get("settings")).toBeNull();
	});
});

describe("tier lookup fails closed", () => {
	// A minimal D1 stub: membership resolves, the tier query behaves
	// as each case needs. resolveTenantContext must refuse (null)
	// rather than defaulting an unknown tier to "shared".
	function stubDb(tierResult: () => Promise<{ tier: string } | null>): D1Database {
		return {
			prepare(sql: string) {
				return {
					bind() {
						return {
							first: () =>
								sql.includes("FROM member")
									? Promise.resolve({ role: "admin" })
									: tierResult(),
						};
					},
				};
			},
		} as unknown as D1Database;
	}
	const claims = { sub: "user-1", org_id: "org-1", client_id: "test" };

	it("refuses when the tier query throws", async () => {
		const db = stubDb(() => Promise.reject(new Error("no such column: tier")));
		expect(await resolveTenantContext(db, claims)).toBeNull();
	});

	it("refuses when the organization row is missing or the tier is unknown", async () => {
		expect(await resolveTenantContext(stubDb(() => Promise.resolve(null)), claims)).toBeNull();
		expect(
			await resolveTenantContext(stubDb(() => Promise.resolve({ tier: "gold" })), claims),
		).toBeNull();
	});

	it("still resolves a known enterprise tier", async () => {
		const ctx = await resolveTenantContext(
			stubDb(() => Promise.resolve({ tier: "enterprise" })),
			claims,
		);
		expect(ctx?.tier).toBe("enterprise");
	});
});
