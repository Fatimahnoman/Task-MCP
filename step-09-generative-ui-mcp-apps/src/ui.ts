import type { UserOrganization } from "./auth";

/** All values rendered below come from URLs or the database, so escape them. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Stockroom MCP</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; color: #18212b; }
h1 { font-size: 1.5rem; }
form { border: 1px solid #d6dce2; border-radius: .6rem; padding: 1rem; margin: 1rem 0; }
label { display: block; margin: .6rem 0; }
input[type=text], input[type=email], input[type=password] { width: 100%; box-sizing: border-box; padding: .5rem; }
button { padding: .55rem 1rem; cursor: pointer; }
.error { color: #a01818; }
.org { display: block; padding: .5rem 0; }
code { background: #f2f4f6; padding: .1rem .3rem; }
</style>
</head>
<body>
${body}
</body>
</html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function errorBlock(error: string | undefined): string {
  return error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : "";
}

const RESPONSE_SCRIPT = `
async function submitAuth(form) {
  const status = form.querySelector("[data-status]");
  if (status) status.textContent = "";
  const body = Object.fromEntries(new FormData(form));
  if (body.accept === "true") body.accept = true;
  else if (body.accept === "false") body.accept = false;
  const oauthQuery = typeof body.oauth_query === "string" ? body.oauth_query : "";
  const response = await fetch(form.dataset.authEndpoint, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body)
  });
  let data = {};
  try { data = await response.json(); } catch {}
  if (!response.ok) {
    if (status) status.textContent = data.message || data.error_description || data.error || "Request failed.";
    return;
  }
  if (data.url) { window.location.href = data.url; return; }
  if (oauthQuery) { window.location.href = "/select-organization?" + oauthQuery; return; }
  if (status) status.textContent = "Done. You can close this page.";
}
for (const form of document.querySelectorAll("form[data-auth-endpoint]")) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitAuth(form);
  });
}
`;

export function signInPage(input: { oauthQuery: string; error?: string }): Response {
  const hidden = `<input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}">`;
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<p>Use an email address and password. New users get a personal company automatically.</p>
${errorBlock(input.error)}
<form data-auth-endpoint="/api/auth/sign-in/email">
${hidden}
<label>Email <input type="email" name="email" required autocomplete="email"></label>
<label>Password <input type="password" name="password" required autocomplete="current-password"></label>
<button type="submit">Sign in</button>
<p class="error" data-status></p>
</form>
<form data-auth-endpoint="/api/auth/sign-up/email">
${hidden}
<label>Name <input type="text" name="name" required autocomplete="name"></label>
<label>Email <input type="email" name="email" required autocomplete="email"></label>
<label>Password <input type="password" name="password" required minlength="8" autocomplete="new-password"></label>
<button type="submit">Create account</button>
<p class="error" data-status></p>
</form>
<script>${RESPONSE_SCRIPT}</script>`
  );
}

export function consentPage(input: {
  oauthQuery: string;
  clientId: string;
  scope: string;
  error?: string;
}): Response {
  return page(
    "Consent",
    `<h1>Allow this app?</h1>
<p>Client: <code>${escapeHtml(input.clientId || "unknown client")}</code></p>
<p>Scopes: <code>${escapeHtml(input.scope || "none requested")}</code></p>
${errorBlock(input.error)}
<form data-auth-endpoint="/api/auth/oauth2/consent">
<input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}">
<input type="hidden" name="accept" value="true">
<button type="submit">Allow</button>
<p class="error" data-status></p>
</form>
<script>${RESPONSE_SCRIPT}</script>`
  );
}

export function selectOrganizationPage(input: {
  oauthQuery: string;
  organizations: UserOrganization[];
  error?: string;
}): Response {
  const choices = input.organizations
    .map(
      (org) =>
        `<label class="org"><input type="radio" name="organizationId" value="${escapeHtml(org.id)}" required> ${escapeHtml(org.name)} <small>(${escapeHtml(org.role)})</small></label>`
    )
    .join("");

  return page(
    "Select company",
    `<h1>Which company is this?</h1>
<p>The choice becomes the <code>https://stockroom.dev/org</code> claim in your access token.</p>
${errorBlock(input.error)}
${
  input.organizations.length === 0
    ? "<p>No companies are available for this account.</p>"
    : `<form data-auth-endpoint="/api/auth/ui/select-organization">
<input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}">
${choices}
<button type="submit">Continue</button>
<p class="error" data-status></p>
</form>`
}
<script>${RESPONSE_SCRIPT}</script>`
  );
}
