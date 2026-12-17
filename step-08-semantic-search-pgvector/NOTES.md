https://learn-mcp-step-08.fatima-mcp.workers.dev/mcp

# Step 08 — Search by Meaning with pgvector: Answers That Cite or Abstain

## Live Server & Stack
- **MCP Endpoint:** https://learn-mcp-step-08.fatima-mcp.workers.dev/mcp
- **Worker:** `learn-mcp-step-08` (Cloudflare Workers + Hyperdrive + D1 + KV + Workers AI)
- **Embedding Model:** `@cf/baai/bge-m3` (1,024 dimensions, cosine distance `<=>`)
- **Vector Store:** Neon PostgreSQL with `pgvector` extension (`policy_documents`, `policy_passages`, `products.description_embedding`) 

## Retrieval Evaluation (`evals/retrieval.json`)
- **Found-in-top-three:** 10 / 10 (100.0%)
- **Correct abstentions:** 2 / 2 (100.0%)
- **Chosen similarity threshold:** `0.56`
- **CI setup:** Runs deterministically with `USE_TEST_EMBEDDER=true` (offline bag-of-ngrams hash embedder, `remoteBindings: false`) so CI needs no network or API tokens.

## Tenant Isolation
- Both `policy_documents` and `policy_passages` have `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with `USING (org_id = current_setting('app.tenant_id', true))` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))`.
- Every search executes inside a tenant-scoped transaction (`set_config('app.tenant_id', $1, true)`) using the org ID from the OAuth token—never from tool input.

## Client Verification
- **Claude Desktop (`claude.png`):** Verified cited policy answers (`discounts.md:3`, `discounts.md:2`, `returns.md:2`, `returns.md:3`) and abstention guardrail on off-topic queries (cryptocurrency & international customs duties). Also verified semantic product search (`find_products`).
- **ChatGPT (`chatgpt.png`):** Verified `add_policy_document` (`discounts.md` & `returns.md`, 6 passages), cited retrieval (`discounts.md:3`, `returns.md:3`), and abstention on Bitcoin invoice payments.

## Key Fixes Made During Testing
- Updated `add_policy_document` role check in `src/index.ts` to check `tenant.role !== "admin" && tenant.role !== "owner"` consistently with other admin tools (fixed 403 error caused by `getMembershipRole` mismatch).
- Aligned `findProductsByMeaning` SQL in `src/retrieval.ts` with the normalized `products` schema (`name AS product_name`, `catalog_price::float8 AS unit_price`).
- Seeded and embedded sample catalog products (`PROD-COLD-01`, `PROD-ERGO-01`, `PROD-ERGO-02`, `PROD-NET-01`) with `@cf/baai/bge-m3` vectors.

## Project Defence Video
- **Link:** https://drive.google.com/file/d/1_5Pp2rvjd5eU9jBXBnC5zvjF2OC-cx72/view?usp=sharing
## Reflection
- **What I learned:** I learned how to store 1,024-dimensional embeddings inside Neon Postgres using `pgvector`, return exact document-and-line citations, and use a measured similarity threshold (`0.56`) so the server abstains instead of hallucinating.
- **What was hard and how I got past it:** Debugging the `403 Forbidden` error on `add_policy_document` and the `products` schema mismatch on `find_products` was tricky; I checked the actual D1 membership roles and database schema directly, switched the role check to `tenant.role`, and aligned the SQL columns before redeploying.
- **What I will learn next on my own:** Next, I want to explore hybrid search (combining PostgreSQL full-text search with `pgvector` for SKU/code queries) and benchmark HNSW index performance with `EXPLAIN` as passage counts grow.