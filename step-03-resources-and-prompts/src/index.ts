import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

const NOTE_PREFIX = "note:";
const categories = ["work", "personal", "idea"] as const;

const CategorySchema = z.enum(categories);
const NoteSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(4000),
  category: CategorySchema,
  createdAt: z.string().datetime(),
});
const NoteSummarySchema = NoteSchema.omit({ body: true });
const NoteWithBodySchema = NoteSchema;

type Note = z.infer<typeof NoteSchema>;
type ReadResult =
  | { kind: "ok"; note: Note | null }
  | { kind: "unreadable" }
  | { kind: "unavailable" };

const STORAGE_ERROR = "Notes storage is unavailable right now. Try again in a moment.";
const RESOURCE_LIST_LIMIT = 50;

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

function parseNote(raw: string): Note | null {
  try {
    const parsed = NoteSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function readNote(id: string): Promise<ReadResult> {
  let raw: string | null;
  try {
    raw = await env.NOTES.get(noteKey(id));
  } catch {
    return { kind: "unavailable" };
  }
  if (raw === null) return { kind: "ok", note: null };
  const note = parseNote(raw);
  return note === null ? { kind: "unreadable" } : { kind: "ok", note };
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const };
}

function createServer() {
  const server = new McpServer(
    {
      name: "learn-mcp-step-03",
      version: "1.0.0",
    },
    {
      // We emit resources/list_changed after writes; the prompt list is static.
      capabilities: {
        resources: { listChanged: true },
        prompts: { listChanged: false },
      },
    }
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List note summaries (id, title, category, createdAt) without their bodies. Use this first when you need a note ID for get_note or delete_note, when you want to see what has been saved, or to filter by category. Use get_note when you already have an ID and need the full body.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Maximum notes to return from this page (1-50)."),
        cursor: z
          .string()
          .max(512)
          .optional()
          .describe("Cursor from a previous list_notes call, to fetch the next page."),
        category: CategorySchema.optional().describe(
          "Only return notes in this category; the filter applies to the returned page."
        ),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummarySchema),
        nextCursor: z.string().optional(),
      }),
      annotations: {
        title: "List notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor, category }) => {
      let page: KVNamespaceListResult<unknown>;
      try {
        page = await env.NOTES.list({ prefix: NOTE_PREFIX, limit, cursor });
      } catch {
        return errorResult(STORAGE_ERROR);
      }
      const notes: Note[] = [];
      for (const key of page.keys) {
        let raw: string | null;
        try {
          raw = await env.NOTES.get(key.name);
        } catch {
          return errorResult(STORAGE_ERROR);
        }
        if (raw === null) continue;
        // One bad value must not hide every other note.
        const note = parseNote(raw);
        if (note === null) continue;
        if (category === undefined || note.category === category) notes.push(note);
      }
      notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const summaries = notes.map(({ body: _body, ...summary }) => summary);
      const structuredContent = {
        notes: summaries,
        ...(page.list_complete ? {} : { nextCursor: page.cursor }),
      };
      const text =
        summaries.length === 0
          ? "No notes found."
          : `${summaries.length} note(s):\n${summaries
              .map((note) => `- ${note.id} — ${note.title} (${note.category})`)
              .join("\n")}`;

      return { content: [{ type: "text" as const, text }], structuredContent };
    }
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Read the full body of one note by its UUID. Use this after list_notes or create_note gives you an ID. If you do not have an ID, call list_notes instead; this tool cannot search by title.",
      inputSchema: z.object({
        id: z.string().uuid().describe("UUID of the note, from list_notes or create_note."),
      }),
      outputSchema: NoteWithBodySchema,
      annotations: {
        title: "Get note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const read = await readNote(id);
      if (read.kind === "unavailable") return errorResult(STORAGE_ERROR);
      if (read.kind === "unreadable") {
        return errorResult(
          "This note is unreadable because its stored data is corrupted. Use list_notes to find another note."
        );
      }
      const note = read.note;
      if (note === null) {
        return errorResult(
          `Note ${id} was not found. Use list_notes to see available note IDs.`
        );
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `${note.title} (${note.category})\n\n${note.body}`,
          },
        ],
        structuredContent: note,
      };
    }
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Save a new note with a title, body and category. Use this when the user asks to remember, record or save something. Returns the new note's UUID for later get_note or delete_note calls. It always creates a new note and never updates an existing one.",
      inputSchema: z.object({
        title: z
          .string()
          .min(1)
          .max(120)
          .describe("Short title for the note, 1-120 characters."),
        body: z
          .string()
          .min(1)
          .max(4000)
          .describe("Full text of the note, 1-4000 characters."),
        category: CategorySchema.default("work").describe(
          "Category of the note; defaults to work."
        ),
      }),
      outputSchema: NoteWithBodySchema,
      annotations: {
        title: "Create note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, category }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        body,
        category,
        createdAt: new Date().toISOString(),
      };
      try {
        await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
      } catch {
        return errorResult(STORAGE_ERROR);
      }
      // Only a successful write changes what resources/list will return.
      handler.notify.resourcesChanged();
      return {
        content: [
          { type: "text" as const, text: `Created note ${note.id}: ${note.title}` },
        ],
        structuredContent: note,
      };
    }
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description:
        "Permanently delete one note by its UUID. Use this only when the user explicitly asks to remove a note; call list_notes first if you need to find the ID. Deleting an ID that does not exist is harmless and reports deleted: false.",
      inputSchema: z.object({
        id: z.string().uuid().describe("UUID of the note to delete, from list_notes."),
      }),
      outputSchema: z.object({
        id: z.string().uuid(),
        deleted: z.boolean(),
      }),
      annotations: {
        title: "Delete note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const read = await readNote(id);
      if (read.kind === "unavailable") return errorResult(STORAGE_ERROR);
      if (read.kind === "unreadable") {
        return errorResult(
          "This note is unreadable and cannot be deleted. Use list_notes to find another note."
        );
      }
      const note = read.note;
      if (note === null) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Note ${id} does not exist; nothing was deleted.`,
            },
          ],
          structuredContent: { id, deleted: false },
        };
      }
      try {
        await env.NOTES.delete(noteKey(id));
      } catch {
        return errorResult(STORAGE_ERROR);
      }
      // deleted: false above means nothing changed, so no notification there.
      handler.notify.resourcesChanged();
      return {
        content: [
          { type: "text" as const, text: `Deleted note ${id}: ${note.title}` },
        ],
        structuredContent: { id, deleted: true },
      };
    }
  );

  // One template serves every note. The list callback is what makes individual
  // notes appear in resources/list; resources/templates/list shows the pattern.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        let page: KVNamespaceListResult<unknown>;
        try {
          page = await env.NOTES.list({
            prefix: NOTE_PREFIX,
            limit: RESOURCE_LIST_LIMIT,
          });
        } catch {
          throw new ProtocolError(ProtocolErrorCode.InternalError, STORAGE_ERROR);
        }

        const resources = [];
        for (const key of page.keys) {
          let raw: string | null;
          try {
            raw = await env.NOTES.get(key.name);
          } catch {
            throw new ProtocolError(ProtocolErrorCode.InternalError, STORAGE_ERROR);
          }
          if (raw === null) continue;
          // A corrupted value must not hide the other notes.
          const note = parseNote(raw);
          if (note === null) continue;
          resources.push({
            uri: `note://${note.id}`,
            name: note.title,
            title: note.title,
            description: `${note.category} note created ${note.createdAt}`,
            mimeType: "text/plain",
            annotations: {
              audience: ["user" as const, "assistant" as const],
              priority: 0.6,
              lastModified: note.createdAt,
            },
          });
        }
        return { resources };
      },
    }),
    {
      title: "Note",
      description: "A saved Stockroom note. Read it to get the full text.",
      mimeType: "text/plain",
      annotations: { audience: ["user" as const, "assistant" as const], priority: 0.6 },
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (typeof rawId !== "string" || !z.string().uuid().safeParse(rawId).success) {
        throw new ResourceNotFoundError(uri.href);
      }

      const read = await readNote(rawId);
      if (read.kind === "unavailable") {
        // Protocol errors carry a fixed message; never leak KV error text.
        throw new ProtocolError(ProtocolErrorCode.InternalError, STORAGE_ERROR);
      }
      if (read.kind === "unreadable" || read.note === null) {
        throw new ResourceNotFoundError(uri.href);
      }

      const note = read.note;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `${note.title} (${note.category}, ${note.createdAt})\n\n${note.body}`,
            annotations: {
              audience: ["user" as const, "assistant" as const],
              lastModified: note.createdAt,
            },
          },
        ],
      };
    }
  );

  // A prompt only builds messages. The user picks it; the model then uses the
  // tools and resources below to do the actual work.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Build a ready-made request to summarize saved notes. The optional tag is the note category (work, personal or idea).",
      argsSchema: z.object({
        tag: CategorySchema.optional().describe(
          "Note category to limit the summary: work, personal or idea."
        ),
      }),
    },
    ({ tag }) => {
      const scope = tag === undefined ? "all notes" : `notes in the ${tag} category`;
      const filter = tag === undefined ? "" : ` Pass category: "${tag}" to list_notes.`;
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Summarize the ${scope} I have saved. Use the notes tools and resources: ` +
                `call list_notes to find note IDs${filter}, then read full bodies with ` +
                "get_note or by attaching note://<id> resources. Group by category, " +
                "include titles and dates, and cite the note URIs. Keep the summary " +
                "under 200 words. If there are no notes, say so. Do not create or " +
                "delete notes.",
            },
          },
        ],
      };
    }
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
