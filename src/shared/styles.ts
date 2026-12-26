export function mountStudioStyles(title: string): void {
  document.title = title

  if (!document.querySelector('meta[name="color-scheme"]')) {
    const meta = document.createElement('meta')
    meta.name = 'color-scheme'
    meta.content = 'light dark'
    document.head.append(meta)
  }

  const style = document.createElement('style')
  style.textContent = `
:root {
  color-scheme: light dark;
  --as-bg: var(--orca-background, light-dark(#ffffff, #111214));
  --as-fg: var(--orca-foreground, light-dark(#111827, #e5e7eb));
  --as-card: var(--orca-card, light-dark(#f8fafc, #181a1f));
  --as-muted: var(--orca-muted, light-dark(#f1f5f9, #22252c));
  --as-muted-fg: var(--orca-muted-foreground, light-dark(#475569, #9ca3af));
  --as-border: var(--orca-border, light-dark(#cbd5e1, #2c303a));
  --as-input: var(--orca-input, light-dark(#cbd5e1, #323744));
  --as-primary: var(--orca-primary, light-dark(#2563eb, #3b82f6));
  --as-primary-fg: var(--orca-primary-foreground, #ffffff);
  --as-secondary: var(--orca-secondary, light-dark(#f1f5f9, #272b34));
  --as-secondary-fg: var(--orca-secondary-foreground, light-dark(#0f172a, #e5e7eb));
  --as-accent: var(--orca-accent, light-dark(#e2e8f0, #262c38));
  --as-accent-fg: var(--orca-accent-foreground, light-dark(#0f172a, #f3f4f6));
  --as-danger: var(--orca-destructive, light-dark(#dc2626, #ef4444));
  --as-danger-fg: var(--orca-destructive-foreground, #ffffff);
  --as-ring: var(--orca-ring, light-dark(#2563eb, #60a5fa));
  --as-radius: var(--orca-radius, 6px);
  --as-sans: var(--orca-font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --as-mono: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);

  --as-ok: light-dark(#15803d, #4ade80);
  --as-ok-bg: light-dark(rgba(21, 128, 61, 0.12), rgba(74, 222, 128, 0.14));
  --as-warn: light-dark(#b45309, #fbbf24);
  --as-warn-bg: light-dark(rgba(180, 83, 9, 0.12), rgba(251, 191, 36, 0.14));
  --as-err: light-dark(#b91c1c, #f87171);
  --as-err-bg: light-dark(rgba(185, 28, 28, 0.12), rgba(248, 113, 113, 0.14));
  --as-info: light-dark(#1d4ed8, #60a5fa);
  --as-info-bg: light-dark(rgba(29, 78, 216, 0.12), rgba(96, 165, 250, 0.14));
  --as-violet: light-dark(#6d28d9, #c084fc);
  --as-violet-bg: light-dark(rgba(109, 40, 217, 0.12), rgba(192, 132, 252, 0.14));
  scrollbar-color: var(--as-input) transparent;
}

html.light {
  color-scheme: light;
}

html.dark {
  color-scheme: dark;
}

* {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  inline-size: 100%;
  block-size: 100%;
  overflow: hidden;
  background: var(--as-bg);
  color: var(--as-fg);
  font: 13px/1.45 var(--as-sans);
  -webkit-font-smoothing: antialiased;
}

body {
  container: ed-root / inline-size;
}

button, input, select, textarea {
  font: inherit;
  color: inherit;
}

button {
  cursor: pointer;
  border: 1px solid var(--as-border);
  background: var(--as-secondary);
  color: var(--as-secondary-fg);
  border-radius: var(--as-radius);
  padding: 5px 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  line-height: 1.2;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease;
}

button:hover:not(:disabled) {
  background: var(--as-accent);
  color: var(--as-accent-fg);
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
textarea:focus-visible {
  outline: 2px solid var(--as-ring);
  outline-offset: 1px;
}

button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

button.primary {
  background: var(--as-primary);
  color: var(--as-primary-fg);
  border-color: transparent;
  font-weight: 600;
}

button.primary:hover:not(:disabled) {
  filter: brightness(1.08);
  background: var(--as-primary);
  color: var(--as-primary-fg);
}

button.danger {
  color: var(--as-err);
  border-color: var(--as-border);
  background: transparent;
}

button.danger:hover:not(:disabled) {
  background: var(--as-err-bg);
  border-color: var(--as-err);
}

button.ghost {
  border-color: transparent;
  background: transparent;
  color: var(--as-muted-fg);
}

button.ghost:hover:not(:disabled) {
  background: var(--as-accent);
  color: var(--as-fg);
}

button.sm {
  padding: 3px 7px;
  font-size: 11.5px;
}

input[type="text"],
input[type="url"],
input[type="password"],
input[type="number"],
input[type="search"],
select,
textarea {
  background: var(--as-bg);
  border: 1px solid var(--as-input);
  border-radius: var(--as-radius);
  padding: 5px 8px;
  min-inline-size: 0;
}

textarea.code,
pre.code,
.mono {
  font-family: var(--as-mono);
  font-size: 12px;
  line-height: 1.5;
}

textarea.code {
  inline-size: 100%;
  resize: vertical;
  tab-size: 2;
}

.scroll {
  overflow: auto;
  scrollbar-gutter: stable;
  overscroll-behavior: contain;
}

.muted {
  color: var(--as-muted-fg);
}

.row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-inline-size: 0;
}

.row.wrap {
  flex-wrap: wrap;
}

.spacer {
  flex: 1 1 auto;
}

/* Badges */
.badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-family: var(--as-mono);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  flex: none;
}

.m-GET { color: var(--as-ok); background: var(--as-ok-bg); }
.m-POST { color: var(--as-warn); background: var(--as-warn-bg); }
.m-PUT { color: var(--as-info); background: var(--as-info-bg); }
.m-PATCH { color: var(--as-violet); background: var(--as-violet-bg); }
.m-DELETE { color: var(--as-err); background: var(--as-err-bg); }
.m-HEAD, .m-OPTIONS { color: var(--as-muted-fg); background: var(--as-muted); }

.st-2xx { color: var(--as-ok); background: var(--as-ok-bg); }
.st-3xx { color: var(--as-info); background: var(--as-info-bg); }
.st-4xx { color: var(--as-warn); background: var(--as-warn-bg); }
.st-5xx, .st-err { color: var(--as-err); background: var(--as-err-bg); }

/* Accessible Tabs (Modern Web Guidance compliant: underline via ::after border, no size jump) */
.tablist {
  display: flex;
  align-items: stretch;
  gap: 2px;
  overflow-x: auto;
  border-block-end: 1px solid var(--as-border);
  padding-inline: 8px;
  flex: none;
  scrollbar-width: none;
}

.tablist::-webkit-scrollbar {
  display: none;
}

.tablist [role="tab"] {
  position: relative;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--as-muted-fg);
  padding: 7px 10px;
  font-size: 12px;
  flex: none;
}

.tablist [role="tab"]:hover {
  color: var(--as-fg);
  background: transparent;
}

.tablist [role="tab"][aria-selected="true"] {
  color: var(--as-fg);
}

.tablist [role="tab"][aria-selected="true"]::after {
  content: "";
  position: absolute;
  inset: auto 0 0;
  border-block-end: 2px solid var(--as-primary);
}

/* Key-Value Table */
.kv-table {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr) minmax(0, 1.4fr) 26px;
  gap: 5px;
  align-items: center;
}

.kv-table input[type="text"] {
  padding: 4px 7px;
  font-family: var(--as-mono);
  font-size: 12px;
}

/* Cards & Lists */
.card {
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 10px;
}

.list-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border-radius: var(--as-radius);
  border: 1px solid transparent;
  background: transparent;
  inline-size: 100%;
  text-align: start;
  justify-content: flex-start;
  min-inline-size: 0;
}

.list-item:hover {
  background: var(--as-accent);
}

.list-item.active {
  background: var(--as-accent);
  border-color: var(--as-primary);
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-inline-size: 0;
}

/* Code / Response Block */
pre.code-view {
  margin: 0;
  padding: 10px;
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  font-family: var(--as-mono);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
}

/* Timing Waterfall */
.waterfall {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr) 58px;
  gap: 6px 10px;
  align-items: center;
  font-size: 12px;
}

.wf-track {
  position: relative;
  block-size: 10px;
  background: var(--as-muted);
  border-radius: 999px;
  overflow: clip;
}

.wf-bar {
  position: absolute;
  inset-block: 0;
  border-radius: 999px;
  min-inline-size: 3px;
}

/* Diff View */
.diff-box {
  font-family: var(--as-mono);
  font-size: 12px;
  line-height: 1.45;
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  overflow: auto;
}

.diff-line {
  display: grid;
  grid-template-columns: 36px 36px 18px minmax(0, 1fr);
  padding: 0 6px;
  white-space: pre-wrap;
  word-break: break-word;
}

.diff-line .ln {
  color: var(--as-muted-fg);
  user-select: none;
  text-align: end;
  padding-inline-end: 6px;
  font-size: 11px;
}

.diff-add { background: var(--as-ok-bg); color: var(--as-ok); }
.diff-remove { background: var(--as-err-bg); color: var(--as-err); }

/* JSON Syntax Highlighting */
.tok-key { color: light-dark(#0369a1, #7dd3fc); }
.tok-str { color: light-dark(#15803d, #86efac); }
.tok-num { color: light-dark(#b45309, #fcd34d); }
.tok-bool { color: light-dark(#7c3aed, #c4b5fd); font-weight: 600; }
.tok-null { color: var(--as-muted-fg); font-style: italic; }

.rail-dot {
  inline-size: 7px;
  block-size: 7px;
  border-radius: 999px;
  flex: none;
}
.rail-dot.ok { background: var(--as-ok); }
.rail-dot.err { background: var(--as-err); }

/* Native Modal Dialog */
dialog {
  padding: 0;
  border: 1px solid var(--as-border);
  border-radius: calc(var(--as-radius) + 2px);
  background: var(--as-card);
  color: var(--as-fg);
  max-inline-size: min(560px, 92vw);
  inline-size: 100%;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
}

dialog:modal {
  overscroll-behavior: contain;
}

dialog::backdrop {
  background: rgba(0, 0, 0, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}

.dialog-body {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dialog-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

/* Toast Banner */
.toast {
  position: fixed;
  inset: auto 12px 12px auto;
  margin: 0;
  background: var(--as-card);
  border: 1px solid var(--as-primary);
  color: var(--as-fg);
  padding: 7px 12px;
  border-radius: var(--as-radius);
  font-size: 12px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  z-index: 50;
}

/* Editor Shell */
.ed-shell {
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr);
  block-size: 100%;
  inline-size: 100%;
}

.ed-rail {
  border-inline-end: 1px solid var(--as-border);
  background: var(--as-card);
  display: flex;
  flex-direction: column;
  min-block-size: 0;
}

.ed-main {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  min-inline-size: 0;
  min-block-size: 0;
}

.ed-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  min-inline-size: 0;
  min-block-size: 0;
}

.ed-pane {
  display: flex;
  flex-direction: column;
  min-inline-size: 0;
  min-block-size: 0;
}

.ed-pane:first-child {
  border-inline-end: 1px solid var(--as-border);
}

@container ed-root (inline-size < 780px) {
  .ed-shell {
    grid-template-columns: 1fr;
    grid-template-rows: auto minmax(0, 1fr);
  }
  .ed-rail {
    border-inline-end: 0;
    border-block-end: 1px solid var(--as-border);
    max-block-size: 175px;
  }
  .ed-split {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
  }
  .ed-pane:first-child {
    border-inline-end: 0;
    border-block-end: 1px solid var(--as-border);
  }
}

@container ed-root (inline-size < 360px) {
  .pn-shell .tablist {
    padding-inline: 4px;
    gap: 0;
  }
  .pn-shell .tablist [role="tab"] {
    padding: 7px 5px;
    font-size: 11px;
  }
}

/* Sidebar Panel Shell */
.pn-shell {
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr);
  block-size: 100%;
  inline-size: 100%;
}

.pn-head {
  padding: 8px 10px;
  border-block-end: 1px solid var(--as-border);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pn-body {
  min-block-size: 0;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.empty-state {
  padding: 28px 16px;
  text-align: center;
  color: var(--as-muted-fg);
  font-size: 12.5px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.empty-state kbd,
.empty-state code {
  font-family: var(--as-mono);
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--as-card);
  border: 1px solid var(--as-border);
  color: var(--as-fg);
}

.url-preview {
  font-family: var(--as-mono);
  font-size: 11px;
  color: var(--as-muted-fg);
  padding-inline-start: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`
  document.head.append(style)
}

export function statusClass(status: number): string {
  if (status >= 200 && status < 300) return 'st-2xx'
  if (status >= 300 && status < 400) return 'st-3xx'
  if (status >= 400 && status < 500) return 'st-4xx'
  return 'st-5xx'
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatTimeAgo(ts: number): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diff < 5) return 'just now'
  if (diff < 60) return `${diff}s ago`
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return new Date(ts).toLocaleDateString()
}

export function showToast(message: string): void {
  const existing = document.querySelector('.toast')
  if (existing) existing.remove()
  const el = document.createElement('div')
  el.className = 'toast'
  el.setAttribute('role', 'status')
  el.textContent = message
  try {
    el.setAttribute('popover', 'manual')
  } catch {
    // fallback to normal fixed positioning
  }
  document.body.append(el)
  try {
    ;(el as HTMLElement & { showPopover?: () => void }).showPopover?.()
  } catch {
    // fallback if popover unsupported
  }
  window.setTimeout(() => el.remove(), 2600)
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.append(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
}
