import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, createFixture, errorText, postMcp, rpc } from "./helpers";

describe("sales MCP tools (read-only, no DB required for contract checks)", () => {
  it("lists the read tools and the one write tool with correct annotations", async () => {
    const fixture = await createFixture({ role: "member", label: "tools" });
    const listed = await rpc("tools/list", {}, fixture.token);
    expect(listed.error).toBeUndefined();

    const tools = (listed.result?.tools ?? []) as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
    }>;
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "remove_member",
      "search_sales_policy",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ]);

    for (const tool of tools) {
      // These tools write; every other tool only reads.
      const writeTools = new Set([
        "add_policy_document",
        "add_to_draft",
        "bulk_import_orders",
        "clear_draft",
        "create_order",
        "invite_member",
        "remove_member",
        "submit_draft",
        "update_company_playbook",
        "update_company_settings",
      ]);
      expect(tool.annotations?.readOnlyHint).toBe(!writeTools.has(tool.name));
      const destructiveTools = new Set(["add_policy_document", "clear_draft", "remove_member"]);
      expect(tool.annotations?.destructiveHint).toBe(destructiveTools.has(tool.name));
      // No tool may accept a company/user identifier from the caller.
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("userId");
      expect(props).not.toContain("user_id");
      expect(props).not.toContain("sql");
    }
  });

  it("does not expose note tools, resources, or prompts", async () => {
    const fixture = await createFixture({ role: "member", label: "no-notes" });

    const tools = await rpc("tools/list", {}, fixture.token);
    const names = ((tools.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    expect(names).not.toContain("create_note");
    expect(names).not.toContain("get_note");
    expect(names).not.toContain("list_notes");
    expect(names).not.toContain("delete_note");

    // No resources/prompts are registered; server may return 404 or JSON-RPC method-not-found.
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"] as const) {
      const response = await postMcp(method, {}, fixture.token);
      if (response.status !== 404) {
        const body = (await response.json()) as { error?: { code?: number }; result?: unknown };
        const isMethodNotFound = body.error?.code === -32601;
        const isEmpty =
          Array.isArray((body.result as { resources?: unknown[] } | undefined)?.resources) ||
          Array.isArray((body.result as { resourceTemplates?: unknown[] } | undefined)?.resourceTemplates) ||
          Array.isArray((body.result as { prompts?: unknown[] } | undefined)?.prompts);
        expect(isMethodNotFound || isEmpty).toBe(true);
      } else {
        expect(response.status).toBe(404);
      }
    }
  });

  it("returns a fixed DB-unavailable message when DATABASE_URL is empty (no pg connection attempted)", async () => {
    const fixture = await createFixture({ role: "member", label: "no-db" });
    const original = env.DATABASE_URL;
    // Explicitly override to empty so no pg connection is attempted in the Workers pool.
    (env as { DATABASE_URL: string }).DATABASE_URL = "";
    try {
      for (const call of [
        { name: "describe_schema", args: {} },
        { name: "answer_business_question", args: { question: "monthly_revenue" } },
        { name: "compare_designs", args: { question: "total_revenue" } },
      ] as const) {
        const result = await callTool(call.name, call.args, fixture.token);
        expect(result.result?.isError).toBe(true);
        const text = errorText(result);
        expect(text).toBe("Database unavailable. Try again, and check the server's database connection.");
        expect(text).not.toContain("postgres");
        expect(text).not.toContain("neon");
        expect(text).not.toContain("connectionString");
        expect(text).not.toMatch(/:\/\/.+@/);
      }
    } finally {
      (env as { DATABASE_URL: string }).DATABASE_URL = original;
    }
  });
});