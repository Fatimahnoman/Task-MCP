import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const NAMES = Array.from({ length: 20 }, (_, index) => `Learner-${index + 1}`);

type CallToolResult = {
  jsonrpc: string;
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

function greetRequest(name: string): Request {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // MCP 2026-07-28: modern requests carry these standard headers...
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        // ...and a per-request envelope instead of an initialize handshake.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

async function readCallResult(response: Response): Promise<CallToolResult> {
  const raw = (await response.text()).trim();
  // A server may reply with plain JSON or as an SSE `data:` line.
  const json =
    raw.startsWith("{")
      ? raw
      : raw
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .find((line) => line.startsWith("{"));
  if (json === undefined) {
    throw new Error(`Unexpected /mcp response: ${raw}`);
  }
  return JSON.parse(json) as CallToolResult;
}

describe("greet over Streamable HTTP", () => {
  it("answers 20 concurrent tools/call requests with each caller's own name", async () => {
    const responses = await Promise.all(
      NAMES.map((name) => exports.default.fetch(greetRequest(name)))
    );

    const texts = await Promise.all(
      responses.map(async (response, index) => {
        expect(
          response.status,
          `request ${index + 1} returned HTTP ${response.status}`
        ).toBe(200);
        const result = await readCallResult(response);
        expect(result.error, `request ${index + 1} errored`).toBeUndefined();
        expect(result.result?.isError).not.toBe(true);
        return (
          result.result?.content
            ?.filter((block) => block.type === "text")
            .map((block) => block.text ?? "")
            .join("\n") ?? ""
        );
      })
    );

    NAMES.forEach((name, index) => {
      expect(texts[index]).toContain(`Hello, ${name}! Welcome to Stockroom.`);
      for (const otherName of NAMES) {
        if (otherName !== name) {
          expect(texts[index]).not.toContain(`Hello, ${otherName}!`);
        }
      }
    });
  }, 30_000);
});
