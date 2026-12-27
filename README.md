# API Studio for Orca

Zero-dependency TypeScript API studio built natively for **Orca** — visual `.http` / `.rest` & `.graphql` custom editors, OpenAPI 2-way URL sync & live schema validation, gRPC 4-mode streaming/reflection/gRPC-Web, GraphQL WebSocket subscriptions, MCP Studio, local Recording Proxy, Data/Chain/Workspace runners, Response Studio, 14-language codegen, and one-click Orca Agent handoff in dark and light themes.

![API Studio Cover](images/cover.png)

## Screenshots

| Dark Theme | Light Theme |
| --- | --- |
| ![API Studio Editor Dark](images/screenshot-dark.png) | ![API Studio Editor Light](images/screenshot-light.png) |
| ![GraphQL Studio Dark](images/screenshot-graphql-dark.png) | ![GraphQL Studio Light](images/screenshot-graphql-light.png) |

## What's Inside (v2.0.0)

### 1. Visual `.http` & `.rest` Custom Editor
Opens beside Orca's `Source` tab with lossless bidirectional sync, Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z`), resizable keyboard-accessible split panes, `Mod+K` Command Palette, and 3-way conflict merge when coding agents edit the same `.http` file:
- **Response Studio**: `Pretty | Raw | Preview | Table | Hex` modes with strictly sandboxed HTML/SVG iframe preview (`sandbox=""` + `default-src 'none'` CSP), sortable CSV/TSV/JSON array tables, 16-byte Hex Dump, live zero-`eval` JSONPath filter, `Ctrl+F` match search, binary download, Click-to-Assert/Capture JSON, and 1-click **TypeScript Interface / Zod / JSON Schema (Draft 2020-12)** generators.
- **OpenAPI 2-Way URL Sync & Live Schema Validator**: Fetch OpenAPI 3.0/3.1 or Swagger 2.0 JSON/YAML from a URL (up to 2 MiB) or paste directly, perform idempotent 2-way sync into `.http` while preserving manual `# @expect`/`# @set`/scripts/auth, validate live responses with `$ref` cycle & ReDoS guards, and click **Fix Drift with Agent** (auto-matching the handler source file).
- **Data-Driven, Dependency Chain & Workspace Suite Runners**: Run CSV/JSON datasets (RFC 4180, up to 500 rows), visualize `# @set` / `env.set` dependency graphs with 1-click **Run Upstream Chain**, run multi-file workspace `.http` suites with intra-file runtime chaining, and export secret-redacted **JUnit XML**, **Markdown**, and zero-`<script>` **HTML** reports.
- **Environment Matrix & Unresolved Variable Guard**: Inspect all environments side-by-side in an accessible `role="grid"` matrix, highlight unresolved `{{var}}` references across the document, mask encrypted secrets, and edit custom environments inline.
- **Full Auth Suite & File-Level Inheritance**: `Bearer`, `Basic`, `API Key`, **OAuth 2.0** (`client_credentials`, `refresh_token`, browser **PKCE `S256`**, and **Device Authorization RFC 8628**), **AWS SigV4**, **HTTP Digest (RFC 7616)**, **OAuth 1.0a**, **JWT Builder/Decoder** (`HS256/384/512`, `RS256`, `ES256`), and `# @auth-default` inheritance.
- **Gated Sandboxed Scripts, Path Params, Binary Body & Wire Telemetry**: Opt-in (`allowScripts: false` by default) synchronous Node `vm` `# @pre-script` / `# @post-script` blocks with `env`/`req`/`res`/`assert`/`crypto` and async/Promise lockdown, `:param` / `{param}` `# @path` editors, `< ./file.bin` raw binary uploads, TLS/certificate & redacted wire inspector, flow control (`# @sleep` / `# @retry`), Golden Contract Diff, and **Benchmark Latency Histogram + Baseline Compare**.
- **14-Language Codegen & Secret-Scrubbed Reverse Exporters**: Copy snippets in `cURL`, `JS fetch`, `Node.js fetch`, `Axios`, `Python requests`, `Python httpx`, `Go`, `Rust reqwest`, `PHP cURL`, `Ruby Net::HTTP`, `C# HttpClient`, `Java HttpClient`, `HTTPie`, and `PowerShell`; export collections to **OpenAPI 3.1**, **Postman v2.1**, **HAR 1.2**, and standalone `node --test` CI `.mjs` + GitHub Actions YAML with literal secrets automatically scrubbed.

### 2. Dedicated `.graphql` & `.gql` Custom Editor (`GraphQL Studio`)
- Losslessly persists `# @endpoint`, `# @auth` (all schemes: `bearer`, `basic`, `apikey`, `oauth2`, `aws-sigv4`, `digest`, `oauth1`), `# @header`, `# @header-disabled`, and `# @variables` with 3-way conflict merge.
- Live **`graphql-transport-ws` Subscriptions** (`connection_init`, `ping`/`pong`, `next`/`complete`, `connectionParams`, event log), upgraded **Schema Explorer** (`Queries`, `Mutations`, `Subscriptions`, `Types`), 14-language Codegen, Click-to-Copy JSONPath, Response Diff, and Golden Contract Diff.

### 3. Orca-Native Sidebar Studio (`Files`, `History`, `Streams`, `Mock`, `Import & Env`)
- **Workspace Tree & `Mod+K` Command Palette**: Accessible WAI-ARIA tree across `.http`/`.rest` requests (with inline Send), `.graphql`/`.gql` named operations, and `.proto` schemas, plus `Ctrl/Cmd+K` quick jump.
- **History Pro & Cookie Jar CRUD**: Search + Method/Status/Latency/Pinned filters, pinned-safe FIFO retention, `Clear Unpinned`, 2-run side-by-side Diff, secret-redacted **Save `.http`**, and full domain-grouped Cookie Jar Add/Edit/Delete/Clear-Domain CRUD.
- **gRPC Studio**: Zero-dependency `.proto` parser + binary wire codec with **Server Reflection (`v1`/`v1alpha`)**, all **4 streaming modes** (Unary, Server, Client, Bidi), **gRPC-Web** (`application/grpc-web` & `grpc-web-text`), multi-file workspace `.proto` imports + 7 built-in Google WKTs, and custom CA / mTLS TLS.
- **MCP Studio, Local Recording Proxy & Streams**: Full Model Context Protocol inspector (`tools`, `resources`, `prompts`, 202 notifications, redacted smoke `.http` export), local HTTP/HTTPS `CONNECT` **Recording Proxy** (with `508` loop protection, secret scrubbing, and filtered `.http` export), **AI/LLM SSE Stream Reassembler** (OpenAI, Anthropic, Gemini), WebSocket subprotocol negotiation, and SSE `Last-Event-ID` resume.
- **7-Format Importers & 1-Click OpenAPI Mock**: Import **cURL**, **Postman v2.1**, **OpenAPI 3.x / Swagger 2.0** (file, paste, or live **Fetch OpenAPI URL** → `.http` suite + 1-click Mock routes), **HAR 1.2**, **Insomnia v4**, **Bruno (`.bru` & JSON bundles)**, and **Hoppscotch**, alongside repo route auto-scanning and the built-in Webhook Catcher (`Mod+Shift+W`).

## `.http` & `.graphql` Directives Reference

| Directive | Example | Description |
| --- | --- | --- |
| `@var = value` | `@baseUrl = http://localhost:3000` | File-level variable (`.http`) |
| `# @auth-default` | `# @auth-default bearer {{API_TOKEN}}` | File-level inherited auth for requests without `# @auth` (`.http`) |
| `# @auth` | `# @auth aws-sigv4 {"accessKeyId":"{{AK}}","secretAccessKey":"{{SK}}","region":"us-east-1","service":"s3"}` | Request auth (`bearer`, `basic`, `apikey`, `oauth2`, `aws-sigv4`, `digest`, `oauth1`, `none`) |
| `# @path` | `# @path id = 42` | Path parameter binding for `:id` / `{id}` segments |
| `# @expect` | `# @expect status 200` / `# @expect json $.data.id exists` | Inline assertion (`status`, `time`, `header`, `json`, `contains`) |
| `# @set` | `# @set token = $.access_token` | Capture JSONPath, `header.<name>`, `cookie.<name>`, or `status` into runtime variables |
| `# @pre-script` / `# @post-script` | `# @pre-script` … `# @end-script` | Gated sandboxed synchronous JS script (`allowScripts` setting) |
| `# @sleep` / `# @retry` | `# @sleep 500ms` / `# @retry 3 500ms` | Abort-aware delay and backoff retry (`0..10` retries, honors `Retry-After`) |
| `< ./file.bin` | `< ./payload.bin` | Workspace-contained raw binary request body |
| `# @endpoint` / `# @variables` | `# @endpoint http://localhost:4000/graphql` | Persisted GraphQL endpoint & JSON variables (`.graphql`) |

## Dynamic Template Helpers

| Helper | Output |
| --- | --- |
| `{{$guid}}` / `{{$uuid}}` | Random RFC 4122 v4 UUID |
| `{{$timestamp}}` / `{{$isoTimestamp}}` | Unix epoch seconds / ISO-8601 UTC timestamp |
| `{{$randomInt 10 99}}` | Random integer in `[min, max]` |
| `{{$base64 user:pass}}` | UTF-8 Base64 encoding |
| `{{$env STAGE}}` | Explicit variable lookup from active environment/secrets |
| `{{$sha256 payload}}` | Hex SHA-256 digest |
| `{{$hmac sha256 SECRET payload}}` | Hex HMAC (`sha256`, `sha512`, `sha1`) resolving `SECRET` from active variables/secrets |
| `{{$jwt HS256 SECRET {"sub":"1"}}}` | Signed JWT (`HS256`/`HS384`/`HS512`/`RS256`/`ES256`) |

## Network & Security Settings

Configure optional settings in Orca plugin settings (`orca-plugin.json`) or per-environment overrides:
- `proxyUrl`, `customCaPath`, `clientCertPath`, `clientKeyPath` — Outbound HTTP/HTTPS `CONNECT` proxy, custom CA, and mutual TLS (PEM paths are strictly verified via `fs.realpathSync` to stay inside the active workspace).
- `allowScripts` — Disabled (`false`) by default so untrusted repositories cannot execute `# @pre-script` / `# @post-script` blocks without explicit opt-in.

## Development & Verification

```sh
node scripts/ci-check.mjs
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin dev watch .
```
