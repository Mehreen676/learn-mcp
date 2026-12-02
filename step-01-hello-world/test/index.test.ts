import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/**
 * Integration tests for the Step 01 MCP server, run in the Workers runtime.
 * They call the Worker's own /mcp endpoint over HTTP, exactly as an MCP
 * client (Claude, ChatGPT, the MCP Inspector) would.
 */

// The Workers test harness delivers requests to the Worker's own fetch
// handler; using example.com (as in Cloudflare's own examples) is what gives
// the request a Host header the MCP handler can validate. "localhost" here
// arrives with no Host header and the handler rightly rejects it.
const MCP_URL = "https://example.com/mcp";

interface JsonRpcResponse {
	jsonrpc: string;
	id: number;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
		isError?: boolean;
		tools?: Array<{ name: string }>;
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

describe("step 01 MCP server", () => {
	it("lists the greet and get_time tools", async () => {
		const response = await rpc("tools/list");
		const names = (response.result?.tools ?? []).map((tool) => tool.name);
		expect(names).toContain("greet");
		expect(names).toContain("get_time");
	});

	it("greet returns a greeting with the given name", async () => {
		const result = await callTool("greet", { name: "Mehreen" });
		expect(resultText(result)).toContain("Mehreen");
		expect(result.structuredContent?.greeting).toContain("Mehreen");
	});

	it("get_time returns the time in the requested timezone", async () => {
		const result = await callTool("get_time", { timezone: "Asia/Karachi" });
		expect(result.structuredContent?.timezone).toBe("Asia/Karachi");
		expect(resultText(result)).toContain("Asia/Karachi");
	});

	it("get_time returns a recoverable error for an unknown timezone", async () => {
		const result = await callTool("get_time", { timezone: "Not/AZone" });
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("Not/AZone");
	});

	// The point of the stateless design: the handler is shared, but a fresh
	// McpServer is built per request, so concurrent calls can never see each
	// other's data. If the server were created once at module level and kept
	// per-request state on it, these greetings would mix names up.
	it("keeps 20 concurrent greet calls separate (no shared state)", async () => {
		const names = [
			"Alpha",
			"Bravo",
			"Charlie",
			"Delta",
			"Echo",
			"Foxtrot",
			"Golf",
			"Hotel",
			"India",
			"Juliett",
			"Kilo",
			"Lima",
			"Mike",
			"November",
			"Oscar",
			"Papa",
			"Quebec",
			"Romeo",
			"Sierra",
			"Tango",
		];

		const results = await Promise.all(
			names.map((name) => callTool("greet", { name })),
		);

		results.forEach((result, index) => {
			const own = names[index];
			const greeting = String(result.structuredContent?.greeting ?? "");
			expect(greeting).toContain(own);
			for (const other of names) {
				if (other !== own) {
					expect(greeting).not.toContain(other);
				}
			}
		});
	});
});
