# Security Policy

## Execution Model & Capabilities

API Studio runs as an Orca `trusted-worker` plugin with zero third-party runtime dependencies (`0` npm packages). It requests only the minimal capabilities needed for its features:

- `workspace:read` / `workspace:write` — scan worktree `.http`/`.env`/route files and write exported `.http`, `.mjs`, or workflow files inside the active workspace.
- `agent:launch` — start the user's chosen Orca coding agent with redacted debugging/types/tests briefs on explicit user click.
- `storage:own` — store redacted request history, custom environments, golden contract snapshots, cookies, and mock routes inside the plugin's isolated storage folder.
- `secrets:own` — store secret variables (`{{API_TOKEN}}`, etc.) in Orca's OS-keyring encrypted secret store.
- `settings:own` — read user-configured timeouts, redirect rules, proxy URL, and workspace-relative TLS PEM paths.
- `notifications:show` — display local completion notifications.

## Security Boundaries Enforced in Code

- **Zero Telemetry / Zero External Calls:** API Studio sends network traffic only to URLs explicitly requested by the user (or the user's configured OAuth 2.0 token / proxy / MCP / GraphQL endpoint).
- **Automatic Secret Redaction:** Sensitive headers (`Authorization`, `Cookie`, `X-API-Key`, signatures), query parameters, URL userinfo, JSON/form secret keys, redirect hops, and Agent handoff notes are redacted before writing to History storage or Agent briefs. Exported CI `.mjs` scripts scrub literal auth/header/URL secrets to `{{ENV_VAR}}` placeholders pulled from `process.env`.
- **OAuth 2.0 Isolation:** Access tokens are cached in worker memory only (keyed with SHA-256 digests of `clientSecret` and `refreshToken`), invalidated on secret changes, and never returned raw across IPC to UI frames.
- **Workspace Path Containment:** Multipart uploads (`< ./file`), `http.sendFromFile`, workspace file exports (`safeWriteWorkspaceFile`), and custom CA / mTLS PEM paths verify real paths via `fs.realpathSync`, reject symlink segments (`fs.lstatSync` + `O_NOFOLLOW`), and block directory traversal outside the active workspace.
- **Loopback-Only Mock & Webhook Server:** The local mock/webhook server binds exclusively to `127.0.0.1` and enforces body caps (`256 KB` incoming / `16 KB` stored per hit).
- **Safe Redirect & Compression Handling:** Cross-origin redirects strip `Authorization`, `Proxy-Authorization`, `Cookie`, `Host`, and API key headers; redirect loops are blocked; gzip/brotli decompression is capped (`512 KB` capture / `4 MB` raw drain) to prevent decompression bombs.
- **Safe UI Rendering:** All isolated UI frames render text via `.textContent` (no `innerHTML` sinks) and cap interactive JSON DOM depth/nodes.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories or by contacting the maintainer (`zdraveski`) before opening a public issue.
