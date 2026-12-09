-- Step 06, migration 0003: production data access — a least-privilege
-- connector role and row-level security (RLS) on every business table.
--
-- Two roles (book lessons 19.8–19.10):
--   * The OWNER role runs these migrations and the seed scripts. It owns
--     the schema.
--   * The CONNECTOR role `stockroom_app` is what the Worker connects as
--     (through Hyperdrive). It is created HERE, in SQL — never in the
--     Neon console or API, because a console/API role joins
--     neon_superuser and gets BYPASSRLS, which would skip every policy
--     below. This role is NOBYPASSRLS, NOSUPERUSER, cannot create
--     databases or roles, cannot change the schema (no CREATE on the
--     schemas, no DDL grants), and has NO password in this file: the
--     password is set account-side (ALTER ROLE … PASSWORD) when the
--     Hyperdrive origin connection string is created, and never
--     committed.
--
-- Grants are the minimum the tools need:
--   SELECT on every business table (reads, validation, summaries),
--   INSERT on orders and order_items only (create_order).
--   No UPDATE, no DELETE, and NO TRUNCATE on anything — RLS does not
--   apply to TRUNCATE, so neither role is granted it here (the owner
--   keeps only what table ownership itself implies; this migration
--   grants TRUNCATE to nobody).
--
-- RLS: ENABLE + FORCE on every business table, so the policies apply
-- even to the table's owner. One policy PER TABLE, FOR ALL roles
-- (TO PUBLIC) — a policy only for the connector role would leave the
-- owner's own seed/migration scripts seeing nothing under FORCE.
--   USING      hides other companies' rows from reads/updates/deletes.
--   WITH CHECK refuses writing a row for another company.
-- Both compare org_id with current_setting('app.tenant_id', true):
-- the company set per transaction by the forTenant helper with
-- set_config('app.tenant_id', $1, true), where $1 comes only from the
-- verified access token. When no company is set, current_setting
-- returns NULL, org_id = NULL is never true, and the query sees and
-- writes NOTHING — the policies fail closed.

-- --- The connector role ------------------------------------------------------
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
		CREATE ROLE stockroom_app
			LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
	END IF;
END
$$;

-- The flags are set once, at CREATE ROLE above, and later branches
-- inherit them. There is deliberately NO `ALTER ROLE ... NOSUPERUSER`
-- re-assertion here: on Neon the branch owner is not a true superuser,
-- and Postgres refuses to let a non-superuser touch the SUPERUSER flag
-- at all -- the ALTER fails even when it would change nothing (found
-- live on the real Neon branch, 2026-12-05). A test verifies that
-- rolbypassrls / rolsuper stay false for this role.

-- Schema access: usage only, never CREATE (the connector cannot change
-- the schema).
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

-- Business-row access: read everything the tools read…
GRANT SELECT ON customers, categories, products, orders, order_items TO stockroom_app;
GRANT SELECT ON staging.flat_sales, staging.flat_sales_1nf TO stockroom_app;
-- …and write only what create_order writes.
GRANT INSERT ON orders, order_items TO stockroom_app;

-- Belt and braces: TRUNCATE is revoked explicitly (RLS ignores it).
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM stockroom_app;
REVOKE TRUNCATE ON staging.flat_sales, staging.flat_sales_1nf FROM stockroom_app;

-- --- Row-level security on every business table ------------------------------
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON customers;
CREATE POLICY tenant_isolation ON customers
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON categories;
CREATE POLICY tenant_isolation ON categories
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON products;
CREATE POLICY tenant_isolation ON products
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON orders;
CREATE POLICY tenant_isolation ON orders
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON order_items;
CREATE POLICY tenant_isolation ON order_items
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The staging tables are business data too (compare_designs reads
-- them), so they get exactly the same treatment.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales_1nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales_1nf;
CREATE POLICY tenant_isolation ON staging.flat_sales_1nf
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));
