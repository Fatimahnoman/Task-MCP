import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callTool, createFixture, errorText } from "./helpers";
import { setupTestDatabase, teardownTestDatabase } from "./db-helpers";

const hasRealDb = typeof env.DATABASE_URL === "string" && env.DATABASE_URL.length > 0;
const hasTestDb = typeof (env as { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL === "string"
  && ((env as { TEST_DATABASE_URL?: string }).TEST_DATABASE_URL ?? "").length > 0;

describe("Workers-runtime real DB connection check (3 sales tools)", () => {
  beforeAll(async () => {
    if (!hasRealDb || !hasTestDb) return;
    // Apply migrations only to the disposable test database (same safety guard as setupTestDatabase/sales-db.spec.ts).
    // Never apply migrations to any other database.
    const testUrl = (env as { TEST_DATABASE_URL: string }).TEST_DATABASE_URL;
    const db = await setupTestDatabase({
      testUrl,
      // Workers config binds DATABASE_URL from TEST_DATABASE_URL only (never dev). Passing undefined
      // means we do not compare against a dev binding; the other guards still apply.
      databaseUrl: undefined,
    });
    await teardownTestDatabase(db);
  }, 60_000);

  it.skipIf(!hasRealDb)(
    "runs describe_schema, answer_business_question, compare_designs against real data",
    async () => {
      const fixture = await createFixture({ role: "member", label: "db-runtime" });

      const schema = await callTool("describe_schema", {}, fixture.token);
      expect(schema.result?.isError).not.toBe(true);
      const cols = (schema.result?.structuredContent?.columns ?? []) as Array<Record<string, unknown>>;
      expect(cols.length).toBeGreaterThan(0);

      const answer = await callTool(
        "answer_business_question",
        { question: "monthly_revenue" },
        fixture.token
      );
      expect(answer.result?.isError).not.toBe(true);
      const rows = (answer.result?.structuredContent?.rows ?? []) as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(0);

      const compare = await callTool("compare_designs", { question: "total_revenue" }, fixture.token);
      expect(compare.result?.isError).not.toBe(true);
      const normalized = (compare.result?.structuredContent?.normalized ?? []) as Array<Record<string, unknown>>;
      expect(normalized.length).toBeGreaterThan(0);

      // sanity: no DB error text leaked
      for (const text of [errorText(schema), errorText(answer), errorText(compare)]) {
        expect(text).not.toContain("postgres://");
        expect(text).not.toContain("ECONNREFUSED");
      }
    },
    30_000
  );
});