-- Step 15, migration 0010: events outbox, subscriptions, deliveries.
--
-- Applied to EVERY tenant database (shared + each dedicated) by
-- `npm run db:migrate:all-tenants`, like every numbered migration.
-- Additive only: three new tables, nothing existing changes, so
-- this migration is safe on the shared step-13 Neon branch that
-- steps 13 and 14 also use (the free-plan branch limit is full).
--
-- Transactional outbox: create_order writes its order AND its
-- order.created event row in ONE transaction. A rolled-back order
-- therefore never sends an event, and a committed order can never
-- lose one — the row waits in event_outbox until the events queue
-- consumer publishes it (published_at), and list_recent_events can
-- read it either way.
--
-- event_subscriptions is the fan-out index: which user of which
-- company wants which event, and an optional https webhook URL.
-- (The user's own copy of their choices also lives in their
-- UserState Durable Object; see src/events.ts for the trade-off.)
--
-- event_deliveries is the deduplication ledger: one row per
-- (company, event, user) actually delivered, so an at-least-once
-- queue redelivery is ignored instead of delivered twice.
--
-- House rules as always: org_id first in every key, row-level
-- security ENABLEd and FORCEd, least-privilege grants.

CREATE TABLE event_outbox (
	org_id text NOT NULL,
	event_id text NOT NULL,
	name text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
	payload jsonb NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	published_at timestamptz,
	PRIMARY KEY (org_id, event_id)
);

CREATE TABLE event_subscriptions (
	org_id text NOT NULL,
	user_id text NOT NULL,
	event_name text NOT NULL CHECK (event_name IN ('order.created', 'sales.threshold_reached')),
	webhook_url text,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, user_id, event_name)
);

CREATE TABLE event_deliveries (
	org_id text NOT NULL,
	event_id text NOT NULL,
	user_id text NOT NULL,
	delivered_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, event_id, user_id),
	FOREIGN KEY (org_id, event_id) REFERENCES event_outbox (org_id, event_id)
);

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON event_outbox;
CREATE POLICY tenant_isolation ON event_outbox
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON event_subscriptions;
CREATE POLICY tenant_isolation ON event_subscriptions
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE event_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON event_deliveries;
CREATE POLICY tenant_isolation ON event_deliveries
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON event_outbox TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_subscriptions TO stockroom_app;
GRANT SELECT, INSERT ON event_deliveries TO stockroom_app;
