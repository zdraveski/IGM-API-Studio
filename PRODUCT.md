# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Zero-dependency HTML/CSS/ESM in `docs/` with a deploy-time zero-dep browser bundle of API Studio's real `src/shared/` modules (runs real API Studio parser, 3-way merge, codegen, DAG, JWT anatomy, JSONPath, and secret redaction live in-browser with 0 runtime npm dependencies), deployed automatically via GitHub Actions Pages to `https://zdraveski.github.io/IGM-API-Studio/`.

## Users

Orca users and AI-coding-agent developers (using Claude Code, Codex, Gemini CLI, Antigravity, or OpenCode) who currently juggle standalone Electron or cloud API clients (Postman, Insomnia, Bruno) outside their workspace and want a Git-native, zero-bloat API workbench directly inside Orca.

## Product Purpose

API Studio for Orca replaces standalone Electron/cloud API clients with a Git-native, zero-dependency, 6-protocol API workbench embedded directly inside Orca. This GitHub Page is the primary public showcase and evaluation surface: visitors understand what API Studio does within seconds, try real API Studio mechanics live in the browser without installing anything, verify its security/privacy and engineering rigor, and install API Studio in Orca (`orca plugin install zdraveski/IGM-API-Studio@v2.0.2` or Orca Marketplace).

## Positioning

Plain-text `.http`, `.rest`, and `.graphql` files committed in Git with automatic 3-way conflict-free merge when coding agents edit the same files, 6 protocols in one zero-dependency plugin (HTTP/REST, GraphQL + WS Subscriptions, gRPC HTTP/2 + gRPC-Web + Reflection, MCP Streamable HTTP Form Studio, WebSocket/SSE/AI LLM streams, Recording Proxy & Mock Server), and 1-click secret-redacted AI Agent handoff — with 0 external runtime npm dependencies and 0 cloud accounts.

## Operating Context

Developers evaluating an Orca plugin from GitHub, Orca Marketplace (`onorca.dev/plugins/zdraveski/IGM-API-Studio`), social/dev links, or terminal searches. Visitors inspect on desktop (wide IDE monitors and laptops) and mobile, in both Dark and Light system color schemes. They inspect source files, diffs, HTTP wire payloads, curl/CLI commands, and security capability disclosures critically — marketing fluff and fabricated stats erode trust immediately.

## Capabilities and Constraints

Confirmed v2.0.2 capabilities (no unshipped claims):
- **Protocols (6):** HTTP/REST (`.http`/`.rest`), GraphQL + `graphql-transport-ws` live subscriptions (`.graphql`/`.gql`), gRPC (4 streaming modes, HTTP/2 & gRPC-Web, Server Reflection v1/v1alpha, pure-TS `.proto` codec + 7 Google WKTs), MCP Streamable HTTP JSON-RPC 2.0 + auto-generated JSON-Schema forms, WebSocket/SSE/AI LLM SSE token stream reassembler (OpenAI/Anthropic/Gemini), Local Recording Proxy (HTTP + MITM-free HTTPS CONNECT) & Webhook Catcher / Mock Server.
- **Auth & Signing (9 workflows):** Bearer, Basic, API Key (header/query), OAuth 2.0 (`client_credentials`, `refresh_token`, Authorization Code + PKCE `S256`, Device Code RFC 8628 + live TTL progress bar), AWS SigV4, HTTP Digest (RFC 7616), OAuth 1.0a (RFC 5849), JWT Signer & auto-detected 3-part Visual JWT Anatomy, plus `# @auth-default` inheritance and enforced `PROD` confirmation modals.
- **Sync, Runners & Ecosystem:** Lossless `.http`/`.graphql` bidirectional sync with 3-way conflict merge, OpenAPI 3.1 2-way URL sync & live ReDoS-safe schema validator, Data-Driven CSV/JSON runner (up to 500 rows), Topological Dependency Chain DAG SVG, Latency Benchmark Histogram (`P50`/`P95`/`P99`) + Sparkline, Golden Contract Diff, 14-language codegen (default-ON secret masking), zero-dep `node --test` CI `.mjs` + GitHub Actions exporter, 7 importers (cURL, OpenAPI/Swagger, Postman v2.1, Insomnia v4, Bruno, Hoppscotch, HAR 1.2), 3 secret-scrubbed reverse exporters (OpenAPI 3.1, Postman v2.1, HAR 1.2), and Response Studio (Interactive JSON Tree, Sortable Table, Sandboxed HTML Preview, Hex Dump).
- **Security & Runtime:** 0 external npm runtime dependencies, 7 least-privilege Orca capabilities (`workspace:read`, `workspace:write`, `agent:launch`, `storage:own`, `secrets:own`, `settings:own`, `notifications:show`), OS Keyring secret storage & scrubbing across history/wire/exports/Agent briefs, opt-in gated synchronous VM scripts (`allowScripts: false` default), strict `style-src 'self'` CSP compliance (0 violations), 0 leaked handles on `deactivate()`.
- **Verified Quality Metrics (v2.0.2):** `88/88` Orca plugin tests passing, `5/5` 3-OS CI checks (`25` unit checks, `62/62` RPC parity), `0` TypeScript errors across `56` files, `0` CSP violations, `62/62` live RPC E2E.
- **Hard Constraint:** Must keep `orca plugin validate`, `orca plugin check`, `orca plugin test`, and `scripts/ci-check.mjs` 100% passing without adding runtime npm dependencies to `api-studio`.

## Brand Commitments

- **Name:** API Studio (API Studio for Orca)
- **Existing Brand Mark:** Rounded-square `{ ⚡ • }` icon (`images/icon.png` and inline SVG in `src/shared/icons.ts`)
- **Voice:** Direct, technical, engineering-first, zero hype, proof over adjectives.
- **Dual-Theme Reality:** API Studio ships full WCAG AA Dark & Light theme parity. The Nixie Bench showcase defaults to blackened steel Dark polarity and provides an opt-in end-to-end Daylight Aluminum Schematic toggle (accessible from the sticky telemetry bar, Section 2 header, and footer) featuring a matched warm-white ceramic & brushed-silver Daylight Nixie plate, Braun-inspired burnt-amber WCAG AA controls, slotted stainless rack bolts, light drafting-paper code inkwells, and a full Dark + Light Orca plugin screenshot gallery.

## Evidence on Hand

Real shipping assets and runnable browser-safe code already in repository:
- `images/icon.png` (256×256 app mark)
- `images/cover.png` (1600×1000 hero workbench capture)
- `images/screenshot-dark.png` (1600×1000 HTTP Studio Dark — Unified Request Capsule, Variable Chips, JSON Tree)
- `images/screenshot-light.png` (1600×1000 HTTP Studio Light — OAuth 2.0 TTL bar & tests)
- `images/screenshot-graphql-dark.png` (1600×1000 GraphQL Studio Dark — Schema Explorer type jump chips)
- `images/screenshot-graphql-light.png` (1600×1000 GraphQL Studio Light — Live WS Subscriptions)
- `images/screenshot-grpc-mcp-dark.png` (1600×1000 gRPC Bidi, MCP Forms, Recording Proxy)
- `images/screenshot-tools-dark.png` (1600×1000 Benchmark Histogram, Chain DAG, Pass-Rate Donut, TLS 1.3 Timeline, 5-Tab Guide Hub)
- Real browser-safe TypeScript modules in `src/shared/` (`http-parser.ts`, `codegen.ts`, `redaction.ts`, `dataset-runner.ts`, `graphics.ts`, `icons.ts`, `json-highlight.ts`, `response-preview.ts`, `diff.ts`, `contract-diff.ts`, `importers.ts`, `openapi-validator.ts`)
- Real starter kit fixtures in `examples/` (`orders.http`, `orders.graphql`, `orders.proto`, `openapi.yaml`)
- **Absences not to fabricate:** No invented customer logos, testimonials, star counts, download counts, pricing tiers, or fake third-party quotes. Synthetic live demo payloads in the interactive browser workbench must be plainly labeled as simulated/local demo data.

## Product Principles

1. **Prove with real mechanics, never hype:** Let visitors actually parse `.http`, merge concurrent edits, decode JWTs, inspect JSON trees, and generate redacted 14-language code right on the page.
2. **Git-native plain text as first-class craft:** Celebrate readable `.http`/`.graphql` source, deterministic diffs, and zero lock-in.
3. **Zero-dependency engineering discipline:** The showcase itself reflects API Studio's speed, strict CSP, accessibility, and zero-bloat craftsmanship.
4. **Honest security transparency:** Show exact capabilities, secret redaction behavior, and real test counts without marketing spin.

## Accessibility & Inclusion

- WCAG AA contrast in both Light and Dark modes.
- Full keyboard operability, WAI-ARIA tabs (`focusgroup` + `hidden="until-found"`), native `<dialog>` and `[popover]` focus handling.
- Full `@media (prefers-reduced-motion: reduce)` and `@media (forced-colors: active)` support.
- Responsive across mobile (`390px`), tablet (`768px`), and desktop (`1440px+`) with zero horizontal overflow.
