/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import migrationSql from "../migrations/0000_auth_schema.sql?raw";
import tierMigrationSql from "../migrations/0001_tenant_tier.sql?raw";
import {
	DRAFT_TTL_MS,
	RATE_LIMIT_MAX_CALLS,
} from "../src/draft";

/**
 * Step 11 Durable Object tests, run in the Workers runtime, fully
 * offline. They call the Worker's own /mcp endpoint exactly as a
 * client would (same seed-and-sign pattern as test/index.test.ts:
 * the real D1 migrations, users / organizations / members seeded
 * directly in D1, access tokens signed with a key from the jwks
 * table), and they also talk to the UserState object directly
 * through its Durable Object stub, which is how the rate limit is
 * proven with truly simultaneous calls.
 *
 * Seeded people:
 * - Ayesha Admin — admin of Company A
 * - Bilal Member — member of Company A
 * - Sana Shared  — the SAME user id in Company A and Company B
 *   (a member of both), so the isolation test can use one user id
 *   in two companies.
 */

const BASE = "https://example.com";
const MCP_URL = `${BASE}/mcp`;

const ORG_A = "org-a-test";
const ORG_B = "org-b-test";
const ADMIN_ID = "user-ayesha-admin";
const MEMBER_ID = "user-bilal-member";
const SHARED_ID = "user-sana-shared";
const KEY_ID = "test-signing-key-1";

let issuer = "";
let resource = "";
let signKey: CryptoKey;
let adminToken = "";
let memberToken = "";
let sharedTokenA = "";
let sharedTokenB = "";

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
	const statements = migrationSql
		.split("--> statement-breakpoint")
		.map((statement: string) => statement.trim())
		.filter((statement: string) => statement.length > 0);
	try {
		await env.AUTH_DB.batch(statements.map((statement: string) => env.AUTH_DB.prepare(statement)));
		await env.AUTH_DB.prepare(tierMigrationSql.trim()).run();
	} catch {
		// Already applied by another suite sharing this storage.
	}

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
		env.AUTH_DB.prepare(insertUser).bind(SHARED_ID, "Sana Shared", "sana@example.com", now, now),
		env.AUTH_DB.prepare(insertOrg).bind(ORG_A, "Company A", "company-a-test", now),
		env.AUTH_DB.prepare(insertOrg).bind(ORG_B, "Company B", "company-b-test", now),
		env.AUTH_DB.prepare(insertMember).bind("member-1", ORG_A, ADMIN_ID, "admin", now),
		env.AUTH_DB.prepare(insertMember).bind("member-2", ORG_A, MEMBER_ID, "member", now),
		env.AUTH_DB.prepare(insertMember).bind("member-3", ORG_A, SHARED_ID, "member", now),
		env.AUTH_DB.prepare(insertMember).bind("member-4", ORG_B, SHARED_ID, "member", now),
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

	adminToken = await signAccessToken(ADMIN_ID, ORG_A);
	memberToken = await signAccessToken(MEMBER_ID, ORG_A);
	sharedTokenA = await signAccessToken(SHARED_ID, ORG_A);
	sharedTokenB = await signAccessToken(SHARED_ID, ORG_B);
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

// --- The object, reached directly ---------------------------------------------

function userStateStub(orgId: string, userId: string) {
	const id = env.USER_STATE.idFromName(`org:${orgId}:user:${userId}`);
	return env.USER_STATE.get(id);
}

describe("step 11 tenant isolation: one object per user per company", () => {
	it("two users with the same user id in different companies never share an object", async () => {
		// The same person (Sana) in Company A and in Company B: the
		// object name carries the company, so the two sides are two
		// different objects. A draft built as A must be invisible as B.
		const add = await callTool(
			"add_to_draft",
			{ customerId: "cust-a-1", productId: "prod-a-1", quantity: 2 },
			sharedTokenA,
		);
		expect(add.isError).not.toBe(true);

		const asB = await callTool("view_draft", {}, sharedTokenB);
		expect(asB.isError).not.toBe(true);
		expect((asB.structuredContent as { hasDraft: boolean }).hasDraft).toBe(false);
		expect(resultText(asB)).toContain("empty");

		const asA = await callTool("view_draft", {}, sharedTokenA);
		expect((asA.structuredContent as { hasDraft: boolean }).hasDraft).toBe(true);
		expect(resultText(asA)).toContain("cust-a-1");
		expect(resultText(asA)).toContain("prod-a-1");

		// The same check at the stub level: the two names are two objects.
		const draftA = await userStateStub(ORG_A, SHARED_ID).getDraft();
		const draftB = await userStateStub(ORG_B, SHARED_ID).getDraft();
		expect(draftA?.customerId).toBe("cust-a-1");
		expect(draftB).toBeNull();

		// Tidy up, so later tests in this file start with no draft.
		await callTool("clear_draft", {}, sharedTokenA);
	});

	it("one user's draft is invisible to another user in the SAME company", async () => {
		await callTool(
			"add_to_draft",
			{ customerId: "cust-a-9", productId: "prod-a-9", quantity: 1 },
			adminToken,
		);
		const bilal = await callTool("view_draft", {}, memberToken);
		expect((bilal.structuredContent as { hasDraft: boolean }).hasDraft).toBe(false);
		await callTool("clear_draft", {}, adminToken);
	});
});

describe("step 11 draft order tools", () => {
	it("a draft builds over several calls: first item needs a customer, repeats merge, a second customer is refused", async () => {
		// No customer on the first item: the draft cannot start.
		const noCustomer = await callTool(
			"add_to_draft",
			{ productId: "prod-a-1", quantity: 1 },
			adminToken,
		);
		expect(noCustomer.isError).toBe(true);
		expect(resultText(noCustomer)).toContain("customer");

		await callTool(
			"add_to_draft",
			{ customerId: "cust-a-1", orderDate: "2026-12-09", productId: "prod-a-1", quantity: 2 },
			adminToken,
		);
		// Same product again: the quantity merges instead of a new line.
		const merged = await callTool(
			"add_to_draft",
			{ productId: "prod-a-1", quantity: 3 },
			adminToken,
		);
		expect(merged.isError).not.toBe(true);
		const mergedDraft = merged.structuredContent as {
			items: Array<{ productId: string; quantity: number }>;
			lines: number;
			totalUnits: number;
		};
		expect(mergedDraft.lines).toBe(1);
		expect(mergedDraft.totalUnits).toBe(5);
		expect(mergedDraft.items[0]).toEqual({ productId: "prod-a-1", quantity: 5 });

		// A second product joins as a second line.
		await callTool("add_to_draft", { productId: "prod-a-2", quantity: 1 }, adminToken);
		const viewed = await callTool("view_draft", {}, adminToken);
		const draft = viewed.structuredContent as {
			hasDraft: boolean;
			customerId: string;
			orderDate: string;
			lines: number;
			totalUnits: number;
		};
		expect(draft.hasDraft).toBe(true);
		expect(draft.customerId).toBe("cust-a-1");
		expect(draft.orderDate).toBe("2026-12-09");
		expect(draft.lines).toBe(2);
		expect(draft.totalUnits).toBe(6);

		// A different customer in the same draft is refused.
		const wrongCustomer = await callTool(
			"add_to_draft",
			{ customerId: "cust-a-2", productId: "prod-a-3", quantity: 1 },
			adminToken,
		);
		expect(wrongCustomer.isError).toBe(true);
		expect(resultText(wrongCustomer)).toContain("cust-a-1");

		// clear_draft empties it; clearing again is fine.
		const cleared = await callTool("clear_draft", {}, adminToken);
		expect(cleared.isError).not.toBe(true);
		const after = await callTool("view_draft", {}, adminToken);
		expect((after.structuredContent as { hasDraft: boolean }).hasDraft).toBe(false);
		const clearedAgain = await callTool("clear_draft", {}, adminToken);
		expect(clearedAgain.isError).not.toBe(true);
	});

	it("submit_draft with an empty draft is refused, and a draft that fails validation is kept", async () => {
		// Empty draft: nothing to submit.
		const empty = await callTool("submit_draft", {}, adminToken);
		expect(empty.isError).toBe(true);
		expect(resultText(empty)).toContain("empty");

		// This offline suite has no Neon database, so a draft with a
		// made-up customer fails at the database step — and the draft
		// must SURVIVE, so the user can fix the customer and retry.
		// (The order itself being created and the draft cleared is
		// proven against real Postgres in test/draft-submit.test.ts.)
		await callTool(
			"add_to_draft",
			{ customerId: "cust-does-not-exist", productId: "prod-a-1", quantity: 1 },
			adminToken,
		);
		const failed = await callTool("submit_draft", {}, adminToken);
		expect(failed.isError).toBe(true);
		expect(resultText(failed)).toContain("sales database");
		const kept = await callTool("view_draft", {}, adminToken);
		expect((kept.structuredContent as { hasDraft: boolean }).hasDraft).toBe(true);
		expect(resultText(kept)).toContain("cust-does-not-exist");
		await callTool("clear_draft", {}, adminToken);
	});
});

describe("step 11 rate limit", () => {
	it("at most 20 write-tool calls per user per minute, proven with truly simultaneous calls", async () => {
		// 25 calls fired at once at ONE user's object: the object
		// runs one request at a time, and checkRateLimit's
		// read-check-write is atomic, so exactly 20 pass and 5 are
		// refused — no two calls can both slip past the limit.
		const stub = userStateStub(ORG_A, "user-rate-burn");
		const results = await Promise.all(
			Array.from({ length: 25 }, () => stub.checkRateLimit()),
		);
		const allowed = results.filter((r) => r.allowed);
		const refused = results.filter((r) => !r.allowed);
		expect(allowed).toHaveLength(RATE_LIMIT_MAX_CALLS);
		expect(refused).toHaveLength(5);
		for (const r of refused) {
			expect(r.retryAfterMs).toBeGreaterThan(0);
			expect(r.retryAfterMs).toBeLessThanOrEqual(60_000);
			expect(r.remaining).toBe(0);
		}
		// The window has not refilled: the next call is still refused.
		const next = await stub.checkRateLimit();
		expect(next.allowed).toBe(false);
		// Another user is untouched by this user's burn.
		const other = await userStateStub(ORG_A, "user-rate-other").checkRateLimit();
		expect(other.allowed).toBe(true);
		expect(other.remaining).toBe(RATE_LIMIT_MAX_CALLS - 1);
	});

	it("the limit is enforced through the tools, with a clear retry-after error", async () => {
		// Bilal burns his whole minute on add_to_draft (sequential
		// calls through the real tool path), then the next write is
		// refused with a message that says when to try again.
		// This test runs last for this user: nothing after it in this
		// file calls a write tool as Bilal.
		for (let i = 0; i < RATE_LIMIT_MAX_CALLS; i++) {
			const added = await callTool(
				"add_to_draft",
				{ customerId: "cust-b-1", productId: "prod-b-1", quantity: 1 },
				memberToken,
			);
			expect(added.isError, `call ${i + 1} should pass`).not.toBe(true);
		}
		const refused = await callTool("clear_draft", {}, memberToken);
		expect(refused.isError).toBe(true);
		expect(resultText(refused)).toContain("Rate limit");
		expect(resultText(refused)).toMatch(/wait \d+ second/i);
		// A read tool is NOT limited: the draft is still viewable.
		const viewed = await callTool("view_draft", {}, memberToken);
		expect(viewed.isError).not.toBe(true);
		expect((viewed.structuredContent as { hasDraft: boolean }).hasDraft).toBe(true);
	});
});

describe("step 11 alarm: a draft left untouched for 24 hours is cleared", () => {
	it("expireStaleDraft keeps a fresh draft and clears a day-old one", async () => {
		const stub = userStateStub(ORG_B, "user-alarm-test");
		await stub.addToDraft({ customerId: "cust-b-1", productId: "prod-b-1", quantity: 1 });
		const state = await stub.getState();
		expect(state.draft?.customerId).toBe("cust-b-1");
		expect(state.draftTouchedAt).not.toBeNull();

		// One hour later: the draft stays.
		const kept = await stub.expireStaleDraft(Date.now() + 60 * 60 * 1000);
		expect(kept).toBe(false);
		expect((await stub.getDraft())?.customerId).toBe("cust-b-1");

		// 25 hours later: the alarm's work clears it.
		const cleared = await stub.expireStaleDraft(Date.now() + 25 * 60 * 60 * 1000);
		expect(cleared).toBe(true);
		expect(await stub.getDraft()).toBeNull();

		// Nothing left to expire.
		const again = await stub.expireStaleDraft(Date.now() + 26 * 60 * 60 * 1000);
		expect(again).toBe(false);
	});

	it("a draft touched just under 24 hours ago survives", async () => {
		const stub = userStateStub(ORG_B, "user-alarm-edge");
		await stub.addToDraft({ customerId: "cust-b-2", productId: "prod-b-2", quantity: 1 });
		// Just under the 24-hour line: kept. (DRAFT_TTL_MS is a day.)
		const kept = await stub.expireStaleDraft(Date.now() + DRAFT_TTL_MS - 1000);
		expect(kept).toBe(false);
		expect((await stub.getDraft())?.customerId).toBe("cust-b-2");
		await stub.clearDraft();
	});
});

describe("step 11 alarm reschedule", () => {
	it("an early alarm fire reschedules instead of leaving the draft to live forever", async () => {
		const stub = userStateStub(ORG_B, "user-alarm-reschedule");
		await stub.addToDraft({ customerId: "cust-b-1", productId: "prod-b-1", quantity: 1 });
		const state = await stub.getState();
		const touchedAt = state.draftTouchedAt!;
		// Simulate the alarm firing an hour early: the runtime
		// consumes the alarm, then expireStaleDraft runs.
		const alarmAt = await runInDurableObject(stub, async (instance, ctx) => {
			await ctx.storage.deleteAlarm();
			const cleared = await instance.expireStaleDraft(touchedAt + 60 * 60 * 1000);
			expect(cleared).toBe(false);
			return ctx.storage.getAlarm();
		});
		// Rescheduled for exactly when the draft goes stale.
		expect(alarmAt).toBe(touchedAt + DRAFT_TTL_MS);
		expect((await stub.getDraft())?.customerId).toBe("cust-b-1");
		await stub.clearDraft();
	});
});
