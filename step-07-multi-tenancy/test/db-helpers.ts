import pg from "pg";

import migration0001 from "../db/migrations/0001_staging_flat_sales.sql?raw";
import migration0002 from "../db/migrations/0002_normalize_1nf.sql?raw";
import migration0003 from "../db/migrations/0003_normalize_2nf.sql?raw";
import migration0004 from "../db/migrations/0004_normalize_3nf.sql?raw";
import migration0005 from "../db/migrations/0005_connector_role.sql?raw";
import migration0006 from "../db/migrations/0006_row_level_security.sql?raw";

const { Client } = pg;

const MIGRATIONS: Array<{ filename: string; sql: string }> = [
  { filename: "0001_staging_flat_sales.sql", sql: migration0001 },
  { filename: "0002_normalize_1nf.sql", sql: migration0002 },
  { filename: "0003_normalize_2nf.sql", sql: migration0003 },
  { filename: "0004_normalize_3nf.sql", sql: migration0004 },
  { filename: "0005_connector_role.sql", sql: migration0005 },
  { filename: "0006_row_level_security.sql", sql: migration0006 },
];

// Tables this project's migrations create (used for safety guards/cleanup).
const KNOWN_PUBLIC_TABLES = [
  "order_items",
  "orders",
  "products",
  "categories",
  "customers",
] as const;
const KNOWN_STAGING_TABLES = ["order_lines_1nf", "flat_sales"] as const;
const KNOWN_TABLES = new Set<string>([
  ...KNOWN_PUBLIC_TABLES.map((name) => `public.${name}`),
  ...KNOWN_STAGING_TABLES.map((name) => `staging.${name}`),
]);

function redactDbError(message: string): string {
  // Never leak connection strings/credentials from driver errors.
  return message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted-database-url]");
}

function preferDirectTestUrl(connectionString: string): {
  connectionString: string;
  usedDirect: boolean;
} {
  try {
    const url = new URL(connectionString);
    if (url.hostname.includes("-pooler.")) {
      url.hostname = url.hostname.replace("-pooler.", ".");
      return { connectionString: url.toString(), usedDirect: true };
    }
  } catch {
    // Keep the original value; pg will report invalid URLs.
  }
  return { connectionString, usedDirect: false };
}

export function resolveTestDatabaseUrl(testUrl: string | undefined, databaseUrl?: string): string {
  if (!testUrl) {
    throw new Error(
      "TEST_DATABASE_URL is required for real-database tests. Provide a disposable test database (local Postgres or a Neon branch made for the run) via environment variable."
    );
  }

  // Safety guard 1: never point tests at the dev/prod DATABASE_URL.
  if (databaseUrl && testUrl === databaseUrl) {
    throw new Error(
      "Refusing to run DB tests because TEST_DATABASE_URL equals DATABASE_URL. Use a disposable test database/branch."
    );
  }

  const direct = preferDirectTestUrl(testUrl);
  if (direct.usedDirect) {
    console.log(
      "DB tests: TEST_DATABASE_URL points to a Neon pooler host; using the direct (non-pooler) host for migrations/tests."
    );
  }
  return direct.connectionString;
}

function getTestDatabaseUrl(): string {
  return resolveTestDatabaseUrl(process.env.TEST_DATABASE_URL, process.env.DATABASE_URL);
}

async function listPublicAndStagingTables(client: pg.Client): Promise<string[]> {
  const existing = await client.query<{ table_schema: string; table_name: string }>(
    `SELECT table_schema, table_name
     FROM information_schema.tables
     WHERE table_schema IN ('public', 'staging')
       AND table_type = 'BASE TABLE'
     ORDER BY table_schema, table_name`
  );
  return existing.rows.map((row) => `${row.table_schema}.${row.table_name}`);
}

async function hasAppMigrationsTable(client: pg.Client): Promise<boolean> {
  const appTable = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'app' AND table_name = 'schema_migrations'
     ) AS exists`
  );
  return appTable.rows[0]?.exists === true;
}

async function ensureSafeTargetAndReset(client: pg.Client): Promise<void> {
  const names = await listPublicAndStagingTables(client);
  const unknown = names.filter((name) => !KNOWN_TABLES.has(name));

  // Safety guard 2: refuse if the target already has unknown tables in
  // public/staging. Known leftovers from this project are reset below.
  if (unknown.length > 0) {
    throw new Error(
      `Refusing to run DB tests because the target database already contains unexpected tables in public/staging: ${unknown.join(", ")}. Use a disposable empty test database/branch.`
    );
  }

  // Idempotent reset: only drop objects this project creates.
  await cleanupCreatedObjects(client);
}

async function ensureMigrationsTable(client: pg.Client): Promise<void> {
  await client.query("CREATE SCHEMA IF NOT EXISTS app");
  await client.query(`
    CREATE TABLE IF NOT EXISTS app.schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function applyTestMigrations(client: pg.Client): Promise<string[]> {
  await ensureMigrationsTable(client);
  const applied = await client.query<{ filename: string }>(
    "SELECT filename FROM app.schema_migrations ORDER BY filename"
  );
  const appliedSet = new Set(applied.rows.map((row) => row.filename));
  const appliedNow: string[] = [];

  for (const migration of MIGRATIONS) {
    if (appliedSet.has(migration.filename)) continue;
    try {
      await client.query("BEGIN");
      await client.query(migration.sql);
      await client.query(
        "INSERT INTO app.schema_migrations (filename) VALUES ($1)",
        [migration.filename]
      );
      await client.query("COMMIT");
      appliedNow.push(migration.filename);
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback errors
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Migration ${migration.filename} failed: ${redactDbError(message)}`
      );
    }
  }
  return appliedNow;
}

async function cleanupCreatedObjects(client: pg.Client): Promise<void> {
  // Only drop objects this project's migrations create.
  await client.query("DROP TABLE IF EXISTS staging.order_lines_1nf");
  await client.query("DROP TABLE IF EXISTS staging.flat_sales");
  await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
  await client.query("DROP TABLE IF EXISTS order_items");
  await client.query("DROP TABLE IF EXISTS orders");
  await client.query("DROP TABLE IF EXISTS products");
  await client.query("DROP TABLE IF EXISTS categories");
  await client.query("DROP TABLE IF EXISTS customers");
  await client.query("DROP TABLE IF EXISTS app.schema_migrations");
  await client.query("DROP SCHEMA IF EXISTS app CASCADE");
}

export type TestDb = {
  client: pg.Client;
  ended: boolean;
  closing: boolean;
};

function isExpectedCloseError(message: string): boolean {
  return /socket has been closed|connection terminated unexpectedly|Connection terminated/i.test(
    message
  );
}

export async function setupTestDatabase(options?: {
  testUrl?: string;
  databaseUrl?: string;
}): Promise<TestDb> {
  const databaseUrl = options?.testUrl
    ? resolveTestDatabaseUrl(options.testUrl, options.databaseUrl)
    : getTestDatabaseUrl();
  const client = new Client({
    connectionString: databaseUrl,
    // Avoid hanging forever on a broken socket.
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
  });
  const db: TestDb = { client, ended: false, closing: false };
  client.on("error", (error) => {
    // Never print connection strings/credentials.
    // Ignore expected close noise during intentional teardown.
    if (db.closing && isExpectedCloseError(error.message)) return;
    console.error("Postgres test client error:", redactDbError(error.message));
  });

  await client.connect();
  try {
    // Safety guard 2 + idempotent reset before creating anything.
    await ensureSafeTargetAndReset(client);
    await applyTestMigrations(client);
    // With forced RLS even the owner sees nothing until a company is set.
    // Default the session to the demo company; tests switch when needed.
    await setSessionTenant(client, DEMO_ORG_ID);
    return db;
  } catch (error) {
    try {
      db.closing = true;
      db.ended = true;
      await client.end();
    } catch {
      // ignore close errors
    }
    throw error;
  }
}

export async function teardownTestDatabase(db: TestDb | undefined): Promise<void> {
  if (!db || db.ended) return;
  db.ended = true;
  try {
    await cleanupCreatedObjects(db.client);
  } finally {
    db.closing = true;
    // Keep the error listener attached through end(). pg-cloudflare reports a
    // close-race error after end(); with no listener it becomes an unhandled
    // rejection. The handler above ignores that expected close noise.
    try {
      await db.client.end();
    } catch {
      // ignore close errors; the client may already be disconnected
    }
  }
}

export const DEMO_ORG_ID = "demo-stockroom";
export const OTHER_ORG_ID = "other-company";

/**
 * Row-level security is forced, so even the owner role sees one company at a
 * time. Setup code sets the company for its session, which is acceptable here
 * because this is a disposable test client, not a pooled request. Production
 * code uses forTenant(), which sets the company per transaction.
 */
export async function setSessionTenant(client: pg.Client, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
}

type CopyTable = { table: string; columns: string[] };

// Parent tables first so foreign keys are satisfied on insert.
const COPY_TABLES: CopyTable[] = [
  {
    table: "customers",
    columns: ["org_id", "customer_id", "name", "email", "city"],
  },
  {
    table: "categories",
    columns: ["org_id", "category_id", "name"],
  },
  {
    table: "products",
    columns: ["org_id", "product_id", "category_id", "name", "catalog_price"],
  },
  {
    table: "orders",
    columns: ["org_id", "order_id", "customer_id", "order_date"],
  },
  {
    table: "order_items",
    columns: ["org_id", "order_id", "product_id", "quantity", "unit_price"],
  },
  {
    table: "staging.flat_sales",
    columns: [
      "org_id",
      "order_line_id",
      "order_id",
      "order_date",
      "customer_name",
      "customer_email",
      "customer_city",
      "product_name",
      "product_category",
      "unit_price",
      "quantity",
    ],
  },
];

/** Delete one company's rows in foreign-key-safe order. */
export async function clearOrgData(client: pg.Client, orgId: string): Promise<void> {
  await setSessionTenant(client, orgId);
  await client.query(`DELETE FROM order_items WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM orders WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM products WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM categories WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM customers WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [orgId]);
}

async function copyOrgRows(
  client: pg.Client,
  fromOrg: string,
  toOrg: string,
  table: CopyTable
): Promise<void> {
  await setSessionTenant(client, fromOrg);
  const rows = await client.query(
    `SELECT ${table.columns.join(", ")} FROM ${table.table} WHERE org_id = $1`,
    [fromOrg]
  );

  await setSessionTenant(client, toOrg);
  for (const row of rows.rows as Array<Record<string, unknown>>) {
    const placeholders = table.columns.map((_, index) => `$${index + 1}`).join(", ");
    const values = table.columns.map((column) =>
      column === "org_id" ? toOrg : row[column]
    );
    await client.query(
      `INSERT INTO ${table.table} (${table.columns.join(", ")}) VALUES (${placeholders})`,
      values
    );
  }
}

export async function seedDemoDataForOrg(client: pg.Client, orgId: string): Promise<void> {
  if (orgId === DEMO_ORG_ID) return;
  await clearOrgData(client, orgId);
  for (const table of COPY_TABLES) {
    await copyOrgRows(client, DEMO_ORG_ID, orgId, table);
  }
}

export async function cleanupOrgData(client: pg.Client, orgId: string): Promise<void> {
  if (orgId === DEMO_ORG_ID) return;
  await clearOrgData(client, orgId);
}
