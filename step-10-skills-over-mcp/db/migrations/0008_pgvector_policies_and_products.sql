-- Step 08: pgvector extension, tenant-scoped policy documents & passages, and product descriptions
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line >= 1),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Populate plain one-sentence descriptions for existing sample products if missing
UPDATE products
SET description = CASE
  WHEN description IS NOT NULL AND length(trim(description)) > 0 THEN description
  WHEN lower(name) LIKE '%cooler%' OR lower(name) LIKE '%cold%' OR lower(name) LIKE '%fridge%'
    THEN name || ': insulated temperature-controlled container designed for keeping vaccines and perishable medical goods cold during transit.'
  WHEN lower(name) LIKE '%mouse%' OR lower(name) LIKE '%cable%' OR lower(name) LIKE '%usb%' OR lower(name) LIKE '%hub%'
    THEN name || ': computer connectivity and desktop peripheral accessory for office workstations.'
  WHEN lower(name) LIKE '%stand%' OR lower(name) LIKE '%desk%' OR lower(name) LIKE '%chair%' OR lower(name) LIKE '%lamp%'
    THEN name || ': ergonomic workspace hardware designed to improve posture and desk organization.'
  ELSE name || ': commercial catalog item stocked in Stockroom for B2B customer orders.'
END
WHERE description IS NULL OR length(trim(description)) = 0;

-- Enable & force Row-Level Security on policy_documents and policy_passages
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS policy_documents_tenant_isolation ON policy_documents;
CREATE POLICY policy_documents_tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS policy_passages_tenant_isolation ON policy_passages;
CREATE POLICY policy_passages_tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Grant least-privilege access to stockroom_app if role exists
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
  END IF;
END
$$;