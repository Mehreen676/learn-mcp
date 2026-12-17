-- Step 05, migration 0002: normalize the flat table to third normal form.
--
-- The walkthrough (also in NOTES.md):
--
-- 1NF — one value per cell, no repeating groups.
--   staging.flat_sales breaks 1NF where product_name holds
--   "Basmati Rice 5kg, Cooking Oil 3L" in one cell. The first step below
--   explodes those rows into staging.flat_sales_1nf: one row per
--   (order line, product), so every cell holds exactly one value.
--
-- 2NF — every fact depends on the whole key.
--   In the 1NF table the key of an order line is (org_id, order_id,
--   product), but customer_name / customer_city depend only on the
--   customer, and category_name depends only on the product. Those are
--   partial dependencies, so customers, products and categories get
--   their own tables.
--
-- 3NF — no fact depends on another non-key column.
--   category_name depended on product_name (a non-key column), so
--   categories become their own table and products point at it.
--   Each fact now lives in exactly one place.
--
-- The copy we keep on purpose: order_items.unit_price copies the
-- product's price at the time of sale. That is deliberate — if the
-- catalog price changes next year, last year's invoices must not
-- change with it. Everything else is stored exactly once.
--
-- Tenancy: org_id is part of EVERY primary key, and every foreign key
-- includes org_id, so a row can never point at another company's row
-- (book lesson 19.7). Constraints (NOT NULL, CHECK, UNIQUE) make the
-- database itself enforce the design.

-- --- 1NF: explode multi-product cells --------------------------------------
CREATE TABLE staging.flat_sales_1nf AS
SELECT
	f.org_id,
	f.order_id,
	f.order_date,
	f.customer_name,
	f.customer_email,
	f.customer_city,
	trim(p.product_name) AS product_name,
	-- For a split row the flat cell also merged the categories; the
	-- product's real category is recovered in the products step below,
	-- so here we keep only the first category as a hint.
	split_part(f.category_name, ',', 1) AS category_name,
	f.unit_price,
	f.quantity
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ',')) AS p(product_name);

-- --- 3NF tables --------------------------------------------------------------
CREATE TABLE customers (
	org_id text NOT NULL,
	customer_id text NOT NULL,
	name text NOT NULL,
	email text NOT NULL,
	city text NOT NULL,
	PRIMARY KEY (org_id, customer_id),
	UNIQUE (org_id, email)
);

CREATE TABLE categories (
	org_id text NOT NULL,
	category_id text NOT NULL,
	name text NOT NULL,
	PRIMARY KEY (org_id, category_id),
	UNIQUE (org_id, name)
);

CREATE TABLE products (
	org_id text NOT NULL,
	product_id text NOT NULL,
	category_id text NOT NULL,
	name text NOT NULL,
	-- The CURRENT catalog price. Order lines keep their own copy of the
	-- price at the time of sale (see order_items.unit_price).
	unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, product_id),
	UNIQUE (org_id, name),
	FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
	org_id text NOT NULL,
	order_id text NOT NULL,
	customer_id text NOT NULL,
	order_date date NOT NULL,
	PRIMARY KEY (org_id, order_id),
	FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
	org_id text NOT NULL,
	order_id text NOT NULL,
	product_id text NOT NULL,
	quantity integer NOT NULL CHECK (quantity > 0),
	-- A copy on purpose: the price AT THE TIME OF SALE.
	unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, order_id, product_id),
	FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
	FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- --- Move the data -----------------------------------------------------------
-- Customers: one row per (company, email). Where the flat table disagrees
-- about a customer's city (the update anomaly), DISTINCT ON keeps the
-- city from the customer's earliest row — one fact, one place, one value.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
	org_id,
	'cust-' || substr(md5(org_id || ':' || customer_email), 1, 12),
	customer_name,
	customer_email,
	customer_city
FROM staging.flat_sales_1nf
ORDER BY org_id, customer_email, order_date, order_id;

-- Categories: the category of a product, recovered from the flat rows.
-- For split rows the category hint in the flat cell can be wrong (the
-- merged cell's first category was kept for every product it named), so
-- a product's category is the one most of its rows agree on.
INSERT INTO categories (org_id, category_id, name)
SELECT DISTINCT
	org_id,
	'cat-' || substr(md5(org_id || ':' || category_name), 1, 12),
	category_name
FROM (
	SELECT DISTINCT ON (org_id, product_name) org_id, category_name
	FROM (
		SELECT org_id, product_name, category_name, COUNT(*) AS row_count
		FROM staging.flat_sales_1nf
		GROUP BY org_id, product_name, category_name
	) AS counted
	ORDER BY org_id, product_name, row_count DESC, category_name
) AS product_categories;

-- Products: one row per (company, product name). Where flat rows disagree
-- about the price, the catalog price is the one most rows agree on
-- (mode); the disagreeing rows keep their own price on their order line.
-- The category comes from the same majority vote as above.
INSERT INTO products (org_id, product_id, category_id, name, unit_price)
SELECT
	modal.org_id,
	'prod-' || substr(md5(modal.org_id || ':' || modal.product_name), 1, 12),
	'cat-' || substr(md5(modal.org_id || ':' || cats.category_name), 1, 12),
	modal.product_name,
	modal.unit_price
FROM (
	SELECT DISTINCT ON (org_id, product_name)
		org_id, product_name, unit_price
	FROM (
		SELECT org_id, product_name, unit_price, COUNT(*) AS row_count
		FROM staging.flat_sales_1nf
		GROUP BY org_id, product_name, unit_price
	) AS counted
	ORDER BY org_id, product_name, row_count DESC, unit_price
) AS modal
JOIN (
	SELECT DISTINCT ON (org_id, product_name) org_id, product_name, category_name
	FROM (
		SELECT org_id, product_name, category_name, COUNT(*) AS row_count
		FROM staging.flat_sales_1nf
		GROUP BY org_id, product_name, category_name
	) AS counted
	ORDER BY org_id, product_name, row_count DESC, category_name
) AS cats
	ON cats.org_id = modal.org_id AND cats.product_name = modal.product_name;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT
	f.org_id,
	f.order_id,
	c.customer_id,
	f.order_date
FROM staging.flat_sales_1nf AS f
JOIN customers AS c
	ON c.org_id = f.org_id AND c.email = f.customer_email;

-- Order lines: where the flat table (after the 1NF split) holds two rows
-- for the same product on the same order, they are summed into one line.
INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
	f.org_id,
	f.order_id,
	p.product_id,
	SUM(f.quantity)::integer,
	MAX(f.unit_price)
FROM staging.flat_sales_1nf AS f
JOIN products AS p
	ON p.org_id = f.org_id AND p.name = f.product_name
GROUP BY f.org_id, f.order_id, p.product_id;
