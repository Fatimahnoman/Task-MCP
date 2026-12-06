import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createFixture,
  noteKeyFor,
  notePrefixFor,
  rpc,
  type Fixture,
  type RpcResponse,
} from "./helpers";

let fixture: Fixture;

beforeAll(async () => {
  fixture = await createFixture({ role: "member", label: "resources" });
});

async function authedRpc(
  method: string,
  params: Record<string, unknown>,
  name?: string
): Promise<RpcResponse> {
  return rpc(method, params, fixture.token, name);
}

async function createNote(title: string): Promise<Record<string, unknown>> {
  const response = await authedRpc(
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
  const response = await authedRpc(
    "tools/call",
    { name: "delete_note", arguments: { id } },
    "delete_note"
  );
  expect(response.error).toBeUndefined();
  expect(response.result?.isError).not.toBe(true);
}

async function kvSnapshot(): Promise<Record<string, string | null>> {
  const page = await env.NOTES.list({ prefix: notePrefixFor(fixture), limit: 1000 });
  const entries = await Promise.all(
    page.keys.map(async (key) => [key.name, await env.NOTES.get(key.name)] as const)
  );
  return Object.fromEntries(entries);
}

describe("authenticated notes resources and prompt over Streamable HTTP", () => {
  it("advertises the note://{id} resource template", async () => {
    const response = await authedRpc("resources/templates/list", {});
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
      const response = await authedRpc("resources/list", {});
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
      const response = await authedRpc("resources/read", { uri }, uri);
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
    const unknown = await authedRpc("resources/read", { uri: unknownUri }, unknownUri);
    expect(unknown.error?.code).toBe(-32602);
    expect(unknown.result?.contents).toBeUndefined();

    const brokenId = crypto.randomUUID();
    const brokenUri = `note://${brokenId}`;
    await env.NOTES.put(noteKeyFor(fixture, brokenId), "{ this is not JSON");
    try {
      const broken = await authedRpc("resources/read", { uri: brokenUri }, brokenUri);
      expect(broken.error?.code).toBe(-32602);
      expect(broken.result?.contents).toBeUndefined();
    } finally {
      await env.NOTES.delete(noteKeyFor(fixture, brokenId));
    }
  });

  it("advertises summarize_notes with its optional category tag", async () => {
    const response = await authedRpc("prompts/list", {});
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
      const response = await authedRpc(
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
