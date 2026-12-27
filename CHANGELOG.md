# Changelog

All notable changes to API Studio for Orca are documented in this file.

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
