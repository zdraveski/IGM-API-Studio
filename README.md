# API Studio for Orca

Visual `.http` / `.rest` & `.graphql` custom editors and full-featured sidebar API studio built natively for Orca.

## Features (v0.2.0)

- **Visual `.http` & `.rest` Custom Editor** (opens right beside `Source` with bidirectional sync and 3-way conflict merge when coding agents edit the same file):
  - Multi-request `###` rail with **Run All** sequential collection runner, `# @set var = $.json.path` variable chaining, live `Resolved -> ...` URL preview, file-level `@vars`, method/URL bar, two-way Query Params table, Headers, Auth helpers (Bearer, Basic, API Key), and inline `# @expect` assertions (`status`, `time`, `header`, `json`, `contains`).
  - **4 Body Modes**: `Raw / JSON` (with formatter), `Form` (`application/x-www-form-urlencoded`), `Multipart` (text + local file uploads), and `GraphQL` (Query + Variables + live Schema Introspection).
  - **6-Language Codegen**: Copy any request as `cURL`, `JS/TS fetch`, `Axios`, `Python requests`, `Go net/http`, or `PowerShell Invoke-RestMethod`.
  - **Response Inspector**: Syntax-highlighted Pretty/Raw JSON, inline line search, Save As, Headers & Redirect chain, **DNS/TCP/TLS/TTFB/Download Timing Waterfall**, Assertion results, **Response Diff**, **Golden Contract Diff** (flags breaking field removals/type changes/status regressions), and **Mini Load Benchmark** (`p50/p95/p99`, `req/s`, concurrency `1..10`).
- **Dedicated `.graphql` & `.gql` Custom Editor (`GraphQL Studio`)**:
  - Stores `# @endpoint` and `# @header` directives as valid GraphQL comments, with Query + Variables panes, live `__schema` introspection explorer, and `+ New GraphQL Query (.graphql)` in the tab bar `+` menu.
- **Repo Route Auto-Scanner & OpenAPI YAML/JSON Importer**:
  - Auto-discovers endpoints across **Next.js**, **Express/Fastify/Hono**, **FastAPI/Flask**, **Go**, **ASP.NET Core**, and **OpenAPI 3.x / Swagger 2.0 (YAML or JSON)** — export directly to a runnable `.http` file in 1 click.
  - Also imports **cURL** commands and **Postman v2.1** collections.
- **Worktree-Aware Environments, Encrypted Secrets & Automatic Cookie Jar**:
  - Automatically loads `.env`, `.env.local`, `.env.<stage>`, `http-client.env.json`, and `http-client.private.env.json` per Orca worktree.
  - Encrypted `secrets:own` tokens (`{{API_TOKEN}}`) auto-redacted from History and Agent briefs.
  - Automatic per-domain `Set-Cookie` / `Cookie` jar with built-in Cookie Manager.
- **Multi-Route Local Mock Server & Webhook Catcher (`127.0.0.1`)**:
  - One-click localhost server (`Mod+Shift+W`) with custom route rules (`method`, `/api/users/:id` params, `status`, simulated `delay ms`, `{{params.id}}` JSON templates) plus live incoming request/webhook inspector.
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
