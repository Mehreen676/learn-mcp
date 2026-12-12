/**
 * Step 17 eval runner (choice-only).
 *
 * Reads the staging server's tools/list, sends each eval prompt to
 * the Claude API with those tool definitions, and checks which
 * tool the model CHOOSES — nothing is executed, so write tools are
 * safe to include. Widgets cannot be checked this way; use the
 * manual pass in evals/RESULTS.md.
 *
 * Needs: ANTHROPIC_API_KEY (paid API, small cost per run),
 * EVAL_MCP_URL (staging /mcp URL), EVAL_MCP_TOKEN (bearer token).
 * Without them it exits with instructions instead of failing.
 */
import { readFileSync, writeFileSync } from "node:fs";

interface EvalCase {
	id: number;
	prompt: string;
	expectedTool: string;
	expectedWidget: string | null;
	readOnly: boolean;
}

const apiKey = process.env.ANTHROPIC_API_KEY;
const mcpUrl = process.env.EVAL_MCP_URL;
const mcpToken = process.env.EVAL_MCP_TOKEN;
if (!apiKey || !mcpUrl || !mcpToken) {
	console.log(
		"Evals not run: set ANTHROPIC_API_KEY, EVAL_MCP_URL and EVAL_MCP_TOKEN first.\n" +
			"The manual pass in evals/RESULTS.md covers the same 30 prompts in claude.ai and ChatGPT.",
	);
	process.exit(0);
}

const evals = JSON.parse(readFileSync("evals/evals.json", "utf8")) as EvalCase[];

const listResponse = await fetch(mcpUrl, {
	method: "POST",
	headers: {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		Authorization: `Bearer ${mcpToken}`,
	},
	body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
});
const listBody = (await listResponse.json()) as {
	result?: { tools?: { name: string; description?: string; inputSchema?: unknown }[] };
};
const tools = (listBody.result?.tools ?? []).map((tool) => ({
	name: tool.name,
	description: tool.description ?? "",
	input_schema: tool.inputSchema ?? { type: "object", properties: {} },
}));
if (tools.length === 0) {
	console.error("tools/list returned no tools — check EVAL_MCP_URL/EVAL_MCP_TOKEN.");
	process.exit(1);
}

let passed = 0;
const rows: string[] = [];
for (const evalCase of evals) {
	const response = await fetch("https://api.anthropic.com/v1/messages", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-api-key": apiKey,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify({
			model: process.env.EVAL_MODEL ?? "claude-sonnet-4-5",
			max_tokens: 512,
			tools,
			messages: [{ role: "user", content: evalCase.prompt }],
		}),
	});
	const body = (await response.json()) as {
		content?: { type: string; name?: string }[];
	};
	const chosen = body.content?.find((block) => block.type === "tool_use")?.name ?? "(none)";
	const ok = chosen === evalCase.expectedTool;
	if (ok) passed += 1;
	rows.push(
		`| ${evalCase.id} | ${evalCase.prompt} | ${evalCase.expectedTool} | ${chosen} | ${ok ? "PASS" : "FAIL"} |`,
	);
	console.log(`${ok ? "PASS" : "FAIL"} #${evalCase.id} expected ${evalCase.expectedTool}, chose ${chosen}`);
}

writeFileSync(
	"evals/results-automated.md",
	`# Automated eval results\n\n${passed}/${evals.length} passed.\n\n| # | Prompt | Expected | Chosen | Result |\n|---|--------|----------|--------|--------|\n${rows.join("\n")}\n`,
);
console.log(`\n${passed}/${evals.length} passed. Wrote evals/results-automated.md`);
