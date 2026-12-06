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

  it("stops user A from reading, deleting or listing user B's note", async () => {
    const userA = await createFixture({ role: "member", label: "user-a" });
    const userB = await createFixture({ role: "member", label: "user-b" });

    const created = await callTool(
      "create_note",
      {
        title: "Private note",
        body: "Only A may read this",
        category: "work",
      },
      userA.token
    );
    expect(created.result?.isError).not.toBe(true);
    const id = created.result?.structuredContent?.id as string;
    expect(id).toBeTypeOf("string");

    const bRead = await callTool("get_note", { id }, userB.token);
    expect(bRead.result?.isError).toBe(true);
    expect(errorText(bRead)).toContain("not found");

    const bDelete = await callTool("delete_note", { id }, userB.token);
    expect(bDelete.result?.structuredContent?.deleted).toBe(false);

    // B's failed delete did not touch A's key.
    const aRead = await callTool("get_note", { id }, userA.token);
    expect(aRead.result?.structuredContent?.id).toBe(id);

    const bList = await callTool("list_notes", { limit: 50 }, userB.token);
    const listedIds = (
      (bList.result?.structuredContent?.notes ?? []) as Array<{ id: string }>
    ).map((note) => note.id);
    expect(listedIds).not.toContain(id);
  });

  it("fails resources/read for another user's note", async () => {
    const userA = await createFixture({ role: "member", label: "resource-a" });
    const userB = await createFixture({ role: "member", label: "resource-b" });

    const created = await callTool(
      "create_note",
      { title: "Private resource", body: "A only", category: "idea" },
      userA.token
    );
    const id = created.result?.structuredContent?.id as string;
    const uri = `note://${id}`;

    const denied = await rpc("resources/read", { uri }, userB.token, uri);
    expect(denied.error?.code).toBe(-32602);
    expect(denied.result?.contents).toBeUndefined();

    const allowed = await rpc("resources/read", { uri }, userA.token, uri);
    expect(allowed.error).toBeUndefined();
    expect(allowed.result?.contents).toHaveLength(1);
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
});
