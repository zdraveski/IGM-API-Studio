# API Studio for Orca

Visual `.http` / `.rest` custom editor and full-featured sidebar API studio built natively for Orca.

## Features

- **Visual `.http` & `.rest` Custom Editor** (opens right beside `Source` with bidirectional sync and 3-way conflict merge when coding agents edit the same file):
  - Multi-request `###` rail with **Run All** sequential collection runner, `# @set var = $.json.path` response variable chaining, file-level `@vars`, method/URL bar, two-way Query Params table, Headers, Auth helpers (Bearer, Basic, API Key), JSON body formatter, and inline `# @expect` assertions (`status`, `time`, `header`, `json`, `contains`).
  - **GraphQL Mode & Schema Explorer**: Switch the Body tab to `GraphQL` for dedicated Query + Variables editors and 1-click live `__schema` introspection with clickable Query/Mutation templates.
  - **Response Inspector**: Syntax-highlighted Pretty/Raw JSON, inline response line filter, Copy, Save As, Headers & Redirect chain, **DNS/TCP/TLS/TTFB/Download Timing Waterfall**, Assertion results, and **Response Diff** against any previous run.
  - **`+ New HTTP Request (.http)`** built right into Orca's tab bar `+` menu.
- **Worktree-Aware Environments & Encrypted Secrets**:
  - Automatically detects `.env`, `.env.local`, `.env.<stage>`, `http-client.env.json`, and `http-client.private.env.json` whenever you switch Orca worktrees.
  - Store sensitive tokens in Orca's OS keyring (`secrets:own`) and reference them as `{{API_TOKEN}}`.
  - Automatic secret redaction for `Authorization`, `Cookie`, API keys, and sensitive JSON fields in History and Agent handoffs.
- **WebSocket & SSE Live Stream Tester**:
  - Connect to `ws://`, `wss://`, or Server-Sent Events (`text/event-stream`) from the Node worker with zero browser CORS restrictions and send/inspect live frames.
- **Local Webhook Catcher (`127.0.0.1`)**:
  - One-click localhost HTTP server (`Mod+Shift+W`) with customizable mock reply status/body to capture Stripe, GitHub, or local callback webhooks live.
- **Importers**:
  - Convert **cURL**, **Postman Collection v2.1 JSON**, or **OpenAPI 3.x / Swagger 2.0 JSON** directly into clean `.http` files in your workspace.
- **One-Click Orca Agent Handoff**:
  - **Debug with Agent**, **Gen TS + Zod**, or **Write Tests** from any live response — launches your preferred coding agent with a secret-redacted brief.

## Development & Verification

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev watch .
```
