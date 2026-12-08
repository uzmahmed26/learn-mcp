https://learn-mcp-step-03.uzmahmed26.workers.dev/mcp

# Step 03: Resources and Prompts

## What I built

Step 03 extends the notes server as Worker `learn-mcp-step-03`. Notes are stored in the separate Cloudflare KV namespace `learn-mcp-step-03-notes`.

The four Step 02 tools remain available:

- `list_notes` lists note summaries.
- `get_note` reads a note by ID.
- `create_note` saves a note.
- `delete_note` removes a note.

Each note is also available as the resource `note://{id}`. The `summarize_notes` prompt optionally accepts a `tag` text-matching hint against note titles and content; notes do not have a structured tag field.

## Choosing tools, resources, and prompts

- **Tools** are model-selected actions. The notes tools remain tools because the model can list, retrieve, create, or delete notes in response to a request.
- **Resources** are read-only data the host app or user chooses to attach. A note at `note://{id}` fits because it gives a note a stable address the user can read or attach.
- **Prompts** are message templates the user chooses to start a task. `summarize_notes` provides a reusable starting instruction for summarizing notes.

The model chooses tools, the app or user chooses resources, and the user chooses prompts. I would keep the current features in these roles: none should move.

## Prompts and skills

In my current workflow, reusable procedures are more commonly provided as skills than as MCP prompts. A user selects a prompt; a model can discover and load a skill when a task calls for it. Skills served over MCP can make reusable instructions available across compatible clients without requiring the user to select a prompt each time. Client support for MCP resources, prompts, and skills varies, so test the clients being targeted.

## Testing and verification

- **Clean install and SDK patch:** `npm ci` passed, and `patch-package` applied the `@modelcontextprotocol/server@2.4.0` patch to the ESM and CJS listen-router bundles.
- **TypeScript:** `npm run typecheck` passed.
- **Automated tests:** `npm test` passed — 15 Worker tests and 10 router tests passed.
- MCP Inspector: Successfully read a note through the `note://{id}` resource template and retrieved `summarize_notes`. Inspector displayed the prompt message but had no separate execution option.
- **Claude Desktop:** Successfully tested the tools, resource reading, and plus-menu prompt selection/run. A later natural-language request could not directly invoke the prompt, so Claude used a manual fallback instead; the fallback was not prompt execution.
- ChatGPT: Tools were tested, but resource reading and prompt execution were not exposed as callable connector actions. MCP Inspector was used to read the resource and retrieve the prompt message; it did not execute the prompt.
- **Data cleanup:** The temporary local test note titled 'Notification check' was deleted successfully. A subsequent get_note request confirmed that the note was not found.

### Resource-list notifications

The installed `@modelcontextprotocol/server@2.4.0` listen router now uses a listener-owned polling pump and a per-subscription queue capped at 64 notifications. The pump interval is 25 ms. SSE writes stay in the listener pump, keepalives are preserved, and pump/keepalive timers are cleaned up on abort and cancellation. Queue overflow errors the listener stream and is reported instead of silently dropping notifications.

After a successful create or delete, the code calls `handler.notify.resourcesChanged()`. The SDK connects that notifier to its in-memory event bus, and open `subscriptions/listen` streams subscribe to that bus. The local two-request `npm run dev` flow passed: the listener received its acknowledgement, then `notifications/resources/list_changed` after both note creation and deletion.

The queue only supports requests that share the same Worker isolate; cross-isolate delivery is not guaranteed. The SDK's generated source maps were not patched. Clients should refresh `resources/list` rather than rely on notifications as durable updates.

To try the notification locally, run `npm run dev`, then use two PowerShell windows.

In the first window, open a listener and leave it running:

```powershell
$listenBody = @'
{"jsonrpc":"2.0","id":9001,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"manual-notification-check","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}
'@
curl.exe --no-buffer --max-time 180 -i -X POST 'http://localhost:8787/mcp' `
  -H 'Content-Type: application/json' `
  -H 'Accept: text/event-stream' `
  -H 'MCP-Protocol-Version: 2026-07-28' `
  -H 'Mcp-Method: subscriptions/listen' `
  --data-binary $listenBody
```

Wait for the `notifications/subscriptions/acknowledged` event. In the second window, create a note:

```powershell
$createBody = @'
{"jsonrpc":"2.0","id":9002,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Notification check","content":"Temporary note for the local notification test."},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"manual-notification-check","version":"1.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}
'@
curl.exe --max-time 30 -sS -i -X POST 'http://localhost:8787/mcp' `
  -H 'Content-Type: application/json' `
  -H 'Accept: application/json, text/event-stream' `
  -H 'MCP-Protocol-Version: 2026-07-28' `
  -H 'Mcp-Method: tools/call' `
  -H 'Mcp-Name: create_note' `
  --data-binary $createBody
```

Look in the first window for `notifications/resources/list_changed`. Delete the temporary note using its returned ID, then stop the listener with Ctrl+C.

## Client testing instructions

- **Claude Desktop:** Connect the remote MCP server at the URL above. Use the notes tools, attach/read a `note://{id}` resource, and run `summarize_notes`.
- **ChatGPT:** Connect the server as a custom MCP server and test the tools. If resource reading or prompt execution is not exposed as a connector action, inspect `resources/templates/list`, `resources/list`, `resources/read`, `prompts/list`, and `prompts/get` with the MCP Inspector.
- **MCP Inspector:** Use it to inspect the resource template and prompt when a client does not surface those capabilities in its UI.

Required screenshot filenames are `claude.png` and `chatgpt.png`, saved in this step's folder. They should show a note attached as a resource and a prompt being run in Claude and ChatGPT, or use the MCP Inspector as the fallback where a client does not expose those features. Crop out private information.

## Practice

Practice: Incomplete and non-blocking — the answer key was reviewed before an independent attempt, so no answers are recorded.

## Submission reminders

Submit through your fork; do not open a pull request to the bootcamp repository. Sync the fork, push this step's code, ensure no secrets are committed (`.dev.vars.example` only), deploy and verify the `/mcp` endpoint, and complete the client/screenshot evidence above. Tag the completed commit `step-03-done` and push the tag. Submit the form once—or update the existing response—with the fork URL, last completed step, and live server URL.

What I learned: I learned how MCP tools, resources, and prompts give the model, host, and user different ways to work with the same notes.
What was hard and how I got past it: Understanding notification delivery was hardest; I compared the local listener flow with the handler's event-bus behavior, verified local delivery, and recorded the cross-isolate limitation.
What I will learn next: I will learn how authorization can protect notes and other resources for different users.
