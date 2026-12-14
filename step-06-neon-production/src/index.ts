import { requireMcpAuth } from "@better-auth/mcp";
import {
  type AuthInfo,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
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
import {
  DB_UNAVAILABLE_MESSAGE,
  RecoverableDbError,
  forTenant,
  resolveDatabaseUrl,
  withDatabase,
} from "./db";
import {
  COMPARE_QUESTIONS,
  MAX_ROWS,
  QUESTION_NAMES,
  SUMMARY_GROUPS,
  createOrder,
  decodeOrderCursor,
  describeSchema,
  getSalesSummary,
  isIsoDate,
  listForeignKeys,
  listOrders,
  listPrimaryKeys,
  runCompare,
  runNamedQuestion,
  type CompareQuestion,
  type QuestionName,
  type SummaryGroup,
} from "./sales";

const CompanyMemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  createdAt: z.string(),
});

type TokenClaims = { [key: string]: unknown };

function getPrincipal(context: { http?: { authInfo?: AuthInfo } }): Principal {
  const principal = context.http?.authInfo?.extra?.principal as Principal | undefined;
  if (!principal) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      "Authenticated request is missing a principal."
    );
  }
  return principal;
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function dbUnavailableResult() {
  return errorResult(DB_UNAVAILABLE_MESSAGE);
}

function capNote(truncated: boolean): string {
  return truncated ? `\n\nRows were cut off at ${MAX_ROWS}. Ask for a narrower question or use a smaller limit.` : "";
}

function createServer() {
  const server = new McpServer(
    { name: "learn-mcp-step-06", version: "1.0.0" },
    { capabilities: { logging: {} } }
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe schema",
      description:
        "Show the sales database tables, columns, and keys so the model can understand the data model before answering a business question. Read-only. Use this when the user asks how the sales data is structured or which tables/columns exist. Never pass SQL; the schema is discovered by fixed queries scoped to the database structure (not to another company).",
      inputSchema: z.object({}),
      outputSchema: z.object({
        columns: z.array(z.record(z.string(), z.unknown())),
        primaryKeys: z.array(z.record(z.string(), z.unknown())),
        foreignKeys: z.array(z.record(z.string(), z.unknown())),
        truncated: z.boolean(),
      }),
      annotations: {
        title: "Describe schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, context) => {
      getPrincipal(context);
      try {
        // Schema inspection reads no company rows, so it does not need a tenant
        // transaction. Business rows always go through forTenant below.
        return await withDatabase(resolveDatabaseUrl(env), async (client) => {
          const columns = await describeSchema(client);
          const primaryKeys = await listPrimaryKeys(client);
          const foreignKeys = await listForeignKeys(client);
          const total = columns.length + primaryKeys.length + foreignKeys.length;
          const truncated = total > MAX_ROWS * 6;
          const cappedColumns = columns.slice(0, MAX_ROWS * 4);
          const cappedPks = primaryKeys.slice(0, MAX_ROWS);
          const cappedFks = foreignKeys.slice(0, MAX_ROWS);
          const columnLines = cappedColumns.map((row) => {
            const table = String(row.table_name ?? "");
            const column = String(row.column_name ?? "");
            const dataType = String(row.data_type ?? "");
            const nullable = String(row.is_nullable ?? "").toUpperCase() === "YES" ? "NULL" : "NOT NULL";
            return `- ${table}.${column} (${dataType}, ${nullable})`;
          });
          const pkLines = cappedPks.map((row) => {
            const table = String(row.table_name ?? "");
            const cols = String(row.columns ?? "");
            return `- ${table}: ${cols}`;
          });
          const fkLines = cappedFks.map((row) => {
            const table = String(row.table_name ?? "");
            const column = String(row.column_name ?? "");
            const foreignTable = String(row.foreign_table_name ?? "");
            const foreignColumn = String(row.foreign_column_name ?? "");
            return `- ${table}.${column} -> ${foreignTable}.${foreignColumn}`;
          });
          const text = [
            "Sales schema (actual rows):",
            "Columns:",
            ...(columnLines.length > 0 ? columnLines : ["- (none)"]),
            "Primary keys:",
            ...(pkLines.length > 0 ? pkLines : ["- (none)"]),
            "Foreign keys:",
            ...(fkLines.length > 0 ? fkLines : ["- (none)"]),
            capNote(truncated).trim(),
          ]
            .filter((line) => line.length > 0)
            .join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: {
              columns: cappedColumns,
              primaryKeys: cappedPks,
              foreignKeys: cappedFks,
              truncated,
            },
          };
        });
      } catch {
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer business question",
      description:
        "Answer one of several fixed, named sales questions using a reviewed parameterized SQL query scoped to the signed-in user's company. Read-only. Use this for business questions like monthly revenue, top products, top customers, orders by city, category revenue, recent orders, average order value, repeat customers, product mix, or customer order counts. Never pass SQL or a company ID; pick a question name and optional limit.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe(
          "The named business question to run. One of the fixed supported questions."
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum rows to return (1-50). Defaults to 10 for questions that support a limit."),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        rows: z.array(z.record(z.string(), z.unknown())),
        rowCount: z.number().int(),
        truncated: z.boolean(),
      }),
      annotations: {
        title: "Answer business question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }, context) => {
      const principal = getPrincipal(context);
      try {
        return await forTenant({ databaseUrl: resolveDatabaseUrl(env), orgId: principal.orgId }, async (client) => {
          const result = await runNamedQuestion(client, principal.orgId, question as QuestionName, limit ?? 10);
          const text = [
            `Question "${question}" returned ${result.rowCount} row(s) for this company.`,
            "Rows (JSON):",
            JSON.stringify(result.rows, null, 2),
            capNote(result.truncated).trim(),
          ]
            .filter((line) => line.length > 0)
            .join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: {
              question,
              rows: result.rows,
              rowCount: result.rowCount,
              truncated: result.truncated,
            },
          };
        });
      } catch {
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare designs",
      description:
        "Compare the flat staging spreadsheet design with the normalized sales tables for one named question, scoped to the signed-in user's company. Read-only. Use this to show that both designs can answer the same business question but the flat design has anomalies (repeated/conflicting customer details). Never pass SQL or a company ID; pick a supported comparison question.",
      inputSchema: z.object({
        question: z.enum(COMPARE_QUESTIONS).describe(
          "The named comparison to run: total_revenue or top_products."
        ),
      }),
      outputSchema: z.object({
        question: z.enum(COMPARE_QUESTIONS),
        normalized: z.array(z.record(z.string(), z.unknown())),
        flat: z.array(z.record(z.string(), z.unknown())),
        anomalies: z.array(z.record(z.string(), z.unknown())),
        truncated: z.boolean(),
      }),
      annotations: {
        title: "Compare designs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }, context) => {
      const principal = getPrincipal(context);
      try {
        return await forTenant({ databaseUrl: resolveDatabaseUrl(env), orgId: principal.orgId }, async (client) => {
          const result = await runCompare(client, principal.orgId, question as CompareQuestion);
          const text = [
            `Compared "${question}" for flat vs normalized design. Normalized rows: ${result.normalized.length}, flat rows: ${result.flat.length}, anomaly rows: ${result.anomalies.length}.`,
            "Normalized rows (JSON):",
            JSON.stringify(result.normalized, null, 2),
            "Flat rows (JSON):",
            JSON.stringify(result.flat, null, 2),
            "Anomalies (JSON):",
            JSON.stringify(result.anomalies, null, 2),
            capNote(result.truncated).trim(),
          ]
            .filter((line) => line.length > 0)
            .join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: result,
          };
        });
      } catch {
        return dbUnavailableResult();
      }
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
      const principal = getPrincipal(context);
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

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List this company's orders newest first, one page at a time, with optional filters and a cursor for the next page. Read-only. Use this when the user asks to browse, page through, or search orders by date range, customer, or product. Each order includes its customer, line count, units and total. Never pass SQL or a company ID; the company comes from the verified token.",
      inputSchema: z.object({
        dateFrom: z
          .string()
          .optional()
          .describe("Earliest order date to include, as YYYY-MM-DD (inclusive)."),
        dateTo: z
          .string()
          .optional()
          .describe("Latest order date to include, as YYYY-MM-DD (inclusive)."),
        customerId: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Only orders for this customer ID."),
        productId: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe("Only orders that contain this product ID."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Page size (1-50). Defaults to 20."),
        cursor: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe("The nextCursor value from a previous list_orders call."),
      }),
      outputSchema: z.object({
        orders: z.array(z.record(z.string(), z.unknown())),
        rowCount: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        title: "List orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ dateFrom, dateTo, customerId, productId, limit, cursor }, context) => {
      const principal = getPrincipal(context);

      if (dateFrom !== undefined && !isIsoDate(dateFrom)) {
        return errorResult("dateFrom must be a real date in YYYY-MM-DD form.");
      }
      if (dateTo !== undefined && !isIsoDate(dateTo)) {
        return errorResult("dateTo must be a real date in YYYY-MM-DD form.");
      }
      if (dateFrom !== undefined && dateTo !== undefined && dateFrom > dateTo) {
        return errorResult("dateFrom must be on or before dateTo.");
      }
      const decoded = cursor === undefined ? undefined : decodeOrderCursor(cursor);
      if (cursor !== undefined && decoded === null) {
        return errorResult("That cursor is not valid. Call list_orders again without a cursor.");
      }

      try {
        return await forTenant({ databaseUrl: resolveDatabaseUrl(env), orgId: principal.orgId }, async (client) => {
          const page = await listOrders(client, principal.orgId, {
            dateFrom,
            dateTo,
            customerId,
            productId,
            limit: limit ?? 20,
            cursor: decoded ?? undefined,
          });
          const text = [
            `Returned ${page.rows.length} order(s) for this company.`,
            page.hasMore
              ? "More orders are available. Pass nextCursor to fetch the next page."
              : "No more orders match these filters.",
            "Orders (JSON):",
            JSON.stringify(page.rows, null, 2),
          ].join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: {
              orders: page.rows,
              rowCount: page.rows.length,
              hasMore: page.hasMore,
              nextCursor: page.nextCursor,
            },
          };
        });
      } catch (error) {
        if (error instanceof RecoverableDbError) return errorResult(error.message);
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get sales summary",
      description:
        "Summarize this company's sales by month, product or customer, with revenue, units (and orders for months and customers). Read-only. Use this when the user asks for totals or a high-level picture rather than a list of orders. Never pass SQL or a company ID; the company comes from the verified token.",
      inputSchema: z.object({
        groupBy: z
          .enum(SUMMARY_GROUPS)
          .describe("Summarize by 'month', 'product' or 'customer'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum groups to return (1-50). Defaults to 12."),
        dateFrom: z
          .string()
          .optional()
          .describe("Earliest order date to include, as YYYY-MM-DD (inclusive)."),
        dateTo: z
          .string()
          .optional()
          .describe("Latest order date to include, as YYYY-MM-DD (inclusive)."),
      }),
      outputSchema: z.object({
        groupBy: z.enum(SUMMARY_GROUPS),
        rows: z.array(z.record(z.string(), z.unknown())),
        rowCount: z.number().int(),
        truncated: z.boolean(),
      }),
      annotations: {
        title: "Get sales summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, limit, dateFrom, dateTo }, context) => {
      const principal = getPrincipal(context);

      if (dateFrom !== undefined && !isIsoDate(dateFrom)) {
        return errorResult("dateFrom must be a real date in YYYY-MM-DD form.");
      }
      if (dateTo !== undefined && !isIsoDate(dateTo)) {
        return errorResult("dateTo must be a real date in YYYY-MM-DD form.");
      }
      if (dateFrom !== undefined && dateTo !== undefined && dateFrom > dateTo) {
        return errorResult("dateFrom must be on or before dateTo.");
      }

      try {
        return await forTenant({ databaseUrl: resolveDatabaseUrl(env), orgId: principal.orgId }, async (client) => {
          const result = await getSalesSummary(client, principal.orgId, {
            groupBy: groupBy as SummaryGroup,
            limit: limit ?? 12,
            dateFrom,
            dateTo,
          });
          const text = [
            `Summarized sales by ${groupBy}; ${result.rows.length} group(s) for this company.`,
            "Rows (JSON):",
            JSON.stringify(result.rows, null, 2),
            capNote(result.truncated).trim(),
          ]
            .filter((line) => line.length > 0)
            .join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: {
              groupBy,
              rows: result.rows,
              rowCount: result.rows.length,
              truncated: result.truncated,
            },
          };
        });
      } catch (error) {
        if (error instanceof RecoverableDbError) return errorResult(error.message);
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "create_order",
    {
      title: "Create order",
      description:
        "Create one order and its line items for this company in a single transaction, copying each product's current price into the sale price. Use this when the user asks to record a new order. Requires an existing customer ID and one or more product IDs with quantities. Returns a clear, recoverable error when the customer or a product is not found or an item is invalid. Never pass SQL, a company ID, or a unit price; the company and prices come from the server.",
      inputSchema: z.object({
        customerId: z
          .string()
          .min(1)
          .max(100)
          .describe("The existing customer ID that places the order."),
        orderDate: z
          .string()
          .describe("The order date, as YYYY-MM-DD."),
        items: z
          .array(
            z.object({
              productId: z.string().min(1).max(100).describe("An existing product ID."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(100_000)
                .describe("Units ordered; a whole number greater than zero."),
            })
          )
          .min(1)
          .max(50)
          .describe("The order's line items. Each product may appear once."),
      }),
      outputSchema: z.object({
        order: z.record(z.string(), z.unknown()),
      }),
      annotations: {
        title: "Create order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, items }, context) => {
      const principal = getPrincipal(context);

      if (!isIsoDate(orderDate)) {
        return errorResult("orderDate must be a real date in YYYY-MM-DD form.");
      }
      if (new Set(items.map((item) => item.productId)).size !== items.length) {
        return errorResult("Each product can appear only once in an order.");
      }

      try {
        return await forTenant({ databaseUrl: resolveDatabaseUrl(env), orgId: principal.orgId }, async (client) => {
          const order = await createOrder(client, principal.orgId, {
            customerId,
            orderDate,
            items,
          });
          const text = [
            `Created order ${order.order_id} for ${order.customer_name} on ${order.order_date}.`,
            `Order total: ${order.order_total}.`,
            "Order (JSON):",
            JSON.stringify(order, null, 2),
          ].join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: { order },
          };
        });
      } catch (error) {
        if (error instanceof RecoverableDbError) return errorResult(error.message);
        return dbUnavailableResult();
      }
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

const ALLOWED_DCR_REDIRECT_URIS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);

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
    "user-agent": request.headers.get("user-agent") ?? "learn-mcp-step-06",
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
  async fetch(request: Request, authEnv: Env, ctx: ExecutionContext) {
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
} satisfies ExportedHandler<Env>;