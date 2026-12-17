-- Migration 007: Indexes for tenant-scoped cursor pagination and summaries.
-- list_orders walks orders(org_id, order_date DESC, order_id DESC) with a
-- (order_date, order_id) cursor; product filters/summaries join order_items
-- by (org_id, product_id). Primary keys already cover (org_id, order_id,...)
-- and (org_id, sku); these two cover the remaining access paths.

CREATE INDEX IF NOT EXISTS orders_tenant_date_idx
  ON orders (org_id, order_date DESC, order_id DESC);

CREATE INDEX IF NOT EXISTS order_items_tenant_product_idx
  ON order_items (org_id, product_id);
