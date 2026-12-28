<div align="center">

![API Studio — Git-Native API Workbench for Orca](./images/cover.png)

# API Studio for Orca

**Git-native, zero-dependency API workbench built directly inside Orca.**<br />
Visual `.http` & `.graphql` editors, gRPC & MCP studios, local Recording Proxy, OpenAPI 2-way sync, CI test export, and secret-redacted AI Agent handoff — with zero cloud lock-in.

[![Version 2.0.2](https://img.shields.io/badge/version-2.0.2-0ea5e9?style=flat-square)](./CHANGELOG.md)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime%20deps-0%20npm%20packages-10b981?style=flat-square)](#why-api-studio)
[![Strict TypeScript](https://img.shields.io/badge/TypeScript-strict%20(0%20errors)-3178c6?style=flat-square)](#development--testing)
[![CI 3-OS](https://github.com/zdraveski/IGM-API-Studio/actions/workflows/ci.yml/badge.svg)](https://github.com/zdraveski/IGM-API-Studio/actions/workflows/ci.yml)
[![Orca Plugin](https://img.shields.io/badge/Orca%20Plugin-%3E%3D1.4.291-6366f1?style=flat-square)](https://www.onorca.dev/plugins/zdraveski/IGM-API-Studio)
[![Live Showcase](https://img.shields.io/badge/Live%20Showcase-GitHub%20Pages-ff8a00?style=flat-square)](https://zdraveski.github.io/IGM-API-Studio/)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](./orca-plugin.json)

**[Explore the live interactive GitHub Page &rarr;](https://zdraveski.github.io/IGM-API-Studio/)** — run API Studio's real `.http` 3-way merge, 14-language codegen, Protobuf wire codec, dependency DAG, and secret-redacted AI agent handoff live in your browser.

</div>

---

## Visual Tour

### HTTP Studio, Interactive JSON Tree & OAuth 2.0 TTL (Dark & Light)

| Dark Theme | Light Theme |
| :---: | :---: |
| ![HTTP Studio Dark](./images/screenshot-dark.png)<br />*Unified Request Capsule, live variable chips, collapsible **JSON Tree** with color swatches & path actions, inline `42 ms` timing mini-bar & protocol-emblem sidebar* | ![HTTP Studio Light](./images/screenshot-light.png)<br />*Light-theme visual `.http` editor with **OAuth 2.0 Client Credentials** cached token TTL progress bar (`48m left`), `200 OK` JSON, timing mini-bar & `3/3` tests* |

### GraphQL Studio & Live Schema Explorer (Dark & Light)

| Dark Theme | Light Theme |
| :---: | :---: |
| ![GraphQL Studio Dark](./images/screenshot-graphql-dark.png)<br />*Dedicated `.graphql` editor with icon tabs, Split-Pane toggle, populated `Schema (7)` with **clickable type jump chips**, and `200 OK` JSON with timing mini-bar* | ![GraphQL Studio Light](./images/screenshot-graphql-light.png)<br />*Light-theme `.graphql` editor with `OrderUpdated` subscription, JSON variables & live `Subscriptions (3)` (`graphql-transport-ws`) feed with direction badges* |

### v2.0.1 Protocol Suite, Visual Analytics & Guide Hub

| gRPC Studio, MCP Form Studio & Recording Proxy | Benchmarks, Chain DAG, TLS 1.3 & 5-Tab Guide Hub |
| :---: | :---: |
| ![gRPC Studio, MCP Form Studio and Recording Proxy](./images/screenshot-grpc-mcp-dark.png)<br />*gRPC Studio (`Bidi ⇄` streaming, `→ OUT` / `← IN` / `◆ HDR` direction arrows & Reflection v1), MCP JSON-Schema forms (`15 ms`), and Recording Proxy **latency spark-bars*** | ![Benchmark Histogram, Dependency DAG, TLS 1.3 Timeline and Guide Hub](./images/screenshot-tools-dark.png)<br />*Benchmark Latency Histogram & Sparkline (`P50`/`P95`/`P99` pins), **Dependency Chain DAG & Pass-Rate Donut**, TLS 1.3 Validity Timeline Bar & **5-Tab Guide Hub*** |

---

## Why API Studio?

| Capability | API Studio for Orca | Standalone Cloud / Electron Clients |
| --- | --- | --- |
| **Source of Truth** | Plain-text `.http`, `.rest`, and `.graphql` files committed in Git with 3-way conflict-free merge alongside coding agents | Proprietary cloud sync, paid team workspaces, or opaque JSON exports |
| **Runtime Footprint** | **0 external npm dependencies**; runs natively inside Orca's worker and isolated UI frames | Separate Electron runtime consuming hundreds of MB of RAM |
| **Protocol Coverage** | HTTP/REST, GraphQL + WS Subscriptions, gRPC (HTTP/2 & gRPC-Web + Reflection), MCP Streamable HTTP, WebSocket/SSE/LLM streams, local Recording Proxy & Mock Server | Fragmented across add-ons, paid tiers, or external proxies |
| **AI Agent Handoff** | 1-click handoff to Claude Code, Codex, Gemini CLI, Antigravity, or OpenCode (`Debug`, `Generate Types`, `Write Tests`, `Explain`, `Contract Regression`, `Perf`, `Fix OpenAPI Drift`) with automatic secret redaction | Manual copy-paste with risk of leaking tokens or headers |
| **Secrets & Privacy** | Orca OS Keyring (`secrets:own`), **offline-first**, zero telemetry, end-to-end secret scrubbing across history, exports, briefs, and default-ON codegen masking | Cloud account required; secrets often persisted in cloud state |
| **CI/CD Portability** | 1-click zero-dependency `node --test` `.mjs` + GitHub Actions YAML, plus JUnit XML, Markdown, and zero-`<script>` HTML reports | Vendor CLI runners and paid CI integrations |

---

## Complete Feature Matrix

### 1. Visual `.http` & `.rest` Editor & UI Craft
- **Unified Request Capsule & `PROD` Safety Guard:** Streamlined method picker, `HTTPS` lock badge, URL bar, and **Send Split-Button** (`Send`, `Benchmark 10×`, `Run All`, `Copy as cURL`), paired with semantic environment tone dots (`dev` / `staging` / `prod`), **Live Variable Inspector Chips** (click any chip to jump straight to that variable in the Environment Matrix), and a live-mutation `PROD` safety guard.
- **Lossless Bidirectional Sync & 3-Way Merge:** Opens beside Orca's `Source` tab, preserving formatting, comments, and directives while merging concurrent edits when coding agents update the same `.http` file.
- **Structured Authoring:** File-level `@var = value` and `# @auth-default` inheritance, `# @path` editors for `:param` / `{param}` segments, structured `# @expect` rule builder + click-to-assert/capture JSON leaves, `# @set` runtime captures (`$.path`, `header.<name>`, `cookie.<name>`, `status`), flow control (`# @sleep`, `# @retry` with backoff and `Retry-After`), and workspace-contained `< ./file.bin` raw binary uploads.
- **Gated Sandboxed Scripts:** Opt-in (`allowScripts: false` by default) synchronous Node `vm` `# @pre-script` and `# @post-script` blocks exposing `env`, `req`, `res`, `assert`, `crypto`, and redacted `console` with full async/Promise and code-generation lockdown.
- **Ergonomic Split Workspace & Icon Craft:** 88 crisp 16×16 SVG icons + inline `{ ⚡ • }` Brand Mark, 6 duotone vector empty states, Undo/Redo (`Mod+Z` / `Mod+Shift+Z`), keyboard- and pointer-resizable split panes with 1-click **Horizontal / Vertical / Focus-Response** layout toggles, and full Dark & Light themes derived dynamically from Orca's live host accent tokens.

### 2. Enterprise Auth Suite (9 Auth & Signing Workflows)
- **Standard Schemes:** `Bearer`, `Basic`, and `API Key` (header or query string).
- **OAuth 2.0 (4 Grant Flows + TTL Meter):** `client_credentials`, `refresh_token`, browser `Authorization Code + PKCE (S256)` via one-shot `127.0.0.1` loopback callback with constant-time `state` verification, and `Device Authorization (RFC 8628)` — all with worker-only token caching, live **OAuth TTL Progress Bar**, SHA-256 secret-keyed invalidation, and single-flight request deduplication.
- **Cryptographic Request Signers:** **AWS SigV4** (S3 single-encode & non-S3 double-encode, `UNSIGNED-PAYLOAD`, session tokens), **HTTP Digest (RFC 7616)** (`SHA-256` & `MD5`, `auth` / `auth-int`, stale-nonce retry), and **OAuth 1.0a (RFC 5849)** (`HMAC-SHA1` & `HMAC-SHA256`).
- **Auto-Detected Visual 3-Part JWT Anatomy & Signer:** Sign and inspect JWTs (`HS256`, `HS384`, `HS512`, `RS256`, `ES256` IEEE P1363; `alg: "none"` rejected) with automatic response/auth JWT detection, a color-coded **Header · Payload · Signature** ribbon, expiry countdown, and claim pills.
- **Inheritance:** Set `# @auth-default` once at the top of a `.http` file and opt individual requests out with `# @auth none`.

### 3. GraphQL Studio (`.graphql` & `.gql`)
- **Live Schema Explorer with Clickable Type Jump Chips:** Introspects `__schema` using the active endpoint, headers, and auth; browses `Queries`, `Mutations`, `Subscriptions`, and `Types` with color-coded clickable return-type jump chips and one-click field/operation insertion.
- **WebSocket Subscriptions:** Native `graphql-transport-ws` client supporting `connection_init`, `connectionParams`, `ping`/`pong`, live event stream inspection with direction badges, and clean teardown.
- **Full Persistence & Parity:** Losslessly persists `# @endpoint`, `# @auth` (all auth schemes), `# @header`, `# @header-disabled`, and `# @variables` with 3-way conflict merge, Split-Pane layout toggle, 14-language Codegen, Interactive JSON Tree, response diff, click-to-copy JSONPath, and Golden Contract Diff.

### 4. gRPC Studio
- **Zero-Dependency Protobuf & Wire Codec:** Pure TypeScript `.proto` parser and binary encoder/decoder supporting scalar types, nested messages, enums, `repeated`/packed fields, `map`, and `oneof`.
- **4 Streaming Modes & Dual Transports:** Unary, Server Streaming, Client Streaming, and Bidirectional Streaming (`Bidi ⇄` badge + `→ OUT` / `← IN` / `◆ HDR` frame direction arrows) over native Node `http2` (`h2c` and TLS with custom CA / mTLS) plus **gRPC-Web** (`application/grpc-web` and `application/grpc-web-text`).
- **Server Reflection & Workspace Imports:** Live `grpc.reflection.v1` / `v1alpha` service discovery, multi-file workspace `.proto` resolution, and 7 built-in Google Well-Known Types (`Timestamp`, `Duration`, `Empty`, `Struct`, `Wrappers`, `FieldMask`, `Any`).

### 5. MCP Studio
- **Streamable HTTP JSON-RPC 2.0 Inspector:** `initialize`, `Mcp-Session-Id` propagation, multi-line `text/event-stream` response parsing, latency pills, and HTTP `202` notification support.
- **Auto-Generated JSON-Schema Forms:** Discovers server `tools`, `resources`, and `prompts` behind icon-enriched tabs, renders typed input forms directly from each tool's JSON Schema (with ReDoS-safe pattern checks), and exports a secret-redacted `.http` smoke suite in one click.

### 6. Local Recording Proxy, Webhook Catcher & Mock Server
- **Local Recording Proxy:** Loopback HTTP + HTTPS `CONNECT` metadata proxy (MITM-free tunnel recording without installing root certificates), RFC 6761 `*.localhost` & loopback `508 Loop Detected` protection, relative latency spark-bars, static-asset filtering, automatic secret scrubbing, and one-click `.http` export.
- **Webhook Catcher, Mock Server & 1-Click Live Sandbox:** Built-in `127.0.0.1` webhook catcher (`Mod+Shift+W`), dynamic mock rules with 1-click OpenAPI-to-Mock generation, instant **Demo Mock** starter (`Env: demo`), and a **1-Click Live Multi-Protocol Sandbox** inside the 5-Tab Guide Hub that scaffolds runnable `.http`, `.graphql`, `.proto`, and `openapi.yaml` workspace files.

### 7. OpenAPI 3.1 2-Way Sync, Schema Validator & Type Generators
- **Idempotent 2-Way Sync:** Fetch OpenAPI 3.0/3.1 or Swagger 2.0 JSON/YAML from a live URL (up to 2 MiB) or paste directly, sync endpoints into `.http` files while preserving manual `# @expect`, `# @set`, scripts, and `# @auth` / `# @auth-default` directives.
- **Live Response Schema Validator:** Recursively validates responses against OpenAPI schemas (with `$ref` cycle, depth, and ReDoS pattern guards) and offers 1-click **Fix Drift with Agent** matched to the workspace route handler (supporting Express, Fastify, Hono, NestJS, Next.js App/Pages Router including monorepo `apps/*`/`packages/*`, FastAPI, and Go).
- **1-Click Type & Schema Generators:** Generate strict **TypeScript Interfaces**, **Zod Schemas**, or **JSON Schema (Draft 2020-12)** directly from any live JSON response.

### 8. Data-Driven Runner, Dependency Chain DAG, Benchmarks & Reports
- **CSV / JSON Dataset Runner:** Run RFC 4180 CSV or JSON arrays (up to 500 rows) with per-row variable injection, **Pass-Rate Donut SVG**, latency spark-bars, and pass/fail summaries.
- **Dependency Chain DAG & Multi-File Suites:** Visualize `# @set` / `env.set` dependencies across requests as an inline **Dependency Chain DAG SVG** with 1-click **Run Upstream Chain**, or run multi-file workspace `.http` suites with runtime variable propagation.
- **Visual Benchmarks & Contract Testing:** Run latency benchmarks with an inline SVG **Latency Histogram (`P50`/`P95`/`P99` pins) + Run-by-Run Sparkline** + baseline regression deltas, pin Golden Contract snapshots to detect breaking response diffs, and export secret-redacted **JUnit XML**, **Markdown**, and zero-`<script>` **HTML** reports.

### 9. 14-Language Codegen, CI Exporter, 7 Importers & 3 Reverse Exporters
- **14 Codegen Targets (default-ON Secret Masking):** `cURL`, `JavaScript (fetch)`, `Node.js (fetch)`, `JavaScript (Axios)`, `Python (requests)`, `Python (httpx)`, `Go (net/http)`, `Rust (reqwest)`, `PHP (cURL)`, `Ruby (Net::HTTP)`, `C# (HttpClient)`, `Java (HttpClient)`, `HTTPie`, and `PowerShell`.
- **Standalone Zero-Dep CI Exporter:** Exports `.http` collections and pinned Golden Contracts into runnable `node --test` `.mjs` suites (supporting raw/form/multipart bodies, OAuth 2.0, Digest `auth-int`, `# @set`, `# @expect`, `# @sleep`/`# @retry`, and `{{$hmac}}`) plus GitHub Actions workflow YAML with literal secrets scrubbed to `process.env`.
- **7 Ecosystem Importers:** `cURL`, `OpenAPI 3.x / Swagger 2.0`, `Postman v2.1`, `Insomnia v4`, `Bruno (.bru & JSON)`, `Hoppscotch`, and `HAR 1.2`.
- **3 Secret-Scrubbed Reverse Exporters:** `OpenAPI 3.1`, `Postman v2.1`, and `HAR 1.2`.

### 10. Response Studio, Streams, Guide Hub & Orca Integration
- **Response Studio & Interactive JSON Tree:** Switch between `Pretty`, **`Tree`** (collapsible JSON explorer with filter, safe CSS color swatches, relative dates, clickable URLs, and 1-click Copy Path / `+ Set` / `+ Expect`), `Raw`, `Preview` (sandboxed `<iframe sandbox="">` HTML/SVG preview), `Table` (sortable CSV/TSV/JSON arrays), and `Hex` (16-byte binary dump), with zero-`eval` JSONPath filtering, `Ctrl+F` match search, and binary download.
- **Telemetry & Live Streams:** **HTTP Status Explainer** popover, inline `48×10px` **Timing Mini-Bar** inside the latency pill, Timing Waterfall (DNS, TCP, TLS, TTFB, Download), **TLS 1.3 Validity Timeline Bar** & redacted sent-wire inspector, WebSocket client with subprotocol negotiation, SSE client with `Last-Event-ID` resume, and **AI/LLM SSE Token Stream Reassembler** (OpenAI Chat/Responses, Anthropic Messages, Google Gemini with TTFT, chunks/sec, and reasoning deltas).
- **Guide Hub, Onboarding & Workspace Pro:** **5-Tab Interactive API Studio Guide Hub** (`?` in editors & sidebar), dismissible **5-Step Onboarding Checklist**, accessible `role="grid"` Environment Matrix with Orca Keyring secrets and `focusVar` jump, full domain-grouped Cookie Jar CRUD, History Pro with latency spark-bars, pinning, filters, 2-run diff, and redacted `.http` export, protocol-emblem WAI-ARIA Workspace Tree (`.http`, `.graphql`, `.proto`), and `Mod+K` Command Palette across editors and sidebar.

---

## Quick Start

### Install from Orca Marketplace
1. Open **Orca** (`>= 1.4.291`) and open the **Plugins** panel.
2. Search for **API Studio** (or visit [onorca.dev/plugins/zdraveski/IGM-API-Studio](https://www.onorca.dev/plugins/zdraveski/IGM-API-Studio)) and click **Install**.
3. Open any `.http`, `.rest`, `.graphql`, or `.gql` file in your workspace — or create one via **New File -> HTTP Request (.http)** / **GraphQL Query (.graphql)**.

### Install Locally for Development
```sh
git clone https://github.com/zdraveski/IGM-API-Studio.git
cd IGM-API-Studio
orca plugin validate .
orca plugin check .
orca plugin dev watch .
```

### Your First `.http` File
```http
@baseUrl = http://localhost:3000
# @auth-default bearer {{API_TOKEN}}

### Create item
# @expect status 201
# @expect json $.ok == true
# @set itemId = $.id
POST {{baseUrl}}/api/items
Content-Type: application/json

{
  "name": "Launch checklist",
  "createdAt": "{{$isoTimestamp}}"
}

### Fetch created item
# @path id = {{itemId}}
# @retry 2 500ms
# @expect status 200
GET {{baseUrl}}/api/items/:id
Accept: application/json
```

> **Tip:** Click **?** in the API Studio sidebar or editor header to open the **5-Tab Guide Hub** and click **Launch Full Interactive Sandbox** — or explore the runnable zero-secret starter kit in **[`examples/`](./examples/README.md)** (`orders.http`, `orders.graphql`, `orders.proto`, `openapi.yaml`).

---

## Directives & Dynamic Helpers Reference

### `.http` & `.graphql` Directives

| Directive | Example | Description |
| --- | --- | --- |
| `@var = value` | `@baseUrl = http://localhost:3000` | File-level variable (`.http`) |
| `# @auth-default` | `# @auth-default bearer {{API_TOKEN}}` | File-level inherited auth for requests without `# @auth` (`.http`) |
| `# @auth` | `# @auth aws-sigv4 {"accessKeyId":"{{AK}}","secretAccessKey":"{{SK}}","region":"us-east-1","service":"s3"}` | Request auth (`bearer`, `basic`, `apikey`, `oauth2`, `aws-sigv4`, `digest`, `oauth1`, `none`) |
| `# @path` | `# @path id = 42` | Path parameter binding for `:id` / `{id}` segments |
| `# @expect` | `# @expect status 200` / `# @expect json $.data.id exists` | Inline assertion (`status`, `time`, `header`, `json`, `contains`) |
| `# @set` | `# @set token = $.access_token` | Capture JSONPath, `header.<name>`, `cookie.<name>`, or `status` into runtime variables |
| `# @pre-script` / `# @post-script` | `# @pre-script` ... `# @end-script` | Gated sandboxed synchronous JS hook (opt-in via `allowScripts`) |
| `# @sleep` / `# @retry` | `# @sleep 500ms` / `# @retry 3 500ms` | Abort-aware delay and backoff retry (`0..10` retries, honors `Retry-After`) |
| `< ./file.bin` | `< ./payload.bin` | Workspace-contained raw binary request body |
| `# @endpoint` / `# @variables` | `# @endpoint http://localhost:4000/graphql` | Persisted GraphQL endpoint & JSON variables (`.graphql`) |

### Dynamic Template Helpers

| Helper | Output |
| --- | --- |
| `{{$guid}}` / `{{$uuid}}` | Random RFC 4122 v4 UUID |
| `{{$timestamp}}` / `{{$isoTimestamp}}` | Unix epoch seconds / ISO-8601 UTC timestamp |
| `{{$randomInt 10 99}}` | Random integer in `[min, max]` |
| `{{$base64 user:pass}}` | UTF-8 Base64 encoding |
| `{{$env STAGE}}` | Explicit variable lookup from active environment & secrets |
| `{{$sha256 payload}}` | Hex SHA-256 digest |
| `{{$hmac sha256 SECRET payload}}` | Hex HMAC (`sha256`, `sha512`, `sha1`) resolving `SECRET` from active variables/secrets |
| `{{$jwt HS256 SECRET {"sub":"1"}}}` | Signed JWT (`HS256`/`HS384`/`HS512`/`RS256`/`ES256`) |

---

## Keyboard Shortcuts

`Mod` is `Cmd` on macOS and `Ctrl` on Windows/Linux.

| Shortcut | Scope | Action |
| --- | --- | --- |
| `Mod+K` | HTTP Editor, GraphQL Studio, Sidebar | Open or close the Command Palette |
| `Mod+Enter` | HTTP Editor, GraphQL Studio | Send active HTTP request or execute GraphQL query / subscription |
| `Mod+L` | HTTP Editor, GraphQL Studio | Focus and select the URL or GraphQL endpoint field |
| `Mod+F` | HTTP Editor, GraphQL Studio | Focus in-response search (`Enter` / `Shift+Enter` cycles matches) |
| `Mod+Z` / `Mod+Shift+Z` (`Mod+Y`) | HTTP Editor, GraphQL Studio | Undo / Redo document edits (outside text inputs) |
| `Mod+Shift+W` | Global (Orca keybinding) | Start or stop the local Webhook Catcher |
| `Shift+Click` | WebSocket Message Presets | Send a saved WebSocket preset immediately (or click the inline Play button in the Workspace Tree to send a `.http` request) |
| `Arrow Keys` / `Home` / `End` | Split panes, Tabs, Workspace Tree | Resize splitters, move roving tab focus, and navigate workspace trees |

---

## Security & Privacy

API Studio ships with **zero external runtime npm dependencies**, sends **zero telemetry**, and requests only the **7** Orca capabilities strictly needed for its features:

| Capability | Purpose |
| --- | --- |
| `workspace:read` | Discover `.http`, `.graphql`, `.proto`, `.env*`, and route handler files inside the active workspace |
| `workspace:write` | Save imported/exported `.http`, `.graphql`, `.mjs`, OpenAPI/Postman/HAR, and report files inside the active workspace |
| `agent:launch` | Launch your configured Orca coding agent with a secret-redacted debugging/types/tests/drift brief on explicit click |
| `storage:own` | Persist redacted history, custom environments, Golden Contracts, cookies, and mock rules in isolated plugin storage |
| `secrets:own` | Store encrypted secret variables in Orca's OS Keyring |
| `settings:own` | Read plugin settings (timeouts, redirects, proxy URL, workspace-relative TLS PEM paths, opt-in `allowScripts`) |
| `notifications:show` | Show local completion notifications |

Key security guarantees enforced in code include end-to-end Orca Keyring secret scrubbing across history, `sentWire`, exports, and Agent briefs; default-disabled synchronous VM script sandboxing (`allowScripts: false`); cross-origin redirect credential stripping; strict symlink/junction/NTFS-ADS workspace path containment; ReDoS-safe schema regex checks; and `<iframe sandbox="">` + strict CSP previews.

Read the full security architecture and vulnerability disclosure policy in **[`SECURITY.md`](./SECURITY.md)**.

---

## Development & Testing

API Studio uses **strict TypeScript** (`0` errors across all `56` source files), **zero npm runtime dependencies**, and a cross-OS verification pipeline running on Linux, macOS, and Windows (Node 22.18+).

```sh
# 1. Zero-dependency syntax, browser-ESM isolation, manifest, RPC parity & integration suite
node scripts/ci-check.mjs

# 2. Orca manifest validation & static checks
orca plugin validate .
orca plugin check .

# 3. Full Orca plugin test suite (88/88 tests across 3 test files)
orca plugin test .

# 4. Live hot-reload development inside Orca
orca plugin dev watch .
```

See **[`CHANGELOG.md`](./CHANGELOG.md)** for complete release notes, **[`examples/`](./examples/README.md)** for runnable starter files, **[`CONTRIBUTING.md`](./CONTRIBUTING.md)** for engineering invariants, and **[`SECURITY.md`](./SECURITY.md)** for security architecture.
