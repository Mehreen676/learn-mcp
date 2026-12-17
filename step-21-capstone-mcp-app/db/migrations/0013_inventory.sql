-- Step 21 (capstone), migration 0013: Stockroom Inventory.
--
-- Additive only, so it is safe on the shared Neon branch the earlier
-- steps still use: the existing `products` catalog table gains four
-- inventory columns (sku, unit, reorder_point, cost_price) and five
-- new tables hold stock levels, suppliers, purchase orders (header +
-- lines) and the stock-movement ledger. Nothing the sales tools read
-- changes shape; a product with no stock_levels row simply has no
-- recorded stock yet.
--
-- House rules as always (steps 6/7): org_id first in every key,
-- row-level security ENABLEd and FORCEd on every business table with
-- USING + WITH CHECK on current_setting('app.tenant_id', true) (the
-- company set per transaction by forTenant from the verified token),
-- least-privilege grants to stockroom_app, no DELETE, no TRUNCATE.
--
-- stock.low (the capstone Events extra) joins the event-name CHECKs
-- from migration 0010, so the existing outbox / subscription /
-- delivery machinery carries it with no new plumbing.

-- --- Products gain inventory columns ---------------------------------------
ALTER TABLE products ADD COLUMN IF NOT EXISTS sku text;
ALTER TABLE products ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT 'unit';
ALTER TABLE products ADD COLUMN IF NOT EXISTS reorder_point integer NOT NULL DEFAULT 10
	CHECK (reorder_point >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_price numeric(12, 2)
	CHECK (cost_price IS NULL OR cost_price >= 0);

CREATE UNIQUE INDEX IF NOT EXISTS products_org_sku_unique
	ON products (org_id, sku) WHERE sku IS NOT NULL;

-- --- Suppliers --------------------------------------------------------------
CREATE TABLE suppliers (
	org_id text NOT NULL,
	supplier_id text NOT NULL,
	name text NOT NULL,
	email text,
	phone text,
	lead_time_days integer NOT NULL DEFAULT 7 CHECK (lead_time_days >= 0),
	-- Free text written by staff or imported from a supplier file:
	-- UNTRUSTED data for the model (see SECURITY.md, injection test).
	notes text,
	PRIMARY KEY (org_id, supplier_id),
	UNIQUE (org_id, name)
);

-- --- Stock levels: one row per product --------------------------------------
CREATE TABLE stock_levels (
	org_id text NOT NULL,
	product_id text NOT NULL,
	quantity_on_hand integer NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, product_id),
	FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- --- Purchase orders ---------------------------------------------------------
CREATE TABLE purchase_orders (
	org_id text NOT NULL,
	po_id text NOT NULL,
	supplier_id text NOT NULL,
	status text NOT NULL DEFAULT 'ordered'
		CHECK (status IN ('draft', 'ordered', 'partially_received', 'received', 'cancelled')),
	-- Free text, same untrusted-data rule as suppliers.notes.
	notes text,
	expected_date date,
	created_at timestamptz NOT NULL DEFAULT now(),
	received_at timestamptz,
	PRIMARY KEY (org_id, po_id),
	FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE purchase_order_items (
	org_id text NOT NULL,
	po_id text NOT NULL,
	product_id text NOT NULL,
	quantity_ordered integer NOT NULL CHECK (quantity_ordered > 0),
	quantity_received integer NOT NULL DEFAULT 0
		CHECK (quantity_received >= 0 AND quantity_received <= quantity_ordered),
	-- The supplier's price at order time, copied onto the line.
	unit_cost numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
	PRIMARY KEY (org_id, po_id, product_id),
	FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
	FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- --- Stock movements: the append-only ledger behind stock_levels -------------
CREATE TABLE stock_movements (
	org_id text NOT NULL,
	movement_id text NOT NULL,
	product_id text NOT NULL,
	movement_type text NOT NULL
		CHECK (movement_type IN ('opening', 'receipt', 'adjustment', 'sale')),
	quantity_delta integer NOT NULL CHECK (quantity_delta <> 0),
	reference text,
	notes text,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, movement_id),
	FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE INDEX stock_movements_org_product_idx
	ON stock_movements (org_id, product_id, created_at DESC);
CREATE INDEX purchase_orders_org_status_idx
	ON purchase_orders (org_id, status, created_at DESC);

-- --- Row-level security, forced, on every new table --------------------------
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON suppliers;
CREATE POLICY tenant_isolation ON suppliers
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE stock_levels ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_levels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON stock_levels;
CREATE POLICY tenant_isolation ON stock_levels
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON purchase_orders;
CREATE POLICY tenant_isolation ON purchase_orders
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON purchase_order_items;
CREATE POLICY tenant_isolation ON purchase_order_items
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON stock_movements;
CREATE POLICY tenant_isolation ON stock_movements
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: read everything the tools read; write only what
-- create_purchase_order / receive_delivery write. No DELETE anywhere.
GRANT SELECT ON suppliers, stock_levels, purchase_orders,
	purchase_order_items, stock_movements TO stockroom_app;
GRANT INSERT ON purchase_orders, purchase_order_items, stock_movements
	TO stockroom_app;
GRANT INSERT, UPDATE ON stock_levels TO stockroom_app;
GRANT UPDATE ON purchase_orders, purchase_order_items TO stockroom_app;
REVOKE TRUNCATE ON suppliers, stock_levels, purchase_orders,
	purchase_order_items, stock_movements FROM stockroom_app;

-- --- stock.low joins the events system (migration 0010 tables) ---------------
ALTER TABLE event_outbox DROP CONSTRAINT IF EXISTS event_outbox_name_check;
ALTER TABLE event_outbox ADD CONSTRAINT event_outbox_name_check
	CHECK (name IN ('order.created', 'sales.threshold_reached', 'stock.low'));
ALTER TABLE event_subscriptions
	DROP CONSTRAINT IF EXISTS event_subscriptions_event_name_check;
ALTER TABLE event_subscriptions
	ADD CONSTRAINT event_subscriptions_event_name_check
	CHECK (event_name IN ('order.created', 'sales.threshold_reached', 'stock.low'));

-- --- Seed: two sample companies (org-demo-a / org-demo-b) ---------------------
-- RLS is FORCED, so each company's seed rows are written inside a
-- transaction scoped to that company — the same set_config the tools
-- use. Quantities are deterministic from the product id so re-running
-- the seed data (copy-demo-company) gives the same demo, and some
-- products land at/below their reorder point on purpose so
-- low_stock_report and stock.low have something real to show.

BEGIN;
SELECT set_config('app.tenant_id', 'org-demo-a', true);

UPDATE products
SET sku = 'SKU-' || upper(substr(product_id, 6, 8)),
	cost_price = round(unit_price * 0.7, 2),
	reorder_point = 15
WHERE org_id = 'org-demo-a' AND sku IS NULL;

INSERT INTO suppliers (org_id, supplier_id, name, email, phone, lead_time_days, notes) VALUES
	('org-demo-a', 'sup-a-karachi-wholesale', 'Karachi Wholesale Traders',
	 'orders@karachi-wholesale.example', '+92-21-0000-0001', 5,
	 'Net-15 payment terms. Deliveries Mon/Wed/Fri mornings.'),
	('org-demo-a', 'sup-a-punjab-foods', 'Punjab Foods Distribution',
	 'sales@punjab-foods.example', '+92-42-0000-0002', 9,
	 'Minimum order 50 units per line. Prices reviewed monthly.')
ON CONFLICT (org_id, supplier_id) DO NOTHING;

INSERT INTO stock_levels (org_id, product_id, quantity_on_hand)
SELECT org_id, product_id, ((hashtext(product_id) & 2147483647) % 55)
FROM products WHERE org_id = 'org-demo-a'
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO stock_movements (org_id, movement_id, product_id, movement_type, quantity_delta, reference)
SELECT org_id, 'mov-opening-' || product_id, product_id, 'opening',
	quantity_on_hand, 'seed'
FROM stock_levels
WHERE org_id = 'org-demo-a' AND quantity_on_hand > 0
ON CONFLICT (org_id, movement_id) DO NOTHING;

INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, notes, expected_date) VALUES
	('org-demo-a', 'po-a-1001', 'sup-a-karachi-wholesale', 'ordered',
	 'Weekly restock of fast-moving lines.', CURRENT_DATE + 5)
ON CONFLICT (org_id, po_id) DO NOTHING;

INSERT INTO purchase_order_items (org_id, po_id, product_id, quantity_ordered, unit_cost)
SELECT 'org-demo-a', 'po-a-1001', product_id, 40,
	COALESCE(cost_price, round(unit_price * 0.7, 2))
FROM products WHERE org_id = 'org-demo-a'
ORDER BY product_id LIMIT 3
ON CONFLICT (org_id, po_id, product_id) DO NOTHING;

COMMIT;

BEGIN;
SELECT set_config('app.tenant_id', 'org-demo-b', true);

UPDATE products
SET sku = 'SKU-' || upper(substr(product_id, 6, 8)),
	cost_price = round(unit_price * 0.72, 2),
	reorder_point = 12
WHERE org_id = 'org-demo-b' AND sku IS NULL;

INSERT INTO suppliers (org_id, supplier_id, name, email, phone, lead_time_days, notes) VALUES
	('org-demo-b', 'sup-b-lahore-supply', 'Lahore Supply Co',
	 'hello@lahore-supply.example', '+92-42-0000-0003', 7,
	 'Cash on delivery for the first three orders.'),
	('org-demo-b', 'sup-b-northgate', 'Northgate Imports',
	 'orders@northgate.example', '+92-51-0000-0004', 14,
	 'Imported lines only; lead time includes customs.')
ON CONFLICT (org_id, supplier_id) DO NOTHING;

INSERT INTO stock_levels (org_id, product_id, quantity_on_hand)
SELECT org_id, product_id, ((hashtext(product_id) & 2147483647) % 48)
FROM products WHERE org_id = 'org-demo-b'
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO stock_movements (org_id, movement_id, product_id, movement_type, quantity_delta, reference)
SELECT org_id, 'mov-opening-' || product_id, product_id, 'opening',
	quantity_on_hand, 'seed'
FROM stock_levels
WHERE org_id = 'org-demo-b' AND quantity_on_hand > 0
ON CONFLICT (org_id, movement_id) DO NOTHING;

INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, notes, expected_date) VALUES
	('org-demo-b', 'po-b-2001', 'sup-b-lahore-supply', 'ordered',
	 'Restock before the weekend rush.', CURRENT_DATE + 7)
ON CONFLICT (org_id, po_id) DO NOTHING;

INSERT INTO purchase_order_items (org_id, po_id, product_id, quantity_ordered, unit_cost)
SELECT 'org-demo-b', 'po-b-2001', product_id, 30,
	COALESCE(cost_price, round(unit_price * 0.72, 2))
FROM products WHERE org_id = 'org-demo-b'
ORDER BY product_id LIMIT 2
ON CONFLICT (org_id, po_id, product_id) DO NOTHING;

COMMIT;
