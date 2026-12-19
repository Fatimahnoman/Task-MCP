import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("escapes user-supplied query text in HTML pages", async () => {
  const payload = "<script>alert(1)</script>";
  const url = `https://example.com/sign-in?error=${encodeURIComponent(payload)}&client_id=${encodeURIComponent(payload)}`;
  const response = await exports.default.fetch(new Request(url));

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/html");
  const html = await response.text();
  expect(html).not.toContain(payload);
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
});
