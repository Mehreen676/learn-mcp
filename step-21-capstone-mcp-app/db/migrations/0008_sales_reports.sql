-- Step 13, migration 0008: sales reports (Cloudflare Workflows).
--
-- Applied to EVERY tenant database (shared + each dedicated) by
-- `npm run db:migrate:all-tenants`, like every numbered migration.
--
-- One row per generate_sales_report Workflow run. report_id IS the
-- Workflow instance id, so the run id a tool returns, the row the
-- status tool reads and the instance approve_report sends its event
-- to are the same identifier — and every read is org-scoped, so a
-- guessed run id from another company reveals nothing.
--
-- Status lifecycle: running -> waiting_approval -> published, or
-- refused (approver/starter lost their rights before publish) /
-- failed. The computed summary is stored as jsonb when the compute
-- step finishes; publishing only flips the status, so a retried
-- publish step is idempotent.

CREATE TABLE reports (
	org_id text NOT NULL,
	report_id text NOT NULL,
	user_id text NOT NULL,
	year integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
	status text NOT NULL DEFAULT 'running'
		CHECK (status IN ('running', 'waiting_approval', 'published', 'refused', 'failed')),
	summary jsonb,
	approved_by text,
	refusal_reason text,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, report_id)
);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON reports;
CREATE POLICY tenant_isolation ON reports
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
