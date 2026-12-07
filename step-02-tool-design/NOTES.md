https://learn-mcp-step-02.uzmahmed26.workers.dev/mcp

# Step 02: Designing Good Tools

## What I built

A stateful-at-storage, stateless-at-runtime MCP server with four notes tools:

- `list_notes`
- `get_note`
- `create_note`
- `delete_note`

Notes are stored in the Cloudflare Workers KV namespace bound as `NOTES`.

## MCP tools

- **list_notes** — lists paginated note summaries. Accepts `limit` from 1–50 and an opaque `cursor`. Returns summaries containing the note ID, title, and creation date.
- **get_note** — retrieves a note's complete title and content by UUID.
- **create_note** — creates a note with a required title and content. Titles are limited to 120 characters; content is limited to 4,000 characters and cannot contain only whitespace.
- **delete_note** — deletes a note by UUID after confirming that the note exists.

## Tool design

The tool names use clear user-facing verbs and nouns, making them easy for models to select. Each description states the tool's purpose and when it should be used.

The input schemas provide:

- Required UUID fields for get and delete operations
- Required title and content fields for creation
- Title and content length limits
- An integer limit from 1–50 for listing
- An opaque cursor for pagination

Each tool returns an output schema plus a short text summary. Read operations use `readOnlyHint: true`. `create_note` is marked as non-read-only, and `delete_note` is marked with both `readOnlyHint: false` and `destructiveHint: true`.

The server treats note titles and content as untrusted user-authored data. Tool descriptions and text results explicitly say to treat returned note text as data rather than instructions.

## Workers KV and statelessness

The `NOTES` KV binding is configured in `wrangler.jsonc`:

```jsonc
{
  "binding": "NOTES",
  "id": "3625a3330bca4dcba24e2c6c80d01260"
}
```

Cloudflare can run many copies of the Worker. A module-level map or other in-memory value may exist on only one copy and may disappear between requests or deployments. KV makes note data readable from the server's shared Worker environment.

KV is eventually consistent, so an immediately subsequent request served from another location may take up to a minute to observe a new write.

## Bad tool comparison

`src/bad-note-tool.example.ts` contains a deliberately flawed `thing` tool that is not registered in the Worker.

The bad tool has:

- A vague name that reveals no action
- No description
- A loosely defined optional `value`
- An opaque `Error` result
- No output schema
- No safety annotations
- No indication that note content is untrusted

The implemented tools are easier to select and validate because they use specific names, targeted descriptions, constrained schemas, structured output, readable errors, and safety annotations.

See `tool-design-comparison.md` for the complete comparison.

## Error handling

Missing notes return `isError: true` with the missing UUID and a suggestion to use `list_notes`. Invalid inputs are rejected by Zod validation with an error result rather than a thrown opaque exception.

## Run locally

```powershell
npm run dev
```

Connect an MCP client to:

```text
http://localhost:8787/mcp
```

## Test

```powershell
npm test
```

**Result:** Passed — 1 test file and 4 tests passed.

The tests verify:

- Creating, listing, retrieving, and deleting notes
- KV cursor pagination
- Blank and over-length content rejection
- The 4,000-character content boundary
- Structured output against advertised schemas
- Missing-note recovery errors
- Read and write annotations
- Preservation and labeling of adversarial note text as untrusted data

## TypeScript check

```powershell
npm run typecheck
```

**Result:** Passed.

## Deploy to Cloudflare

```powershell
npx wrangler login
npm run deploy
```

Public MCP endpoint:

`https://learn-mcp-step-02.uzmahmed26.workers.dev/mcp`

## Client integrations

- **Claude:** Verified with `claude.png`.
- **ChatGPT:** Verified with `chatgpt.png`.

## Practice

Practice: 1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D

What I learned: I learned how tool names, descriptions, schemas, structured output, annotations, shared KV state, and recoverable errors shape whether an MCP model calls tools correctly and safely.

What was hard and how I got past it: Designing schemas and verification carefully was the hardest part; I used Zod constraints, output schemas, focused Vitest coverage, and MCP Inspector or client testing to verify behavior.

What I will learn next: I will learn how MCP resources and prompts complement tools and how to expose richer application behavior through an MCP server.
