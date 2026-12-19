import { ORDERS_TABLE_HTML, SALES_CHART_HTML, ORDER_FORM_HTML } from "./widgets";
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
  inviteCompanyMember,
  isOrganizationMember,
  listCompanyMembers,
  listUserOrganizations,
  ORG_CLAIM,
  removeCompanyMember,
  type AuthEnv,
  type CompanyMember,
  type Principal,
} from "./auth";
import { consentPage, selectOrganizationPage, signInPage } from "./ui";
import {
  DB_UNAVAILABLE_MESSAGE,
  RecoverableDbError,
  forTenant,
  withDatabase,
} from "./db";
import {
  getCompanyPlaybook,
  getCompanySettings,
  resolveTenantContext,
  updateCompanyPlaybook,
  updateCompanySettings,
  type ResolvedTenant,
  type TenantRouterEnv,
} from "./tenant";
import { attachSkills } from "./skills";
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

import { resolveEmbedder } from "./embeddings";
import {
  DEFAULT_POLICY_THRESHOLD,
  TEST_EMBEDDER_THRESHOLD,
  findProductsByMeaning,
  searchSalesPolicy,
  upsertPolicyDocument,
} from "./retrieval";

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

async function getTenant(context: { http?: { authInfo?: AuthInfo } }): Promise<ResolvedTenant> {
  const principal = getPrincipal(context);
  return resolveTenantContext(env as unknown as TenantRouterEnv, principal);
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
    { name: "learn-mcp-step-10", version: "1.0.0" },
    { capabilities: { logging: {} } }
  );

  // Registers the skills/list and skills/get methods, the skill:// resource
  // template and the extension capability. Must run before the server connects.
  attachSkills(server);

  server.registerTool(
    "describe_schema",
    {
      title: "Describe schema",
      description:
        "Show the sales database tables, columns, and keys for the signed-in company's routed database. Read-only. Never pass SQL or a company ID.",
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
      const tenant = await getTenant(context);
      try {
        return await withDatabase(tenant.databaseUrl, async (client) => {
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
          const pkLines = cappedPks.map((row) => `- ${String(row.table_name ?? "")}: ${String(row.columns ?? "")}`);
          const fkLines = cappedFks.map(
            (row) =>
              `- ${String(row.table_name ?? "")}.${String(row.column_name ?? "")} -> ${String(row.foreign_table_name ?? "")}.${String(row.foreign_column_name ?? "")}`
          );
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
        "Answer one of several fixed, named sales questions using a reviewed parameterized SQL query scoped to the signed-in user's company. Read-only. Never pass SQL or a company ID.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        limit: z.number().int().min(1).max(50).optional(),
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
      const tenant = await getTenant(context);
      try {
        return await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
          const result = await runNamedQuestion(client, tenant.orgId, question as QuestionName, limit ?? 10);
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
        "Compare the flat staging spreadsheet design with the normalized sales tables for one named question, scoped to the signed-in user's company. Read-only. Never pass SQL or a company ID.",
      inputSchema: z.object({
        question: z.enum(COMPARE_QUESTIONS),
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
      const tenant = await getTenant(context);
      try {
        return await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
          const result = await runCompare(client, tenant.orgId, question as CompareQuestion);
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
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List all companies the signed-in user belongs to and show which company this token is bound to. To work in a different company, reconnect and select that company at sign-in; no tool changes the active company of an existing token.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        activeOrgId: z.string(),
        companies: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            slug: z.string(),
            role: z.string(),
            active: z.boolean(),
          })
        ),
      }),
      annotations: {
        title: "List my companies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, context) => {
      const principal = getPrincipal(context);
      const orgs = await listUserOrganizations(env as AuthEnv, principal.userId);
      const companies = orgs.map((org) => ({
        ...org,
        active: org.id === principal.orgId,
      }));
      const text = [
        `Active company for this token: ${principal.orgId} (role: ${principal.role}).`,
        "Your companies:",
        ...companies.map(
          (c) => `- ${c.name} (${c.id}) ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â role: ${c.role}${c.active ? " [ACTIVE]" : ""}`
        ),
        "Note: A token speaks for one company for its entire lifetime. Reconnect the MCP server to switch companies.",
      ].join("\n");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { activeOrgId: principal.orgId, companies },
      };
    }
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in company's settings (currency, fiscal year start month, sales threshold). Read-only. Never pass a company ID.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        settings: z.object({
          org_id: z.string(),
          currency: z.string(),
          fiscal_year_start: z.number(),
          sales_threshold: z.number(),
        }),
        source: z.enum(["kv-cache", "database"]),
      }),
      annotations: {
        title: "Get company settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, context) => {
      const tenant = await getTenant(context);
      try {
        const result = await getCompanySettings(env as unknown as TenantRouterEnv, tenant);
        return {
          content: [
            {
              type: "text" as const,
              text: `Company settings (source: ${result.source}):\n${JSON.stringify(result.settings, null, 2)}`,
            },
          ],
          structuredContent: result,
        };
      } catch {
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Update the signed-in company's settings (currency, fiscal_year_start, sales_threshold). Admin only. Never pass a company ID.",
      inputSchema: z.object({
        currency: z.string().length(3).optional().describe("3-letter ISO currency code, e.g. USD, PKR, EUR."),
        fiscal_year_start: z.number().int().min(1).max(12).optional().describe("Starting month (1-12)."),
        sales_threshold: z.number().min(0).max(1_000_000_000).optional().describe("Alert threshold amount."),
      }),
      outputSchema: z.object({
        settings: z.object({
          org_id: z.string(),
          currency: z.string(),
          fiscal_year_start: z.number(),
          sales_threshold: z.number(),
        }),
      }),
      annotations: {
        title: "Update company settings",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscal_year_start, sales_threshold }, context) => {
      const tenant = await getTenant(context);
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return errorResult("Permission denied (403): only company admins can update company settings.");
      }
      try {
        const settings = await updateCompanySettings(env as unknown as TenantRouterEnv, tenant, {
          currency,
          fiscal_year_start,
          sales_threshold,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Updated company settings and cleared KV cache:\n${JSON.stringify(settings, null, 2)}`,
            },
          ],
          structuredContent: { settings },
        };
      } catch {
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "get_company_playbook",
    {
      title: "Get company playbook",
      description:
        "Read the signed-in company's playbook (sales target, product terms, sign-off steps) that the company-playbook skill quotes as data for the monthly sales review. Read-only. Never pass a company ID.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        playbook: z.object({
          sales_target: z.number(),
          product_terms: z.string(),
          signoff_steps: z.string(),
        }),
      }),
      annotations: {
        title: "Get company playbook",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, context) => {
      const tenant = await getTenant(context);
      try {
        const saved = await getCompanyPlaybook(tenant);
        const playbook = {
          sales_target: saved.sales_target,
          product_terms: saved.product_terms,
          signoff_steps: saved.signoff_steps,
        };
        return {
          content: [
            {
              type: "text" as const,
              text: `Company playbook:\n${JSON.stringify(playbook, null, 2)}`,
            },
          ],
          structuredContent: { playbook },
        };
      } catch {
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Update the signed-in company's playbook (sales target, product terms, sign-off steps) that the company-playbook skill quotes as data for the monthly sales review. Admin only. Never pass a company ID.",
      inputSchema: z.object({
        sales_target: z.number().min(0).max(1_000_000_000).optional().describe("Monthly sales target amount."),
        product_terms: z.string().max(500).optional().describe("Product or discount terms, at most 500 characters."),
        signoff_steps: z.string().max(500).optional().describe("Who signs off a review, at most 500 characters."),
      }),
      outputSchema: z.object({
        playbook: z.object({
          sales_target: z.number(),
          product_terms: z.string(),
          signoff_steps: z.string(),
        }),
      }),
      annotations: {
        title: "Update company playbook",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sales_target, product_terms, signoff_steps }, context) => {
      const tenant = await getTenant(context);
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return errorResult("Permission denied (403): only company admins can update the company playbook.");
      }
      if (sales_target === undefined && product_terms === undefined && signoff_steps === undefined) {
        return errorResult("Provide at least one of sales_target, product_terms or signoff_steps.");
      }
      try {
        const updated = await updateCompanyPlaybook(tenant, {
          sales_target,
          product_terms,
          signoff_steps,
        });
        const playbook = {
          sales_target: updated.sales_target,
          product_terms: updated.product_terms,
          signoff_steps: updated.signoff_steps,
        };
        return {
          content: [
            {
              type: "text" as const,
              text: `Updated the company playbook. The company-playbook skill now has new content, so clients will ask for approval again:\n${JSON.stringify(playbook, null, 2)}`,
            },
          ],
          structuredContent: { playbook },
        };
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
        "List the members and roles of the company bound to the signed-in token. Admin only. Never pass a company ID or user ID.",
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
        return errorResult("Permission denied (403): only company admins can list company members.");
      }

      let members: CompanyMember[];
      try {
        members = await listCompanyMembers(env as AuthEnv, principal.orgId);
      } catch {
        return errorResult("Company member directory is unavailable right now.");
      }

      const text =
        members.length === 0
          ? "No company members found."
          : `${members.length} company member(s):\n${members
              .map((member) => `- ${member.id} ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ${member.name} <${member.email}> (${member.role})`)
              .join("\n")}`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { members },
      };
    }
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite member",
      description:
        "Invite a user by email to the signed-in company with role 'member' or 'admin'. Admin only. Never pass a company ID.",
      inputSchema: z.object({
        email: z.string().email().describe("Email address of the person to invite."),
        role: z.enum(["member", "admin"]).default("member").describe("Role to assign in this company."),
      }),
      outputSchema: z.object({
        invitation: z.object({
          id: z.string(),
          email: z.string(),
          role: z.string(),
          status: z.string(),
        }),
      }),
      annotations: {
        title: "Invite member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }, context) => {
      const principal = getPrincipal(context);
      if (principal.role !== "admin" && principal.role !== "owner") {
        return errorResult("Permission denied (403): only company admins can invite members.");
      }
      try {
        const invitation = await inviteCompanyMember(
          env as AuthEnv,
          principal.orgId,
          principal.userId,
          email,
          role
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Invitation ${invitation.status} for ${invitation.email} as ${invitation.role}.`,
            },
          ],
          structuredContent: { invitation },
        };
      } catch {
        return errorResult("Could not create member invitation right now.");
      }
    }
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove member",
      description:
        "Remove a member from the signed-in company so their existing tokens lose access on the very next request. Admin only. Never pass a company ID.",
      inputSchema: z.object({
        memberUserId: z.string().min(1).describe("The user ID of the member to remove (from list_company_members)."),
      }),
      outputSchema: z.object({
        removed: z.boolean(),
        memberUserId: z.string(),
      }),
      annotations: {
        title: "Remove member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ memberUserId }, context) => {
      const principal = getPrincipal(context);
      if (principal.role !== "admin" && principal.role !== "owner") {
        return errorResult("Permission denied (403): only company admins can remove members.");
      }
      try {
        const removed = await removeCompanyMember(
          env as AuthEnv,
          principal.orgId,
          memberUserId,
          principal.userId
        );
        if (!removed) {
          return errorResult("Member not found in this company.");
        }
        return {
          content: [
            {
              type: "text" as const,
              text: `Removed user ${memberUserId} from company ${principal.orgId}. Their access is revoked immediately.`,
            },
          ],
          structuredContent: { removed: true, memberUserId },
        };
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : "Could not remove member.");
      }
    }
  );

  server.registerResource(
    "orders-table-ui",
    "ui://stockroom/orders-table.html",
    {
      title: "Orders Table Widget",
      description: "Interactive React table showing the signed-in company's orders.",
      mimeType: "text/html;profile=mcp-app",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/html;profile=mcp-app", text: ORDERS_TABLE_HTML }],
    })
  );

  server.registerResource(
    "sales-chart-ui",
    "ui://stockroom/sales-chart.html",
    {
      title: "Sales Chart Widget",
      description: "Interactive React bar chart summarizing the signed-in company's sales.",
      mimeType: "text/html;profile=mcp-app",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/html;profile=mcp-app", text: SALES_CHART_HTML }],
    })
  );

  server.registerResource(
    "order-form-ui",
    "ui://stockroom/order-form.html",
    {
      title: "Order Form Widget",
      description: "Interactive React form to create a new order through the host.",
      mimeType: "text/html;profile=mcp-app",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/html;profile=mcp-app", text: ORDER_FORM_HTML }],
    })
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      _meta: { ui: { resourceUri: "ui://stockroom/orders-table.html" } },
      description:
        "List this company's orders newest first, one page at a time, with optional filters and a cursor for the next page. Read-only. Never pass SQL or a company ID.",
      inputSchema: z.object({
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
        customerId: z.string().min(1).max(100).optional(),
        productId: z.string().min(1).max(100).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        cursor: z.string().min(1).max(512).optional(),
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
      const tenant = await getTenant(context);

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
        return await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
          const page = await listOrders(client, tenant.orgId, {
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
      _meta: { ui: { resourceUri: "ui://stockroom/sales-chart.html" } },
      description:
        "Summarize this company's sales by month, product or customer, with revenue, units and orders. Read-only. Never pass SQL or a company ID.",
      inputSchema: z.object({
        groupBy: z.enum(SUMMARY_GROUPS),
        limit: z.number().int().min(1).max(50).optional(),
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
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
      const tenant = await getTenant(context);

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
        return await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
          const result = await getSalesSummary(client, tenant.orgId, {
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
      _meta: { ui: { resourceUri: "ui://stockroom/order-form.html" } },
      description:
        "Create one order and its line items for this company in a single transaction. orderDate is YYYY-MM-DD, each product may appear once per order, and unit prices come from the catalog. Never pass SQL, a company ID, or a unit price.",
      inputSchema: z.object({
        customerId: z.string().min(1).max(100),
        orderDate: z.string(),
        items: z
          .array(
            z.object({
              productId: z.string().min(1).max(100),
              quantity: z.number().int().min(1).max(100_000),
            })
          )
          .min(1)
          .max(50),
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
      const tenant = await getTenant(context);

      if (!isIsoDate(orderDate)) {
        return errorResult("orderDate must be a real date in YYYY-MM-DD form.");
      }
      if (new Set(items.map((item) => item.productId)).size !== items.length) {
        return errorResult("Each product can appear only once in an order.");
      }

      try {
        return await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
          const order = await createOrder(client, tenant.orgId, {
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

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policy",
      description:
        "Search the signed-in company's sales policy documents by meaning (discounts, returns, credit terms). Read-only. Always cite the returned document_id and line number for every rule you use. When abstained is true, state plainly that the company's policies do not cover the question.",
      inputSchema: z.object({
        question: z.string().min(2).max(500),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        threshold: z.number(),
        passages: z.array(
          z.object({
            document_id: z.string(),
            title: z.string(),
            line: z.number().int(),
            content: z.string(),
            similarity: z.number(),
          })
        ),
        message: z.string(),
      }),
      annotations: {
        title: "Search sales policy",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }, context) => {
      const tenant = await getTenant(context);
      const runtimeEnv = env as unknown as {
        AI?: { run(model: string, inputs: { text: string[] }): Promise<{ data?: number[][] }> };
        USE_TEST_EMBEDDER?: string;
      };
      const embedder = resolveEmbedder(runtimeEnv);
      const threshold =
        runtimeEnv.USE_TEST_EMBEDDER === "true" || runtimeEnv.USE_TEST_EMBEDDER === "1"
          ? TEST_EMBEDDER_THRESHOLD
          : DEFAULT_POLICY_THRESHOLD;

      try {
        return await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
          const result = await searchSalesPolicy(client, tenant.orgId, question, embedder, threshold);
          const text = result.abstained
            ? `ABSTAINED (threshold ${result.threshold}): ${result.message}`
            : [
                result.message,
                ...result.passages.map(
                  (p) => `- [${p.document_id}:${p.line}] (similarity ${p.similarity}): ${p.content}`
                ),
              ].join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: result,
          };
        });
      } catch (error) {
        if (error instanceof RecoverableDbError) {
          return errorResult(error.message);
        }
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find products in the signed-in company's catalog by semantic meaning from their descriptions (for example, 'something for keeping vaccines cold'). Read-only. Cite the product_id and product_name you use.",
      inputSchema: z.object({
        query: z.string().min(2).max(500),
        limit: z.number().int().min(1).max(10).optional(),
      }),
      outputSchema: z.object({
        products: z.array(
          z.object({
            product_id: z.string(),
            product_name: z.string(),
            category: z.string(),
            unit_price: z.number(),
            description: z.string(),
            similarity: z.number(),
          })
        ),
      }),
      annotations: {
        title: "Find products by meaning",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }, context) => {
      const tenant = await getTenant(context);
      const runtimeEnv = env as unknown as {
        AI?: { run(model: string, inputs: { text: string[] }): Promise<{ data?: number[][] }> };
        USE_TEST_EMBEDDER?: string;
      };
      const embedder = resolveEmbedder(runtimeEnv);

      try {
        return await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
          const products = await findProductsByMeaning(client, tenant.orgId, query, embedder, limit ?? 5);
          const text =
            products.length === 0
              ? "No products with semantic descriptions found for this company."
              : [
                  `Found ${products.length} matching product(s) by meaning:`,
                  ...products.map(
                    (p) =>
                      `- ${p.product_name} (${p.product_id}, ${p.category}, ${p.unit_price}) [similarity ${p.similarity}]: ${p.description}`
                  ),
                ].join("\n");
          return {
            content: [{ type: "text" as const, text }],
            structuredContent: { products },
          };
        });
      } catch (error) {
        if (error instanceof RecoverableDbError) {
          return errorResult(error.message);
        }
        return dbUnavailableResult();
      }
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace policy document",
      description:
        "Admin only. Split a sales policy document into one passage per rule line, embed each rule, and atomically replace any previous version of that document for the signed-in company.",
      inputSchema: z.object({
        document_id: z.string().min(1).max(80),
        title: z.string().min(1).max(200),
        content: z.string().min(1).max(20000),
      }),
      outputSchema: z.object({
        documentId: z.string(),
        title: z.string(),
        passageCount: z.number().int(),
      }),
      annotations: {
        title: "Add or replace policy document",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ document_id, title, content }, context) => {
      const tenant = await getTenant(context);
      if (tenant.role !== "admin" && tenant.role !== "owner") {
        return errorResult("Forbidden (403): Only company admins can add or update policy documents.");
      }

      const runtimeEnv = env as unknown as {
        AI?: { run(model: string, inputs: { text: string[] }): Promise<{ data?: number[][] }> };
        USE_TEST_EMBEDDER?: string;
      };
      const embedder = resolveEmbedder(runtimeEnv);

      try {
        return await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
          const saved = await upsertPolicyDocument(
            client,
            tenant.orgId,
            document_id,
            title,
            content,
            embedder
          );
          return {
            content: [
              {
                type: "text" as const,
                text: `Saved policy document "${saved.title}" (${saved.documentId}) with ${saved.passageCount} indexed rule passage(s).`,
              },
            ],
            structuredContent: saved,
          };
        });
      } catch (error) {
        if (error instanceof RecoverableDbError) {
          return errorResult(error.message);
        }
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

  // Re-check membership and role on every request so removal/demotion takes effect immediately.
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
    token: "",
    clientId: typeof claims.azp === "string" ? claims.azp : "",
    scopes,
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(urls.resource),
    resourceMetadataUrl: urls.protectedResourceMetadata,
    extra: { principal },
  };
}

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
    "user-agent": request.headers.get("user-agent") ?? "learn-mcp-step-10",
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