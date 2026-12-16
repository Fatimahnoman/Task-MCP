import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  getMembershipRole,
  inviteCompanyMember,
  removeCompanyMember,
  type AuthEnv,
} from "../../src/auth";
import {
  createTenantEnvelope,
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
  type TenantRouterEnv,
} from "../../src/tenant";

function mockKv(initial: Record<string, string> = {}): KVNamespace {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

describe("Step 07 Cross-Tenant Isolation & Multi-Tenancy Suite", () => {
  it("scopes KV keys, Durable Object names, and TenantEnvelope strictly to orgId", () => {
    const ctx = { orgId: "org_alpha", userId: "user_1" };
    expect(tenantKey(ctx, "settings")).toBe("org:org_alpha:settings");
    expect(tenantKey(ctx, "cache", "orders")).toBe("org:org_alpha:cache:orders");
    expect(tenantObjectName(ctx, "cart")).toBe("org:org_alpha:do:cart");

    const envelope = createTenantEnvelope(ctx, { action: "import_sales" }, "req_123");
    expect(envelope).toEqual({
      orgId: "org_alpha",
      userId: "user_1",
      requestId: "req_123",
      payload: { action: "import_sales" },
    });
  });

  it("prevents cross-tenant KV reads between Company A and Company B", async () => {
    const kv = mockKv();
    const keyA = tenantKey({ orgId: "company_a" }, "settings");
    const keyB = tenantKey({ orgId: "company_b" }, "settings");

    await kv.put(keyA, JSON.stringify({ currency: "PKR", sales_threshold: 50000 }));
    expect(await kv.get(keyB)).toBeNull();
    expect(keyA).not.toBe(keyB);
  });

  it("routes shared-tier tenants to HYPERDRIVE_SHARED and enterprise-tier tenants to HYPERDRIVE_ENTERPRISE", async () => {
    const kv = mockKv({
      "org:org_enterprise:tier": "enterprise",
    });

    const routerEnv: TenantRouterEnv = {
      TENANT_KV: kv,
      HYPERDRIVE_SHARED: { connectionString: "postgres://shared-pool/neondb" },
      HYPERDRIVE_ENTERPRISE: { connectionString: "postgres://enterprise-pool/neondb" },
    };

    const sharedTenant = await resolveTenantContext(routerEnv, {
      userId: "u1",
      orgId: "org_shared",
      role: "member",
    });
    expect(sharedTenant.tier).toBe("shared");
    expect(sharedTenant.databaseUrl).toBe("postgres://shared-pool/neondb");

    const enterpriseTenant = await resolveTenantContext(routerEnv, {
      userId: "u2",
      orgId: "org_enterprise",
      role: "admin",
    });
    expect(enterpriseTenant.tier).toBe("enterprise");
    expect(enterpriseTenant.databaseUrl).toBe("postgres://enterprise-pool/neondb");
  });

  it("revokes access immediately when a member is removed in D1", async () => {
    const authEnv = env as unknown as AuthEnv;
    await authEnv.AUTH_DB.exec(
      "CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, name TEXT, email TEXT);" +
      "CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT);" +
      "CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);" +
      "CREATE TABLE IF NOT EXISTS invitation (id TEXT PRIMARY KEY, organizationId TEXT, email TEXT, role TEXT, status TEXT, expiresAt TEXT, inviterId TEXT);"
    );

    const now = new Date().toISOString();
    await authEnv.AUTH_DB.prepare("INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("admin_1", "Fatima", "fatima@company-a.test", 1, now, now)
      .run();
    await authEnv.AUTH_DB.prepare("INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("member_1", "Staff", "staff@company-a.test", 1, now, now)
      .run();
    await authEnv.AUTH_DB.prepare("INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
      .bind("org_a", "Company A", "company-a", now)
      .run();
    await authEnv.AUTH_DB.prepare("INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
      .bind("m_admin", "org_a", "admin_1", "admin", now)
      .run();

    // Admin invites existing user -> membership granted immediately
    const invite = await inviteCompanyMember(authEnv, "org_a", "admin_1", "staff@company-a.test", "member");
    expect(invite.status).toBe("accepted");
    expect(await getMembershipRole(authEnv, "member_1", "org_a")).toBe("member");

    // Cross-company check: member_1 has NO role in org_b
    expect(await getMembershipRole(authEnv, "member_1", "org_b")).toBeNull();

    // Admin removes member_1 -> next request sees null role (403)
    const removed = await removeCompanyMember(authEnv, "org_a", "member_1", "admin_1");
    expect(removed).toBe(true);
    expect(await getMembershipRole(authEnv, "member_1", "org_a")).toBeNull();
  });
});