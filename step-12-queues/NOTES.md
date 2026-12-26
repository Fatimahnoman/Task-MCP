https://learn-mcp-step-12.fatima-mcp.workers.dev/mcp

# Step 12: Background Work with Queues — Notes

## Overview & Architecture
- **MCP Server Worker:** `learn-mcp-step-12`
- **Primary Queue:** `learn-mcp-step-12-order-imports`
- **Dead-Letter Queue (DLQ):** `learn-mcp-step-12-order-imports-dlq`
- **Auth Database (Cloudflare D1):** `learn-mcp-step-12-auth`
- **Business Database (Neon PostgreSQL):** `public.customers`, `public.products`, `app.imports`, `app.import_rows`

## Tools Implemented
1. **`bulk_import_orders`**
   - Validates CSV headers and size limits before queuing.
   - Records a new import in Neon (`app.imports`) scoped to the signed-in tenant (`demo-stockroom`).
   - Splits rows into batches and pushes messages wrapped in the tenant envelope to `learn-mcp-step-12-order-imports`, returning an `importId` immediately.
2. **`get_import_status`**
   - Reads import progress (`status`, `rowsDone`, `rowsFailed`, `failures`) for the signed-in user's imports only.
   - Reports exact per-row failure reasons (e.g., missing customer, invalid date format, out-of-range quantity).

## Reliability, Tenant Isolation & Authority
- **Idempotency (At-Least-Once Delivery):** Queue consumer writes each row keyed by `importId` + row number so retried messages never create duplicate orders.
- **Tenant Isolation:** Every queue message carries the tenant envelope set from the verified token (never from the CSV itself), and writes go through the tenant router so RLS applies.
- **Runtime Authority Check:** Before writing a batch, the consumer re-checks that the user is still a member of the organization with permission to import orders; otherwise the import is stopped and marked refused.
- **Dead-Letter Queue (DLQ):** Messages that exhaust retries are handled by the DLQ consumer, which marks those rows as failed with a reason so imports always finish instead of hanging.

## Looking Ahead: File Uploads
Right now, CSV data travels as text inside the `bulk_import_orders` tool call, so it passes through the model's context and has to stay small. Once MCP clients support the experimental [File Uploads extension](https://github.com/modelcontextprotocol/experimental-ext-file-uploads), `bulk_import_orders` can return a pre-signed upload URL to **Cloudflare R2** scoped under an `org:<orgId>:` key. The client will upload the file directly over HTTPS (keeping the bytes out of model context), and the queue consumer will read and batch-process the file from R2.

## Verification Results (Claude & ChatGPT)

### 1. Mixed Validation Test — Claude (`claude.png`)
- **Import ID:** `e106586b-c98c-4d34-9b64-9c57c4da9f62`
- **Result:** `3 rows done, 3 failed` (out of 6)
- **Succeeded:** Rows 2, 3, and 7 (`C-001`, `C-002`, `C-005`)
- **Failed rows:**
  - Row 4 (`C-999,2026-12-21,P-001,3`): `Customer not found.`
  - Row 5 (`C-003,not-a-date,P-003,1`): `orderDate "not-a-date" must be a real YYYY-MM-DD date.`
  - Row 6 (`C-004,2026-12-22,P-004,-5`): `quantity "-5" must be a whole number from 1 to 100000.`

### 2. Clean Bulk Import Test — ChatGPT (`chatgpt.png`)
- **Import ID:** `76bce6e4-da97-4fd8-a083-1d84f2b5c6ff`
- **Initial status:** `queued` (1 batch, 6 rows)
- **Final status:** `done` (`6 / 6 rows done, 0 failed`, `failures: []`)

## Practice
Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C

## Reflection
- **What I learned:** I learned how to offload heavy CSV imports from an MCP tool call to Cloudflare Queues using producers, consumers, batching, idempotent writes, and a dead-letter queue so the chat stays responsive while background work finishes reliably.
- **What was hard and how I got past it:** My initial test failed all 6 rows (`Customer not found`) because the newly signed-up user's D1 `member` and active `session` records pointed to an empty auto-created org instead of `demo-stockroom` in Neon; inspecting both databases with Wrangler and Neon SQL Editor let me sync both `organizationId` and `activeOrganizationId` to `demo-stockroom`.
- **What I will learn next on my own:** Next, I want to explore Cloudflare Workflows (Step 13) for ordered multi-step durable jobs and test direct-to-R2 pre-signed file uploads once MCP clients adopt the File Uploads extension.