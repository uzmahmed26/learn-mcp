import type { Client } from "pg";
import { z } from "zod";

// Production data tools (Step 06): paginated list, grouped summary, and a
// transactional create. Every function assumes the caller already wrapped the
// client in forTenant(...) — row-level security is the second guard — and
// still filters by org_id = $1 on every business-table query as the first.
// No function accepts a company/user id or raw SQL from its input.

export const ORDER_STATUSES = ["pending", "confirmed", "shipped", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const SUMMARY_GROUPINGS = ["month", "product", "customer"] as const;
export type SummaryGrouping = (typeof SUMMARY_GROUPINGS)[number];

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const listOrdersInputSchema = z.strictObject({
  dateFrom: z.string().regex(DATE_SHAPE).optional()
    .describe("Only orders on or after this date (YYYY-MM-DD)."),
  dateTo: z.string().regex(DATE_SHAPE).optional()
    .describe("Only orders on or before this date (YYYY-MM-DD)."),
  customerId: z.string().regex(ID_SHAPE).optional()
    .describe("Only orders for this customer id (from list_orders or summaries)."),
  productId: z.string().regex(ID_SHAPE).optional()
    .describe("Only orders containing this product id."),
  status: z.enum(ORDER_STATUSES).optional()
    .describe("Only orders with this status."),
  cursor: z.string().min(1).max(512).optional()
    .describe("Opaque cursor from a previous page's nextCursor. Omit for the first page."),
  limit: z.number().int().min(1).max(50).default(20)
    .describe("Page size (1-50; defaults to 20)."),
});

export const getSalesSummaryInputSchema = z.strictObject({
  groupBy: z.enum(SUMMARY_GROUPINGS).default("month")
    .describe("Totals grouped by month, product, or customer."),
  dateFrom: z.string().regex(DATE_SHAPE).optional()
    .describe("Start of the range (YYYY-MM-DD), applied to the order date."),
  dateTo: z.string().regex(DATE_SHAPE).optional()
    .describe("End of the range (YYYY-MM-DD), applied to the order date."),
  limit: z.number().int().min(1).max(50).default(12)
    .describe("Maximum grouped rows to return (1-50; defaults to 12)."),
});

const createOrderItemSchema = z.strictObject({
  productId: z.string().regex(ID_SHAPE)
    .describe("Product id in your company's catalog."),
  quantity: z.number().int().min(1).max(100000)
    .describe("Units ordered (1-100000)."),
});

export const createOrderInputSchema = z.strictObject({
  customerId: z.string().regex(ID_SHAPE)
    .describe("Customer id in your company receiving the order."),
  orderId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/).optional()
    .describe("Optional order id (unique within your company). Generated when omitted."),
  orderDate: z.string().regex(DATE_SHAPE).optional()
    .describe("Order date (YYYY-MM-DD). Defaults to today."),
  items: z.array(createOrderItemSchema).min(1).max(50)
    .describe("Order lines (1-50, one line per product)."),
});

export type ListOrdersInput = z.infer<typeof listOrdersInputSchema>;
export type GetSalesSummaryInput = z.infer<typeof getSalesSummaryInputSchema>;
export type CreateOrderInput = z.infer<typeof createOrderInputSchema>;

// Recoverable, row-free errors: messages never contain SQL, stack traces, or
// other companies' data, and "not found" is identical for a missing row and
// for a row belonging to another company (existence itself is information).
export class OrdersValidationError extends Error {}
export class CreateOrderError extends Error {}

function assertCalendarDate(value: string, field: string): void {
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new OrdersValidationError(`${field} must be a real date in YYYY-MM-DD form.`);
  }
}

function assertDateRange(dateFrom?: string, dateTo?: string): void {
  if (dateFrom) assertCalendarDate(dateFrom, "dateFrom");
  if (dateTo) assertCalendarDate(dateTo, "dateTo");
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new OrdersValidationError("dateFrom must be on or before dateTo.");
  }
}

// Appends AND <column> >= $n / <= $n clauses; values stay parameterized.
function dateClauses(
  params: unknown[],
  column: string,
  dateFrom?: string,
  dateTo?: string,
): string {
  let sql = "";
  if (dateFrom) {
    params.push(dateFrom);
    sql += ` AND ${column} >= $${params.length}::date`;
  }
  if (dateTo) {
    params.push(dateTo);
    sql += ` AND ${column} <= $${params.length}::date`;
  }
  return sql;
}

// --- Cursor pagination -----------------------------------------------------

type CursorPayload = { orderDate: string; orderId: string };

function b64urlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function b64urlDecode(value: string): string {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function decodeCursor(cursor: string): CursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(b64urlDecode(cursor));
  } catch {
    throw new OrdersValidationError("Invalid cursor. Request the first page without a cursor.");
  }
  const schema = z.object({
    orderDate: z.string().regex(DATE_SHAPE),
    orderId: z.string().min(1).max(128),
  });
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new OrdersValidationError("Invalid cursor. Request the first page without a cursor.");
  }
  assertCalendarDate(result.data.orderDate, "cursor");
  return result.data;
}

export function encodeCursor(orderDate: string, orderId: string): string {
  return b64urlEncode(JSON.stringify({ orderDate, orderId } satisfies CursorPayload));
}

// --- list_orders -----------------------------------------------------------

export type ListedOrder = {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  orderTotalDollars: number;
};

export async function listOrders(client: Client, orgId: string, input: ListOrdersInput) {
  assertDateRange(input.dateFrom, input.dateTo);
  const limit = input.limit;
  const params: unknown[] = [orgId];
  const clauses = ["o.org_id = $1"];

  const dates = dateClauses(params, "o.order_date", input.dateFrom, input.dateTo);
  if (dates) clauses.push(dates.trim().replace(/^AND /, ""));
  if (input.customerId) {
    params.push(input.customerId);
    clauses.push(`o.customer_id = $${params.length}`);
  }
  if (input.status) {
    params.push(input.status);
    clauses.push(`o.status = $${params.length}`);
  }
  if (input.productId) {
    params.push(input.productId);
    clauses.push(
      `EXISTS (SELECT 1 FROM order_items oi_f
       WHERE oi_f.org_id = o.org_id AND oi_f.order_id = o.order_id
         AND oi_f.product_id = $${params.length})`,
    );
  }
  if (input.cursor) {
    const { orderDate, orderId } = decodeCursor(input.cursor);
    params.push(orderDate, orderId);
    clauses.push(`(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length})`);
  }

  params.push(limit + 1);
  const res = await client.query<{
    order_id: string;
    order_date: string;
    status: string;
    customer_id: string;
    customer_name: string;
    city: string;
    line_count: number;
    order_total_dollars: number;
  }>(
    `SELECT
       o.order_id,
       TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
       o.status,
       o.customer_id,
       c.name AS customer_name,
       c.city,
       COUNT(oi.product_id)::INT AS line_count,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT AS order_total_dollars
     FROM orders o
     JOIN customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     LEFT JOIN order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${clauses.join("\n       AND ")}
     GROUP BY o.order_id, o.order_date, o.status, o.customer_id, c.name, c.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $${params.length}`,
    params,
  );

  const hasNextPage = res.rows.length > limit;
  const pageRows = hasNextPage ? res.rows.slice(0, limit) : res.rows;
  const orders: ListedOrder[] = pageRows.map((row) => ({
    orderId: row.order_id,
    orderDate: row.order_date,
    status: row.status,
    customerId: row.customer_id,
    customerName: row.customer_name,
    city: row.city,
    lineCount: row.line_count,
    orderTotalDollars: row.order_total_dollars,
  }));
  const last = pageRows[pageRows.length - 1];
  const pageTotalCents = pageRows.reduce(
    (sum, row) => sum + Math.round(row.order_total_dollars * 100),
    0,
  );

  return {
    orders,
    page: {
      limit,
      count: orders.length,
      hasNextPage,
      nextCursor: hasNextPage && last ? encodeCursor(last.order_date, last.order_id) : null,
    },
    summary: {
      returnedCount: orders.length,
      pageTotalDollars: Math.round(pageTotalCents) / 100,
    },
  };
}

// --- get_sales_summary -----------------------------------------------------

const SUMMARY_QUERIES: Record<SummaryGrouping, (dateSql: string, limitParam: number) => string> = {
  month: (dateSql, limitParam) => `
    SELECT
      TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS bucket,
      COUNT(DISTINCT o.order_id)::INT AS order_count,
      COALESCE(SUM(oi.quantity), 0)::INT AS units_sold,
      ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT AS revenue_dollars
    FROM orders o
    JOIN order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1 AND o.status <> 'cancelled'${dateSql}
    GROUP BY DATE_TRUNC('month', o.order_date)
    ORDER BY bucket ASC
    LIMIT $${limitParam}`,
  product: (dateSql, limitParam) => `
    SELECT
      p.product_id,
      p.sku,
      p.name AS product_name,
      SUM(oi.quantity)::INT AS units_sold,
      COUNT(DISTINCT oi.order_id)::INT AS order_count,
      ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT AS revenue_dollars
    FROM order_items oi
    JOIN orders o
      ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    JOIN products p
      ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1 AND o.status <> 'cancelled'${dateSql}
    GROUP BY p.product_id, p.sku, p.name
    ORDER BY revenue_dollars DESC, p.sku ASC
    LIMIT $${limitParam}`,
  customer: (dateSql, limitParam) => `
    SELECT
      c.customer_id,
      c.name AS customer_name,
      c.city,
      COUNT(DISTINCT o.order_id)::INT AS order_count,
      SUM(oi.quantity)::INT AS units_sold,
      ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::FLOAT AS revenue_dollars
    FROM customers c
    JOIN orders o
      ON o.org_id = c.org_id AND o.customer_id = c.customer_id
    JOIN order_items oi
      ON oi.org_id = o.org_id AND o.order_id = o.order_id
    WHERE c.org_id = $1 AND o.status <> 'cancelled'${dateSql}
    GROUP BY c.customer_id, c.name, c.city
    ORDER BY revenue_dollars DESC, c.customer_id ASC
    LIMIT $${limitParam}`,
};

export async function getSalesSummary(
  client: Client,
  orgId: string,
  input: GetSalesSummaryInput,
) {
  assertDateRange(input.dateFrom, input.dateTo);
  const params: unknown[] = [orgId];
  const dateSql = dateClauses(params, "o.order_date", input.dateFrom, input.dateTo);

  params.push(input.limit);
  const res = await client.query(SUMMARY_QUERIES[input.groupBy](dateSql, params.length), params);

  const totalsParams: unknown[] = [orgId];
  const totalsDateSql = dateClauses(totalsParams, "o.order_date", input.dateFrom, input.dateTo);
  const totalsRes = await client.query<{
    order_count: number;
    units_sold: number;
    revenue_dollars: number;
  }>(
    `SELECT
       COUNT(DISTINCT o.order_id)::INT AS order_count,
       COALESCE(SUM(oi.quantity), 0)::INT AS units_sold,
       ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::FLOAT AS revenue_dollars
     FROM orders o
     JOIN order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.status <> 'cancelled'${totalsDateSql}`,
    totalsParams,
  );
  const totals = totalsRes.rows[0] ?? { order_count: 0, units_sold: 0, revenue_dollars: 0 };

  return {
    groupBy: input.groupBy,
    dateFrom: input.dateFrom ?? null,
    dateTo: input.dateTo ?? null,
    rows: res.rows as Array<Record<string, unknown>>,
    totals: {
      orderCount: totals.order_count,
      unitsSold: totals.units_sold,
      revenueDollars: totals.revenue_dollars,
    },
  };
}

// --- create_order ----------------------------------------------------------

export async function createOrder(client: Client, orgId: string, input: CreateOrderInput) {
  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  try {
    assertCalendarDate(orderDate, "orderDate");
  } catch {
    throw new CreateOrderError("orderDate must be a real date in YYYY-MM-DD form.");
  }
  if (input.items.length < 1 || input.items.length > 50) {
    throw new CreateOrderError("items must contain between 1 and 50 lines.");
  }
  const seen = new Set<string>();
  for (const item of input.items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100000) {
      throw new CreateOrderError(`Invalid quantity for product ${item.productId}.`);
    }
    if (seen.has(item.productId)) {
      throw new CreateOrderError(`Duplicate product in items: ${item.productId}. Send one line per product.`);
    }
    seen.add(item.productId);
  }

  // Existence checks run inside the caller's forTenant transaction, so another
  // company's customer/product is indistinguishable from a missing one.
  const customerRes = await client.query<{ customer_id: string }>(
    "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = $2",
    [orgId, input.customerId],
  );
  if (customerRes.rows.length === 0) {
    throw new CreateOrderError("Customer not found. Check the customer id and try again.");
  }

  const orderId = input.orderId ?? `ord-${crypto.randomUUID()}`;
  const existingRes = await client.query<{ order_id: string }>(
    "SELECT order_id FROM orders WHERE org_id = $1 AND order_id = $2",
    [orgId, orderId],
  );
  if (existingRes.rows.length > 0) {
    throw new CreateOrderError(
      "An order with this id already exists for your company. Choose a different order id and try again.",
    );
  }

  const lines: Array<{
    productId: string;
    sku: string;
    quantity: number;
    unitPriceCents: number;
  }> = [];
  for (const item of input.items) {
    const productRes = await client.query<{
      product_id: string;
      sku: string;
      catalog_price_cents: number;
    }>(
      "SELECT product_id, sku, catalog_price_cents FROM products WHERE org_id = $1 AND product_id = $2",
      [orgId, item.productId],
    );
    const product = productRes.rows[0];
    if (!product) {
      throw new CreateOrderError(`Product not found: ${item.productId}. Check the product id and try again.`);
    }
    // Copy the current catalog price onto the line, as designed in Step 05:
    // later catalog price changes must not rewrite this order's history.
    lines.push({
      productId: product.product_id,
      sku: product.sku,
      quantity: item.quantity,
      unitPriceCents: product.catalog_price_cents,
    });
  }

  await client.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
     VALUES ($1, $2, $3, $4::date, 'pending')`,
    [orgId, orderId, input.customerId, orderDate],
  );
  for (const line of lines) {
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price_cents)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, orderId, line.productId, line.quantity, line.unitPriceCents],
    );
  }

  const totalCents = lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0);
  return {
    orderId,
    customerId: input.customerId,
    orderDate,
    status: "pending" as const,
    items: lines.map((line) => ({
      productId: line.productId,
      sku: line.sku,
      quantity: line.quantity,
      unitPriceDollars: line.unitPriceCents / 100,
    })),
    totalDollars: totalCents / 100,
  };
}
