-- 0005_connector_role.sql
-- Least-privilege connector role for the Worker/Hyperdrive connection.
-- IMPORTANT: create this role in SQL (not Neon Console/API) so it does NOT
-- inherit neon_superuser/BYPASSRLS. The role must have NOBYPASSRLS so row-level
-- security policies apply to it.
--
-- After applying this migration, set a password by hand (do NOT commit it):
--   ALTER ROLE learn_mcp_connector WITH PASSWORD '<strong-random-password>';
-- Then use that role in the Hyperdrive origin connection (or local dev connection).
-- The owner/migration role remains separate and is used only for migrations/admin.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learn_mcp_connector') THEN
    CREATE ROLE learn_mcp_connector LOGIN NOBYPASSRLS;
  END IF;
END
$$;

-- The connector may connect but may not create schema objects.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO learn_mcp_connector', current_database());
END
$$;
GRANT USAGE ON SCHEMA public TO learn_mcp_connector;
GRANT USAGE ON SCHEMA staging TO learn_mcp_connector;

-- Business tables: read/write rows only (no TRUNCATE, no DDL, no REFERENCES/MAINTAIN).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO learn_mcp_connector;

-- Staging is read-only for compare/inspection tools; no writes.
GRANT SELECT ON TABLE staging.flat_sales TO learn_mcp_connector;

-- Allow sequence use only if sequences are added later. (No sequences exist now.)
-- GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO learn_mcp_connector;

-- Ensure no implicit schema creation.
REVOKE CREATE ON SCHEMA public FROM learn_mcp_connector;
REVOKE CREATE ON SCHEMA staging FROM learn_mcp_connector;

-- CREATE ROLE above already sets NOBYPASSRLS (and no CREATEDB, CREATEROLE or
-- REPLICATION) at creation. Do not ALTER those attributes here: BYPASSRLS and
-- REPLICATION are superuser-only to change, and Neon's owner cannot set them.
-- If this role already exists with BYPASSRLS, test/rls-db.spec.ts fails on
-- rolbypassrls; recreate the role, which is the only safe fix.

-- Functions are executable by PUBLIC by default, which would let the connector
-- call a future SECURITY DEFINER function and skip the caller's row-level
-- security. There are no functions today; revoke the default and keep it off
-- for functions created later in these schemas. The owner still owns its code.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA staging FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- No views or materialized views exist in this schema. If one is added, it must
-- be security_invoker so it runs with the caller's rights, not the owner's;
-- test/rls-db.spec.ts fails if a non-invoker view appears.
