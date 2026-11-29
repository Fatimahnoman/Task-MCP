import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer() {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      description: "Greet someone by name and welcome them to Stockroom.",
      inputSchema: z.object({
        name: z.string().min(1),
      }),
    },
    async ({ name }) => ({
      content: [
        { type: "text" as const, text: `Hello, ${name}! Welcome to Stockroom.` },
      ],
    })
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Get the current date and time in an IANA timezone (defaults to UTC).",
      inputSchema: z.object({
        timezone: z.string().default("UTC"),
      }),
    },
    async ({ timezone }) => {
      try {
        const text = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: timezone,
        }).format(new Date());
        return { content: [{ type: "text" as const, text }] };
      } catch {
        return {
          content: [
            { type: "text" as const, text: `Unknown timezone: ${timezone}` },
          ],
          isError: true as const,
        };
      }
    }
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
