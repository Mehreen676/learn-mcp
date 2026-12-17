-- Step 20, migration 0012: billing — plans, each company's plan,
-- recorded Stripe Checkout sessions, and the processed-webhook-event
-- ledger.
--
-- Applied to EVERY tenant database (shared + each dedicated) by
-- `npm run db:migrate:all-tenants`. Additive only (four new tables,
-- two narrow lookup functions, seed rows for the three plans), so it
-- is safe on the shared Neon branch the earlier steps still use:
-- nothing they read changes shape.
--
-- Design (book lessons 17.9 / 20.15: value on the server, a plan
-- check on every call, payment outside the AI):
--   * `plans` is the catalogue: free / pro / team with a monthly
--     tool-call limit each. stripe_price_id stays NULL until the
--     products/prices are created in Stripe (test mode) and filled in
--     by the owner — no Stripe key or price id is committed.
--   * `company_billing` is one row per company: its current plan and
--     subscription status. No row means the free plan (a company that
--     never paid is free, never unlimited). last_event_created is the
--     newest Stripe event timestamp already applied, so an older
--     event arriving late cannot undo a newer plan change.
--   * `checkout_sessions` records every Stripe Checkout session THIS
--     server created, against the signed-in company that asked for it
--     (owner/admin only — enforced in src/billing.ts). The webhook
--     finds the company from THIS record, never from Stripe metadata
--     or anything the client sent, so a session recorded against
--     company A can never change company B's plan.
--   * `billing_events` is the idempotency ledger: one row per Stripe
--     event id already processed, inserted in the same transaction as
--     the plan change, so a redelivered event changes the plan once.
--
-- The webhook arrives with NO signed-in user, so forced RLS hides
-- these rows from it. The two SECURITY DEFINER functions below are
-- the ONE narrow door: each takes an id Stripe gave us and returns
-- ONLY the company (and, for a session, the plan) recorded for it —
-- no other column, no listing, no way to ask about a company. After
-- the lookup the handler sets the tenant with the step 6 helper
-- (forTenant) before it changes anything, so RLS guards the write
-- exactly as it guards a tool call.

-- --- The plan catalogue -------------------------------------------------------
CREATE TABLE plans (
	plan_id text PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
	name text NOT NULL,
	monthly_tool_call_limit integer NOT NULL CHECK (monthly_tool_call_limit > 0),
	price_cents integer NOT NULL CHECK (price_cents >= 0),
	stripe_price_id text
);

-- Plans are the same catalogue for every company (not tenant data),
-- so no RLS here; the connector role may only read them. Prices and
-- limits are set by the owner through migrations, never by a tool.
INSERT INTO plans (plan_id, name, monthly_tool_call_limit, price_cents) VALUES
	('free', 'Free', 1000, 0),
	('pro', 'Pro', 10000, 1900),
	('team', 'Team', 100000, 4900)
ON CONFLICT (plan_id) DO NOTHING;

GRANT SELECT ON plans TO stockroom_app;
REVOKE TRUNCATE ON plans FROM stockroom_app;

-- --- Each company's plan --------------------------------------------------------
CREATE TABLE company_billing (
	org_id text PRIMARY KEY,
	plan_id text NOT NULL DEFAULT 'free' REFERENCES plans (plan_id),
	status text NOT NULL DEFAULT 'active'
		CHECK (status IN ('active', 'canceled', 'past_due')),
	stripe_customer_id text,
	stripe_subscription_id text,
	current_period_end timestamptz,
	last_event_created bigint NOT NULL DEFAULT 0,
	updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_billing ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_billing FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_billing;
CREATE POLICY tenant_isolation ON company_billing
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_billing TO stockroom_app;
REVOKE TRUNCATE ON company_billing FROM stockroom_app;

-- --- Checkout sessions this server created --------------------------------------
CREATE TABLE checkout_sessions (
	org_id text NOT NULL,
	session_id text NOT NULL,
	plan_id text NOT NULL REFERENCES plans (plan_id),
	created_by text NOT NULL,
	status text NOT NULL DEFAULT 'created'
		CHECK (status IN ('created', 'completed', 'expired')),
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, session_id)
);

ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON checkout_sessions;
CREATE POLICY tenant_isolation ON checkout_sessions
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON checkout_sessions TO stockroom_app;
REVOKE TRUNCATE ON checkout_sessions FROM stockroom_app;

-- --- Processed Stripe events (idempotency ledger) --------------------------------
CREATE TABLE billing_events (
	org_id text NOT NULL,
	event_id text NOT NULL,
	event_type text NOT NULL,
	event_created bigint NOT NULL,
	processed_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, event_id)
);

ALTER TABLE billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON billing_events;
CREATE POLICY tenant_isolation ON billing_events
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON billing_events TO stockroom_app;
REVOKE TRUNCATE ON billing_events FROM stockroom_app;

-- --- The narrow webhook lookups ---------------------------------------------------
-- SECURITY DEFINER so they can see past forced RLS, but each returns
-- only the company recorded for the id Stripe presents. search_path
-- is pinned so the function can never be redirected to other tables.
CREATE OR REPLACE FUNCTION billing_lookup_checkout_session(p_session_id text)
RETURNS TABLE (org_id text, plan_id text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
	SELECT org_id, plan_id FROM checkout_sessions WHERE session_id = p_session_id
$$;

CREATE OR REPLACE FUNCTION billing_lookup_subscription(p_subscription_id text)
RETURNS TABLE (org_id text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
	SELECT org_id FROM company_billing
	WHERE stripe_subscription_id = p_subscription_id
$$;

REVOKE ALL ON FUNCTION billing_lookup_checkout_session(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_lookup_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_lookup_checkout_session(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION billing_lookup_subscription(text) TO stockroom_app;
