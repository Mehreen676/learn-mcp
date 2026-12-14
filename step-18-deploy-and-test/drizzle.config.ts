import { defineConfig } from "drizzle-kit";

// Generates the D1 migration SQL for Better Auth's schema
// (src/auth-schema.ts) into ./migrations, where wrangler.jsonc points
// its `migrations_dir`. Run `npm run db:generate` after regenerating
// the auth schema.
export default defineConfig({
	dialect: "sqlite",
	schema: "./src/auth-schema.ts",
	out: "./migrations",
});
