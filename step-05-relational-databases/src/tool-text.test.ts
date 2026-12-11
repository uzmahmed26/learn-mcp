import { describe, expect, it } from "vitest";
import { structuredResult } from "./index";

// Regression: every successful tool result must carry its complete data in
// BOTH structuredContent (unchanged) and the text content (summary followed
// by the full result as readable JSON), so clients that only render text
// do not lose rows, members, schema details, or comparison sets.
function expectFullResultInText<T extends object>(payload: T, summary: string) {
  const result = structuredResult(payload, summary);
  expect(result.structuredContent).toBe(payload);
  expect(result.content).toHaveLength(1);
  const text = result.content[0].text;
  expect(text.startsWith(summary)).toBe(true);
  expect(text).toContain(JSON.stringify(payload, null, 2));
  return text;
}

describe("tool text content includes the complete result", () => {
  it("describe_schema: full schema JSON in text, structuredContent unchanged", () => {
    const payload = {
      tables: [
        {
          schema: "public",
          name: "orders",
          columns: [
            { name: "org_id", dataType: "text", nullable: false },
            { name: "order_id", dataType: "text", nullable: false },
          ],
          primaryKey: ["org_id", "order_id"],
          uniqueConstraints: [["org_id", "order_id"]],
          foreignKeys: [
            {
              constraintName: "orders_customer_fk",
              columns: ["org_id", "customer_id"],
              referencesTable: "customers",
              referencesColumns: ["org_id", "customer_id"],
            },
          ],
        },
      ],
      intentionalDenormalization:
        "order_items.unit_price_cents is kept intentionally alongside products.catalog_price_cents.",
    };
    const text = expectFullResultInText(payload, "Sales schema (1 tables): orders.");
    expect(text).toContain('"referencesTable": "customers"');
    expect(text).toContain('"intentionalDenormalization"');
  });

  it("list_company_members: full members JSON in text, structuredContent unchanged", () => {
    const payload = {
      members: [
        { userId: "user-1", name: "Ayesha", email: "ayesha@example.com", role: "admin" as const },
        { userId: "user-2", name: "Bilal", email: "bilal@example.com", role: "member" as const },
      ],
    };
    const text = expectFullResultInText(payload, "Your company has 2 members.");
    expect(text).toContain('"email": "ayesha@example.com"');
    expect(text).toContain('"role": "member"');
  });

  it("answer_business_question: full rows JSON in text, structuredContent unchanged", () => {
    const payload = {
      question: "monthly_revenue" as const,
      title: "Monthly revenue (excluding cancelled orders)",
      rows: [{ month: "2026-01", order_count: 3, revenue_dollars: 1234.5 }],
    };
    const text = expectFullResultInText(payload, "Monthly revenue: returned 1 row for your company.");
    expect(text).toContain('"month": "2026-01"');
    expect(text).toContain('"revenue_dollars": 1234.5');
  });

  it("compare_designs: both flatResult and normalizedResult JSON in text, structuredContent unchanged", () => {
    const payload = {
      comparison: "customer_cities" as const,
      anomalyType: "Update anomaly (3NF violation)",
      explanation: "Example explanation.",
      flatResult: [{ customer_id: "cust-001", distinct_city_count: 2 }],
      normalizedResult: [{ customer_id: "cust-001", customer_name: "Ayesha Traders", city: "Karachi" }],
    };
    const text = expectFullResultInText(payload, "Update anomaly (3NF violation): Example explanation.");
    expect(text).toContain('"flatResult"');
    expect(text).toContain('"distinct_city_count": 2');
    expect(text).toContain('"normalizedResult"');
    expect(text).toContain('"city": "Karachi"');
  });
});
