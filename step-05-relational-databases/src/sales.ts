import type { DbClient } from "./db";

export const MAX_ROWS = 50;

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "orders_by_city",
  "category_revenue",
  "recent_orders",
  "average_order_value",
  "repeat_customers",
  "product_mix",
  "customer_order_count",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

export const COMPARE_QUESTIONS = ["total_revenue", "top_products"] as const;
export type CompareQuestion = (typeof COMPARE_QUESTIONS)[number];

type QueryRow = Record<string, unknown>;

type FixedQuery = {
  name: QuestionName;
  description: string;
  sql: string;
  limitParam?: boolean;
};

const FIXED_QUERIES: Record<QuestionName, FixedQuery> = {
  monthly_revenue: {
    name: "monthly_revenue",
    description: "Total revenue by month for the company.",
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             sum(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY date_trunc('month', o.order_date)
      ORDER BY month`,
  },
  top_products: {
    name: "top_products",
    description: "Products with the highest revenue.",
    limitParam: true,
    sql: `
      SELECT p.name AS product_name,
             sum(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
      GROUP BY p.name
      ORDER BY revenue DESC, p.name
      LIMIT $2`,
  },
  top_customers: {
    name: "top_customers",
    description: "Customers with the highest total spend.",
    limitParam: true,
    sql: `
      SELECT c.name AS customer_name,
             sum(oi.quantity * oi.unit_price)::numeric(10,2) AS total_spend
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY c.name
      ORDER BY total_spend DESC, c.name
      LIMIT $2`,
  },
  orders_by_city: {
    name: "orders_by_city",
    description: "Order count and revenue by customer city.",
    sql: `
      SELECT c.city,
             count(DISTINCT o.order_id)::int AS order_count,
             sum(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY c.city
      ORDER BY revenue DESC, c.city`,
  },
  category_revenue: {
    name: "category_revenue",
    description: "Revenue by product category.",
    sql: `
      SELECT cat.name AS category_name,
             sum(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY cat.name
      ORDER BY revenue DESC, cat.name`,
  },
  recent_orders: {
    name: "recent_orders",
    description: "Most recent orders with customer and total.",
    limitParam: true,
    sql: `
      SELECT o.order_id,
             o.order_date::text AS order_date,
             c.name AS customer_name,
             sum(oi.quantity * oi.unit_price)::numeric(10,2) AS order_total
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.order_id, o.order_date, c.name
      ORDER BY o.order_date DESC, o.order_id DESC
      LIMIT $2`,
  },
  average_order_value: {
    name: "average_order_value",
    description: "Average order value for the company.",
    sql: `
      SELECT avg(order_total)::numeric(10,2) AS average_order_value
      FROM (
        SELECT oi.org_id, oi.order_id, sum(oi.quantity * oi.unit_price) AS order_total
        FROM order_items oi
        WHERE oi.org_id = $1
        GROUP BY oi.org_id, oi.order_id
      ) totals`,
  },
  repeat_customers: {
    name: "repeat_customers",
    description: "Customers who placed more than one order.",
    sql: `
      SELECT c.name AS customer_name,
             count(DISTINCT o.order_id)::int AS order_count
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY c.name
      HAVING count(DISTINCT o.order_id) > 1
      ORDER BY order_count DESC, c.name`,
  },
  product_mix: {
    name: "product_mix",
    description: "Units sold and revenue per product.",
    sql: `
      SELECT p.name AS product_name,
             sum(oi.quantity)::int AS units_sold,
             sum(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
      GROUP BY p.name
      ORDER BY units_sold DESC, p.name`,
  },
  customer_order_count: {
    name: "customer_order_count",
    description: "Number of orders per customer.",
    sql: `
      SELECT c.name AS customer_name,
             count(DISTINCT o.order_id)::int AS order_count
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = $1
      GROUP BY c.name
      ORDER BY order_count DESC, c.name`,
  },
};

export function getQuestion(name: QuestionName): FixedQuery {
  return FIXED_QUERIES[name];
}

export async function describeSchema(client: DbClient): Promise<QueryRow[]> {
  const result = await client.query<QueryRow>(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema IN ('public', 'staging')
     ORDER BY table_schema, table_name, ordinal_position`
  );
  return result.rows;
}

export async function listPrimaryKeys(client: DbClient): Promise<QueryRow[]> {
  const result = await client.query<QueryRow>(
    `SELECT n.nspname AS table_schema,
            c.relname AS table_name,
            string_agg(a.attname, ', ' ORDER BY array_position(i.indkey, a.attnum)) AS columns
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
     WHERE i.indisprimary AND n.nspname IN ('public', 'staging')
     GROUP BY n.nspname, c.relname
     ORDER BY n.nspname, c.relname`
  );
  return result.rows;
}

export async function listForeignKeys(client: DbClient): Promise<QueryRow[]> {
  const result = await client.query<QueryRow>(
    `SELECT
       n.nspname AS table_schema,
       c.relname AS table_name,
       a.attname AS column_name,
       nf.nspname AS foreign_table_schema,
       cf.relname AS foreign_table_name,
       af.attname AS foreign_column_name
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class cf ON cf.oid = con.confrelid
     JOIN pg_namespace nf ON nf.oid = cf.relnamespace
     JOIN unnest(con.conkey) WITH ORDINALITY AS ck(attnum, ord) ON true
     JOIN unnest(con.confkey) WITH ORDINALITY AS fk(attnum, ord) ON fk.ord = ck.ord
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ck.attnum
     JOIN pg_attribute af ON af.attrelid = cf.oid AND af.attnum = fk.attnum
     WHERE con.contype = 'f'
       AND n.nspname IN ('public', 'staging')
     ORDER BY n.nspname, c.relname, con.conname, ck.ord`
  );
  return result.rows;
}

export async function runNamedQuestion(
  client: DbClient,
  orgId: string,
  name: QuestionName,
  limit = 10
): Promise<{ rows: QueryRow[]; truncated: boolean; rowCount: number }> {
  const query = FIXED_QUERIES[name];
  const safeLimit = Math.min(Math.max(limit, 1), MAX_ROWS);
  const params = query.limitParam ? [orgId, safeLimit + 1] : [orgId];
  const result = await client.query<QueryRow>(query.sql, params);
  const truncated = result.rows.length > MAX_ROWS || (query.limitParam === true && result.rows.length > safeLimit);
  const rows = result.rows.slice(0, Math.min(safeLimit, MAX_ROWS));
  return { rows, truncated, rowCount: rows.length };
}

export async function runCompare(
  client: DbClient,
  orgId: string,
  question: CompareQuestion
): Promise<{
  question: CompareQuestion;
  normalized: QueryRow[];
  flat: QueryRow[];
  anomalies: QueryRow[];
  truncated: boolean;
}> {
  let normalized: QueryRow[];
  let flat: QueryRow[];

  if (question === "total_revenue") {
    normalized = (
      await client.query<QueryRow>(
        `SELECT sum(quantity * unit_price)::numeric(10,2) AS revenue
         FROM order_items WHERE org_id = $1`,
        [orgId]
      )
    ).rows;
    flat = (
      await client.query<QueryRow>(
        `SELECT sum(line.revenue)::numeric(10,2) AS revenue
         FROM staging.flat_sales s
         CROSS JOIN LATERAL (
           SELECT string_to_array(s.unit_price, ',') AS prices,
                  string_to_array(s.quantity, ',') AS quantities
         ) AS arrays
         CROSS JOIN LATERAL unnest(arrays.prices, arrays.quantities) AS p(unit_price, quantity)
         CROSS JOIN LATERAL (
           SELECT (btrim(p.unit_price)::numeric * btrim(p.quantity)::integer) AS revenue
         ) AS line
         WHERE s.org_id = $1`,
        [orgId]
      )
    ).rows;
  } else {
    normalized = (
      await client.query<QueryRow>(
        `SELECT p.name AS product_name,
                sum(oi.quantity * oi.unit_price)::numeric(10,2) AS revenue
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1
         GROUP BY p.name
         ORDER BY revenue DESC, p.name
         LIMIT $2`,
        [orgId, MAX_ROWS + 1]
      )
    ).rows;
    flat = (
      await client.query<QueryRow>(
        `SELECT line.product_name,
                sum(line.revenue)::numeric(10,2) AS revenue
         FROM staging.flat_sales s
         CROSS JOIN LATERAL (
           SELECT string_to_array(s.product_name, ',') AS names,
                  string_to_array(s.unit_price, ',') AS prices,
                  string_to_array(s.quantity, ',') AS quantities
         ) AS arrays
         CROSS JOIN LATERAL unnest(arrays.names, arrays.prices, arrays.quantities)
           AS p(product_name, unit_price, quantity)
         CROSS JOIN LATERAL (
           SELECT btrim(p.product_name) AS product_name,
                  (btrim(p.unit_price)::numeric * btrim(p.quantity)::integer) AS revenue
         ) AS line
         WHERE s.org_id = $1
         GROUP BY line.product_name
         ORDER BY revenue DESC, line.product_name
         LIMIT $2`,
        [orgId, MAX_ROWS + 1]
      )
    ).rows;
  }

  const anomalies = (
    await client.query<QueryRow>(
      `SELECT customer_email,
              count(*)::int AS flat_rows,
              count(DISTINCT customer_city)::int AS distinct_cities,
              array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
       FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY customer_email
       HAVING count(*) > 1 OR count(DISTINCT customer_city) > 1
       ORDER BY distinct_cities DESC, customer_email
       LIMIT $2`,
      [orgId, MAX_ROWS + 1]
    )
  ).rows;

  const truncated =
    normalized.length > MAX_ROWS || flat.length > MAX_ROWS || anomalies.length > MAX_ROWS;

  return {
    question,
    normalized: normalized.slice(0, MAX_ROWS),
    flat: flat.slice(0, MAX_ROWS),
    anomalies: anomalies.slice(0, MAX_ROWS),
    truncated,
  };
}
