import { DurableObject, env } from "cloudflare:workers";
import type { Principal } from "./auth";
import { tenantKey } from "./tenant";

export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_LINES = 50;
export const MAX_QUANTITY = 100_000;

export type DraftItem = { productId: string; quantity: number };

export type Draft = {
  /** Becomes the order id, so a retried submit cannot create a second order. */
  orderId: string;
  customerId?: string;
  orderDate?: string;
  items: DraftItem[];
  /** Set while a submit may already have reached the database. */
  submitting: boolean;
  updatedAt: number;
};

export type DraftPatch = {
  customerId?: string;
  orderDate?: string;
  items: DraftItem[];
};

export type DraftResult = { ok: true; draft: Draft } | { ok: false; error: string };

const PENDING_SUBMIT =
  "This draft has a submit that did not finish. Call submit_draft again (it will not create a duplicate order), or clear_draft to discard it.";

/**
 * One object per (company, user). Reads and writes use the synchronous KV API,
 * so no other call can run between a read and the write that depends on it.
 */
export class UserState extends DurableObject<Env> {
  private readDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>("draft") ?? null;
  }

  private async saveDraft(draft: Draft): Promise<void> {
    draft.updatedAt = Date.now();
    this.ctx.storage.kv.put("draft", draft);
    await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
  }

  /** Count one write call against a sliding one-minute window. */
  consumeWrite(): { allowed: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>("writes") ?? []).filter(
      (at) => at > now - WRITE_WINDOW_MS
    );
    if (recent.length >= WRITE_LIMIT) {
      const oldest = recent[0] ?? now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + WRITE_WINDOW_MS - now) / 1000)),
      };
    }
    recent.push(now);
    this.ctx.storage.kv.put("writes", recent);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  viewDraft(): Draft | null {
    return this.readDraft();
  }

  async addToDraft(patch: DraftPatch): Promise<DraftResult> {
    const draft: Draft = this.readDraft() ?? {
      orderId: `ORD-${crypto.randomUUID()}`,
      items: [],
      submitting: false,
      updatedAt: 0,
    };
    if (draft.submitting) return { ok: false, error: PENDING_SUBMIT };

    for (const item of patch.items) {
      const line = draft.items.find((existing) => existing.productId === item.productId);
      if (line) line.quantity += item.quantity;
      else draft.items.push({ ...item });
    }
    if (draft.items.length > MAX_DRAFT_LINES) {
      return { ok: false, error: `A draft can hold at most ${MAX_DRAFT_LINES} products.` };
    }
    if (draft.items.some((line) => line.quantity > MAX_QUANTITY)) {
      return { ok: false, error: `Quantity per product cannot exceed ${MAX_QUANTITY}.` };
    }
    if (patch.customerId !== undefined) draft.customerId = patch.customerId;
    if (patch.orderDate !== undefined) draft.orderDate = patch.orderDate;
    await this.saveDraft(draft);
    return { ok: true, draft };
  }

  async clearDraft(): Promise<boolean> {
    const existed = this.ctx.storage.kv.delete("draft");
    await this.ctx.storage.deleteAlarm();
    return existed;
  }

  /** Validate the draft and freeze it before the database write. */
  async beginSubmit(): Promise<DraftResult> {
    const draft = this.readDraft();
    if (!draft || draft.items.length === 0) {
      return { ok: false, error: "The draft is empty. Add products with add_to_draft first." };
    }
    if (!draft.customerId) {
      return { ok: false, error: "The draft has no customer. Call add_to_draft with a customerId." };
    }
    draft.orderDate ??= new Date().toISOString().slice(0, 10);
    draft.submitting = true;
    await this.saveDraft(draft);
    return { ok: true, draft };
  }

  /** The database rejected the order and saved nothing: allow edits again. */
  async abortSubmit(orderId: string): Promise<void> {
    const draft = this.readDraft();
    if (draft?.orderId !== orderId) return;
    draft.submitting = false;
    await this.saveDraft(draft);
  }

  /** Clear the draft, only after its order is saved. */
  async completeSubmit(orderId: string): Promise<void> {
    if (this.readDraft()?.orderId === orderId) await this.clearDraft();
  }

  async alarm(): Promise<void> {
    const draft = this.readDraft();
    if (!draft) return;
    const expiresAt = draft.updatedAt + DRAFT_TTL_MS;
    if (Date.now() >= expiresAt) this.ctx.storage.kv.delete("draft");
    else await this.ctx.storage.setAlarm(expiresAt);
  }
}

/** org:<orgId>:user:<userId>, built only from the verified token's ids. */
export function userObjectName(ctx: Pick<Principal, "orgId" | "userId">): string {
  // A colon inside an id could make two different pairs produce one name.
  if (!ctx.orgId || !ctx.userId || ctx.orgId.includes(":") || ctx.userId.includes(":")) {
    throw new Error("Cannot build a user object name from these ids");
  }
  return tenantKey(ctx, "user", ctx.userId);
}

export function getUserState(
  ctx: Pick<Principal, "orgId" | "userId">
): DurableObjectStub<UserState> {
  return (env as unknown as { USER_STATE: DurableObjectNamespace<UserState> }).USER_STATE.getByName(
    userObjectName(ctx)
  );
}
