/**
 * Step 17 eval runner (choice-only).
 *
 * Reads the staging server's tools/list, sends each eval prompt to
 * the Claude API with those tool definitions, and checks which
 * tool the model CHOOSES — nothing is executed, so write tools are
 * safe to include. Widgets and arguments cannot be checked this
 * way; use the manual pass in evals/RESULTS.md.
 *
 * Needs: ANTHROPIC_API_KEY (paid API, small cost per run),
 * EVAL_MCP_URL (staging /mcp URL), EVAL_MCP_TOKEN (bearer token).
 *
 * Exit codes are honest — this runner NEVER reports success for a
 * run that did not happen or did not pass:
 *   2  missing credentials / invalid eval set (nothing was run)
 *   1  transport/API error, or fewer than EVAL_MIN_PASS passed
 *      (default: all of them)
 *   0  a real run meeting the pass threshold
 * On a transport/API error the previous results file is left
 * untouched, so a broken run cannot overwrite an honest one.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface EvalCase {
	id: number;
	prompt: string;
	expectedTool: string;
	expectedWidget: string | null;
	readOnly: boolean;
}

export const REQUIRED_ENV = ["ANTHROPIC_API_KEY", "EVAL_MCP_URL", "EVAL_MCP_TOKEN"] as const;

/** Names of required env vars that are missing/empty. */
export function missingEnv(env: Record<string, string | undefined>): string[] {
	return REQUIRED_ENV.filter((name) => !env[name]);
}

/**
 * The exit decision, unit-tested: 0 only for a completed run that
 * meets the threshold; 1 for errors or a shortfall (including
 * 0 passed and an empty eval set).
 */
export function evalExitCode(input: {
	passed: number;
	total: number;
	errors: number;
	minPass?: number;
}): number {
	if (input.errors > 0) return 1;
	if (input.total === 0) return 1;
	const minPass = input.minPass ?? input.total;
	return input.passed >= minPass ? 0 : 1;
}

async function main(): Promise<number> {
	const missing = missingEnv(process.env);
	if (missing.length > 0) {
		console.error(
			`Evals NOT run: missing ${missing.join(", ")}. Set them and re-run — ` +
				"this is a failure exit, not a pass. (The manual pass in " +
				"evals/RESULTS.md is separate evidence; it does not make " +
				"this automated run succeed.)",
		);
		return 2;
	}
	const apiKey = process.env.ANTHROPIC_API_KEY!;
	const mcpUrl = process.env.EVAL_MCP_URL!;
	const mcpToken = process.env.EVAL_MCP_TOKEN!;
	const model = process.env.EVAL_MODEL ?? "claude-sonnet-4-5";
	const minPassRaw = process.env.EVAL_MIN_PASS;
	const minPass = minPassRaw === undefined ? undefined : Number(minPassRaw);
	if (minPass !== undefined && (!Number.isInteger(minPass) || minPass < 0)) {
		console.error(`Evals NOT run: EVAL_MIN_PASS must be a non-negative integer, got "${minPassRaw}".`);
		return 2;
	}

	// Resolve paths from this script, not the caller's cwd.
	const stepRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
	let evals: EvalCase[];
	try {
		evals = JSON.parse(readFileSync(join(stepRoot, "evals/evals.json"), "utf8")) as EvalCase[];
	} catch (error) {
		console.error(`Evals NOT run: cannot read evals/evals.json (${error instanceof Error ? error.message : String(error)}).`);
		return 2;
	}
	if (!Array.isArray(evals) || evals.length === 0) {
		console.error("Evals NOT run: evals/evals.json is empty — 0 cases can never pass.");
		return 2;
	}
	if (new Set(evals.map((e) => e.id)).size !== evals.length) {
		console.error("Evals NOT run: evals/evals.json has duplicate ids.");
		return 2;
	}

	let listResponse: Response;
	try {
		listResponse = await fetch(mcpUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				Authorization: `Bearer ${mcpToken}`,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
	} catch (error) {
		console.error(`Evals failed: tools/list request errored (${error instanceof Error ? error.message : String(error)}). Results file left untouched.`);
		return 1;
	}
	if (!listResponse.ok) {
		console.error(`Evals failed: tools/list returned HTTP ${listResponse.status} — check EVAL_MCP_URL/EVAL_MCP_TOKEN. Results file left untouched.`);
		return 1;
	}
	const listBody = (await listResponse.json().catch(() => null)) as {
		result?: { tools?: { name: string; description?: string; inputSchema?: unknown }[] };
	} | null;
	const tools = (listBody?.result?.tools ?? []).map((tool) => ({
		name: tool.name,
		description: tool.description ?? "",
		input_schema: tool.inputSchema ?? { type: "object", properties: {} },
	}));
	if (tools.length === 0) {
		console.error("Evals failed: tools/list returned no tools — check EVAL_MCP_URL/EVAL_MCP_TOKEN. Results file left untouched.");
		return 1;
	}
	const toolNames = new Set(tools.map((t) => t.name));
	const unknownExpected = evals.filter((e) => !toolNames.has(e.expectedTool));
	if (unknownExpected.length > 0) {
		console.error(
			`Evals NOT run: expected tool(s) not in tools/list: ${unknownExpected.map((e) => `#${e.id} ${e.expectedTool}`).join(", ")}.`,
		);
		return 2;
	}

	let passed = 0;
	let errors = 0;
	const rows: string[] = [];
	for (const evalCase of evals) {
		let response: Response;
		try {
			response = await fetch("https://api.anthropic.com/v1/messages", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-api-key": apiKey,
					"anthropic-version": "2023-06-01",
				},
				body: JSON.stringify({
					model,
					max_tokens: 512,
					tools,
					messages: [{ role: "user", content: evalCase.prompt }],
				}),
			});
		} catch (error) {
			errors++;
			console.error(`ERROR #${evalCase.id}: Anthropic API request failed (${error instanceof Error ? error.message : String(error)}).`);
			continue;
		}
		if (!response.ok) {
			// 401/429/500 etc. is an API failure, not "model chose
			// wrong" — count it as an error so the run fails and
			// the previous results file survives.
			errors++;
			console.error(`ERROR #${evalCase.id}: Anthropic API returned HTTP ${response.status}.`);
			continue;
		}
		const body = (await response.json().catch(() => null)) as {
			content?: { type: string; name?: string }[];
		} | null;
		if (!body?.content) {
			errors++;
			console.error(`ERROR #${evalCase.id}: Anthropic API returned no content.`);
			continue;
		}
		const chosen = body.content.find((block) => block.type === "tool_use")?.name ?? "(none)";
		const ok = chosen === evalCase.expectedTool;
		if (ok) passed += 1;
		const promptCell = evalCase.prompt.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
		rows.push(
			`| ${evalCase.id} | ${promptCell} | ${evalCase.expectedTool} | ${chosen} | ${ok ? "PASS" : "FAIL"} |`,
		);
		console.log(`${ok ? "PASS" : "FAIL"} #${evalCase.id} expected ${evalCase.expectedTool}, chose ${chosen}`);
	}

	const exitCode = evalExitCode({ passed, total: evals.length, errors, minPass });
	if (errors > 0) {
		console.error(
			`\nEvals FAILED: ${errors} API/transport error(s), ${passed}/${evals.length} passed. ` +
				"Previous evals/results-automated.md left untouched.",
		);
		return exitCode;
	}
	writeFileSync(
		join(stepRoot, "evals/results-automated.md"),
		`# Automated eval results\n\nRun: ${new Date().toISOString()} · model: ${model} · ` +
			`${passed}/${evals.length} passed (threshold ${minPass ?? evals.length}).\n\n` +
			`| # | Prompt | Expected | Chosen | Result |\n|---|--------|----------|--------|--------|\n${rows.join("\n")}\n`,
	);
	console.log(
		`\n${passed}/${evals.length} passed (threshold ${minPass ?? evals.length}). Wrote evals/results-automated.md` +
			(exitCode === 0 ? "" : " — BELOW THRESHOLD, failing."),
	);
	return exitCode;
}

// Run only when invoked as a script (unit tests import the helpers).
const invokedAsScript =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
	main().then(
		(code) => process.exit(code),
		(error) => {
			console.error(`Evals failed: ${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		},
	);
}
