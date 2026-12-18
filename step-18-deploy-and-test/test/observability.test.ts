/**
 * Step 17: the eval set and architecture boundaries stay honest.
 * These tests fail if an eval names a tool that does not exist,
 * the set shrinks below 30, or the architecture documents drift
 * away from the check script.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_SCOPES } from "../src/security";
import { evalExitCode, missingEnv } from "../scripts/run-evals";

interface EvalCase {
	id: number;
	prompt: string;
	expectedTool: string;
	expectedWidget: string | null;
	readOnly: boolean;
}

const evals = JSON.parse(readFileSync("evals/evals.json", "utf8")) as EvalCase[];

describe("eval set", () => {
	it("has 30 realistic prompts with unique ids", () => {
		expect(evals).toHaveLength(30);
		expect(new Set(evals.map((e) => e.id)).size).toBe(30);
		for (const evalCase of evals) {
			expect(evalCase.prompt.length).toBeGreaterThan(10);
		}
	});

	it("every expected tool exists in the server's tool scopes", () => {
		for (const evalCase of evals) {
			expect(TOOL_SCOPES, `eval ${evalCase.id}`).toHaveProperty(evalCase.expectedTool);
		}
	});

	it("read-only evals only expect read-scoped tools", () => {
		for (const evalCase of evals.filter((e) => e.readOnly)) {
			expect(TOOL_SCOPES[evalCase.expectedTool], `eval ${evalCase.id}`).toBe("mcp:read");
		}
	});

	it("covers every tool at least once across the set", () => {
		const covered = new Set(evals.map((e) => e.expectedTool));
		const missing = Object.keys(TOOL_SCOPES).filter((tool) => !covered.has(tool));
		// answer_business_question /
		// compare_designs / unsubscribe_from_events are setup/demo
		// tools, deliberately outside the sales-manager eval set.
		expect(missing.sort()).toEqual(
			["answer_business_question", "compare_designs", "unsubscribe_from_events"].sort(),
		);
	});
});

describe("architecture boundaries", () => {
	it("ARCHITECTURE.md and the check script name the same six rules", () => {
		const arch = readFileSync("ARCHITECTURE.md", "utf8");
		const script = readFileSync("scripts/check-architecture.sh", "utf8");
		for (const phrase of [
			"app.tenant_id",
			"pg",
			"@neondatabase",
			"tenant.ts",
			"orgId",
			"connectionString",
			"widgets/src",
		]) {
			expect(arch).toContain(phrase);
			expect(script).toContain(phrase);
		}
	});

	it("structured logging never logs arguments or secrets, and is wired in", () => {
		const index = readFileSync("src/index.ts", "utf8");
		const logFn = index.slice(index.indexOf("function logToolCall"), index.indexOf("function toolError"));
		expect(logFn).toContain('"tool_call"');
		expect(logFn).not.toMatch(/args|secret|password|token/i);
		// Not dead code: the wrapper calls it on ok, error/denied
		// and threw paths (definition + at least 3 call sites).
		const callSites = index.match(/logToolCall\(name, identity/g) ?? [];
		expect(callSites.length).toBeGreaterThanOrEqual(3);
	});

	it("architecture check catches real-spelling violations in a fixture tree", () => {
		const script = readFileSync("scripts/check-architecture.sh", "utf8");
		const makeTree = (extra: Record<string, string>) => {
			const root = mkdtempSync(join(tmpdir(), "arch-check-"));
			for (const dir of ["src/db", "src/widgets", "widgets/src", "scripts"]) {
				mkdirSync(join(root, dir), { recursive: true });
			}
			writeFileSync(join(root, "scripts/check-architecture.sh"), script);
			writeFileSync(join(root, "src/index.ts"), "const ListInput = z.object({ limit: z.number() });\n");
			writeFileSync(join(root, "src/tenant.ts"), "export const k = (id: string) => `org:${id}`;\n");
			writeFileSync(
				join(root, "src/db/queries.ts"),
				"export const q = (tx: any, org: string) => tx.query(\"SELECT set_config('app.tenant_id', $1, true)\", [org]);\n",
			);
			for (const [path, content] of Object.entries(extra)) {
				mkdirSync(join(root, path, ".."), { recursive: true });
				writeFileSync(join(root, path), content);
			}
			return root;
		};
		const run = (root: string) => {
			try {
				execFileSync("bash", ["scripts/check-architecture.sh"], { cwd: root, encoding: "utf8" });
				return 0;
			} catch (error) {
				return (error as { status?: number }).status ?? 1;
			}
		};
		expect(run(makeTree({}))).toBe(0);
		// Real driver import outside src/db.
		expect(run(makeTree({ "src/tool.ts": 'import { Client } from "pg";\n' }))).toBe(1);
		// Tenant GUC set outside db/queries.ts.
		expect(
			run(makeTree({ "src/tool.ts": "const q = (tx: any) => tx.query(\"SELECT set_config('app.tenant_id', $1, true)\");\n" })),
		).toBe(1);
		// Secret read in a feature module, codebase spelling.
		expect(
			run(makeTree({ "src/feature.ts": "const s = (env as StepEnv).BETTER_AUTH_SECRET;\n" })),
		).toBe(1);
		// Widget importing a server module from widgets/src.
		expect(
			run(makeTree({ "widgets/src/w.tsx": 'import { x } from "../../src/db/queries";\n' })),
		).toBe(1);
	});

	it("eval runner never silently succeeds", () => {
		expect(missingEnv({})).toEqual(["ANTHROPIC_API_KEY", "EVAL_MCP_URL", "EVAL_MCP_TOKEN"]);
		expect(missingEnv({ ANTHROPIC_API_KEY: "k", EVAL_MCP_URL: "u", EVAL_MCP_TOKEN: "t" })).toEqual([]);
		// Missing-credential and error paths are non-zero by
		// construction in main(); the decision logic is pinned here:
		expect(evalExitCode({ passed: 0, total: 30, errors: 0 })).toBe(1);
		expect(evalExitCode({ passed: 29, total: 30, errors: 0 })).toBe(1);
		expect(evalExitCode({ passed: 30, total: 30, errors: 1 })).toBe(1);
		expect(evalExitCode({ passed: 0, total: 0, errors: 0 })).toBe(1);
		expect(evalExitCode({ passed: 30, total: 30, errors: 0 })).toBe(0);
		expect(evalExitCode({ passed: 27, total: 30, errors: 0, minPass: 27 })).toBe(0);
		const runner = readFileSync("scripts/run-evals.ts", "utf8");
		expect(runner).not.toContain("process.exit(0)");
	});
});
