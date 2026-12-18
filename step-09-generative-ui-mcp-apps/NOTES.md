https://learn-mcp-step-09.fatima-mcp.workers.dev/mcp

# Step 09: Generative UI with MCP Apps

## What was built & verified
- Built and deployed interactive React widgets (`OrdersTable`, `SalesChart`, and `OrderForm`) bundled as self-contained `ui://` resources using `@modelcontextprotocol/ext-apps`.
- Connected the server to both **ChatGPT** (custom MCP server) and **Claude Desktop** via OAuth with tenant isolation enforced per organization.
- Verified end-to-end live read and write workflows:
  - `OrdersTable`: retrieved recent orders (`O-1016`–`O-1009` plus newly created orders).
  - `SalesChart`: rendered monthly revenue analytics across 2025–2026.
  - `OrderForm`: created live orders for customer `C-001` and product `P-001` (`ORD-81e0d750-b961-4efd-b270-848ddad71099` and `ORD-e8902c8c-0514-404a-9052-5d3c9d5af4d2`), confirmed across both ChatGPT and Claude Desktop.
- Added verification screenshots: `chatgpt.png` and `claude.png`.

## Reflection
- **What I learned:** How MCP Apps uses `ui://` resources and tool metadata to render sandboxed React widgets directly inside ChatGPT and Claude while falling back cleanly to structured text answers.
- **What was hard and how I got past it:** My orders initially showed up empty and order creation failed because the Cloudflare Hyperdrive binding pointed to a different Neon database host (`ep-broad-truth-bdi8hpv1`) with query caching enabled, and the form used invalid product IDs. Checking `wrangler hyperdrive list`, disabling caching, aligning the DB URL with the seeded Neon host (`ep-young-math-bd7z823b`), and using real product IDs (`P-001`–`P-006`) fixed it.
- **What I will learn next on my own:** How to build richer widget-to-host callbacks, improve theming/accessibility across dark and light modes, and move on to Step 10 (Skills over MCP).