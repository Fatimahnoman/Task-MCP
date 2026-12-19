import { Client } from "pg";
import { applyMigrations } from "./migrate.mjs";

const urls = [
  process.env.DATABASE_URL,
  process.env.ENTERPRISE_DATABASE_URL,
].filter(Boolean);

if (urls.length === 0) {
  console.error("Set DATABASE_URL (and optionally ENTERPRISE_DATABASE_URL) before running.");
  process.exit(1);
}

for (const [idx, url] of urls.entries()) {
  const label = idx === 0 ? "shared" : "enterprise";
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const applied = await applyMigrations(client);
    console.log(`[${label}] applied ${applied.length} migration(s).`);
  } finally {
    await client.end();
  }
}
