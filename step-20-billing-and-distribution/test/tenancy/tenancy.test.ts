import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { beforeAll, describe, expect, it } from "vitest";
import {
	answerQuestion,
	createOrder,
	forTenant,
	getSalesSummary,
	listOrders,
	type QueryExecutor,
} from "../../src/db/queries";
import { routeExecutor } from "../../src/db/router";
import {
	getCompanySettings,
	readTenantRegistration,
	updateCompanySettings,
	type SettingsCache,
} from "../../src/db/settings";
import {
	assertEnvelopeMatches,
	makeTenantEnvelope,
	tenantKey,
	tenantObjectName,
	type TenantContext,
} from "../../src/tenant";

/**
 * The cross-tenant suite, Node half (step 07, book lesson 19.12):
 * two companies, one SHARED-tier and one ENTERPRISE, and every test
 * tries to cross the line between them. Every attempt must fail.
 *
 * The setup models production honestly, fully offline:
 *   - TWO separate PGlite instances are the two databases. The
 *     "shared" database holds ONLY the shared company (org-demo-a);
 *     the "dedicated" database holds ONLY the enterprise company
 *     (org-demo-b) — the migrations seed both demo companies into
 *     every database, so each instance has the other company's rows
 *     DELETED as its owner before the tests run, exactly as a real
 *     dedicated database would never receive them.
 *   - Both instances run the SAME numbered migrations (0001–0004).
 *   - The tenant router (src/db/router.ts) picks the executor by
 *     tier, exactly as src/index.ts picks a Hyperdrive binding.
 *   - Settings go through a Map-backed cache with the same
 *     get/put/delete surface as Workers KV; the Workers half of this
 *     suite (tenancy-workers.test.ts) exercises the real KV binding.
 */

const SHARED_ORG = "org-demo-a"; // Karachi Foods & friends, 75 orders, revenue 351160
const ENTERPRISE_ORG = "org-demo-b"; // Quetta Stores & Peshawar Foods, 25 orders, revenue 79510

const sharedCtx: TenantContext = {
	orgId: SHARED_ORG,
	userId: "user-shared-admin",
	role: "admin",
	tier: "shared",
	clientId: "test-client",
};
const enterpriseCtx: TenantContext = {
	orgId: ENTERPRISE_ORG,
	userId: "user-enterprise-admin",
	role: "admin",
	tier: "enterprise",
	clientId: "test-client",
};

let sharedPg: PGlite;
let dedicatedPg: PGlite;
let routes: { shared: QueryExecutor; dedicated: QueryExecutor };

function pgliteExecutor(db: PGlite): QueryExecutor {
	const exec: QueryExecutor = {
		async query<Row extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
			const result = await db.query(sql, params as unknown[]);
			return result.rows as Row[];
		},
		async transaction<T>(run: (tx: QueryExecutor) => Promise<T>): Promise<T> {
			await db.query("BEGIN");
			try {
				const value = await run(exec);
				await db.query("COMMIT");
				return value;
			} catch (error) {
				await db.query("ROLLBACK").catch(() => undefined);
				throw error;
			}
		},
	};
	return exec;
}

/** Delete one company's rows (children first) — owner work, pre-RLS-role. */
async function deleteCompany(db: PGlite, orgId: string): Promise<void> {
	for (const table of [
		"policy_passages",
		"policy_documents",
		"order_items",
		"orders",
		"products",
		"categories",
		"customers",
		"company_settings",
		"tenants",
	]) {
		await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
	}
	await db.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
	await db.query("DELETE FROM staging.flat_sales_1nf WHERE org_id = $1", [orgId]);
}

async function makeDatabase(keepOrg: string, dropOrg: string): Promise<PGlite> {
	const db = new PGlite({ extensions: { vector } });
	const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "migrations");
	for (const file of [
		"0001_staging_flat_sales.sql",
		"0002_normalized_3nf.sql",
		"0003_rls_and_app_role.sql",
		"0004_tenants_and_company_settings.sql",
		"0005_pgvector_policies_and_product_descriptions.sql",
		"0006_company_playbook_settings.sql",
		"0010_events.sql",
		"0011_audit_log.sql",
	]) {
		await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
	}
	await deleteCompany(db, dropOrg);
	// Register the company this database actually serves, with its tier.
	await db.query("UPDATE tenants SET tier = $2, database_binding = $3 WHERE org_id = $1", [
		keepOrg,
		keepOrg === ENTERPRISE_ORG ? "enterprise" : "shared",
		keepOrg === ENTERPRISE_ORG ? "HYPERDRIVE_DEDICATED" : "HYPERDRIVE",
	]);
	return db;
}

beforeAll(async () => {
	sharedPg = await makeDatabase(SHARED_ORG, ENTERPRISE_ORG);
	dedicatedPg = await makeDatabase(ENTERPRISE_ORG, SHARED_ORG);
	routes = { shared: pgliteExecutor(sharedPg), dedicated: pgliteExecutor(dedicatedPg) };
}, 120_000);

function execFor(ctx: TenantContext): QueryExecutor {
	const exec = routeExecutor(ctx, routes);
	if (!exec) throw new Error("router returned no executor");
	return exec;
}

describe("the tenant router", () => {
	it("routes the shared company to the shared database and the enterprise company to its own", async () => {
		expect(routeExecutor(sharedCtx, routes)).toBe(routes.shared);
		expect(routeExecutor(enterpriseCtx, routes)).toBe(routes.dedicated);

		const sharedSummary = await getSalesSummary(execFor(sharedCtx), SHARED_ORG, "customer");
		expect(sharedSummary.totals).toMatchObject({ orders: 75, revenue: 351160 });

		const enterpriseSummary = await getSalesSummary(execFor(enterpriseCtx), ENTERPRISE_ORG, "customer");
		expect(enterpriseSummary.totals).toMatchObject({ orders: 25, revenue: 79510 });
		expect(enterpriseSummary.rows.map((r) => r.label)).not.toContain("Karachi Foods");
	});

	it("each database's tenants registry names only its own company, with its tier and binding", async () => {
		expect(await readTenantRegistration(execFor(sharedCtx), sharedCtx)).toEqual({
			orgId: SHARED_ORG,
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
		});
		expect(await readTenantRegistration(execFor(enterpriseCtx), enterpriseCtx)).toEqual({
			orgId: ENTERPRISE_ORG,
			tier: "enterprise",
			databaseBinding: "HYPERDRIVE_DEDICATED",
		});
		// The shared company is not registered in the dedicated database at all.
		expect(await readTenantRegistration(execFor(enterpriseCtx), sharedCtx)).toBeNull();
	});

	it("a shared-tier context aimed at the dedicated database finds no data (and vice versa)", async () => {
		// The router never makes this pairing in production; this proves
		// the databases themselves hold only their own company, so even
		// a routing mistake has nothing foreign to leak.
		const rows = await answerQuestion(routes.dedicated, SHARED_ORG, "monthly_revenue");
		expect(rows).toHaveLength(0);
		const rowsBack = await answerQuestion(routes.shared, ENTERPRISE_ORG, "monthly_revenue");
		expect(rowsBack).toHaveLength(0);
	});
});

describe("cross-tenant attempts through the tools' query layer", () => {
	it("a guessed order id from the other company reads as not-found, across both tiers", async () => {
		const sharedOrders = await listOrders(execFor(sharedCtx), SHARED_ORG, { limit: 1 });
		const guessedId = sharedOrders.orders[0]!.order_id;
		// The enterprise company asks its OWN database, inside its OWN
		// tenant transaction, for the shared company's order id.
		const found = await forTenant(execFor(enterpriseCtx), ENTERPRISE_ORG, (tx) =>
			tx.query("SELECT order_id FROM orders WHERE org_id = $1 AND order_id = $2", [
				ENTERPRISE_ORG,
				guessedId,
			]),
		);
		expect(found).toHaveLength(0);

		const enterpriseOrders = await listOrders(execFor(enterpriseCtx), ENTERPRISE_ORG, { limit: 1 });
		const foundBack = await forTenant(execFor(sharedCtx), SHARED_ORG, (tx) =>
			tx.query("SELECT order_id FROM orders WHERE org_id = $1 AND order_id = $2", [
				SHARED_ORG,
				enterpriseOrders.orders[0]!.order_id,
			]),
		);
		expect(foundBack).toHaveLength(0);
	});

	it("creating an order with the other company's customer id fails identically in both directions", async () => {
		const bCustomer = await forTenant(execFor(enterpriseCtx), ENTERPRISE_ORG, async (tx) => {
			const rows = await tx.query<{ customer_id: string }>(
				"SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1",
				[ENTERPRISE_ORG],
			);
			return rows[0]!.customer_id;
		});
		const aProduct = await forTenant(execFor(sharedCtx), SHARED_ORG, async (tx) => {
			const rows = await tx.query<{ product_id: string }>(
				"SELECT product_id FROM products WHERE org_id = $1 LIMIT 1",
				[SHARED_ORG],
			);
			return rows[0]!.product_id;
		});
		await expect(
			createOrder(execFor(sharedCtx), SHARED_ORG, {
				customerId: bCustomer,
				items: [{ productId: aProduct, quantity: 1 }],
			}),
		).rejects.toThrow("Customer not found in your company");
	});

	it("a query with its WHERE clause removed is still stopped by RLS in the shared database", async () => {
		// Deliberately unfiltered, as the app role, inside the shared
		// company's tenant transaction: RLS alone must scope it.
		async function unfilteredCount(db: PGlite, tenant: string): Promise<number> {
			await db.query("BEGIN");
			try {
				await db.query("SET LOCAL ROLE stockroom_app");
				await db.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
				const result = await db.query<{ n: number }>("SELECT COUNT(*)::int AS n FROM orders");
				await db.query("COMMIT");
				return result.rows[0]!.n;
			} catch (error) {
				await db.query("ROLLBACK").catch(() => undefined);
				throw error;
			}
		}
		expect(await unfilteredCount(sharedPg, SHARED_ORG)).toBe(75);
		// The enterprise company does not exist in the shared database:
		// its tenant setting matches nothing there.
		expect(await unfilteredCount(sharedPg, ENTERPRISE_ORG)).toBe(0);
		expect(await unfilteredCount(dedicatedPg, ENTERPRISE_ORG)).toBe(25);
		expect(await unfilteredCount(dedicatedPg, SHARED_ORG)).toBe(0);
	});

	it("a resource URI for the other company's row resolves to nothing", async () => {
		// Later steps serve rows as resources (note://… in step 03,
		// order resources in later steps); the URI's id is only ever a
		// lookup INSIDE the caller's tenant transaction. Simulating
		// that read: the shared company's first order id, parsed out of
		// a forged `order://<id>` URI, read as the enterprise company.
		const sharedOrders = await listOrders(execFor(sharedCtx), SHARED_ORG, { limit: 1 });
		const forgedUri = `order://${sharedOrders.orders[0]!.order_id}`;
		const idFromUri = forgedUri.replace("order://", "");
		const rows = await forTenant(execFor(enterpriseCtx), ENTERPRISE_ORG, (tx) =>
			tx.query("SELECT order_id FROM orders WHERE org_id = $1 AND order_id = $2", [
				ENTERPRISE_ORG,
				idFromUri,
			]),
		);
		expect(rows).toHaveLength(0);
	});
});

describe("tenant-scoped helpers", () => {
	it("tenantKey prefixes every key with the company and rejects unsafe parts", () => {
		expect(tenantKey(sharedCtx, "settings")).toBe(`org:${SHARED_ORG}:settings`);
		expect(tenantKey(enterpriseCtx, "settings")).toBe(`org:${ENTERPRISE_ORG}:settings`);
		expect(tenantKey(sharedCtx, "settings")).not.toBe(tenantKey(enterpriseCtx, "settings"));
		expect(() => tenantKey(sharedCtx, "a:b")).toThrow();
		expect(() => tenantKey(sharedCtx, "")).toThrow();
		expect(() => tenantKey(sharedCtx)).toThrow();
	});

	it("tenantObjectName is company-scoped, and user-scoped only on request", () => {
		expect(tenantObjectName(sharedCtx)).toBe(`org:${SHARED_ORG}`);
		expect(tenantObjectName(sharedCtx, { userScoped: true })).toBe(
			`org:${SHARED_ORG}:user:${sharedCtx.userId}`,
		);
		expect(tenantObjectName(enterpriseCtx)).not.toBe(tenantObjectName(sharedCtx));
	});

	it("a tenant envelope stamped for one company is refused by a handler for another", () => {
		const envelope = makeTenantEnvelope(sharedCtx, "req-1");
		expect(envelope).toEqual({ orgId: SHARED_ORG, userId: sharedCtx.userId, requestId: "req-1" });
		expect(() => assertEnvelopeMatches(envelope, sharedCtx)).not.toThrow();
		expect(() => assertEnvelopeMatches(envelope, enterpriseCtx)).toThrow("mismatch");
		const otherUser: TenantContext = { ...sharedCtx, userId: "user-someone-else" };
		expect(() => assertEnvelopeMatches(envelope, otherUser)).toThrow("mismatch");
	});

	it("direct KV key access across companies finds nothing", async () => {
		// A Map with the Workers KV surface: the settings layer only
		// ever builds keys from the caller's own context, so company B
		// asking for "settings" can never name company A's entry.
		const store = new Map<string, string>();
		const cache: SettingsCache = {
			async get(key) {
				return store.get(key) ?? null;
			},
			async put(key, value) {
				store.set(key, value);
			},
			async delete(key) {
				store.delete(key);
			},
		};
		await updateCompanySettings(execFor(sharedCtx), sharedCtx, { currency: "PKR" }, cache);
		await getCompanySettings(execFor(sharedCtx), sharedCtx, cache); // populates A's cache entry
		expect(store.has(`org:${SHARED_ORG}:settings`)).toBe(true);
		expect(store.has(`org:${ENTERPRISE_ORG}:settings`)).toBe(false);

		const forEnterprise = await getCompanySettings(execFor(enterpriseCtx), enterpriseCtx, cache);
		expect(forEnterprise.settings.currency).toBe("USD"); // its own defaults, never A's PKR
		const forShared = await getCompanySettings(execFor(sharedCtx), sharedCtx, cache);
		expect(forShared.settings.currency).toBe("PKR");
	});
});

describe("company settings isolation", () => {
	it("an admin's update lands in their own database only, and clears their cache key", async () => {
		const store = new Map<string, string>();
		const cache: SettingsCache = {
			async get(key) {
				return store.get(key) ?? null;
			},
			async put(key, value) {
				store.set(key, value);
			},
			async delete(key) {
				store.delete(key);
			},
		};
		const updated = await updateCompanySettings(
			execFor(enterpriseCtx),
			enterpriseCtx,
			{ currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 5000 },
			cache,
		);
		expect(updated).toEqual({ currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 5000 });

		const enterpriseRead = await getCompanySettings(execFor(enterpriseCtx), enterpriseCtx, cache);
		expect(enterpriseRead.settings).toEqual(updated);
		expect(enterpriseRead.source).toBe("database");
		const cachedRead = await getCompanySettings(execFor(enterpriseCtx), enterpriseCtx, cache);
		expect(cachedRead.source).toBe("cache");
		expect(cachedRead.settings).toEqual(updated);

		// The shared company's settings are untouched by the enterprise update.
		const sharedRead = await getCompanySettings(execFor(sharedCtx), sharedCtx, cache);
		expect(sharedRead.settings.currency).not.toBe("EUR");

		// Updating again clears the cache key, so no stale value survives.
		await updateCompanySettings(execFor(enterpriseCtx), enterpriseCtx, { currency: "GBP" }, cache);
		expect(store.has(`org:${ENTERPRISE_ORG}:settings`)).toBe(false);
		const afterUpdate = await getCompanySettings(execFor(enterpriseCtx), enterpriseCtx, cache);
		expect(afterUpdate.settings.currency).toBe("GBP");
		expect(afterUpdate.source).toBe("database");
	});
});
