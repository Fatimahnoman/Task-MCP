import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  assertValidVector,
  createTestEmbedder,
  createWorkersAiEmbedder,
  formatPgVector,
} from "../src/embeddings";
import {
  DEFAULT_POLICY_THRESHOLD,
  MAX_DOCUMENT_CHARS,
  TEST_EMBEDDER_THRESHOLD,
  searchSalesPolicy,
  splitDocumentIntoPassages,
  upsertPolicyDocument,
} from "../src/retrieval";

describe("Step 08: Embeddings, Citations, Abstention & Tenant Isolation", () => {
  it("validates exact 1,024 dimensions and fails loudly on mismatch", async () => {
    expect(() => assertValidVector([0.1, 0.2, 0.3])).toThrow(/1024 dimensions/);

    const badAi = {
      async run() {
        return { data: [new Array(768).fill(0.01)] };
      },
    };
    const embedder = createWorkersAiEmbedder(badAi);
    await expect(embedder.embedOne("test rule")).rejects.toThrow(/1024 dimensions/);

    const goodAi = {
      async run() {
        return { data: [new Array(EMBEDDING_DIMENSIONS).fill(0.02)] };
      },
    };
    const goodEmbedder = createWorkersAiEmbedder(goodAi);
    const vec = await goodEmbedder.embedOne("test rule");
    expect(vec).toHaveLength(1024);
    expect(formatPgVector(vec).startsWith("[0.02,")).toBe(true);
  });

  it("splits documents into one passage per rule with exact 1-based line numbers", () => {
    const doc = [
      "# Discount Policy",
      "1. First-time buyers receive up to 10% discount.",
      "",
      "2. Orders over 500 units receive 12% discount.",
    ].join("\n");

    const passages = splitDocumentIntoPassages(doc);
    expect(passages).toEqual([
      { line: 2, content: "1. First-time buyers receive up to 10% discount." },
      { line: 4, content: "2. Orders over 500 units receive 12% discount." },
    ]);
  });

  it("enforces tenant isolation so Company A search never returns Company B passages", async () => {
    const embedder = createTestEmbedder();
    const store: Array<{
      org_id: string;
      document_id: string;
      title: string;
      line: number;
      content: string;
      embedding: number[];
    }> = [];

    const mockClientForOrg = (activeOrgId: string) =>
      ({
        async query(sql: string, params: unknown[] = []) {
          if (sql.includes("INSERT INTO policy_passages")) {
            const [orgId, documentId, line, content, vecStr] = params as [
              string,
              string,
              number,
              string,
              string,
            ];
            const embedding = JSON.parse(vecStr) as number[];
            store.push({
              org_id: orgId,
              document_id: documentId,
              title: documentId,
              line,
              content,
              embedding,
            });
            return { rows: [] };
          }
          if (sql.trimStart().startsWith("SELECT") && sql.includes("FROM policy_passages")) {
            const [vecStr, queryOrgId] = params as [string, string];
            const qVec = JSON.parse(vecStr) as number[];
            // Enforces tenant isolation (matching RLS + WHERE p.org_id = $2)
            const tenantRows = store.filter(
              (r) => r.org_id === activeOrgId && r.org_id === queryOrgId
            );
            const scored = tenantRows
              .map((r) => {
                let dot = 0;
                for (let i = 0; i < qVec.length; i++) dot += qVec[i] * r.embedding[i];
                return {
                  document_id: r.document_id,
                  title: r.title,
                  line: r.line,
                  content: r.content,
                  similarity: Number(dot.toFixed(4)),
                };
              })
              .sort((a, b) => b.similarity - a.similarity)
              .slice(0, 3);
            return { rows: scored };
          }
          return { rows: [] };
        },
      }) as never;

    await upsertPolicyDocument(
      mockClientForOrg("org_b"),
      "org_b",
      "secret-b.md",
      "Company B Secret Policy",
      "1. Company B secret enterprise rebate is 42% on platinum servers.",
      embedder
    );

    await upsertPolicyDocument(
      mockClientForOrg("org_a"),
      "org_a",
      "discounts.md",
      "Company A Discounts",
      "1. New customers receive up to 10% discount.",
      embedder
    );

    // Company A searches using Company B's exact secret keywords -> must NEVER see org_b passage
    const resA = await searchSalesPolicy(
      mockClientForOrg("org_a"),
      "org_a",
      "secret enterprise rebate 42% on platinum servers",
      embedder,
      TEST_EMBEDDER_THRESHOLD
    );
    expect(resA.abstained).toBe(true);
    expect(resA.passages).toEqual([]);

    // Company A searches its own rule -> gets cited passage
    const resOwn = await searchSalesPolicy(
      mockClientForOrg("org_a"),
      "org_a",
      "What discount do new customers receive?",
      embedder,
      TEST_EMBEDDER_THRESHOLD
    );
    expect(resOwn.abstained).toBe(false);
    expect(resOwn.passages[0]?.document_id).toBe("discounts.md");
    expect(resOwn.passages[0]?.line).toBe(1);
  });

  it("rejects oversized policy documents cleanly", async () => {
    const embedder = createTestEmbedder();
    const hugeDoc = "1. Rule line.\n".repeat(MAX_DOCUMENT_CHARS);
    await expect(
      upsertPolicyDocument({} as never, "org_a", "huge.md", "Huge", hugeDoc, embedder)
    ).rejects.toThrow(/too large/i);
    expect(DEFAULT_POLICY_THRESHOLD).toBeGreaterThan(0.5);
  });
});