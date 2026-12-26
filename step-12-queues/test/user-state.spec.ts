import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, getUserState, userObjectName, type Draft } from "../src/user-state";
import { callTool, createFixture, errorText, mintToken } from "./helpers";

async function createFixtureFor(userId: string, orgId: string, role = "member") {
  const now = new Date().toISOString();
  await env.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, ?, ?)`
  )
    .bind(userId, `user ${userId}`, `${userId}@example.test`, now, now)
    .run();
  await env.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
     VALUES (?, ?, ?, ?)`
  )
    .bind(orgId, `org ${orgId}`, `org-${orgId}`, now)
    .run();
  await env.AUTH_DB.prepare(
    `INSERT INTO member (id, organizationId, userId, role, createdAt)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), orgId, userId, role, now)
    .run();
  return { userId, orgId, role, token: await mintToken({ userId, orgId }) };
}

describe("UserState Durable Object", () => {
  it("keeps the same userId in different orgs in different objects", async () => {
    const sharedUserId = crypto.randomUUID();
    const orgA = crypto.randomUUID();
    const orgB = crypto.randomUUID();
    const a = await createFixtureFor(sharedUserId, orgA);
    const b = await createFixtureFor(sharedUserId, orgB);

    // The name is built only from the verified tenant context.
    expect(userObjectName({ orgId: orgA, userId: sharedUserId })).toBe(
      `org:${orgA}:user:${sharedUserId}`
    );
    expect(userObjectName({ orgId: orgA, userId: sharedUserId })).not.toBe(
      userObjectName({ orgId: orgB, userId: sharedUserId })
    );

    // Direct object writes stay isolated.
    const stubA = getUserState({ orgId: orgA, userId: sharedUserId });
    const stubB = getUserState({ orgId: orgB, userId: sharedUserId });
    await stubA.addToDraft({
      customerId: "CUST-A",
      orderDate: "2026-12-01",
      items: [{ productId: "P1", quantity: 1 }],
    });
    expect((await stubA.viewDraft())?.customerId).toBe("CUST-A");
    expect(await stubB.viewDraft()).toBeNull();

    // The MCP tools see the same isolation.
    const viewA = await callTool("view_draft", {}, a.token);
    const viewB = await callTool("view_draft", {}, b.token);
    expect((viewA.result?.structuredContent?.draft as { customerId: string }).customerId).toBe("CUST-A");
    expect(viewB.result?.structuredContent?.draft).toBeNull();

    // Mutating B does not touch A.
    await callTool(
      "add_to_draft",
      { customerId: "CUST-B", items: [{ productId: "P2", quantity: 2 }] },
      b.token
    );
    const aAfter = await callTool("view_draft", {}, a.token);
    const bAfter = await callTool("view_draft", {}, b.token);
    expect((aAfter.result?.structuredContent?.draft as { customerId: string }).customerId).toBe("CUST-A");
    expect((bAfter.result?.structuredContent?.draft as { customerId: string }).customerId).toBe("CUST-B");
  });

  it("enforces 20 write calls per user per minute even when calls race", async () => {
    const fixture = await createFixture({ role: "member", label: "ratelimit" });

    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        callTool(
          "add_to_draft",
          { items: [{ productId: "P1", quantity: 1 }] },
          fixture.token
        )
      )
    );

    const allowed = results.filter((r) => !r.result?.isError);
    const blocked = results.filter((r) => r.result?.isError);

    expect(allowed).toHaveLength(20);
    expect(blocked).toHaveLength(10);
    for (const r of blocked) {
      const text = errorText(r);
      expect(text).toMatch(/Rate limit exceeded/);
      expect(text).toMatch(/Try again in \d+ second/);
    }

    // The draft holds exactly the 20 accepted writes (same product merges quantity).
    const draft = await getUserState(fixture).viewDraft();
    expect(draft?.items).toEqual([{ productId: "P1", quantity: 20 }]);
  });

  it("sets a 24-hour alarm and clears an untouched draft when it fires", async () => {
    const stub = getUserState({ orgId: crypto.randomUUID(), userId: crypto.randomUUID() });
    await stub.addToDraft({
      customerId: "CUST-OLD",
      items: [{ productId: "P1", quantity: 1 }],
    });

    const alarmAt = await runInDurableObject(stub, async (_instance, state) => {
      return await state.storage.getAlarm();
    });
    expect(alarmAt).not.toBeNull();
    expect((alarmAt ?? 0) - Date.now()).toBeLessThanOrEqual(DRAFT_TTL_MS);

    await runInDurableObject(stub, async (instance, state) => {
      const draft = state.storage.kv.get<Draft>("draft");
      if (!draft) throw new Error("draft missing");
      // Simulate 24 hours without edits, then fire the alarm.
      draft.updatedAt = Date.now() - DRAFT_TTL_MS - 1000;
      state.storage.kv.put("draft", draft);
      await instance.alarm();
      expect(state.storage.kv.get("draft")).toBeUndefined();
    });
    expect(await stub.viewDraft()).toBeNull();
  });
});
