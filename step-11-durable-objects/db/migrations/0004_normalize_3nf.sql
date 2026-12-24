-- 0004_normalize_3nf.sql
-- Normal form: Third Normal Form (3NF).
-- Rule: no non-key column depends on another non-key column; every fact depends
-- on the key, the whole key, and nothing but the key.
-- Column that breaks 3NF in the 2NF products table: category_name. The category
-- is a fact about a category (a non-key concept), not a fact about the product
-- key. Storing it on every product row repeats it and creates update anomalies
-- (renaming a category means updating many product rows).
-- Fix: extract categories (org_id, category_id, name) and replace
-- products.category_name with products.category_id, with a foreign key that
-- includes org_id so no row can point at another company's category.
-- Deliberate 3NF exception (kept on purpose): order_items.unit_price is copied
-- from the product price at sale time. It depends on the product/catalog in
-- meaning, but we keep it because the sale price must not change when the
-- catalog price changes later.

CREATE TABLE categories (
  org_id text NOT NULL,
  category_id text NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

INSERT INTO categories (org_id, category_id, name)
SELECT
  org_id,
  'CAT-' || lpad(dense_rank() OVER (PARTITION BY org_id ORDER BY category_name)::text, 3, '0') AS category_id,
  category_name
FROM (
  SELECT DISTINCT org_id, category_name
  FROM products
) AS distinct_categories;

ALTER TABLE products ADD COLUMN category_id text;

UPDATE products p
SET category_id = c.category_id
FROM categories c
WHERE c.org_id = p.org_id
  AND c.name = p.category_name;

ALTER TABLE products ALTER COLUMN category_id SET NOT NULL;
ALTER TABLE products DROP COLUMN category_name;
ALTER TABLE products
  ADD CONSTRAINT products_category_fk
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id);
