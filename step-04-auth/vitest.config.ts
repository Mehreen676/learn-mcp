import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the Workers runtime (Miniflare), against the Worker
// defined by this step's own wrangler config. No remote bindings are used,
// so the suite runs fully offline with no Cloudflare account.
export default defineConfig({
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
});
