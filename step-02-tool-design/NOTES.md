https://learn-mcp-step-02.fatima-mcp.workers.dev/mcp

# Step 02 Notes: Designing Good Tools

## What I built

I turned the step 01 demo server (`greet`, `get_time`) into a small notes server with four tools, stored in Cloudflare Workers KV (binding `NOTES`):

| Tool | Purpose | Annotations |
|---|---|---|
| `list_notes` | List notes, optional category filter, paged (limit 1-50) | `readOnlyHint: true` |
| `get_note` | Read one note's full body by UUID | `readOnlyHint: true` |
| `create_note` | Save a note (title 1-120, body 1-4000, category enum work/personal/idea) | write, not destructive |
| `delete_note` | Delete one note by UUID | `destructiveHint: true` |

Every tool has a `title`, a description that says when to use it, an `outputSchema` with `structuredContent`, and a short text fallback.

## Design decisions

- **KV, not memory.** Cloudflare can run many copies of the Worker, so a variable in memory could vanish between calls. Notes live in KV under `note:<uuid>`.
- **Tight schemas.** UUID ids, string length limits, enums for category, `.describe()` on parameters.
- **Recoverable errors.** `get_note` on a missing id returns `isError: true` with a hint to use `list_notes`. Any KV failure returns a fixed, safe message ("Notes storage is unavailable right now. Try again in a moment.") with no raw error text. A corrupted stored note is skipped in `list_notes` and reported as unreadable in `get_note`.
- **`delete_note` on a missing id** returns `deleted: false` (idempotent, not an error), and the description says so.
- **Invalid input** uses the SDK's default Zod validation messages.
- **Bad vs good comparison:** see `DESIGN-COMPARISON.md` and `examples/bad-create-note.ts` (not imported, excluded from build and deploy).

## Testing

- `npm run typecheck` and `npm test` pass (2 tests: 20 concurrent create/get/delete/list calls keep each caller's data separate, and a corrupted KV value is handled).
- The test uses local KV. An earlier run against remote KV left a few test notes behind, which I deleted. Remote KV was empty (`[]`) after the final tests.

## Tool selection in Claude and ChatGPT

Prompts used in a new chat, one after another:

1. "Save a note for me: Ali at Karachi Foods wants a price list on Friday." (ChatGPT run used a similar prompt)
2. "Open the Karachi Foods note and show me its full details."
3. "Delete that note."

**Claude (`claude.png`):** it picked `create_note`, then `get_note`, then `delete_note` correctly. The tool calls are visible in the screenshot.

**ChatGPT (`chatgpt.png`):** it used the Step-02 connector to save, open and delete the note. ChatGPT's UI shows status labels ("Note saved", "Note retrieved successfully", "Deleted successfully") rather than the raw tool names. It filled in the title and due date itself from my wording.

## Confirmation before delete

I did not see a confirmation card before `delete_note` in either app. In Claude I had set the connector to "Always allow", which skips the prompt. The server still marks `delete_note` with `destructiveHint: true`; the hint is advice to the host, and the user's permission settings decide whether a card appears.

## Deploy

- Worker: `learn-mcp-step-02` (step 01's Worker is untouched)
- KV namespace bound as `NOTES`