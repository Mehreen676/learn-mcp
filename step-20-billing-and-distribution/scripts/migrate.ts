/**
 * Migration runner for the Neon business database.
 *
 * Applies the numbered SQL files in db/migrations/ in order, once each,
 * and records the ones that ran in a `schema_migrations` table — so
 * every database (each step's own Neon branch) ends up the same.
 *
 * Usage:
 *   DATABASE_URL=postgres://… npm run db:migrate:neon
 *
 * The connection string comes from the environment only (for local work
 * it can live in a git-ignored file you source yourself). It is never
 * read from a committed file and never printed.
 */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
	console.error("DATABASE_URL is not set. Set it in the environment and re-run.");
	process.exit(1);
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");

const client = new Client({ connectionString: databaseUrl });
client.on("error", (error: Error) => {
	console.error("Neon connection error:", error.message);
});

await client.connect();
try {
	await client.query(
		`CREATE TABLE IF NOT EXISTS schema_migrations (
			name text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now()
		)`,
	);
	const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
	for (const file of files) {
		const already = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
		if (already.rowCount && already.rowCount > 0) {
			console.log(`skip ${file} (already applied)`);
			continue;
		}
		const sql = await readFile(join(migrationsDir, file), "utf8");
		await client.query("BEGIN");
		try {
			await client.query(sql);
			await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
			await client.query("COMMIT");
			console.log(`applied ${file}`);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		}
	}
} finally {
	await client.end();
}
