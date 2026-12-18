import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { SAMPLE_POLICIES, embedTexts, splitPassages } from "./embed-policies.mjs";

const { Client } = pg;

function cosineSimilarity(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

async function evaluateInMemory(evalSpec) {
  const useTest = process.env.USE_TEST_EMBEDDER === "true" || process.env.USE_TEST_EMBEDDER === "1";
  const threshold = useTest ? evalSpec.testEmbedderThreshold : evalSpec.threshold;

  const indexed = {};
  for (const [companyKey, docs] of Object.entries(SAMPLE_POLICIES)) {
    indexed[companyKey] = [];
    for (const doc of docs) {
      const passages = splitPassages(doc.content);
      const vecs = await embedTexts(passages.map((p) => p.content));
      for (let i = 0; i < passages.length; i++) {
        indexed[companyKey].push({
          document_id: doc.document_id,
          line: passages[i].line,
          content: passages[i].content,
          embedding: vecs[i],
        });
      }
    }
  }

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let abstainCorrect = 0;

  for (const item of evalSpec.questions) {
    const [qVec] = await embedTexts([item.question]);
    const corpus = indexed[item.company] || [];
    const ranked = corpus
      .map((p) => ({
        document_id: p.document_id,
        line: p.line,
        similarity: Number(cosineSimilarity(qVec, p.embedding).toFixed(4)),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);

    const hits = ranked.filter((r) => r.similarity >= threshold);
    const abstained = hits.length === 0;

    if (item.expected === "abstain") {
      abstainTotal++;
      if (abstained) {
        abstainCorrect++;
        console.log(`PASS [abstain] ${item.id}: "${item.question}" (top sim=${ranked[0]?.similarity ?? 0})`);
      } else {
        console.error(
          `FAIL [abstain] ${item.id}: expected abstain, got ${hits[0].document_id}:${hits[0].line} (sim=${hits[0].similarity})`
        );
      }
    } else {
      answerableTotal++;
      const matched = hits.some(
        (h) => h.document_id === item.expected.document_id && h.line === item.expected.line
      );
      if (matched) {
        foundInTop3++;
        console.log(
          `PASS [top-3]   ${item.id}: found ${item.expected.document_id}:${item.expected.line} (top sim=${hits[0].similarity})`
        );
      } else {
        console.error(
          `FAIL [top-3]   ${item.id}: expected ${item.expected.document_id}:${item.expected.line}, got ${JSON.stringify(hits)}`
        );
      }
    }
  }

  return { answerableTotal, foundInTop3, abstainTotal, abstainCorrect, threshold };
}

async function evaluateAgainstPostgres(evalSpec) {
  const useTest = process.env.USE_TEST_EMBEDDER === "true" || process.env.USE_TEST_EMBEDDER === "1";
  const threshold = useTest ? evalSpec.testEmbedderThreshold : evalSpec.threshold;
  const orgMap = {
    company_a: process.env.ORG_A_ID || "company_a",
    company_b: process.env.ORG_B_ID || "company_b",
  };
  const dbMap = {
    company_a: process.env.DATABASE_URL,
    company_b: process.env.ENTERPRISE_DATABASE_URL || process.env.DATABASE_URL,
  };

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let abstainCorrect = 0;

  for (const item of evalSpec.questions) {
    const orgId = orgMap[item.company];
    const dbUrl = dbMap[item.company];
    const [qVec] = await embedTexts([item.question]);
    const client = new Client({ connectionString: dbUrl });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const res = await client.query(
        `SELECT document_id, line, ROUND((1 - (embedding <=> $1::vector))::numeric, 4)::float8 AS similarity
         FROM policy_passages
         WHERE org_id = $2
         ORDER BY embedding <=> $1::vector ASC
         LIMIT 3`,
        [`[${qVec.join(",")}]`, orgId]
      );
      await client.query("COMMIT");

      const hits = res.rows.filter((r) => r.similarity >= threshold);
      const abstained = hits.length === 0;

      if (item.expected === "abstain") {
        abstainTotal++;
        if (abstained) {
          abstainCorrect++;
          console.log(`PASS [abstain] ${item.id}: "${item.question}" (top sim=${res.rows[0]?.similarity ?? 0})`);
        } else {
          console.error(
            `FAIL [abstain] ${item.id}: expected abstain, got ${hits[0].document_id}:${hits[0].line} (sim=${hits[0].similarity})`
          );
        }
      } else {
        answerableTotal++;
        const matched = hits.some(
          (h) => h.document_id === item.expected.document_id && h.line === item.expected.line
        );
        if (matched) {
          foundInTop3++;
          console.log(
            `PASS [top-3]   ${item.id}: found ${item.expected.document_id}:${item.expected.line} (top sim=${hits[0].similarity})`
          );
        } else {
          console.error(
            `FAIL [top-3]   ${item.id}: expected ${item.expected.document_id}:${item.expected.line}, got ${JSON.stringify(hits)}`
          );
        }
      }
    } finally {
      await client.end();
    }
  }

  return { answerableTotal, foundInTop3, abstainTotal, abstainCorrect, threshold };
}

async function main() {
  const evalPath = path.resolve(process.cwd(), "evals/retrieval.json");
  const evalSpec = JSON.parse(fs.readFileSync(evalPath, "utf8"));

  const useDb = Boolean(process.env.DATABASE_URL && process.env.EVAL_USE_DB === "true");
  const stats = useDb
    ? await evaluateAgainstPostgres(evalSpec)
    : await evaluateInMemory(evalSpec);

  const recallPct = ((stats.foundInTop3 / stats.answerableTotal) * 100).toFixed(1);
  const abstainPct = ((stats.abstainCorrect / stats.abstainTotal) * 100).toFixed(1);

  console.log("\n=== Retrieval Evaluation Summary ===");
  console.log(`Mode: ${useDb ? "Postgres pgvector" : "Deterministic CI"} | Threshold: ${stats.threshold}`);
  console.log(`Found-in-top-3: ${stats.foundInTop3}/${stats.answerableTotal} (${recallPct}%)`);
  console.log(`Abstentions:    ${stats.abstainCorrect}/${stats.abstainTotal} (${abstainPct}%)`);

  if (stats.foundInTop3 < stats.answerableTotal || stats.abstainCorrect < stats.abstainTotal) {
    console.error("Retrieval quality dropped below 100% baseline! Failing build.");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});