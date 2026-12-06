import { requireMcpAuth } from "@better-auth/mcp";
import {
  type AuthInfo,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  createAuth,
  getMembershipRole,
  isOrganizationMember,
  listCompanyMembers,
  listUserOrganizations,
  ORG_CLAIM,
  type AuthEnv,
  type CompanyMember,
  type Principal,
} from "./auth";
import { consentPage, selectOrganizationPage, signInPage } from "./ui";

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
const CompanyMemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  createdAt: z.string(),
});

type Note = z.infer<typeof NoteSchema>;
type ReadResult =
  | { kind: "ok"; note: Note | null }
  | { kind: "unreadable" }
  | { kind: "unavailable" };

const STORAGE_ERROR = "Notes storage is unavailable right now. Try again in a moment.";
const RESOURCE_LIST_LIMIT = 50;

// Temporary DCR fallback for Claude: CIMD is kept in code but cannot reach
// Cloudflare-proxied origins from Workers sockets. Only these exact redirect
// URIs are accepted for dynamic client registration. ChatGPT's other form,
// https://chatgpt.com/connector/oauth/{callback_id}, is shown in the MCP
// server's management page when issuer identification is not used; add that
// exact value here only if you confirm it for your connection.
const ALLOWED_DCR_REDIRECT_URIS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);

type RequestContext = { http?: { authInfo?: AuthInfo } };
type TokenClaims = { sub?: unknown; [claim: string]: unknown };

function notePrefix(principal: Principal): string {
  // The company and user come from the verified token, never from tool input.
  return `org:${principal.orgId}:user:${principal.userId}:${NOTE_PREFIX}`;
}

function noteKey(principal: Principal, id: string): string {
  return `${notePrefix(principal)}${id}`;
}

function parseNote(raw: string): Note | null {
  try {
    const parsed = NoteSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function readNote(id: string, principal: Principal): Promise<ReadResult> {
  let raw: string | null;
  try {
    raw = await env.NOTES.get(noteKey(principal, id));
  } catch {
    return { kind: "unavailable" };
  }
  if (raw === null) return { kind: "ok", note: null };
  const note = parseNote(raw);
  return note === null ? { kind: "unreadable" } : { kind: "ok", note };
}

function principalFromContext(context: RequestContext): Principal {
  const value = context.http?.authInfo?.extra?.principal;
  if (value === null || typeof value !== "object") {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "No authenticated principal is available for this request."
    );
  }
  const candidate = value as Partial<Principal>;
  if (
    typeof candidate.userId !== "string" ||
    typeof candidate.orgId !== "string" ||
    typeof candidate.role !== "string"
  ) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "The authenticated principal is incomplete."
    );
  }
  return candidate as Principal;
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
      name: "learn-mcp-step-05",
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
        "List note summaries (id, title, category, createdAt) without their bodies. Use this first when you need a note ID for get_note or delete_note, when you want to see what has been saved, or to filter by category. Use get_note when you already have an ID and need the full body. Only the signed-in user's notes are listed.",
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
    async ({ limit, cursor, category }, context) => {
      const principal = principalFromContext(context);
      let page: KVNamespaceListResult<unknown>;
      try {
        page = await env.NOTES.list({ prefix: notePrefix(principal), limit, cursor });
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
        "Read the full body of one of the signed-in user's notes by its UUID. Use this after list_notes or create_note gives you an ID. If you do not have an ID, call list_notes instead; this tool cannot search by title.",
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
    async ({ id }, context) => {
      const principal = principalFromContext(context);
      const read = await readNote(id, principal);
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
        "Save a new note for the signed-in user with a title, body and category. Use this when the user asks to remember, record or save something. Returns the new note's UUID for later get_note or delete_note calls. It always creates a new note and never updates an existing one.",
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
    async ({ title, body, category }, context) => {
      const principal = principalFromContext(context);
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        body,
        category,
        createdAt: new Date().toISOString(),
      };
      try {
        await env.NOTES.put(noteKey(principal, note.id), JSON.stringify(note));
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
        "Permanently delete one of the signed-in user's notes by its UUID. Use this only when the user explicitly asks to remove a note; call list_notes first if you need to find the ID. Deleting an ID that does not exist is harmless and reports deleted: false.",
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
    async ({ id }, context) => {
      const principal = principalFromContext(context);
      const read = await readNote(id, principal);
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
        await env.NOTES.delete(noteKey(principal, id));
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

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the members and roles of the company bound to the signed-in token. Admin only. Never pass a company ID or user ID; the company is read from the verified token.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(CompanyMemberSchema) }),
      annotations: {
        title: "List company members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, context) => {
      const principal = principalFromContext(context);
      if (principal.role !== "admin" && principal.role !== "owner") {
        return errorResult(
          "Permission denied (403): only company admins can list company members."
        );
      }

      let members: CompanyMember[];
      try {
        members = await listCompanyMembers(env, principal.orgId);
      } catch {
        return errorResult("Company member directory is unavailable right now.");
      }

      const text =
        members.length === 0
          ? "No company members found."
          : `${members.length} company member(s):\n${members
              .map((member) => `- ${member.id} — ${member.name} <${member.email}> (${member.role})`)
              .join("\n")}`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { members },
      };
    }
  );

  // One template serves every note. The list callback is what makes individual
  // notes appear in resources/list; resources/templates/list shows the pattern.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async (context) => {
        const principal = principalFromContext(context);
        let page: KVNamespaceListResult<unknown>;
        try {
          page = await env.NOTES.list({
            prefix: notePrefix(principal),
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
      description: "A saved Stockroom note for the signed-in user. Read it to get the full text.",
      mimeType: "text/plain",
      annotations: { audience: ["user" as const, "assistant" as const], priority: 0.6 },
    },
    async (uri, variables, context) => {
      const principal = principalFromContext(context);
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (typeof rawId !== "string" || !z.string().uuid().safeParse(rawId).success) {
        throw new ResourceNotFoundError(uri.href);
      }

      const read = await readNote(rawId, principal);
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
        "Build a ready-made request to summarize the signed-in user's saved notes. The optional tag is the note category (work, personal or idea).",
      argsSchema: z.object({
        tag: CategorySchema.optional().describe(
          "Note category to limit the summary: work, personal or idea."
        ),
      }),
    },
    ({ tag }, context) => {
      // The prompt has no data access, but it still receives the request principal.
      principalFromContext(context);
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

function json(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status);
}

async function rejectDisallowedDynamicRegistration(
  request: Request
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) return null;

  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return oauthError("invalid_client_metadata", "Request body must be valid JSON.");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return oauthError("invalid_client_metadata", "Request body must be a JSON object.");
  }

  const redirectUris = (body as { redirect_uris?: unknown }).redirect_uris;
  if (redirectUris === undefined) return null;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.some((value) => typeof value !== "string")
  ) {
    return oauthError(
      "invalid_redirect_uri",
      "redirect_uris must be a non-empty array of exact allowlisted callback URIs."
    );
  }

  const disallowed = redirectUris.filter((uri) => !ALLOWED_DCR_REDIRECT_URIS.has(uri));
  if (disallowed.length > 0) {
    return oauthError(
      "invalid_redirect_uri",
      "Only exact allowlisted MCP client callback URIs may be registered."
    );
  }
  return null;
}

function authUrls(authEnv: AuthEnv) {
  const baseURL = new URL(authEnv.BETTER_AUTH_URL);
  return {
    issuer: new URL("/api/auth", baseURL).toString(),
    resource: new URL("/mcp", baseURL).toString(),
    protectedResourceMetadata: new URL(
      "/.well-known/oauth-protected-resource/mcp",
      baseURL
    ).toString(),
  };
}

async function buildPrincipal(
  authEnv: AuthEnv,
  claims: TokenClaims
): Promise<Principal | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgClaim = claims[ORG_CLAIM];
  const orgId = typeof orgClaim === "string" ? orgClaim : "";
  if (!userId || !orgId) return null;

  // Reject tokens whose company membership is gone, and pick up role changes now.
  const role = await getMembershipRole(authEnv, userId, orgId);
  if (role === null) return null;
  return { userId, orgId, role };
}

function authInfoFor(
  claims: TokenClaims,
  principal: Principal,
  urls: ReturnType<typeof authUrls>
): AuthInfo {
  const scopes =
    typeof claims.scope === "string"
      ? claims.scope.split(/\s+/).filter((scope) => scope.length > 0)
      : [];
  return {
    // Do not forward the raw bearer token into the MCP layer or any tool.
    token: "",
    clientId: typeof claims.azp === "string" ? claims.azp : "",
    scopes,
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(urls.resource),
    resourceMetadataUrl: urls.protectedResourceMetadata,
    extra: { principal },
  };
}

/** Protect /mcp with the auth server's own verifier and challenge. */
function protectedMcpFetch(request: Request, authEnv: AuthEnv): Promise<Response> {
  const urls = authUrls(authEnv);
  const gate = requireMcpAuth(
    createAuth(authEnv),
    async (protectedRequest, claims) => {
      const principal = await buildPrincipal(authEnv, claims);
      if (principal === null) {
        return json(
          {
            error: "forbidden",
            error_description: "The token has no active company membership.",
          },
          403
        );
      }
      return handler.fetch(protectedRequest, {
        authInfo: authInfoFor(claims, principal, urls),
      });
    },
    { issuer: urls.issuer, resource: urls.resource }
  );
  return gate(request);
}

/** UI pages add error parameters; OAuth's signed query must not include them. */
function oauthQueryFromUrl(url: URL): string {
  const params = new URLSearchParams(url.searchParams);
  params.delete("error");
  return params.toString();
}

function readUiError(url: URL): string | undefined {
  const error = url.searchParams.get("error")?.trim();
  return error ? error.slice(0, 300) : undefined;
}

async function handleOrganizationSelection(request: Request, authEnv: AuthEnv): Promise<Response> {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  let organizationId: unknown;
  let oauthQuery: unknown;
  try {
    if (contentType.includes("application/json")) {
      const body = (await request.json()) as Record<string, unknown>;
      organizationId = body.organizationId;
      oauthQuery = body.oauth_query;
    } else {
      const form = await request.formData();
      organizationId = form.get("organizationId");
      oauthQuery = form.get("oauth_query");
    }
  } catch {
    return json({ error: "Expected a form submission" }, 400);
  }
  if (typeof organizationId !== "string" || typeof oauthQuery !== "string") {
    return json({ error: "Missing organization or OAuth query" }, 400);
  }

  const auth = createAuth(authEnv);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Your session expired. Sign in again." }, 401);
  if (!(await isOrganizationMember(authEnv, session.user.id, organizationId))) {
    return json({ error: "You are not a member of that company." }, 403);
  }

  await auth.api.setActiveOrganization({
    body: { organizationId },
    headers: request.headers,
  });

  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json",
    origin: request.headers.get("origin") ?? new URL(request.url).origin,
    "user-agent": request.headers.get("user-agent") ?? "learn-mcp-step-05",
  });
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);

  return auth.handler(
    new Request(new URL("/api/auth/oauth2/continue", request.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
    })
  );
}

export default {
  async fetch(request, authEnv, ctx) {
    const url = new URL(request.url);
    const oauthQuery = oauthQueryFromUrl(url);

    // Our own UI helper lives under /api/auth; route it before Better Auth.
    if (url.pathname === "/api/auth/ui/select-organization") {
      return handleOrganizationSelection(request, authEnv as AuthEnv);
    }

    if (
      url.pathname === "/api/auth" ||
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      if (url.pathname === "/api/auth/oauth2/register") {
        const rejected = await rejectDisallowedDynamicRegistration(request);
        if (rejected) return rejected;
      }
      return createAuth(authEnv as AuthEnv).handler(request);
    }

    if (url.pathname === "/sign-in") {
      return signInPage({ oauthQuery, error: readUiError(url) });
    }

    if (url.pathname === "/consent") {
      return consentPage({
        oauthQuery,
        clientId: url.searchParams.get("client_id") ?? "",
        scope: url.searchParams.get("scope") ?? "",
        error: readUiError(url),
      });
    }

    if (url.pathname === "/select-organization") {
      const auth = createAuth(authEnv as AuthEnv);
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return Response.redirect(
          new URL(`/sign-in${oauthQuery ? `?${oauthQuery}` : ""}`, request.url),
          302
        );
      }
      const organizations = await listUserOrganizations(authEnv as AuthEnv, session.user.id);
      return selectOrganizationPage({ oauthQuery, organizations, error: readUiError(url) });
    }

    if (url.pathname === "/mcp") {
      return protectedMcpFetch(request, authEnv as AuthEnv);
    }

    return handler(request, authEnv, ctx);
  },
} satisfies ExportedHandler<AuthEnv>;
