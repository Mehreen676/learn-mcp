-- Step 16, migration 0011: audit log.
--
-- Applied to EVERY tenant database (shared + each dedicated) by
-- `npm run db:migrate:all-tenants`. Additive only (one new table),
-- safe on the shared step-13 Neon branch steps 13-15 also use.
--
-- One row per consequential tool call: who, which tool, when, and
-- the result. Never secrets, never full personal data (emails are
-- masked to their domain before they reach this table). RLS-forced
-- like every business table, so a company can only ever read its
-- own audit trail.

CREATE TABLE audit_log (
	org_id text NOT NULL,
	audit_id bigint GENERATED ALWAYS AS IDENTITY,
	user_id text NOT NULL,
	tool text NOT NULL,
	result text NOT NULL CHECK (result IN ('ok', 'refused', 'error')),
	detail text,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, audit_id)
);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON audit_log;
CREATE POLICY tenant_isolation ON audit_log
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON audit_log TO stockroom_app;
