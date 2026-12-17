-- Step 08, migration 0005: search by meaning — pgvector, policy
-- passages, and product descriptions, all inside the same database,
-- the same tables' neighbourhood and the same forced row-level
-- security as every other business row (book lessons 19.13–19.15).
-- Applied to EVERY tenant database by `npm run db:migrate:all-tenants`,
-- exactly like migrations 0001–0004.
--
-- What this adds:
--   * the `vector` extension (pgvector on Neon);
--   * policy_documents (org_id, document_id, title, source_text) and
--     policy_passages (org_id, document_id, line, content,
--     embedding vector(1024)) — one passage per numbered rule, so an
--     answer can cite the exact document and line it came from. The
--     company is in every key and every foreign key, as everywhere
--     else in this schema;
--   * products.description (one plain sentence per product, written
--     below) and products.description_embedding vector(1024), filled
--     by `npm run embed` (descriptions are data; their embeddings are
--     computed by the embedding model, never by SQL);
--   * one new catalog product per company — an insulated cold
--     storage box — so find_products has a cold-storage answer to
--     find by meaning in each company;
--   * HNSW vector indexes. At this step's size (tens of passages) a
--     sequential scan is exact and fast, and EXPLAIN shows the index
--     unused; the index is created so the table is ready as documents
--     grow, and the CREATE is wrapped so a local engine that cannot
--     build it (some PGlite builds) notes the skip instead of
--     failing the migration — Neon builds it for real.
--
-- Grants for the connector role stockroom_app (least privilege):
--   SELECT on both policy tables (search_sales_policy reads them);
--   INSERT/UPDATE/DELETE on both policy tables — ONLY because
--   add_policy_document, running as this role through Hyperdrive,
--   replaces a document's previous version in one transaction
--   (delete the old passages, insert the new ones). No other tool
--   writes these tables, and no TRUNCATE is granted (RLS ignores
--   TRUNCATE). Products keep their step-06 grants: the embed script
--   fills description_embedding with the OWNER's connection, so the
--   connector role needs no new product write grant.

CREATE EXTENSION IF NOT EXISTS vector;

-- --- Policy documents and passages -------------------------------------------

CREATE TABLE policy_documents (
	org_id text NOT NULL,
	document_id text NOT NULL,
	title text NOT NULL,
	source_text text NOT NULL,
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
	org_id text NOT NULL,
	document_id text NOT NULL,
	line integer NOT NULL CHECK (line >= 1),
	content text NOT NULL,
	embedding vector(1024) NOT NULL,
	PRIMARY KEY (org_id, document_id, line),
	FOREIGN KEY (org_id, document_id)
		REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy_documents;
CREATE POLICY tenant_isolation ON policy_documents
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy_passages;
CREATE POLICY tenant_isolation ON policy_passages
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM stockroom_app;

-- HNSW index for cosine nearest neighbours (see the header note).
DO $$
BEGIN
	CREATE INDEX policy_passages_embedding_hnsw
		ON policy_passages USING hnsw (embedding vector_cosine_ops);
EXCEPTION WHEN OTHERS THEN
	RAISE NOTICE 'policy_passages HNSW index skipped on this engine: %', SQLERRM;
END
$$;

-- --- Product descriptions ------------------------------------------------------

ALTER TABLE products ADD COLUMN description text;
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

UPDATE products SET description = CASE name
	WHEN 'Basmati Rice 5kg' THEN 'Long grain basmati rice for everyday cooking, biryani and pulao meals.'
	WHEN 'Cooking Oil 3L' THEN 'Vegetable cooking oil for frying and everyday kitchen use.'
	WHEN 'Red Chilli Powder 500g' THEN 'Ground red chilli spice for adding heat and colour to cooked dishes.'
	WHEN 'Green Tea 250g' THEN 'Dried green tea leaves for brewing a light hot drink.'
	WHEN 'Desi Ghee 1kg' THEN 'Clarified butter ghee for frying, baking and traditional cooking.'
	WHEN 'Sugar 5kg' THEN 'Refined white sugar for sweetening drinks, baking and desserts.'
	ELSE 'General grocery product for retail sale.'
END;

DO $$
BEGIN
	CREATE INDEX products_description_embedding_hnsw
		ON products USING hnsw (description_embedding vector_cosine_ops);
EXCEPTION WHEN OTHERS THEN
	RAISE NOTICE 'products HNSW index skipped on this engine: %', SQLERRM;
END
$$;

-- --- The cold-storage product, one per demo company -----------------------------
-- Its category is new too; ids follow the schema's md5 pattern so the
-- same migration produces the same ids on every tenant database.

INSERT INTO categories (org_id, category_id, name)
SELECT org_id, 'cat-' || substr(md5(org_id || ':' || 'Cold Storage'), 1, 12), 'Cold Storage'
FROM (VALUES ('org-demo-a'), ('org-demo-b')) AS v(org_id)
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, name, unit_price, description)
SELECT
	org_id,
	'prod-' || substr(md5(org_id || ':' || 'Insulated Cold Storage Box'), 1, 12),
	'cat-' || substr(md5(org_id || ':' || 'Cold Storage'), 1, 12),
	'Insulated Cold Storage Box',
	4500.00,
	'Insulated refrigerated cold storage box that keeps vaccines, medicines and perishable food cold and chilled during transport and storage.'
FROM (VALUES ('org-demo-a'), ('org-demo-b')) AS v(org_id)
ON CONFLICT (org_id, product_id) DO NOTHING;
