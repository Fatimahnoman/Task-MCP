https://learn-mcp-step-07.fatima-mcp.workers.dev/mcp

## Step 07 Notes — Multi-Tenant MCP Servers and Databases

- **Live MCP Endpoint:** `https://learn-mcp-step-07.fatima-mcp.workers.dev/mcp`
- **Isolation Architecture:** Hybrid tiered model (`shared` tier routed to `HYPERDRIVE_SHARED` with PostgreSQL `FORCE ROW LEVEL SECURITY` and transaction-scoped `app.tenant_id`; `enterprise` tier routed transparently to `HYPERDRIVE_ENTERPRISE` on an independent Neon branch).
- **Company & Membership Controls:** `list_my_companies`, `get_company_settings`, `update_company_settings` (KV-cached under `org:<orgId>:settings`), `invite_member`, and `remove_member` with per-request D1 membership/role verification.

## Reflection

- **What I learned:** How to bind a verified company context to every MCP request from the JWT claim and re-check membership in D1 on every call so removed members lose access immediately without changing tool schemas.
- **What was hard and how I got past it:** Managing separate Hyperdrive configs for shared and enterprise Neon branches while keeping local Vitest Miniflare tests isolated from remote D1; resolved by separating local test bindings from remote deployment resources.
- **What I will learn next on my own:** How pgvector embeddings combine with tenant-scoped row-level security in Step 08 so semantic search never leaks chunks across companies.