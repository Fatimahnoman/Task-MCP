import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/sales-db.spec.ts", "test/db-unavailable.spec.ts", "test/rls-db.spec.ts"],
    // DB tests talk to a real disposable Postgres database; keep them explicit.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
