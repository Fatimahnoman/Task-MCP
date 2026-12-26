import { bindings, defineConfig, exports, triggers } from "cf/config";

// Step 12 binds its own Cloudflare resources. The ids below are placeholders:
// create the real ones (`npx cf d1 create`, `npx cf kv namespace create`,
// `npx cf hyperdrive create`) and paste their ids in before deploying.
export default defineConfig({
  worker: {
    name: "learn-mcp-step-12",
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-24",
    env: {
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-12.fatima-mcp.workers.dev"
      ),
      AI: bindings.ai({}),
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-12-auth",
        id: "58f64137-a012-4bb1-9e90-748ba0c5816c",
      }),
      TENANT_KV: bindings.kv({ id: "73750e3576a2409d9252dcce3258362d" }),
      HYPERDRIVE_SHARED: bindings.hyperdrive({
        id: "81c6d762d7474733a12bd803f480e46e",
      }),
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
        id: "14e16eb814d244ecab000a65b1aefe0d",
      }),
      USER_STATE: bindings.durableObject({
        worker: "learn-mcp-step-12",
        exportName: "UserState",
      }),
      ORDER_IMPORTS: bindings.queue({
        name: "learn-mcp-step-12-order-imports",
      }),
    },
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-12-order-imports",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
      }),
      triggers.queue({
        name: "learn-mcp-step-12-order-imports-dlq",
      }),
    ],
    exports: {
      default: exports.worker(),
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
