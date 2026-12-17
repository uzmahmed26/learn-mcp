-- Migration 002: First Normal Form (1NF).
-- Rule: Every cell holds one atomic value, with no repeating groups or
-- comma-separated lists (product_codes, product_names, quantities, etc.).
-- Splits multi-product cells from staging.flat_sales into atomic line rows.

CREATE TABLE IF NOT EXISTS sales_1nf_lines (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_department TEXT NOT NULL,
  catalog_price_cents INTEGER NOT NULL CHECK (catalog_price_cents > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, line_number)
);

INSERT INTO sales_1nf_lines (
  org_id,
  order_id,
  line_number,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_email,
  customer_city,
  product_id,
  sku,
  product_name,
  category_name,
  category_department,
  catalog_price_cents,
  unit_price_cents,
  quantity
)
SELECT
  f.org_id,
  f.order_id,
  ROW_NUMBER() OVER (PARTITION BY f.org_id, f.order_id ORDER BY f.row_id, item.ordinality) AS line_number,
  f.order_date,
  f.order_status,
  f.customer_id,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  'prod-' || LOWER(REPLACE(TRIM(item.sku), 'SKU-', '')) AS product_id,
  TRIM(item.sku) AS sku,
  TRIM(item.product_name) AS product_name,
  TRIM(item.category_name) AS category_name,
  TRIM(item.category_department) AS category_department,
  TRIM(item.catalog_price_cents)::INTEGER AS catalog_price_cents,
  TRIM(item.unit_price_cents)::INTEGER AS unit_price_cents,
  TRIM(item.quantity)::INTEGER AS quantity
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_codes, ', '),
  string_to_array(f.product_names, ', '),
  string_to_array(f.category_names, ', '),
  string_to_array(f.category_departments, ', '),
  string_to_array(f.catalog_prices_cents, ', '),
  string_to_array(f.unit_prices_cents, ', '),
  string_to_array(f.quantities, ', ')
) WITH ORDINALITY AS item(
  sku,
  product_name,
  category_name,
  category_department,
  catalog_price_cents,
  unit_price_cents,
  quantity,
  ordinality
)
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
