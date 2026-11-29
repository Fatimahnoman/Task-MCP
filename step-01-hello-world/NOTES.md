# Step 01 Notes

Live MCP URL: https://learn-mcp-step-01.fatima-mcp.workers.dev/mcp

## Run locally
`npm run dev` (server: http://127.0.0.1:8787/mcp)

## Test
`npm test`

## Deploy
`npx wrangler login`, then `npm run deploy`

## Results
- Claude: `greet` and `get_time` both worked (`claude.png`)
- ChatGPT: `greet` worked (`chatgpt.png`)
- Concurrency test: 20 parallel `greet` calls, and each reply contained only its own name
- No auth yet (Step 4 adds it)

## Why McpServer is created inside the factory
A stateless server keeps nothing in memory between requests, so every request builds its own fresh McpServer. If one shared McpServer handled all requests, data from one request could leak into another, which would be a serious problem later when different companies (tenants) use the same server.