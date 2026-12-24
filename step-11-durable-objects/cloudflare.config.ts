import { bindings, defineConfig, exports } from "cf/config";

// Step 11 binds its own Cloudflare resources. The ids below are placeholders:
// create the real ones (`npx cf d1 create`, `npx cf kv namespace create`,
// `npx cf hyperdrive create`) and paste their ids in before deploying.
export default defineConfig({
  worker: {
    name: "learn-mcp-step-11",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-21",
    env: {
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-11.fatima-mcp.workers.dev"
      ),
      AI: bindings.ai({}),
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-11-auth",
        id: "c32d4490-73b9-47f9-8ac0-b13c4b293419",
      }),
      TENANT_KV: bindings.kv({ id: "e954df97a1c4485d8d51b0b675a27ca8" }),
      HYPERDRIVE_SHARED: bindings.hyperdrive({
        id: "81c6d762d7474733a12bd803f480e46e",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "14e16eb814d244ecab000a65b1aefe0d",
      }),
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-11",
        exportName: "UserState",
      }),
    },
    exports: {
      default: exports.worker(),
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
