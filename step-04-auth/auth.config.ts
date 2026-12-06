// CLI-only config used to generate the Better Auth SQL migration.
// The Worker's runtime auth instance will live in src/auth.ts in a later stage.
// Node's built-in SQLite gives the CLI a local Kysely dialect; it is not used at runtime.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

const baseURL = process.env.BETTER_AUTH_URL;
if (!baseURL) {
  throw new Error("Set BETTER_AUTH_URL before running the Better Auth CLI.");
}

const resource = new URL("/mcp", baseURL).toString();
const scopes = ["openid", "profile", "email", "offline_access"];

export const auth = betterAuth({
  database: new DatabaseSync(":memory:"),
  baseURL,
  emailAndPassword: { enabled: true },
  disabledPaths: ["/token"],
  plugins: [
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource,
      scopes,
      // CIMD disabled in live config (Workers sockets cannot reach Cloudflare-
      // proxied origins). Anonymous DCR is constrained in src/index.ts to
      // exact allowlisted redirect URIs. src/cimd-workers.ts kept, not used live.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationAllowedResources: [resource],
      clientRegistrationDefaultResources: [resource],
      clientRegistrationDefaultScopes: scopes,
      clientRegistrationDefaultApplicationType: "infer",
      clientRegistrationRequirePKCE: true,
      refreshTokenReuseInterval: 0,
    }),
    organization({ creatorRole: "admin" }),
  ],
});
