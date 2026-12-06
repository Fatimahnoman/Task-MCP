import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createSessionFixture, ORIGIN } from "./helpers";

function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("host", new URL(ORIGIN).host);
  return new Request(`${ORIGIN}${path}`, { ...init, headers });
}

const publicClientMetadata = {
  client_name: "Security review client",
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code"],
  response_types: ["code"],
};

describe("auth security boundaries", () => {
  it("rejects anonymous dynamic client registration for disallowed redirect URIs", async () => {
    for (const redirectUri of [
      "https://client.example/callback",
      "https://evil.example/callback",
      "http://localhost/callback",
      "https://claude.ai/api/mcp/auth_callback/extra",
    ]) {
      const response = await exports.default.fetch(
        request("/api/auth/oauth2/register", {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            ...publicClientMetadata,
            redirect_uris: [redirectUri],
          }),
        })
      );

      expect(response.status, redirectUri).toBe(400);
      const body = (await response.json()) as { client_id?: string; error?: string };
      expect(body.client_id, redirectUri).toBeUndefined();
      expect(body.error, redirectUri).toBe("invalid_redirect_uri");
    }
  });

  it("accepts anonymous dynamic client registration for Claude's exact callback URI", async () => {
    const response = await exports.default.fetch(
      request("/api/auth/oauth2/register", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...publicClientMetadata,
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        }),
      })
    );

    expect(response.status).toBe(201);
    const client = (await response.json()) as {
      client_id?: string;
      client_secret?: string;
      redirect_uris?: string[];
      token_endpoint_auth_method?: string;
    };
    expect(client.client_id).toBeTypeOf("string");
    expect(client.client_secret).toBeUndefined();
    expect(client.redirect_uris).toEqual(["https://claude.ai/api/mcp/auth_callback"]);
    expect(client.token_endpoint_auth_method).toBe("none");
  });

  it("accepts the documented ChatGPT stable callback URI and rejects mixed allowlisted/disallowed URIs", async () => {
    const chatgpt = await exports.default.fetch(
      request("/api/auth/oauth2/register", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...publicClientMetadata,
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        }),
      })
    );
    expect(chatgpt.status).toBe(201);

    const mixed = await exports.default.fetch(
      request("/api/auth/oauth2/register", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...publicClientMetadata,
          redirect_uris: [
            "https://claude.ai/api/mcp/auth_callback",
            "https://evil.example/callback",
          ],
        }),
      })
    );
    expect(mixed.status).toBe(400);
    const body = (await mixed.json()) as { error?: string };
    expect(body.error).toBe("invalid_redirect_uri");
  });

  it("does not expose auth pages or /mcp to a cross-origin browser", async () => {
    for (const path of ["/mcp", "/api/auth/get-session", "/sign-in"]) {
      const response = await exports.default.fetch(
        request(path, { headers: { origin: "https://evil.example" } })
      );
      const allowOrigin = response.headers.get("access-control-allow-origin");
      expect(allowOrigin, `${path} CORS header`).not.toBe("https://evil.example");
      expect(allowOrigin, `${path} CORS header`).not.toBe("*");
    }
  });

  it("escapes query text on the consent and sign-in pages", async () => {
    const payload = "<script>alert(1)</script>";
    const query = new URLSearchParams({
      client_id: payload,
      scope: payload,
      error: payload,
    });
    const response = await exports.default.fetch(
      request(`/consent?${query.toString()}`)
    );

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain(payload);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const signIn = await exports.default.fetch(
      request(`/sign-in?oauth_query=${encodeURIComponent(payload)}`)
    );
    const signInHtml = await signIn.text();
    expect(signInHtml).not.toContain(payload);
    expect(signInHtml).toContain(
      "oauth_query=%3Cscript%3Ealert%281%29%3C%2Fscript%3E"
    );
  });

  it("lists only the session user's companies and refuses a non-member choice", async () => {
    const session = await createSessionFixture("org-select");
    const foreignOrgId = crypto.randomUUID();
    const scriptOrgId = crypto.randomUUID();
    const scriptOrgName = `<script>alert("org")</script>`;
    const now = new Date().toISOString();

    await env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, ?)`
    )
      .bind(foreignOrgId, "Foreign company", `foreign-${foreignOrgId}`, now)
      .run();

    await env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, ?)`
    )
      .bind(scriptOrgId, scriptOrgName, `script-${scriptOrgId}`, now)
      .run();

    await env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(crypto.randomUUID(), scriptOrgId, session.userId, "member", now)
      .run();

    const page = await exports.default.fetch(
      request("/select-organization", {
        headers: { cookie: session.cookie },
      })
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("org-select User");
    expect(html).not.toContain("Foreign company");
    expect(html).not.toContain(scriptOrgName);
    expect(html).toContain("&lt;script&gt;alert(&quot;org&quot;)&lt;/script&gt;");

    const denied = await exports.default.fetch(
      request("/api/auth/ui/select-organization", {
        method: "POST",
        headers: {
          cookie: session.cookie,
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          organizationId: foreignOrgId,
          oauth_query: "not-a-signed-query",
        }).toString(),
      })
    );
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain("not a member");

    const anonymous = await exports.default.fetch(
      request("/api/auth/ui/select-organization", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          organizationId: foreignOrgId,
          oauth_query: "not-a-signed-query",
        }).toString(),
      })
    );
    expect(anonymous.status).toBe(401);
  });

  it("submits the select-organization form like a browser and continues the OAuth flow", async () => {
    const session = await createSessionFixture("org-form");
    const orgId = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    )
      .bind(orgId, "Form Company", `form-${orgId}`, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(crypto.randomUUID(), orgId, session.userId, "member", now)
      .run();

    const register = await exports.default.fetch(
      request("/api/auth/oauth2/register", {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Form test client",
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"],
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        }),
      })
    );
    expect(register.status).toBe(201);
    const client = (await register.json()) as { client_id: string };

    const verifier = "verifier-0123456789-abcdefghijklmnopqrstuvwxyz-ABCDEFG";
    const challenge = btoa(
      String.fromCharCode(
        ...new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
        )
      )
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");

    const authorizeUrl = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      scope: "openid profile email offline_access",
      state: "state-form-test",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${ORIGIN}/mcp`,
    }).toString();

    const authorize = await exports.default.fetch(
      request(`${authorizeUrl.pathname}${authorizeUrl.search}`, {
        headers: { cookie: session.cookie },
        redirect: "manual",
      })
    );
    expect([302, 303]).toContain(authorize.status);
    const location = authorize.headers.get("location");
    expect(location).toBeTruthy();
    const selectUrl = new URL(location!, ORIGIN);
    expect(selectUrl.pathname).toBe("/select-organization");
    const oauthParams = new URLSearchParams(selectUrl.searchParams);
    oauthParams.delete("error");
    const oauthQuery = oauthParams.toString();
    expect(oauthQuery).toBeTruthy();

    const formResponse = await exports.default.fetch(
      request("/api/auth/ui/select-organization", {
        method: "POST",
        headers: {
          cookie: session.cookie,
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          organizationId: orgId,
          oauth_query: oauthQuery!,
        }).toString(),
      })
    );

    expect([200, 302, 303]).toContain(formResponse.status);
    if (formResponse.status === 200) {
      const body = (await formResponse.json()) as { url?: string; redirect?: boolean };
      expect(typeof body.url === "string" || body.redirect === true).toBe(true);
      if (typeof body.url === "string") {
        expect(body.url).toMatch(/consent|oauth2|authorize|claude\.ai/);
      }
    } else {
      const redirectTo = formResponse.headers.get("location") ?? "";
      expect(redirectTo).toMatch(/consent|oauth2|authorize|claude\.ai/);
    }

    // Existing boundary cases remain enforced.
    const denied = await exports.default.fetch(
      request("/api/auth/ui/select-organization", {
        method: "POST",
        headers: {
          cookie: session.cookie,
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          organizationId: crypto.randomUUID(),
          oauth_query: oauthQuery!,
        }).toString(),
      })
    );
    expect(denied.status).toBe(403);

    const anonymous = await exports.default.fetch(
      request("/api/auth/ui/select-organization", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          organizationId: orgId,
          oauth_query: oauthQuery!,
        }).toString(),
      })
    );
    expect(anonymous.status).toBe(401);
  });
});
