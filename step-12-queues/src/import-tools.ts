import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Principal } from "./auth";
import { RecoverableDbError } from "./db";
import {
  MAX_CSV_BYTES,
  getImportStatus,
  parseOrdersCsv,
  startImport,
  type ImportProducerEnv,
  type ImportStatusResult,
} from "./imports";
import type { ToolErrorResult } from "./rate-limit";
import type { ResolvedTenant } from "./tenant";

type Context = { http?: { authInfo?: AuthInfo } };

type Deps = {
  getPrincipal: (context: Context) => Principal;
  getTenant: (context: Context) => Promise<ResolvedTenant>;
  consumeWriteFor: (principal: Principal) => Promise<ToolErrorResult | null>;
  env: ImportProducerEnv;
};

const fail = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true,
});

const annotations = (title: string, readOnly: boolean, idempotent: boolean) => ({
  title,
  readOnlyHint: readOnly,
  destructiveHint: false,
  idempotentHint: idempotent,
  openWorldHint: false,
});

function statusText(status: ImportStatusResult): string {
  const lines = [
    `Import ${status.importId}: ${status.status} (${status.rowsDone} done, ${status.rowsFailed} failed of ${status.totalRows} rows).`,
  ];
  if (status.refusedReason) lines.push(status.refusedReason);
  if (status.failures.length > 0) {
    lines.push("Failed rows (up to 20):");
    for (const row of status.failures) {
      lines.push(`- row ${row.rowNumber}: ${row.error}`);
    }
  }
  if (status.failuresTruncated) {
    lines.push("More failed rows exist; the list was capped to keep this answer small.");
  }
  return lines.join("\n");
}

/** Bulk order import tools. The company always comes from the verified token. */
export function registerImportTools(
  server: McpServer,
  { getPrincipal, getTenant, consumeWriteFor, env }: Deps
): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders",
      description:
        "Queue a CSV of orders for background import into the signed-in company's database. The CSV header must be customerId,orderDate,productId,quantity (YYYY-MM-DD dates, whole-number quantities). Returns an importId right away; call get_import_status until finished. Keep the CSV under 64 KB and 250 rows. Never pass SQL, a company ID, or a user ID.",
      inputSchema: z.object({ csv: z.string().min(1).max(MAX_CSV_BYTES) }),
      outputSchema: z.object({
        importId: z.string(),
        rowsQueued: z.number().int(),
        batches: z.number().int(),
        status: z.literal("queued"),
      }),
      annotations: annotations("Bulk import orders", false, false),
    },
    async ({ csv }, context) => {
      const rateLimited = await consumeWriteFor(getPrincipal(context));
      if (rateLimited) return rateLimited;

      try {
        // Check the header and size before touching the database or queue.
        parseOrdersCsv(csv);
      } catch (error) {
        if (error instanceof RecoverableDbError) return fail(error.message);
        throw error;
      }

      const tenant = await getTenant(context);
      try {
        const result = await startImport(env, tenant, csv);
        return {
          content: [
            {
              type: "text" as const,
              text: `Queued ${result.rowsQueued} order row(s) in ${result.batches} batch(es). Import ID: ${result.importId}. Call get_import_status with this ID to check progress and failed rows.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof RecoverableDbError) return fail(error.message);
        return fail("Database unavailable. Try the import again, and check the server's database connection.");
      }
    }
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get import status",
      description:
        "Report rows done, rows failed with reasons, and whether a bulk order import is finished, for the signed-in user's imports only. Read-only. Never pass a company ID or a user ID.",
      inputSchema: z.object({ importId: z.string().min(1).max(100) }),
      outputSchema: z.object({
        importId: z.string(),
        status: z.enum(["queued", "running", "done", "refused"]),
        totalRows: z.number().int(),
        rowsDone: z.number().int(),
        rowsFailed: z.number().int(),
        finished: z.boolean(),
        refusedReason: z.string().nullable(),
        failures: z.array(z.object({ rowNumber: z.number().int(), error: z.string() })),
        failuresTruncated: z.boolean(),
      }),
      annotations: annotations("Get import status", true, true),
    },
    async ({ importId }, context) => {
      const tenant = await getTenant(context);
      try {
        const status = await getImportStatus(tenant, importId);
        return {
          content: [{ type: "text" as const, text: statusText(status) }],
          structuredContent: status,
        };
      } catch (error) {
        if (error instanceof RecoverableDbError) return fail(error.message);
        return fail("Database unavailable. Try again, and check the server's database connection.");
      }
    }
  );
}
