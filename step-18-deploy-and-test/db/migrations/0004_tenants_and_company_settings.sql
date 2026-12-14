-- Step 07, migration 0004: the tenant registry and per-company settings.
--
-- This migration is applied to EVERY tenant database — the shared
-- database and each dedicated enterprise database — by
-- `npm run db:migrate:all-tenants`, so both tiers run the identical
-- schema (the same numbered migrations, as TENANCY.md records).
--
-- tenants — the routing registry mirrored into Postgres: one row per
-- company served by THIS database, naming its tier and the Hyperdrive
-- binding the Worker uses to reach the database that holds it. The
-- authoritative tier lives on the organization record in D1 (see
-- migrations/0001_tenant_tier.sql) and is resolved by the tenant
-- module per request; this table lets the data layer — and a human
-- auditing a database — see which companies a database serves and how
-- each is routed. The connector role may only READ it: routing is
-- changed by migrations/owner scripts, never by a tool call.
--
-- company_settings — one row per company: the settings an admin can
-- change with update_company_settings (currency, fiscal-year start
-- month, sales threshold). org_id is the primary key, RLS is ENABLEd
-- and FORCEd with the same tenant policy as every business table, and
-- the connector role gets exactly the grants the settings tools need
-- (SELECT + INSERT + UPDATE, so the upsert works; still no DELETE and
-- no TRUNCATE). The Worker caches a company's settings in KV under
-- org:<orgId>:settings (see src/db/settings.ts); this table is the
-- source of truth.

-- --- The tenant registry -----------------------------------------------------
CREATE TABLE tenants (
	org_id text PRIMARY KEY,
	tier text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
	database_binding text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenants;
CREATE POLICY tenant_isolation ON tenants
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON tenants TO stockroom_app;

-- --- Per-company settings ------------------------------------------------------
CREATE TABLE company_settings (
	org_id text PRIMARY KEY,
	currency text NOT NULL DEFAULT 'USD' CHECK (char_length(currency) = 3),
	fiscal_year_start_month integer NOT NULL DEFAULT 1
		CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
	sales_threshold numeric(14, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
	updated_at timestamptz NOT NULL DEFAULT now(),
	updated_by text
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_settings;
CREATE POLICY tenant_isolation ON company_settings
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM stockroom_app;
REVOKE TRUNCATE ON tenants FROM stockroom_app;

-- --- The demo companies, registered as shared-tier -----------------------------
-- The seed data loaded by migrations 0001–0002 belongs to the two demo
-- companies; both are shared-tier in this (shared) database. A
-- dedicated enterprise database applies this same migration and then
-- registers ONLY its own company, with tier 'enterprise' (the
-- cross-tenant test suite in test/tenancy/ shows exactly that setup).
INSERT INTO tenants (org_id, tier, database_binding) VALUES
	('org-demo-a', 'shared', 'HYPERDRIVE'),
	('org-demo-b', 'shared', 'HYPERDRIVE')
ON CONFLICT (org_id) DO NOTHING;
