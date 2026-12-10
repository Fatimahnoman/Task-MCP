import pg from "pg";

import migration0001 from "../db/migrations/0001_staging_flat_sales.sql?raw";
import migration0002 from "../db/migrations/0002_normalize_1nf.sql?raw";
import migration0003 from "../db/migrations/0003_normalize_2nf.sql?raw";
import migration0004 from "../db/migrations/0004_normalize_3nf.sql?raw";

const { Client } = pg;

const MIGRATIONS: Array<{ filename: string; sql: string }> = [
  { filename: "0001_staging_flat_sales.sql", sql: migration0001 },
  { filename: "0002_normalize_1nf.sql", sql: migration0002 },
  { filename: "0003_normalize_2nf.sql", sql: migration0003 },
  { filename: "0004_normalize_3nf.sql", sql: migration0004 },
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
    // Remove listeners before end so pg doesn't emit late close noise.
    db.client.removeAllListeners("error");
    try {
      await db.client.end();
    } catch {
      // ignore close errors; the client may already be disconnected
    }
  }
}

export const DEMO_ORG_ID = "demo-stockroom";
export const OTHER_ORG_ID = "other-company";

export async function seedDemoDataForOrg(client: pg.Client, orgId: string): Promise<void> {
  if (orgId === DEMO_ORG_ID) return;
  await client.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [orgId]);
  await client.query(
    `INSERT INTO staging.flat_sales (
       org_id, order_line_id, order_id, order_date,
       customer_name, customer_email, customer_city,
       product_name, product_category, unit_price, quantity
     )
     SELECT $1, order_line_id, order_id, order_date,
       customer_name, customer_email, customer_city,
       product_name, product_category, unit_price, quantity
     FROM staging.flat_sales WHERE org_id = $2`,
    [orgId, DEMO_ORG_ID]
  );
  await client.query(`DELETE FROM order_items WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM orders WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM products WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM categories WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM customers WHERE org_id = $1`, [orgId]);
  await client.query(`INSERT INTO customers (org_id, customer_id, name, email, city)
    SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`, [orgId, DEMO_ORG_ID]);
  await client.query(`INSERT INTO categories (org_id, category_id, name)
    SELECT $1, category_id, name FROM categories WHERE org_id = $2`, [orgId, DEMO_ORG_ID]);
  await client.query(`INSERT INTO products (org_id, product_id, category_id, name, catalog_price)
    SELECT $1, product_id, category_id, name, catalog_price FROM products WHERE org_id = $2`, [orgId, DEMO_ORG_ID]);
  await client.query(`INSERT INTO orders (org_id, order_id, customer_id, order_date)
    SELECT $1, order_id, customer_id, order_date FROM orders WHERE org_id = $2`, [orgId, DEMO_ORG_ID]);
  await client.query(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
    SELECT $1, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $2`, [orgId, DEMO_ORG_ID]);
}

export async function cleanupOrgData(client: pg.Client, orgId: string): Promise<void> {
  if (orgId === DEMO_ORG_ID) return;
  await client.query(`DELETE FROM order_items WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM orders WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM products WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM categories WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM customers WHERE org_id = $1`, [orgId]);
  await client.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [orgId]);
}
