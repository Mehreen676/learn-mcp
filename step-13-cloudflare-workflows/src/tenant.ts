/**
 * The tenant module (step 07) — the ONE place a request's company
 * comes from, and the helpers every later step reuses to keep that
 * company attached to everything the server stores or sends.
 *
 * resolveTenantContext runs ONCE per request:
 *   - orgId and userId come from the VERIFIED access token's claims
 *     (sub / org_id, put there by Better Auth at issuance — the user
 *     picked the company when they connected, and a token speaks for
 *     one company for its whole life; there is no switch-company
 *     tool and no tool takes a company or user id as input);
 *   - membership and role are re-read from the D1 `member` table on
 *     EVERY request, so a removed member's next call is refused and
 *     a demoted admin loses admin tools on the next call (this
 *     closes the gap book lesson 18.14 leaves open — a removed
 *     person's token otherwise keeps working until it expires);
 *   - tier is read from the organization record (D1 migration
 *     0001_tenant_tier.sql): 'shared' companies live in the shared
 *     Neon database behind RLS; 'enterprise' companies have their
 *     own dedicated Neon database. The tenant router
 *     (src/db/router.ts) turns the tier into a database connection;
 *     tool code never sees the difference.
 *
 * The helpers below exist so no code ever builds a company-scoped
 * name by hand: KV keys, Durable Object names, cache entries and log
 * fields all start with the company, built here (AGENTS.md,
 * "Multi-tenancy").
 */

export type TenantTier = "shared" | "enterprise";

export interface TenantContext {
	orgId: string;
	userId: string;
	role: string;
	tier: TenantTier;
	clientId: string;
}

/**
 * The company + user carried with every background message: queue
 * messages, Workflow params, tasks and events (steps 12–15). The
 * handler re-checks the envelope against the database before
 * touching data — see assertEnvelopeMatches.
 */
export interface TenantEnvelope {
	orgId: string;
	userId: string;
	requestId: string;
}

export function isTenantTier(value: unknown): value is TenantTier {
	return value === "shared" || value === "enterprise";
}

/**
 * Resolve the tenant context for one request from the verified
 * token's claims plus the live membership record. Returns null when
 * the caller is not (or is no longer) a member of the company the
 * token names — the caller must fail closed.
 *
 * `db` is the AUTH_DB D1 binding (auth data only). The tier lookup
 * FAILS CLOSED: a missing organization, a missing tier column
 * (migration 0001 not applied) or an unrecognised tier value returns
 * null rather than assuming 'shared' — assuming would route an
 * enterprise company to the shared database.
 */
/**
 * A company's tier read live from the D1 organization record, or null
 * when it cannot be established (no such organization, tier column
 * absent, unrecognised value). Callers must fail closed on null —
 * never assume 'shared'. Background handlers use this to route by the
 * CURRENT tier instead of trusting a tier stamped into a message.
 */
export async function organizationTier(
	db: D1Database,
	orgId: string,
): Promise<TenantTier | null> {
	try {
		const org = await db
			.prepare("SELECT tier FROM organization WHERE id = ?")
			.bind(orgId)
			.first<{ tier: string }>();
		return org && isTenantTier(org.tier) ? org.tier : null;
	} catch {
		return null;
	}
}

export async function resolveTenantContext(
	db: D1Database,
	claims: Record<string, unknown>,
): Promise<TenantContext | null> {
	const userId = typeof claims.sub === "string" ? claims.sub : null;
	const orgId = typeof claims.org_id === "string" ? claims.org_id : null;
	if (!userId || !orgId) {
		return null;
	}
	const membership = await db
		.prepare("SELECT role FROM member WHERE user_id = ? AND organization_id = ?")
		.bind(userId, orgId)
		.first<{ role: string }>();
	if (!membership) {
		return null;
	}
	const tier = await organizationTier(db, orgId);
	if (!tier) {
		// Tier cannot be established: fail closed rather than route
		// this company to a database that may not be its own.
		return null;
	}
	return {
		orgId,
		userId,
		role: membership.role,
		tier,
		clientId: typeof claims.client_id === "string" ? claims.client_id : "",
	};
}

export function isAdmin(ctx: TenantContext): boolean {
	return ctx.role === "admin";
}

/** The admin-only refusal text, identical for every admin-only tool. */
export function adminOnlyError(ctx: TenantContext, toolName: string): string {
	return (
		`403 Forbidden: ${toolName} is an admin-only tool, and your role in this company is "${ctx.role}". ` +
		"Only a company admin can do this. Ask an admin of your company to run this, or ask them to make you an admin first. " +
		"Do not retry this call with different arguments — no argument can change your role."
	);
}

/**
 * Build a tenant-scoped KV key: `org:<orgId>:<part>:<part>…`.
 * Parts may not contain ":" (it is the separator) or be empty — a
 * hand-rolled key that skipped the company prefix is exactly the
 * leak book lesson 18.12 warns about, so this helper refuses to
 * build one.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
	if (parts.length === 0) {
		throw new Error("tenantKey needs at least one key part after the company.");
	}
	for (const part of parts) {
		if (!part || part.includes(":")) {
			throw new Error(`Invalid tenant key part: ${JSON.stringify(part)}`);
		}
	}
	return `org:${ctx.orgId}:${parts.join(":")}`;
}

/**
 * The Durable Object name for a tenant: company-wide state is
 * `org:<orgId>`; per-user state (step 11's drafts, rate limits) is
 * `org:<orgId>:user:<userId>`. Built only from the verified tenant
 * context, never from tool input.
 */
export function tenantObjectName(
	ctx: Pick<TenantContext, "orgId" | "userId">,
	options: { userScoped?: boolean } = {},
): string {
	return options.userScoped ? `org:${ctx.orgId}:user:${ctx.userId}` : `org:${ctx.orgId}`;
}

/** Stamp a tenant envelope for background work started by this request. */
export function makeTenantEnvelope(
	ctx: Pick<TenantContext, "orgId" | "userId">,
	requestId: string = crypto.randomUUID(),
): TenantEnvelope {
	if (!requestId) {
		throw new Error("A tenant envelope needs a requestId.");
	}
	return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

/**
 * Re-check a tenant envelope when background work is handled: the
 * envelope's company and user must match the context the handler
 * resolved for the work, or the work must not touch data. (The
 * handler ALSO re-checks the user's current membership and role in
 * the database before any consequential action — AGENTS.md,
 * "Authority at run time".)
 */
export function assertEnvelopeMatches(envelope: TenantEnvelope, ctx: TenantContext): void {
	if (envelope.orgId !== ctx.orgId || envelope.userId !== ctx.userId) {
		throw new Error(
			"Tenant envelope mismatch: the background work was stamped for a different company or user than the context handling it. Refusing to run it.",
		);
	}
}

/**
 * A user's CURRENT role in a company, read live from the D1 member
 * table — the authority-at-run-time check background work (queue
 * consumers, Workflow steps, tasks) runs right before a
 * consequential action. Null means not a member (any more).
 */
export async function memberRole(
	db: D1Database,
	orgId: string,
	userId: string,
): Promise<string | null> {
	const row = await db
		.prepare("SELECT role FROM member WHERE user_id = ? AND organization_id = ?")
		.bind(userId, orgId)
		.first<{ role: string }>();
	return row?.role ?? null;
}
