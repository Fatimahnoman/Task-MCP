import { Client } from "pg";

export type DbEnv = {
  /**
   * Temporary direct connection string used for local development and tests.
   * When it is set it wins, so a disposable test database can be selected
   * without touching the deployed Hyperdrive config. Production leaves it
   * unset and reaches Neon through Hyperdrive only.
   */
  DATABASE_URL?: string;
  /** Cloudflare Hyperdrive binding (production and local Hyperdrive dev). */
  HYPERDRIVE?: { connectionString: string };
};

export type DbClient = Client;

/** A database error the tool can explain to the user and they can fix. */
export class RecoverableDbError extends Error {}

export const DB_UNAVAILABLE_MESSAGE =
  "Database unavailable. Try again, and check the server's database connection.";

/**
 * Pick the connection string for this call. An explicit DATABASE_URL wins so
 * local dev and tests can point at a disposable branch; everything else goes
 * through Hyperdrive, which pools connections for the Worker.
 */
export function resolveDatabaseUrl(env: DbEnv): string | undefined {
  return env.DATABASE_URL || env.HYPERDRIVE?.connectionString;
}

function safeErrorLog(error: unknown): string {
  // Never log connection strings or host-bearing details.
  if (error instanceof Error) {
    return error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted-database-url]");
  }
  return "Unknown database error";
}

/**
 * Create a Postgres client for one request. Callers must connect/end it.
 * `pg` reaches Neon through Hyperdrive (or a direct URL locally), so the
 * Worker never holds its own long-lived TCP connection.
 * An error listener is attached so a dropped connection is logged instead of
 * becoming an unhandled error that crashes the request.
 */
export function createDbClient(databaseUrl: string): DbClient {
  const client = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    // Fail fast on hung queries so the tool returns the fixed error promptly.
    query_timeout: 5_000,
  });
  // Attach before connect and keep it through end(): pg-cloudflare reports a
  // close-race error after end(), and without a listener that is an unhandled
  // rejection even though the query already succeeded (node-postgres #3805).
  client.on("error", (error) => {
    // That race is expected teardown noise, not a failed request. A real
    // connection failure also rejects the query, which the caller logs.
    if (error instanceof Error && error.message === "This socket has been closed.") {
      return;
    }
    console.error("Postgres client error:", safeErrorLog(error));
  });
  return client;
}

/**
 * Run a function with one client and no tenant transaction. Only for schema
 * inspection, which reads no company rows. Business data uses forTenant.
 */
export async function withDatabase<T>(
  databaseUrl: string | undefined,
  fn: (client: DbClient) => Promise<T>
): Promise<T> {
  if (!databaseUrl) {
    throw new Error(DB_UNAVAILABLE_MESSAGE);
  }
  const client = createDbClient(databaseUrl);
  try {
    await client.connect();
    return await fn(client);
  } catch (error) {
    console.error("Database operation failed:", safeErrorLog(error));
    throw new Error(DB_UNAVAILABLE_MESSAGE);
  } finally {
    try {
      await client.end();
    } catch {
      // ignore close errors after a failed request
    }
  }
}

/** The verified company and the connection string for one tool call. */
export type TenantContext = {
  databaseUrl: string | undefined;
  orgId: string;
};

/**
 * Run one tool call inside a transaction whose tenant is the signed-in
 * company. `set_config('app.tenant_id', $1, true)` is transaction-local
 * (`true`), so a pooled Hyperdrive connection never carries a company over to
 * the next request (book lesson 19.9). Row-level security compares every row
 * with this setting, so forgetting it means seeing and writing nothing.
 *
 * The company always comes from the verified token, never from tool input.
 */
export async function forTenant<T>(
  context: TenantContext,
  fn: (client: DbClient) => Promise<T>
): Promise<T> {
  const { databaseUrl, orgId } = context;
  if (!databaseUrl || !orgId) {
    throw new Error(DB_UNAVAILABLE_MESSAGE);
  }
  const client = createDbClient(databaseUrl);
  try {
    await client.connect();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors; the original error is the one to report
    }
    // A recoverable error explains what the user can fix (for example a
    // missing customer). Everything else is reported with the fixed message so
    // no host, query or row details leak.
    if (error instanceof RecoverableDbError) {
      throw error;
    }
    console.error("Tenant database operation failed:", safeErrorLog(error));
    throw new Error(DB_UNAVAILABLE_MESSAGE);
  } finally {
    try {
      await client.end();
    } catch {
      // ignore close errors after a failed request
    }
  }
}
