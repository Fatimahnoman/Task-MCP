import type { Principal } from "./auth";
import { getUserState } from "./user-state";

export type ToolErrorResult = {
  content: [{ type: "text"; text: string }];
  isError: true;
};

/** Count a write call in the signed-in user's Durable Object. */
export async function consumeWriteFor(
  principal: Principal
): Promise<ToolErrorResult | null> {
  const result = await getUserState(principal).consumeWrite();
  if (result.allowed) return null;
  return {
    content: [
      {
        type: "text" as const,
        text: `Rate limit exceeded: at most 20 write-tool calls per user per minute. Try again in ${result.retryAfterSeconds} second(s).`,
      },
    ],
    isError: true,
  };
}
