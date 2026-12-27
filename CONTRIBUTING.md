# Contributing to API Studio for Orca

Thanks for contributing to **API Studio**! This repository is built to stay fast, auditable, offline-first, and Git-native inside Orca.

---

## Core Engineering Rules

All contributions must preserve these non-negotiable architectural invariants:

1. **Zero external runtime dependencies (`0` npm packages)**
   - Do not add `node_modules` runtime dependencies or introduce a `package.json` runtime dependency tree.
   - Implement parsers, wire codecs, YAML/Protobuf/HTTP/GraphQL utilities, and exporters in pure TypeScript (`src/shared/**`) or using Node 22.18+ standard built-ins inside `src/worker/**`.

2. **Strict, erasable TypeScript only**
   - `tsconfig.json` extends `.orca/types/tsconfig.json` with `"strict": true` and must pass with **0 errors**.
   - Every `src/**/*.ts` file must also pass Node 22.18+ `stripTypeScriptTypes(src, { mode: 'strip' })`. Avoid non-erasable TypeScript constructs such as `enum`, `namespace`, and constructor parameter properties (`constructor(private x: number)`). Prefer `type` unions, `as const` objects, and explicit field declarations.

3. **Zero `node:*` imports in browser frames**
   - Code under `src/editor/**`, `src/graphql-editor/**`, `src/panel/**`, and `src/shared/**` executes in Orca's isolated browser frames (`frame: "isolated"`).
   - Never import `node:*` modules in those directories (type-only imports excluded, though still avoid unnecessary coupling). Only `src/worker.ts` and `src/worker/**` may import `node:*`.

4. **Zero `innerHTML` sinks**
   - Render all UI text and structured output using safe DOM APIs (`.textContent`, `document.createElement`, `append`, etc.). Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `document.write`.
   - Untrusted HTML/SVG previews must stay inside `<iframe sandbox="">` with a restrictive CSP (`default-src 'none'`).

5. **Security & RPC parity invariants**
   - Maintain **100% RPC parity**: every `orca.plugin.request(...)` in UI/shared code must match an `orca.panels.handle(...)` in `src/worker.ts` (and vice versa).
   - Route all workspace file reads/writes through `validateRelativeWorkspacePath` / `safeWriteWorkspaceFile` so symlinks, junctions, traversal (`..`), and Windows ADS/device paths stay blocked.
   - Scrub secrets via `src/shared/redaction.ts` before persisting history, exporting collections/reports, or launching agent handoff briefs. See [`SECURITY.md`](./SECURITY.md) for the complete security architecture.

---

## Repository Layout

| Path | Runtime | Responsibility |
| --- | --- | --- |
| `src/worker.ts`, `src/worker/**` | Node (`trusted-worker`) | HTTP/2, gRPC, OAuth 2.0, crypto signing, VM script sandbox, recording proxy, webhook/mock server, workspace scanners |
| `src/editor/**` | Isolated browser frame | Visual `.http` / `.rest` custom editor, bidirectional 3-way sync, runner modal, environment matrix, telemetry |
| `src/graphql-editor/**` | Isolated browser frame | Visual `.graphql` / `.gql` custom editor, Schema Explorer, live `graphql-transport-ws` subscriptions |
| `src/panel/**` | Isolated browser frame | API Studio sidebar panel (workspace tree, gRPC Studio, MCP Studio, proxy, cookies, history, mock/webhook) |
| `src/shared/**` | Shared (browser + worker) | Zero-dep parsers (`.http`, `.proto`, YAML), OpenAPI validator/sync, importers/exporters, codegen, redaction, UI components |
| `examples/**` | Workspace starter kit | Zero-secret runnable `.http`, `.graphql`, `.proto`, and OpenAPI 3.1 examples |
| `scripts/ci-check.mjs` | Node 22.18+ | Cross-OS syntax, browser-ESM isolation, manifest, RPC parity, and pure-Node integration verification |

---

## Prerequisites & Local Dev

- **Node.js `>= 22.18`** (required for `module.registerHooks` and `stripTypeScriptTypes` in `scripts/ci-check.mjs`)
- **Orca `>= 1.4.291`** with the `orca` CLI available on your `PATH`

For live hot-reload inside Orca while editing:

```sh
orca plugin dev watch .
```

---

## Required Verification Commands

Run the full validation suite before opening a pull request:

```sh
# 1. Full Orca plugin test suite
orca plugin test .

# 2. Zero-dependency TS strip, browser-ESM isolation, manifest, RPC parity & integration suite
node scripts/ci-check.mjs

# 3. Orca manifest validation (JSON)
orca plugin validate . --json

# 4. Orca static plugin check (JSON)
orca plugin check . --json

# 5. Strict TypeScript type-check (0 errors)
npx -y -p typescript tsc --noEmit
```

---

## Pull Request Checklist

- [ ] **Zero external runtime dependencies** — no third-party runtime packages added.
- [ ] **Erasable strict TypeScript** — `npx -y -p typescript tsc --noEmit` and `node scripts/ci-check.mjs` pass with 0 errors.
- [ ] **Browser frame safety** — no `node:*` imports in `src/editor/**`, `src/graphql-editor/**`, `src/panel/**`, or `src/shared/**`, and zero `innerHTML` sinks.
- [ ] **All checks green** — `orca plugin test .`, `node scripts/ci-check.mjs`, `orca plugin validate . --json`, `orca plugin check . --json`, and `npx -y -p typescript tsc --noEmit` all pass.
- [ ] **Regression tests added** — new features and bug fixes include focused unit or integration tests.
- [ ] **No real secrets committed** — examples, tests, and screenshots use placeholder variables (`{{API_TOKEN}}`) or local loopback fixtures only.
- [ ] **UI parity (when touching UI)** — verified in both Dark and Light themes with keyboard navigation and ARIA semantics intact.
