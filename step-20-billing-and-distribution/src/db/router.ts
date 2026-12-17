import type { TenantContext } from "../tenant";
import type { QueryExecutor } from "./queries";

/**
 * The tenant router (step 07) — the ONE place a tenant context
 * becomes a database connection. Tool code asks for "the executor
 * for this tenant" and never knows which tier it is serving:
 *
 *   - tier 'shared'     → the SHARED executor: the shared Hyperdrive
 *                         config, shared tables, the company set per
 *                         transaction by forTenant, RLS doing the
 *                         isolation (step 06's arrangement).
 *   - tier 'enterprise' → the DEDICATED executor: that company's own
 *                         Hyperdrive config pointing at its own Neon
 *                         database, with the same migrations applied.
 *                         forTenant + RLS still run there — a
 *                         dedicated database is a stronger boundary,
 *                         not a reason to drop the in-database one.
 *
 * In production both executors come from Hyperdrive bindings (the
 * Worker holds no connection string from this step on — AGENTS.md,
 * "Copying a step"); in the offline tests they are two separate
 * PGlite instances. The routing decision is identical either way:
 * it depends only on the resolved tenant's tier.
 */
export interface TenantRoutes {
	shared: QueryExecutor | null;
	dedicated: QueryExecutor | null;
}

export function routeExecutor(ctx: TenantContext, routes: TenantRoutes): QueryExecutor | null {
	return ctx.tier === "enterprise" ? routes.dedicated : routes.shared;
}

/** Which Hyperdrive binding name serves a tenant — for logs and the registry. */
export function bindingNameForTier(ctx: TenantContext): string {
	return ctx.tier === "enterprise" ? "HYPERDRIVE_DEDICATED" : "HYPERDRIVE";
}
