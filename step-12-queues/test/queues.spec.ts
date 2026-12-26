import { describe, expect, it } from "vitest";
import { RecoverableDbError, type DbClient } from "../src/db";
import {
  IMPORT_ROLES,
  ORDER_IMPORTS_DLQ,
  ORDER_IMPORTS_QUEUE,
  buildImportMessages,
  handleQueueBatch,
  parseOrdersCsv,
  type ImportConsumerEnv,
  type ImportEnvelope,
  type ImportStore,
  type ImportStatusResult,
} from "../src/imports";
import { callTool, createFixture, errorText, type Fixture } from "./helpers";

type ImportStatus = "queued" | "running" | "done" | "refused";

type ImportRecordState = {
  org_id: string;
  import_id: string;
  started_by: string;
  status: ImportStatus;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  refused_reason: string | null;
};

type RowState = { status: "done" | "failed"; error: string | null };

type ImportTestState = {
  imports: Map<string, ImportRecordState>;
  rows: Map<string, RowState>;
  orders: string[];
  customers: Set<string>;
  products: Set<string>;
  members: Map<string, string>;
  transientFailure: boolean;
};

const TEST_DATABASE_URL = "postgres://test-only/tenant-router";

function rowKey(orgId: string, importId: string, rowNumber: number): string {
  return `${orgId}|${importId}|${rowNumber}`;
}

function importKey(orgId: string, importId: string): string {
  return `${orgId}|${importId}`;
}

/** In-memory stand-in for app.imports and app.import_rows (RLS-bound by orgId). */
class MemoryImportStore implements ImportStore {
  constructor(
    private state: ImportTestState,
    private orgId: string,
    private importId: string
  ) {}

  private record(): ImportRecordState | undefined {
    return this.state.imports.get(importKey(this.orgId, this.importId));
  }

  private refresh(): void {
    const rec = this.record();
    if (!rec) return;
    let done = 0;
    let failed = 0;
    for (const [key, row] of this.state.rows) {
      if (!key.startsWith(`${this.orgId}|${this.importId}|`)) continue;
      if (row.status === "done") done++;
      if (row.status === "failed") failed++;
    }
    rec.rows_done = done;
    rec.rows_failed = failed;
    if (rec.status !== "refused") {
      if (done + failed >= rec.total_rows) {
        rec.status = "done";
      } else if (done + failed > 0) {
        rec.status = "running";
      }
    }
  }

  async createImport(startedBy: string, totalRows: number): Promise<void> {
    this.state.imports.set(importKey(this.orgId, this.importId), {
      org_id: this.orgId,
      import_id: this.importId,
      started_by: startedBy,
      status: "queued",
      total_rows: totalRows,
      rows_done: 0,
      rows_failed: 0,
      refused_reason: null,
    });
  }

  async findImport() {
    const rec = this.record();
    return rec ? { ...rec } : null;
  }

  async claimRow(rowNumber: number): Promise<boolean> {
    const key = rowKey(this.orgId, this.importId, rowNumber);
    if (this.state.rows.has(key)) return false;
    this.state.rows.set(key, { status: "done", error: null });
    return true;
  }

  async recordFailure(rowNumber: number, error: string): Promise<void> {
    this.state.rows.set(rowKey(this.orgId, this.importId, rowNumber), {
      status: "failed",
      error,
    });
  }

  async refreshCounters(): Promise<void> {
    this.refresh();
  }

  async refuseImport(reason: string): Promise<void> {
    const rec = this.record();
    if (!rec || rec.status === "done" || rec.status === "refused") return;
    rec.status = "refused";
    rec.refused_reason = reason;
  }

  async markDlqRowsFailed(rowNumbers: number[], error: string): Promise<void> {
    for (const rowNumber of rowNumbers) {
      const key = rowKey(this.orgId, this.importId, rowNumber);
      if (!this.state.rows.has(key)) {
        this.state.rows.set(key, { status: "failed", error });
      }
    }
  }

  async getStatus(): Promise<ImportStatusResult | null> {
    const rec = this.record();
    if (!rec) return null;
    const failures = [...this.state.rows.entries()]
      .filter(([key, row]) => key.startsWith(`${this.orgId}|${this.importId}|`) && row.status === "failed")
      .sort(([a], [b]) => Number(a.split("|")[2]) - Number(b.split("|")[2]))
      .slice(0, 20)
      .map(([key, row]) => ({
        rowNumber: Number(key.split("|")[2]),
        error: row.error ?? "Unknown error",
      }));
    return {
      importId: rec.import_id,
      status: rec.status,
      totalRows: rec.total_rows,
      rowsDone: rec.rows_done,
      rowsFailed: rec.rows_failed,
      finished: rec.status === "done" || rec.status === "refused",
      refusedReason: rec.refused_reason,
      failures,
      failuresTruncated: rec.rows_failed > failures.length,
    };
  }
}

function testHarness() {
  const state: ImportTestState = {
    imports: new Map(),
    rows: new Map(),
    orders: [],
    customers: new Set(),
    products: new Set(),
    members: new Map(),
    transientFailure: false,
  };
  const env = { DATABASE_URL: TEST_DATABASE_URL } as unknown as ImportConsumerEnv;
  const deps = {
    forTenant: (async <T>(
      context: { databaseUrl: string | undefined; orgId: string },
      fn: (client: DbClient) => Promise<T>
    ): Promise<T> => {
      if (!context.databaseUrl || !context.orgId) {
        throw new Error("A tenant transaction requires both databaseUrl and orgId.");
      }
      // Mirror forTenant's BEGIN / ROLLBACK so a failed batch leaves no claims.
      const snapshot = {
        imports: new Map([...state.imports].map(([k, v]) => [k, { ...v }])),
        rows: new Map([...state.rows].map(([k, v]) => [k, { ...v }])),
        orders: [...state.orders],
      };
      try {
        return await fn({} as DbClient);
      } catch (error) {
        state.imports.clear();
        state.rows.clear();
        state.orders.length = 0;
        for (const [k, v] of snapshot.imports) state.imports.set(k, v);
        for (const [k, v] of snapshot.rows) state.rows.set(k, v);
        state.orders.push(...snapshot.orders);
        throw error;
      }
    }) as typeof import("../src/db").forTenant,
    getMembershipRole: (async (_env, userId: string, orgId: string) =>
      state.members.get(`${orgId}|${userId}`) ?? null) as typeof import("../src/auth").getMembershipRole,
    createImportStore: ((_client, orgId: string, importId: string) =>
      new MemoryImportStore(state, orgId, importId)) as unknown as typeof import("../src/imports").createImportStore,
    createOrder: (async (_client, orgId: string, input: { orderId?: string; customerId: string; items: Array<{ productId: string }> }) => {
      if (state.transientFailure) throw new Error("Simulated transient database failure.");
      if (!state.customers.has(`${orgId}|${input.customerId}`)) {
        throw new RecoverableDbError("Customer not found.");
      }
      for (const item of input.items) {
        if (!state.products.has(`${orgId}|${item.productId}`)) {
          throw new RecoverableDbError("One or more products were not found.");
        }
      }
      const orderId = input.orderId ?? "UNEXPECTED";
      if (state.orders.includes(orderId)) {
        throw new Error(`Duplicate order insert attempted: ${orderId}`);
      }
      state.orders.push(orderId);
      return { order_id: orderId } as Awaited<ReturnType<typeof import("../src/sales").createOrder>>;
    }) as typeof import("../src/sales").createOrder,
  };
  return { state, env, deps };
}

function makeBatch(
  queue: string,
  bodies: Array<ImportEnvelope | unknown>
): { batch: MessageBatch; acked: number[]; retried: number[] } {
  const acked: number[] = [];
  const retried: number[] = [];
  const messages = bodies.map((body, idx) => ({
    id: `msg-${idx}`,
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: () => acked.push(idx),
    retry: () => retried.push(idx),
  })) as unknown as MessageBatch["messages"];
  return {
    batch: {
      queue,
      messages,
      ackAll: () => {},
      retryAll: () => {},
      metadata: { backlogCount: 0, backlogBytes: 0 },
    },
    acked,
    retried,
  };
}

function csvRow(customerId: string, orderDate: string, productId: string, quantity: string): string {
  return `${customerId},${orderDate},${productId},${quantity}`;
}

const HEADER = "customerId,orderDate,productId,quantity";

function seedImport(
  state: ImportTestState,
  options: { orgId: string; userId: string; importId: string; csv: string; role?: string }
): ImportEnvelope[] {
  state.members.set(`${options.orgId}|${options.userId}`, options.role ?? "member");
  const rows = parseOrdersCsv(options.csv);
  state.imports.set(importKey(options.orgId, options.importId), {
    org_id: options.orgId,
    import_id: options.importId,
    started_by: options.userId,
    status: "queued",
    total_rows: rows.length,
    rows_done: 0,
    rows_failed: 0,
    refused_reason: null,
  });
  return buildImportMessages(options, options.importId, rows);
}

describe("Step 12 Queue consumers", () => {
  it("parses CSV headers and quoted fields, and rejects bad shapes", () => {
    const rows = parseOrdersCsv(`${HEADER}\nC-1,2026-12-01,P-1,2\n"Acme, Inc.",2026-12-02,P-2,3\n`);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      rowNumber: 2,
      customerId: "C-1",
      orderDate: "2026-12-01",
      productId: "P-1",
      quantity: "2",
    });
    expect(rows[1]).toEqual({
      rowNumber: 3,
      customerId: "Acme, Inc.",
      orderDate: "2026-12-02",
      productId: "P-2",
      quantity: "3",
    });
    expect(() => parseOrdersCsv("wrong,header\nC-1,2026-12-01,P-1,2")).toThrow(RecoverableDbError);
    expect(() => parseOrdersCsv(`${HEADER}\nC-1,2026-12-01,P-1`)).toThrow(RecoverableDbError);
    expect(() => parseOrdersCsv(HEADER)).toThrow(RecoverableDbError);
  });

  it("rejects a bad CSV header through bulk_import_orders without touching the queue", async () => {
    const fixture: Fixture = await createFixture({ role: "member", label: "csv" });
    const result = await callTool("bulk_import_orders", { csv: "a,b\n1,2" }, fixture.token);
    expect(result.result?.isError).toBe(true);
    expect(errorText(result)).toContain("CSV header must be");
  });

  it("stays idempotent when the same message is delivered twice", async () => {
    const { state, env, deps } = testHarness();
    const orgId = "org_idempotent";
    const userId = "user_1";
    const importId = "imp-duplicate";
    state.customers.add(`${orgId}|C-1`);
    state.products.add(`${orgId}|P-1`);
    state.members.set(`${orgId}|${userId}`, "member");
    const messages = seedImport(state, {
      orgId, userId, importId,
      csv: `${HEADER}\n${csvRow("C-1", "2026-12-01", "P-1", "2")}\n${csvRow("C-1", "2026-12-02", "P-1", "3")}`,
    });
    expect(messages).toHaveLength(1);

    const { batch, acked, retried } = makeBatch(ORDER_IMPORTS_QUEUE, [messages[0], messages[0]]);
    await handleQueueBatch(batch, env, deps);

    expect(acked).toEqual([0, 1]);
    expect(retried).toEqual([]);
    expect(state.orders).toEqual([`IMP-${importId}-2`, `IMP-${importId}-3`]);
    const status = await new MemoryImportStore(state, orgId, importId).getStatus();
    expect(status?.status).toBe("done");
    expect(status?.rowsDone).toBe(2);
    expect(status?.rowsFailed).toBe(0);
  });

  it("refuses remaining batches when the starter is removed mid-import", async () => {
    const { state, env, deps } = testHarness();
    const orgId = "org_removed";
    const userId = "user_removed";
    const importId = "imp-removed";
    state.customers.add(`${orgId}|C-1`);
    state.products.add(`${orgId}|P-1`);
    const rows = Array.from({ length: 51 }, (_, i) =>
      csvRow("C-1", "2026-12-01", "P-1", String(i + 1))
    );
    const messages = seedImport(state, {
      orgId, userId, importId,
      csv: `${HEADER}\n${rows.join("\n")}`,
    });
    expect(messages).toHaveLength(2);
    expect(messages[0].payload.rows).toHaveLength(50);
    expect(messages[1].payload.rows).toHaveLength(1);

    const first = makeBatch(ORDER_IMPORTS_QUEUE, [messages[0]]);
    await handleQueueBatch(first.batch, env, deps);
    expect(first.acked).toEqual([0]);
    expect(state.orders).toHaveLength(50);

    // Membership is revoked before the second batch is consumed.
    state.members.delete(`${orgId}|${userId}`);
    const second = makeBatch(ORDER_IMPORTS_QUEUE, [messages[1]]);
    await handleQueueBatch(second.batch, env, deps);

    expect(second.acked).toEqual([0]);
    expect(state.orders).toHaveLength(50);
    const status = await new MemoryImportStore(state, orgId, importId).getStatus();
    expect(status?.status).toBe("refused");
    expect(status?.refusedReason).toContain("no longer a member");
  });

  it("records bad rows with reasons while importing valid rows", async () => {
    const { state, env, deps } = testHarness();
    const orgId = "org_badrows";
    const userId = "user_3";
    const importId = "imp-badrows";
    state.customers.add(`${orgId}|C-1`);
    state.products.add(`${orgId}|P-1`);
    const messages = seedImport(state, {
      orgId, userId, importId,
      csv: [
        HEADER,
        csvRow("C-1", "2026-12-01", "P-1", "2"),
        csvRow("C-1", "not-a-date", "P-1", "2"),
        csvRow("UNKNOWN", "2026-12-01", "P-1", "2"),
        csvRow("C-1", "2026-12-01", "P-1", "0"),
      ].join("\n"),
    });

    const { batch, acked } = makeBatch(ORDER_IMPORTS_QUEUE, messages);
    await handleQueueBatch(batch, env, deps);

    expect(acked).toEqual([0]);
    expect(state.orders).toEqual([`IMP-${importId}-2`]);
    const status = await new MemoryImportStore(state, orgId, importId).getStatus();
    expect(status?.status).toBe("done");
    expect(status?.rowsDone).toBe(1);
    expect(status?.rowsFailed).toBe(3);
    expect(status?.failures.map((f) => f.rowNumber)).toEqual([3, 4, 5]);
    expect(status?.failures[0]?.error).toContain("YYYY-MM-DD");
    expect(status?.failures[1]?.error).toBe("Customer not found.");
    expect(status?.failures[2]?.error).toContain("quantity");
  });

  it("keeps a foreign company's envelope from reading or writing another company's import", async () => {
    const { state, env, deps } = testHarness();
    const orgId = "org_alpha";
    const userId = "user_alpha";
    const importId = "imp-isolated";
    state.customers.add(`${orgId}|C-1`);
    state.products.add(`${orgId}|P-1`);
    const messages = seedImport(state, {
      orgId, userId, importId,
      csv: `${HEADER}\n${csvRow("C-1", "2026-12-01", "P-1", "2")}`,
    });

    // Same importId and user, but the envelope claims a different company.
    const foreign: ImportEnvelope = { ...messages[0], orgId: "org_beta" };
    const first = makeBatch(ORDER_IMPORTS_QUEUE, [foreign]);
    await handleQueueBatch(first.batch, env, deps);
    expect(first.acked).toEqual([0]);
    expect(state.orders).toEqual([]);
    expect((await new MemoryImportStore(state, orgId, importId).getStatus())?.status).toBe("queued");

    // Another user's envelope for the real company cannot finish this import.
    const otherUser: ImportEnvelope = { ...messages[0], userId: "user_other" };
    const second = makeBatch(ORDER_IMPORTS_QUEUE, [otherUser]);
    await handleQueueBatch(second.batch, env, deps);
    expect(second.acked).toEqual([0]);
    expect(state.orders).toEqual([]);
    expect((await new MemoryImportStore(state, orgId, importId).getStatus())?.status).toBe("queued");
  });

  it("marks rows failed and finishes the import when a message reaches the dead-letter queue", async () => {
    const { state, env, deps } = testHarness();
    const orgId = "org_dlq";
    const userId = "user_dlq";
    const importId = "imp-dlq";
    state.customers.add(`${orgId}|C-1`);
    state.products.add(`${orgId}|P-1`);
    const messages = seedImport(state, {
      orgId, userId, importId,
      csv: `${HEADER}\n${csvRow("C-1", "2026-12-01", "P-1", "2")}\n${csvRow("C-1", "2026-12-02", "P-1", "3")}`,
    });

    // A transient database failure retries the message and rolls back the claim.
    state.transientFailure = true;
    const first = makeBatch(ORDER_IMPORTS_QUEUE, messages);
    await handleQueueBatch(first.batch, env, deps);
    expect(first.acked).toEqual([]);
    expect(first.retried).toEqual([0]);
    expect(state.orders).toEqual([]);

    // After max_retries, Cloudflare delivers this message to the DLQ.
    state.transientFailure = false;
    const dlq = makeBatch(ORDER_IMPORTS_DLQ, messages);
    await handleQueueBatch(dlq.batch, env, deps);
    expect(dlq.acked).toEqual([0]);
    expect(state.orders).toEqual([]);

    const status = await new MemoryImportStore(state, orgId, importId).getStatus();
    expect(status?.status).toBe("done");
    expect(status?.rowsDone).toBe(0);
    expect(status?.rowsFailed).toBe(2);
    expect(status?.failures).toHaveLength(2);
    expect(status?.failures[0]?.error).toContain("dead-letter queue");
  });

  it("acks malformed messages instead of retrying them forever", async () => {
    const { env, deps } = testHarness();
    const { batch, acked, retried } = makeBatch(ORDER_IMPORTS_QUEUE, [{ not: "an envelope" }]);
    await handleQueueBatch(batch, env, deps);
    expect(acked).toEqual([0]);
    expect(retried).toEqual([]);
  });

  it("defines the import role allowlist from active company membership", () => {
    expect([...IMPORT_ROLES].sort()).toEqual(["admin", "member", "owner"]);
  });
});
