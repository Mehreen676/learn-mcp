/**
 * Eval runner (choice-only), fail-closed.
 *
 * Reads the staging server's tools/list, sends each eval prompt to
 * the Claude API with those tool definitions, and checks which
 * tool the model CHOOSES (and, for dashboard cases, which intent
 * it passes) — nothing is executed, so write tools are safe to
 * include. Widgets cannot be checked this way; use the manual
 * pass in evals/RESULTS.md.
 *
 * Eval sets: evals/evals.json always, plus evals/dashboard-evals.json
 * and evals/inventory-evals.json when present in the step folder.
 *
 * Needs: ANTHROPIC_API_KEY (paid API, small cost per run),
 * EVAL_MCP_URL (staging /mcp URL), EVAL_MCP_TOKEN (bearer token).
 * Missing configuration, a request error, an invalid eval file, or
 * any failed case exits NON-ZERO — a run that did not happen must
 * never look like a pass in CI.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface EvalCase {
	id: number;
	prompt: string;
	expectedTool: string;
	expectedIntent?: string;
	expectedWidget: string | null;
	readOnly: boolean;
	set: string;
}

const EVAL_FILES = ["evals/evals.json", "evals/dashboard-evals.json", "evals/inventory-evals.json"];

/** Load and validate every eval set present in this step folder. */
export function loadEvalCases(read: (path: string) => string | null = defaultRead): EvalCase[] {
	const cases: EvalCase[] = [];
	for (const file of EVAL_FILES) {
		const text = read(file);
		if (text === null) {
			if (file === "evals/evals.json") throw new Error(`Missing required eval file ${file}.`);
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new Error(`Eval file ${file} is not valid JSON.`);
		}
		if (!Array.isArray(parsed) || parsed.length === 0) {
			throw new Error(`Eval file ${file} must be a non-empty array of cases.`);
		}
		for (const raw of parsed as Array<Record<string, unknown>>) {
			if (
				typeof raw.id !== "number" ||
				typeof raw.prompt !== "string" ||
				!raw.prompt ||
				typeof raw.expectedTool !== "string" ||
				!raw.expectedTool
			) {
				throw new Error(`Eval file ${file} has a case missing id/prompt/expectedTool: ${JSON.stringify(raw)}`);
			}
			cases.push({
				id: raw.id,
				prompt: raw.prompt,
				expectedTool: raw.expectedTool,
				expectedIntent: typeof raw.expectedIntent === "string" ? raw.expectedIntent : undefined,
				expectedWidget: typeof raw.expectedWidget === "string" ? raw.expectedWidget : null,
				readOnly: raw.readOnly === true,
				set: file.replace("evals/", "").replace(".json", ""),
			});
		}
	}
	return cases;
}

function defaultRead(path: string): string | null {
	return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** A case passes only when tool AND (where specified) intent match. */
export function scoreCase(
	evalCase: EvalCase,
	chosen: { tool: string; intent?: string },
): boolean {
	if (chosen.tool !== evalCase.expectedTool) return false;
	if (evalCase.expectedIntent && chosen.intent !== evalCase.expectedIntent) return false;
	return true;
}

async function main(): Promise<number> {
	const required = ["ANTHROPIC_API_KEY", "EVAL_MCP_URL", "EVAL_MCP_TOKEN"] as const;
	const missing = required.filter((name) => !process.env[name]);
	if (missing.length > 0) {
		console.error(
			`Evals NOT run: missing ${missing.join(", ")}. ` +
				"Set them and re-run; the manual pass in evals/RESULTS.md is the alternative. " +
				"(Exiting non-zero so an unrun eval suite never looks like a pass.)",
		);
		return 1;
	}
	const apiKey = process.env.ANTHROPIC_API_KEY!;
	const mcpUrl = process.env.EVAL_MCP_URL!;
	const mcpToken = process.env.EVAL_MCP_TOKEN!;

	let evals: EvalCase[];
	try {
		evals = loadEvalCases();
	} catch (error) {
		console.error(`Evals NOT run: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}

	let tools: Array<{ name: string; description: string; input_schema: unknown }>;
	try {
		const listResponse = await fetch(mcpUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Authorization: `Bearer ${mcpToken}`,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		if (!listResponse.ok) {
			console.error(`tools/list failed with HTTP ${listResponse.status} — check EVAL_MCP_URL/EVAL_MCP_TOKEN.`);
			return 1;
		}
		const listBody = (await listResponse.json()) as {
			result?: { tools?: { name: string; description?: string; inputSchema?: unknown }[] };
		};
		tools = (listBody.result?.tools ?? []).map((tool) => ({
			name: tool.name,
			description: tool.description ?? "",
			input_schema: tool.inputSchema ?? { type: "object", properties: {} },
		}));
	} catch (error) {
		console.error(`tools/list request errored: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
	if (tools.length === 0) {
		console.error("tools/list returned no tools — check EVAL_MCP_URL/EVAL_MCP_TOKEN.");
		return 1;
	}

	let passed = 0;
	let errors = 0;
	const rows: string[] = [];
	for (const evalCase of evals) {
		let chosenTool = "(none)";
		let chosenIntent: string | undefined;
		let errorNote = "";
		try {
			const response = await fetch("https://api.anthropic.com/v1/messages", {
				method: "POST",
				headers: {
					"x-api-key": apiKey,
					"anthropic-version": "2023-06-01",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: process.env.EVAL_MODEL ?? "claude-sonnet-4-5",
					max_tokens: 512,
					tools,
					messages: [{ role: "user", content: evalCase.prompt }],
				}),
			});
			const body = (await response.json().catch(() => ({}))) as {
				content?: { type: string; name?: string; input?: { intent?: unknown } }[];
				error?: { message?: string };
			};
			if (!response.ok) {
				errors += 1;
				errorNote = `API HTTP ${response.status}: ${body.error?.message ?? "unknown error"}`;
			} else {
				const block = body.content?.find((b) => b.type === "tool_use");
				chosenTool = block?.name ?? "(none)";
				chosenIntent = typeof block?.input?.intent === "string" ? block.input.intent : undefined;
			}
		} catch (error) {
			errors += 1;
			errorNote = `request error: ${error instanceof Error ? error.message : String(error)}`;
		}
		const ok = !errorNote && scoreCase(evalCase, { tool: chosenTool, intent: chosenIntent });
		if (ok) passed += 1;
		const expected = evalCase.expectedIntent
			? `${evalCase.expectedTool}/${evalCase.expectedIntent}`
			: evalCase.expectedTool;
		const chosen = chosenIntent ? `${chosenTool}/${chosenIntent}` : chosenTool;
		rows.push(
			`| ${evalCase.set} | ${evalCase.id} | ${evalCase.prompt} | ${expected} | ${errorNote || chosen} | ${ok ? "PASS" : "FAIL"} |`,
		);
		console.log(
			`${ok ? "PASS" : "FAIL"} [${evalCase.set}] #${evalCase.id} expected ${expected}, chose ${errorNote || chosen}`,
		);
	}

	writeFileSync(
		"evals/results-automated.md",
		`# Automated eval results\n\n${passed}/${evals.length} passed (${errors} request error(s)).\n\n| Set | # | Prompt | Expected | Chosen | Result |\n|---|---|--------|----------|--------|--------|\n${rows.join("\n")}\n`,
	);
	console.log(`\n${passed}/${evals.length} passed. Wrote evals/results-automated.md`);
	if (errors > 0 || passed === 0 || passed < evals.length) {
		console.error("Eval run FAILED (see above) — exiting non-zero.");
		return 1;
	}
	return 0;
}

const invokedDirectly =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
	process.exit(await main());
}
