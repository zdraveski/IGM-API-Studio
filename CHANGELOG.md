<div align="center">

<img src="./images/icon.png" alt="API Studio for Orca" width="72" />

# 📋 Changelog

**Every release, protocol milestone, UI craft upgrade, and security hardening shipped in [API Studio for Orca](./README.md).**

[![Latest Release](https://img.shields.io/badge/latest-v2.0.2-0ea5e9?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/releases/tag/v2.0.2)
[![Keep a Changelog](https://img.shields.io/badge/changelog-Keep%20a%20Changelog%201.1.0-6366f1?style=flat-square)](https://keepachangelog.com/en/1.1.0/)
[![Semantic Versioning](https://img.shields.io/badge/semver-2.0.0-8b5cf6?style=flat-square)](https://semver.org/spec/v2.0.0.html)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime%20deps-0%20npm%20packages-10b981?style=flat-square)](./CONTRIBUTING.md)
[![Tests](https://img.shields.io/badge/tests-88%2F88%20passing-10b981?style=flat-square)](./scripts/ci-check.mjs)
[![CI 3-OS](https://github.com/zdraveski/IGM-API-Studio/actions/workflows/ci.yml/badge.svg)](https://github.com/zdraveski/IGM-API-Studio/actions/workflows/ci.yml)

[🗺️ Timeline](#timeline) · [📈 Capability Growth](#evolution) · [🚀 Latest (`v2.0.2`)](#202---2026-12-28) · [📖 README](./README.md) · [🛡️ Security](./SECURITY.md) · [📦 Releases](https://github.com/zdraveski/IGM-API-Studio/releases)

</div>

---

> **Legend — Sections:** ✨ Added · 🎨 UI & Visual Craft · 🐛 Fixed & Hardened · 🛡️ Security · ✅ Quality Gates
>
> **Legend — Subsystems:** 🌐 HTTP · 🧬 GraphQL · ⚡ gRPC · 🤖 MCP & AI · 🔐 Auth & Secrets · 🔭 Telemetry & Runners · 🔄 Sync & Ecosystem · 🎨 UI & A11y · 🛡️ Security · 📦 Starter & Docs

<a id="timeline"></a>
## 🗺️ Release Timeline at a Glance

| Release | Date | Type | Headline Highlights | Diff |
| :--- | :---: | :---: | :--- | :---: |
| **[`2.0.2`](#202---2026-12-28)** | 2026-12-28 | `Patch` | 🛡️ 75 deep bug-hunt & audit fixes: Orca `256 KiB`/`200 posts/10s` limits, pure-Node RFC 6455 WS teardown, enforced `PROD` modals, Constructable `CSSStyleSheet` strict CSP, Invoker Commands, `moveBefore()`, ReDoS/proto/3-way-merge/proxy hardening | [`v2.0.1...v2.0.2`](https://github.com/zdraveski/IGM-API-Studio/compare/v2.0.1...v2.0.2) |
| **[`2.0.1`](#201---2026-12-28)** | 2026-12-28 | `Patch` | 🎨 88-icon SVG system, Unified Request Capsule, `PROD` guard, Interactive JSON Tree, JWT 3-part anatomy, visual telemetry SVGs, 5-Tab Guide Hub, Live Sandbox & 32 audit fixes | [`v2.0.0...v2.0.1`](https://github.com/zdraveski/IGM-API-Studio/compare/v2.0.0...v2.0.1) |
| **[`2.0.0`](#200---2026-12-27)** | 2026-12-27 | `Major` | 🚀 6-protocol workbench: OpenAPI 3.1 2-way sync & live validator, 9 auth schemes, gated VM scripts, gRPC 4-mode streaming & Reflection, GraphQL WS subs, MCP Form Studio, Recording Proxy, 14-lang codegen, Data/DAG/Suite runners & deep security hardening | [`cc90eb9...v2.0.0`](https://github.com/zdraveski/IGM-API-Studio/compare/cc90eb9...v2.0.0) |
| **[`1.2.0`](#120---2026-12-27)** | 2026-12-27 | `Minor` | ⚡ Zero-dependency gRPC/Protobuf unary inspector, OAuth 2.0 Auth Code + PKCE (`S256`), `# @sleep` / `# @retry` flow directives, HAR 1.2 & Insomnia v4 importers | [`ff5bb07...cc90eb9`](https://github.com/zdraveski/IGM-API-Studio/compare/ff5bb07...cc90eb9) |
| **[`1.1.0`](#110---2026-12-27)** | 2026-12-27 | `Minor` | 🤖 AI/LLM SSE reassembler, MCP Streamable HTTP inspector, zero-dep CI `.mjs` exporter, click-to-assert/capture JSON, OpenAPI-to-Mock, OAuth 2.0, Proxy/mTLS & Light Mode | [`5d9fa5f...ff5bb07`](https://github.com/zdraveski/IGM-API-Studio/compare/5d9fa5f...ff5bb07) |
| **[`1.0.0`](#100---2026-12-26)** | 2026-12-26 | `Initial` | 🎉 First stable release: visual `.http` & `.graphql` editors with 3-way merge, Undo/Redo, 6-lang codegen, response diff & Golden contracts, cookie jar, WS/SSE, local webhook/mock & Agent handoff | [`ca3a54d...5d9fa5f`](https://github.com/zdraveski/IGM-API-Studio/compare/ca3a54d...5d9fa5f) |

<a id="evolution"></a>
<details>
<summary><strong>📈 Capability Growth Matrix (<code>v1.0.0</code> → <code>v2.0.2</code>)</strong></summary>

<br />

| Dimension | `v1.0.0` | `v1.1.0` | `v1.2.0` | `v2.0.0` | `v2.0.1` | `v2.0.2` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Protocols & Studios** | HTTP, GraphQL, WS/SSE | + MCP, LLM SSE | + gRPC Unary | + gRPC 4-Mode/Web/Reflection, GQL Subs, Recording Proxy | + Visual Telemetry & Live Sandbox | + Pure-Node RFC 6455 WS & HTTPS Proxy TLS |
| **Auth & Signing** | 3 (`Bearer`, `Basic`, `API Key`) | + OAuth 2.0 (`client_credentials`, `refresh_token`) | + OAuth 2.0 PKCE (`S256`) | **9** (+ Device Code, AWS SigV4, Digest, OAuth 1.0a, JWT, `# @auth-default`) | + Visual JWT Anatomy & OAuth TTL Bar | + Post-PreScript OAuth2 & Enforced `PROD` Modals |
| **Ecosystem Importers** | 3 (`cURL`, `OpenAPI`, `Postman`) | 3 | 5 (+ `HAR 1.2`, `Insomnia v4`) | **7** (+ `Bruno`, `Hoppscotch`) | 7 | Hardened fuzz/type-safe (`0` crashes) |
| **Exporters & Codegen** | 6 codegen targets | + CI `.mjs` + GHA YAML | + flow directive parity | **14** targets + OpenAPI/Postman/HAR + TS/Zod/JSON Schema + JUnit/MD/HTML | Default-ON secret masking + starter kit | `\u2028`/`\u2029` safe + template-aware CI `# @expect` |
| **Web Platform & A11y** | Text glyphs | Dark + Light parity | — | 5x Impeccable polish | **88** SVG icons + 6 empty states | Invokers, `moveBefore()`, Constructable CSS (`0` CSP), `forced-colors` |
| **Runtime Dependencies** | `0` | `0` | `0` | `0` | `0` | **`0`** |
| **Verified Plugin Tests** | Core suite | Expanded | Expanded | `75/75` | `84/84` | **`88/88`** (`25` CI units · `62/62` live RPCs) |

</details>

---

## [2.0.2] - 2026-12-28

[![Release v2.0.2](https://img.shields.io/badge/release-v2.0.2-0ea5e9?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/releases/tag/v2.0.2)
[![Tag](https://img.shields.io/badge/tag-v2.0.2-6366f1?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/releases/tag/v2.0.2)
[![Diff](https://img.shields.io/badge/diff-v2.0.1...v2.0.2-64748b?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/v2.0.1...v2.0.2)
[![Tests](https://img.shields.io/badge/tests-88%2F88%20passing-10b981?style=flat-square)](./scripts/ci-check.mjs)

> [!TIP]
> **Hardening, Modern Web Platform & Zero-Leak Runtime Release** — `v2.0.2` resolves **75 verified findings** from a 5-track execution-first bug-hunt and independent quality review: Orca `256 KiB` / `200 posts/10s` limit enforcement, socket-owned pure-Node RFC 6455 WebSocket teardown, enforced `PROD` confirmation modals, strict `style-src 'self'` CSP compliance via Constructable `CSSStyleSheet`, native Invoker Commands & `moveBefore()`, linear-time ReDoS defenses, and full-stack Chrome 159 ↔ live worker E2E verification (`62/62` RPCs, `13/13` live events, `0` errors).

### 🎨 Improved — Modern Web Platform, CSP & Accessibility

- 🎨 **Declarative Invoker Commands (`commandfor` / `command`):** Migrated modal close buttons (Guide Hub, Command Palette, Environment Matrix, Suite & Data Runner) and popover triggers (Send Split-Button menu, HTTP Status Explainer, Timing Breakdown) to native `commandfor`/`command` with feature-detected fallbacks (`supportsInvokerCommands()`).
- 🌐 **Sortable Data Table (`moveBefore` & WAI-ARIA):** Upgraded Response Studio's sortable table (`src/shared/response-preview.ts`) to reorder existing `<tr>` DOM nodes in place via `moveBefore()` (preserving DOM state), omit `aria-sort` on unsorted headers (no `aria-sort="none"`), add `aria-description="Sortable"`, wire `--sort` commands, link `role="region"` to `<caption>` via `aria-labelledby`, reuse a shared `Intl.Collator`, and announce sorts via a `role="status"` live region.
- 🎨 **Constructable Stylesheets, Windows High Contrast & Top-Layer Transitions:** Upgraded `mountStudioStyles()` to adopt a per-document Constructable `CSSStyleSheet` (`WeakMap<Document, CSSStyleSheet>`) via `document.adoptedStyleSheets` (achieving `0` CSP violations even under strict `style-src 'self'` without `'unsafe-inline'`), fixed invisible keyboard focus on `.req-capsule` controls and button borders under `@media (forced-colors: active)`, added `dialog::backdrop` entry/exit animations and properly cascaded `@media (prefers-reduced-motion: reduce)` `80ms` non-translating fades, added `@media (prefers-contrast: more)` scrollbars, upgraded `color-mix()` to `in oklab`, and eliminated dangling `aria-controls` IDREFs on `File @vars` and Suite Runner tabs.
- 🎨 **Popup Menu, Focus Retention & Read-Only Polish:** Added desktop hover-follows-focus, drag-off-safe pointer tracking, non-Popover `hidden = true` initialization, and open-scoped outside-`focusin` dismissal to popup menus, active `[aria-expanded="true"]` trigger styling, focus-preserving `readonly` clipboard fallback, VoiceOver NBSP toast toggling, and disabled JSON Tree `+ Set` / `+ Expect` mutation controls in read-only editor mode.

### 🛡️ Fixed & Hardened — Orca Runtime Limits, Security, Parsers & Live Sync

- 🛡️ **Orca Runtime Limits & Clean Teardown (`256 KiB` / `200 posts / 10s` / `deactivate()`):** Added centralized UTF-8 JSON byte-budgeting (`<= 220 KiB`, protecting ID/path keys and preserving full mock routes in storage while capping emitted `webhook.status` snapshots) and a monotonic priority-split sliding-window panel-post pacer (`<= 195 posts / 10s`, purging stale coalesced events on immediate/clear updates) across `history.updated`, `grpc.event`, `webhook.status`, `graphql.subEvent`, `stream.message`, and `cookies.updated`; replaced Undici `WebSocket` teardown with socket-owned pure-Node RFC 6455 clients (16 MiB frame cap, `Sec-WebSocket-Protocol` validation, and reliable 200ms half-open close teardown) so `deactivate()` destroys unresponsive WS/WSS/GraphQL-sub TCP/TLS sockets synchronously with `0` leaked handles.
- 🔐 **Enforced `PROD` Safety Guard Confirmation Modals:** Wired re-entrancy-safe `confirmActionDialog` confirmation gates (with stale-state checks and `Mod+K` modal guards) into `sendCurrentRequest()`, `runAllRequests()`, `runUpstreamChainForSelected()`, `runBenchmarkForActiveRequest()` (HTTP `PUT`/`PATCH`/`DELETE` in `prod`), and GraphQL `sendQuery()` (mutations in `prod`) so destructive live operations never execute without explicit confirmation; forced immediate `PROD` pill redraw when switching environments in the panel header.
- 🌐 **Worker Protocol, Environment & Proxy Fixes:** Fixed `env.deleteCustom` stranding `activeEnv` on phantom `"default"` instead of workspace `"default (.env)"`; subscribed `worker.ts` to `orca.settings.onDidChange` so toggling `allowScripts` live-unlocks open editors; moved OAuth2 resolution in `http.send` / `http.sendFromFile` after `# @pre-script` so dynamic `env.set()` mutations apply; passed `customCaPath`, `allowInsecureLocalhost`, proxy TLS `servername`, and `agent: false` into outbound `https://` forward proxy connections; stripped RFC 9110 §7.6.1 hop-by-hop response headers in `RecordingProxyServer`; preserved `targetUrl` base path prefix on native HTTP/2 gRPC calls and gRPC Server Reflection (`v1`/`v1alpha`); enforced UTF-8-boundary-safe 8 KiB cookie value caps across `load`/`set`/`Set-Cookie`; eliminated duplicate case-insensitive `User-Agent`/`Accept-Encoding` wire headers.
- ⚡ **ReDoS, Stack-Overflow, Prototype Safety & Codegen Security:** Hardened `checkPatternSafety` with exact ASCII character-set intersection (`atomsMayOverlap`, including control-char escape codes, conservative `\x`/`\u`/`\p` handling, quantified-group `prevUnboundedBeforeGroup` tracking, and variable `{m,n}` repeat counting) blocking overlapping classes and chained quantifiers while preserving disjoint patterns (`^[a-z]+[0-9]+$`); replaced exponential/quadratic regexes in `parseExpectRule`, `encodePreservingTemplates`, `safeDecode`, `redactTextSecrets`, `matchOpenApiSegment` (tracking consecutive param minimum length), and `matchRoutePatternSegments` with linear-time scanners; capped `extractTemplateVarsFromString` recursion depth; switched `proto-parser` `messages`, `enums`, and `valuesByName` to null-prototype maps rejecting `FORBIDDEN_KEYS` and ignoring `option` inside `oneof`; escaped `\u2028`/`\u2029` line terminators across JS/TS/Python/PHP in `codegen.ts` and avoided `http://{{baseUrl}}` double-scheme prefixes; resolved embedded `{{var}}` templates inside `# @expect` in `ci-export.ts`.
- 🔄 **3-Way Merge, Round-Trip & Importer Resilience:** Fixed `mergeHttpDocuments` (occurrence-indexed variables preserving duplicates, local edits surviving external deletes without resurrecting unchanged deletes, preserved local request reorders, consistent local-wins preamble) and `mergeGraphqlDocuments` (local header edits surviving external deletes & concurrent adds); added collision-free RFC-safe multipart boundary selection, `apikey` query param upsert, empty GraphQL `# @auth bearer`/`basic` round-trips, YAML 1.2 column-0 `---` markers & lone-quote scalars, and malformed-type/empty-`raw` URL guards in Postman/OpenAPI/HAR importers.
- ⌨️ **IME Composition Safety, Live-Event Focus & Partial-Shape Resilience:** Guarded all 12 custom `Enter`/`Escape` inputs (including Environment Matrix cell inputs) against CJK IME composition (`isComposing` / `keyCode === 229`); switched editable form/runner dialogs (`Env Matrix`, `Runner Modal`, `CI Export`) to `closedby="closerequest"` and hardened read-only backdrop light-dismiss against drag-out false closes; protected focused inputs, active button clicks (`pointerdown` → `click`), and open modals from live-event clobbering (`webhook.hit`, SSE `Last-Event-ID`, panel header Env select, Pre-Script, Diff baseline); hardened all 15 UI views against partial/null RPC shapes (`0/56` crashes); propagated `{ cause: err }` across 7 error wrappers.

### ✅ Quality Gates Verified

| Gate | Result | Scope |
| :--- | :---: | :--- |
| **Strict TypeScript (`tsc --noEmit`)** | `0` errors | All `56` `.ts` source files (incl. tests) |
| **Orca Plugin Tests (`orca plugin test .`)** | **`88/88` passed** | 3 test suites (incl. Stage 2 & Round 2 regression suites) |
| **Cross-OS CI Check (`scripts/ci-check.mjs`)** | **`5/5` passed** | `62/62` RPC parity · `25` unit checks · `14` manifest assets |
| **Chrome 159 UI / CSP / A11y Gauntlet** | **`0` issues** | `0` CSP violations (3 strict policies) · `0/56` fuzz crashes · `0` AXTree issues (16 views) |
| **Chrome 159 ↔ Live Worker Full-Stack E2E** | **`62/62` RPCs** | `13/13` live events · `0` console/page/RPC errors |

---

## [2.0.1] - 2026-12-28

[![Release v2.0.1](https://img.shields.io/badge/release-v2.0.1-0ea5e9?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/releases/tag/v2.0.1)
[![Tag](https://img.shields.io/badge/tag-v2.0.1-6366f1?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/releases/tag/v2.0.1)
[![Diff](https://img.shields.io/badge/diff-v2.0.0...v2.0.1-64748b?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/v2.0.0...v2.0.1)
[![Tests](https://img.shields.io/badge/tests-84%2F84%20passing-10b981?style=flat-square)](./scripts/ci-check.mjs)

> [!TIP]
> **UI/UX Craft, Visual Telemetry & Zero-Friction Onboarding** — `v2.0.1` elevates API Studio with an 88-icon vector system, Unified Request Capsule with `PROD` safety guard, Interactive JSON Tree, auto-detected 3-part JWT anatomy, inline SVG benchmark/DAG/TLS analytics, a 5-Tab Interactive Guide Hub with 1-Click Live Sandbox, and 32 release-review hardening fixes.

| HTTP Studio, Variable Chips & Interactive JSON Tree | Benchmark Histogram, Chain DAG, TLS 1.3 & 5-Tab Guide Hub |
| :---: | :---: |
| ![HTTP Studio Dark — Unified Request Capsule, Variable Chips & JSON Tree](./images/screenshot-dark.png)<br /><sub>Unified Request Capsule, live variable chips, collapsible JSON Tree & `42 ms` timing mini-bar</sub> | ![v2.0.1 Visual Analytics & 5-Tab Guide Hub](./images/screenshot-tools-dark.png)<br /><sub>Benchmark Latency Histogram (`P50`/`P95`/`P99`), Chain DAG & Donut, TLS 1.3 timeline & Guide Hub</sub> |

<details>
<summary><strong>🖼️ More v2.0.1 Visual Previews (Light Mode, GraphQL Type Chips & gRPC/MCP/Proxy)</strong></summary>

<br />

| Light Mode & OAuth 2.0 TTL Bar | GraphQL Type Jump Chips | gRPC Bidi, MCP Forms & Proxy Spark-Bars |
| :---: | :---: | :---: |
| ![HTTP Studio Light](./images/screenshot-light.png)<br /><sub>OAuth 2.0 cached TTL progress bar (`48m left`) & `3/3` tests</sub> | ![GraphQL Studio Dark](./images/screenshot-graphql-dark.png)<br /><sub>Clickable `Schema (7)` return-type jump chips & Split-Pane toggle</sub> | ![gRPC, MCP & Recording Proxy](./images/screenshot-grpc-mcp-dark.png)<br /><sub>`Bidi ⇄` streaming, `→ OUT`/`← IN`/`◆ HDR` badges & latency spark-bars</sub> |

</details>

### 🎨 UI & Visual Craft

- 🎨 **88-Icon SVG System & Inline Brand Mark:** Replaced raw text glyphs across tabs, toolbars, protocol switchers, and the Workspace Tree with a cohesive zero-dependency 16×16 stroke SVG icon set (`src/shared/icons.ts`), inline `{ ⚡ • }` Brand Mark in the sidebar header and Guide Hub, tactile copy feedback, and 6 duotone vector empty states (`src/shared/graphics.ts`).
- 🌐 **Unified Request Capsule, Send Split-Button & `PROD` Safety Guard:** Consolidated the method selector, `HTTPS` lock badge, URL bar, and **Send Split-Button** (`Send`, `Benchmark 10×`, `Run All`, `Copy as cURL`) into one focused capsule; added semantic environment tone dots (`dev` / `staging` / `prod`) and a live-mutation `PROD` safety guard.
- 🎨 **Split-Pane Layout Presets & Live Variable Inspector Chips:** Added 1-click **Horizontal / Vertical / Focus-Response** layout toggles in both HTTP and GraphQL studios, plus a Live Variable Inspector Chip bar beneath the URL showing env, file, Orca Keyring secret, dynamic, and missing `{{variables}}` with click-to-jump `focusVar` focus inside the Environment Matrix.

### ✨ Added — Inspection, Telemetry & Onboarding

- 🌐 **Interactive Collapsible JSON Tree (`Tree` Tab):** Added a collapsible response explorer with `Expand All` / `Collapse All` / `Depth 2`, live key/path/value filtering, safe CSS color swatches, relative timestamp pills, clickable URL openers, and per-node 1-click **Copy Path**, **`+ Set`**, and **`+ Expect`** actions (with a 1,500-node incremental rendering cap).
- 🔐 **Auto-JWT Detection, 3-Part Visual JWT Anatomy & OAuth 2.0 TTL Meter:** Automatically detects JWTs in responses and Auth tabs with a color-coded **Header · Payload · Signature** anatomy ribbon, live expiry countdown, and claim pills; added a live **OAuth 2.0 TTL Progress Bar** displaying remaining duration and scopes.
- 🔭 **Visual Telemetry & Protocol Analytics:**
  - **HTTP & TLS:** Added an **HTTP Status Explainer** popover, an inline `48×10px` **Timing Mini-Bar** inside the latency pill, and a **TLS 1.3 Validity Timeline Bar**.
  - **Benchmarks & Runners:** Added an inline SVG **Benchmark Latency Histogram** (`P50`/`P95`/`P99` dashed pins) + **Run-by-Run Sparkline** + baseline delta badges, plus a **Runner Pass-Rate Donut SVG** and **Topological Dependency Chain DAG SVG**.
  - **Multi-Protocol Visuals:** Added relative latency spark-bars in History and Recording Proxy, **GraphQL Schema Clickable Type Jump Chips**, and **gRPC `Bidi ⇄` streaming & `→ OUT` / `← IN` / `◆ HDR` direction badges**.
- 📦 **5-Tab Interactive Guide Hub, Live Sandbox & Onboarding Checklist:** Added an accessible `<dialog closedby="any">` Guide Hub (`Quickstart`, `Directives & Helpers` with live SHA-256/HMAC/UUID/JWT previews, `Protocols`, `Shortcuts & Security`, `What's New`), a **1-Click Live Multi-Protocol Sandbox** launcher (spinning up local Demo Mock + writing `orders.http`, `orders.graphql`, `orders.proto`, and `openapi.yaml` via hardened `.proto`-enabled `safeWriteWorkspaceFile`), and a dismissible **5-Step Onboarding Checklist** for empty workspaces.
- 📦 **Community & Runnable Starter Kit:** Added [`examples/`](./examples/README.md) (`orders.http`, `orders.graphql`, `orders.proto`, `openapi.yaml`), [`CONTRIBUTING.md`](./CONTRIBUTING.md), and structured GitHub issue templates (`.github/ISSUE_TEMPLATE/`).

### 🐛 Fixed & Hardened (32 Release-Review Audit Findings)

- 🛡️ **JSON Tree `.http` Mutation Sanitization:** Hardened `buildCaptureRuleFromJsonPath`, `buildExpectRuleFromJsonLeaf`, and `buildGetRequestFromUrl` (`src/editor/sync.ts`) to sanitize control characters, quotes, newlines, and oversized string literals (`>200` chars) so 1-click `+ Set` / `+ Expect` rules always round-trip and pass `evaluateAssertions`.
- 🔭 **Defensive SVG & Telemetry Rendering:** Guarded out-of-range JWT `exp` dates and non-finite numbers (`NaN` / `Infinity`) from throwing or emitting broken SVG attributes; switched cyclic Dependency DAG layout to iterative DFS back-edge detection with dense column compaction (`padX=14`, zero empty leading columns); tightened the CSS color swatch guard.
- 🌐 **Deep/Large JSON Tree & Priority JWT Detection:** Improved JSON Tree filtering to locate matches beyond node `2,500` on 6,000-node payloads and cap 1,800-level nested trees cleanly without freezing; prioritized auth keys (`access_token`, `id_token`, `token`, `jwt`) during response JWT auto-detection; rejected control-character URLs from clickable link buttons; fixed `suggestVarName` on bracket-quoted paths.
- 🎨 **Modal Lifecycle, Accessibility & Script Presets:** Enforced single-instance `<dialog>` opening in `openStudioGuideModal`, guaranteed DOM restoration on detached `copyWithFeedback` buttons, eliminated listener leaks on `renderHttpStatusBadgeWithExplainer` Escape/detach cleanup, guarded narrow `<780px` split-pane presets, wrapped pre/post script presets in block scopes so combined presets compile cleanly, and respected authored headers + inherited API key auth in `renderSentWireSection`.

### ✅ Quality Gates Verified

| Gate | Result | Scope |
| :--- | :---: | :--- |
| **Strict TypeScript (`tsc --noEmit`)** | `0` errors | All `56` `.ts` source files |
| **Orca Plugin Tests (`orca plugin test .`)** | **`84/84` passed** | 3 test suites (incl. 5 new v2.0.1 regression tests) |
| **Cross-OS CI Check (`scripts/ci-check.mjs`)** | **`5/5` passed** | `62/62` RPC parity · `23` unit checks · `14` manifest assets |
| **Chromium CDP E2E Suite** | **`234/234` passed** | Dark & Light theme end-to-end assertions |
| **Impeccable & Orca Static Checks** | `0` findings | `0` Impeccable hits · clean `orca plugin validate` & `check` |

---

## [2.0.0] - 2026-12-27

[![Release v2.0.0](https://img.shields.io/badge/release-v2.0.0-6366f1?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/releases/tag/v2.0.0)
[![Tag](https://img.shields.io/badge/tag-v2.0.0-8b5cf6?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/releases/tag/v2.0.0)
[![Diff](https://img.shields.io/badge/diff-cc90eb9...v2.0.0-64748b?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/cc90eb9...v2.0.0)
[![Tests](https://img.shields.io/badge/tests-75%2F75%20passing-10b981?style=flat-square)](./scripts/ci-check.mjs)

> [!IMPORTANT]
> **The Multi-Protocol Workbench Milestone** — `v2.0.0` delivers Milestones A, B, and C in one cohesive release: 9 enterprise auth workflows, gated sandboxed VM scripts, full gRPC/GraphQL/MCP/Recording Proxy studios, OpenAPI 3.1 2-way URL sync and live schema validation, 14-language codegen, data/DAG/suite runners, and defense-in-depth security hardening — all with **zero external npm dependencies**.

| Milestone | Scope Shipped |
| :--- | :--- |
| **Milestone A — Auth, Scripts & Telemetry** | AWS SigV4, HTTP Digest (RFC 7616), OAuth 1.0a, OAuth 2.0 Device Code (RFC 8628), JWT Builder/Decoder, `# @auth-default`, opt-in VM `# @pre-script` / `# @post-script`, `# @path`, `< ./file.bin`, TLS/wire telemetry |
| **Milestone B — Multi-Protocol & Proxy** | gRPC Server Reflection (`v1`/`v1alpha`), 4 streaming modes, gRPC-Web binary & text, multi-file `.proto` + 7 Google WKTs, GraphQL `graphql-transport-ws` subscriptions, MCP Form Studio, local HTTP/HTTPS `CONNECT` Recording Proxy |
| **Milestone C — Sync, Runners & Workspace Pro** | OpenAPI 3.1 2-way URL sync & live validator, Bruno & Hoppscotch importers, OpenAPI/Postman/HAR reverse exporters, 14-language codegen, TS/Zod/JSON Schema generators, CSV/JSON & Chain/Workspace runners, JUnit/MD/HTML reports, Response Studio, Env Matrix, `Mod+K` Palette, Workspace Tree, History Pro & Cookie Jar CRUD |

### ✨ Added

- 🔄 **OpenAPI 3.1 2-Way URL Sync, Live Schema Validator & 1-Click Mock:**
  - Fetch OpenAPI 3.0/3.1 or Swagger 2.0 specs over HTTP/HTTPS (`openapi.fetchUrl`, up to 2 MiB) and perform idempotent 2-way sync into `.http` files while preserving manual `# @expect`, `# @set`, scripts, auth, and `# @auth-default`.
  - Validate live responses recursively (with `$ref` cycle, depth, and ReDoS guards), auto-match workspace route handler files (including monorepo Next.js App/Pages Router `apps/*`/`packages/*` and custom Express routers) for **Fix Drift with Agent**, and generate 1-click local mock routes.
- 🔄 **Ecosystem Importers, Reverse Exporters, 14-Language Codegen & Type Generators:**
  - Added **Bruno** (`.bru` & JSON bundles) and **Hoppscotch** importers (7 importers total alongside cURL, OpenAPI/Swagger, Postman v2.1, Insomnia v4, and HAR 1.2), plus secret-scrubbed reverse exporters for **OpenAPI 3.1**, **Postman v2.1**, and **HAR 1.2**.
  - Expanded codegen to **14 languages** (`cURL`, `JavaScript fetch`, `Node.js fetch`, `Axios`, `Python requests`, `Python httpx`, `Go`, `Rust reqwest`, `PHP cURL`, `Ruby Net::HTTP`, `C# HttpClient`, `Java HttpClient`, `HTTPie`, `PowerShell`) with a default-ON **Mask secrets** toggle, plus 1-click **TypeScript Interface**, **Zod Schema**, and **JSON Schema (Draft 2020-12)** response generators.
- 🔭 **Data-Driven, Dependency Chain & Workspace Suite Runners:**
  - Added RFC 4180 CSV & JSON dataset runner (up to 500 rows), visual `# @set` / `env.set` dependency graph with 1-click **Run Upstream Chain**, multi-file workspace `.http` suite runner (`http.sendFromFile` runtime variable chaining), **JUnit XML / Markdown / zero-`<script>` HTML** run report exporters, and **Benchmark Latency Histogram + Baseline Compare**.
- 🎨 **Response Studio, Environment Matrix, `Mod+K` Palette, Workspace Tree, History Pro & Cookie Jar CRUD:**
  - Upgraded Response Inspector with strictly sandboxed HTML/SVG Preview (`sandbox=""` + restrictive CSP), sortable CSV/TSV/JSON Table, 16-byte Hex Dump, live zero-`eval` JSONPath filter, and `Ctrl+F` search.
  - Added accessible `role="grid"` Environment Matrix with Orca Keyring secrets and unresolved `{{var}}` detection, `Mod+K` Command Palette in editors and sidebar, WAI-ARIA Workspace Tree (`.http`, `.graphql`, `.proto`), History Pro (pinning, pinned-safe FIFO retention, `Clear Unpinned`, in-place 2-run diff, redacted `.http` save), and full domain-grouped Cookie Jar CRUD (`cookies.set`, domain-scoped `cookies.clear`).
- ⚡ **gRPC Studio Pro, GraphQL WS Subscriptions, MCP Form Studio & Local Recording Proxy:**
  - **gRPC:** Server Reflection (`v1`/`v1alpha`), all 4 streaming modes (Unary, Server, Client, Bidi), gRPC-Web binary & text transports, multi-file workspace `.proto` resolution + 7 built-in Google Well-Known Types, and custom CA / mTLS TLS.
  - **GraphQL & Streams:** Live `graphql-transport-ws` subscriptions, expanded `.graphql` `# @auth` schemes, upgraded Schema Explorer, WebSocket subprotocol negotiation, and SSE `Last-Event-ID` resume.
  - **MCP & Proxy:** Full MCP Studio (`tools`, `resources`, `prompts`, auto-generated JSON-Schema tool forms, `202` notifications, redacted smoke `.http` export) and local HTTP/HTTPS `CONNECT` Recording Proxy with filtered `.http` export.
- 🔐 **Enterprise Auth Suite, Gated VM Scripts & Telemetry:**
  - Added AWS SigV4, HTTP Digest (RFC 7616), OAuth 1.0a (RFC 5849), OAuth 2.0 Device Code (RFC 8628) + PKCE (`S256`) with single-flight token deduplication, JWT Builder/Decoder (`HS256`/`HS384`/`HS512`, `RS256`, `ES256`), and `# @auth-default` inheritance.
  - Added opt-in sandboxed `# @pre-script` / `# @post-script` (`allowScripts: false` by default), `# @path` parameters, `< ./file.bin` raw binary uploads, TLS/certificate & redacted wire telemetry, and per-environment network overrides.

### 🛡️ Security, Protocol & Stability Hardening

- 🛡️ **End-to-End Keyring & Pattern Redaction:** Propagated Orca Keyring `secretValues` scrubbing (raw, URL-encoded, UTF-8 Base64, and JSON-escaped variants) across persisted History (`history.v1`), `sentWire`, `agent.buildBrief`/`agent.handoff`, HAR/CI/Postman/OpenAPI exports, Recording Proxy captures, and script logs; expanded redaction to cover multiline & truncated PEM private keys, truncated JSON bodies, non-default headers (`Referer`, `Location`, `X-Jwt`, `X-Sig`, etc.), URL `#fragment` secrets, passwordless userinfo tokens, and sensitive JSON primitive arrays.
- 🛡️ **Hardened Synchronous VM Sandbox:** Added a strict pre-execution JS lexer rejecting `async`, `await`, `for await`, and dynamic `import()` (including Unicode escapes, exotic line terminators, and regex-vs-division/Annex-B edge cases), `codeGeneration: { strings: false, wasm: false }`, `importModuleDynamically` denial, frozen VM-realm `Promise`/`queueMicrotask` lockdown, and control-character & `FORBIDDEN_KEYS` validation on `req`/`env` mutations.
- 🛡️ **Redirect, OAuth 2.0 & Proxy Loop Protection:** Stripped `SENSITIVE_HEADER_RE`, `X-Amz-*`, `Cookie`, `Authorization`, and API key headers across cross-origin HTTP and SSE redirects; enforced `followRedirects: false` on OAuth 2.0 POST token and device exchanges; enforced RFC 6761 `*.localhost` and full IPv4/IPv6 loopback `508 Loop Detected` checks in the Recording Proxy.
- 🛡️ **Strict Workspace Containment & Parser Guards:** Hardened `validateRelativeWorkspacePath`, `fs.realpathSync`, `isInsideRoot`, and `lstatSync`/`O_NOFOLLOW` checks before filesystem probes (blocking symlinks, Windows junctions, UNC paths, colons / NTFS Alternate Data Streams, and Windows reserved DOS device names); enforced ReDoS-safe `checkPatternSafety` in both OpenAPI Validator and MCP Studio; added YAML nesting depth cap (`64`) and prototype-pollution guards across YAML, Protobuf maps, CSV/JSON datasets, and importers; tightened sandboxed HTML/SVG preview & HTML report CSPs (`base-uri 'none'; form-action 'none'`).
- 🐛 **Protocol, Resource & Reliability Fixes:** Fixed CI Digest `auth-int` multipart parity (`FormData` materialization), AST-idempotent `.http` Bearer/Basic header extraction, in-place History 2-run diff rendering without focus/scroll loss, monorepo Next.js/Express route scanning, and gRPC/gRPC-Web/reflection error & abort cleanup (zero unhandled rejections, zero TCP/server handle leaks on mid-TLS/mid-CONNECT abort or `deactivate()`).

<details>
<summary><strong>✅ v2.0.0 Quality Gates Verified</strong></summary>

<br />

- **0** strict TypeScript errors across all **54** `.ts` files.
- **75/75** passing Orca plugin tests across 3 test files (including permanent Wave 2, Wave 4, and Round 1/Round 2 regression tests).
- **5/5** `scripts/ci-check.mjs` cross-OS verification checks and zero-issue `orca plugin validate` / `orca plugin check`.
- Resolved **27** Round 1 release review findings (`6be1123`), **5** Round 2 review findings (`1df7043`), and **25** Impeccable + Modern Web polish items (`0962250`).

</details>

---

## [1.2.0] - 2026-12-27

[![Minor](https://img.shields.io/badge/release-v1.2.0-0ea5e9?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/ff5bb07...cc90eb9)
[![Diff](https://img.shields.io/badge/diff-ff5bb07...cc90eb9-64748b?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/ff5bb07...cc90eb9)

> Pure-TypeScript gRPC/Protobuf unary inspection, browser OAuth 2.0 PKCE sign-in, abort-aware `# @sleep`/`# @retry` flow control, and HAR 1.2 + Insomnia v4 collection importers.

### ✨ Added

- 🔄 **HAR 1.2 & Insomnia v4 Importers:** Convert browser DevTools `.har` recordings (auto-filtering static assets/preflights, stripping browser cookies & noise headers, extracting `@baseUrl`) and Insomnia v4 JSON/YAML exports (nested folders, environments, auth, bodies) directly into `.http` files.
- 🌐 **Flow Control Directives (`# @sleep` & `# @retry`):** Abort-aware pre-request delays (`# @sleep 500ms` / `2s`) and automatic retries with backoff (`# @retry 3 500ms`, honoring `Retry-After` and `AbortSignal`), editable in the Tests tab and mirrored in exported CI `.mjs` scripts.
- 🔐 **OAuth 2.0 Authorization Code + PKCE (`S256`):** One-click browser sign-in flow using `shell.openExternal`, one-shot `127.0.0.1` loopback callback listener, constant-time `state` verification (`crypto.timingSafeEqual`), automatic code exchange, worker-only token caching, and seamless refresh-token renewal.
- ⚡ **Zero-Dependency gRPC / Protobuf Unary Inspector:** Pure TypeScript `.proto` parser + binary wire encoder/decoder (`int32`/`int64`/`sint32`/`sint64`/`bool`/`float`/`double`/`string`/`bytes`/`enum`/nested messages/`repeated`/packed/`map`/`oneof`) running over Node `http2` (`h2c` & TLS with custom CA/mTLS, bounded gzip decompression, and `grpc-status`/trailers display).

### 🐛 Hardened

- 🛡️ Resolved Round 1 review findings across flow directive RPC/3-way merge, gRPC framing, Protobuf wire codec bounds, and HAR/Insomnia/PKCE security hardening (`cc90eb9`).

---

## [1.1.0] - 2026-12-27

[![Minor](https://img.shields.io/badge/release-v1.1.0-0ea5e9?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/5d9fa5f...ff5bb07)
[![Diff](https://img.shields.io/badge/diff-5d9fa5f...ff5bb07-64748b?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/5d9fa5f...ff5bb07)

> AI/LLM SSE stream reassembly, MCP Streamable HTTP inspection, zero-dependency CI `.mjs` test export, click-to-assert/capture JSON, OAuth 2.0, forward proxy/mTLS, and full Dark + Light theme parity.

### ✨ Added

- 🌐 **Click-to-Assert, Click-to-Capture & Structured `# @expect` Builder:** Interactive JSON leaf selection in `.http` responses to insert `# @expect json ...`, `# @set ...`, or copy JSONPaths (including quoted bracket paths for keys with hyphens, dots, or spaces), paired with a visual rule editor and live JSONPath `<datalist>` autocomplete.
- 🤖 **Collection Run Report & Batch Agent Handoff:** Structured pass/fail summary dialog after `Run All` with 1-click secret-redacted **Fix Failed Requests with Agent**.
- 🤖 **AI / LLM SSE Stream Reassembler:** Live TTFT, chunks/sec, and assembled output for OpenAI Chat Completions, OpenAI Responses API, Anthropic Messages, and Google Gemini (including `reasoning_content` / `thinking` deltas).
- 🤖 **MCP Streamable HTTP Server Inspector:** `initialize`, `tools/list`, `resources/list`, and `tools/call` over JSON-RPC and multi-line `text/event-stream` responses with `Mcp-Session-Id` propagation.
- 🧬 **GraphQL Studio Auth & Codegen:** Dedicated `Auth` tab persisted via `# @auth` directives (with 3-way conflict merge), shared with Schema Introspection, plus 6-language Codegen modal and click-to-copy JSONPath.
- 🔄 **Zero-Dependency CI Exporter:** Export `.http` suites + pinned Golden Contracts as runnable `node --test` `.mjs` scripts (supporting `raw`, `form`, `multipart`, OAuth 2.0, `# @set`, `# @expect`, `{{$hmac}}`, and secret scrubbing) + GitHub Actions workflow YAML.
- 🌐 **OpenAPI → Local Mock Routes & Demo Mock Onboarding:** Generate live loopback mock routes from OpenAPI 3.x / Swagger 2.0 YAML or JSON, plus 1-click **Demo Mock** starter routes (`Env: demo`).
- 🔐 **OAuth 2.0, Header/Cookie/Status Captures & Dynamic Helpers:** Worker-cached OAuth 2.0 (`client_credentials` and `refresh_token`), `# @set` captures for `header.<name>`, `cookie.<name>`, and `status`, plus `{{$base64}}`, `{{$env}}`, `{{$hmac}}`, and `{{$randomInt}}` with nested `{{...}}` support.
- 🔐 **Proxy, Custom CA & mTLS Settings:** Outbound HTTP forward proxy and HTTPS `CONNECT` TLS tunneling, plus workspace-contained `customCaPath`, `clientCertPath`, and `clientKeyPath`.
- 🎨 **Resizable Split Panes, Light Mode & Host Accent Bridge:** Keyboard- and pointer-capture accessible splitters with `localStorage` persistence; full Light + Dark theme parity derived dynamically from Orca's live accent tokens (68/68 WCAG AA contrast pairs, 0 Impeccable hits).

### 🛡️ Security & Hardening

- 🛡️ Real `tls.connect` over HTTPS `CONNECT` tunnels with custom CA / SNI (including IPv6 bracket handling) and full abort/timeout socket cleanup.
- 🛡️ Dangling symlink & junction write protection (`lstatSync` segment scan + `O_NOFOLLOW`) in `safeWriteWorkspaceFile`.
- 🛡️ `skipTemplate` protection so MCP tool arguments, form/multipart values, and OAuth bodies never mutate literal `{{...}}` or dynamic helpers.
- 🛡️ Redacted & fenced agent handoff notes, interactive JSON depth/node caps, and rAF-throttled bounded LLM stream rendering.

---

## [1.0.0] - 2026-12-26

[![Initial Release](https://img.shields.io/badge/release-v1.0.0-10b981?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/ca3a54d...5d9fa5f)
[![Diff](https://img.shields.io/badge/diff-ca3a54d...5d9fa5f-64748b?style=flat-square)](https://github.com/zdraveski/IGM-API-Studio/compare/ca3a54d...5d9fa5f)

> First production-hardened public release of **API Studio for Orca** — Git-native, zero-dependency API engineering built directly inside Orca.

### 🎉 Initial Public Release

- 🌐 **Visual `.http` / `.rest` & `.graphql` Custom Editors:** Lossless bidirectional sync beside Orca's `Source` tab with 3-way conflict merge, Undo/Redo, abortable requests, quick scratchpad, and 4 body modes (`raw`, `json`, `form`, `multipart`).
- 🔭 **Response Inspector & Contract Testing:** Timing waterfall, response diff viewer, pinned Golden Contracts, p95 latency benchmark, and binary image/payload preview.
- 🔄 **Discovery, Importers & Codegen:** Workspace route auto-scanner (Next.js, Express, FastAPI, Go, OpenAPI), OpenAPI/Postman/cURL importers, and 6-language codegen.
- 🔐 **Environments, Secrets & Cookies:** Worktree-aware `.env*` / `http-client.env.json` environments, Orca OS Keyring encrypted secrets, and an automatic RFC 6265 domain Cookie Jar.
- 🤖 **Live Streams, Local Mock & Agent Handoff:** WebSocket/SSE tester, local `127.0.0.1` webhook catcher & multi-route mock server, and 1-click secret-redacted handoff to Orca coding agents.

<details>
<summary><strong>🧱 Pre-1.0 Development Foundation (<code>v0.1.0</code> & <code>v0.2.0</code>, 2026-12-26)</strong></summary>

<br />

- **`v0.2.0`** ([`b341619`](https://github.com/zdraveski/IGM-API-Studio/commit/b341619)) — Added GraphQL Studio, repo route scanner, OpenAPI YAML parser, Cookie Jar, multipart uploads, multi-route mock server, 6-language codegen, p95 benchmark, and Golden Contract diff.
- **`v0.1.0`** ([`ca3a54d`](https://github.com/zdraveski/IGM-API-Studio/commit/ca3a54d)) — Initial API Studio plugin scaffold, `.http` parser/serializer, HTTP request runner, and Orca sidebar panel.

</details>

---

> [!NOTE]
> **Upgrading & Verifying Locally**
>
> Update API Studio from Orca's **Plugins** panel or run `node scripts/ci-check.mjs && orca plugin test .` inside a local clone to verify all `5/5` CI checks and `88/88` plugin tests.

<!-- Markdown Reference Links (Verified Tags & Commits) -->
[Unreleased]: https://github.com/zdraveski/IGM-API-Studio/compare/v2.0.2...HEAD
[2.0.2]: https://github.com/zdraveski/IGM-API-Studio/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/zdraveski/IGM-API-Studio/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/zdraveski/IGM-API-Studio/compare/cc90eb9...v2.0.0
[1.2.0]: https://github.com/zdraveski/IGM-API-Studio/compare/ff5bb07...cc90eb9
[1.1.0]: https://github.com/zdraveski/IGM-API-Studio/compare/5d9fa5f...ff5bb07
[1.0.0]: https://github.com/zdraveski/IGM-API-Studio/compare/ca3a54d...5d9fa5f
