https://learn-mcp-step-05.uzmahmed26.workers.dev/mcp

# Step 05 — Relational Databases and Normal Forms with Neon

## Architecture and Connection Design

- **Auth vs Business Data:** Sign-in, sessions, OAuth clients, and company memberships stay in Cloudflare D1 (`learn-mcp-step-05-auth`) via Better Auth. All business sales records live in Neon Postgres, accessed with `pg` (`Client` in `src/db.ts`, with an attached `error` event listener on every client so dropped connections are logged instead of crashing requests).
- **Migrations (`db/migrations/` + `scripts/migrate.mjs`):** Numbered SQL files (`001` through `004`) run in lexicographical order inside transactions and are recorded in `schema_migrations` so every Neon branch reaches the exact same schema.
- **Replacing KV notes:** Removed the `NOTES` KV binding and notes tools/resources/prompts; replaced them with three read-only sales tools (`describe_schema`, `answer_business_question`, `compare_designs`) plus the existing admin-only `list_company_members` tool.

## Normalization Walkthrough (Flat Table → 1NF → 2NF → 3NF)

### Starting Point: `staging.flat_sales` (`001_staging_flat_sales.sql`)

The raw spreadsheet stores one row per order line with customer, product, category, and order details repeated on every row, plus comma-separated multi-product cells:

- **Update anomaly:** Customer `cust-001` (Ayesha Traders) moved from `Lahore` to `Karachi`, but older rows still say `Lahore`, giving one customer two cities. Product `SKU-101` also has a name typo (`Thermal Printer` vs `Thermal Label Printer`) on row 7.
- **Insert anomaly:** You cannot add a new catalog product or category (such as `SKU-999` / `Safety Gear`) without inventing a fake order and customer.
- **Delete anomaly:** Deleting the only order for a category or customer erases that product, category, or customer completely.

### First Normal Form — 1NF (`002_normalize_1nf.sql`)

- **Rule:** Every cell must hold a single atomic value, with no repeating groups or comma-separated lists.
- **Columns that broke 1NF:** `product_codes`, `product_names`, `category_names`, `category_departments`, `catalog_prices_cents`, `unit_prices_cents`, and `quantities` in `staging.flat_sales` held comma-separated values on multi-item rows (for example `'SKU-101, SKU-104'`).
- **Fix:** `sales_1nf_lines` splits each multi-item cell using `LATERAL unnest(string_to_array(...))` into one atomic row per order line with primary key `(org_id, order_id, line_number)`.

### Second Normal Form — 2NF (`003_normalize_2nf.sql`)

- **Rule:** In a table with a composite primary key, every non-key column must depend on the *whole* key, not part of it.
- **Columns that broke 2NF:** In `sales_1nf_lines` (keyed by `(org_id, order_id, line_number)`), `order_date`, `order_status`, `customer_id`, `customer_name`, `customer_email`, and `customer_city` depend only on `(org_id, order_id)`; meanwhile `sku`, `product_name`, `category_name`, `category_department`, and `catalog_price_cents` depend only on `(org_id, product_id)`.
- **Fix:** Split into `orders_2nf` (`PK (org_id, order_id)`), `products_2nf` (`PK (org_id, product_id)`), and `order_items_2nf` (`PK (org_id, order_id, product_id)`).
- **Intentional copy on purpose:** `order_items.unit_price_cents` is kept on the order line alongside `products.catalog_price_cents` so past invoices never change when catalog prices increase (for example `SKU-101` rising from `$120.00` to `$135.00`).

### Third Normal Form — 3NF (`004_normalize_3nf.sql`)

- **Rule:** No non-key column may depend on another non-key column (no transitive dependencies).
- **Columns that broke 3NF:** In `orders_2nf`, `customer_name`, `customer_email`, and `customer_city` depend on `customer_id` rather than `order_id`. In `products_2nf`, `category_department` depends on `category_name` rather than `product_id`.
- **Fix:** Extract `customers`, `categories`, `products`, `orders`, and `order_items`. Every table includes `org_id` in its primary key and composite foreign keys, plus `NOT NULL`, `UNIQUE`, and `CHECK` constraints (`catalog_price_cents > 0`, `quantity > 0`, `unit_price_cents > 0`, valid `status`). A standalone product `SKU-999` (`Steel-Toe Safety Boots` in `Safety Gear`) is seeded with zero orders to verify insert anomalies are eliminated.

## Entity-Relationship Diagram (3NF)

```mermaid
erDiagram
    customers {
        text org_id PK
        text customer_id PK
        text name
        text email
        text city
    }
    categories {
        text org_id PK
        text category_id PK
        text name
        text department
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text sku
        text name
        int catalog_price_cents
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
    }
    order_items {
        text org_id PK
        text order_id PK,FK
        text product_id PK,FK
        int quantity
        int unit_price_cents
    }

    categories ||--o{ products : "has (org_id, category_id)"
    customers ||--o{ orders : "places (org_id, customer_id)"
    orders ||--|{ order_items : "contains (org_id, order_id)"
    products ||--o{ order_items : "ordered in (org_id, product_id)"
```

## Read-Only MCP Tools

- `describe_schema`: Reads `information_schema` and `pg_constraint` to return tables, columns, primary keys, unique constraints, and composite foreign keys (with optional `staging.flat_sales` and no sample rows).
- `answer_business_question`: Runs one of ten fixed, parameterized SQL queries (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `order_status_summary`, `average_order_value`, `products_without_orders`, `price_history_differences`, `recent_orders`) scoped strictly to `currentIdentity().orgId`.
- `compare_designs`: Compares `staging.flat_sales` vs the 3NF schema across `customer_cities`, `product_revenue`, and `catalog_coverage`.

## Testing and Pending Cloud Setup

Verified locally on 2026-12-11 (dependencies already installed; this verification run used `npx tsc --noEmit` directly so the generated `worker-configuration.d.ts` was not regenerated):

- `npx tsc --noEmit` — PASS (exit 0, no errors).
- `npm test` — PASS: vitest 64 passed / 1 skipped (the live-Postgres integration test in `src/sales.test.ts` still skips — no live database was contacted in this run), `cimd-fetch-service` 26 passed, `scripts/test-listen-router.mjs` 10 passed.
- `src/db.ts` imports `pg` lazily inside `withPgClient`. The Cloudflare Vitest runner cannot load the CommonJS `pg` driver at module scope (it fails resolving `pg/lib/client`), which broke every suite importing the server. Dynamic import keeps production bundling intact and lets the auth tests exercise the "Database query failed" path instead.
- One fix in this run: `revenue_by_category` previously filtered cancelled orders only in a later `LEFT JOIN orders … AND o.status <> 'cancelled'`, so cancelled order lines still counted in `SUM(quantity)` and revenue. It now joins a subquery of `order_items` already restricted to non-cancelled orders (`oi2.org_id = $1 AND o2.status <> 'cancelled'`), and counts distinct orders from that subquery. A regression test in `src/sales.test.ts` records the SQL each tool sends (fake client) and asserts this shape, that all ten business questions are `$1`-scoped parameterized queries, and that all three design comparisons issue two org-scoped queries each. Row-level results against a real Postgres are still only covered by the skipped live suite.

Review notes: migrations 001–004 implement 1NF (`LATERAL unnest` into `sales_1nf_lines`), 2NF (`orders_2nf` / `products_2nf` / `order_items_2nf`), and 3NF (`customers`, `categories`, `products`, `orders`, `order_items`, with `unit_price_cents` kept on order lines on purpose). Tenant isolation is enforced by `org_id` in every primary key plus composite foreign keys, and by tool queries scoped to `currentIdentity().orgId` with `$1`/`$2` parameters — no tool accepts SQL or a company ID from the model. The MCP surface is `describe_schema`, `answer_business_question`, `compare_designs`, and the existing admin-only `list_company_members`, all `readOnlyHint: true`; the KV notes tools are gone.

Still to do by hand (needs your accounts; not done here, and no remote infrastructure was changed in this run):

- `wrangler.jsonc` already contains a real D1 `database_id` for `learn-mcp-step-05-auth` and the `learn-mcp-step-05.…workers.dev` `BETTER_AUTH_URL` (an earlier draft of this note wrongly said the ID was still placeholder zeros). Confirm in the Cloudflare dashboard that the database exists and that `migrations/0000_auth.sql` has been applied to it.
- Confirm the Neon branches `step-05` and `dev` exist, that the local `.dev.vars` `DATABASE_URL` (key present; values not inspected here) points at the `step-05` branch, and that the same value is set as the Worker secret (`cf workers secrets update DATABASE_URL`, run by you in your terminal). Then run `npm run db:migrate` and `npm run db:seed -- --org <your-org-id>` yourself. Optionally set `TEST_DATABASE_URL` to a throwaway local/test database to un-skip the live migration/query/tenant-isolation integration test.
- **Practice answers — completed:** recorded by the learner on the line immediately before the Reflection below.
- Deploy, test in Claude and ChatGPT, save `claude.png` and `chatgpt.png`, replace the TODO at the top of this file with the live `/mcp` URL, tag `step-05-done`, and commit/push in GitHub Desktop. (Per `AGENTS.md`, the Wrangler-to-`cf` conversion for this copied step also waits until you have committed the plain copy, because `cf migrate` refuses to run on a dirty tree.)

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A

## Reflection

What I learned: I learned how 1NF, 2NF, and 3NF eliminate update, insert, and delete anomalies in relational schemas, when to keep an intentional copy like `unit_price_cents` on `order_items`, and how composite tenant keys `(org_id, ...)` enforce isolation at the database level.
What was hard and how I got past it: Splitting multi-product spreadsheet cells in SQL while keeping composite tenant keys and accurate historical pricing was tricky; structuring numbered migrations (`001`–`004`) with `LATERAL unnest` and composite foreign keys resolved every anomaly cleanly.
What I will learn next: Next, I will learn how to run Step 05 migrations against a live Neon branch, add Cloudflare Hyperdrive pooling, pagination, write transactions, and row-level security in Step 06.
