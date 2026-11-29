// Teaching example only. Not imported by src/index.ts, excluded from tsconfig,
// tests and deployment. Do not copy this into the real server.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadCreateNote(server: McpServer) {
  server.registerTool(
    "add",
    {
      inputSchema: z.object({
        text: z.string().optional(),
        more: z.string().optional(),
        kind: z.string().optional(),
      }),
    },
    async ({ text }) => {
      if (!text) throw new Error("invalid input");
      return { content: [{ type: "text", text: "ok" }] };
    }
  );
}
