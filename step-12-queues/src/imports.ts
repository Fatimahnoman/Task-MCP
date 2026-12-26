import { z } from "zod";
import { getMembershipRole, type AuthEnv } from "./auth";
import { RecoverableDbError, forTenant } from "./db";
import { createOrder, isIsoDate } from "./sales";
import {
  createTenantEnvelope,
  resolveTenantContext,
  type ResolvedTenant,
  type TenantRouterEnv,
} from "./tenant";

// Step-scoped names mean a later step copying this config never consumes this
// step's messages (a queue can have only one active consumer).
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-12-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-12-order-imports-dlq";

// The CSV travels inside the tool call, so it passes through the model's
// context. Keep both the bytes and the number of rows bounded.
export const MAX_CSV_BYTES = 64 * 1024;
export const MAX_CSV_ROWS = 250;
export const IMPORT_BATCH_ROWS = 50;
export const MAX_FAILED_ROWS_REPORTED = 20;

// Order creation is allowed for any active company member (see create_order).
export const IMPORT_ROLES = new Set(["member", "admin", "owner"]);
const EXPECTED_HEADER = ["customerId", "orderDate", "productId", "quantity"];

/** The smallest query surface the import store needs; pg.Client satisfies it. */
export type ImportQuerier = {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[] }>;
};

export type ParsedImportRow = {
  rowNumber: number;
  customerId: string;
  orderDate: string;
  productId: string;
  quantity: string;
};

export const ImportRowPayloadSchema = z.object({
  rowNumber: z.number().int().min(2),
  customerId: z.string().max(100),
  orderDate: z.string().max(40),
  productId: z.string().max(100),
  quantity: z.string().max(20),
});

export const ImportBatchPayloadSchema = z.object({
  importId: z.string().min(1).max(100),
  batchIndex: z.number().int().min(0),
  rows: z.array(ImportRowPayloadSchema).min(1).max(IMPORT_BATCH_ROWS),
});

export const ImportEnvelopeSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  requestId: z.string().min(1),
  payload: ImportBatchPayloadSchema,
});

export type ImportEnvelope = z.infer<typeof ImportEnvelopeSchema>;

export type ImportStatus = "queued" | "running" | "done" | "refused";

export type ImportRecord = {
  import_id: string;
  started_by: string;
  status: ImportStatus;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  refused_reason: string | null;
};

export type ImportStatusResult = {
  importId: string;
  status: ImportStatus;
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  finished: boolean;
  refusedReason: string | null;
  failures: Array<{ rowNumber: number; error: string }>;
  failuresTruncated: boolean;
};

/**
 * One import's data access, bound to a company by the tenant transaction.
 * Every statement includes org_id so row-level security checks it as well.
 */
export type ImportStore = {
  createImport(startedBy: string, totalRows: number): Promise<void>;
  findImport(): Promise<ImportRecord | null>;
  claimRow(rowNumber: number): Promise<boolean>;
  recordFailure(rowNumber: number, error: string): Promise<void>;
  refreshCounters(): Promise<void>;
  refuseImport(reason: string): Promise<void>;
  markDlqRowsFailed(rowNumbers: number[], error: string): Promise<void>;
  getStatus(): Promise<ImportStatusResult | null>;
};

export function createImportStore(
  client: ImportQuerier,
  orgId: string,
  importId: string
): ImportStore {
  return {
    async createImport(startedBy, totalRows) {
      await client.query(
        `INSERT INTO app.imports (org_id, import_id, started_by, status, total_rows)
         VALUES ($1, $2, $3, 'queued', $4)`,
        [orgId, importId, startedBy, totalRows]
      );
    },

    async findImport() {
      const res = await client.query<{
        import_id: string;
        started_by: string;
        status: ImportStatus;
        total_rows: number;
        rows_done: number;
        rows_failed: number;
        refused_reason: string | null;
      }>(
        `SELECT import_id, started_by, status, total_rows, rows_done, rows_failed, refused_reason
           FROM app.imports
          WHERE org_id = $1 AND import_id = $2`,
        [orgId, importId]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        import_id: row.import_id,
        started_by: row.started_by,
        status: row.status,
        total_rows: Number(row.total_rows),
        rows_done: Number(row.rows_done),
        rows_failed: Number(row.rows_failed),
        refused_reason: row.refused_reason ?? null,
      };
    },

    /**
     * Idempotency guard. A primary-key conflict means a prior delivery already
     * handled this row, so RETURNING gives no row and the caller skips it.
     */
    async claimRow(rowNumber) {
      const res = await client.query(
        `INSERT INTO app.import_rows (org_id, import_id, row_number, status)
         VALUES ($1, $2, $3, 'done')
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING
         RETURNING row_number`,
        [orgId, importId, rowNumber]
      );
      return res.rows.length > 0;
    },

    async recordFailure(rowNumber, error) {
      await client.query(
        `UPDATE app.import_rows
            SET status = 'failed', error = $4, updated_at = now()
          WHERE org_id = $1 AND import_id = $2 AND row_number = $3`,
        [orgId, importId, rowNumber, error.slice(0, 500)]
      );
    },

    /** Recompute counters from import_rows so redelivery cannot double-count. */
    async refreshCounters() {
      await client.query(
        `WITH counts AS (
           SELECT count(*) FILTER (WHERE status = 'done')::int AS done,
                  count(*) FILTER (WHERE status = 'failed')::int AS failed
             FROM app.import_rows
            WHERE org_id = $1 AND import_id = $2
         )
         UPDATE app.imports AS i
            SET rows_done = counts.done,
                rows_failed = counts.failed,
                status = CASE
                  WHEN i.status = 'refused' THEN 'refused'
                  WHEN counts.done + counts.failed >= i.total_rows THEN 'done'
                  WHEN counts.done + counts.failed > 0 THEN 'running'
                  ELSE i.status
                END,
                finished_at = CASE
                  WHEN i.status <> 'refused'
                   AND counts.done + counts.failed >= i.total_rows THEN now()
                  ELSE i.finished_at
                END
           FROM counts
          WHERE i.org_id = $1 AND i.import_id = $2`,
        [orgId, importId]
      );
    },

    async refuseImport(reason) {
      await client.query(
        `UPDATE app.imports
            SET status = 'refused', refused_reason = $3, finished_at = now()
          WHERE org_id = $1 AND import_id = $2 AND status NOT IN ('done', 'refused')`,
        [orgId, importId, reason.slice(0, 500)]
      );
    },

    async markDlqRowsFailed(rowNumbers, error) {
      for (const rowNumber of rowNumbers) {
        await client.query(
          `INSERT INTO app.import_rows (org_id, import_id, row_number, status, error)
           VALUES ($1, $2, $3, 'failed', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [orgId, importId, rowNumber, error.slice(0, 500)]
        );
      }
    },

    async getStatus() {
      const rec = await this.findImport();
      if (!rec) return null;
      const failures = await client.query<{ row_number: number; error: string | null }>(
        `SELECT row_number, error
           FROM app.import_rows
          WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
          ORDER BY row_number
          LIMIT $3`,
        [orgId, importId, MAX_FAILED_ROWS_REPORTED]
      );
      return {
        importId: rec.import_id,
        status: rec.status,
        totalRows: rec.total_rows,
        rowsDone: rec.rows_done,
        rowsFailed: rec.rows_failed,
        finished: rec.status === "done" || rec.status === "refused",
        refusedReason: rec.refused_reason,
        failures: failures.rows.map((row) => ({
          rowNumber: Number(row.row_number),
          error: row.error ?? "Unknown error",
        })),
        failuresTruncated: rec.rows_failed > failures.rows.length,
      };
    },
  };
}

/** Split one CSV line, supporting quoted fields and escaped double quotes. */
function splitCsvLine(line: string, lineNumber: number): string[] {
  const fields: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(field.trim());
      field = "";
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    throw new RecoverableDbError(`CSV line ${lineNumber} has an unclosed quote.`);
  }
  fields.push(field.trim());
  return fields;
}

/**
 * Parse the CSV for the producer. Header and shape errors are reported to the
 * caller immediately; bad values stay in the rows so the consumer can record a
 * clear per-row failure in get_import_status.
 */
export function parseOrdersCsv(csv: string): ParsedImportRow[] {
  if (new TextEncoder().encode(csv).length > MAX_CSV_BYTES) {
    throw new RecoverableDbError(
      `CSV is too large (max ${MAX_CSV_BYTES / 1024} KB). Split it into smaller files.`
    );
  }
  const lines = csv.replace(/\r\n/g, "\n").split("\n");
  const header = splitCsvLine(lines[0] ?? "", 1);
  if (header.length !== EXPECTED_HEADER.length || header.some((col, i) => col !== EXPECTED_HEADER[i])) {
    throw new RecoverableDbError(
      `CSV header must be ${EXPECTED_HEADER.join(",")} (exactly those four columns, in that order).`
    );
  }

  const rows: ParsedImportRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    const fields = splitCsvLine(lines[i], i + 1);
    if (fields.length !== EXPECTED_HEADER.length) {
      throw new RecoverableDbError(
        `CSV line ${i + 1} must have ${EXPECTED_HEADER.length} columns, found ${fields.length}.`
      );
    }
    rows.push({
      rowNumber: i + 1,
      customerId: fields[0],
      orderDate: fields[1],
      productId: fields[2],
      quantity: fields[3],
    });
    if (rows.length > MAX_CSV_ROWS) {
      throw new RecoverableDbError(`CSV has more than ${MAX_CSV_ROWS} data rows. Split it into smaller files.`);
    }
  }
  if (rows.length === 0) {
    throw new RecoverableDbError("CSV has a header but no order rows.");
  }
  return rows;
}

/** Split rows into batches of 50, each wrapped in the step 7 tenant envelope. */
export function buildImportMessages(
  ctx: { orgId: string; userId: string },
  importId: string,
  rows: ParsedImportRow[]
): ImportEnvelope[] {
  const requestId = crypto.randomUUID();
  const messages: ImportEnvelope[] = [];
  for (let i = 0; i < rows.length; i += IMPORT_BATCH_ROWS) {
    messages.push(
      createTenantEnvelope(
        ctx,
        {
          importId,
          batchIndex: messages.length,
          rows: rows.slice(i, i + IMPORT_BATCH_ROWS),
        },
        requestId
      )
    );
  }
  return messages;
}

export type ImportProducerEnv = TenantRouterEnv & {
  ORDER_IMPORTS: Queue;
};

export type StartImportResult = {
  importId: string;
  rowsQueued: number;
  batches: number;
  status: "queued";
};

/** Validate, record the import, enqueue its batches, and answer right away. */
export async function startImport(
  env: ImportProducerEnv,
  tenant: ResolvedTenant,
  csv: string
): Promise<StartImportResult> {
  const rows = parseOrdersCsv(csv);
  const importId = crypto.randomUUID();
  const messages = buildImportMessages(tenant, importId, rows);
  const context = { databaseUrl: tenant.databaseUrl, orgId: tenant.orgId };

  await forTenant(context, (client) =>
    createImportStore(client as unknown as ImportQuerier, tenant.orgId, importId).createImport(
      tenant.userId,
      rows.length
    )
  );

  try {
    await env.ORDER_IMPORTS.sendBatch(
      messages.map((body) => ({ body, contentType: "json" as const }))
    );
  } catch (error) {
    // Don't leave the model polling an import whose messages never enrolled.
    try {
      await forTenant(context, (client) =>
        createImportStore(client as unknown as ImportQuerier, tenant.orgId, importId).refuseImport(
          "Could not enqueue import batches. Try the import again."
        )
      );
    } catch {
      // Keep the original enqueue error as the cause.
    }
    throw error;
  }

  return { importId, rowsQueued: rows.length, batches: messages.length, status: "queued" };
}

/** Read one company's import status and a capped sample of failed rows. */
export async function getImportStatus(
  tenant: ResolvedTenant,
  importId: string
): Promise<ImportStatusResult> {
  return forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
    const status = await createImportStore(
      client as unknown as ImportQuerier,
      tenant.orgId,
      importId
    ).getStatus();
    if (!status) throw new RecoverableDbError("Import not found.");
    return status;
  });
}

export type ImportConsumerEnv = TenantRouterEnv & AuthEnv;

/** Injectable dependencies so the consumer can be tested without Postgres. */
export type ImportConsumerDeps = {
  forTenant?: typeof forTenant;
  resolveTenant?: typeof resolveTenantContext;
  getMembershipRole?: typeof getMembershipRole;
  createOrder?: typeof createOrder;
  createImportStore?: typeof createImportStore;
};

export type BatchOutcome =
  | { outcome: "processed"; rowsDone: number; rowsFailed: number }
  | { outcome: "refused"; reason: string }
  | { outcome: "unknown" };

function validateImportRow(row: z.infer<typeof ImportRowPayloadSchema>): string | null {
  if (!row.customerId.trim()) return "customerId is required.";
  if (!row.productId.trim()) return "productId is required.";
  if (!isIsoDate(row.orderDate)) {
    return `orderDate "${row.orderDate}" must be a real YYYY-MM-DD date.`;
  }
  const raw = row.quantity.trim();
  const quantity = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(quantity) || quantity < 1 || quantity > 100_000) {
    return `quantity "${row.quantity}" must be a whole number from 1 to 100000.`;
  }
  return null;
}

/** Process one validated queue message inside the tenant's RLS transaction. */
export async function consumeImportBatch(
  env: ImportConsumerEnv,
  envelope: ImportEnvelope,
  deps: ImportConsumerDeps = {}
): Promise<BatchOutcome> {
  const runForTenant = deps.forTenant ?? forTenant;
  const resolveTenant = deps.resolveTenant ?? resolveTenantContext;
  const readRole = deps.getMembershipRole ?? getMembershipRole;
  const insertOrder = deps.createOrder ?? createOrder;
  const makeStore = deps.createImportStore ?? createImportStore;

  const tenant = await resolveTenant(env, {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: "",
  });
  return runForTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, async (client) => {
    const store = makeStore(client as unknown as ImportQuerier, tenant.orgId, envelope.payload.importId);
    const record = await store.findImport();
    // RLS hides other companies' rows, so an unknown import or a mismatched
    // starter is acknowledged with no writes.
    if (!record) return { outcome: "unknown" as const };
    if (record.started_by !== envelope.userId) {
      return { outcome: "refused" as const, reason: "Import was started by another user." };
    }
    if (record.status === "refused") {
      return { outcome: "refused" as const, reason: record.refused_reason ?? "Import refused." };
    }
    if (record.status === "done") {
      return { outcome: "processed" as const, rowsDone: 0, rowsFailed: 0 };
    }

    // Authority at run time: now that the starter is verified against the
    // import record, re-read their membership in the auth database right
    // before any row is written. Removal or demotion refuses the import.
    const role = await readRole(env, envelope.userId, envelope.orgId);
    if (!role || !IMPORT_ROLES.has(role)) {
      const reason = role
        ? `Import refused: role "${role}" may not import orders.`
        : "Import refused: the user is no longer a member of this company.";
      await store.refuseImport(reason);
      return { outcome: "refused" as const, reason };
    }

    let rowsDone = 0;
    let rowsFailed = 0;
    for (const row of envelope.payload.rows) {
      // Claim the (org_id, import_id, row_number) key before inserting. A
      // redelivered message finds the claim already present and skips the row.
      if (!(await store.claimRow(row.rowNumber))) continue;

      const validationError = validateImportRow(row);
      if (validationError) {
        await store.recordFailure(row.rowNumber, validationError);
        rowsFailed++;
        continue;
      }

      // Deterministic order id derived from the import and CSV line number.
      const orderId = `IMP-${envelope.payload.importId}-${row.rowNumber}`;
      try {
        await insertOrder(client, tenant.orgId, {
          orderId,
          customerId: row.customerId,
          orderDate: row.orderDate,
          items: [{ productId: row.productId, quantity: Number(row.quantity) }],
        });
        rowsDone++;
      } catch (error) {
        if (error instanceof RecoverableDbError) {
          await store.recordFailure(row.rowNumber, error.message);
          rowsFailed++;
        } else {
          // Transient error: rolling back the tenant transaction also rolls
          // back the claim, so a retry can safely start over.
          throw error;
        }
      }
    }
    await store.refreshCounters();
    return { outcome: "processed" as const, rowsDone, rowsFailed };
  });
}

/** A dead-letter message exhausted retries: mark its rows failed and finish. */
export async function consumeImportDlq(
  env: ImportConsumerEnv,
  envelope: ImportEnvelope,
  deps: ImportConsumerDeps = {}
): Promise<BatchOutcome> {
  const runForTenant = deps.forTenant ?? forTenant;
  const resolveTenant = deps.resolveTenant ?? resolveTenantContext;
  const makeStore = deps.createImportStore ?? createImportStore;
  const tenant = await resolveTenant(env, {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: "",
  });
  return runForTenant({ databaseUrl: tenant.databaseUrl, orgId: envelope.orgId }, async (client) => {
    const store = makeStore(client as unknown as ImportQuerier, tenant.orgId, envelope.payload.importId);
    if (!(await store.findImport())) return { outcome: "unknown" as const };
    await store.markDlqRowsFailed(
      envelope.payload.rows.map((row) => row.rowNumber),
      "This batch exhausted queue retries and moved to the dead-letter queue."
    );
    await store.refreshCounters();
    return { outcome: "processed" as const, rowsDone: 0, rowsFailed: envelope.payload.rows.length };
  });
}

function safeErrorLog(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted-database-url]");
  }
  return "Unknown error";
}

/**
 * The Worker's queue() handler. Malformed messages are acked because a retry
 * can never fix them; transient database errors call msg.retry() so Cloudflare
 * retries them and eventually moves them to the DLQ.
 */
export async function handleQueueBatch(
  batch: MessageBatch,
  env: ImportConsumerEnv,
  deps: ImportConsumerDeps = {}
): Promise<void> {
  for (const message of batch.messages) {
    let envelope: ImportEnvelope;
    try {
      const raw = typeof message.body === "string" ? JSON.parse(message.body) : message.body;
      envelope = ImportEnvelopeSchema.parse(raw);
    } catch {
      console.error("Dropping malformed import queue message.");
      message.ack();
      continue;
    }

    try {
      const outcome =
        batch.queue === ORDER_IMPORTS_DLQ
          ? await consumeImportDlq(env, envelope, deps)
          : await consumeImportBatch(env, envelope, deps);
      if (outcome.outcome === "refused") {
        console.error(`Import ${envelope.payload.importId} refused: ${outcome.reason}`);
      }
      message.ack();
    } catch (error) {
      console.error(`Import queue message failed: ${safeErrorLog(error)}`);
      message.retry({ delaySeconds: 30 });
    }
  }
}
