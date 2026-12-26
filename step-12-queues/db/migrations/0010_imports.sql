-- 0010_imports.sql
-- Step 12: bulk order imports processed by Cloudflare Queues.
--
-- app.imports is the status the model reads through get_import_status.
-- app.import_rows is the per-row outcome and the idempotency guard: its
-- primary key (org_id, import_id, row_number) is claimed with
-- INSERT ... ON CONFLICT DO NOTHING RETURNING before a row is inserted into
-- orders, so a message delivered twice can never create a duplicate order.
--
-- Both tables carry org_id and force row-level security against
-- current_setting('app.tenant_id', true), set once per transaction by
-- forTenant in src/db.ts. A consumer that forgets the tenant sees and writes
-- nothing.

CREATE TABLE IF NOT EXISTS app.imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  started_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'done', 'refused')),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  rows_done INTEGER NOT NULL DEFAULT 0,
  rows_failed INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  refused_reason TEXT,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS app.import_rows (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 2),
  status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES app.imports (org_id, import_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS import_rows_failures_idx
  ON app.import_rows (org_id, import_id, row_number)
  WHERE status = 'failed';

ALTER TABLE app.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS imports_tenant_isolation ON app.imports;
CREATE POLICY imports_tenant_isolation ON app.imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE app.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS import_rows_tenant_isolation ON app.import_rows;
CREATE POLICY import_rows_tenant_isolation ON app.import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- PUBLIC covers the local test/owner role; the explicit grant documents the
-- least-privilege connector role created in 0005 (NOBYPASSRLS).
GRANT SELECT, INSERT, UPDATE ON app.imports, app.import_rows TO PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learn_mcp_connector') THEN
    GRANT SELECT, INSERT, UPDATE ON app.imports, app.import_rows TO learn_mcp_connector;
  END IF;
END
$$;
