// Production binds Hyperdrive as HYPERDRIVE in cloudflare.config.ts.
// The Wrangler file used by the local Vitest runtime deliberately omits the
// binding (local Hyperdrive emulation cannot spawn reliably on this machine),
// and tests reach the database through DATABASE_URL instead. Declare the type
// here so application code still compiles against the production binding.
interface Env {
  HYPERDRIVE?: { connectionString: string };
  BETTER_AUTH_SECRET: string;
  USER_STATE: DurableObjectNamespace<import("./user-state").UserState>;
  ORDER_IMPORTS: Queue;
}

declare namespace Cloudflare {
  interface Env {
    HYPERDRIVE?: { connectionString: string };
    BETTER_AUTH_SECRET: string;
    USER_STATE: DurableObjectNamespace<import("./user-state").UserState>;
    ORDER_IMPORTS: Queue;
  }
}
