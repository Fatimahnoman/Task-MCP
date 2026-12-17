-- 0002_normalize_1nf.sql
-- Normal form: First Normal Form (1NF).
-- Rule: each cell holds one value, and there are no repeating groups.
-- Columns that break 1NF in staging.flat_sales: product_name, product_category,
-- unit_price, and quantity (rows L023 and L024 store several products as
-- comma-separated values in those cells).
-- Fix: split multi-value cells into one atomic row per order line. This
-- migration creates staging.order_lines_1nf with one product per row and keeps
-- org_id so the data remains scoped to one company. A deterministic product_id
-- is assigned so later normal forms can use a real composite key.

DROP TABLE IF EXISTS staging.order_lines_1nf;
CREATE TABLE staging.order_lines_1nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  line_no integer NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_id text NOT NULL,
  product_name text NOT NULL,
  product_category text NOT NULL,
  unit_price numeric(10,2) NOT NULL,
  quantity integer NOT NULL,
  source_line_id text NOT NULL,
  PRIMARY KEY (org_id, order_id, line_no),
  CHECK (quantity > 0),
  CHECK (unit_price >= 0)
);

INSERT INTO staging.order_lines_1nf (
  org_id, order_id, line_no, order_date,
  customer_name, customer_email, customer_city,
  product_id, product_name, product_category, unit_price, quantity,
  source_line_id
)
SELECT
  org_id,
  order_id,
  row_number() OVER (
    PARTITION BY org_id, order_id ORDER BY source_line_id, ord
  )::integer AS line_no,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_id,
  product_name,
  product_category,
  unit_price,
  quantity,
  source_line_id
FROM (
  SELECT
    s.org_id,
    s.order_id,
    s.order_date,
    s.customer_name,
    s.customer_email,
    s.customer_city,
    'P-' || lpad(dense_rank() OVER (
      PARTITION BY s.org_id ORDER BY btrim(p.product_name), btrim(p.product_category)
    )::text, 3, '0') AS product_id,
    btrim(p.product_name) AS product_name,
    btrim(p.product_category) AS product_category,
    btrim(p.unit_price)::numeric(10,2) AS unit_price,
    btrim(p.quantity)::integer AS quantity,
    s.order_line_id AS source_line_id,
    p.ord::integer AS ord
  FROM staging.flat_sales s
  CROSS JOIN LATERAL (
    SELECT
      string_to_array(s.product_name, ',') AS names,
      string_to_array(s.product_category, ',') AS categories,
      string_to_array(s.unit_price, ',') AS prices,
      string_to_array(s.quantity, ',') AS quantities
  ) AS arrays
  CROSS JOIN LATERAL unnest(
    arrays.names,
    arrays.categories,
    arrays.prices,
    arrays.quantities
  ) WITH ORDINALITY AS p(product_name, product_category, unit_price, quantity, ord)
  WHERE cardinality(arrays.names) = cardinality(arrays.categories)
    AND cardinality(arrays.names) = cardinality(arrays.prices)
    AND cardinality(arrays.names) = cardinality(arrays.quantities)
) AS atomic_rows;