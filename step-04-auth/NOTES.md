https://learn-mcp-step-04.fatima-mcp.workers.dev/mcp

# Step 04 notes

## What was built

- Better Auth with Cloudflare D1 for sign-in, sessions, companies, and roles.
- OAuth protects `/mcp`; requests without a valid token are challenged with protected-resource discovery metadata.
- Companies and the `member` / `admin` roles come from Better Auth's organization plugin.
- A personal company is created automatically on first sign-up.
- The company used by a request comes from the verified token claim `https://stockroom.dev/org`.
- The user's current role is looked up again in D1 on every request, so demotion or removal takes effect on the next call.
- Notes are stored in Workers KV under `org:<orgId>:user:<userId>:note:<noteId>`; listing and resources are scoped to that same user prefix.
- The admin-only `list_company_members` tool lists members of the company bound to the signed-in token.

## Client registration

CIMD was implemented with a secure Workers transport: DNS-over-HTTPS resolution with public-address checks, a pinned socket connection, TLS with the original hostname, the original HTTP `Host` header, no redirects, and no plain `fetch` wrapper.

It failed live with `[cimd] connect failed` most likely because Workers sockets cannot connect to Cloudflare-proxied origins such as `claude.ai`. CIMD code is kept in the repo but documented as not used live.

The live server uses Dynamic Client Registration instead. Registration is limited to the exact redirect URIs of Claude and ChatGPT, PKCE is required, and tokens are bound to this server's `/mcp` resource.

## Security review

Open anonymous client registration was a real phishing risk because it could let an attacker register an arbitrary callback URI and collect consent. It was closed; registration now accepts only the exact allowlisted callbacks.

Also checked:

- token signature
- token issuer
- token audience
- token expiry
- CORS headers on auth pages, session lookup, and `/mcp`
- HTML escaping on the sign-in, consent, and organization-selection pages
- company selection refusing users who are not members of the chosen company

## Live bug found and fixed

The select-organization form sent JSON, but the handler only read form data. That produced `Expected a form submission`. The handler now accepts both JSON and form submissions using the same `organizationId` and `oauth_query` fields.

## Tenant isolation decision

The company is taken from the verified token, never from a tool argument. That means a user cannot pass another company's ID into a tool and read or change that company's notes; the server uses the company it already trusts from sign-in and checks the user's membership in D1 on every request.

## Client testing

- Claude: signed in successfully and saw the same notes as ChatGPT. The admin-only `list_company_members` tool worked in Claude.
- ChatGPT: signed in successfully and saw the same notes as Claude.
- A member being refused on `list_company_members` is verified by automated tests, not by hand.

Defence video: https://drive.google.com/file/d/1DdKaaIw8iuNepCcruuaLIMwOO_AtvHMP/view?usp=sharing

## How to run it

1. `npm install`
2. Create the D1 database (`npx wrangler d1 create learn-mcp-step-04-auth`), put its id in `wrangler.jsonc`, then run `npx wrangler d1 migrations apply AUTH_DB --local` (use `--remote` for the deployed database).
3. Create a KV namespace with the binding name `NOTES`.
4. Set the secret with `npx wrangler secret put BETTER_AUTH_SECRET`. For local work, copy `.dev.vars.example` to `.dev.vars` and use your own value.
5. `npm run typecheck`, `npm test`, then `npm run deploy`.
6. Add `https://learn-mcp-step-04.fatima-mcp.workers.dev/mcp` as a custom connector in Claude or ChatGPT and sign in.
