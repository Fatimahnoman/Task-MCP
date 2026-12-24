import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool, createFixture, errorText } from "./helpers";
import {
  DEMO_ORG_ID,
  setupTestDatabase,
  teardownTestDatabase,
  type TestDb,
} from "./db-helpers";

const testDatabaseUrl = (env as { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL;
const hasTestDb = typeof testDatabaseUrl === "string" && testDatabaseUrl.length > 0;
const hasRealDb = typeof env.DATABASE_URL === "string" && env.DATABASE_URL.length > 0;

let db: TestDb | undefined;

describe("Workers-runtime real DB connection check (production tools)", () => {
  beforeAll(async () => {
    if (!hasTestDb) return;
    // Apply migrations to the disposable test database only. Keep it open for
    // the tool calls, then clean up in afterAll.
    db = await setupTestDatabase({
      testUrl: testDatabaseUrl,
      // Workers config binds DATABASE_URL from TEST_DATABASE_URL only (never
      // dev), so there is no separate dev URL to compare against.
      databaseUrl: undefined,
    });
  }, 60_000);

  afterAll(async () => {
    if (db) await teardownTestDatabase(db);
  });

  it.skipIf(!hasRealDb || !hasTestDb)(
    "runs the read and write tools against real data, scoped to one company",
    async () => {
      // The demo company is the one the migrations seed.
      const fixture = await createFixture({ role: "member", orgId: DEMO_ORG_ID, label: "db-runtime" });

      const schema = await callTool("describe_schema", {}, fixture.token);
      expect(schema.result?.isError).not.toBe(true);
      const cols = (schema.result?.structuredContent?.columns ?? []) as Array<Record<string, unknown>>;
      expect(cols.length).toBeGreaterThan(0);

      const answer = await callTool(
        "answer_business_question",
        { question: "monthly_revenue" },
        fixture.token
      );
      expect(answer.result?.isError).not.toBe(true);
      const rows = (answer.result?.structuredContent?.rows ?? []) as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(0);

      const compare = await callTool("compare_designs", { question: "total_revenue" }, fixture.token);
      expect(compare.result?.isError).not.toBe(true);
      const normalized = (compare.result?.structuredContent?.normalized ?? []) as Array<Record<string, unknown>>;
      expect(normalized.length).toBeGreaterThan(0);

      const listed = await callTool("list_orders", { limit: 5 }, fixture.token);
      expect(listed.result?.isError).not.toBe(true);
      const orders = (listed.result?.structuredContent?.orders ?? []) as Array<Record<string, unknown>>;
      expect(orders.length).toBeGreaterThan(0);
      expect(orders.length).toBeLessThanOrEqual(5);
      const customerId = String(orders[0]?.customer_id ?? "");
      expect(customerId).not.toBe("");

      const summary = await callTool(
        "get_sales_summary",
        { groupBy: "product", limit: 5 },
        fixture.token
      );
      expect(summary.result?.isError).not.toBe(true);
      const productRows = (summary.result?.structuredContent?.rows ?? []) as Array<Record<string, unknown>>;
      expect(productRows.length).toBeGreaterThan(0);
      const productId = String(productRows[0]?.product_id ?? "");
      expect(productId).not.toBe("");

      const created = await callTool(
        "create_order",
        {
          customerId,
          orderDate: new Date().toISOString().slice(0, 10),
          items: [{ productId, quantity: 1 }],
        },
        fixture.token
      );
      expect(created.result?.isError).not.toBe(true);
      const order = created.result?.structuredContent?.order as
        | { order_id?: string; order_total?: string }
        | undefined;
      expect(order?.order_id).toBeTypeOf("string");
      expect(order?.order_total).toBeTypeOf("string");

      // The new order is the newest, so it is on the first page of a fresh list.
      const after = await callTool("list_orders", { customerId, limit: 50 }, fixture.token);
      const afterRows = (after.result?.structuredContent?.orders ?? []) as Array<Record<string, unknown>>;
      expect(afterRows.map((row) => row.order_id)).toContain(order?.order_id);

      // Another company sees no orders and cannot create one against the demo
      // company's customer: the tool reports the same "not found" either way.
      const other = await createFixture({ role: "member", label: "db-runtime-other" });
      const otherList = await callTool("list_orders", { limit: 5 }, other.token);
      expect(otherList.result?.isError).not.toBe(true);
      expect(((otherList.result?.structuredContent?.orders ?? []) as unknown[]).length).toBe(0);

      const otherCreate = await callTool(
        "create_order",
        {
          customerId,
          orderDate: new Date().toISOString().slice(0, 10),
          items: [{ productId, quantity: 1 }],
        },
        other.token
      );
      expect(otherCreate.result?.isError).toBe(true);
      expect(errorText(otherCreate)).toContain("Customer not found.");

      // sanity: no DB error text leaked
      for (const text of [errorText(schema), errorText(answer), errorText(compare)]) {
        expect(text).not.toContain("postgres://");
        expect(text).not.toContain("ECONNREFUSED");
      }
    },
    60_000
  );
});
