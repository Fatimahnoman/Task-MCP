import fs from "node:fs";
import path from "node:path";
import pg from "pg";

const { Client } = pg;
const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;

// Load .dev.vars if present (never commits secrets)
const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
if (fs.existsSync(devVarsPath)) {
  const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2];
    }
  }
}

export const SAMPLE_POLICIES = {
  company_a: [
    {
      document_id: "discounts.md",
      title: "Company A Discount Policy",
      content: [
        "# Discount Policy",
        "1. First-time buyers and new customers may receive up to a 10% introductory discount; 15% discounts are not permitted without VP sign-off.",
        "2. Bulk orders exceeding 500 units qualify for a 12% volume discount.",
        "3. Seasonal clearance items are sold at fixed net prices with zero additional promotional discounts.",
      ].join("\n"),
    },
    {
      document_id: "returns.md",
      title: "Company A Returns & RMA Policy",
      content: [
        "# Returns Policy",
        "1. Opened items may be returned within 14 days only if unused and in original protective packaging, subject to a 15% inspection fee.",
        "2. Defective or damaged goods may be returned within 30 days of delivery for a full replacement or credit.",
        "3. Custom-labeled pallets and temperature-sensitive biological supplies are final sale once opened.",
      ].join("\n"),
    },
    {
      document_id: "credit-terms.md",
      title: "Company A Credit & Payment Terms",
      content: [
        "# Credit Terms",
        "1. Approved wholesale accounts receive Net 30 payment terms up to a $25,000 credit limit.",
        "2. Invoices unpaid after 30 days incur a 1.5% monthly late fee.",
      ].join("\n"),
    },
  ],
  company_b: [
    {
      document_id: "discounts.md",
      title: "Company B Strict Margin Discount Policy",
      content: [
        "# Discount Policy",
        "1. New customers are limited to a maximum 5% welcome discount; sales reps cannot grant 15% discounts.",
        "2. Any price reduction or discount above 8% requires written approval from the Regional Finance Director.",
        "3. Annual contract renewals include a flat 4% loyalty rebate.",
      ].join("\n"),
    },
    {
      document_id: "returns.md",
      title: "Company B Cold-Chain & Warehouse Returns",
      content: [
        "# Returns Policy",
        "1. Opened cold-chain packaging and insulated vaccine coolers cannot be returned once the tamper seal is broken.",
        "2. Unopened standard warehouse items returned within 21 days incur a 10% restocking fee.",
        "3. Carrier-damaged shipments must be reported within 48 hours with photos.",
      ].join("\n"),
    },
    {
      document_id: "credit-terms.md",
      title: "Company B Enterprise Credit Terms",
      content: [
        "# Credit Terms",
        "1. Newly onboarded enterprise accounts start with Net 15 terms and a $10,000 initial credit limit.",
        "2. Accounts with six months of on-time payments may upgrade to Net 45 terms.",
      ].join("\n"),
    },
  ],
};

export function splitPassages(rawContent) {
  const lines = rawContent.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    out.push({ line: i + 1, content: trimmed });
  }
  return out;
}

export function deterministicTestEmbed(text) {
  const vec = new Float64Array(EMBEDDING_DIMENSIONS);
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9%\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    vec[0] = 1;
    return Array.from(vec);
  }
  const tokens = normalized.split(" ");
  const features = [];
  for (const tok of tokens) {
    if (tok.length < 2) continue;
    features.push(`w:${tok}`);
    if (tok.length >= 4) features.push(`s:${tok.slice(0, 4)}`);
    for (let i = 0; i <= tok.length - 3; i++) features.push(`c:${tok.slice(i, i + 3)}`);
  }
  for (let i = 0; i < tokens.length - 1; i++) {
    features.push(`b:${tokens[i]}_${tokens[i + 1]}`);
  }
  for (const feat of features) {
    let h1 = 2166136261;
    let h2 = 16777619;
    for (let i = 0; i < feat.length; i++) {
      const code = feat.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 16777619);
      h2 ^= code + 31;
      h2 = Math.imul(h2, 2166136261);
    }
    const idx = (h1 >>> 0) % EMBEDDING_DIMENSIONS;
    const sign = (h2 & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  return Array.from(vec, (v) => Number((v / norm).toFixed(6)));
}

export async function embedTexts(texts) {
  if (texts.length === 0) return [];
  if (process.env.USE_TEST_EMBEDDER === "true" || process.env.USE_TEST_EMBEDDER === "1") {
    return texts.map(deterministicTestEmbed);
  }
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.WORKERS_AI_API_TOKEN;
  if (!accountId || !apiToken) {
    throw new Error(
      "Missing CLOUDFLARE_ACCOUNT_ID or WORKERS_AI_API_TOKEN (set them in .dev.vars or pass USE_TEST_EMBEDDER=true)."
    );
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Workers AI request failed (${res.status}): ${body}`);
  }
  const json = await res.json();
  const vectors = json?.result?.data;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(`Expected ${texts.length} embeddings from ${EMBEDDING_MODEL}, got ${vectors?.length ?? 0}`);
  }
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Expected ${EMBEDDING_DIMENSIONS}-dim vector, got ${v?.length}`);
    }
  }
  return vectors;
}

async function seedCompanyPolicies(databaseUrl, orgId, docs) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    for (const doc of docs) {
      const passages = splitPassages(doc.content);
      const vectors = await embedTexts(passages.map((p) => p.content));

      await client.query(
        `INSERT INTO policy_documents (org_id, document_id, title, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (org_id, document_id)
         DO UPDATE SET title = EXCLUDED.title, updated_at = NOW()`,
        [orgId, doc.document_id, doc.title]
      );
      await client.query(`DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`, [
        orgId,
        doc.document_id,
      ]);

      for (let i = 0; i < passages.length; i++) {
        await client.query(
          `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [orgId, doc.document_id, passages[i].line, passages[i].content, `[${vectors[i].join(",")}]`]
        );
      }
    }

    // Also embed product descriptions for this org if products exist
    const prodRes = await client.query(
      `SELECT product_id, COALESCE(description, name) AS description
       FROM products WHERE org_id = $1`,
      [orgId]
    );
    if (prodRes.rows.length > 0) {
      const prodVecs = await embedTexts(prodRes.rows.map((r) => r.description));
      for (let i = 0; i < prodRes.rows.length; i++) {
        await client.query(
          `UPDATE products SET description_embedding = $1::vector
           WHERE org_id = $2 AND product_id = $3`,
          [`[${prodVecs[i].join(",")}]`, orgId, prodRes.rows[i].product_id]
        );
      }
      console.log(`Embedded ${prodRes.rows.length} product description(s) for ${orgId}.`);
    }

    await client.query("COMMIT");
    console.log(`Embedded ${docs.length} policy documents for org ${orgId}.`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

async function main() {
  const sharedUrl = process.env.DATABASE_URL;
  const enterpriseUrl = process.env.ENTERPRISE_DATABASE_URL || sharedUrl;
  const orgA = process.env.ORG_A_ID || "company_a";
  const orgB = process.env.ORG_B_ID || "company_b";

  if (!sharedUrl) {
    throw new Error("DATABASE_URL is required to run npm run embed.");
  }

  await seedCompanyPolicies(sharedUrl, orgA, SAMPLE_POLICIES.company_a);
  await seedCompanyPolicies(enterpriseUrl, orgB, SAMPLE_POLICIES.company_b);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("embed-policies.mjs")) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}