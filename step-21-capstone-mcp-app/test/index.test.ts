import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import migrationSql from "../migrations/0000_auth_schema.sql?raw";
import tierMigrationSql from "../migrations/0001_tenant_tier.sql?raw";

/**
 * Integration tests for the Step 07 sales-data server, run in the Workers
 * runtime, fully offline. They call the Worker's own HTTP endpoints
 * exactly as a client would, against the local (Miniflare) AUTH_DB D1 database from this step's wrangler config.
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
	try {
		await env.AUTH_DB.batch(statements.map((statement: string) => env.AUTH_DB.prepare(statement)));
		// Step 07's D1 migration: the per-company tier column on organization.
		await env.AUTH_DB.prepare(tierMigrationSql.trim()).run();
	} catch {
		// Already applied by the tenancy suite sharing this storage.
	}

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
		tools?: Array<{ name: string; _meta?: Record<string, unknown> }>;
		skills?: Array<{ uri: string; frontmatter: { name: string; description: string }; resources: Array<{ uri: string; digest: string }> | "dynamic" }>;
		skill?: { uri: string; frontmatter: { name: string; description: string } };
		cacheScope?: string;
		ttlMs?: number;
		resources?: Array<{ uri: string; name: string; mimeType?: string }>;
		contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
		messages?: Array<{ content: { text?: string } }>;
	};
	error?: { code: number; message: string };
}

let nextId = 1;

async function rpc(
	method: string,
	params: Record<string, unknown> | undefined,
	token: string,
	extraHeaders: Record<string, string> = {},
): Promise<JsonRpcResponse> {
	const id = nextId++;
	// Modern (2026-07-28) requests carry the protocol envelope in
	// params._meta and the Mcp-Method header, per the current spec.
	if (extraHeaders["MCP-Protocol-Version"]) {
		extraHeaders = { ...extraHeaders, "Mcp-Method": method };
		params = {
			...(params ?? {}),
			_meta: {
				"io.modelcontextprotocol/protocolVersion": "2026-07-28",
				"io.modelcontextprotocol/clientInfo": { name: "step-11-test-client", version: "1.0.0" },
				"io.modelcontextprotocol/clientCapabilities": {},
			},
		};
	}
	const response = await exports.default.fetch(MCP_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${token}`,
			...extraHeaders,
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

describe("step 11 MCP server (OAuth + Neon sales tools + semantic search)", () => {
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

	it("lists the forty-three tools for an authenticated user", async () => {
		const response = await rpc("tools/list", undefined, adminToken);
		const names = (response.result?.tools ?? []).map((tool) => tool.name);
		expect(names).toEqual(
			expect.arrayContaining(["describe_schema", "answer_business_question", "compare_designs", "list_orders", "get_sales_summary", "create_order", "open_order_form", "list_company_members", "list_my_companies", "get_company_settings", "update_company_settings", "invite_member", "remove_member", "search_sales_policy", "find_products", "add_policy_document", "update_company_playbook", "add_to_draft", "view_draft", "clear_draft", "submit_draft", "bulk_import_orders", "get_import_status", "start_sales_report", "get_report_status", "approve_report", "generate_sales_report", "subscribe_to_events", "unsubscribe_from_events", "list_recent_events", "show_dashboard", "get_my_plan", "upgrade_plan", "list_products", "get_stock_levels", "list_suppliers", "create_purchase_order", "list_purchase_orders", "receive_delivery", "low_stock_report", "adjust_stock", "create_supplier", "create_product"]),
		);
		expect(names).toHaveLength(43);
		// The step 02–04 KV notes tools are gone in this step.
		expect(names).not.toContain("create_note");
	});

	it("the sales tools answer with a clear error when no real database is reachable", async () => {
		// This offline suite has no real Neon/Hyperdrive database behind
		// it (the Hyperdrive binding resolves to a local-only placeholder
		// and DATABASE_URL is unset), so the tools must answer with a
		// clear, recoverable error about the sales database instead of
		// pretending it answered. The query logic itself is covered
		// against a real Postgres engine in test/business.test.ts.
		for (const [name, args] of [
			["describe_schema", {}],
			["answer_business_question", { question: "monthly_revenue" }],
			["compare_designs", {}],
			["list_orders", {}],
			["get_sales_summary", { groupBy: "month" }],
			["create_order", { customerId: "cust-x", items: [{ productId: "prod-x", quantity: 1 }] }],
			["get_company_settings", {}],
			["update_company_settings", { currency: "EUR" }],
		] as Array<[string, Record<string, unknown>]>) {
			const result = await callTool(name, args, adminToken);
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("sales database");
		}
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

describe("step 10 Skills over MCP", () => {
	const SHARED_URI = "skill://monthly-sales-review/SKILL.md";
	// A client on the current (2026-07-28) protocol negotiates it with
	// this header; the cacheScope/ttlMs result fields exist only on
	// that protocol revision, so the skills calls send it.
	const MODERN = { "MCP-Protocol-Version": "2026-07-28" };
	const ownPlaybook = (org: string) => `skill://${org}/company-playbook/SKILL.md`;

	it("skills/list gives every company the shared skill plus ONLY its own playbook, cacheScope private", async () => {
		for (const [token, org, other] of [
			[adminToken, ORG_A, ORG_B],
			[otherToken, ORG_B, ORG_A],
		] as const) {
			const response = await rpc("skills/list", undefined, token, MODERN);
			expect(response.error).toBeUndefined();
			const uris = (response.result?.skills ?? []).map((skill) => skill.uri);
			expect(uris).toContain(SHARED_URI);
			expect(uris).toContain("skill://weekly-reorder-review/SKILL.md");
			expect(uris).toContain(ownPlaybook(org));
			expect(uris).not.toContain(ownPlaybook(other));
			expect(uris).toHaveLength(3);
			// Caller-dependent results are never shared-cacheable.
			expect(response.result?.cacheScope).toBe("private");
		}
	});

	it("skills/get returns the shared skill and the caller's own playbook", async () => {
		const shared = await rpc("skills/get", { uri: SHARED_URI }, adminToken, MODERN);
		expect(shared.error).toBeUndefined();
		expect(shared.result?.skill?.frontmatter.name).toBe("monthly-sales-review");
		expect(shared.result?.cacheScope).toBe("private");

		const own = await rpc("skills/get", { uri: ownPlaybook(ORG_A) }, adminToken, MODERN);
		expect(own.error).toBeUndefined();
		expect(own.result?.skill?.frontmatter.name).toBe("company-playbook");
		expect(own.result?.cacheScope).toBe("private");
	});

	it("skills/get for the OTHER company's playbook URI is refused (no skill served there)", async () => {
		const response = await rpc("skills/get", { uri: ownPlaybook(ORG_B) }, adminToken, MODERN);
		expect(response.error).toBeDefined();
		expect(response.result?.skill).toBeUndefined();
		const back = await rpc("skills/get", { uri: ownPlaybook(ORG_A) }, otherToken, MODERN);
		expect(back.error).toBeDefined();
	});

	it("resources/read serves the shared SKILL.md and the caller's own playbook — and not the other company's", async () => {
		const shared = await rpc("resources/read", { uri: SHARED_URI }, otherToken);
		expect(shared.error).toBeUndefined();
		const sharedText = (shared.result?.contents ?? []).map((c) => c.text ?? "").join("\n");
		expect(sharedText).toContain("Monthly Sales Review");
		expect(sharedText).toContain("get_sales_summary");

		const own = await rpc("resources/read", { uri: ownPlaybook(ORG_B) }, otherToken);
		expect(own.error).toBeUndefined();
		const ownText = (own.result?.contents ?? []).map((c) => c.text ?? "").join("\n");
		expect(ownText).toContain("Company Playbook");
		expect(ownText).toContain(ORG_B);

		const foreign = await rpc("resources/read", { uri: ownPlaybook(ORG_B) }, adminToken);
		expect(foreign.error).toBeDefined();
		expect((foreign.result?.contents ?? []).length).toBe(0);
	});

	it("resources/list shows the shared skill and the caller's own playbook only", async () => {
		const response = await rpc("resources/list", undefined, adminToken);
		const uris = (response.result?.resources ?? []).map((resource) => resource.uri);
		expect(uris).toContain(SHARED_URI);
		expect(uris).toContain(ownPlaybook(ORG_A));
		expect(uris).not.toContain(ownPlaybook(ORG_B));
	});

	it("a member calling update_company_playbook gets the same 403-style error", async () => {
		const result = await callTool("update_company_playbook", { salesTarget: 123 }, memberToken);
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("403 Forbidden");
		expect(resultText(result)).toContain("admin-only");
	});
});

describe("step 10 MCP Apps widgets", () => {
	const EXPECTED_WIDGETS = [
		{ tool: "list_orders", uri: "ui://widgets/orders-table.html" },
		{ tool: "get_sales_summary", uri: "ui://widgets/sales-chart.html" },
		{ tool: "create_order", uri: "ui://widgets/order-form.html" },
		{ tool: "open_order_form", uri: "ui://widgets/order-form.html" },
	];

	it("links each widget tool to its ui:// resource with the standard MCP Apps metadata", async () => {
		const response = await rpc("tools/list", undefined, adminToken);
		const byName = new Map((response.result?.tools ?? []).map((tool) => [tool.name, tool]));
		for (const { tool, uri } of EXPECTED_WIDGETS) {
			const meta = byName.get(tool)?._meta as
				| { ui?: { resourceUri?: string }; "ui/resourceUri"?: string }
				| undefined;
			expect(meta, `${tool} should carry UI metadata`).toBeDefined();
			// The standard key, plus the legacy flat key ext-apps adds
			// for older hosts — both must name the same resource.
			expect(meta!.ui?.resourceUri).toBe(uri);
			expect(meta!["ui/resourceUri"]).toBe(uri);
		}
		// A tool without a widget carries no UI metadata.
		const plain = byName.get("describe_schema")?._meta as { ui?: unknown } | undefined;
		expect(plain?.ui).toBeUndefined();
	});

	it("lists the three ui:// widget resources", async () => {
		const response = await rpc("resources/list", undefined, adminToken);
		const uris = (response.result?.resources ?? []).map((resource) => resource.uri);
		for (const { uri } of EXPECTED_WIDGETS) {
			expect(uris).toContain(uri);
		}
	});

	it.each(EXPECTED_WIDGETS.map(({ uri }) => uri))(
		"serves %s as a self-contained MCP Apps HTML resource",
		async (uri) => {
			const response = await rpc("resources/read", { uri }, adminToken);
			const contents = response.result?.contents ?? [];
			expect(contents).toHaveLength(1);
			expect(contents[0].uri).toBe(uri);
			// The MIME type is how the host knows to render the HTML in
			// a sandboxed frame instead of showing its source.
			expect(contents[0].mimeType).toBe("text/html;profile=mcp-app");
			const html = contents[0].text ?? "";
			// Non-trivial, self-contained bundle: the React mount point
			// and the inlined script, no external script src.
			expect(html.length).toBeGreaterThan(100_000);
			expect(html).toContain('id="root"');
			expect(html).not.toMatch(/<script[^>]+src="https?:/);
		},
	);

	it("the order form's create path still runs the validated create_order (bad input is rejected before any database work)", async () => {
		// Empty customerId and an empty items array fail the tool's Zod
		// schema — the same validation the widget's callServerTool
		// submission goes through — so the answer is a validation
		// error, never the database path and never a created order.
		const response = await rpc(
			"tools/call",
			{ name: "create_order", arguments: { customerId: "", items: [] } },
			adminToken,
		);
		const text = response.error
			? response.error.message
			: resultText(response.result!);
		expect(response.error !== undefined || response.result?.isError === true).toBe(true);
		expect(text.toLowerCase()).toMatch(/invalid|validation|too small|expected/);
		expect(text).not.toContain("sales database is not configured");
	});

	it("a widget-linked read tool still runs server-side for the caller's session only", async () => {
		// In this offline suite no Neon database is reachable, so
		// list_orders must answer with the server's database error —
		// proving the widget's data comes from the authenticated
		// server-side handler (tenant context from the token), not
		// from anything baked into the widget. Real tenant-scoped rows
		// are asserted in test/widgets-scoping.test.ts (PGlite).
		const result = await callTool("list_orders", {}, otherToken);
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("sales database");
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

describe("step 17 eval fixes carried to step 21 (2026-12-19 manual pass)", () => {
	it("open_order_form opens the form and creates no order (eval 8)", async () => {
		const result = await callTool("open_order_form", {}, adminToken);
		expect(result.isError).not.toBe(true);
		expect(result.structuredContent).toMatchObject({ formOpened: true, orderCreated: false });
		expect(resultText(result)).toContain("no order exists until you submit");
	});

	it("remove_member for a non-member is a clean structured not-found (eval 15)", async () => {
		const result = await callTool("remove_member", { email: "nobody-here@example.com" }, adminToken);
		expect(result.isError).not.toBe(true);
		expect(result.structuredContent).toMatchObject({
			status: "not_a_member",
			removedEmail: null,
			confirmationToken: null,
		});
		expect(resultText(result)).toContain("Nothing was removed");
	});

	it("tool descriptions steer submit_draft and generate_sales_report (evals 22, 26)", async () => {
		const response = await rpc("tools/list", undefined, adminToken);
		const byName = new Map((response.result?.tools ?? []).map((tool) => [tool.name, (tool as { description?: string }).description ?? ""]));
		expect(byName.get("submit_draft")).toContain("ALWAYS call this tool");
		expect(byName.get("submit_draft")).toContain("never a refusal from conversation memory");
		expect(byName.get("generate_sales_report")).toContain("Generate a NEW sales report");
		expect(byName.get("generate_sales_report")).toContain("never reuse");
		expect(byName.get("get_report_status")).toContain("never as a substitute for generating");
		expect(byName.get("find_products")).toContain("unitPrice");
		expect(byName.get("open_order_form")).toContain("never create a dummy order");
	});
});
