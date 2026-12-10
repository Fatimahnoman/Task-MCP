import { Client } from "@neondatabase/serverless";

export type DbEnv = {
  DATABASE_URL?: string;
};

export type DbClient = Client;

export const DB_UNAVAILABLE_MESSAGE =
  "Database unavailable. Try again, and check the server's database connection.";

function safeErrorLog(error: unknown): string {
  // Never log connection strings or host-bearing details.
  if (error instanceof Error) {
    return error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted-database-url]");
  }
  return "Unknown database error";
}

/**
 * Create a Postgres client for one request. Callers must connect/end it.
 * Uses Neon's serverless driver (HTTP/WebSocket) so it works in Workers
 * where a raw pg TCP socket cannot connect.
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
  client.on("error", (error) => {
    console.error("Postgres client error:", safeErrorLog(error));
  });
  return client;
}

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