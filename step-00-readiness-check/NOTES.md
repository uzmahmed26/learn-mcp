# Step 00 Readiness Check — Results

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v24.23.0 |
| npm | 11.21.3 |
| Git | 2.47.0.windows.2 |
| Wrangler | 4.171.0 |

## The seven checks

| Check | Passed? | What I demonstrated or learned |
| --- | --- | --- |
| 1. Git and GitHub | Partial | Forked and cloned the repo in GitHub Desktop. Commit, tag (`step-00-done`) and push are still pending — I will do those myself in GitHub Desktop after reviewing this file. |
| 2. The terminal | Passed | Completed the version checks (`node`, `npm`, `git`, `wrangler`) and understood the environment-variable exercise, including why a variable disappears in a new terminal window. |
| 3. Reading TypeScript | Passed | Read the `checkStock` function and answered all three questions correctly — schema validation fails before any request, `await` waits for `fetch`, and a 404 returns `{ ok: false }`. |
| 4. HTTP, JSON and APIs | Passed | `curl -i https://api.github.com/repos/panaversity/learn-mcp` returned HTTP 200 OK, `content-type: application/json`, and `"default_branch": "main"`. |
| 5. SQL basics | Passed | Learned how WHERE, JOIN and GROUP BY work, and understood the correct result of the query (one row: `Karachi Foods | 500`). |
| 6. Keeping secrets safe | Passed | Explained that keys live in `.dev.vars` locally and `wrangler secret put` in production, and that a leaked key must be rotated (revoked and replaced), not just deleted from a commit. |
| 7. Working with Claude Code | Passed | Used Claude Code CLI in the project folder, reviewed project instructions and tested the `build-mcp-server` skill — which confirmed a remote streamable-HTTP server fits Claude and ChatGPT — without editing any files. |

## What comes next

Commit, tag (`step-00-done`) and push this `NOTES.md` in GitHub Desktop yourself — Claude must not commit or push.
