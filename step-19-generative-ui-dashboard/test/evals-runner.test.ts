import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadEvalCases, scoreCase } from "../scripts/run-evals";

/**
 * Eval runner regression tests (audit fix C): the runner must fail
 * closed — missing API key/config exits non-zero instead of the old
 * "not run" exit 0 — and must include the dashboard/inventory eval
 * sets present in the step folder, scoring intent as well as tool.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("eval runner fail-closed behaviour", () => {
	it("exits non-zero with a clear message when the API key/config is missing", () => {
		const env = { ...process.env };
		delete env.ANTHROPIC_API_KEY;
		delete env.EVAL_MCP_URL;
		delete env.EVAL_MCP_TOKEN;
		const result = spawnSync(
			process.execPath,
			[join(root, "node_modules", "tsx", "dist", "cli.mjs"), "scripts/run-evals.ts"],
			{ cwd: root, env, encoding: "utf8", timeout: 60_000 },
		);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("Evals NOT run");
		expect(result.stderr).toContain("ANTHROPIC_API_KEY");
	}, 70_000);

	it("loads the base set plus dashboard/inventory sets when present", () => {
		const files: Record<string, string> = {
			"evals/evals.json": JSON.stringify([
				{ id: 1, prompt: "p", expectedTool: "get_sales_summary", expectedWidget: null, readOnly: true },
			]),
			"evals/dashboard-evals.json": JSON.stringify([
				{
					id: 1,
					prompt: "d",
					expectedTool: "show_dashboard",
					expectedIntent: "overview",
					expectedWidget: "dashboard",
					readOnly: true,
				},
			]),
			"evals/inventory-evals.json": JSON.stringify([
				{ id: 1, prompt: "i", expectedTool: "get_stock_levels", expectedWidget: null, readOnly: true },
			]),
		};
		const cases = loadEvalCases((path) => files[path] ?? null);
		expect(cases.map((c) => c.set)).toEqual(["evals", "dashboard-evals", "inventory-evals"]);
		expect(cases[1]!.expectedIntent).toBe("overview");
	});

	it("rejects an invalid or empty eval file instead of passing", () => {
		expect(() => loadEvalCases(() => "[]")).toThrow(/non-empty/);
		expect(() => loadEvalCases(() => "not json")).toThrow(/not valid JSON/);
		expect(() => loadEvalCases(() => null)).toThrow(/Missing required/);
	});

	it("scores intent as well as tool for dashboard cases", () => {
		const dashboardCase = loadEvalCases((path) =>
			path === "evals/evals.json"
				? JSON.stringify([
						{
							id: 1,
							prompt: "d",
							expectedTool: "show_dashboard",
							expectedIntent: "forecast",
							expectedWidget: "dashboard",
							readOnly: true,
						},
					])
				: null,
		)[0]!;
		expect(scoreCase(dashboardCase, { tool: "show_dashboard", intent: "forecast" })).toBe(true);
		expect(scoreCase(dashboardCase, { tool: "show_dashboard", intent: "overview" })).toBe(false);
		expect(scoreCase(dashboardCase, { tool: "get_sales_summary", intent: "forecast" })).toBe(false);
	});

	it("architecture check passes with the real boundary names", () => {
		const result = spawnSync("bash", ["scripts/check-architecture.sh"], {
			cwd: root,
			encoding: "utf8",
			timeout: 60_000,
		});
		expect(result.stdout + result.stderr).toContain("Architecture check passed");
		expect(result.status).toBe(0);
	});
});
