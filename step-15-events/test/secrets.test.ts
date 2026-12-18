import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { requireSecret } from "../src/secrets";

describe("fail-closed secrets", () => {
	it("refuses a missing secret with a clear, value-free error", () => {
		expect(() => requireSecret(undefined, "BETTER_AUTH_SECRET")).toThrow(
			/BETTER_AUTH_SECRET is not set/,
		);
		expect(() => requireSecret("", "CONFIRMATION_SECRET")).toThrow(/is not set/);
	});
	it("returns a configured secret unchanged", () => {
		expect(requireSecret("configured-value", "BETTER_AUTH_SECRET")).toBe("configured-value");
	});
	it("index.ts carries no committed fallback secret", () => {
		const index = readFileSync("src/index.ts", "utf8");
		expect(index).not.toContain("LOCAL_DEV_ONLY_SECRET");
		expect(index).toContain('requireSecret((env as StepEnv).BETTER_AUTH_SECRET, "BETTER_AUTH_SECRET")');
	});
});
