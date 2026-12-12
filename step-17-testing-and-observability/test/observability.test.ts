/**
 * Step 17: the eval set and architecture boundaries stay honest.
 * These tests fail if an eval names a tool that does not exist,
 * the set shrinks below 30, or the architecture documents drift
 * away from the check script.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TOOL_SCOPES } from "../src/security";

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
			"app.org_id",
			"@neondatabase/serverless",
			"tenant.ts",
			"orgId",
			"env",
			"widgets",
		]) {
			expect(arch).toContain(phrase);
			expect(script).toContain(phrase);
		}
	});

	it("structured logging never logs arguments or secrets", () => {
		const index = readFileSync("src/index.ts", "utf8");
		const logFn = index.slice(index.indexOf("function logToolCall"), index.indexOf("function toolError"));
		expect(logFn).toContain('"tool_call"');
		expect(logFn).not.toMatch(/args|secret|password|token/i);
	});
});
