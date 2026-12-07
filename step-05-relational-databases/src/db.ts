import pg from "pg";

const { Client } = pg;

export type DbEnv = {
  DATABASE_URL: string;
};

export type DbClient = pg.Client;

/**
 * Create a Postgres client for one request. Callers must connect/end it.
 * An error listener is attached so a dropped connection is logged instead of
 * becoming an unhandled error that crashes the request.
 */
export function createDbClient(databaseUrl: string): DbClient {
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (error) => {
    console.error("Postgres client error:", error.message);
  });
  return client;
}

export async function withDatabase<T>(
  databaseUrl: string,
  fn: (client: DbClient) => Promise<T>
): Promise<T> {
  const client = createDbClient(databaseUrl);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
