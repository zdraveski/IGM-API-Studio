# API Studio for Orca

Visual `.http` / `.rest` & `.graphql` custom editors and full-featured sidebar API studio built natively for Orca.

## Features (v1.0.0)

- **Visual `.http` & `.rest` Custom Editor** (opens right beside `Source` with bidirectional sync, Undo/Redo `Ctrl+Z` / `Ctrl+Shift+Z`, and 3-way conflict merge when coding agents edit the same file):
  - Multi-request `###` rail with per-request isolated response/benchmark state, **Run All** sequential collection runner, mid-flight **Cancel** (`AbortController`), `# @set var = $.json.path` variable capture UI + runtime vars viewer, live `Resolved -> ...` URL preview, file-level `@vars`, method/URL bar, two-way Query Params table, Headers, Auth helpers (Bearer, Basic, API Key), and inline `# @expect` assertions (`status`, `time`, `header`, `json`, `contains`).
  - **4 Lossless Body Modes**: `Raw / JSON` (with formatter), `Form` (`application/x-www-form-urlencoded`), `Multipart` (`multipart/form-data` with text + `< ./file` local uploads — persisted losslessly into `.http`), and `GraphQL` (Query + Variables + live Schema Introspection).
  - **6-Language Codegen**: Copy any request as `cURL`, `JS/TS fetch`, `Axios`, `Python requests`, `Go net/http`, or `PowerShell Invoke-RestMethod`.
  - **Response Inspector**: Syntax-highlighted Pretty/Raw JSON, inline line search, inline **Image Preview** & **Binary File Download** (`Save Binary File…`), actionable network error diagnostics (`ECONNREFUSED`, DNS, TLS, timeout), Headers & Redirect chain, **DNS/TCP/TLS/TTFB/Download Timing Waterfall**, Assertion results, **Response Diff**, **Golden Contract Diff** (flags breaking field removals/type changes/status regressions), and **Mini Load Benchmark** (`p50/p95/p99`, `req/s`, concurrency `1..10`).
- **Dedicated `.graphql` & `.gql` Custom Editor (`GraphQL Studio`)**:
  - Persists `# @endpoint`, `# @header`, and `# @variables` directives as valid GraphQL comments, with Undo/Redo, mid-flight Cancel, full **Schema Explorer** (Queries, Mutations, and Object/Input Types), Response Diff, Golden Contract Diff, and `+ New GraphQL Query (.graphql)` in the tab bar `+` menu.
- **Sidebar API Studio (`Files`, `History`, `Streams`, `Mock`, `Import & Env`)**:
  - **Quick Ad-Hoc Scratchpad** request bar at the top of `Files` for instant one-off calls.
  - **Repo Route Auto-Scanner & OpenAPI YAML/JSON Importer**: Auto-discovers endpoints across **Next.js**, **Express/Fastify/Hono**, **FastAPI/Flask**, **Go**, **ASP.NET Core**, and **OpenAPI 3.x / Swagger 2.0 (YAML or JSON)** with `$ref`, `allOf`, `oneOf`, `securitySchemes`, and `tags` — with 1-click **Try** or export to `.http`. Also imports **cURL** commands and **Postman v2.1** collections.
  - **History Replay & Delete**: Replay, diff, hand off to Agent, or delete individual history entries.
- **Worktree-Aware Environments, Custom Environments CRUD, Encrypted Secrets & Cookie Jar**:
  - Automatically loads `.env`, `.env.local`, `.env.<stage>`, `http-client.env.json`, and `http-client.private.env.json` per Orca worktree, plus built-in **Custom Environments** editor (`Save` / `Delete`).
  - Encrypted `secrets:own` tokens (`{{API_TOKEN}}`) auto-redacted from History and Agent briefs.
  - Automatic per-domain `Set-Cookie` / `Cookie` jar with `Max-Age=0` pruning, `Secure` protection, and Cookie Manager.
- **Multi-Route Local Mock Server & Webhook Catcher (`127.0.0.1`)**:
  - One-click localhost server (`Mod+Shift+W`) with custom route rules (`method`, `/api/users/:id` params, `status`, simulated `delay ms`, `{{params.id}}` JSON templates), live incoming request/webhook inspector, and 1-click **Replay Hit** to any target URL.
- **WebSocket & SSE Live Stream Tester**:
  - Native Node `ws://`, `wss://`, and Server-Sent Events (`text/event-stream`) client with live frame log.
- **One-Click Orca Agent Handoff**:
  - **Debug with Agent**, **Gen TS + Zod**, **Write Tests**, **Fix Contract with Agent**, or **Optimize Slow Endpoint** — all secret-redacted.

## Development & Verification

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev watch .
```
