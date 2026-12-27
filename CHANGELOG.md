# Changelog

All notable changes to API Studio for Orca are documented in this file.

## [2.0.0] - 2026-12-27

### Added
- **OpenAPI 2-Way URL Sync, Live Schema Validator & 1-Click Mock:** Fetch OpenAPI 3.0/3.1 or Swagger 2.0 specs over HTTP/HTTPS (`openapi.fetchUrl`, up to 2 MiB), perform idempotent 2-way sync into `.http` files while preserving manual `# @expect`/`# @set`/scripts/auth, validate live responses recursively (with `$ref` cycle and ReDoS pattern guards), auto-match workspace route handler files for **Fix Drift with Agent**, and spin up 1-click local mocks.
- **Ecosystem Importers, Reverse Exporters, 14-Lang Codegen & Schema Generators:** Added **Bruno** (`.bru` & JSON bundles) and **Hoppscotch** importers; secret-scrubbed reverse exporters for **OpenAPI 3.1**, **Postman v2.1**, and **HAR 1.2**; expanded codegen to **14 languages** (`cURL`, `fetch`, `Node.js`, `Axios`, `Python requests`, `Python httpx`, `Go`, `Rust`, `PHP`, `Ruby`, `C#`, `Java`, `HTTPie`, `PowerShell`); and 1-click **TypeScript Interface / Zod / JSON Schema (Draft 2020-12)** response generators.
- **Data-Driven, Dependency Chain & Workspace Suite Runners:** RFC 4180 CSV & JSON dataset runner (up to 500 rows), visual `# @set` / `env.set` request dependency graph with 1-click **Run Upstream Chain**, multi-file workspace `.http` suite runner (`http.sendFromFile` runtime variable chaining), **JUnit XML / Markdown / zero-`<script>` HTML** run report exporters, and **Benchmark Latency Histogram + Baseline Compare**.
- **Response Studio, Environment Matrix, `Mod+K` Palette, Workspace Tree, History Pro & Cookie Jar CRUD:** Upgraded Response Inspector with sandboxed HTML/SVG Preview (`sandbox=""` + restrictive CSP), sortable CSV/TSV/JSON Table, 16-byte Hex Dump, live zero-`eval` JSONPath filter, and `Ctrl+F` search; added accessible Environment Matrix with unresolved `{{var}}` detection; `Mod+K` Command Palette in editor and sidebar; WAI-ARIA Workspace Tree (`.http`, `.graphql`, `.proto`); History Pro (pinning, pinned-safe FIFO eviction, `Clear Unpinned`, 2-run diff, redacted Save `.http`); and full Cookie Jar CRUD (`cookies.set`, domain-scoped `cookies.clear`).
- **gRPC Studio Pro, GraphQL WS Subscriptions, MCP Studio & Local Recording Proxy (Milestone B):** Added gRPC Server Reflection (`v1`/`v1alpha`), all 4 streaming modes (Unary, Server, Client, Bidi), gRPC-Web binary & text transports, multi-file workspace `.proto` resolution + 7 built-in Google WKTs, TLS/Custom CA/mTLS; live `graphql-transport-ws` subscriptions + expanded `.graphql` `# @auth` schemes; full MCP Studio (tools/resources/prompts, 202 notifications, redacted smoke `.http` export); WebSocket subprotocol negotiation & SSE `Last-Event-ID`; and local HTTP/HTTPS `CONNECT` Recording Proxy with `508` loop detection and filtered `.http` export.
- **Enterprise Auth Suite, Gated VM Scripts & Telemetry (Milestone A):** Added AWS SigV4, HTTP Digest (RFC 7616), OAuth 1.0a, OAuth 2.0 Device Code (RFC 8628), JWT Builder/Decoder (`HS256/384/512`, `RS256`, `ES256`), `# @auth-default` inheritance, opt-in sandboxed `# @pre-script` / `# @post-script` (`allowScripts`), `# @path` parameters, `< ./file.bin` binary request bodies, TLS/certificate & redacted wire telemetry, and per-environment network overrides.

### Security & Hardening
- Hardened VM script runner with lexical `async`/`for await` rejection and frozen VM-realm `Promise`/`queueMicrotask` lockdown (zero Node `AsyncLocalStorage`/`PromiseHook` crashes inside `node:test`).
- Added ReDoS static pattern analyzer (`<100ms` guard) and `$ref` cycle/depth caps in OpenAPI response validator, prototype-key guards (`__proto__`/`constructor`/`prototype`) across CSV/JSON datasets, JSONPath, and `runtimeVars`, strict HTML/XML escaping + zero-`<script>` CSP in run reports, and zero-leak secret scrubbing across reverse exporters, history `.http` exports, and Recording Proxy snapshots.

## [1.2.0] - 2026-12-27

### Added
- **HAR 1.2 & Insomnia v4 Importers:** Convert browser DevTools `.har` recordings (auto-filtering static assets/preflights, stripping browser cookies & noise headers, extracting `@baseUrl`) and Insomnia v4 JSON/YAML exports (nested folders, environments, auth, bodies) directly into `.http` files.
- **Flow Control Directives (`# @sleep` & `# @retry`):** Abort-aware pre-request delays (`# @sleep 500ms` / `2s`) and automatic retries with backoff (`# @retry 3 500ms`, honoring `Retry-After` and `AbortSignal`), editable in the Tests tab and mirrored in exported CI `.mjs` scripts.
- **OAuth 2.0 Authorization Code + PKCE (`S256`):** One-click browser sign-in flow using `shell.openExternal`, one-shot `127.0.0.1` loopback callback listener, constant-time `state` verification (`crypto.timingSafeEqual`), automatic code exchange, worker-only token caching, and seamless refresh-token renewal.
- **Zero-Dependency gRPC / Protobuf Unary Inspector:** Pure TypeScript `.proto` parser + binary wire encoder/decoder (`int32`/`int64`/`sint32`/`sint64`/`bool`/`float`/`double`/`string`/`bytes`/`enum`/nested messages/`repeated`/packed/`map`/`oneof`) running over Node `http2` (`h2c` & TLS with custom CA/mTLS, bounded gzip decompression, and `grpc-status`/trailers display).

## [1.1.0] - 2026-12-27

### Added
- **Click-to-Assert & Click-to-Capture JSON:** Interactive JSON leaf selection in `.http` responses to insert `# @expect json ...`, `# @set ...`, or copy JSONPaths (including quoted bracket paths for keys with hyphens, dots, or spaces).
- **Collection Run Report & Batch Agent Handoff:** Structured pass/fail summary dialog after `Run All` with 1-click redacted **Fix Failed Requests with Agent**.
- **Resizable Split Panes:** Keyboard and pointer-capture accessible splitters with `localStorage` persistence and clamped responsive grid tracks.
- **Structured `# @expect` Builder:** Visual rule editor with live JSONPath `<datalist>` autocomplete.
- **GraphQL Studio Auth & Codegen:** Dedicated `Auth` tab persisted via `# @auth` directives (with 3-way conflict merge), shared with Schema Introspection, plus 6-language Codegen modal and click-to-copy JSONPath.
- **AI / LLM SSE Stream Reassembler:** Live TTFT, chunks/sec, and assembled output for OpenAI Chat Completions, OpenAI Responses API, Anthropic Messages, and Google Gemini (including `reasoning_content` / `thinking` deltas).
- **MCP Streamable HTTP Server Inspector:** `initialize`, `tools/list`, `resources/list`, and `tools/call` over JSON-RPC and multi-line `text/event-stream` responses with `Mcp-Session-Id` propagation.
- **Zero-Dependency CI Exporter:** Export `.http` suites + pinned Golden Contracts as runnable `node --test` `.mjs` scripts (supporting `raw`, `form`, `multipart`, OAuth 2.0, `# @set`, `# @expect`, `{{$hmac}}`, and secret scrubbing) + GitHub Actions workflow YAML.
- **OpenAPI → Local Mock Routes & Demo Mock Onboarding:** Generate live loopback mock routes from OpenAPI 3.x / Swagger 2.0 YAML or JSON, plus 1-click **Demo Mock** starter routes (`Env: demo`).
- **OAuth 2.0, Header/Cookie/Status Captures & Dynamic Helpers:** Worker-cached OAuth 2.0 (`client_credentials` and `refresh_token`), `# @set` captures for `header.<name>`, `cookie.<name>`, and `status`, plus `{{$base64}}`, `{{$env}}`, `{{$hmac}}`, and `{{$randomInt}}` with nested `{{...}}` support.
- **Proxy, Custom CA & mTLS Settings:** Outbound HTTP forward proxy and HTTPS `CONNECT` TLS tunneling, plus workspace-contained `customCaPath`, `clientCertPath`, and `clientKeyPath`.
- **Light Mode & Host Accent Bridge:** Full light + dark theme parity derived dynamically from Orca's live accent tokens, verified at 68/68 WCAG AA contrast pairs and 0 Impeccable detector hits.

### Security & Hardening
- Real `tls.connect` over HTTPS `CONNECT` tunnels with custom CA / SNI (including IPv6 bracket handling) and full abort/timeout socket cleanup.
- Dangling symlink & junction write protection (`lstatSync` segment scan + `O_NOFOLLOW`) in `safeWriteWorkspaceFile`.
- `skipTemplate` protection so MCP tool arguments and OAuth bodies never mutate literal `{{...}}` or dynamic helpers.
- Redacted & fenced agent handoff notes, interactive JSON depth/node caps, and rAF-throttled bounded LLM stream rendering.

## [1.0.0] - 2026-12-26

### Added
- Initial release of API Studio for Orca: visual `.http`/`.rest` and `.graphql` custom editors with 3-way conflict merge, Undo/Redo, 4 body modes, 6-language codegen, response inspector (timing waterfall, diff, golden contracts, p95 benchmark, binary preview), repo route auto-scanner, OpenAPI/Postman/cURL importers, worktree environments, encrypted secrets, RFC 6265 cookie jar, WebSocket/SSE tester, local webhook/mock server, and 1-click Agent handoff.
