CREATE TABLE IF NOT EXISTS app.company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_target NUMERIC(12, 2) NOT NULL DEFAULT 0,
  product_terms TEXT NOT NULL DEFAULT '',
  signoff_steps TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE app.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_playbooks_tenant_isolation ON app.company_playbooks;
CREATE POLICY company_playbooks_tenant_isolation ON app.company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON app.company_playbooks TO PUBLIC;
