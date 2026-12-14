-- 0006_row_level_security.sql
-- Row-level security (RLS) is the second guard behind the tool code.
--
-- Every business table carries org_id. A policy for ALL commands compares it
-- with current_setting('app.tenant_id', true), the company the tool sets once
-- per transaction with set_config(..., true). The `true` argument to
-- current_setting means "missing setting returns null", so a query that never
-- set a company matches nothing: the guard fails closed.
--
-- FORCE ROW LEVEL SECURITY matters because table owners skip RLS by default.
-- Migrations and seed scripts run as the owner, so without FORCE they would
-- ignore these policies. With FORCE they must set the company too.
--
-- WITH CHECK covers writes: an INSERT or UPDATE may not create a row for
-- another company, even if the tool's code has a bug.

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.customers;
CREATE POLICY tenant_isolation ON public.customers
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.categories;
CREATE POLICY tenant_isolation ON public.categories
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.products;
CREATE POLICY tenant_isolation ON public.products
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.orders;
CREATE POLICY tenant_isolation ON public.orders
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.order_items;
CREATE POLICY tenant_isolation ON public.order_items
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The staging tables hold the same company data for the design comparison, so
-- they get the same guard. The connector may read staging.flat_sales only.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_1nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.order_lines_1nf;
CREATE POLICY tenant_isolation ON staging.order_lines_1nf
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- RLS does not apply to TRUNCATE, so make it explicit that the connector may
-- not empty a table. (The connector was never granted TRUNCATE in 0005; this
-- keeps that true if someone grants more later.)
REVOKE TRUNCATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales,
  staging.order_lines_1nf
FROM learn_mcp_connector;

-- Also take TRUNCATE away from the migration/owner role that runs this file, so
-- neither role holds it by default. This is an accident guard, not a hard
-- boundary: an owner can grant the right back, and a superuser bypasses ACLs.
-- No migration or script here truncates (they use DELETE or DROP), so this is
-- safe to keep.
REVOKE TRUNCATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales,
  staging.order_lines_1nf
FROM CURRENT_USER;
