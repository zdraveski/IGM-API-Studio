# Security Policy

## Execution Model, Supply Chain & Capabilities

API Studio runs as an Orca `trusted-worker` plugin with isolated UI frames (`frame: "isolated"`) and **zero third-party runtime npm dependencies (`0` external packages)**. It sends **zero telemetry** and makes outbound network requests exclusively to URLs explicitly initiated by the user (or the user's configured OAuth 2.0, proxy, MCP, gRPC, or GraphQL endpoints).

API Studio requests only the **7** minimal Orca capabilities required for its functionality:

- `workspace:read` — scan active workspace `.http`/`.rest`, `.graphql`/`.gql`, `.proto`, `.env*`, `http-client.env.json`, and route handler files.
- `workspace:write` — write imported/exported `.http`, `.graphql`, `.mjs`, OpenAPI/Postman/HAR, and report files strictly inside the active workspace.
- `agent:launch` — start the user's chosen Orca coding agent with secret-redacted debugging, types, tests, contract, performance, or OpenAPI drift briefs on explicit user click.
- `storage:own` — store redacted request history, custom environments, Golden Contract snapshots, cookies, and local mock routes inside isolated plugin storage.
- `secrets:own` — store secret variables (`{{API_TOKEN}}`, client secrets, signing keys, etc.) in Orca's OS-keyring encrypted secret store.
- `settings:own` — read user-configured timeouts, redirect rules, proxy URL, workspace-relative TLS PEM paths, and the opt-in `allowScripts` gate.
- `notifications:show` — display local completion notifications.

---

## Security Invariants Enforced in Code

### 1. End-to-End Orca Keyring Secret & Pattern Redaction
- **Keyring `secretValues` Scrubbing:** Active secrets (length `>= 6`) stored in Orca's OS Keyring (`secrets:own`) are scrubbed across **raw**, **URL-encoded** (`%20` and `+`), **UTF-8 Base64**, and **JSON-escaped** variants before writing to persisted History (`history.v1`), `sentWire` snapshots, `agent.buildBrief` / `agent.handoff`, HAR 1.2 / Postman v2.1 / OpenAPI 3.1 / standalone CI `.mjs` exports, Recording Proxy snapshots, and script logs/errors.
- **Comprehensive Structural & Pattern Redaction (`src/shared/redaction.ts`):**
  - **Private Keys:** Strips both complete and truncated multiline PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----` -> `[REDACTED_PRIVATE_KEY]`).
  - **Headers:** Redacts all headers matching `SENSITIVE_HEADER_RE` (`Authorization`, `Cookie`, `X-API-Key`, `X-Jwt`, `X-Sig`, `X-HMAC-*`, CSRF/XSRF, session, credential, access-key headers) and scrubs inline URLs, JWTs, auth tokens, and `secretValues` inside non-default headers such as `Referer`, `Location`, or custom metadata headers.
  - **URLs & `#fragment`:** Redacts sensitive query parameters (`api_key`, `token`, `access_token`, `refresh_token`, `id_token`, `code`, `client_assertion`, AWS SigV4 / OAuth signatures, etc.), sensitive parameters inside URL `#fragment` strings, and URL userinfo (including passwordless tokens like `https://sk_live_...@host`).
  - **Bodies & Arrays:** Recursively redacts sensitive JSON keys (including primitive string/number elements inside sensitive JSON arrays), JSON-escaped key-value pairs inside stringified or truncated JSON bodies, form-encoded credentials, and GraphQL literal secret arguments.
- **Default-ON Codegen Secret Masking:** Code generation modals in both HTTP Studio and GraphQL Studio default to **Mask secrets: ON** (`maskSecrets: true`), replacing credentials and sensitive headers with safe placeholders before copying snippets.

### 2. Synchronous Isolated VM Script Sandbox (`# @pre-script` / `# @post-script`)
- **Disabled by Default:** The `allowScripts` plugin setting defaults to `false`; untrusted repositories cannot execute embedded script blocks without explicit user opt-in.
- **Strict Synchronous Lexer Gate:** Before constructing a `node:vm` context, a dedicated JavaScript lexer rejects `async`, `await`, `for await`, and dynamic `import()`—handling Unicode identifier escapes (`\u...`), exotic line terminators, comments, template literals, regex-vs-division contexts, and Annex-B edge cases.
- **VM & Bridge Isolation (`src/worker/script-runner.ts`):**
  - Contexts are created with `codeGeneration: { strings: false, wasm: false }` (blocking `eval`, `new Function`, and `WebAssembly`); dynamic `import()` is rejected ahead of compilation by the synchronous lexer (and Node VM contexts without `--experimental-vm-modules` cannot invoke dynamic import loaders).
  - VM-realm `Promise` and `queueMicrotask` are locked down and frozen to prevent microtask starvation or async-hook corruption.
  - All exposed APIs (`env`, `req`, `res`, `assert`, `crypto`, `console`) are constructed strictly inside the VM realm over a primitive-string-only host bridge so host prototypes and `Function` constructors are unreachable; thrown hostile objects/Proxies are formatted inside the VM timeout (`50..5000ms`).
  - All `req` and `env` mutations enforce strict validation, rejecting control characters / CRLF header injection and prototype-pollution keys (`FORBIDDEN_KEYS`: `__proto__`, `constructor`, `prototype`).

### 3. Network, Redirect, OAuth 2.0 & Recording Proxy Defenses
- **Cross-Origin Redirect Credential Stripping:** On every cross-origin 3xx redirect hop (in both HTTP execution and SSE streaming), `Authorization`, `Proxy-Authorization`, `Cookie`, `Host`, all `X-Amz-*` headers, configured API key headers, and all headers matching `SENSITIVE_HEADER_RE` are stripped automatically.
- **OAuth 2.0 Hardening:**
  - All OAuth 2.0 POST token and device authorization requests enforce `followRedirects: false` so client secrets, authorization codes, and device codes are never redirected to third-party origins.
  - Access tokens are cached strictly in worker memory (keyed with SHA-256 digests of `clientSecret`/`refreshToken`), deduplicated via single-flight locking, invalidated immediately on secret updates, and never returned raw across IPC to UI frames.
  - Authorization Code + PKCE (`S256`) uses a one-shot `127.0.0.1` loopback listener with constant-time `state` verification (`crypto.timingSafeEqual`).
- **Loopback-Only Local Servers & Recording Proxy `508` Loop Guard:**
  - Both the Webhook/Mock server and Recording Proxy bind exclusively to `127.0.0.1` with strict body/entry capture limits.
  - The Recording Proxy records HTTPS `CONNECT` tunnel metadata without performing TLS MITM interception and enforces **`508 Loop Detected`** against self-routing loops across RFC 6761 `*.localhost` names and all IPv4/IPv6 loopback addresses (including alternate IPv4 encodings such as `127.1`, hex/integer forms, and IPv4-mapped IPv6 `::ffff:127.0.0.1`).
- **Bounded Decompression & Socket Cleanup:** Gzip/brotli decompression is capped (`512 KB` capture / `4 MB` raw drain) to prevent decompression bombs, and abort/timeout paths destroy all TCP, TLS, and HTTP/2 handles cleanly.

### 4. Strict Workspace Path Containment
- Every workspace file read and write—including `safeWriteWorkspaceFile`, `http.sendFromFile`, `< ./file.bin` raw binary uploads, multipart uploads, `.proto` import loading, `workspace.openFile`, and custom CA / mTLS PEM paths—validates inputs via `validateRelativeWorkspacePath`, resolves canonical paths with `fs.realpathSync`, and enforces `isInsideRoot` plus segment-level `fs.lstatSync` and `O_NOFOLLOW` checks **before** probing the filesystem.
- Explicitly blocks directory traversal (`..`), symlinks, Windows directory junctions, absolute and UNC paths, colons (`:`) including drive letters and Windows NTFS Alternate Data Streams (ADS), trailing dots/spaces, and Windows reserved DOS device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`).

### 5. Parser, Schema & Input DoS Protections
- **ReDoS-Safe Pattern Validation (`checkPatternSafety`):** Untrusted OpenAPI / JSON Schema regex `pattern` rules in both the OpenAPI Response Validator and MCP Studio auto-generated tool forms are statically checked before `RegExp` compilation, rejecting nested/overlapping quantifiers, excessive pattern lengths (`> 200` chars), excessive quantifier bounds, and oversized input strings (`> 4096` chars).
- **Depth Caps & Prototype-Pollution Prevention:** YAML parsing enforces `MAX_YAML_DEPTH = 64`, OpenAPI `$ref` validation enforces cycle and depth caps (`16`), `.proto` imports cap nesting depth (`8`), and `FORBIDDEN_KEYS` (`__proto__`, `constructor`, `prototype`) are blocked across YAML parsing, Protobuf maps, CSV/JSON datasets, JSONPath evaluation, runtime variables, and all importers.

### 6. Safe UI Rendering & Sandboxed Previews
- All isolated UI frames render untrusted content exclusively through `.textContent` (zero `innerHTML` sinks) and cap interactive JSON tree DOM depth and node counts.
- Untrusted HTML and SVG responses in Response Studio render strictly inside `<iframe sandbox="">` with an injected restrictive Content Security Policy (`default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none';`).
- Exported HTML collection run reports contain zero `<script>` tags, strictly escape all dynamic values, and ship with `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';">`.

---

## Reporting a Vulnerability

Please report security issues privately via [GitHub Security Advisories](https://github.com/zdraveski/IGM-API-Studio/security/advisories/new) or by contacting the maintainer (`zdraveski`) directly before opening a public issue.
