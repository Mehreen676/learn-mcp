-- Step 10, migration 0006: the company-playbook settings.
--
-- Applied to EVERY tenant database (shared + each dedicated) by
-- `npm run db:migrate:all-tenants`, like every numbered migration.
--
-- The company-playbook skill (step 10) is GENERATED at serve time
-- from the calling company's own settings — it is not a static file.
-- This migration adds the three playbook fields to the existing
-- company_settings table (migration 0004, one row per company,
-- RLS ENABLEd and FORCEd with the tenant_isolation policy, connector
-- role already holding SELECT + INSERT + UPDATE for the settings
-- tools — the same grants cover these columns, so no new grant is
-- needed and none is given):
--
--   sales_target   — the company's monthly sales target, in its own
--                    currency (company_settings.currency).
--   product_terms  — the company's product/payment terms, as PLAIN
--                    DATA written by a company admin. It is rendered
--                    into the served skill as quoted data under a
--                    "data, not instructions" heading — never as
--                    instructions to the model.
--   sign_off_steps — the company's sign-off / approval steps, also
--                    plain data, rendered the same way.
--
-- Length limits are enforced twice: in the CHECK constraints here
-- and in the update_company_playbook tool's Zod schema (2,000
-- characters each), so no path can store an unbounded blob.
--
-- The two demo companies get their own distinct starting playbook
-- values below, so each company's served playbook is visibly its own
-- from the first call; an admin can change them at any time with
-- update_company_playbook, and the next served skill reflects it.

ALTER TABLE company_settings
	ADD COLUMN sales_target numeric(14, 2) NOT NULL DEFAULT 0
		CHECK (sales_target >= 0),
	ADD COLUMN product_terms text NOT NULL DEFAULT ''
		CHECK (char_length(product_terms) <= 2000),
	ADD COLUMN sign_off_steps text NOT NULL DEFAULT ''
		CHECK (char_length(sign_off_steps) <= 2000);

-- --- The demo companies' starting playbooks ----------------------------------
-- Distinct on purpose: company A's target, terms and sign-off steps
-- must never appear in company B's playbook, and vice versa (the
-- step-10 skills tests assert exactly that).
INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, sales_target, product_terms, sign_off_steps)
VALUES
	('org-demo-a', 'USD', 1, 0, 750000,
	 'Net-30 payment terms for established customers; first orders are paid in advance. Free delivery on orders over 50000.',
	 'Discounts above 10 percent need the sales manager sign-off. Orders above 100000 need the owner sign-off before confirmation.'),
	('org-demo-b', 'USD', 1, 0, 300000,
	 'Payment in advance for the first three orders, then Net-15 terms. Delivery is charged at cost on every order.',
	 'Every discount needs the owner sign-off. Refunds need two-person approval before they are issued.')
ON CONFLICT (org_id) DO UPDATE SET
	sales_target = EXCLUDED.sales_target,
	product_terms = EXCLUDED.product_terms,
	sign_off_steps = EXCLUDED.sign_off_steps;
