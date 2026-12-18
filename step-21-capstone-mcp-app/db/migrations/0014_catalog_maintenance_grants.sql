-- Step 21 (capstone), migration 0014: catalog maintenance grants.
--
-- create_supplier / create_product (audit fix K) insert into
-- suppliers / products / categories. Migration 0013 granted only
-- SELECT on suppliers and 0003 only SELECT on products/categories,
-- so the least-privilege app role could not onboard a catalog.
-- This grants INSERT only (no UPDATE, no DELETE, no TRUNCATE);
-- row-level security already forces every inserted row to carry
-- the caller's org_id (WITH CHECK on app.tenant_id).
--
-- Deploy note: apply this migration to Neon (npm run
-- db:migrate:all-tenants) BEFORE deploying the Worker with the new
-- tools, or create_supplier/create_product will fail with a
-- permission error. adjust_stock needs no migration.

GRANT INSERT ON suppliers, products, categories TO stockroom_app;
