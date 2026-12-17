-- Step 12, migration 0007: bulk-import tracking (Cloudflare Queues).
--
-- Applied to EVERY tenant database (shared + each dedicated) by
-- `npm run db:migrate:all-tenants`, like every numbered migration.
--
-- The queue consumer runs in the background, long after the tool
-- call that started the import answered, so progress cannot live in
-- the chat or in Worker memory: it lives here. `imports` is one row
-- per bulk_import_orders call; `import_rows` is one row per CSV row,
-- keyed by (org_id, import_id, row_number) — that key is what makes
-- the consumer idempotent under at-least-once delivery: a retried
-- message re-inserts the same row numbers and the database keeps
-- exactly one outcome per row, and the order it creates carries a
-- deterministic id derived from the same key.
--
-- Both tables follow the house rules: org_id first in every key,
-- row-level security ENABLEd and FORCEd with the tenant_isolation
-- policy, and the least-privilege grants the consumer needs.

CREATE TABLE imports (
	org_id text NOT NULL,
	import_id text NOT NULL,
	user_id text NOT NULL,
	status text NOT NULL DEFAULT 'running'
		CHECK (status IN ('running', 'finished', 'refused')),
	total_rows integer NOT NULL CHECK (total_rows >= 0),
	refusal_reason text,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
	org_id text NOT NULL,
	import_id text NOT NULL,
	row_number integer NOT NULL CHECK (row_number >= 1),
	status text NOT NULL CHECK (status IN ('done', 'failed')),
	reason text,
	order_id text,
	PRIMARY KEY (org_id, import_id, row_number),
	FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON imports;
CREATE POLICY tenant_isolation ON imports
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON import_rows;
CREATE POLICY tenant_isolation ON import_rows
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON import_rows TO stockroom_app;
