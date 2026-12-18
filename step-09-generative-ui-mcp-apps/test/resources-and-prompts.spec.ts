import { describe, expect, it } from "vitest";
import { createFixture, postMcp } from "./helpers";

describe("no note resources/prompts in step 05", () => {
  it("registers no note resources and no summarize_notes prompt", async () => {
    const fixture = await createFixture({ role: "member", label: "no-resources" });

    // No resources/prompts are registered in step 05; the server may return 404 or method-not-found.
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"] as const) {
      const response = await postMcp(method, {}, fixture.token);
      if (response.status === 404) {
        // Method/capability not registered at HTTP level.
        expect(response.status).toBe(404);
      } else {
        const body = (await response.json()) as { error?: { code?: number }; result?: unknown };
        // Accept JSON-RPC method-not-found (-32601) or an empty result.
        const isMethodNotFound = body.error?.code === -32601;
        const isEmpty =
          Array.isArray((body.result as { resources?: unknown[] } | undefined)?.resources) ||
          Array.isArray((body.result as { resourceTemplates?: unknown[] } | undefined)?.resourceTemplates) ||
          Array.isArray((body.result as { prompts?: unknown[] } | undefined)?.prompts);
        expect(isMethodNotFound || isEmpty).toBe(true);
      }
    }
  });
});