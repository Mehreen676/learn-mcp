import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two projects:
// - "workers": the MCP/auth surface, in the Workers runtime against
//   local (Miniflare) D1 — the step 04 pattern, fully offline.
// - "node": the business-data suite, in Node against PGlite (a real
//   Postgres engine in the test process) running the same migrations
//   and the same query code the tools use against Neon.
export default defineConfig({
	test: {
		projects: [
			{
				plugins: [
					cloudflareTest({
						remoteBindings: false,
						wrangler: { configPath: "./wrangler.jsonc" },
						// Test-only auth secret, injected only into the Miniflare test
						// runtime. The Worker code has no fallback secret (see
						// src/auth-secret.ts); production sets the real value with
						// `wrangler secret put BETTER_AUTH_SECRET`.
						miniflare: {
							bindings: {
								BETTER_AUTH_SECRET: "test-only-secret-for-offline-tests-not-a-real-secret",
							},
						},
					}),
				],
				test: { name: "workers", include: ["test/index.test.ts"] },
			},
			{
				test: {
					name: "node",
					include: ["test/business.test.ts"],
					environment: "node",
				},
			},
		],
	},
});
