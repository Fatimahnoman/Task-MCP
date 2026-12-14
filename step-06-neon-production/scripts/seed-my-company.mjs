import pg from "pg";

const { Client } = pg;
const DEMO_ORG_ID = "demo-stockroom";

function getDatabaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is required. Set it in your environment (for local runs you can use: node --env-file=.dev.vars scripts/seed-my-company.mjs --org-id <org-id>)."
    );
  }
  return url;
}

function readArg(name) {
  const prefix = `--${name}=`;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  return undefined;
}

// Parent tables first so foreign keys are satisfied on insert.
const COPY_TABLES = [
  { table: "customers", columns: ["org_id", "customer_id", "name", "email", "city"] },
  { table: "categories", columns: ["org_id", "category_id", "name"] },
  { table: "products", columns: ["org_id", "product_id", "category_id", "name", "catalog_price"] },
  { table: "orders", columns: ["org_id", "order_id", "customer_id", "order_date"] },
  { table: "order_items", columns: ["org_id", "order_id", "product_id", "quantity", "unit_price"] },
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

async function setTenant(client, orgId) {
  // Session-level (`false`) because this script switches company mid-run:
  // read the demo rows, then write the same rows for the target company.
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
}

async function main() {
  const orgId = readArg("org-id") ?? process.env.ORG_ID;
  if (!orgId) {
    throw new Error("Missing target org id. Pass --org-id <org-id> (or ORG_ID env var).");
  }
  if (orgId === DEMO_ORG_ID) {
    throw new Error("Target org id must be different from the demo company.");
  }

  const client = new Client({ connectionString: getDatabaseUrl() });
  client.on("error", (error) => {
    console.error("Postgres client error:", error.message);
  });
  await client.connect();
  try {
    await client.query("BEGIN");

    // Row-level security is forced, so read the demo rows while acting as the
    // demo company. Copy them into memory before switching company.
    await setTenant(client, DEMO_ORG_ID);
    const demoRows = new Map();
    for (const table of COPY_TABLES) {
      const result = await client.query(
        `SELECT ${table.columns.join(", ")} FROM ${table.table} WHERE org_id = $1`,
        [DEMO_ORG_ID]
      );
      demoRows.set(table.table, result.rows);
    }

    // Now act as the target company for every delete and insert.
    await setTenant(client, orgId);
    await client.query(`DELETE FROM order_items WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM orders WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM products WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM categories WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM customers WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [orgId]);

    for (const table of COPY_TABLES) {
      const rows = demoRows.get(table.table) ?? [];
      for (const row of rows) {
        const placeholders = table.columns.map((_, index) => `$${index + 1}`).join(", ");
        const values = table.columns.map((column) =>
          column === "org_id" ? orgId : row[column]
        );
        await client.query(
          `INSERT INTO ${table.table} (${table.columns.join(", ")}) VALUES (${placeholders})`,
          values
        );
      }
    }

    const counts = await client.query(
      `SELECT
         (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
         (SELECT count(*)::int FROM products WHERE org_id = $1) AS products,
         (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
         (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items,
         (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS staging_rows`,
      [orgId]
    );
    await client.query("COMMIT");
    const row = counts.rows[0] ?? {};
    console.log(`Seeded demo sales data for org_id=${orgId}`);
    console.log(
      `customers=${row.customers} products=${row.products} orders=${row.orders} order_items=${row.order_items} staging_rows=${row.staging_rows}`
    );
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
