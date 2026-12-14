/**
 * Migration runner for EVERY tenant database (step 07).
 *
 * Multi-tenancy only stays safe if the shared database and every
 * dedicated enterprise database run the IDENTICAL schema — otherwise
 * the tenant router would send the same tool SQL to databases that
 * disagree about the tables. This script applies the numbered SQL
 * files in db/migrations/, in order, once each, to every database it
 * is given, recording applied files in each database's own
 * `schema_migrations` table (the same bookkeeping as
 * scripts/migrate.ts, which migrates one database).
 *
 * Usage (owner connection strings, from the environment only):
 *   SHARED_DATABASE_URL=postgres://… \
 *   DEDICATED_DATABASE_URLS=postgres://…[,postgres://…] \
 *     npm run db:migrate:all-tenants
 *
 * Connection strings are secrets: they come from the environment
 * (for local work they can live in a git-ignored file you source
 * yourself), are never read from a committed file, and are never
 * printed — the log names databases by position only.
 */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const targets: Array<{ label: string; url: string }> = [];
if (process.env.SHARED_DATABASE_URL) {
	targets.push({ label: "shared", url: process.env.SHARED_DATABASE_URL });
}
for (const [index, url] of (process.env.DEDICATED_DATABASE_URLS ?? "")
	.split(",")
	.map((value) => value.trim())
	.filter(Boolean)
	.entries()) {
	targets.push({ label: `dedicated-${index + 1}`, url });
}
if (targets.length === 0) {
	console.error(
		"No tenant databases given. Set SHARED_DATABASE_URL and/or DEDICATED_DATABASE_URLS in the environment and re-run.",
	);
	process.exit(1);
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();

for (const target of targets) {
	const client = new Client({ connectionString: target.url });
	client.on("error", (error: Error) => {
		console.error(`[${target.label}] Neon connection error:`, error.message);
	});
	await client.connect();
	try {
		await client.query(
			`CREATE TABLE IF NOT EXISTS schema_migrations (
				name text PRIMARY KEY,
				applied_at timestamptz NOT NULL DEFAULT now()
			)`,
		);
		for (const file of files) {
			const already = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
			if (already.rowCount && already.rowCount > 0) {
				console.log(`[${target.label}] skip ${file} (already applied)`);
				continue;
			}
			const sql = await readFile(join(migrationsDir, file), "utf8");
			await client.query("BEGIN");
			try {
				await client.query(sql);
				await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
				await client.query("COMMIT");
				console.log(`[${target.label}] applied ${file}`);
			} catch (error) {
				await client.query("ROLLBACK");
				throw error;
			}
		}
	} finally {
		await client.end();
	}
}
console.log(`Migrations are current on ${targets.length} tenant database(s).`);
