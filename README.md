# API Studio for Orca

Zero-dependency TypeScript API studio built natively for **Orca** — visual `.http` / `.rest` & `.graphql` custom editors, AI/LLM SSE & MCP server inspection, OAuth 2.0 & Proxy/mTLS support, OpenAPI-to-Mock generation, CI contract test export, and one-click Orca Agent handoff in both dark and light themes.

![API Studio Cover](images/cover.png)

## Screenshots

| Dark Theme | Light Theme |
| --- | --- |
| ![API Studio Editor Dark](images/screenshot-dark.png) | ![API Studio Editor Light](images/screenshot-light.png) |
| ![GraphQL Studio Dark](images/screenshot-graphql-dark.png) | ![GraphQL Studio Light](images/screenshot-graphql-light.png) |

## What's Inside (v1.2.0)

### 1. Visual `.http` & `.rest` Custom Editor
Opens beside Orca's `Source` tab with lossless bidirectional sync, Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z`), resizable keyboard-accessible split panes, and 3-way conflict merge when coding agents edit the same `.http` file:
- **Multi-Request Collection Runner & Report**: Sequential `Run All` across `###` blocks with isolated per-request response/benchmark state, mid-flight `Cancel`, a structured **Collection Run Report** dialog (pass/fail summary, status & latency per request, assertion failures), and 1-click **Fix Failed Requests with Agent**.
- **Click-to-Assert & Click-to-Capture JSON**: Click any JSON leaf value in the response viewer to inspect its exact JSONPath and immediately insert `# @expect json <path> == <value>`, `# @set <var> = <path>`, or copy the path.
- **Structured `# @expect` Rule Builder**: Build `status`, `time`, `header`, `json`, and `contains` assertions with JSONPath `<datalist>` autocomplete populated from the live response.
- **4 Lossless Body Modes**: `Raw / JSON` (with formatter), `Form` (`application/x-www-form-urlencoded`), `Multipart` (`multipart/form-data` with text + `< ./file` workspace uploads), and `GraphQL` (Query + Variables + Schema Introspection).
- **Auth Helpers & OAuth 2.0 (incl. PKCE):** `Bearer`, `Basic`, `API Key` (header/query), and **OAuth 2.0** (`client_credentials`, `refresh_token`, and browser **Authorization Code + PKCE (`S256`)** via one-shot `127.0.0.1` loopback callback with constant-time `state` verification) with worker-side token caching and auto-refresh.
- **Flow Control (`# @sleep` & `# @retry`):** Add pre-request delays (`# @sleep 500ms`) and automatic retry with backoff (`# @retry 3 500ms`, honoring `Retry-After` and `AbortSignal`), persisted in `.http` and mirrored in exported CI `.mjs` suites.
- **Zero-Dependency CI Export**: Export any `.http` suite + pinned Golden Contracts as a standalone `node --test api-studio.test.mjs` script (with secrets stripped to `process.env`) and a matching GitHub Actions YAML workflow.
- **6-Language Codegen**: Copy any request as `cURL`, `JS/TS fetch`, `Axios`, `Python requests`, `Go net/http`, or `PowerShell Invoke-RestMethod`.
- **Deep Response Inspector**: Syntax-highlighted Pretty/Raw JSON, inline search, inline **Image Preview** & **Binary File Download**, actionable network error diagnostics (`ECONNREFUSED`, DNS, TLS, timeout), **DNS/TCP/TLS/TTFB/Download Timing Waterfall**, **Response Diff**, **Golden Contract Diff** (flags breaking field removals/type changes/status regressions), and **Mini Load Benchmark** (`p50/p95/p99`, `req/s`, concurrency `1..10`).

### 2. Dedicated `.graphql` & `.gql` Custom Editor (`GraphQL Studio`)
- Losslessly persists `# @endpoint`, `# @auth` (`bearer`, `basic`, `apikey`), `# @header`, `# @header-disabled`, and `# @variables` directives as valid GraphQL comments with 3-way conflict merge.
- Full **Auth** tab (shared by query execution and schema introspection), **6-language Codegen** modal, interactive **Schema Explorer** (Queries, Mutations, Object/Input/Enum Types), Click-to-Copy JSONPath, Response Diff, and Golden Contract Diff.

### 3. Orca-Native Sidebar Studio (`Files`, `History`, `Streams`, `Mock`, `Import & Env`)
- **AI / LLM SSE Stream Reassembler**: Automatically detects streamed deltas from **OpenAI Chat Completions**, **OpenAI Responses API**, **Anthropic Messages**, and **Google Gemini**, reporting **TTFT**, chunk count, `chunks/s`, live assembled text, and 1-click **Copy Text**.
- **MCP Streamable HTTP Server Inspector**: Connect to any Model Context Protocol HTTP server (`initialize` → `tools/list` + `resources/list` with automatic `Mcp-Session-Id` propagation, both JSON-RPC and SSE `text/event-stream` responses), generate sample argument JSON from tool schemas, and run `tools/call` live.
- **Zero-Dependency gRPC / Protobuf Unary Inspector**: Paste any `.proto` schema (proto2/proto3 messages, nested types, enums, `repeated`, `map<K,V>`, `oneof`), pick any unary RPC, edit JSON payloads, send over native Node `http2` (`h2c` or TLS with custom CA/mTLS), and inspect decoded JSON responses, `grpc-status`, and trailers.
- **OpenAPI → Local Mock Routes & 1-Click Demo Mock**: Generate live `127.0.0.1` mock routes (`:param` path matching, `{{params.id}}` echo, 2xx schema samples, configurable delay) directly from OpenAPI 3.x / Swagger 2.0 YAML or JSON, or click **Demo Mock** for instant starter routes alongside the built-in **Webhook Catcher** (`Mod+Shift+W`) with 1-click **Replay Hit**.
- **Repo Route Auto-Scanner & 5-Format Importers**: Auto-discovers endpoints across **Next.js**, **Express/Fastify/Hono**, **FastAPI/Flask**, **Go**, **ASP.NET Core**, and **OpenAPI 3.x / Swagger 2.0**, plus imports **cURL**, **Postman v2.1**, **HAR 1.2 (DevTools)** (auto-stripping static assets & cookies), and **Insomnia v4 (JSON/YAML)**.
- **Worktree-Aware Environments, Encrypted Secrets & Cookie Jar**: Auto-loads `.env`, `.env.local`, `.env.<stage>`, `http-client.env.json` (`$shared` inheritance), and `http-client.private.env.json` per worktree, plus Custom Environments CRUD, OS-keyring encrypted `secrets:own` tokens (auto-redacted from History and Agent briefs), and an RFC 6265 domain Cookie Jar.

## `.http` & `.graphql` Directives Reference

| Directive | Example | Description |
| --- | --- | --- |
| `@var = value` | `@baseUrl = http://localhost:3000` | File-level variable (`.http`) |
| `# @expect` | `# @expect status 200` / `# @expect json $.data.id exists` | Inline assertion (`status`, `time`, `header`, `json`, `contains`) |
| `# @set` | `# @set token = $.access_token` | Capture response JSONPath, `header.<name>`, `cookie.<name>`, or `status` into runtime variables |
| `# @sleep` | `# @sleep 500ms` / `# @sleep 2s` | Delay before sending a request (abort-aware; max `60s`) |
| `# @retry` | `# @retry 3 500ms` | Retry on network error, HTTP `429`/`5xx`, or failed assertions with backoff (`0..10` retries) |
| `# @auth` | `# @auth oauth2 {"tokenUrl":"...","grantType":"client_credentials","clientId":"...","clientSecret":"{{SEC}}"}` | Structured auth helper (`.http` supports `apikey` & `oauth2` incl. `authorization_code` PKCE; `.graphql` supports `bearer`, `basic`, `apikey`) |
| `# @endpoint` | `# @endpoint http://localhost:4000/graphql` | Target GraphQL endpoint (`.graphql`) |
| `# @variables` | `# @variables {"id":"42"}` | Persisted GraphQL variables JSON (`.graphql`) |

## Dynamic Template Helpers

| Helper | Output |
| --- | --- |
| `{{$guid}}` / `{{$uuid}}` | Random RFC 4122 v4 UUID |
| `{{$timestamp}}` | Current Unix epoch seconds |
| `{{$isoTimestamp}}` | Current ISO-8601 UTC timestamp |
| `{{$randomInt 10 99}}` | Random integer in `[min, max]` |
| `{{$base64 user:pass}}` | UTF-8 Base64 encoding |
| `{{$env STAGE}}` | Explicit variable lookup from active environment/secrets |
| `{{$hmac sha256 SECRET payload}}` | Hex HMAC (`sha256`, `sha512`, or `sha1`; resolves `SECRET` from active variables/secrets) |

## Network Settings (Proxy, Custom CA & mTLS)

Configure optional outbound networking in Orca plugin settings (`orca-plugin.json`):
- `proxyUrl` — HTTP or HTTPS proxy URL (supports `http://user:pass@host:port`; uses `CONNECT` tunneling for HTTPS targets).
- `customCaPath` — Workspace-relative PEM path for internal Certificate Authorities.
- `clientCertPath` / `clientKeyPath` — Workspace-relative PEM paths for mutual TLS (mTLS). All PEM paths are strictly verified via `fs.realpathSync` to stay inside the active workspace.

## Development & Verification

```sh
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin dev watch .
```
