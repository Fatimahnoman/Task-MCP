https://learn-mcp-step-11.fatima-mcp.workers.dev/mcp

# Step 11: Per-User State with Durable Objects

## Summary
Implemented per-user strongly consistent state using a Cloudflare `UserState` Durable Object (backed by SQLite storage) while keeping the `/mcp` handler stateless (`createMcpHandler`).

- **Tenant Isolation:** Each Durable Object is routed using the verified `org:<orgId>:user:<userId>` key (never from tool input).
- **Draft Order Workflow:** Added `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft`. Draft state persists across tool calls and messages. `submit_draft` validates against PostgreSQL (Neon via Hyperdrive), creates the order, and clears the draft only after the order is saved.
- **Per-User Rate Limiting:** Enforced a limit of 20 write-tool calls per user per minute inside `UserState`. The 21st call returns a clear, recoverable error with a retry countdown.
- **Alarm Cleanup:** Configured a Durable Object alarm to automatically clear drafts left untouched for 24 hours.

## Verification & Proof

### 1. Live Server & Organization Details
- **Live MCP URL:** `https://learn-mcp-step-11.fatima-mcp.workers.dev/mcp`
- **Organization ID:** `DnPYxDUT95Aw1ZTddWPPNQkfL7WKLYx5`
- **Seeded Test Data:** Seeded via `scripts/seed-my-company.mjs` (`customers=5`, `products=6`, `orders=18`, `order_items=26`, `staging_rows=24`)
  - Customer: `C-001` (Amina Khan)
  - Product: `P-001` (Desk Lamp)

### 2. Draft Order Flow (`claude-draft-add.png`)
- Tested `clear_draft` → `add_to_draft` (3 units) → `add_to_draft` (2 units) → `view_draft`.
- Verified quantity merging inside the Durable Object (`3 + 2 = 5`, status: *In draft, not submitted*).

### 3. Order Submission (`claude-submit.png`)
- Executed `submit_draft` for customer `C-001` (Amina Khan) with product `P-001` (Desk Lamp) × 5.
- **Order ID:** `ORD-20f55c9e-2940-4053-b526-ac8a9971c580`
- **Total:** `150.00`
- **Draft state afterwards:** Empty (`"You have no draft order."`)

### 4. Rate Limit Enforcement (`claude-rate-limit.png`)
- Triggered 21 consecutive `add_to_draft` calls for `P-001` (`C-001`).
- **Result:** 20 calls succeeded; the 21st call failed as expected.
- **Exact Error:** `Rate limit exceeded: at most 20 write-tool calls per user per minute. Try again in 7 second(s).`

## Practice Questions
Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C, 11 D, 12 B, 13 A, 14 C, 15 D

## Reflection
- **What I learned:** I learned how to use Cloudflare Durable Objects with SQLite storage for strongly consistent, per-user state (draft orders and exact rate limits) and alarms for automatic cleanup while keeping the `/mcp` handler stateless.
- **What was hard and how I got past it:** I ran into a "Customer not found" error when submitting drafts and initially couldn't find `.dev.vars` in the step 11 folder. I fixed it by locating `.dev.vars` in step 10, running `scripts/seed-my-company.mjs` for my organization ID (`DnPYxDUT95Aw1ZTddWPPNQkfL7WKLYx5`), and using the seeded ID format (`C-001` and `P-001`) instead of numeric IDs.
- **What I will learn next on my own:** Next, I want to explore Cloudflare Queues (Step 12) for handling background tasks reliably outside the request lifecycle.