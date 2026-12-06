import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const ORIGIN = "https://learn-mcp-step-04.fatima-mcp.workers.dev";
const ISSUER = `${ORIGIN}/api/auth`;
const RESOURCE = `${ORIGIN}/mcp`;
const SCOPES = ["openid", "profile", "email", "offline_access"];

type Metadata = Record<string, unknown> & {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
  jwks_uri?: string;
  resource?: string;
  authorization_servers?: string[];
  bearer_methods_supported?: string[];
  dpop_signing_alg_values_supported?: string[];
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  client_id_metadata_document_supported?: boolean;
};

async function getMetadata(path: string): Promise<Metadata> {
  const response = await exports.default.fetch(new Request(`https://example.com${path}`));
  expect(response.status, `${path} returned HTTP ${response.status}`).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  return (await response.json()) as Metadata;
}

function expectAuthorizationServer(metadata: Metadata) {
  expect(metadata.issuer).toBe(ISSUER);
  expect(metadata.authorization_endpoint).toBe(`${ISSUER}/oauth2/authorize`);
  expect(metadata.token_endpoint).toBe(`${ISSUER}/oauth2/token`);
  expect(metadata.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
  expect(metadata.jwks_uri).toBe(`${ISSUER}/jwks`);
  expect(metadata.scopes_supported).toEqual(expect.arrayContaining(SCOPES));
  expect(metadata.code_challenge_methods_supported).toEqual(
    expect.arrayContaining(["S256"])
  );
}

describe("OAuth discovery endpoints", () => {
  it("serves authorization server metadata at both standard paths", async () => {
    for (const path of [
      "/.well-known/oauth-authorization-server/api/auth",
      "/api/auth/.well-known/oauth-authorization-server",
    ]) {
      expectAuthorizationServer(await getMetadata(path));
    }
  });

  it("serves OpenID configuration from the issuer path", async () => {
    const metadata = await getMetadata("/api/auth/.well-known/openid-configuration");
    expectAuthorizationServer(metadata);
    // CIMD is disabled in the live config because Workers sockets cannot reach
    // Cloudflare-proxied origins such as claude.ai. DCR is the live fallback.
    expect(metadata.client_id_metadata_document_supported).toBeFalsy();
    expect(metadata.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
  });

  it("serves MCP protected resource metadata", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const metadata = await getMetadata(path);
      expect(metadata.resource).toBe(RESOURCE);
      expect(metadata.authorization_servers).toEqual(expect.arrayContaining([ISSUER]));
      expect(metadata.bearer_methods_supported).toEqual(expect.arrayContaining(["header"]));
      expect(metadata.dpop_signing_alg_values_supported).toBeDefined();
    }
  });
});
