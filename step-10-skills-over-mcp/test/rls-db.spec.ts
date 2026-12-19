import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEMO_ORG_ID,
  OTHER_ORG_ID,
  cleanupOrgData,
  seedDemoDataForOrg,
  setSessionTenant,
  setupTestDatabase,
  teardownTestDatabase,
  type TestDb,
} from "./db-helpers";

let db: TestDb;

const BUSINESS_TABLES = [
  { schema: "public", table: "customers", seededForOther: true },
  { schema: "public", table: "categories", seededForOther: true },
  { schema: "public", table: "products", seededForOther: true },
  { schema: "public", table: "orders", seededForOther: true },
  { schema: "public", table: "order_items", seededForOther: true },
  { schema: "staging", table: "flat_sales", seededForOther: true },
  // Not copied into the second company by the seed helper; still guarded.
  { schema: "staging", table: "order_lines_1nf", seededForOther: false },
] as const;

async function countRows(
  client: TestDb["client"],
  schema: string,
  table: string,
  orgId: string
): Promise<number> {
  const result = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${schema}.${table} WHERE org_id = $1`,
    [orgId]
  );
  return result.rows[0]?.count ?? -1;
}

beforeAll(async () => {
  db = await setupTestDatabase();
  await seedDemoDataForOrg(db.client, OTHER_ORG_ID);
  await setSessionTenant(db.client, DEMO_ORG_ID);
});

afterAll(async () => {
  if (db) {
    await cleanupOrgData(db.client, OTHER_ORG_ID);
    await teardownTestDatabase(db);
  }
});

describe("row-level security and the least-privilege connector role", () => {
  it("creates the connector role without BYPASSRLS and without schema rights", async () => {
    const role = await db.client.query<{
      rolname: string;
      rolcanlogin: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
    }>(
      `SELECT rolname, rolcanlogin, rolbypassrls, rolcreatedb, rolcreaterole
       FROM pg_roles WHERE rolname = 'learn_mcp_connector'`
    );
    expect(role.rows).toHaveLength(1);
    expect(role.rows[0]?.rolcanlogin).toBe(true);
    expect(role.rows[0]?.rolbypassrls).toBe(false);
    expect(role.rows[0]?.rolcreatedb).toBe(false);
    expect(role.rows[0]?.rolcreaterole).toBe(false);

    const rights = await db.client.query<{
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
      can_truncate: boolean;
      can_create_schema: boolean;
    }>(
      `SELECT
         has_table_privilege('learn_mcp_connector', 'public.orders', 'SELECT') AS can_select,
         has_table_privilege('learn_mcp_connector', 'public.orders', 'INSERT') AS can_insert,
         has_table_privilege('learn_mcp_connector', 'public.orders', 'UPDATE') AS can_update,
         has_table_privilege('learn_mcp_connector', 'public.orders', 'DELETE') AS can_delete,
         has_table_privilege('learn_mcp_connector', 'public.orders', 'TRUNCATE') AS can_truncate,
         has_schema_privilege('learn_mcp_connector', 'public', 'CREATE') AS can_create_schema`
    );
    const row = rights.rows[0];
    expect(row?.can_select).toBe(true);
    expect(row?.can_insert).toBe(true);
    expect(row?.can_update).toBe(true);
    expect(row?.can_delete).toBe(true);
    expect(row?.can_truncate).toBe(false);
    expect(row?.can_create_schema).toBe(false);
  });

  it("enables and forces a tenant policy on every business table", async () => {
    const tables = await db.client.query<{
      schema: string;
      table: string;
      rowsecurity: boolean;
      forcerowsecurity: boolean;
    }>(
      `SELECT n.nspname AS schema,
              c.relname AS table,
              c.relrowsecurity AS rowsecurity,
              c.relforcerowsecurity AS forcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE (n.nspname = 'public' AND c.relname IN ('customers','categories','products','orders','order_items'))
          OR (n.nspname = 'staging' AND c.relname IN ('flat_sales','order_lines_1nf'))
       ORDER BY n.nspname, c.relname`
    );
    expect(tables.rows).toHaveLength(BUSINESS_TABLES.length);
    for (const row of tables.rows) {
      expect(row.rowsecurity, `${row.schema}.${row.table} ENABLE`).toBe(true);
      expect(row.forcerowsecurity, `${row.schema}.${row.table} FORCE`).toBe(true);
    }

    const policies = await db.client.query<{
      schema: string;
      table: string;
      cmd: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT schemaname AS schema, tablename AS table, cmd, qual, with_check
       FROM pg_policies WHERE policyname = 'tenant_isolation'`
    );
    expect(policies.rows).toHaveLength(BUSINESS_TABLES.length);
    for (const policy of policies.rows) {
      expect(policy.cmd, `${policy.schema}.${policy.table} command`).toBe("ALL");
      expect(policy.qual, `${policy.schema}.${policy.table} USING`).toContain("app.tenant_id");
      expect(policy.with_check, `${policy.schema}.${policy.table} WITH CHECK`).toContain(
        "app.tenant_id"
      );
    }
  });

  it("has no SECURITY DEFINER functions and no non-invoker views", async () => {
    // Both would run with the owner's rights and bypass the caller's RLS.
    const functions = await db.client.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public','staging') AND p.prosecdef`
    );
    expect(functions.rows[0]?.count).toBe(0);

    const views = await db.client.query<{ count: number }>(
      `SELECT count(*)::int AS count
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public','staging')
         AND c.relkind IN ('v','m')
         AND NOT (c.reloptions @> ARRAY['security_invoker=true'])`
    );
    expect(views.rows[0]?.count).toBe(0);
  });

  it("data matrix: each company sees only its own rows on every table", async () => {
    await setSessionTenant(db.client, DEMO_ORG_ID);
    for (const { schema, table } of BUSINESS_TABLES) {
      expect(await countRows(db.client, schema, table, DEMO_ORG_ID), `demo ${schema}.${table}`).toBeGreaterThan(0);
    }

    await setSessionTenant(db.client, OTHER_ORG_ID);
    for (const { schema, table } of BUSINESS_TABLES) {
      // The other company never sees demo rows, whichever table is tried.
      expect(await countRows(db.client, schema, table, DEMO_ORG_ID), `other sees demo ${schema}.${table}`).toBe(0);
    }
    for (const { schema, table, seededForOther } of BUSINESS_TABLES) {
      const own = await countRows(db.client, schema, table, OTHER_ORG_ID);
      if (seededForOther) {
        expect(own, `other own ${schema}.${table}`).toBeGreaterThan(0);
      } else {
        expect(own, `other own ${schema}.${table}`).toBe(0);
      }
    }

    await setSessionTenant(db.client, DEMO_ORG_ID);
  });

  it("refuses a write for another company (WITH CHECK) and allows the same write for its own", async () => {
    await setSessionTenant(db.client, DEMO_ORG_ID);
    const demoCustomer = await db.client.query<{ customer_id: string }>(
      `SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1`,
      [DEMO_ORG_ID]
    );
    await setSessionTenant(db.client, OTHER_ORG_ID);
    const otherCustomer = await db.client.query<{ customer_id: string }>(
      `SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1`,
      [OTHER_ORG_ID]
    );
    const demoId = demoCustomer.rows[0]?.customer_id;
    const otherId = otherCustomer.rows[0]?.customer_id;
    expect(demoId).toBeTruthy();
    expect(otherId).toBeTruthy();

    await db.client.query("BEGIN");
    try {
      await db.client.query("SELECT set_config('app.tenant_id', $1, true)", [OTHER_ORG_ID]);

      // Writing demo-stockroom's row while acting as other-company must fail.
      // Use a savepoint so the expected failure does not abort the whole
      // transaction before the allowed write below.
      await db.client.query("SAVEPOINT cross_tenant");
      let rejected = false;
      try {
        await db.client.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date)
           VALUES ($1, $2, $3, current_date)`,
          [DEMO_ORG_ID, `RLS-DENY-${crypto.randomUUID()}`, demoId]
        );
      } catch {
        rejected = true;
        await db.client.query("ROLLBACK TO SAVEPOINT cross_tenant");
      }
      expect(rejected, "cross-company insert is rejected").toBe(true);

      // The same shape of write for the current company is allowed.
      await db.client.query(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date)
         VALUES ($1, $2, $3, current_date)`,
        [OTHER_ORG_ID, `RLS-ALLOW-${crypto.randomUUID()}`, otherId]
      );
    } finally {
      await db.client.query("ROLLBACK");
    }
    await setSessionTenant(db.client, DEMO_ORG_ID);
  });

  it("the matrix catches a planted WITH CHECK (true) policy", async () => {
    await setSessionTenant(db.client, DEMO_ORG_ID);
    const demoCustomer = await db.client.query<{ customer_id: string }>(
      `SELECT customer_id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1`,
      [DEMO_ORG_ID]
    );
    const demoId = demoCustomer.rows[0]?.customer_id;

    // Plant the bug inside a transaction, prove the matrix-style write now
    // succeeds, then roll back so the real policy returns.
    await db.client.query("BEGIN");
    try {
      await db.client.query(`DROP POLICY tenant_isolation ON public.orders`);
      await db.client.query(
        `CREATE POLICY tenant_isolation ON public.orders
           FOR ALL
           USING (org_id = current_setting('app.tenant_id', true))
           WITH CHECK (true)`
      );

      await db.client.query("SELECT set_config('app.tenant_id', $1, true)", [OTHER_ORG_ID]);
      await db.client.query(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date)
         VALUES ($1, $2, $3, current_date)`,
        [DEMO_ORG_ID, `RLS-PLANTED-${crypto.randomUUID()}`, demoId]
      );
    } finally {
      await db.client.query("ROLLBACK");
    }

    const policy = await db.client.query<{ with_check: string | null }>(
      `SELECT with_check FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'orders' AND policyname = 'tenant_isolation'`
    );
    expect(policy.rows[0]?.with_check).toContain("app.tenant_id");
    await setSessionTenant(db.client, DEMO_ORG_ID);
  });

  it("fails closed when no company is set", async () => {
    await db.client.query("SELECT set_config('app.tenant_id', '', false)");
    const orders = await db.client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM orders`
    );
    expect(orders.rows[0]?.count).toBe(0);

    // A write with no company is refused, not silently allowed.
    let rejected = false;
    try {
      await db.client.query(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date)
         VALUES ('demo-stockroom', $1, 'C-001', current_date)`,
        [`RLS-NOTENANT-${crypto.randomUUID()}`]
      );
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);

    await setSessionTenant(db.client, DEMO_ORG_ID);
  });
});
