# Multi-Tenancy Architecture Decision Record (Step 07)

## 1. Isolation Models Comparison

| Dimension | Shared Schema + RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| :--- | :--- | :--- | :--- |
| **Isolation Strength** | Logical isolation via `org_id` + PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`) and transaction-local `set_config('app.tenant_id', $1, true)`. | Namespace isolation per company inside one database; queries use `search_path`. | Physical database/branch isolation with a dedicated Hyperdrive config and separate connection pool. |
| **Cost** | Lowest; hundreds of small distributors share one Neon database and Hyperdrive pool. | Moderate; metadata catalog grows with each schema. | Higher per-tenant cost; dedicated Neon branch and Hyperdrive configuration. |
| **Migrations** | Run once per shared database. | Must loop across every tenant schema (`N` times), risking partial drift. | Managed by `scripts/migrate-all-tenants.mjs` across shared and dedicated databases. |
| **Noisy Neighbours** | Mitigated via query limits, cursor pagination, and per-tenant KV caching. | Shares CPU/IOPS of the single Postgres instance. | Full compute/storage isolation so heavy enterprise imports never slow shared customers. |
| **Backups & Compliance** | Point-in-time restore applies to the whole database; per-tenant export requires filtered dumps. | Schema-level `pg_dump` possible, though catalog stays shared. | Independent point-in-time recovery, isolated backups, and strict regulatory compliance. |

## 2. Decision for Stockroom

Stockroom adopts a **hybrid tiered isolation model**:
- **Shared Tier (`shared`)**: Default for small distributors. Uses `HYPERDRIVE_SHARED` pointing at the shared Neon branch with `FORCE ROW LEVEL SECURITY` and transaction-scoped `app.tenant_id`.
- **Enterprise Tier (`enterprise`)**: Reserved for large retailers requiring dedicated database isolation. Uses `HYPERDRIVE_ENTERPRISE` pointing at an independent Neon database branch (`step-12-enterprise`), running the exact same numbered migrations (`0001`–`0010`).

Both tiers sit behind `resolveTenantContext()` in `src/tenant.ts`. No MCP tool accepts `org_id` or `user_id` as input, and no tool handler branches on tenant tier.

## 3. Data-Touch & Context Propagation Inventory

- **OAuth / Token Verification (`src/index.ts` + `src/auth.ts`)**: `buildPrincipal()` extracts `sub` and `https://stockroom.dev/org` from the verified JWT, then queries D1 `member` on **every request** so removed members or demoted admins lose access immediately.
- **Database Transactions (`src/db.ts`)**: `forTenant()` wraps every query in `BEGIN` -> `SELECT set_config('app.tenant_id', $1, true)` -> query -> `COMMIT` so pooled Hyperdrive connections never leak tenant state.
- **Workers KV (`src/tenant.ts`)**: All keys use `tenantKey(ctx, ...parts)` (`org:<orgId>:settings`, `org:<orgId>:tier`). Updating settings invalidates `org:<orgId>:settings`.
- **Durable Objects & Async Envelopes (`src/tenant.ts`)**: `tenantObjectName(ctx, name)` prefixes DO names with `org:<orgId>:do:`, and `createTenantEnvelope(ctx, payload)` binds `{ orgId, userId, requestId }`.
- **Queue Messages (`src/imports.ts`)**: `bulk_import_orders` puts every batch of 50 rows on `learn-mcp-step-12-order-imports` inside a tenant envelope. The consumer routes by `orgId`, checks that `app.imports.started_by` matches `userId`, re-reads membership in D1 before writing any row, and writes only inside `forTenant` so RLS applies to `app.imports`, `app.import_rows`, `orders` and `order_items`. `app.import_rows` claims `(org_id, import_id, row_number)` with `ON CONFLICT DO NOTHING RETURNING`, so at-least-once redelivery cannot create duplicate orders. Repeated failures reach the dead-letter queue, whose consumer marks those rows failed so the import still finishes.
- **Invitations (`src/auth.ts`)**: The server sends no outbound email; `invite_member` records an invitation in D1 and links existing accounts by verified email match, or awaits sign-up with that verified email.

## 4. Cross-Tenant Test Results

Executed via `pnpm test` (`test/tenancy/isolation.spec.ts`):
- Tenant-scoped KV key (`org:<orgId>:settings`), Durable Object name (`org:<orgId>:do:*`), and `TenantEnvelope` propagation verified.
- Tenant router verified to route `shared` tenants to `HYPERDRIVE_SHARED` and `enterprise` tenants to `HYPERDRIVE_ENTERPRISE`.
- Cross-tenant KV isolation verified (`company-a` settings never visible under `company-b` key).
- Immediate revocation verified: removing a member in D1 causes `getMembershipRole` / `buildPrincipal` to reject subsequent requests with `403`.
- Role enforcement verified: non-admin members calling `update_company_settings`, `invite_member`, or `remove_member` receive `403` permission errors.
- Queue consumers (`test/queues.spec.ts`): duplicate delivery creates one order per row; removing the starter mid-import refuses remaining batches; bad rows are reported with reasons; a foreign company's envelope cannot read or write another company's import; the dead-letter consumer closes out exhausted messages.