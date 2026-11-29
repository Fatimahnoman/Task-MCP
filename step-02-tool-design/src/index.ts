import { McpServer } from "@modelcontextprotocol/server";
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
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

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
      return {
        content: [
          { type: "text" as const, text: `Deleted note ${id}: ${note.title}` },
        ],
        structuredContent: { id, deleted: true },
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
