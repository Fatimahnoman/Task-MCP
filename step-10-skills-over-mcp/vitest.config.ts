import { randomBytes } from "node:crypto";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.resolve(process.cwd(), "migrations"));
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          compatibilityDate: "2026-08-22",
          bindings: {
            BETTER_AUTH_URL: "https://learn-mcp-step-10.fatima-mcp.workers.dev",
            BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
            TEST_MIGRATIONS: migrations,
            USE_TEST_EMBEDDER: "true",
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
    exclude: [
      "**/node_modules/**",
      "**/.wrangler/**",
      "test/sales-db.spec.ts",
      "test/db-unavailable.spec.ts",
      "test/rls-db.spec.ts",
    ],
  },
});