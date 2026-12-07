-- 0003_normalize_2nf.sql
-- Normal form: Second Normal Form (2NF).
-- Rule: in a table with a composite key, every non-key column must depend on
-- the whole key, not just part of it.
-- Columns that break 2NF in staging.order_lines_1nf (PK: org_id, order_id, line_no):
--   - order_date, customer_name, customer_email, customer_city depend on
--     (org_id, order_id) only (the order), not on line_no.
--   - product_name, product_category depend on (org_id, product_id) only (the
--     product), not on the whole line key.
-- Fix: split order-level facts into orders/customers, product facts into
-- products, and keep only whole-key line facts in order_items
-- (org_id, order_id, product_id, quantity, unit_price). unit_price stays on
-- order_items as a deliberate sale-price copy (it will be explained as the
-- on-purpose 3NF exception). product_category is still stored on products here
-- and is resolved in 3NF.

DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS products;
DROP TABLE IF EXISTS categories;
DROP TABLE IF EXISTS customers;

CREATE TABLE customers (
  org_id text NOT NULL,
  customer_id text NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id text NOT NULL,
  product_id text NOT NULL,
  name text NOT NULL,
  category_name text NOT NULL,
  catalog_price numeric(10,2) NOT NULL,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  CHECK (catalog_price >= 0)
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
  quantity integer NOT NULL,
  unit_price numeric(10,2) NOT NULL,
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  CHECK (quantity > 0),
  CHECK (unit_price >= 0)
);

-- One customer row per (org_id, customer_email). If the flat data has conflicting cities
-- (the update anomaly), pick the city from the customer's most recent order.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id,
  'C-' || lpad(dense_rank() OVER (PARTITION BY org_id ORDER BY customer_email)::text, 3, '0') AS customer_id,
  customer_name,
  customer_email,
  customer_city
FROM staging.order_lines_1nf
ORDER BY org_id, customer_email, order_date DESC, order_id DESC, line_no DESC;

-- One product row per (org_id, product_id). category_name still depends on the
-- category (a non-key fact) rather than on product_id alone in meaning - this is
-- the 3NF violation fixed next.
INSERT INTO products (org_id, product_id, name, category_name, catalog_price)
SELECT DISTINCT ON (org_id, product_id)
  org_id,
  product_id,
  product_name,
  product_category,
  unit_price AS catalog_price
FROM staging.order_lines_1nf
ORDER BY org_id, product_id, order_date DESC, order_id DESC, line_no DESC;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT
  l.org_id,
  l.order_id,
  c.customer_id,
  l.order_date
FROM staging.order_lines_1nf l
JOIN customers c
  ON c.org_id = l.org_id
 AND c.email = l.customer_email;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  org_id,
  order_id,
  product_id,
  quantity,
  unit_price
FROM staging.order_lines_1nf;
