https://learn-mcp-step-06.uzmahmed26.workers.dev/mcp

# Step 06 — Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

## How the production data access fits together

### Identity comes before the tenant

Every `/mcp` request is authenticated (Better Auth OAuth), then the caller's
membership and role are re-read from D1 (`resolveIdentity`). When a removed
member or a demoted admin calls again, the next request already sees it. The
company (`orgId`) used for all Neon work comes **only** from that verified
identity — no tool input schema accepts a company, user, or org id (the strict
Zod schemas reject them, and a test proves it).

### Hyperdrive, branches, and two database roles

- **Hyperdrive** pools Postgres connections for many short-lived Worker
  requests. Without it, every request would open a fresh direct connection and
  the database would refuse new connections under load. The Worker now reads
  `env.HYPERDRIVE.connectionString`; it holds no raw connection string.
  Locally, `cf dev` bypasses Hyperdrive and uses
  `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from the shell
  environment or a git-ignored `.env` file — pointing at the **dev** branch.
- **Branches:** `step-06` is this step's production branch, created from
  `step-05`; `dev` is branched from `step-06` for local work and live tests.
  A branch is a copy-on-write clone, so experiments on `dev` never touch the
  data Step 05 is graded on, and Step 06 migrations never touch Step 05.
- **Two roles:** the **owner** role runs migrations/seeds from local scripts
  over a direct connection. The **connector** role (`step06_connector`) is
  what the Worker (via Hyperdrive) connects as. It is created **in a SQL
  migration** with `NOBYPASSRLS` — a role made in the Neon console joins
  `neon_superuser` and gets `BYPASSRLS`, which skips every policy. Its
  password is set by `scripts/migrate.mjs` from an environment variable and
  is never committed. A live test reads `rolbypassrls` for the role and fails
  if it is ever true.
- **Minimum grants** (verified against the actual tool queries): connector has
  `SELECT` on all business tables and `staging.flat_sales`, `INSERT` only on
  `orders`/`order_items` (only `create_order` writes). No `UPDATE`, `DELETE`,
  `TRUNCATE`, schema `CREATE`, and no sequence grants (this schema has no
  sequences — every key is composite `TEXT`). `USAGE` on the schemas only.

### Query caching is OFF — and why it must be

Hyperdrive enables query caching by default (60-second `max_age`). Its cache
keys on the **query text**, not on the transaction's `app.tenant_id` setting.
Company A and Company B running the identical `SELECT … LIMIT 20` would share
one cache entry, so B could be handed A's rows. The Hyperdrive config for this
step is therefore created/edited with caching disabled
(`cf hyperdrive edit <id> --caching-disabled`), and row-level security — which
the cache cannot see — does the filtering on every execution instead.

## Row-level security and `forTenant`

Every business table (`customers`, `categories`, `products`, `orders`,
`order_items`, `staging.flat_sales`) has **ENABLE + FORCE** row-level security
with one policy for all roles:

```sql
USING (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true))
```

- `USING` decides which rows a query may **see**; `WITH CHECK` decides which
  rows it may **write** (a policy without `WITH CHECK` reuses `USING` for
  writes, but a policy with `WITH CHECK (true)` would let any company write
  any row — planted bug 1 below).
- `FORCE` makes the policies apply even to the table owner, so the migration/
  seed scripts must set the tenant too (`scripts/seed-org.mjs` now reads as
  the source org and writes as the target org, in separate transactions).
- With no tenant set, `current_setting(..., true)` matches nothing: the query
  sees **zero rows** and writes are refused. It fails closed.

`forTenant(client, orgId, fn)` is the one helper every Neon-backed tool uses:
it opens a transaction, runs `set_config('app.tenant_id', $1, true)` with the
token's company as a **parameter**, runs the tool's queries, and commits (or
rolls back on error). The `true` makes the setting transaction-local, so on a
pooled connection it can never leak into the next request (book lesson 19.9) —
a session-level `SET` would outlive the request on a reused connection
(planted bug 2). Tool queries *also* keep `org_id = $1` filters as a second
guard, so the code does not rely on RLS alone.

### Closing the gaps RLS doesn't cover (book lesson 19.10)

- **Identical "not found":** `create_order` returns "Customer not found" /
  "Product not found: …" whether the row is missing or belongs to another
  company — different answers would reveal that another company's row exists.
- **Views/functions:** the connector is granted no `EXECUTE` beyond defaults,
  and no view is read by the tools; any future view must be `security_invoker`
  or it would run with its owner's rights and skip the policies.
- **TRUNCATE:** RLS does not apply to `TRUNCATE`. The connector holds no
  `TRUNCATE` privilege (asserted by test). The owner can technically truncate
  its own tables — it is script-only, never used by the Worker.
- **Logs/errors:** tool errors carry no SQL, stack traces, or row data;
  `create_order` failures return a generic recoverable message.
- **Keys:** every table already carries `org_id` in its primary key with
  composite foreign keys (Step 05), so rows cannot even reference another
  company's rows.

## The three new tools

- **`list_orders`** — filters (date range, customer, product, status) +
  cursor pagination (`(order_date, order_id)` tuple cursor, `LIMIT limit+1`),
  one page plus a count/total summary. Pages and summaries keep results inside
  the model's context instead of whole tables.
- **`get_sales_summary`** — totals by month, product, or customer using three
  fixed SQL statements (no interpolated input), excluding cancelled orders,
  reusing the Step 05 monthly/top-product/best-customer query shapes.
- **`create_order`** — strict validation (bounded items, unique products,
  sane quantities/dates), customer/product existence checked **inside** the
  tenant transaction, current catalog price copied into
  `order_items.unit_price_cents` (Step 05's intentional copy), header + lines
  inserted atomically — any failure rolls everything back.

Every Neon-backed tool (`describe_schema`, `answer_business_question`,
`compare_designs`, and the three above) runs inside `forTenant`.
`list_company_members` reads D1 (auth), not Neon, so it is outside this helper.

## Proving the data stays apart: matrix, planted bugs, and the query check

The live data matrix (`src/rls-matrix.test.ts`, against the `dev` branch)
acts as company A against every table and tool: own rows visible, the other
company's order id reads as not found, cross-tenant INSERT refused by
`WITH CHECK`, no-tenant transactions see zero rows and cannot write,
`rolbypassrls = false`, no TRUNCATE/UPDATE/DELETE privileges, and the tools
end-to-end never surface the other company's markers. It runs when
`TEST_DATABASE_URL` (connector) and `TEST_OWNER_DATABASE_URL` (owner) are set.

Planted bugs (opt-in: `STEP06_PLANT_BUGS=1 npm run test:planted-bugs`, run on
the `step-06-dev` branch, then reverted):

| Planted bug | Data matrix catches it? | What catches it |
|---|---|---|
| 1. Separate INSERT policy with `WITH CHECK (true)` | **Yes** — cross-tenant INSERT suddenly succeeds, failing the matrix refusal check | Data matrix |
| 2. Session-level `SET` outside `forTenant` (tenant leaks to next transaction on the pooled connection) | **Yes** — the no-tenant check sees rows instead of zero | Data matrix |
| 3. Tool query with no `org_id` in its `WHERE` (still inside `forTenant`) | **No** — RLS still hides the other company's rows, so the matrix passes | **`org_id` query guard** (`npm run check:queries`): records every query the tools emit and fails any business-table query without an `org_id = $1` filter |

## Testing performed locally

- `npm install` — done; patch applied.
- `npm run typecheck` — passes.
- `npm test` — vitest **85 passed, 11 skipped**; CIMD service 26 passed;
  listen-router 10 passed.
- `npm run check:queries` — passes (org_id query guard).
- Live RLS data matrix: **8 passed** (run in plain Node against `dev`).
- Planted bugs: **3 passed** — bug 1 (INSERT `WITH CHECK (true)`) and bug 2
  (session-level `SET`) are caught by the matrix; bug 3 (query with no
  `org_id` WHERE) is missed by the matrix and caught by the `org_id` query
  guard (`npm run check:queries`).

Done since then (2026-12-14, with the learner's accounts):

- D1 `learn-mcp-step-06-auth` created; its real ID is in `cloudflare.config.ts`.
  Auth migration applied with `cf d1 migrations apply <id> --dir migrations`
  after `cf auth login` (browser OAuth; the `cf` CLI keeps its own profile
  and does not reuse Wrangler's session).
- Neon branches `step-06` (production, from `step-05`) and `step-06-dev` (from
  `step-06`) exist. Migrations 005–007 applied on both branches.
- Hyperdrive config created for `step-06` production branch with caching
  **disabled**, ID in `cloudflare.config.ts`.
- Worker deployed to `learn-mcp-step-06.uzmahmed26.workers.dev`.
- Live RLS data matrix: **8 passed**.
- Planted bugs: **3 passed**.

Still to do by hand:

- Answer all 15 practice questions yourself and write answers on one line as
  `Practice: 1 B, 2 D, 3 A, …` in the `Practice:` section below.
- Write the three reflection lines in your own words (What I learned, What was
  hard and how I got past it, What I will learn next on my own).
- GitHub Desktop: commit changes, create tag `step-06-done`, push to your fork.
- Submit the hackathon form with fork URL, last step completed, and live server URL.

## Practice questions

> Answer on your own, without AI and without code open, then write them on one
> line as `Practice: 1 B, 2 D, 3 A, …` below before checking the answers in
> the README.

**1.** A Worker opens a new direct connection to Postgres on every request. Under load, the database refuses new connections. What change fits a Worker?
- A. Keep one connection in a module-level variable and reuse it for every request in every isolate
- B. Connect through Hyperdrive, which pools connections to the database for many short requests
- C. Raise the database's connection limit until the errors stop, then monitor it each week
- D. Retry each refused connection with backoff, so requests get through once the load drops

Your answer: ____

**2.** Row-level security is enabled on `orders`, but the migration role that owns the table still sees every company's rows in a test. What is missing?
- A. A `WITH CHECK` clause, which makes the policy apply to reads as well as writes
- B. An index on `org_id`, which the policy needs before it can filter any rows
- C. `FORCE ROW LEVEL SECURITY`, so the policies apply even to the table's owner
- D. A second policy for the owner role that repeats the first one word for word

Your answer: ____

**3.** A server sets the company with `SET app.tenant_id = '…'` on a pooled connection at the start of each request. Occasionally, a request sees another company's rows. Why, and what is the fix?
- A. It lasts for the session, so the next request on that connection inherits it; set it per transaction
- B. Postgres caches the setting per user, so each company must connect with its own database user
- C. The setting is read before the query runs, so the query must also filter on `org_id` by hand
- D. Hyperdrive runs requests in parallel on a single connection, so the setting must be locked first

Your answer: ____

**4.** A `list_orders` tool returns up to 5,000 rows at once. Claude truncates its answers and loses track of the user's question. Which change fits the model best?
- A. Return all rows, but as CSV text instead of JSON, so the same data takes fewer characters
- B. Return the first 5,000 rows, and the rest only when the user explicitly asks for everything
- C. Keep the 5,000 rows, but add a `fields` input so the model can drop columns it doesn't need
- D. Return a page of rows with a cursor and a short summary, with filters to narrow the request

Your answer: ____

**5.** A `create_order` tool inserts an order and then its order lines. If a line fails, the order header stays in the database with no lines. What should the tool do?
- A. Insert the lines first and the header last, so that a failure leaves no header behind
- B. Run the header and lines in one transaction, so they all succeed or none are saved
- C. Delete orphaned headers with a nightly job that finds orders with no lines
- D. Catch the line error, then delete the header in the same handler before returning the error

Your answer: ____

**6.** The bootcamp has learners work on their local clone, where `cf`, the `.dev.vars` file and their Cloudflare login live. In a Claude project, how does a thread work on that folder?
- A. It runs as a Claude Code session on the learner's computer, through Remote Control
- B. It clones the folder into a cloud container, then copies the edits back at the end
- C. It reads the folder through the project's Context tab, which keeps it up to date
- D. It runs in the cloud and asks the learner to paste each command's output into it

Your answer: ____

**7.** A developer connects a Neon MCP server to Claude Code at user scope, with the project owner's connection string, so it works in every repository. What is the better setup for this bootcamp?
- A. User scope is right, because one server for every repository is simplest to keep up
- B. Keep user scope, but tell the agent in each prompt which branch it is allowed to touch
- C. Keep user scope, but give the server a read-only role on the project's main branch
- D. Project scope, with a credential for this step's branch only, asking before writes

Your answer: ____

**8.** Hyperdrive's query caching is on. Company A and company B run the identical query text, `SELECT * FROM orders LIMIT 20`, and B sometimes sees A's orders. What is the cause and fix?
- A. Row-level security is skipped for cached queries; add `WHERE org_id` to every query instead
- B. Hyperdrive caches connections per company; give each company its own connection string
- C. The cache keys on the query text, not the company in the transaction; turn caching off
- D. The query has no `ORDER BY`, so rows come back in a random order each time; add one to fix it

Your answer: ____

**9.** A team wants evidence that row-level security protects every table, including ones added later. Which test design gives it?
- A. A test that reads one order as its own company and checks the row comes back correctly
- B. A code review checklist item asking reviewers to look for `org_id` in every new query
- C. A data matrix that tries every table and route as another company, with planted bugs
- D. A log check that searches production logs each week for any row with two companies

Your answer: ____

**10.** A `get_order` tool returns "Order not found" for a missing order and "You don't have access" for another company's order. Why is this a leak, and what is the fix?
- A. It isn't a leak, because the user still can't read the order's contents in either case
- B. It reveals that another company's order exists; return the same "not found" for both
- C. It is a leak only if the message names the other company; keep both, and log each access denial
- D. The tool should throw an exception for both cases, so the client shows a generic error

Your answer: ____

**11.** A team adds a separate `INSERT` policy on `orders` with `WITH CHECK (true)`, because "inserts don't need filtering". A tool then inserts an order for another company, and it succeeds. What is the fix?
- A. Make the INSERT policy's `WITH CHECK` compare `org_id` with the company set for the transaction
- B. Add a second `USING` clause to the `SELECT` policy, so the inserted row can't be read back afterwards
- C. Rely on the tool to set `org_id` from the token, as policies are only meant to filter what is read
- D. Revoke `INSERT` from the connector role and have the Worker write orders through the owner role

Your answer: ____

**12.** A background script opens a new connection and forgets to call `set_config` before querying `orders`. The policy compares `org_id` with `current_setting('app.tenant_id', true)`. What happens?
- A. The query sees every company's rows, as a missing setting means the policy doesn't apply to it
- B. The query uses whichever company was last set on that pooled connection, so it may see another company's rows
- C. The query fails with an error each time, as `current_setting` throws when the setting doesn't exist
- D. No company is set, so the comparison is never true: the query sees no rows, and any write is refused

Your answer: ____

**13.** A teammate adds a view, `sales_by_customer`, created by the owner role, and the connector reads it. A user sees totals for every company. What went wrong?
- A. The view needs its own `WHERE org_id = ...` filter added by each tool, as views can't have policies
- B. The connector role needs `SELECT` on the view only, not on the tables, so the policies can't be skipped
- C. Hyperdrive cached one company's totals and served them to the others, so caching must be turned off
- D. By default a view runs with its owner's rights, skipping the policies, so use `security_invoker` views

Your answer: ____

**14.** A learner wants to try a migration that drops and rebuilds a column, without risking the data their deployed step uses. What does Neon offer for this?
- A. A read replica of the production branch, where migrations can run without touching the main data
- B. A new branch from the step's branch: an instant copy-on-write copy to try the migration out on
- C. A database dump to their laptop, restored into a local Postgres that matches Neon's version
- D. A transaction around the migration on the production branch, rolled back if anything looks wrong

Your answer: ____

**15.** To save time, the Worker connects with the owner role that runs migrations, with `FORCE ROW LEVEL SECURITY` on every table. What does a separate connector role add?
- A. Nothing: forced row-level security already applies to the owner, so the two roles are protected the same way
- B. Faster queries, as Postgres skips its policy checks for roles that have no right to change the schema
- C. The connector can't change the schema and has no `BYPASSRLS` or `TRUNCATE`, so it can't undo the guard
- D. Separate billing in Neon, so the team can see how much of its usage comes from the Worker's queries

Your answer: ____

Practice:
Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C

## Reflection

What I learned: I learned how to build a production-ready MCP server using Neon, Cloudflare Hyperdrive, database transactions, and Row-Level Security.

What was hard and how I overcame it: Setting up database branches, authentication, and RLS was challenging. I overcame these challenges by testing carefully, debugging errors, and using Claude Code for guidance.

What I will learn next: I will learn more about multi-tenant MCP servers, advanced database security, and building AI-powered applications.
