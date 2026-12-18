import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Step 06: Miniflare refuses to start a Worker with a Hyperdrive
// binding unless a LOCAL connection string is set for it. This is a
// local-only placeholder (localhost, no real database, no real
// credentials): the Workers suite never runs business queries against
// it — it checks auth, discovery and that the tools fail gracefully —
// while the business suite below runs the real SQL against PGlite.
// A real local string can override it from the environment.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
	"postgres://postgres:postgres@localhost:54329/learn-mcp-step-06-local";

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
