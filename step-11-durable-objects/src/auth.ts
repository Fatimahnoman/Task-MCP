import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

export type AuthEnv = Pick<Env, "AUTH_DB" | "BETTER_AUTH_URL"> & {
  BETTER_AUTH_SECRET: string;
};

export type UserOrganization = {
  id: string;
  name: string;
  slug: string;
  role: string;
};

/** Everything a request needs is derived from its token, never from tool input. */
export type Principal = {
  userId: string;
  orgId: string;
  role: string;
};

export type CompanyMember = {
  id: string;
  name: string;
  email: string;
  role: string;
  createdAt: string;
};

type AuthUser = { id: string; email?: string | null; name?: string | null };

export const ORG_CLAIM = "https://stockroom.dev/org";

function personalSlug(userId: string): string {
  return `personal-${userId}`;
}

/**
 * Re-read on every request so a demotion or removal takes effect immediately.
 */
export async function getMembershipRole(
  env: AuthEnv,
  userId: string,
  organizationId: string
): Promise<string | null> {
  const row = await env.AUTH_DB.prepare(
    "SELECT role FROM member WHERE userId = ? AND organizationId = ?"
  )
    .bind(userId, organizationId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

/** Admin-only view of the signed-in user's company, scoped by the token. */
export async function listCompanyMembers(
  env: AuthEnv,
  organizationId: string
): Promise<CompanyMember[]> {
  const result = await env.AUTH_DB.prepare(
    `SELECT u.id, u.name, u.email, m.role, m.createdAt
       FROM member m
       JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ?
      ORDER BY m.createdAt, u.id`
  )
    .bind(organizationId)
    .all<CompanyMember>();
  return result.results;
}

/** Every business row in later steps will carry this company ID. */
export async function isOrganizationMember(
  env: AuthEnv,
  userId: string,
  organizationId: string
): Promise<boolean> {
  const row = await env.AUTH_DB.prepare(
    "SELECT 1 FROM member WHERE userId = ? AND organizationId = ?"
  )
    .bind(userId, organizationId)
    .first();
  return row !== null;
}

export async function listUserOrganizations(
  env: AuthEnv,
  userId: string
): Promise<UserOrganization[]> {
  const result = await env.AUTH_DB.prepare(
    `SELECT o.id, o.name, o.slug, m.role
       FROM member m
       JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY o.name COLLATE NOCASE, o.id`
  )
    .bind(userId)
    .all<UserOrganization>();
  return result.results;
}

/**
 * Build a fresh auth instance per request. Better Auth closes over options, so
 * reusing one instance across requests would risk leaking request context.
 */
export function createAuth(env: AuthEnv) {
  const baseURL = env.BETTER_AUTH_URL;
  const resource = new URL("/mcp", baseURL).toString();
  const scopes = ["openid", "profile", "email", "offline_access"];

  const auth = betterAuth({
    // D1 is the auth-only store; the migration in migrations/ creates its tables.
    database: env.AUTH_DB,
    // The Worker reads the issuer from the binding, never from a literal.
    baseURL,
    // Wrangler binds this secret; it is never read from source or logged.
    secret: env.BETTER_AUTH_SECRET,
    // Email/password only: no socialProviders, no SSO plugin.
    emailAndPassword: { enabled: true },
    // OAuth lives at /oauth2/*; disable Better Auth's older /token endpoint.
    disabledPaths: ["/token"],
    databaseHooks: {
      user: {
        create: {
          // A brand-new user immediately owns a personal company.
          after: async (user) => {
            await ensurePersonalOrganization(user.id, user.email, user.name);
          },
        },
      },
    },
    plugins: [
      // Signed access tokens without the legacy Better Auth JWT response header.
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,
        scopes,
        // CIMD is disabled in the live config: Cloudflare Workers sockets cannot
        // reach Cloudflare-proxied origins such as claude.ai, so Claude's
        // metadata document fetch fails. src/cimd-workers.ts is kept in the repo
        // but not used live. Temporary fallback: anonymous DCR is enabled only
        // for exact allowlisted redirect URIs enforced in src/index.ts.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationAllowedResources: [resource],
        clientRegistrationDefaultResources: [resource],
        clientRegistrationDefaultScopes: scopes,
        clientRegistrationDefaultApplicationType: "infer",
        clientRegistrationRequirePKCE: true,
        // A retried refresh must not silently receive a different token.
        refreshTokenReuseInterval: 0,
        // Ask which company the token is for before consent, and bind the
        // consent record to that company.
        postLogin: {
          page: "/select-organization",
          consentReferenceId: async ({ user, session }) => {
            const fallback = await ensurePersonalOrganization(
              user.id,
              user.email,
              user.name
            );
            const selected = (session as { activeOrganizationId?: string })
              .activeOrganizationId;
            if (selected && (await isOrganizationMember(env, user.id, selected))) {
              return selected;
            }
            return fallback;
          },
          shouldRedirect: async ({ user, session, isContinuation }) => {
            await ensurePersonalOrganization(user.id, user.email, user.name);
            if (!isContinuation) return true;
            const selected = (session as { activeOrganizationId?: string })
              .activeOrganizationId;
            return !(selected && (await isOrganizationMember(env, user.id, selected)));
          },
        },
        // The namespaced company claim travels inside the access token.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) return {};
          const fallback = await ensurePersonalOrganization(
            user.id,
            user.email,
            user.name
          );
          const orgId =
            referenceId && (await isOrganizationMember(env, user.id, referenceId))
              ? referenceId
              : fallback;
          return { [ORG_CLAIM]: orgId };
        },
      }),
      // Companies and memberships. The creator becomes an admin, not an owner.
      organization({ creatorRole: "admin", allowUserToCreateOrganization: true }),
    ],
  });

  async function ensurePersonalOrganization(
    userId: string,
    email?: string | null,
    name?: string | null
  ): Promise<string> {
    const slug = personalSlug(userId);
    const existing = await env.AUTH_DB.prepare(
      "SELECT id FROM organization WHERE slug = ?"
    )
      .bind(slug)
      .first<{ id: string }>();
    if (existing) return existing.id;

    const displayName =
      name?.trim() || email?.split("@")[0]?.trim() || "Stockroom user";
    await auth.api.createOrganization({
      body: {
        name: `${displayName}'s company`,
        slug,
        userId,
        keepCurrentActiveOrganization: true,
      },
    });
    const created = await env.AUTH_DB.prepare(
      "SELECT id FROM organization WHERE slug = ?"
    )
      .bind(slug)
      .first<{ id: string }>();
    if (!created) throw new Error("Personal company could not be created");
    return created.id;
  }

  return auth;
}

export async function inviteCompanyMember(
  env: AuthEnv,
  organizationId: string,
  inviterId: string,
  email: string,
  role: "admin" | "member" = "member"
): Promise<{ id: string; email: string; role: string; status: string }> {
  const normalizedEmail = email.trim().toLowerCase();
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  await env.AUTH_DB.prepare(
    `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, inviterId, createdAt) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
  )
    .bind(id, organizationId, normalizedEmail, role, expiresAt, inviterId, new Date().toISOString())
    .run();

  // If the user already exists in the auth DB, link membership immediately as well
  const existingUser = await env.AUTH_DB.prepare(
    "SELECT id FROM user WHERE lower(email) = ?"
  )
    .bind(normalizedEmail)
    .first<{ id: string }>();

  if (existingUser) {
    const existingMember = await env.AUTH_DB.prepare(
      "SELECT id FROM member WHERE organizationId = ? AND userId = ?"
    )
      .bind(organizationId, existingUser.id)
      .first();

    if (!existingMember) {
      await env.AUTH_DB.prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt)
         VALUES (?, ?, ?, ?, ?)`
      )
        .bind(crypto.randomUUID(), organizationId, existingUser.id, role, new Date().toISOString())
        .run();
    }
    await env.AUTH_DB.prepare("UPDATE invitation SET status = 'accepted' WHERE id = ?")
      .bind(id)
      .run();
    return { id, email: normalizedEmail, role, status: "accepted" };
  }

  return { id, email: normalizedEmail, role, status: "pending" };
}

export async function removeCompanyMember(
  env: AuthEnv,
  organizationId: string,
  targetUserId: string,
  actorUserId: string
): Promise<boolean> {
  if (targetUserId === actorUserId) {
    throw new Error("Admins cannot remove themselves from the company.");
  }
  const result = await env.AUTH_DB.prepare(
    "DELETE FROM member WHERE organizationId = ? AND userId = ?"
  )
    .bind(organizationId, targetUserId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}