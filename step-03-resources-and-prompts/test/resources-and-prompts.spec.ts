import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type RpcResponse = {
  jsonrpc: string;
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
};

const NOTE_PREFIX = "note:";

function parseBody(raw: string): RpcResponse {
  const json = raw.startsWith("{")
    ? raw
    : raw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .find((line) => line.startsWith("{"));
  if (json === undefined) throw new Error(`Unexpected /mcp response: ${raw}`);
  return JSON.parse(json) as RpcResponse;
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  nameHeader?: string
): Promise<RpcResponse> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (nameHeader !== undefined) headers["Mcp-Name"] = nameHeader;

  const response = await exports.default.fetch(
    new Request("http://example.com/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    })
  );
  expect(response.status, `${method} returned HTTP ${response.status}`).toBe(200);
  return parseBody((await response.text()).trim());
}

async function createNote(title: string): Promise<Record<string, unknown>> {
  const response = await rpc(
    "tools/call",
    {
      name: "create_note",
      arguments: { title, body: `Body of ${title}`, category: "work" },
    },
    "create_note"
  );
  expect(response.error).toBeUndefined();
  expect(response.result?.isError).not.toBe(true);
  return response.result?.structuredContent as Record<string, unknown>;
}

async function deleteNote(id: string): Promise<void> {
  const response = await rpc(
    "tools/call",
    { name: "delete_note", arguments: { id } },
    "delete_note"
  );
  expect(response.error).toBeUndefined();
  expect(response.result?.isError).not.toBe(true);
}

async function kvSnapshot(): Promise<Record<string, string | null>> {
  const page = await env.NOTES.list({ prefix: NOTE_PREFIX, limit: 1000 });
  const entries = await Promise.all(
    page.keys.map(async (key) => [key.name, await env.NOTES.get(key.name)] as const)
  );
  return Object.fromEntries(entries);
}

describe("notes resources and prompt over Streamable HTTP", () => {
  it("advertises the note://{id} resource template", async () => {
    const response = await rpc("resources/templates/list", {});
    expect(response.error).toBeUndefined();
    const templates = (response.result?.resourceTemplates ?? []) as Array<{
      uriTemplate: string;
    }>;
    expect(templates.map((template) => template.uriTemplate)).toContain(
      "note://{id}"
    );
  }, 60_000);

  it("lists a created note at its note://<id> URI", async () => {
    const note = await createNote("Resource list note");
    const id = note.id as string;
    const uri = `note://${id}`;
    try {
      const response = await rpc("resources/list", {});
      expect(response.error).toBeUndefined();
      const resources = (response.result?.resources ?? []) as Array<{
        uri: string;
        name?: string;
      }>;
      const found = resources.find((resource) => resource.uri === uri);
      expect(found).toBeDefined();
      expect(found?.name).toBe("Resource list note");
    } finally {
      await deleteNote(id);
    }
  });

  it("reads the full note body from a resource URI", async () => {
    const note = await createNote("Resource read note");
    const id = note.id as string;
    const uri = `note://${id}`;
    try {
      const response = await rpc("resources/read", { uri }, uri);
      expect(response.error).toBeUndefined();
      const contents = (response.result?.contents ?? []) as Array<{
        uri: string;
        text?: string;
      }>;
      expect(contents).toHaveLength(1);
      expect(contents[0].uri).toBe(uri);
      expect(contents[0].text).toContain("Resource read note");
      expect(contents[0].text).toContain("Body of Resource read note");
    } finally {
      await deleteNote(id);
    }
  });

  it("fails with invalid params, never empty contents, for unknown or corrupted ids", async () => {
    const unknownId = crypto.randomUUID();
    const unknownUri = `note://${unknownId}`;
    const unknown = await rpc("resources/read", { uri: unknownUri }, unknownUri);
    expect(unknown.error?.code).toBe(-32602);
    expect(unknown.result?.contents).toBeUndefined();

    const brokenId = crypto.randomUUID();
    const brokenUri = `note://${brokenId}`;
    await env.NOTES.put(`note:${brokenId}`, "{ this is not JSON");
    try {
      const broken = await rpc("resources/read", { uri: brokenUri }, brokenUri);
      expect(broken.error?.code).toBe(-32602);
      expect(broken.result?.contents).toBeUndefined();
    } finally {
      await env.NOTES.delete(`note:${brokenId}`);
    }
  });

  it("advertises summarize_notes with its optional category tag", async () => {
    const response = await rpc("prompts/list", {});
    expect(response.error).toBeUndefined();
    const prompts = (response.result?.prompts ?? []) as Array<{
      name: string;
      description?: string;
      arguments?: Array<{ name: string }>;
    }>;
    const prompt = prompts.find((item) => item.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.description).toContain("note category");
    expect(prompt?.arguments?.map((argument) => argument.name)).toContain("tag");
  });

  it("returns prompt messages without reading or writing KV", async () => {
    const note = await createNote("Prompt state note");
    const before = await kvSnapshot();
    try {
      const response = await rpc(
        "prompts/get",
        { name: "summarize_notes", arguments: { tag: "work" } },
        "summarize_notes"
      );
      expect(response.error).toBeUndefined();
      const messages = (response.result?.messages ?? []) as Array<{
        role: string;
        content: { type: string; text?: string };
      }>;
      expect(messages.length).toBeGreaterThan(0);
      expect(messages[0].role).toBe("user");
      const text = messages.map((message) => message.content.text ?? "").join(" ");
      expect(text).toContain("list_notes");
      expect(text).toContain("get_note");
      expect(text).toContain("note://");
      expect(text).toContain("work");
      expect(text).toContain("Do not create or delete notes");
      expect(await kvSnapshot()).toEqual(before);
    } finally {
      await deleteNote(note.id as string);
    }
  });
});
