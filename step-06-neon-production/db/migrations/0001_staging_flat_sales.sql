-- 0001_staging_flat_sales.sql
-- Staging load: a flat "spreadsheet" of a year's sales, one row per order line.
-- This table is deliberately messy. It repeats customer and product details on
-- every row, and a few rows put several products in one cell (breaking 1NF).
-- org_id is present so the same flat data can be scoped to one company/tenant.

CREATE SCHEMA IF NOT EXISTS staging;

DROP TABLE IF EXISTS staging.flat_sales;
CREATE TABLE staging.flat_sales (
  org_id text NOT NULL,
  order_line_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  product_category text NOT NULL,
  unit_price text NOT NULL,
  quantity text NOT NULL,
  PRIMARY KEY (org_id, order_line_id)
);

INSERT INTO staging.flat_sales (
  org_id, order_line_id, order_id, order_date,
  customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity
) VALUES
  -- Amina Khan appears with two cities (an update anomaly already visible).
  ('demo-stockroom', 'L001', 'O-1001', '2025-01-05', 'Amina Khan',  'amina@example.com',  'Karachi',  'Wireless Mouse',      'Accessories', '25.00', '2'),
  ('demo-stockroom', 'L002', 'O-1001', '2025-01-05', 'Amina Khan',  'amina@example.com',  'Lahore',   'USB-C Cable',         'Accessories', '9.00',  '3'),
  ('demo-stockroom', 'L003', 'O-1002', '2025-01-18', 'Bilal Ahmed', 'bilal@example.com',  'Lahore',   'Laptop Stand',        'Workspace',   '45.00', '1'),
  ('demo-stockroom', 'L004', 'O-1002', '2025-01-18', 'Bilal Ahmed', 'bilal@example.com',  'Lahore',   'Wireless Mouse',      'Accessories', '25.00', '1'),
  ('demo-stockroom', 'L005', 'O-1003', '2025-02-02', 'Sara Malik',  'sara@example.com',   'Islamabad','Notebook Set',        'Stationery',  '12.00', '5'),
  ('demo-stockroom', 'L006', 'O-1003', '2025-02-02', 'Sara Malik',  'sara@example.com',   'Islamabad','Gel Pen Pack',        'Stationery',  '6.00',  '4'),
  ('demo-stockroom', 'L007', 'O-1004', '2025-02-14', 'Amina Khan',  'amina@example.com',  'Karachi',  'Laptop Stand',        'Workspace',   '45.00', '1'),
  ('demo-stockroom', 'L008', 'O-1005', '2025-03-03', 'Usman Ali',   'usman@example.com',  'Karachi',  'Desk Lamp',           'Workspace',   '30.00', '2'),
  ('demo-stockroom', 'L009', 'O-1005', '2025-03-03', 'Usman Ali',   'usman@example.com',  'Karachi',  'Notebook Set',        'Stationery',  '12.00', '3'),
  ('demo-stockroom', 'L010', 'O-1006', '2025-03-20', 'Hira Noor',   'hira@example.com',   'Multan',   'Wireless Mouse',      'Accessories', '25.00', '2'),
  ('demo-stockroom', 'L011', 'O-1006', '2025-03-20', 'Hira Noor',   'hira@example.com',   'Multan',   'USB-C Cable',         'Accessories', '9.00',  '2'),
  ('demo-stockroom', 'L012', 'O-1007', '2025-04-07', 'Bilal Ahmed', 'bilal@example.com',  'Lahore',   'Desk Lamp',           'Workspace',   '30.00', '1'),
  ('demo-stockroom', 'L013', 'O-1008', '2025-04-22', 'Sara Malik',  'sara@example.com',   'Islamabad','Laptop Stand',        'Workspace',   '45.00', '1'),
  ('demo-stockroom', 'L014', 'O-1008', '2025-04-22', 'Sara Malik',  'sara@example.com',   'Islamabad','Gel Pen Pack',        'Stationery',  '6.00',  '2'),
  ('demo-stockroom', 'L015', 'O-1009', '2025-05-11', 'Usman Ali',   'usman@example.com',  'Karachi',  'Wireless Mouse',      'Accessories', '25.00', '1'),
  ('demo-stockroom', 'L016', 'O-1010', '2025-06-01', 'Amina Khan',  'amina@example.com',  'Karachi',  'Notebook Set',        'Stationery',  '12.00', '4'),
  ('demo-stockroom', 'L017', 'O-1011', '2025-07-09', 'Hira Noor',   'hira@example.com',   'Multan',   'Desk Lamp',           'Workspace',   '30.00', '1'),
  ('demo-stockroom', 'L018', 'O-1012', '2025-08-15', 'Bilal Ahmed', 'bilal@example.com',  'Lahore',   'Gel Pen Pack',        'Stationery',  '6.00',  '10'),
  ('demo-stockroom', 'L019', 'O-1013', '2025-09-05', 'Sara Malik',  'sara@example.com',   'Islamabad','USB-C Cable',         'Accessories', '9.00',  '5'),
  ('demo-stockroom', 'L020', 'O-1014', '2025-10-12', 'Usman Ali',   'usman@example.com',  'Karachi',  'Laptop Stand',        'Workspace',   '45.00', '2'),
  ('demo-stockroom', 'L021', 'O-1015', '2025-11-25', 'Amina Khan',  'amina@example.com',  'Karachi',  'Desk Lamp',           'Workspace',   '30.00', '1'),
  ('demo-stockroom', 'L022', 'O-1016', '2025-12-18', 'Hira Noor',   'hira@example.com',   'Multan',   'Notebook Set',        'Stationery',  '12.00', '6'),

  -- 1NF violations: several products packed into one cell on the same order line.
  ('demo-stockroom', 'L023', 'O-1017', '2025-06-20', 'Bilal Ahmed', 'bilal@example.com',  'Lahore',   'Wireless Mouse, USB-C Cable', 'Accessories, Accessories', '25.00, 9.00', '1, 2'),
  ('demo-stockroom', 'L024', 'O-1018', '2025-09-28', 'Sara Malik',  'sara@example.com',   'Islamabad','Notebook Set, Gel Pen Pack',  'Stationery, Stationery',   '12.00, 6.00', '2, 3');
