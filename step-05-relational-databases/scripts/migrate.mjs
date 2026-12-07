import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../db/migrations");

function getDatabaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is required. Set it in your environment (for local runs you can use: node --env-file=.dev.vars scripts/migrate.mjs)."
    );
  }
  return url;
}

export async function ensureMigrationsTable(client) {
  await client.query("CREATE SCHEMA IF NOT EXISTS app");
  await client.query(`
    CREATE TABLE IF NOT EXISTS app.schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

export async function appliedMigrations(client) {
  const result = await client.query(
    "SELECT filename FROM app.schema_migrations ORDER BY filename"
  );
  return new Set(result.rows.map((row) => row.filename));
}

export async function listMigrationFiles() {
  const entries = await readdir(MIGRATIONS_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();
}

export async function applyMigrations(client, options = {}) {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  await ensureMigrationsTable(client);
  const applied = await appliedMigrations(client);
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();

  const appliedNow = [];
  for (const filename of files) {
    if (applied.has(filename)) continue;
    const sql = await readFile(path.join(migrationsDir, filename), "utf8");
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        "INSERT INTO app.schema_migrations (filename) VALUES ($1)",
        [filename]
      );
      await client.query("COMMIT");
      appliedNow.push(filename);
      console.log(`applied ${filename}`);
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback errors; original error is the one to report
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Migration ${filename} failed: ${message}`);
    }
  }
  return appliedNow;
}

async function main() {
  const databaseUrl = getDatabaseUrl();
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (error) => {
    // Log only the message, never the connection string.
    console.error("Postgres client error:", error.message);
  });

  await client.connect();
  try {
    const appliedNow = await applyMigrations(client);
    if (appliedNow.length === 0) {
      console.log("No pending migrations.");
    } else {
      console.log(`Applied ${appliedNow.length} migration(s).`);
    }
  } finally {
    await client.end();
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  });
}
