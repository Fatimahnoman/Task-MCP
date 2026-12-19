import { RecoverableDbError, type DbClient } from "./db";
import { formatPgVector, type Embedder } from "./embeddings";

export const DEFAULT_POLICY_THRESHOLD = 0.56;
export const TEST_EMBEDDER_THRESHOLD = 0.20;
export const MAX_DOCUMENT_CHARS = 12_000;
export const MAX_PASSAGES_PER_DOCUMENT = 60;

export type PolicyPassageHit = {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
};

export type PolicySearchResult = {
  abstained: boolean;
  threshold: number;
  passages: PolicyPassageHit[];
  message: string;
};

export type ProductSearchHit = {
  product_id: string;
  product_name: string;
  category: string;
  unit_price: number;
  description: string;
  similarity: number;
};

export type ParsedPassage = {
  line: number;
  content: string;
};

/**
 * Split a policy document into one passage per non-empty rule line, preserving
 * 1-based line numbers so every retrieved passage cites its exact document & line.
 */
export function splitDocumentIntoPassages(rawContent: string): ParsedPassage[] {
  const lines = rawContent.replace(/\r\n/g, "\n").split("\n");
  const passages: ParsedPassage[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    // Skip pure markdown headings like "# Discount Policy" so rules stay atomic
    if (trimmed.startsWith("#")) continue;
    passages.push({
      line: i + 1,
      content: trimmed,
    });
  }
  return passages;
}

export async function searchSalesPolicy(
  client: DbClient,
  orgId: string,
  question: string,
  embedder: Embedder,
  threshold = DEFAULT_POLICY_THRESHOLD
): Promise<PolicySearchResult> {
  const trimmed = question.trim();
  if (!trimmed) {
    throw new RecoverableDbError("Question must not be empty.");
  }

  const queryVec = await embedder.embedOne(trimmed);
  const pgVec = formatPgVector(queryVec);

  const res = await client.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       p.document_id,
       d.title,
       p.line,
       p.content,
       ROUND((1 - (p.embedding <=> $1::vector))::numeric, 4)::float8 AS similarity
     FROM policy_passages p
     JOIN policy_documents d
       ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $2
     ORDER BY p.embedding <=> $1::vector ASC
     LIMIT 3`,
    [pgVec, orgId]
  );

  const topHits = res.rows.filter((r) => Number.isFinite(r.similarity) && r.similarity >= threshold);

  if (topHits.length === 0) {
    return {
      abstained: true,
      threshold,
      passages: [],
      message:
        "No sales policy passage matched closely enough. The company's policies do not cover this question ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â state plainly that the company's policies do not address it and do not guess.",
    };
  }

  return {
    abstained: false,
    threshold,
    passages: topHits,
    message: `Found ${topHits.length} matching policy passage(s). Cite the exact document_id and line number for every rule you use.`,
  };
}

export async function findProductsByMeaning(
  client: DbClient,
  orgId: string,
  query: string,
  embedder: Embedder,
  limit = 5
): Promise<ProductSearchHit[]> {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new RecoverableDbError("Search query must not be empty.");
  }

  const queryVec = await embedder.embedOne(trimmed);
  const pgVec = formatPgVector(queryVec);
  const safeLimit = Math.min(Math.max(1, limit), 10);

  const res = await client.query<ProductSearchHit>(
    `SELECT
       product_id,
       name AS product_name, 'catalog'::text AS category, catalog_price::float8 AS unit_price, COALESCE(description, name) AS description,
       ROUND((1 - (description_embedding <=> $1::vector))::numeric, 4)::float8 AS similarity
     FROM products
     WHERE org_id = $2
       AND description_embedding IS NOT NULL
     ORDER BY description_embedding <=> $1::vector ASC
     LIMIT $3`,
    [pgVec, orgId, safeLimit]
  );

  return res.rows;
}

export async function upsertPolicyDocument(
  client: DbClient,
  orgId: string,
  documentId: string,
  title: string,
  rawContent: string,
  embedder: Embedder
): Promise<{ documentId: string; title: string; passageCount: number }> {
  const cleanDocId = documentId.trim();
  const cleanTitle = title.trim();
  if (!cleanDocId || !/^[a-zA-Z0-9._-]{1,80}$/.test(cleanDocId)) {
    throw new RecoverableDbError(
      "document_id must be 1-80 characters using letters, numbers, dots, underscores, or hyphens (e.g., 'discounts.md')."
    );
  }
  if (!cleanTitle) {
    throw new RecoverableDbError("title must not be empty.");
  }
  if (rawContent.length > MAX_DOCUMENT_CHARS) {
    throw new RecoverableDbError(
      `Document is too large (${rawContent.length} chars). Maximum allowed is ${MAX_DOCUMENT_CHARS} characters.`
    );
  }

  const passages = splitDocumentIntoPassages(rawContent);
  if (passages.length === 0) {
    throw new RecoverableDbError("Document contains no rule lines to index.");
  }
  if (passages.length > MAX_PASSAGES_PER_DOCUMENT) {
    throw new RecoverableDbError(
      `Document has too many rules (${passages.length}). Maximum allowed is ${MAX_PASSAGES_PER_DOCUMENT} rules per document.`
    );
  }

  const vectors = await embedder.embedBatch(passages.map((p) => p.content));

  await client.query(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET title = EXCLUDED.title, updated_at = NOW()`,
    [orgId, cleanDocId, cleanTitle]
  );

  await client.query(
    `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
    [orgId, cleanDocId]
  );

  for (let i = 0; i < passages.length; i++) {
    await client.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [orgId, cleanDocId, passages[i].line, passages[i].content, formatPgVector(vectors[i])]
    );
  }

  return {
    documentId: cleanDocId,
    title: cleanTitle,
    passageCount: passages.length,
  };
}