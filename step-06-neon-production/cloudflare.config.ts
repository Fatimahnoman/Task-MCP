import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "learn-mcp-step-06",
    // A path, not an imported module: importing the entrypoint here makes the
    // generated Env type circular (Env -> config -> entrypoint -> Env), and
    // TypeScript then loses the bindings in modules the entrypoint imports.
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-10",
    env: {
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.fatima-mcp.workers.dev"),
      AUTH_DB: bindings.d1({
        id: "ca83e52d-ea95-4a58-9d1c-c4cf562accd9",
        name: "learn-mcp-step-06-auth",
      }),
      // Hyperdrive fronts the step-06 Neon production branch.
      // IMPORTANT: keep Hyperdrive query caching disabled for this config.
      // Tenant isolation is set per transaction (set_config app.tenant_id), so
      // a cache keyed by query text could return one company's rows to
      // another company.
      HYPERDRIVE: bindings.hyperdrive({
        id: "b7242b9b070949ca8d97bf68a844cc9f",
      }),
    },
  },
});
