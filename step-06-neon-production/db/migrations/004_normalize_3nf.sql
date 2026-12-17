-- Migration 004: Third Normal Form (3NF) with tenant-scoped composite keys.
-- Rule: No non-key column may depend on another non-key column:
--   - In orders_2nf: customer_name, customer_email, customer_city depend on customer_id -> customers.
--   - In products_2nf: category_department depends on category_name -> categories.
-- Every table carries org_id in its primary key and composite foreign keys so no
-- company can ever link to another company's rows.
-- order_items.unit_price_cents is kept on purpose as the historical sale price.

CREATE TABLE IF NOT EXISTS customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email TEXT NOT NULL CHECK (length(trim(email)) > 0),
  city TEXT NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  department TEXT NOT NULL CHECK (length(trim(department)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL CHECK (length(trim(sku)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  catalog_price_cents INTEGER NOT NULL CHECK (catalog_price_cents > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'shipped', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id) ON DELETE RESTRICT
);

INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM orders_2nf
ORDER BY org_id, customer_id, order_date DESC, order_id DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO categories (org_id, category_id, name, department)
SELECT DISTINCT ON (org_id, category_name)
  org_id,
  'cat-' || LOWER(REGEXP_REPLACE(category_name, '[^a-zA-Z0-9]+', '-', 'g')) AS category_id,
  category_name,
  category_department
FROM products_2nf
ORDER BY org_id, category_name
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price_cents)
SELECT
  p.org_id,
  p.product_id,
  'cat-' || LOWER(REGEXP_REPLACE(p.category_name, '[^a-zA-Z0-9]+', '-', 'g')) AS category_id,
  p.sku,
  p.product_name,
  p.catalog_price_cents
FROM products_2nf p
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
SELECT
  org_id,
  order_id,
  customer_id,
  order_date,
  order_status
FROM orders_2nf
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price_cents)
SELECT
  org_id,
  order_id,
  product_id,
  quantity,
  unit_price_cents
FROM order_items_2nf
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;

-- Demonstrate that 3NF solves the insert anomaly: a new category and catalog
-- product can exist cleanly with zero orders.
INSERT INTO categories (org_id, category_id, name, department)
VALUES ('demo-org', 'cat-safety-gear', 'Safety Gear', 'Warehouse & PPE')
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price_cents)
VALUES ('demo-org', 'prod-999', 'cat-safety-gear', 'SKU-999', 'Steel-Toe Safety Boots', 6500)
ON CONFLICT (org_id, product_id) DO NOTHING;

-- Keep staging.flat_sales for compare_designs; remove intermediate 1NF/2NF tables.
DROP TABLE IF EXISTS order_items_2nf;
DROP TABLE IF EXISTS products_2nf;
DROP TABLE IF EXISTS orders_2nf;
DROP TABLE IF EXISTS sales_1nf_lines;
