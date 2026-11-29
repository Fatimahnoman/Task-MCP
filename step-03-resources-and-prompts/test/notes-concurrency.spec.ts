import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const TITLES = Array.from({ length: 20 }, (_, index) => `Test note ${index + 1}`);

type CallToolResult = {
  jsonrpc: string;
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

function toolRequest(name: string, args: Record<string, unknown>): Request {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // MCP 2026-07-28: modern requests carry these standard headers...
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        // ...and a per-request envelope instead of an initialize handshake.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

async function rawCallTool(
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  const response = await exports.default.fetch(toolRequest(name, args));
  expect(response.status, `${name} returned HTTP ${response.status}`).toBe(200);

  const raw = (await response.text()).trim();
  const json =
    raw.startsWith("{")
      ? raw
      : raw
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .find((line) => line.startsWith("{"));
  if (json === undefined) {
    throw new Error(`Unexpected /mcp response: ${raw}`);
  }

  const parsed = JSON.parse(json) as CallToolResult;
  expect(parsed.error, `${name} errored`).toBeUndefined();
  return parsed;
}

async function callTool(
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const parsed = await rawCallTool(name, args);
  expect(parsed.result?.isError, `${name} reported isError`).not.toBe(true);
  return parsed.result?.structuredContent ?? {};
}

describe("notes tools over Streamable HTTP", () => {
  it(
    "creates 20 notes concurrently and keeps each response's data separate",
    async () => {
      const created = await Promise.all(
        TITLES.map((title) =>
          callTool("create_note", {
            title,
            body: `Body for ${title}`,
            category: "idea",
          })
        )
      );

      const ids = created.map((note) => note.id as string);
      expect(new Set(ids).size).toBe(20);

      TITLES.forEach((title, index) => {
        expect(created[index].title).toBe(title);
        expect(created[index].body).toBe(`Body for ${title}`);
        for (const otherTitle of TITLES) {
          if (otherTitle !== title) {
            expect(created[index].title).not.toBe(otherTitle);
          }
        }
      });

      const fetched = await Promise.all(
        ids.map((id) => callTool("get_note", { id }))
      );
      fetched.forEach((note, index) => {
        expect(note.id).toBe(ids[index]);
        expect(note.body).toBe(`Body for ${TITLES[index]}`);
      });

      const deleted = await Promise.all(
        ids.map((id) => callTool("delete_note", { id }))
      );
      deleted.forEach((result) => expect(result.deleted).toBe(true));

      const listed = await callTool("list_notes", { limit: 50 });
      const survivors = (listed.notes as Array<{ title: string }>).filter((note) =>
        TITLES.includes(note.title)
      );
      expect(survivors).toHaveLength(0);
    },
    60_000
  );

  it("reports an unreadable note but skips it when listing", async () => {
    const brokenId = crypto.randomUUID();
    const goodId = crypto.randomUUID();
    await env.NOTES.put(`note:${brokenId}`, "{ this is not JSON");
    await env.NOTES.put(
      `note:${goodId}`,
      JSON.stringify({
        id: goodId,
        title: "Readable note",
        body: "Still here",
        category: "work",
        createdAt: new Date().toISOString(),
      })
    );

    try {
      const failedGet = await rawCallTool("get_note", { id: brokenId });
      expect(failedGet.result?.isError).toBe(true);
      const getText =
        failedGet.result?.content?.map((block) => block.text ?? "").join(" ") ?? "";
      expect(getText).toContain("unreadable");
      expect(getText).not.toContain("{ this is not JSON");

      const failedDelete = await rawCallTool("delete_note", { id: brokenId });
      expect(failedDelete.result?.isError).toBe(true);

      const listed = await callTool("list_notes", { limit: 50 });
      const ids = (listed.notes as Array<{ id: string }>).map((note) => note.id);
      expect(ids).toContain(goodId);
      expect(ids).not.toContain(brokenId);
    } finally {
      await env.NOTES.delete(`note:${brokenId}`);
      await env.NOTES.delete(`note:${goodId}`);
    }
  });
});
