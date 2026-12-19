import type { Principal } from "./auth";
import { forTenant, type DbClient } from "./db";

export type IsolationTier = "shared" | "enterprise";

export type ResolvedTenant = Principal & {
  tier: IsolationTier;
  databaseUrl: string | undefined;
};

export type TenantEnvelope<T = unknown> = {
  orgId: string;
  userId: string;
  requestId: string;
  payload: T;
};

export type CompanySettings = {
  org_id: string;
  currency: string;
  fiscal_year_start: number;
  sales_threshold: number;
};

export type TenantRouterEnv = {
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
  HYPERDRIVE_SHARED?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
  TENANT_KV?: KVNamespace;
};

/** Tenant-scoped KV key: org:<orgId>:<...parts> */
export function tenantKey(ctx: Pick<Principal, "orgId">, ...parts: string[]): string {
  if (!ctx.orgId) {
    throw new Error("Cannot build tenantKey without orgId");
  }
  const cleanParts = parts.map((p) => p.replace(/^:+|:+$/g, "")).filter(Boolean);
  return ["org", ctx.orgId, ...cleanParts].join(":");
}

/** Tenant-scoped Durable Object name */
export function tenantObjectName(ctx: Pick<Principal, "orgId">, objectName = "default"): string {
  if (!ctx.orgId) {
    throw new Error("Cannot build tenantObjectName without orgId");
  }
  return `org:${ctx.orgId}:do:${objectName}`;
}

/** Wrap background queue messages, workflow inputs, tasks, and events */
export function createTenantEnvelope<T>(
  ctx: Pick<Principal, "orgId" | "userId">,
  payload: T,
  requestId = crypto.randomUUID()
): TenantEnvelope<T> {
  if (!ctx.orgId || !ctx.userId) {
    throw new Error("TenantEnvelope requires both orgId and userId");
  }
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId,
    payload,
  };
}

/**
 * Resolve tenant isolation tier and route transparently to HYPERDRIVE_SHARED
 * or HYPERDRIVE_ENTERPRISE without exposing tier branching to tool handlers.
 */
export async function resolveTenantContext(
  env: TenantRouterEnv,
  principal: Principal
): Promise<ResolvedTenant> {
  let tier: IsolationTier = "shared";

  if (env.TENANT_KV) {
    const storedTier = await env.TENANT_KV.get(tenantKey(principal, "tier"));
    if (storedTier === "enterprise") {
      tier = "enterprise";
    }
  }

  const databaseUrl =
    tier === "enterprise"
      ? env.ENTERPRISE_DATABASE_URL || env.HYPERDRIVE_ENTERPRISE?.connectionString
      : env.DATABASE_URL || env.HYPERDRIVE_SHARED?.connectionString;

  return {
    ...principal,
    tier,
    databaseUrl,
  };
}

const DEFAULT_SETTINGS: Omit<CompanySettings, "org_id"> = {
  currency: "USD",
  fiscal_year_start: 1,
  sales_threshold: 10000,
};

export async function getCompanySettings(
  env: TenantRouterEnv,
  tenant: ResolvedTenant
): Promise<{ settings: CompanySettings; source: "kv-cache" | "database" }> {
  const cacheKey = tenantKey(tenant, "settings");
  if (env.TENANT_KV) {
    const cached = await env.TENANT_KV.get(cacheKey);
    if (cached) {
      return { settings: JSON.parse(cached) as CompanySettings, source: "kv-cache" };
    }
  }

  const settings = await forTenant(
    { databaseUrl: tenant.databaseUrl, orgId: tenant.orgId },
    async (client: DbClient) => {
      const res = await client.query<{
        org_id: string;
        currency: string;
        fiscal_year_start: number;
        sales_threshold: string | number;
      }>(
        `SELECT org_id, currency, fiscal_year_start, sales_threshold
           FROM app.company_settings
          WHERE org_id = $1`,
        [tenant.orgId]
      );
      if (res.rows.length === 0) {
        return { org_id: tenant.orgId, ...DEFAULT_SETTINGS };
      }
      const row = res.rows[0];
      return {
        org_id: row.org_id,
        currency: row.currency,
        fiscal_year_start: Number(row.fiscal_year_start),
        sales_threshold: Number(row.sales_threshold),
      };
    }
  );

  if (env.TENANT_KV) {
    await env.TENANT_KV.put(cacheKey, JSON.stringify(settings), { expirationTtl: 300 });
  }
  return { settings, source: "database" };
}

export async function updateCompanySettings(
  env: TenantRouterEnv,
  tenant: ResolvedTenant,
  patch: { currency?: string; fiscal_year_start?: number; sales_threshold?: number }
): Promise<CompanySettings> {
  const current = (await getCompanySettings(env, tenant)).settings;
  const next: CompanySettings = {
    org_id: tenant.orgId,
    currency: (patch.currency ?? current.currency).toUpperCase(),
    fiscal_year_start: patch.fiscal_year_start ?? current.fiscal_year_start,
    sales_threshold: patch.sales_threshold ?? current.sales_threshold,
  };

  await forTenant(
    { databaseUrl: tenant.databaseUrl, orgId: tenant.orgId },
    async (client: DbClient) => {
      await client.query(
        `INSERT INTO app.company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (org_id) DO UPDATE
           SET currency = EXCLUDED.currency,
               fiscal_year_start = EXCLUDED.fiscal_year_start,
               sales_threshold = EXCLUDED.sales_threshold,
               updated_at = now()`,
        [next.org_id, next.currency, next.fiscal_year_start, next.sales_threshold]
      );
    }
  );

  if (env.TENANT_KV) {
    await env.TENANT_KV.delete(tenantKey(tenant, "settings"));
  }
  return next;
}

export type CompanyPlaybook = {
  org_id: string;
  sales_target: number;
  product_terms: string;
  signoff_steps: string;
};

const DEFAULT_PLAYBOOK: Omit<CompanyPlaybook, "org_id"> = {
  sales_target: 0,
  product_terms: "",
  signoff_steps: "",
};

/**
 * Read one company's playbook. Always from Neon, never a KV cache, so an
 * admin's change reaches the company-playbook skill's digests on the next
 * request and the client asks for approval again.
 */
export async function getCompanyPlaybook(
  tenant: ResolvedTenant
): Promise<CompanyPlaybook> {
  return forTenant(
    { databaseUrl: tenant.databaseUrl, orgId: tenant.orgId },
    async (client: DbClient) => {
      const res = await client.query<{
        org_id: string;
        sales_target: string | number;
        product_terms: string;
        signoff_steps: string;
      }>(
        `SELECT org_id, sales_target, product_terms, signoff_steps
           FROM app.company_playbooks
          WHERE org_id = $1`,
        [tenant.orgId]
      );
      if (res.rows.length === 0) {
        return { org_id: tenant.orgId, ...DEFAULT_PLAYBOOK };
      }
      const row = res.rows[0];
      return {
        org_id: row.org_id,
        sales_target: Number(row.sales_target),
        product_terms: row.product_terms,
        signoff_steps: row.signoff_steps,
      };
    }
  );
}

/**
 * Upsert one company's playbook. The company always comes from the tenant
 * context (the verified token), never from tool input, and row-level security
 * checks it again inside the transaction.
 */
export async function updateCompanyPlaybook(
  tenant: ResolvedTenant,
  patch: Partial<Omit<CompanyPlaybook, "org_id">>
): Promise<CompanyPlaybook> {
  const current = await getCompanyPlaybook(tenant);
  const next: CompanyPlaybook = {
    org_id: tenant.orgId,
    sales_target: patch.sales_target ?? current.sales_target,
    product_terms: patch.product_terms ?? current.product_terms,
    signoff_steps: patch.signoff_steps ?? current.signoff_steps,
  };

  await forTenant(
    { databaseUrl: tenant.databaseUrl, orgId: tenant.orgId },
    async (client: DbClient) => {
      await client.query(
        `INSERT INTO app.company_playbooks (org_id, sales_target, product_terms, signoff_steps, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (org_id) DO UPDATE
           SET sales_target = EXCLUDED.sales_target,
               product_terms = EXCLUDED.product_terms,
               signoff_steps = EXCLUDED.signoff_steps,
               updated_at = now()`,
        [next.org_id, next.sales_target, next.product_terms, next.signoff_steps]
      );
    }
  );

  return next;
}