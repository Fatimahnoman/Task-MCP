import { RecoverableDbError, type DbClient } from "./db";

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

// ---------------------------------------------------------------------------
// Step 6 production data tools: paged lists, summaries and a write.
// Every query is fixed and parameterized. None of them accepts SQL or a
// company id from the model; the company is passed by the tool from the token.
// ---------------------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

/** A page of orders, newest first. */
export type OrderFilters = {
  dateFrom?: string;
  dateTo?: string;
  customerId?: string;
  productId?: string;
  limit: number;
  cursor?: { orderDate: string; orderId: string };
};

export type OrderListRow = {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  line_count: number;
  units: number;
  order_total: string;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True when the value is a real calendar date in YYYY-MM-DD form. */
export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/**
 * Cursors are opaque so the model cannot hand-build one, and ordered by
 * (order_date, order_id) so pages never repeat or skip a row when new orders
 * arrive between calls.
 */
export function encodeOrderCursor(row: { order_date: string; order_id: string }): string {
  return btoa(`${row.order_date}|${row.order_id}`);
}

export function decodeOrderCursor(cursor: string): { orderDate: string; orderId: string } | null {
  if (cursor.length === 0 || cursor.length > 512) return null;
  try {
    const text = atob(cursor);
    const separator = text.indexOf("|");
    if (separator <= 0) return null;
    const orderDate = text.slice(0, separator);
    const orderId = text.slice(separator + 1);
    if (!isIsoDate(orderDate) || orderId.length === 0 || orderId.length > 200) return null;
    return { orderDate, orderId };
  } catch {
    return null;
  }
}

export async function listOrders(
  client: DbClient,
  orgId: string,
  filters: OrderFilters
): Promise<{ rows: OrderListRow[]; hasMore: boolean; nextCursor: string | null }> {
  const safeLimit = Math.min(Math.max(filters.limit, 1), MAX_ROWS);
  const result = await client.query<OrderListRow>(
    `SELECT o.order_id,
            o.order_date::text AS order_date,
            c.customer_id,
            c.name AS customer_name,
            count(DISTINCT oi.product_id)::int AS line_count,
            sum(oi.quantity)::int AS units,
            sum(oi.quantity * oi.unit_price)::numeric(10,2)::text AS order_total
     FROM orders o
     JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
       AND ($4::text IS NULL OR o.customer_id = $4::text)
       AND ($5::text IS NULL OR EXISTS (
         SELECT 1 FROM order_items f
         WHERE f.org_id = o.org_id
           AND f.order_id = o.order_id
           AND f.product_id = $5::text
       ))
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
     GROUP BY o.order_id, o.order_date, c.customer_id, c.name
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8`,
    [
      orgId,
      filters.dateFrom ?? null,
      filters.dateTo ?? null,
      filters.customerId ?? null,
      filters.productId ?? null,
      filters.cursor?.orderDate ?? null,
      filters.cursor?.orderId ?? null,
      safeLimit + 1,
    ]
  );

  const hasMore = result.rows.length > safeLimit;
  const rows = result.rows.slice(0, safeLimit);
  const last = rows[rows.length - 1];
  return {
    rows,
    hasMore,
    nextCursor: hasMore && last ? encodeOrderCursor(last) : null,
  };
}

export type SummaryOptions = {
  groupBy: SummaryGroup;
  limit: number;
  dateFrom?: string;
  dateTo?: string;
};

const SUMMARY_SQL: Record<SummaryGroup, string> = {
  month: `
    SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS period,
           count(DISTINCT o.order_id)::int AS order_count,
           sum(oi.quantity)::int AS units,
           sum(oi.quantity * oi.unit_price)::numeric(10,2)::text AS revenue
    FROM orders o
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY date_trunc('month', o.order_date)
    ORDER BY period DESC
    LIMIT $4`,
  product: `
    SELECT p.product_id,
           p.name AS product_name,
           sum(oi.quantity)::int AS units,
           sum(oi.quantity * oi.unit_price)::numeric(10,2)::text AS revenue
    FROM order_items oi
    JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY p.product_id, p.name
    ORDER BY sum(oi.quantity * oi.unit_price) DESC, p.name
    LIMIT $4`,
  customer: `
    SELECT c.customer_id,
           c.name AS customer_name,
           count(DISTINCT o.order_id)::int AS order_count,
           sum(oi.quantity)::int AS units,
           sum(oi.quantity * oi.unit_price)::numeric(10,2)::text AS revenue
    FROM orders o
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY c.customer_id, c.name
    ORDER BY sum(oi.quantity * oi.unit_price) DESC, c.name
    LIMIT $4`,
};

export async function getSalesSummary(
  client: DbClient,
  orgId: string,
  options: SummaryOptions
): Promise<{ rows: QueryRow[]; truncated: boolean }> {
  const safeLimit = Math.min(Math.max(options.limit, 1), MAX_ROWS);
  const result = await client.query<QueryRow>(SUMMARY_SQL[options.groupBy], [
    orgId,
    options.dateFrom ?? null,
    options.dateTo ?? null,
    safeLimit + 1,
  ]);
  const truncated = result.rows.length > safeLimit;
  return { rows: result.rows.slice(0, safeLimit), truncated };
}

export type NewOrderItem = { productId: string; quantity: number };

export type NewOrder = {
  /** Optional caller-provided id so a retried draft submit cannot duplicate an order. */
  orderId?: string;
  customerId: string;
  orderDate: string;
  items: NewOrderItem[];
};

export type CreatedOrder = {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  order_total: string;
  items: QueryRow[];
};

/**
 * Create an order and its lines in one transaction. The unit price is copied
 * from the product's catalog price at sale time (the deliberate 3NF exception
 * from step 5), so a later catalog change never rewrites history.
 */
export async function createOrder(
  client: DbClient,
  orgId: string,
  input: NewOrder
): Promise<CreatedOrder> {
  const productIds = input.items.map((item) => item.productId);
  if (new Set(productIds).size !== productIds.length) {
    throw new RecoverableDbError("Each product can appear only once in an order.");
  }

  const customer = await client.query<{ customer_id: string; name: string }>(
    `SELECT customer_id, name
     FROM customers
     WHERE org_id = $1 AND customer_id = $2`,
    [orgId, input.customerId]
  );
  if (customer.rows.length === 0) {
    // Identical message whether the customer is missing or belongs to another
    // company: row-level security already hides the other company's row.
    throw new RecoverableDbError("Customer not found.");
  }

  const products = await client.query<{
    product_id: string;
    name: string;
    catalog_price: string;
  }>(
    `SELECT product_id, name, catalog_price::text AS catalog_price
     FROM products
     WHERE org_id = $1 AND product_id = ANY($2::text[])`,
    [orgId, productIds]
  );
  if (products.rows.length !== productIds.length) {
    throw new RecoverableDbError("One or more products were not found.");
  }
  const prices = new Map(products.rows.map((row) => [row.product_id, row]));

  const orderId = input.orderId ?? `ORD-${crypto.randomUUID()}`;
  await client.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date)
     VALUES ($1, $2, $3, $4::date)`,
    [orgId, orderId, input.customerId, input.orderDate]
  );

  for (const item of input.items) {
    const product = prices.get(item.productId);
    if (!product) throw new RecoverableDbError("One or more products were not found.");
    await client.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5::numeric)`,
      [orgId, orderId, item.productId, item.quantity, product.catalog_price]
    );
  }

  const totals = await client.query<{ order_total: string }>(
    `SELECT sum(quantity * unit_price)::numeric(10,2)::text AS order_total
     FROM order_items
     WHERE org_id = $1 AND order_id = $2`,
    [orgId, orderId]
  );

  const items = await client.query<QueryRow>(
    `SELECT oi.product_id,
            p.name AS product_name,
            oi.quantity,
            oi.unit_price::text AS unit_price,
            (oi.quantity * oi.unit_price)::numeric(10,2)::text AS line_total
     FROM order_items oi
     JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1 AND oi.order_id = $2
     ORDER BY p.name`,
    [orgId, orderId]
  );

  return {
    order_id: orderId,
    order_date: input.orderDate,
    customer_id: input.customerId,
    customer_name: customer.rows[0]?.name ?? "",
    order_total: totals.rows[0]?.order_total ?? "0.00",
    items: items.rows,
  };
}
