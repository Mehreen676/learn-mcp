-- Step 14, migration 0009: MCP Tasks states on reports.
--
-- Applied to EVERY tenant database (shared + each dedicated) by
-- `npm run db:migrate:all-tenants`, like every numbered migration.
--
-- The step 13 report Workflow is now also exposed through the MCP
-- Tasks extension. Two task lifecycle states need a home in the
-- reports table so tasks/get can answer from the database (any copy
-- of the stateless Worker can answer for a task):
--   waiting_confirmation — the task is input_required: a report
--     covering more than a year waits for its starter to confirm.
--   cancelled — tasks/cancel terminated the Workflow run.
-- end_year records multi-year reports (NULL = single year).

ALTER TABLE reports
	ADD COLUMN end_year integer CHECK (end_year BETWEEN 2000 AND 2100);

ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check
	CHECK (status IN (
		'running',
		'waiting_confirmation',
		'waiting_approval',
		'published',
		'refused',
		'failed',
		'cancelled'
	));
