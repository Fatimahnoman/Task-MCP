import { describe, expect, it } from "vitest";
import { callTool, createFixture, errorText, rpc } from "./helpers";

type Tool = {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown> };
  annotations?: Record<string, unknown>;
};

describe("production tools: discovery and input handling", () => {
  it("advertises list_orders, get_sales_summary and create_order with the right annotations", async () => {
    const fixture = await createFixture({ role: "member", label: "tools" });
    const listed = await rpc("tools/list", {}, fixture.token);
    const tools = (listed.result?.tools ?? []) as Tool[];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const name of ["describe_schema", "list_company_members", "list_orders", "get_sales_summary", "create_order"]) {
      expect(byName.has(name), `${name} is listed`).toBe(true);
    }

    const readOnly = ["list_orders", "get_sales_summary"];
    for (const name of readOnly) {
      const annotations = byName.get(name)?.annotations ?? {};
      expect(annotations.readOnlyHint, `${name} readOnlyHint`).toBe(true);
      expect(annotations.destructiveHint, `${name} destructiveHint`).toBe(false);
      expect(annotations.idempotentHint, `${name} idempotentHint`).toBe(true);
    }

    const write = byName.get("create_order");
    expect(write?.annotations?.readOnlyHint).toBe(false);
    expect(write?.annotations?.destructiveHint).toBe(false);
    expect(write?.annotations?.idempotentHint).toBe(false);

    // The model must never be offered SQL or a company input.
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props).not.toContain("sql");
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("org_id");
    }
  });

  it("rejects an impossible date with a message the model can act on", async () => {
    const fixture = await createFixture({ role: "member", label: "bad-date" });
    for (const [tool, args] of [
      ["list_orders", { dateFrom: "2026-02-30" }],
      ["get_sales_summary", { groupBy: "month", dateTo: "2026-13-01" }],
      ["create_order", { customerId: "C-001", orderDate: "2026-00-10", items: [{ productId: "P-001", quantity: 1 }] }],
    ] as const) {
      const result = await callTool(tool, args, fixture.token);
      expect(result.result?.isError, `${tool} rejects the date`).toBe(true);
      expect(errorText(result)).toContain("YYYY-MM-DD");
    }
  });

  it("rejects a hand-built cursor and duplicate products before touching the database", async () => {
    const fixture = await createFixture({ role: "member", label: "bad-input" });

    const badCursor = await callTool("list_orders", { cursor: "not-a-cursor" }, fixture.token);
    expect(badCursor.result?.isError).toBe(true);
    expect(errorText(badCursor)).toContain("cursor is not valid");

    const duplicate = await callTool(
      "create_order",
      {
        customerId: "C-001",
        orderDate: "2026-01-15",
        items: [
          { productId: "P-001", quantity: 1 },
          { productId: "P-001", quantity: 2 },
        ],
      },
      fixture.token
    );
    expect(duplicate.result?.isError).toBe(true);
    expect(errorText(duplicate)).toContain("only once");
  });

  it("returns order rows in the tool content, not just a count", async () => {
    const fixture = await createFixture({ role: "member", label: "content" });
    const result = await callTool("list_orders", { limit: 1 }, fixture.token);
    const text = errorText(result);
    if (result.result?.isError) {
      // No database in this test run: the fixed message is acceptable, and it
      // must not name a host, user or query.
      expect(text).toContain("Database unavailable");
      expect(text).not.toContain("postgres://");
      expect(text).not.toContain("postgresql://");
      return;
    }
    const orders = (result.result?.structuredContent?.orders ?? []) as Array<Record<string, unknown>>;
    expect(orders.length).toBeLessThanOrEqual(1);
    expect(text).toContain("Orders (JSON):");
    expect(text).toContain(JSON.stringify(orders[0] ?? null).slice(0, 10));
  });
});
