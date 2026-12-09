import type { QueryExecutor } from "./queries";

/**
 * The production executor: node-postgres (`pg`) against Neon.
 *
 * Why pg: it is the driver Neon recommends for Cloudflare Workers
 * (step 6 puts Hyperdrive in front of it). The connection string is
 * the DATABASE_URL secret — set with `wrangler secret put DATABASE_URL`
 * in production and in `.dev.vars` locally; it is never committed.
 *
 * `pg` is imported dynamically so the Worker (and the offline Workers
 * test suite, which has no DATABASE_URL) only loads the driver when a
 * business tool is actually called. Every Client gets an `error`
 * listener, as the step requires: a dropped connection is logged
 * instead of crashing the request as an unhandled error.
 */
export function neonExecutor(databaseUrl: string): QueryExecutor {
	return {
		async query<Row extends Record<string, unknown>>(
			sql: string,
			params: unknown[] = [],
		): Promise<Row[]> {
			const { Client } = await import("pg");
			const client = new Client({ connectionString: databaseUrl });
			client.on("error", (error: Error) => {
				console.error("Neon connection error:", error.message);
			});
			try {
				await client.connect();
				const result = await client.query(sql, params as unknown[]);
				return result.rows as Row[];
			} finally {
				await client.end().catch(() => undefined);
			}
		},
	};
}
