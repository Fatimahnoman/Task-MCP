https://learn-mcp-step-05.fatima-mcp.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon

## Runtime & Driver Note
- The step README points to `pg` with a direct `DATABASE_URL` in Step 5 and moves to Hyperdrive in Step 6.
- In the deployed Worker I used `@neondatabase/serverless` (pinned exact) for the runtime DB client because the raw `pg` TCP socket could not connect from the deployed Worker (`proxy request failed, cannot connect to the specified address`). The `withDatabase(...)` API, fixed DB-unavailable message, timeout/close/error-listener behavior, and all SQL stayed the same. Node scripts/tests still use `pg`.

---

## Normalization Walkthrough (1NF → 2NF → 3NF)

### 0. Flat Staging Spreadsheet (`staging.flat_sales`)
The initial spreadsheet stores one row per order line (`(org_id, order_line_id)`), repeating customer, order, product, and category facts as text (`customer_name`, `customer_email`, `customer_city`, `product_name`, `product_category`, `unit_price`, `quantity`).
- **Update anomaly:** Updating a customer's city on some rows leaves older rows out of sync (for example, `amina@example.com` appears with both `Karachi` and `Lahore` across her 5 rows).
- **Insert anomaly:** A new customer or product cannot be stored in the system until an order is placed.
- **Delete anomaly:** Deleting a customer's only order erases all record of that customer and product.

### 1. First Normal Form (`staging.order_lines_1nf`)
- **Rule:** Every cell holds one atomic value, repeating groups are eliminated, numeric values use proper numeric/integer types, and every row has a unique key.
- **Columns fixed:** Multi-product entries are split into one row per line keyed by `(org_id, order_id, line_no)`, and `unit_price` (`numeric`) and `quantity` (`integer`) are converted from text.

### 2. Second Normal Form (2NF)
- **Rule:** In a table with a composite primary key, every non-key attribute must depend on the entire key, not on part of it.
- **Columns fixed:** In `order_lines_1nf`, customer details and `order_date` depend only on `(org_id, order_id)`, while product details depend only on `(org_id, product_id)`. Separating them creates `orders`, `products`, and the junction table `order_items` keyed by `(org_id, order_id, product_id)`.

### 3. Third Normal Form (3NF) & Tenant Isolation
- **Rule:** No non-key column depends transitively on another non-key column; each fact lives once in the table it describes.
- **Columns fixed:**
  - Customer attributes (`name`, `email`, `city`) move to `customers` keyed by `(org_id, customer_id)`, and `orders` points to it via `(org_id, customer_id)`.
  - Category names move to `categories` keyed by `(org_id, category_id)`, and `products` points to it via `(org_id, category_id)`.
  - Every primary key and composite foreign key includes `org_id` so one tenant's rows can never reference or leak another company's rows.
- **Copy on purpose (`order_items.unit_price`):** `unit_price` is intentionally stored on `order_items` alongside `products.catalog_price` so past order totals remain accurate even if catalog prices change later.

---

## Entity-Relationship Diagram (3NF Schema)

```mermaid
erDiagram
    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text name
        text email
        text city
    }
    ORDERS {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
    }
    CATEGORIES {
        text org_id PK
        text category_id PK
        text name
    }
    PRODUCTS {
        text org_id PK
        text product_id PK
        text category_id FK
        text name
        numeric catalog_price
    }
    ORDER_ITEMS {
        text org_id PK
        text order_id PK, FK
        text product_id PK, FK
        integer quantity
        numeric unit_price
    }

    CUSTOMERS ||--o{ ORDERS : "places (org_id, customer_id)"
    ORDERS ||--|{ ORDER_ITEMS : "contains (org_id, order_id)"
    CATEGORIES ||--o{ PRODUCTS : "classifies (org_id, category_id)"
    PRODUCTS ||--o{ ORDER_ITEMS : "ordered in (org_id, product_id)"