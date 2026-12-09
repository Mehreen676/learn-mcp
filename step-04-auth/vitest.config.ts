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
		}),
	],
});
