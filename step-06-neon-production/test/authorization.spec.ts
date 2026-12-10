import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  callTool,
  createFixture,
  errorText,
  mintToken,
  ORIGIN,
  postMcp,
  rpc,
} from "./helpers";

function decodedChallenge(response: Response): string {
  const challenge = response.headers.get("www-authenticate") ?? "";
  try {
    return decodeURIComponent(challenge);
  } catch {
    return challenge;
  }
}

describe("protected MCP transport and tenant authorization", () => {
  it("returns 401 with protected-resource discovery for a missing token", async () => {
    const response = await postMcp("tools/list", {});
    expect(response.status).toBe(401);

    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge.toLowerCase()).toContain("resource_metadata");
    expect(decodedChallenge(response)).toContain(
      "/.well-known/oauth-protected-resource"
    );
  });

  it("rejects a validly signed token for the wrong audience", async () => {
    const token = await mintToken({ audience: `${ORIGIN}/not-mcp` });
    const response = await postMcp("tools/list", {}, token);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("rejects an expired token", async () => {
    const token = await mintToken({ expiresInSeconds: -60 });
    const response = await postMcp("tools/list", {}, token);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("rejects a token signed with an unexpected issuer", async () => {
    const token = await mintToken({ issuer: `${ORIGIN}/not-the-auth-server` });
    const response = await postMcp("tools/list", {}, token);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("rejects a token whose signature was changed", async () => {
    const token = await mintToken();
    const parts = token.split(".");
    expect(parts).toHaveLength(3);
    const signature = parts[2] ?? "";
    const middle = Math.floor(signature.length / 2);
    const changed = signature[middle] === "A" ? "B" : "A";
    parts[2] = `${signature.slice(0, middle)}${changed}${signature.slice(middle + 1)}`;
    const response = await postMcp("tools/list", {}, parts.join("."));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("allows an admin and refuses a member for list_company_members", async () => {
    const orgId = crypto.randomUUID();
    const admin = await createFixture({ role: "admin", orgId, label: "admin" });
    const member = await createFixture({ role: "member", orgId, label: "member" });

    const denied = await callTool("list_company_members", {}, member.token);
    expect(denied.result?.isError).toBe(true);
    expect(errorText(denied)).toContain("Permission denied (403)");

    const allowed = await callTool("list_company_members", {}, admin.token);
    expect(allowed.result?.isError).not.toBe(true);
    const members = (allowed.result?.structuredContent?.members ?? []) as Array<{
      id: string;
      role: string;
    }>;
    const ids = members.map((row) => row.id);
    expect(ids).toEqual(expect.arrayContaining([admin.userId, member.userId]));
    expect(members.find((row) => row.id === member.userId)?.role).toBe("member");
  });

  it("refuses the next admin call after demotion and all calls after removal", async () => {
    const orgId = crypto.randomUUID();
    const admin = await createFixture({ role: "admin", orgId, label: "temporary" });

    const before = await callTool("list_company_members", {}, admin.token);
    expect(before.result?.isError).not.toBe(true);

    await env.AUTH_DB.prepare(
      "UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?"
    )
      .bind("member", admin.userId, orgId)
      .run();

    const afterDemotion = await callTool("list_company_members", {}, admin.token);
    expect(afterDemotion.result?.isError).toBe(true);
    expect(errorText(afterDemotion)).toContain("403");

    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE userId = ? AND organizationId = ?"
    )
      .bind(admin.userId, orgId)
      .run();

    const afterRemoval = await postMcp("tools/list", {}, admin.token);
    expect(afterRemoval.status).toBe(403);
  });

  it("keeps company scope out of tool inputs (no orgId/userId/sql accepted)", async () => {
    const fixture = await createFixture({ role: "member", label: "scope" });
    const listed = await rpc("tools/list", {}, fixture.token);
    const tools = (listed.result?.tools ?? []) as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;

    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("userId");
      expect(props).not.toContain("user_id");
      expect(props).not.toContain("companyId");
      expect(props).not.toContain("sql");
    }
  });
});