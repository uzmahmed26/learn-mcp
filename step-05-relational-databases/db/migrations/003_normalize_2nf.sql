-- Migration 003: Second Normal Form (2NF).
-- Rule: With composite key (org_id, order_id, line_number), every non-key column
-- must depend on the whole key, not part of it.
--   - order_date, order_status, customer_* depend only on (org_id, order_id).
--   - sku, product_name, category_*, catalog_price_cents depend only on (org_id, product_id).
--   - unit_price_cents is kept on order_items_2nf ON PURPOSE so historical order
--     totals stay accurate even after a product's catalog price changes.

CREATE TABLE IF NOT EXISTS orders_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS products_2nf (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_department TEXT NOT NULL,
  catalog_price_cents INTEGER NOT NULL CHECK (catalog_price_cents > 0),
  PRIMARY KEY (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS order_items_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders_2nf (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products_2nf (org_id, product_id) ON DELETE RESTRICT
);

INSERT INTO orders_2nf (
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM sales_1nf_lines
ORDER BY org_id, order_id, order_date DESC, line_number DESC
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO products_2nf (
  org_id,
  product_id,
  sku,
  product_name,
  category_name,
  category_department,
  catalog_price_cents
)
SELECT DISTINCT ON (org_id, product_id)
  org_id,
  product_id,
  sku,
  product_name,
  category_name,
  category_department,
  catalog_price_cents
FROM sales_1nf_lines
ORDER BY org_id, product_id, order_date DESC, line_number DESC
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO order_items_2nf (
  org_id,
  order_id,
  product_id,
  quantity,
  unit_price_cents
)
SELECT
  org_id,
  order_id,
  product_id,
  SUM(quantity)::INTEGER AS quantity,
  MAX(unit_price_cents)::INTEGER AS unit_price_cents
FROM sales_1nf_lines
GROUP BY org_id, order_id, product_id
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
