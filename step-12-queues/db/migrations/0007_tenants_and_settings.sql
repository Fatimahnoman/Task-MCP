CREATE TABLE IF NOT EXISTS app.tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  binding_name TEXT NOT NULL DEFAULT 'HYPERDRIVE_SHARED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD',
  fiscal_year_start INT NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 10000.00,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE app.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_settings_tenant_isolation ON app.company_settings;
CREATE POLICY company_settings_tenant_isolation ON app.company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON app.company_settings TO PUBLIC;
GRANT SELECT, INSERT, UPDATE ON app.tenants TO PUBLIC;