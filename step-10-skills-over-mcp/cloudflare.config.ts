// Step 10 binds its own Cloudflare resources. The ids below are placeholders:
// create the real ones (`npx cf d1 create`, `npx cf kv namespace create`,
// `npx cf hyperdrive create`) and paste their ids in before deploying.
export default {
  worker: {
    name: "learn-mcp-step-10",
    main: "src/index.ts",
    compatibilityDate: "2026-12-18",
  },
  vars: {
    BETTER_AUTH_URL: "https://learn-mcp-step-10.fatima-mcp.workers.dev",
  },
  ai: {
    binding: "AI",
  },
  d1: [
    {
      binding: "AUTH_DB",
      databaseName: "learn-mcp-step-10-auth",
      databaseId: "cf5e0ccc-3386-4669-b8ab-58b04dbde529",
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
};
