-- Migration 005: Least-privilege connector role for the Worker.
-- Created by SQL (never in the Neon console/API): console-created roles join
-- neon_superuser and inherit BYPASSRLS, which would skip every RLS policy.
-- The role password is NOT in this file: scripts/migrate.mjs sets it from the
-- STEP06_CONNECTOR_PASSWORD environment variable after this migration runs.
-- Grants are the minimum the tools need (verified against src/sales.ts and
-- src/orders.ts): reads everywhere they query, INSERT only where
-- create_order writes. No UPDATE, DELETE, TRUNCATE, schema CREATE, and no
-- sequences exist in this schema, so no sequence privileges are granted.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step06_connector') THEN
    CREATE ROLE step06_connector WITH LOGIN NOBYPASSRLS;
  END IF;
END
$$;

ALTER ROLE step06_connector WITH LOGIN NOBYPASSRLS;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM step06_connector;
REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM step06_connector;
REVOKE CREATE ON SCHEMA public FROM step06_connector;
REVOKE CREATE ON SCHEMA staging FROM step06_connector;

GRANT USAGE ON SCHEMA public TO step06_connector;
GRANT USAGE ON SCHEMA staging TO step06_connector;

-- Read-only reference/catalog data: every read tool queries these.
GRANT SELECT ON customers TO step06_connector;
GRANT SELECT ON categories TO step06_connector;
GRANT SELECT ON products TO step06_connector;

-- Orders: reads for list/summary/questions, INSERT only for create_order.
GRANT SELECT, INSERT ON orders TO step06_connector;
GRANT SELECT, INSERT ON order_items TO step06_connector;

-- Staging flat table: read only by compare_designs.
GRANT SELECT ON staging.flat_sales TO step06_connector;

-- Row-level security does not apply to TRUNCATE, so the connector must never
-- hold it. TRUNCATE is a separate privilege and is intentionally not granted
-- above; revoke defensively in case defaults ever change.
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM step06_connector;
REVOKE TRUNCATE ON staging.flat_sales FROM step06_connector;
