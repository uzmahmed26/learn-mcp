https://learn-mcp-step-01.uzmahmed26.workers.dev/mcp

# Step 01: Hello World

## What I built

A stateless MCP server using TypeScript, Cloudflare Workers, and Streamable HTTP. It creates a fresh `McpServer` for each request and does not require authentication.

## MCP tools

- **greet** — accepts a required `name` and returns a greeting.
- **get_time** — accepts an optional IANA timezone and returns the current time. Defaults to UTC.

## Run locally and inspect

From this project folder, start the Worker:

```powershell
npm run dev
```

In another terminal, launch the MCP Inspector:

```powershell
npx @modelcontextprotocol/inspector
```

Connect using Streamable HTTP at `http://localhost:8787/mcp`. Use the Inspector to list the tools and call `greet` and `get_time`.

## Test

Run:

```powershell
npm test
```

**Result:** Passed — 1 test verifies that 20 concurrent `greet` calls each return the greeting for their own requested name.

## TypeScript check

`npm run typecheck` passed successfully.

## Deploy to Cloudflare

Log in and deploy from this project folder:

```powershell
npx wrangler login
npm run deploy
```

Public MCP endpoint:

`https://learn-mcp-step-01.uzmahmed26.workers.dev/mcp`

## Client integrations

- **Claude Desktop:** Connected successfully and verified.
- **ChatGPT:** Connected successfully as a custom MCP server and verified.

## Practice

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C

What I learned: I learned how to build, test, and deploy a stateless MCP server on Cloudflare Workers and connect it to Claude Desktop and ChatGPT.
What was hard and how I got past it: Understanding the MCP setup, fixing TypeScript and testing issues, and configuring the server connections was challenging. I solved these issues step by step with documentation and testing.
What I will learn next: I will learn how to build more advanced MCP servers, add useful tools, and create MCP Apps.
