-- Step 05, migration 0001: the flat spreadsheet, exactly as it arrives.
--
-- Stockroom's sales history arrives as ONE flat table: one row per order
-- line, with the customer's name, email and city and the product's name,
-- category and price repeated on every row. There are no keys and no
-- constraints, so nothing stops the same fact being written two different
-- ways — and, in the seed below, it is (see the "anomaly rows" at the end).
--
-- A few rows even put several products in one cell ("Basmati Rice 5kg,
-- Cooking Oil 3L"), which breaks first normal form outright.
--
-- Every row carries org_id: the company (tenant) the sale belongs to.
-- Two demo companies are seeded so tenant scoping can be tested:
--   org-demo-a  (Karachi Foods and friends)
--   org-demo-b  (Quetta Stores and friends)

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
	row_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	org_id text NOT NULL,
	order_id text NOT NULL,
	order_date date NOT NULL,
	customer_name text NOT NULL,
	customer_email text NOT NULL,
	customer_city text NOT NULL,
	-- Deliberately NOT atomic on a few rows: several products in one cell.
	product_name text NOT NULL,
	category_name text NOT NULL,
	unit_price numeric(12, 2) NOT NULL,
	quantity integer NOT NULL
);

-- ---------------------------------------------------------------------------
-- Company A: a year of sales (72 generated order lines, Jan–Dec 2025).
-- Deterministic: the same expressions always produce the same rows.
-- Customers cycle through four Stockroom customers; products cycle
-- through six products in five categories.
-- ---------------------------------------------------------------------------
INSERT INTO staging.flat_sales
	(org_id, order_id, order_date, customer_name, customer_email, customer_city,
	 product_name, category_name, unit_price, quantity)
SELECT
	'org-demo-a',
	'A-' || (1000 + g),
	make_date(2025, ((g - 1) % 12) + 1, ((g * 7) % 27) + 1),
	cust.name, cust.email, cust.city,
	prod.name, prod.category, prod.price,
	((g * 3) % 8) + 1
FROM generate_series(1, 72) AS g
CROSS JOIN LATERAL (
	SELECT * FROM (VALUES
		('Karachi Foods', 'orders@karachifoods.example', 'Karachi'),
		('Lahore Mart', 'buying@lahoremart.example', 'Lahore'),
		('Islamabad Fresh', 'hello@islamabadfresh.example', 'Islamabad'),
		('Hyderabad Traders', 'sales@hyderabadtraders.example', 'Hyderabad')
	) AS v(name, email, city)
	ORDER BY 1 OFFSET ((g - 1) % 4) LIMIT 1
) AS cust
CROSS JOIN LATERAL (
	SELECT * FROM (VALUES
		('Basmati Rice 5kg', 'Grains', 1450.00),
		('Cooking Oil 3L', 'Oils', 980.00),
		('Red Chilli Powder 500g', 'Spices', 450.00),
		('Green Tea 250g', 'Beverages', 620.00),
		('Desi Ghee 1kg', 'Dairy', 1850.00),
		('Sugar 5kg', 'Grains', 720.00)
	) AS v(name, category, price)
	ORDER BY 1 OFFSET ((g - 1) % 6) LIMIT 1
) AS prod;

-- ---------------------------------------------------------------------------
-- Company B: a smaller year of sales (24 generated order lines, 2025).
-- Different customers, cities and order ids — company A's tools must
-- never see any of this, and vice versa.
-- ---------------------------------------------------------------------------
INSERT INTO staging.flat_sales
	(org_id, order_id, order_date, customer_name, customer_email, customer_city,
	 product_name, category_name, unit_price, quantity)
SELECT
	'org-demo-b',
	'B-' || (2000 + g),
	make_date(2025, ((g - 1) % 12) + 1, ((g * 5) % 27) + 1),
	cust.name, cust.email, cust.city,
	prod.name, prod.category, prod.price,
	((g * 2) % 5) + 1
FROM generate_series(1, 24) AS g
CROSS JOIN LATERAL (
	SELECT * FROM (VALUES
		('Quetta Stores', 'orders@quettastores.example', 'Quetta'),
		('Peshawar Foods', 'buying@peshawarfoods.example', 'Peshawar')
	) AS v(name, email, city)
	ORDER BY 1 OFFSET ((g - 1) % 2) LIMIT 1
) AS cust
CROSS JOIN LATERAL (
	SELECT * FROM (VALUES
		('Basmati Rice 5kg', 'Grains', 1450.00),
		('Cooking Oil 3L', 'Oils', 980.00),
		('Green Tea 250g', 'Beverages', 620.00)
	) AS v(name, category, price)
	ORDER BY 1 OFFSET ((g - 1) % 3) LIMIT 1
) AS prod;

-- ---------------------------------------------------------------------------
-- Anomaly rows (company A) — the flat design's failures, on purpose:
--  1. UPDATE anomaly seed: Karachi Foods is written with city "Lahore"
--     on this row and "Karachi" everywhere else. In the flat table there
--     is no single place to fix the city, so the customer has two cities.
--  2. Price inconsistency: Basmati Rice 5kg is 1450.00 everywhere else
--     but 1600.00 here — the product's price lives on every row, so rows
--     disagree about one fact.
--  3. 1NF violation: two products (and two categories) in one cell.
-- ---------------------------------------------------------------------------
INSERT INTO staging.flat_sales
	(org_id, order_id, order_date, customer_name, customer_email, customer_city,
	 product_name, category_name, unit_price, quantity)
VALUES
	('org-demo-a', 'A-9001', DATE '2025-03-10', 'Karachi Foods',
	 'orders@karachifoods.example', 'Lahore',
	 'Basmati Rice 5kg', 'Grains', 1450.00, 4),
	('org-demo-a', 'A-9002', DATE '2025-06-14', 'Karachi Foods',
	 'orders@karachifoods.example', 'Karachi',
	 'Basmati Rice 5kg', 'Grains', 1600.00, 2),
	('org-demo-a', 'A-9003', DATE '2025-09-05', 'Karachi Foods',
	 'orders@karachifoods.example', 'Karachi',
	 'Basmati Rice 5kg, Cooking Oil 3L', 'Grains, Oils', 1450.00, 2);

-- One anomaly row for company B as well: Quetta Stores with a second city.
INSERT INTO staging.flat_sales
	(org_id, order_id, order_date, customer_name, customer_email, customer_city,
	 product_name, category_name, unit_price, quantity)
VALUES
	('org-demo-b', 'B-9001', DATE '2025-04-11', 'Quetta Stores',
	 'orders@quettastores.example', 'Karachi',
	 'Cooking Oil 3L', 'Oils', 980.00, 3);
