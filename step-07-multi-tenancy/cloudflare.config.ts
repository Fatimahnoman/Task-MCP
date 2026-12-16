import { defineConfig } from "cf";

export default defineConfig({
  name: "learn-mcp-step-07",
  main: "src/index.ts",
  compatibilityDate: "2026-12-10",
  vars: {
    BETTER_AUTH_URL: "https://learn-mcp-step-07.fatima-mcp.workers.dev",
  },
  d1: [
    {
      binding: "AUTH_DB",
      databaseName: "learn-mcp-step-07-auth",
      databaseId: "86e9cee9-dbc3-4e4d-98b0-9fdba86289fe",
    },
  ],
  kv: [
    {
      binding: "TENANT_KV",
      id: "cb382f2e3e824a2f9e921acf20ab2cc8",
    },
  ],
  hyperdrive: [
    {
      binding: "HYPERDRIVE_SHARED",
      id: "81c6d762d7474733a12bd803f480e46e",
    },
    {
      binding: "HYPERDRIVE_ENTERPRISE",
      id: "14e16eb814d244ecab000a65b1aefe0d",
    },
  ],
});
