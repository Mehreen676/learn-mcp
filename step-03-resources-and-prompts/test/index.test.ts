import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/**
 * Integration tests for the Step 03 notes server, run in the Workers
 * runtime. They call the Worker's own /mcp endpoint over HTTP, exactly as
 * an MCP client (Claude, ChatGPT, the MCP Inspector) would, and exercise
 * all three primitives end to end against the local (Miniflare) NOTES KV
 * namespace from this step's wrangler config — never a real namespace:
 * the four notes tools (from step 02), the notes as resources
 * (note://{id}), and the summarize_notes prompt.
 *
 * ORDER MATTERS for exactly one test: "prompts/get on an empty store" must
 * run before any test has created a note, because all tests in this file
 * share one local KV namespace. It is declared first for that reason.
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

interface ResourceInfo {
	uri: string;
	name: string;
	description?: string;
	mimeType?: string;
}

interface ResourceTemplateInfo {
	uriTemplate: string;
	name: string;
	mimeType?: string;
}

interface PromptInfo {
	name: string;
	title?: string;
	description?: string;
	arguments?: Array<{ name: string; required?: boolean }>;
}

interface PromptMessage {
	role: string;
	content: { type: string; text?: string };
}

interface JsonRpcResponse {
	jsonrpc: string;
	id: number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		isError?: boolean;
		tools?: ToolInfo[];
		resources?: ResourceInfo[];
		resourceTemplates?: ResourceTemplateInfo[];
		contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
		prompts?: PromptInfo[];
		description?: string;
		messages?: PromptMessage[];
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

function promptText(result: NonNullable<JsonRpcResponse["result"]>): string {
	return (result.messages ?? [])
		.map((message) => message.content.text ?? "")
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
// namespace can never see each other's notes (except through unfiltered
// lists, which assert membership rather than exact contents).
function uniqueAccount(label: string): string {
	return `${label} ${crypto.randomUUID().slice(0, 8)}`;
}

describe("step 03 MCP server (tools + resources + prompt)", () => {
	// MUST RUN FIRST: nothing has been created yet in this file's KV
	// namespace, so the store is genuinely empty here.
	it("prompts/get on an empty store returns a graceful message, and resources/list is empty", async () => {
		const response = await rpc("prompts/get", { name: "summarize_notes", arguments: {} });
		expect(response.error).toBeUndefined();
		const text = promptText(response.result!);
		expect(text).toContain("nothing to summarize");
		expect(text).toContain("create_note");
		// The model must never be led to invent notes.
		expect(text).toContain("Do not invent any notes");

		const list = await rpc("resources/list");
		expect(list.error).toBeUndefined();
		expect(list.result?.resources).toEqual([]);
	});

	it("lists exactly the four notes tools", async () => {
		const response = await rpc("tools/list");
		const names = (response.result?.tools ?? []).map((tool) => tool.name);
		expect(names).toContain("create_note");
		expect(names).toContain("list_notes");
		expect(names).toContain("get_note");
		expect(names).toContain("delete_note");
		expect(names).toHaveLength(4);
		// The step 01 demo tools are gone, and the badly designed teaching
		// tool from step 02's src/bad-design.ts is never registered.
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

	// --- Resources ------------------------------------------------------------

	it("resources/list returns each saved note as a note:// resource", async () => {
		const account = uniqueAccount("Resource Mart");
		const created = await createNote(account, "Resource-visible note", "email");

		const response = await rpc("resources/list");
		expect(response.error).toBeUndefined();
		const resources = response.result?.resources ?? [];
		const found = resources.find((resource) => resource.uri === `note://${created.id}`);
		expect(found).toBeDefined();
		expect(found?.name).toContain(account);
		expect(found?.mimeType).toBe("text/plain");
		expect(found?.description).toContain("Resource-visible note");
	});

	it("resources/templates/list exposes the note://{id} template", async () => {
		const response = await rpc("resources/templates/list");
		expect(response.error).toBeUndefined();
		const templates = response.result?.resourceTemplates ?? [];
		expect(templates).toHaveLength(1);
		expect(templates[0].uriTemplate).toBe("note://{id}");
		expect(templates[0].name).toBe("note");
		expect(templates[0].mimeType).toBe("text/plain");
	});

	it("resources/read returns the note's full text as its content", async () => {
		const account = uniqueAccount("Readback Store");
		const created = await createNote(account, "The full text of this note, word for word", "task");

		const response = await rpc("resources/read", { uri: `note://${created.id}` });
		expect(response.error).toBeUndefined();
		const contents = response.result?.contents ?? [];
		expect(contents).toHaveLength(1);
		expect(contents[0].uri).toBe(`note://${created.id}`);
		expect(contents[0].mimeType).toBe("text/plain");
		expect(contents[0].text).toBe("The full text of this note, word for word");
	});

	it("resources/read of an unknown id returns a protocol error", async () => {
		const response = await rpc("resources/read", { uri: "note://no-such-note-id" });
		// A proper JSON-RPC error (ResourceNotFoundError), not a result.
		expect(response.result).toBeUndefined();
		expect(response.error).toBeDefined();
		expect(response.error?.message).toContain("no-such-note-id");
	});

	it("a deleted note disappears from resources/list and resources/read", async () => {
		const account = uniqueAccount("Vanishing Foods");
		const created = await createNote(account, "Soon to be deleted");
		await callTool("delete_note", { id: created.id });

		const list = await rpc("resources/list");
		const uris = (list.result?.resources ?? []).map((resource) => resource.uri);
		expect(uris).not.toContain(`note://${created.id}`);

		const read = await rpc("resources/read", { uri: `note://${created.id}` });
		expect(read.error).toBeDefined();
	});

	// --- Prompt ---------------------------------------------------------------

	it("prompts/list offers summarize_notes with an optional tag argument", async () => {
		const response = await rpc("prompts/list");
		expect(response.error).toBeUndefined();
		const prompts = response.result?.prompts ?? [];
		expect(prompts).toHaveLength(1);
		expect(prompts[0].name).toBe("summarize_notes");
		const args = prompts[0].arguments ?? [];
		expect(args.map((arg) => arg.name)).toEqual(["tag"]);
		expect(args[0].required).not.toBe(true);
	});

	it("prompts/get builds the summary request from the actual saved notes", async () => {
		const account = uniqueAccount("Promptville Traders");
		const first = await createNote(account, "Promised the winter catalogue by Monday", "task");
		const second = await createNote(account, "Paid the November invoice in full", "email");

		// Untagged: every saved note is fair game, so both must be included.
		const all = await rpc("prompts/get", { name: "summarize_notes", arguments: {} });
		expect(all.error).toBeUndefined();
		const allText = promptText(all.result!);
		expect(allText).toContain("Promised the winter catalogue by Monday");
		expect(allText).toContain("Paid the November invoice in full");
		// The message points the model at the tools and the resources too.
		expect(allText).toContain("list_notes");
		expect(allText).toContain(`note://${first.id}`);
		expect(allText).toContain(`note://${second.id}`);

		// Tagged by (part of) the account name: the same notes, narrowed scope.
		const tagged = await rpc("prompts/get", {
			name: "summarize_notes",
			arguments: { tag: account },
		});
		expect(tagged.error).toBeUndefined();
		const taggedText = promptText(tagged.result!);
		expect(taggedText).toContain(`matching the tag "${account}"`);
		expect(taggedText).toContain("Promised the winter catalogue by Monday");
		expect(tagged.result?.description).toContain(account);
	});

	it("prompts/get with a kind tag includes only notes of that kind for the account", async () => {
		const account = uniqueAccount("Kindcheck Market");
		await createNote(account, "Kindcheck call note about delivery slots", "call");
		await createNote(account, "Kindcheck meeting note about shelf space", "meeting");

		const response = await rpc("prompts/get", {
			name: "summarize_notes",
			arguments: { tag: "call" },
		});
		expect(response.error).toBeUndefined();
		const text = promptText(response.result!);
		// "call" matches every call note in the store (other tests' too) —
		// what must hold is that this account's call note is in and a
		// meeting-kind line for this account is not presented as a note.
		expect(text).toContain("Kindcheck call note about delivery slots");
		expect(text).not.toContain("Kindcheck meeting note about shelf space");
	});

	it("prompts/get with a tag that matches nothing answers gracefully", async () => {
		const response = await rpc("prompts/get", {
			name: "summarize_notes",
			arguments: { tag: "zzz-no-such-tag-zzz" },
		});
		expect(response.error).toBeUndefined();
		const text = promptText(response.result!);
		expect(text).toContain("none of my");
		expect(text).toContain("zzz-no-such-tag-zzz");
		expect(text).toContain("Do not invent any notes");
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
