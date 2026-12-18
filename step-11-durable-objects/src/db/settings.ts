import { tenantKey, type TenantContext } from "../tenant";
import { ToolDataError, forTenant, type QueryExecutor } from "./queries";

/**
 * Per-company settings (step 07): one row per company in
 * `company_settings` (Neon, migration 0004, RLS-forced like every
 * business table), cached in Workers KV under the tenant-scoped key
 * `org:<orgId>:settings` built by tenantKey().
 *
 * The table is the source of truth; the KV entry is a read cache for
 * a read-mostly value that can be up to a minute stale (the standard
 * Workers KV trade-off). update_company_settings writes the table
 * inside forTenant and then DELETES the cache key, so the next read
 * re-reads the table and re-populates the cache — a stale settings
 * value can never survive an admin's update. Every function here
 * takes the resolved TenantContext: the company comes from the
 * verified token, never from an argument, and no function accepts a
 * company id separately.
 */

export interface CompanySettings {
	currency: string;
	fiscalYearStartMonth: number;
	salesThreshold: number;
}

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
	currency: "USD",
	fiscalYearStartMonth: 1,
	salesThreshold: 0,
};

/** The minimal KV surface the settings layer needs (Workers KV satisfies it). */
export interface SettingsCache {
	get(key: string): Promise<string | null>;
	put(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
}

type SettingsRow = {
	currency: string;
	fiscal_year_start_month: number;
	sales_threshold: string | number;
};

/** Read a company's settings from its own database (inside forTenant). */
export async function readCompanySettings(
	exec: QueryExecutor,
	ctx: TenantContext,
): Promise<CompanySettings> {
	return forTenant(exec, ctx.orgId, async (tx) => {
		const rows = await tx.query<SettingsRow>(
			`SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold
			 FROM company_settings WHERE org_id = $1`,
			[ctx.orgId],
		);
		const row = rows[0];
		if (!row) {
			return { ...DEFAULT_COMPANY_SETTINGS };
		}
		return {
			currency: row.currency,
			fiscalYearStartMonth: row.fiscal_year_start_month,
			salesThreshold: Number(row.sales_threshold),
		};
	});
}

/**
 * get_company_settings' read path: KV cache first (keyed by the
 * caller's company only), the company's database on a miss. Another
 * company's cached settings are unreachable — the key is built from
 * THIS caller's tenant context, and no input can name a key.
 */
export async function getCompanySettings(
	exec: QueryExecutor,
	ctx: TenantContext,
	cache: SettingsCache | null,
): Promise<{ settings: CompanySettings; source: "cache" | "database" }> {
	const key = tenantKey(ctx, "settings");
	if (cache) {
		const cached = await cache.get(key);
		if (cached) {
			try {
				return { settings: JSON.parse(cached) as CompanySettings, source: "cache" };
			} catch {
				// A corrupt cache entry is a cache miss, never an answer.
			}
		}
	}
	const settings = await readCompanySettings(exec, ctx);
	if (cache) {
		await cache.put(key, JSON.stringify(settings));
	}
	return { settings, source: "database" };
}

/**
 * update_company_settings' write path (the tool checks the admin
 * role before calling this): merge the patch over the current
 * settings, upsert the company's row inside forTenant (RLS WITH
 * CHECK refuses a row for any other company), then clear the KV
 * cache key so the next read is fresh.
 */
export async function updateCompanySettings(
	exec: QueryExecutor,
	ctx: TenantContext,
	patch: Partial<CompanySettings>,
	cache: SettingsCache | null,
): Promise<CompanySettings> {
	if (patch.currency !== undefined && !/^[A-Z]{3}$/.test(patch.currency)) {
		throw new ToolDataError("currency must be a three-letter code such as USD, PKR or EUR.");
	}
	if (
		patch.fiscalYearStartMonth !== undefined &&
		(!Number.isInteger(patch.fiscalYearStartMonth) ||
			patch.fiscalYearStartMonth < 1 ||
			patch.fiscalYearStartMonth > 12)
	) {
		throw new ToolDataError("fiscalYearStartMonth must be a whole number between 1 and 12.");
	}
	if (
		patch.salesThreshold !== undefined &&
		(!Number.isFinite(patch.salesThreshold) || patch.salesThreshold < 0)
	) {
		throw new ToolDataError("salesThreshold must be zero or more.");
	}
	const current = await readCompanySettings(exec, ctx);
	const next: CompanySettings = {
		currency: patch.currency ?? current.currency,
		fiscalYearStartMonth: patch.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
		salesThreshold: patch.salesThreshold ?? current.salesThreshold,
	};
	await forTenant(exec, ctx.orgId, async (tx) => {
		await tx.query(
			`INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
			 VALUES ($1, $2, $3, $4, now(), $5)
			 ON CONFLICT (org_id) DO UPDATE SET
				currency = EXCLUDED.currency,
				fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
				sales_threshold = EXCLUDED.sales_threshold,
				updated_at = EXCLUDED.updated_at,
				updated_by = EXCLUDED.updated_by`,
			[ctx.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold, ctx.userId],
		);
	});
	if (cache) {
		await cache.delete(tenantKey(ctx, "settings"));
		// The cached playbook bundle embeds these settings, so it
		// must go too — otherwise the served company-playbook skill
		// keeps showing the old currency/threshold (step 10).
		await cache.delete(tenantKey(ctx, "playbook"));
	}
	return next;
}

/**
 * Read this company's row of the tenants registry from its own
 * database — proof, from inside the data layer, of how this company
 * is routed. Null when the company is not registered in the database
 * it was routed to (a setup error worth surfacing, not hiding).
 */
export async function readTenantRegistration(
	exec: QueryExecutor,
	ctx: TenantContext,
): Promise<{ orgId: string; tier: string; databaseBinding: string } | null> {
	return forTenant(exec, ctx.orgId, async (tx) => {
		const rows = await tx.query<{ org_id: string; tier: string; database_binding: string }>(
			"SELECT org_id, tier, database_binding FROM tenants WHERE org_id = $1",
			[ctx.orgId],
		);
		const row = rows[0];
		return row
			? { orgId: row.org_id, tier: row.tier, databaseBinding: row.database_binding }
			: null;
	});
}
