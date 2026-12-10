import pg from "pg";

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  console.log(JSON.stringify({ has_TEST_DATABASE_URL: false }));
  process.exit(2);
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10000 });
try {
  await client.connect();
  const tables = await client.query(`
    SELECT table_schema, table_name
    FROM information_schema.tables
    WHERE table_schema IN ('public', 'staging')
      AND table_type = 'BASE TABLE'
    ORDER BY table_schema, table_name
  `);
  const cols = await client.query(`
    SELECT table_schema, table_name, COUNT(*)::int AS column_count
    FROM information_schema.columns
    WHERE table_schema IN ('public', 'staging')
    GROUP BY table_schema, table_name
    ORDER BY table_schema, table_name
  `);
  const mig = await client.query(`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'app' AND table_name = 'schema_migrations'
    ) AS has_migrations_table
  `);
  let migrations = [];
  if (mig.rows[0]?.has_migrations_table) {
    const m = await client.query(`SELECT filename FROM app.schema_migrations ORDER BY filename`);
    migrations = m.rows.map((r) => r.filename);
  }
  console.log(JSON.stringify({
    has_TEST_DATABASE_URL: true,
    public_staging_table_count: tables.rows.length,
    tables: tables.rows,
    columns_by_table: cols.rows,
    has_migrations_table: Boolean(mig.rows[0]?.has_migrations_table),
    migrations,
  }, null, 2));
} finally {
  await client.end().catch(() => {});
}