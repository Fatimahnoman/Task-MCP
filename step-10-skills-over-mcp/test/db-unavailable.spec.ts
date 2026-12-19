import { describe, expect, it } from "vitest";
import { withDatabase, DB_UNAVAILABLE_MESSAGE } from "../src/db";
import { describeSchema, runNamedQuestion, runCompare } from "../src/sales";

describe("DB-unavailable handling (node, no real DB)", () => {
  it("returns the fixed short message quickly for an unreachable database and leaks no connection details", async () => {
    // Unreachable local port; no external network, no secrets.
    const unreachableUrl = "postgresql://user:pass@127.0.0.1:1/testdb";
    const started = Date.now();

    for (const op of [
      () => withDatabase(unreachableUrl, (client) => describeSchema(client)),
      () => withDatabase(unreachableUrl, (client) => runNamedQuestion(client, "org-1", "monthly_revenue", 10)),
      () => withDatabase(unreachableUrl, (client) => runCompare(client, "org-1", "total_revenue")),
      () => withDatabase(undefined, (client) => describeSchema(client)),
      () => withDatabase("", (client) => describeSchema(client)),
    ]) {
      await expect(op()).rejects.toThrow(DB_UNAVAILABLE_MESSAGE);
    }

    const elapsedMs = Date.now() - started;
    // Should fail fast (connection timeout 5s per attempt worst case, but local closed port should be immediate).
    expect(elapsedMs).toBeLessThan(15_000);
  });

  it("the fixed message contains no connection string, host name, or pg error text", async () => {
    const unreachableUrl = "postgresql://secret-user:secret-pass@127.0.0.1:1/secret-db";
    try {
      await withDatabase(unreachableUrl, (client) => describeSchema(client));
      throw new Error("expected withDatabase to throw");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toBe(DB_UNAVAILABLE_MESSAGE);
      expect(message).not.toContain("127.0.0.1");
      expect(message).not.toContain("secret-user");
      expect(message).not.toContain("secret-db");
      expect(message).not.toContain("postgres://");
      expect(message).not.toContain("postgresql://");
      expect(message).not.toContain("ECONNREFUSED");
      expect(message).not.toContain("connect ECONNREFUSED");
      expect(message).not.toContain("password");
      // fixed message is the only allowed content
      expect(message).toBe("Database unavailable. Try again, and check the server's database connection.");
    }
  });
});