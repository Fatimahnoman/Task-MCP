# `create_note`: bad vs good

The bad version is in `examples/bad-create-note.ts`. It is a teaching prop: `src/index.ts` never imports it, `tsconfig.json` excludes `examples/`, and Wrangler only bundles `src/index.ts`, so it is never built, typechecked or deployed.

| Aspect | Bad (`add`) | Good (`create_note`) |
|---|---|---|
| Name | `add` — vague; could mean add a number, user or note | `create_note` — says the action and the object |
| Description | None; the model has no idea when to use it | Says what it saves, what it returns, when to use it, and that it never updates an existing note |
| Schema | Three optional strings, no limits, no enum, no parameter descriptions | `title` 1–120 and `body` 1–4000 required, `category` enum `work\|personal\|idea` with a default, every parameter described |
| Annotations | None; the host must assume the worst | `title` plus `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` |
| Output | Bare `"ok"` with no ID, so the model cannot refer to what it made | Short text with the new UUID, plus `structuredContent` validated by `outputSchema` |
| Errors | Throws a generic message; KV failures would leak raw text | `isError: true` with a fixed, actionable storage message; no raw errors or stack traces |

**Why the good version gets called correctly more often.** The model reads names, descriptions and schemas before every call. `create_note` gives it a clear contract and tells it when to prefer `list_notes` or `get_note`, so there is less guesswork. Tight limits and an enum reject malformed calls early, annotations let the host handle permissions sensibly, and the returned UUID lets the model chain a follow-up call. Actionable errors let it recover instead of retrying blindly.

**Design decisions recorded**

- `delete_note` on a missing ID returns `deleted: false`, not an error: deletion is idempotent, so a repeated call is harmless. The tool description says this explicitly.
- Invalid-input messages stay as the SDK defaults: Zod rejects bad arguments before the handler runs, and the SDK returns a field-level `isError: true` result. We do not add custom validation messages.
