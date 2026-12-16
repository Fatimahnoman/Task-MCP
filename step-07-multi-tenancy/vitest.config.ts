import { randomBytes } from "node:crypto";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      // The plugin's Miniflare database starts empty, so tests apply the same
      // generated migration that learners apply locally and remotely.
      const migrations = await readD1Migrations(path.resolve(process.cwd(), "migrations"));
      return {
        // TODO(cf-migration): switch to `config: true` once @cloudflare/vitest-plugin
        // in this project supports reading cloudflare.config.ts in this environment.
        wrangler: { configPath: "./wrangler.jsonc" },
        // The deprecated pool ships an older workerd; this affects tests only.
        miniflare: {
          compatibilityDate: "2026-08-22",
          bindings: {
            // Miniflare otherwise rewrites vars to its local origin. Keep the
            // same value the deployed Worker binds.
            BETTER_AUTH_URL: "https://learn-mcp-step-06.fatima-mcp.workers.dev",
            // Generate a throwaway test key so no credential value lives in source.
            BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
            TEST_MIGRATIONS: migrations,
            // Real-DB tests only. Never printed. Provided by the test runner's environment.
            // Safety: never bind the dev DATABASE_URL. Workers tests only get TEST_DATABASE_URL.
            ...(process.env.TEST_DATABASE_URL
              ? { TEST_DATABASE_URL: process.env.TEST_DATABASE_URL }
              : {}),
            DATABASE_URL: process.env.TEST_DATABASE_URL ?? "",
          },
        },
      };
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
    // Real-DB tests run in plain Node via vitest.db.config.ts (npm run test:db).
    exclude: [
      "**/node_modules/**",
      "**/.wrangler/**",
      "test/sales-db.spec.ts",
      "test/db-unavailable.spec.ts",
      "test/rls-db.spec.ts",
    ],
  },
});
