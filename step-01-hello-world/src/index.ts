import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * Step 01: a minimal remote MCP server for Stockroom.
 *
 * The server is stateless (MCP spec 2026-07-28 removed protocol sessions):
 * `createMcpHandler` is created once at module level because it holds no
 * request data, and for every request it calls the factory below, which
 * builds a brand-new McpServer, registers the tools on it and answers that
 * one request. Nothing about a request is ever kept in module scope, so any
 * Worker copy can answer any request and concurrent calls cannot mix.
 */

// --- Tool schemas -----------------------------------------------------------
// One Zod schema per tool: it is the TypeScript type, the runtime check and
// the JSON Schema the model sees, all in one place.

const GreetInput = z.object({
	name: z
		.string()
		.trim()
		.min(1, "name must not be empty")
		.max(100, "name is too long")
		.describe("The name of the person to greet, e.g. \"Ayesha\"."),
});

const GreetOutput = z.object({
	greeting: z.string().describe("The friendly greeting for the given name."),
});

const GetTimeInput = z.object({
	timezone: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.optional()
		.describe(
			"Optional IANA timezone name, e.g. \"Asia/Karachi\" or \"Europe/London\". Defaults to UTC.",
		),
});

const GetTimeOutput = z.object({
	timezone: z.string().describe("The timezone the time is reported in."),
	currentTime: z
		.string()
		.describe("The current date and time in that timezone, in words."),
	utcTime: z.string().describe("The same instant as an ISO 8601 UTC string."),
});

// --- Server factory -----------------------------------------------------------

function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-01",
		version: "1.0.0",
	});

	server.registerTool(
		"greet",
		{
			title: "Greet",
			description:
				"Greet a person by name. Use this when someone introduces themselves or asks to be greeted. Returns a short friendly greeting that includes their name.",
			inputSchema: GreetInput,
			outputSchema: GreetOutput,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ name }) => {
			const greeting = `Hello, ${name}! Welcome to Stockroom.`;
			return {
				content: [{ type: "text", text: greeting }],
				structuredContent: { greeting },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			title: "Get current time",
			description:
				"Get the current date and time, optionally in a given IANA timezone such as \"Asia/Karachi\". Use this when someone asks what time or date it is now. Defaults to UTC when no timezone is given.",
			inputSchema: GetTimeInput,
			outputSchema: GetTimeOutput,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ timezone }) => {
			const tz = timezone ?? "UTC";
			const now = new Date();

			// Intl throws a RangeError for a name it does not know. Turn that
			// into a clear, recoverable tool error the model can act on
			// (ask for a valid timezone) instead of an opaque failure.
			let currentTime: string;
			try {
				currentTime = new Intl.DateTimeFormat("en-GB", {
					timeZone: tz,
					weekday: "long",
					day: "numeric",
					month: "long",
					year: "numeric",
					hour: "2-digit",
					minute: "2-digit",
					second: "2-digit",
					hour12: false,
				}).format(now);
			} catch {
				const message = `"${tz}" is not a recognised IANA timezone. Try a name like "Asia/Karachi", "Europe/London" or "UTC".`;
				return {
					content: [{ type: "text", text: message }],
					isError: true,
				};
			}

			const output = {
				timezone: tz,
				currentTime,
				utcTime: now.toISOString(),
			};
			return {
				content: [
					{
						type: "text",
						text: `It is ${currentTime} in ${tz}.`,
					},
				],
				structuredContent: output,
			};
		},
	);

	return server;
}

// --- Worker entry point -------------------------------------------------------
// The handler is created once, when the Worker starts. It holds no request
// data; per request it calls createServer() above to build a fresh server.

const handler = createMcpHandler(createServer);

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
