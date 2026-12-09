import type { QueryExecutor } from "./queries";

/**
 * The production executor: node-postgres (`pg`) against Neon, reached
 * through Cloudflare Hyperdrive when the HYPERDRIVE binding exists
 * (its `connectionString` already points at the pooled Hyperdrive
 * endpoint for this step's Neon branch, as the least-privilege
 * `stockroom_app` role), and through the temporary DATABASE_URL
 * secret until the server moves fully to Hyperdrive (AGENTS.md:
 * step 6 points DATABASE_URL at the step-06 branch until then, then
 * deletes that secret; from step 7 the Worker reaches Neon only
 * through Hyperdrive). Hyperdrive's query caching is OFF for this
 * database: a cache that cannot see the per-transaction company
 * setting could hand one company another company's cached rows
 * (book lesson 19.9).
 *
 * Why pg: it is the standard Postgres driver Hyperdrive is designed
 * to front. `pg` is imported dynamically so the Worker (and the
 * offline Workers test suite, which has no database configured) only
 * loads the driver when a business tool is actually called. Every
 * Client gets an `error` listener: a dropped connection is logged
 * instead of crashing the request as an unhandled error. Error
 * messages never include rows.
 *
 * `transaction` holds ONE Client for the whole BEGIN…COMMIT, which
 * is what makes set_config('app.tenant_id', …, true) in forTenant
 * safe under pooling: the setting lives and dies inside that one
 * transaction on that one connection.
 */
export function neonExecutor(connectionString: string): QueryExecutor {
	async function withClient<T>(
		run: (client: import("pg").Client) => Promise<T>,
	): Promise<T> {
		const { Client } = await import("pg");
		const client = new Client({ connectionString });
		client.on("error", (error: Error) => {
			console.error("Neon connection error:", error.message);
		});
		try {
			await client.connect();
			return await run(client);
		} finally {
			await client.end().catch(() => undefined);
		}
	}

	const executor: QueryExecutor = {
		async query<Row extends Record<string, unknown>>(
			sql: string,
			params: unknown[] = [],
		): Promise<Row[]> {
			return withClient(async (client) => {
				const result = await client.query(sql, params as unknown[]);
				return result.rows as Row[];
			});
		},
		async transaction<T>(run: (tx: QueryExecutor) => Promise<T>): Promise<T> {
			return withClient(async (client) => {
				const tx: QueryExecutor = {
					async query<Row extends Record<string, unknown>>(
						sql: string,
						params: unknown[] = [],
					): Promise<Row[]> {
						const result = await client.query(sql, params as unknown[]);
						return result.rows as Row[];
					},
				};
				await client.query("BEGIN");
				try {
					const value = await run(tx);
					await client.query("COMMIT");
					return value;
				} catch (error) {
					await client.query("ROLLBACK").catch(() => undefined);
					throw error;
				}
			});
		},
	};
	return executor;
}
