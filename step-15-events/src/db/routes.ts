import { neonExecutor } from "./neon";
import type { TenantRoutes } from "./router";

/**
 * The ONE place Hyperdrive bindings become executors. A binding's
 * connectionString is secret-bearing, so it is read only here
 * (inside src/db, where the architecture check allows it) — tool
 * code, the queue consumer, the scheduled relay and the report
 * Workflow all ask for routes instead of touching the binding.
 * Either route is null when its binding is not configured (local
 * runs and the offline test suite); callers then answer with a
 * clear, recoverable error rather than pretending a database
 * answered.
 */
export interface HyperdriveEnv {
	HYPERDRIVE?: Hyperdrive;
	HYPERDRIVE_DEDICATED?: Hyperdrive;
}

export function routesFromEnv(env: HyperdriveEnv): TenantRoutes {
	return {
		shared: env.HYPERDRIVE?.connectionString
			? neonExecutor(env.HYPERDRIVE.connectionString)
			: null,
		dedicated: env.HYPERDRIVE_DEDICATED?.connectionString
			? neonExecutor(env.HYPERDRIVE_DEDICATED.connectionString)
			: null,
	};
}
