https://learn-mcp-step-03.fatima-mcp.workers.dev/mcp

# Step 03 notes

## What was built

This step adds two MCP primitives to the step-02 notes server while keeping the four original tools unchanged.

- **Resource template `note://{id}`** — one template serves every saved note. `resources/templates/list` advertises the pattern; `resources/list` lists the individual notes currently in KV; `resources/read <note://uuid>` returns the note's title, category, creation date and full body as text. Corrupted note values are skipped when listing and produce a JSON-RPC invalid-params error when read directly.
- **List-changed notification** — after a successful `create_note`, or after `delete_note` actually deletes a note, the server calls `handler.notify.resourcesChanged()`. Failures and `deleted: false` do not notify, because the resource list did not change.
- **Prompt `summarize_notes`** — a user-selected template that asks the model to call `list_notes`, then read bodies with `get_note` or `note://` resources, group the result, cite note URIs, and never create or delete notes. Its optional `tag` argument means the **note category**: `work`, `personal` or `idea`.

The server still uses `@modelcontextprotocol/server` v2 and Cloudflare's stateless `createMcpHandler`, created once at module level.

## Why MCP prompts are rarely used today

Prompts are still in the MCP specification, but they are used less than tools. Most integrations fit the "model calls a function" shape, and many client apps do not give prompts a prominent slash-command menu. If a workflow only needs a short instruction, teams often put it in a tool description or in their own application UI instead. This step keeps one small prompt because it teaches the primitive clearly.

A **skill served over MCP** (step 10) is different:

| | MCP prompt | Skill over MCP |
|---|---|---|
| Who picks it | The **user**, from a slash command or menu | The **model** decides it is relevant, then the client may ask the user to approve loading it |
| When it loads | The full message is loaded as soon as the user picks it | The client first sees a short description; full instructions load on demand (progressive disclosure), with approval when required |
| Across clients | Depends on each client exposing prompts in its UI and on the user finding it | The server ships the playbook with the tools, so any client with skills support gets the same versioned know-how without a separate user-installed plugin |

That is why step 10 uses skills for reusable procedures. Skills over MCP is still a Beta extension, so the step checks the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix).

## Tool, resource or prompt?

| Feature | Kind | Why |
|---|---|---|
| `create_note` | Tool | It has a side effect and the model decides when the user wants to save something. |
| `delete_note` | Tool | It has a destructive side effect and needs a deliberate model call. |
| `list_notes` | Tool | The model chooses when it needs IDs and can pass a limit, cursor and category filter. |
| `get_note` | Tool | The model chooses when it needs a body and gets structured content back. |
| `note://{id}` | Resource | A note has a stable address, so the host or user can browse and attach it as context without the model calling a function. |
| `summarize_notes` | Prompt | A repeatable workflow that a user starts explicitly; the server only supplies the message template. |

What might move later: `get_note` overlaps with `resources/read`. If clients make resource pickers easy to use, `get_note` could become a thin wrapper or be retired; it stays a tool here because model-driven retrieval with structured output is still the most reliable path across clients. `summarize_notes` is a good candidate to become a skill in step 10, because it is procedural know-how the model could load when the task appears instead of requiring the user to pick a slash command. The write tools and `list_notes` should stay tools.

## Why the list-changed notification is limited

`createMcpHandler` owns an in-memory event bus. `handler.notify.resourcesChanged()` publishes onto that bus; it does not push directly to every client that has ever connected. Only a client with an open `subscriptions/listen` stream that opted in to resource-list changes, on that same handler instance, receives `notifications/resources/list_changed`. With stateless HTTP and Cloudflare Workers, another request may even run in a different isolate with a different bus.

That is fine for this step. We are teaching the notification mechanism and its scope, not promising delivery to every client. A host that did not receive the event can simply call `resources/list` again on its next turn, and clients that do not show resources yet can be checked with MCP Inspector.

## How Claude and ChatGPT show resources and prompts

**Claude (claude.ai):** The `summarize_notes` prompt appears under the connector's "Add from Step-03" menu. I ran it with `tag = personal`. Claude added it to the chat as a small text attachment, then called `list_notes` and `get_note` and summarized only the personal note, citing its `note://` URI. I did not find a way to attach a note as a resource from Claude's menu, so I tested resources in the MCP Inspector.

**ChatGPT:** The Step-03 connector showed up and the notes tools worked (save, list, open). ChatGPT did not show notes as resources and did not show the `summarize_notes` prompt in its menu.

**MCP Inspector:** `resources/templates/list` shows `note://{id}`, `resources/list` shows the saved notes, and reading a note returns its title, category, date and body as `text/plain`. See `inspector.png`.

**Takeaway:** Tools work everywhere. Prompts and resources depend on the client. That is why the notes tools stay as tools, and why resources and prompts are extras that some clients show and others do not.