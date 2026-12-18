import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Step 14: Miniflare refuses to start a Worker with a Hyperdrive
// binding unless a LOCAL connection string is set for it — and this
// step has TWO Hyperdrive bindings (shared + dedicated). These are
// local-only placeholders (localhost, no real database, no real
// credentials): the Workers suite never runs business queries
// against them — it checks auth, discovery, the company tools that
// live in D1/KV, and that the database tools fail gracefully — while
// the business and tenancy suites below run the real SQL against
// PGlite. Real local strings can override them from the environment.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
	"postgres://postgres:postgres@localhost:54329/learn-mcp-step-18-local";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED ??=
	"postgres://postgres:postgres@localhost:54330/learn-mcp-step-18-dedicated-local";

// Two projects:
// - "workers": the MCP/auth surface, in the Workers runtime against
//   local (Miniflare) D1 + KV — the step 04 pattern, fully offline.
//   Includes the Workers half of the cross-tenant suite
//   (test/tenancy/tenancy-workers.test.ts): tokens that claim another
//   company, removal taking effect on the next call, settings cache
//   behaviour through the real tools.
// - "node": the business-data suite and the Node half of the
//   cross-tenant suite (test/tenancy/tenancy.test.ts), in Node
//   against two PGlite instances — the "shared" and "dedicated"
//   databases — running the same migrations and the same query code
//   the tools use against Neon.
export default defineConfig({
	test: {
		projects: [
			{
				plugins: [
					cloudflareTest({
						remoteBindings: false,
						// Test-only secrets (not real credentials): the server
						// now fails closed when BETTER_AUTH_SECRET /
						// CONFIRMATION_SECRET are missing, so the offline
						// Workers suite supplies throwaway values here.
						miniflare: {
							bindings: {
								BETTER_AUTH_SECRET: "test-only-better-auth-secret-0123456789",
								CONFIRMATION_SECRET: "test-only-confirmation-secret-0123456789",
							},
						},
						wrangler: { configPath: "./wrangler.jsonc" },
					}),
				],
				test: {
					name: "workers",
					include: ["test/index.test.ts", "test/durable-objects.test.ts", "test/tenancy/tenancy-workers.test.ts"],
				},
			},
			{
				test: {
					name: "node",
					include: ["test/business.test.ts", "test/tenancy/tenancy.test.ts", "test/search.test.ts", "test/widgets-scoping.test.ts", "test/skills.test.ts", "test/draft-submit.test.ts", "test/imports.test.ts", "test/report.test.ts", "test/tasks.test.ts", "test/events.test.ts", "test/secrets.test.ts", "test/security.test.ts", "test/observability.test.ts"],
					environment: "node",
				},
			},
		],
	},
});
