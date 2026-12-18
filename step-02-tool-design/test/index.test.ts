import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/**
 * Integration tests for the Step 02 notes server, run in the Workers
 * runtime. They call the Worker's own /mcp endpoint over HTTP, exactly as
 * an MCP client (Claude, ChatGPT, the MCP Inspector) would, and exercise
 * the notes tools end to end against the local (Miniflare) NOTES KV
 * namespace from this step's wrangler config — never a real namespace.
 */

// The Workers test harness delivers requests to the Worker's own fetch
// handler; using example.com (as in Cloudflare's own examples) is what gives
// the request a Host header the MCP handler can validate. "localhost" here
// arrives with no Host header and the handler rightly rejects it.
const MCP_URL = "https://example.com/mcp";

interface ToolInfo {
	name: string;
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
}

interface JsonRpcResponse {
	jsonrpc: string;
	id: number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		isError?: boolean;
		tools?: ToolInfo[];
	};
	error?: { code: number; message: string };
}

let nextId = 1;

/** Send one JSON-RPC request to /mcp and return the parsed response. */
async function rpc(
	method: string,
	params?: Record<string, unknown>,
): Promise<JsonRpcResponse> {
	const id = nextId++;
	const response = await exports.default.fetch(MCP_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});

	const text = await response.text();
	// With responseMode "auto" the handler may answer with plain JSON or with
	// an SSE stream of `data:` lines; accept either.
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
): Promise<NonNullable<JsonRpcResponse["result"]>> {
	const response = await rpc("tools/call", { name, arguments: args });
	if (response.error) {
		throw new Error(`tools/call ${name} failed: ${response.error.message}`);
	}
	if (!response.result) {
		throw new Error(`tools/call ${name} returned no result`);
	}
	return response.result;
}

function resultText(result: NonNullable<JsonRpcResponse["result"]>): string {
	return (result.content ?? [])
		.map((item) => item.text ?? "")
		.join("\n");
}

interface NoteShape {
	id: string;
	account: string;
	kind: string;
	text: string;
	createdAt: string;
	updatedAt: string;
}

async function createNote(account: string, text: string, kind?: string): Promise<NoteShape> {
	const result = await callTool("create_note", { account, text, ...(kind ? { kind } : {}) });
	expect(result.isError).not.toBe(true);
	return result.structuredContent as unknown as NoteShape;
}

// Every test uses its own account names, so tests sharing one local KV
// namespace can never see each other's notes.
function uniqueAccount(label: string): string {
	return `${label} ${crypto.randomUUID().slice(0, 8)}`;
}

describe("step 02 MCP server (notes toolset)", () => {
	it("lists exactly the four notes tools", async () => {
		const response = await rpc("tools/list");
		const names = (response.result?.tools ?? []).map((tool) => tool.name);
		expect(names).toContain("create_note");
		expect(names).toContain("list_notes");
		expect(names).toContain("get_note");
		expect(names).toContain("delete_note");
		expect(names).toHaveLength(4);
		// The step 01 demo tools are gone, and the badly designed teaching
		// tool from src/bad-design.ts is never registered.
		expect(names).not.toContain("greet");
		expect(names).not.toContain("notes");
	});

	it("marks annotations: reads read-only, delete destructive", async () => {
		const response = await rpc("tools/list");
		const byName = new Map((response.result?.tools ?? []).map((tool) => [tool.name, tool]));

		expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
		expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
		expect(byName.get("list_notes")?.annotations?.destructiveHint).toBe(false);
		expect(byName.get("get_note")?.annotations?.destructiveHint).toBe(false);

		expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);

		expect(byName.get("delete_note")?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
	});

	it("create_note returns the stored note with id and timestamps", async () => {
		const account = uniqueAccount("Karachi Foods");
		const note = await createNote(account, "Called Ali, wants a price list on Friday", "call");
		expect(note.id).toBeTruthy();
		expect(note.account).toBe(account);
		expect(note.kind).toBe("call");
		expect(note.text).toBe("Called Ali, wants a price list on Friday");
		expect(Date.parse(note.createdAt)).not.toBeNaN();
		expect(note.updatedAt).toBe(note.createdAt);
	});

	it("a note survives across separate requests: create, list, then get", async () => {
		const account = uniqueAccount("Lahore Traders");
		const created = await createNote(account, "Met Sana, asked for bulk rates", "meeting");

		// A separate request: the note is in KV, not in any request's memory,
		// so a later call (possibly served by another Worker copy) finds it.
		const list = await callTool("list_notes", { account });
		const summaries = (list.structuredContent?.notes ?? []) as Array<{ id: string; preview: string }>;
		expect(summaries.map((summary) => summary.id)).toContain(created.id);
		expect(summaries.find((summary) => summary.id === created.id)?.preview).toContain("Met Sana");

		const got = await callTool("get_note", { id: created.id });
		expect(got.isError).not.toBe(true);
		expect((got.structuredContent as unknown as NoteShape).text).toBe("Met Sana, asked for bulk rates");
		expect(resultText(got)).toContain("Met Sana");
	});

	it("list_notes without a filter returns notes from every account", async () => {
		const first = await createNote(uniqueAccount("Alpha Mart"), "First note");
		const second = await createNote(uniqueAccount("Beta Store"), "Second note");
		const list = await callTool("list_notes", { limit: 50 });
		const ids = ((list.structuredContent?.notes ?? []) as Array<{ id: string }>).map((note) => note.id);
		expect(ids).toContain(first.id);
		expect(ids).toContain(second.id);
	});

	it("get_note for a missing id returns a recoverable error", async () => {
		const result = await callTool("get_note", { id: "no-such-note-id" });
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("no-such-note-id");
		// Recoverable means it says what to do next.
		expect(resultText(result)).toContain("list_notes");
	});

	it("delete_note removes the note, and get_note then errors", async () => {
		const account = uniqueAccount("Delete Me Foods");
		const created = await createNote(account, "Temporary note");

		const deleted = await callTool("delete_note", { id: created.id });
		expect(deleted.isError).not.toBe(true);
		expect(deleted.structuredContent?.deleted).toBe(true);
		expect(deleted.structuredContent?.id).toBe(created.id);

		const got = await callTool("get_note", { id: created.id });
		expect(got.isError).toBe(true);

		const list = await callTool("list_notes", { account });
		expect(list.structuredContent?.count).toBe(0);
	});

	it("delete_note for a missing id returns a recoverable error", async () => {
		const result = await callTool("delete_note", { id: "no-such-note-id" });
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("list_notes");
	});

	it("create_note rejects empty text (schema validation)", async () => {
		const response = await rpc("tools/call", {
			name: "create_note",
			arguments: { account: "Karachi Foods", text: "   " },
		});
		// Either a protocol-level validation error or a tool error is fine;
		// what matters is the bad call never reaches storage.
		const rejected = response.error !== undefined || response.result?.isError === true;
		expect(rejected).toBe(true);
	});

	it("create_note rejects a kind outside the enum (schema validation)", async () => {
		const response = await rpc("tools/call", {
			name: "create_note",
			arguments: { account: "Karachi Foods", text: "A note", kind: "carrier-pigeon" },
		});
		const rejected = response.error !== undefined || response.result?.isError === true;
		expect(rejected).toBe(true);
	});
});

describe("list_notes truncation is surfaced, not silent", () => {
	it("flags truncated when more than 1000 notes are stored", async () => {
		// Seed past KV's 1000-key list page directly in the local
		// namespace. This runs last: it fills the shared store.
		const now = new Date().toISOString();
		for (let start = 0; start < 1005; start += 100) {
			await Promise.all(
				Array.from({ length: Math.min(100, 1005 - start) }, (_, offset) => {
					const i = start + offset;
					return env.NOTES.put(
						`note:truncation-${String(i).padStart(4, "0")}`,
						JSON.stringify({
							id: `truncation-${i}`,
							account: "Truncation Test",
							kind: "note",
							text: "seeded for the truncation test",
							createdAt: now,
							updatedAt: now,
						}),
						{
							metadata: {
								account: "Truncation Test",
								kind: "note",
								preview: "seeded for the truncation test",
								createdAt: now,
								updatedAt: now,
							},
						},
					);
				}),
			);
		}
		const result = await callTool("list_notes", { account: "Truncation Test", limit: 5 });
		expect(result.structuredContent?.truncated).toBe(true);
		expect(resultText(result)).toContain("truncated");
		expect(resultText(result)).toContain("1000");
	}, 60_000);
});
