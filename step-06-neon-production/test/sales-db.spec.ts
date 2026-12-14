import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEMO_ORG_ID,
  OTHER_ORG_ID,
  setupTestDatabase,
  teardownTestDatabase,
  type TestDb,
} from "./db-helpers";

let db: TestDb;

beforeAll(async () => {
  db = await setupTestDatabase();
});

afterAll(async () => {
  if (db) await teardownTestDatabase(db);
});

describe("real Postgres migrations (Phase A)", () => {
  it("applies all migrations in order and records them", async () => {
    const result = await db.client.query<{ filename: string }>(
      "SELECT filename FROM app.schema_migrations ORDER BY filename"
    );
    expect(result.rows.map((row) => row.filename)).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_normalize_1nf.sql",
      "0003_normalize_2nf.sql",
      "0004_normalize_3nf.sql",
      "0005_connector_role.sql",
      "0006_row_level_security.sql",
    ]);
  });

  it("loads the flat staging table with org_id and the 1NF violation rows", async () => {
    const count = await db.client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM staging.flat_sales WHERE org_id = $1",
      [DEMO_ORG_ID]
    );
    expect(Number(count.rows[0]?.count)).toBe(24);

    const multi = await db.client.query<{ order_line_id: string; product_name: string }>(
      `SELECT order_line_id, product_name
       FROM staging.flat_sales
       WHERE org_id = $1 AND product_name LIKE '%,%'
       ORDER BY order_line_id`,
      [DEMO_ORG_ID]
    );
    expect(multi.rows.map((row) => row.order_line_id)).toEqual(["L023", "L024"]);

    // Update anomaly is visible: same customer has two cities.
    const cities = await db.client.query<{ customer_city: string }>(
      `SELECT DISTINCT customer_city
       FROM staging.flat_sales
       WHERE org_id = $1 AND customer_email = 'amina@example.com'
       ORDER BY customer_city`,
      [DEMO_ORG_ID]
    );
    expect(cities.rows.map((row) => row.customer_city)).toEqual(["Karachi", "Lahore"]);
  });

  it("1NF migration creates atomic rows (no comma-separated product cells)", async () => {
    const bad = await db.client.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM staging.order_lines_1nf
       WHERE product_name LIKE '%,%'
          OR product_category LIKE '%,%'
          OR quantity::text LIKE '%,%'`
    );
    expect(Number(bad.rows[0]?.count)).toBe(0);

    // The two multi-product flat rows became four atomic rows.
    const splitRows = await db.client.query<{ order_id: string; line_no: number }>(
      `SELECT order_id, line_no
       FROM staging.order_lines_1nf
       WHERE source_line_id IN ('L023', 'L024')
       ORDER BY order_id, line_no`
    );
    expect(splitRows.rows).toEqual([
      { order_id: "O-1017", line_no: 1 },
      { order_id: "O-1017", line_no: 2 },
      { order_id: "O-1018", line_no: 1 },
      { order_id: "O-1018", line_no: 2 },
    ]);
  });

  it("2NF/3NF migrations create normalized tables with tenant keys and constraints", async () => {
    const tables = await db.client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name`
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "categories",
      "customers",
      "order_items",
      "orders",
      "products",
    ]);

    // 3NF: category is its own table and products reference it by category_id.
    const productColumns = await db.client.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'products'
       ORDER BY ordinal_position`
    );
    const names = productColumns.rows.map((row) => row.column_name);
    expect(names).toContain("category_id");
    expect(names).not.toContain("category_name");

    // Composite/tenant keys exist.
    const pk = await db.client.query<{ table_name: string; attname: string }>(
      `SELECT c.relname AS table_name, a.attname
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
       WHERE i.indisprimary AND n.nspname = 'public'
       ORDER BY c.relname, a.attnum`
    );
    const pkByTable = new Map<string, string[]>();
    for (const row of pk.rows) {
      const cols = pkByTable.get(row.table_name) ?? [];
      cols.push(row.attname);
      pkByTable.set(row.table_name, cols);
    }
    expect(pkByTable.get("customers")).toEqual(["org_id", "customer_id"]);
    expect(pkByTable.get("categories")).toEqual(["org_id", "category_id"]);
    expect(pkByTable.get("products")).toEqual(["org_id", "product_id"]);
    expect(pkByTable.get("orders")).toEqual(["org_id", "order_id"]);
    expect(pkByTable.get("order_items")).toEqual(["org_id", "order_id", "product_id"]);

    // Deliberate 3NF exception: sale price is stored on order_items.
    const itemColumns = await db.client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'order_items'`
    );
    expect(itemColumns.rows.map((r) => r.column_name)).toContain("unit_price");
  });

  it("scopes data by org_id and supports a real business query (no mock)", async () => {
    const customers = await db.client.query<{ name: string }>(
      `SELECT name FROM customers WHERE org_id = $1 ORDER BY name`,
      [DEMO_ORG_ID]
    );
    expect(customers.rows.map((r) => r.name)).toEqual([
      "Amina Khan",
      "Bilal Ahmed",
      "Hira Noor",
      "Sara Malik",
      "Usman Ali",
    ]);

    // Top products by revenue (fixed SQL shape we can reuse in the tool).
    const top = await db.client.query<{ name: string; revenue: string }>(
      `SELECT p.name, sum(oi.quantity * oi.unit_price)::numeric(10,2)::text AS revenue
       FROM order_items oi
       JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1
       GROUP BY p.name
       ORDER BY sum(oi.quantity * oi.unit_price) DESC, p.name
       LIMIT 3`,
      [DEMO_ORG_ID]
    );
    expect(top.rows.length).toBe(3);
    expect(top.rows[0]?.name).toBe("Notebook Set");
    expect(top.rows[0]?.revenue).toBe("240.00");

    // Other company sees nothing (tenant scoping).
    const other = await db.client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM customers WHERE org_id = $1`,
      [OTHER_ORG_ID]
    );
    expect(Number(other.rows[0]?.count)).toBe(0);
  });

  it("compare_designs: flat vs normalized show the same total but flat has anomalies", async () => {
    // Same business answer (total revenue) from normalized tables.
    const normalized = await db.client.query<{ revenue: string }>(
      `SELECT sum(quantity * unit_price)::numeric(10,2)::text AS revenue
       FROM order_items WHERE org_id = $1`,
      [DEMO_ORG_ID]
    );

    // Flat total needs care because 1NF-broken rows store comma-separated values.
    // We compute per atomic line by splitting (same logic as 1NF migration).
    const flat = await db.client.query<{ revenue: string }>(
      `SELECT sum(line.revenue)::numeric(10,2)::text AS revenue
       FROM staging.flat_sales s
       CROSS JOIN LATERAL (
         SELECT
           string_to_array(s.unit_price, ',') AS prices,
           string_to_array(s.quantity, ',') AS quantities
       ) AS arrays
       CROSS JOIN LATERAL unnest(arrays.prices, arrays.quantities) AS p(unit_price, quantity)
       CROSS JOIN LATERAL (
         SELECT (btrim(p.unit_price)::numeric * btrim(p.quantity)::integer) AS revenue
       ) AS line
       WHERE s.org_id = $1`,
      [DEMO_ORG_ID]
    );

    expect(flat.rows[0]?.revenue).toBe(normalized.rows[0]?.revenue);

    // Anomaly: flat table repeats customer city and contains conflicting values.
    const flatCityRows = await db.client.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM staging.flat_sales
       WHERE org_id = $1 AND customer_email = 'amina@example.com'`,
      [DEMO_ORG_ID]
    );
    const normalizedCustomer = await db.client.query<{ count: string; city: string }>(
      `SELECT count(*)::text AS count, min(city) AS city
       FROM customers
       WHERE org_id = $1 AND email = 'amina@example.com'
       GROUP BY email`,
      [DEMO_ORG_ID]
    );
    expect(Number(flatCityRows.rows[0]?.count)).toBeGreaterThan(1);
    expect(Number(normalizedCustomer.rows[0]?.count)).toBe(1);
    expect(normalizedCustomer.rows[0]?.city).toBe("Karachi");
  });
});
