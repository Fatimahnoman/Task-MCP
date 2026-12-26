import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Principal } from "./auth";
import { RecoverableDbError, forTenant } from "./db";
import { createOrder, isIsoDate } from "./sales";
import type { ResolvedTenant } from "./tenant";
import type { ToolErrorResult } from "./rate-limit";
import { MAX_DRAFT_LINES, MAX_QUANTITY, getUserState, type Draft } from "./user-state";

type Context = { http?: { authInfo?: AuthInfo } };

type Deps = {
  getPrincipal: (context: Context) => Principal;
  getTenant: (context: Context) => Promise<ResolvedTenant>;
  consumeWriteFor: (principal: Principal) => Promise<ToolErrorResult | null>;
};

const fail = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true,
});

function draftResult(message: string, draft: Draft | null) {
  const shown = draft && {
    customerId: draft.customerId ?? null,
    orderDate: draft.orderDate ?? null,
    items: draft.items,
  };
  return {
    content: [{ type: "text" as const, text: `${message}\n${JSON.stringify(shown, null, 2)}` }],
    structuredContent: { draft: shown },
  };
}

const annotations = (title: string, readOnly: boolean, destructive: boolean, idempotent: boolean) => ({
  title,
  readOnlyHint: readOnly,
  destructiveHint: destructive,
  idempotentHint: idempotent,
  openWorldHint: false,
});

/** Draft order tools. The object is always chosen from the verified token. */
export function registerDraftTools(
  server: McpServer,
  { getPrincipal, getTenant, consumeWriteFor }: Deps
): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to draft order",
      description:
        "Add products to your draft order, which is kept between messages and expires after 24 hours without changes. Adding a product already in the draft increases its quantity. Set customerId and orderDate (YYYY-MM-DD) on any call. Nothing is ordered until submit_draft.",
      inputSchema: z.object({
        customerId: z.string().min(1).max(100).optional(),
        orderDate: z.string().optional(),
        items: z
          .array(
            z.object({
              productId: z.string().min(1).max(100),
              quantity: z.number().int().min(1).max(MAX_QUANTITY),
            })
          )
          .min(1)
          .max(MAX_DRAFT_LINES),
      }),
      annotations: annotations("Add to draft order", false, false, false),
    },
    async ({ customerId, orderDate, items }, context) => {
      const rateLimited = await consumeWriteFor(getPrincipal(context));
      if (rateLimited) return rateLimited;
      if (orderDate !== undefined && !isIsoDate(orderDate)) {
        return fail("orderDate must be a real date in YYYY-MM-DD form.");
      }
      const result = await getUserState(getPrincipal(context)).addToDraft({ customerId, orderDate, items });
      return result.ok ? draftResult("Draft updated.", result.draft) : fail(result.error);
    }
  );

  server.registerTool(
    "view_draft",
    {
      title: "View draft order",
      description: "Show your current draft order. Read-only.",
      inputSchema: z.object({}),
      annotations: annotations("View draft order", true, false, true),
    },
    async (_args, context) => {
      const draft = await getUserState(getPrincipal(context)).viewDraft();
      return draftResult(draft ? "Current draft:" : "You have no draft order.", draft);
    }
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order",
      description: "Discard your draft order. This cannot be undone. Saved orders are not affected.",
      inputSchema: z.object({}),
      annotations: annotations("Clear draft order", false, true, true),
    },
    async (_args, context) => {
      const rateLimited = await consumeWriteFor(getPrincipal(context));
      if (rateLimited) return rateLimited;
      const existed = await getUserState(getPrincipal(context)).clearDraft();
      return draftResult(existed ? "Draft cleared." : "There was no draft to clear.", null);
    }
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit draft order",
      description:
        "Validate your draft and save it as an order. The draft is cleared only after the order is saved. Safe to call again if it failed. orderDate defaults to today (UTC).",
      inputSchema: z.object({}),
      annotations: annotations("Submit draft order", false, false, true),
    },
    async (_args, context) => {
      const rateLimited = await consumeWriteFor(getPrincipal(context));
      if (rateLimited) return rateLimited;
      const tenant = await getTenant(context);
      const state = getUserState(tenant);
      const begun = await state.beginSubmit();
      if (!begun.ok) return fail(begun.error);
      const { orderId, customerId, orderDate, items } = begun.draft;

      let order;
      try {
        order = await forTenant({ databaseUrl: tenant.databaseUrl, orgId: tenant.orgId }, (client) =>
          createOrder(client, tenant.orgId, {
            orderId,
            customerId: customerId!,
            orderDate: orderDate!,
            items,
          })
        );
      } catch (error) {
        if (error instanceof RecoverableDbError) {
          // Rolled back, so nothing was saved and the draft can be fixed.
          await state.abortSubmit(orderId);
          return fail(`${error.message} Your draft was kept. Fix it (clear_draft, then add_to_draft) and submit again.`);
        }
        // The outcome is unknown: keep the draft frozen with the same order id.
        return fail(
          "Database unavailable. Your draft was kept. Call submit_draft again later; it will not create a duplicate order."
        );
      }

      await state.completeSubmit(orderId);
      return {
        content: [
          {
            type: "text" as const,
            text: `Saved order ${order.order_id} for ${order.customer_name}. Total: ${order.order_total}. The draft is now clear.`,
          },
        ],
        structuredContent: { order },
      };
    }
  );
}
