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

    // Copy staging rows so compare_designs works for this company.
    await client.query(
      `DELETE FROM staging.flat_sales WHERE org_id = $1`,
      [orgId]
    );
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_line_id, order_id, order_date,
         customer_name, customer_email, customer_city,
         product_name, product_category, unit_price, quantity
       )
       SELECT
         $1, order_line_id, order_id, order_date,
         customer_name, customer_email, customer_city,
         product_name, product_category, unit_price, quantity
       FROM staging.flat_sales
       WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID]
    );

    // Copy normalized tables in FK-safe order.
    await client.query(`DELETE FROM order_items WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM orders WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM products WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM categories WHERE org_id = $1`, [orgId]);
    await client.query(`DELETE FROM customers WHERE org_id = $1`, [orgId]);

    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM customers WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID]
    );
    await client.query(
      `INSERT INTO categories (org_id, category_id, name)
       SELECT $1, category_id, name
       FROM categories WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID]
    );
    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, name, catalog_price)
       SELECT $1, product_id, category_id, name, catalog_price
       FROM products WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID]
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1, order_id, customer_id, order_date
       FROM orders WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID]
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, order_id, product_id, quantity, unit_price
       FROM order_items WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID]
    );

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
