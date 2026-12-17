export default {
  worker: {
    name: "learn-mcp-step-08",
    main: "src/index.ts",
    compatibilityDate: "2026-12-10",
  },
  vars: {
    BETTER_AUTH_URL: "https://learn-mcp-step-08.fatima-mcp.workers.dev",
  },
  ai: {
    binding: "AI",
  },
  d1: [
    {
      binding: "AUTH_DB",
      databaseName: "learn-mcp-step-08-auth",
      databaseId: "4f1902b5-d5d4-4753-80d2-8473eccbbe20",
    },
  ],
  kv: [
    {
      binding: "TENANT_KV",
      id: "33749c5efd0747c9a1cd0834a777d5cf",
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
};