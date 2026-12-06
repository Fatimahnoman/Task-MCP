import { env, exports } from "cloudflare:workers";
import { createAuth, ORG_CLAIM, type AuthEnv } from "../src/auth";

export const ORIGIN = "https://learn-mcp-step-05.fatima-mcp.workers.dev";
export const ISSUER = `${ORIGIN}/api/auth`;
export const RESOURCE = `${ORIGIN}/mcp`;
const SCOPES = "openid profile email offline_access";

export type RpcResponse = {
  jsonrpc: string;
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    resources?: Array<{ uri: string; name?: string }>;
    resourceTemplates?: Array<{ uriTemplate: string }>;
    messages?: Array<{ role: string; content: { type: string; text?: string } }>;
    prompts?: Array<{
      name: string;
      description?: string;
      arguments?: Array<{ name: string }>;
    }>;
    [key: string]: unknown;
  };
  error?: { code: number; message: string; data?: unknown };
};

export type Fixture = {
  userId: string;
  orgId: string;
  role: string;
  token: string;
};

type TokenOptions = {
  userId?: string;
  orgId?: string;
  issuer?: string;
  audience?: string;
  expiresInSeconds?: number;
};

/** Sign a token with the same Better Auth key the resource server verifies. */
export async function mintToken(options: TokenOptions = {}): Promise<string> {
  const auth = createAuth(env as AuthEnv);
  const now = Math.floor(Date.now() / 1000);
  const signed = await auth.api.signJWT({
    body: {
      payload: {
        sub: options.userId ?? crypto.randomUUID(),
        iss: options.issuer ?? ISSUER,
        aud: options.audience ?? RESOURCE,
        azp: "test-client",
        scope: SCOPES,
        iat: now,
        exp: now + (options.expiresInSeconds ?? 3600),
        jti: crypto.randomUUID(),
        [ORG_CLAIM]: options.orgId ?? crypto.randomUUID(),
      },
    },
  });
  return signed.token;
}

/** Create a user/member (and a company, if needed) directly in the auth DB. */
export async function createFixture(
  options: { role?: string; orgId?: string; label?: string } = {}
): Promise<Fixture> {
  const userId = crypto.randomUUID();
  const orgId = options.orgId ?? crypto.randomUUID();
  const role = options.role ?? "member";
  const now = new Date().toISOString();
  const label = options.label ?? "user";

  await env.AUTH_DB.prepare(
    `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, ?, ?)`
  )
    .bind(userId, `${label} ${userId}`, `${label}-${userId}@example.test`, now, now)
    .run();

  // Insert-or-ignore lets several users share one company fixture.
  await env.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
     VALUES (?, ?, ?, ?)`
  )
    .bind(orgId, `${label} company`, `test-${orgId}`, now)
    .run();

  await env.AUTH_DB.prepare(
    `INSERT INTO member (id, organizationId, userId, role, createdAt)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), orgId, userId, role, now)
    .run();

  return { userId, orgId, role, token: await mintToken({ userId, orgId }) };
}

export type SessionFixture = {
  cookie: string;
  userId: string;
};

/** Sign up through the real endpoint so the cookie format stays authentic. */
export async function createSessionFixture(
  label = "session"
): Promise<SessionFixture> {
  const auth = createAuth(env as AuthEnv);
  const password = crypto.randomUUID();
  const response = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        host: new URL(ORIGIN).host,
        origin: ORIGIN,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: `${label} User`,
        email: `${label}-${crypto.randomUUID()}@example.test`,
        password,
      }),
    })
  );
  if (!response.ok) {
    throw new Error(`sign-up returned HTTP ${response.status}`);
  }

  const setCookie = response.headers.get("set-cookie") ?? "";
  const match =
    /(?:^|,)\s*((?:__Secure-)?better-auth\.session_token)=([^;]+)/.exec(
      setCookie
    );
  if (!match?.[1] || !match[2]) {
    throw new Error("sign-up did not set a session cookie");
  }
  const cookie = `${match[1]}=${match[2]}`;

  const session = await auth.api.getSession({ headers: { cookie } });
  if (!session) throw new Error("the new session was not readable");
  return { cookie, userId: session.user.id };
}

export function noteKeyFor(fixture: Fixture, id: string): string {
  return `org:${fixture.orgId}:user:${fixture.userId}:note:${id}`;
}

export function notePrefixFor(fixture: Fixture): string {
  return `org:${fixture.orgId}:user:${fixture.userId}:note:`;
}

export async function postMcp(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
  name?: string
): Promise<Response> {
  const headers: Record<string, string> = {
    // Synthetic Requests in Workers tests do not get a Host header for free.
    host: new URL(ORIGIN).host,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  if (name !== undefined) headers["Mcp-Name"] = name;

  return exports.default.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    })
  );
}

export function parseRpcBody(raw: string): RpcResponse {
  const json = raw.startsWith("{")
    ? raw
    : raw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .find((line) => line.startsWith("{"));
  if (json === undefined) throw new Error(`Unexpected /mcp response: ${raw}`);
  return JSON.parse(json) as RpcResponse;
}

export async function rpc(
  method: string,
  params: Record<string, unknown>,
  token: string,
  name?: string
): Promise<RpcResponse> {
  const response = await postMcp(method, params, token, name);
  if (response.status !== 200) {
    throw new Error(`${method} returned HTTP ${response.status}`);
  }
  return parseRpcBody((await response.text()).trim());
}

export async function callTool(
  name: string,
  args: Record<string, unknown>,
  token: string
): Promise<RpcResponse> {
  return rpc("tools/call", { name, arguments: args }, token, name);
}

export function errorText(result: RpcResponse): string {
  return result.result?.content?.map((block) => block.text ?? "").join(" ") ?? "";
}
