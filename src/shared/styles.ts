export type ToastVariant = 'info' | 'ok' | 'warn' | 'err'

let toastRegionEl: HTMLDivElement | null = null
let toastTimer: number | null = null
const adoptedStudioSheets = new WeakMap<Document, CSSStyleSheet>()

export function mountStudioStyles(title: string): void {
  document.title = title

  if (!document.querySelector('meta[name="color-scheme"]')) {
    const meta = document.createElement('meta')
    meta.name = 'color-scheme'
    meta.content = 'light dark'
    document.head.append(meta)
  }

  const cssText = `
@property --fade-start {
  syntax: "<length>";
  inherits: false;
  initial-value: 0px;
}

@property --fade-end {
  syntax: "<length>";
  inherits: false;
  initial-value: 0px;
}

:root {
  color-scheme: light dark;
  --as-bg: var(--orca-background, light-dark(#ffffff, #111214));
  --as-fg: var(--orca-foreground, light-dark(#111827, #e5e7eb));
  --as-card: var(--orca-card, light-dark(#f8fafc, #181a20));
  --as-surface-inset: light-dark(#f1f5f9, #121419);
  --as-muted: var(--orca-muted, light-dark(#eef2f6, #20242d));
  --as-muted-fg: var(--orca-muted-foreground, light-dark(#475569, #9ca3af));
  --as-border: var(--orca-border, light-dark(#cbd5e1, #2e3340));
  --as-input: var(--orca-input, light-dark(#64748b, #6b7489));
  --as-primary: var(--orca-primary, light-dark(#2563eb, #2563eb));
  --as-primary-hover: color-mix(in oklab, var(--as-primary) 86%, black);
  --as-primary-fg: var(--orca-primary-foreground, #ffffff);
  --as-secondary: var(--orca-secondary, light-dark(#f1f5f9, #222630));
  --as-secondary-fg: var(--orca-secondary-foreground, light-dark(#0f172a, #e5e7eb));
  --as-accent: var(--orca-accent, light-dark(#e8eef6, #232834));
  --as-accent-fg: var(--orca-accent-foreground, light-dark(#0f172a, #f3f4f6));
  --as-danger: var(--orca-destructive, light-dark(#dc2626, #dc2626));
  --as-danger-fg: var(--orca-destructive-foreground, #ffffff);
  --as-ring: var(--orca-ring, light-dark(#1d4ed8, #93c5fd));
  --as-radius: var(--orca-radius, 6px);
  --as-sans: var(--orca-font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --as-mono: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);

  --as-ok: light-dark(#14532d, #4ade80);
  --as-ok-bg: light-dark(rgba(20, 83, 45, 0.11), rgba(74, 222, 128, 0.14));
  --as-warn: light-dark(#78350f, #fbbf24);
  --as-warn-bg: light-dark(rgba(120, 53, 15, 0.11), rgba(251, 191, 36, 0.14));
  --as-err: light-dark(#991b1b, #fca5a5);
  --as-err-bg: light-dark(rgba(153, 27, 27, 0.11), rgba(248, 113, 113, 0.15));
  --as-info: light-dark(#1e40af, #93c5fd);
  --as-info-bg: light-dark(rgba(30, 64, 175, 0.11), rgba(96, 165, 250, 0.15));
  --as-violet: light-dark(#5b21b6, #d8b4fe);
  --as-violet-bg: light-dark(rgba(91, 33, 182, 0.11), rgba(192, 132, 252, 0.15));

  --as-tok-key: light-dark(#0369a1, #7dd3fc);
  --as-tok-str: light-dark(#14532d, #86efac);
  --as-tok-num: light-dark(#92400e, #fcd34d);
  --as-tok-bool: light-dark(#5b21b6, #d8b4fe);

  --as-selection-bg: color-mix(in oklab, var(--as-primary) 22%, transparent);
  --as-preview-canvas: light-dark(#ffffff, #f8fafc);
  --as-shadow-md: light-dark(0 8px 24px rgba(15, 23, 42, 0.14), 0 10px 28px rgba(0, 0, 0, 0.45));
  --as-shadow-lg: light-dark(0 18px 48px rgba(15, 23, 42, 0.2), 0 20px 52px rgba(0, 0, 0, 0.58));
  --as-backdrop: light-dark(rgba(15, 23, 42, 0.32), rgba(0, 0, 0, 0.58));
  --as-scrollbar: light-dark(#64748b, #6b7280);
  --as-scrollbar-track: transparent;

  scrollbar-color: var(--as-scrollbar) var(--as-scrollbar-track);
}

@media (prefers-contrast: more) {
  :root {
    --as-scrollbar: light-dark(#0f172a, #f8fafc);
    --as-scrollbar-track: var(--as-bg);
  }
}

@supports not (scrollbar-color: auto) {
  .scroll::-webkit-scrollbar,
  .table-wrapper::-webkit-scrollbar,
  .cmd-palette-list::-webkit-scrollbar {
    width: 10px;
    height: 10px;
  }
  .scroll::-webkit-scrollbar-thumb,
  .table-wrapper::-webkit-scrollbar-thumb,
  .cmd-palette-list::-webkit-scrollbar-thumb {
    background: var(--as-scrollbar);
    border-radius: 999px;
  }
  .scroll::-webkit-scrollbar-track,
  .table-wrapper::-webkit-scrollbar-track,
  .cmd-palette-list::-webkit-scrollbar-track {
    background: var(--as-scrollbar-track);
  }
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

[hidden] {
  display: none !important;
}

::selection {
  background: var(--as-selection-bg);
  color: var(--as-fg);
}

html {
  font-size: 100%;
}

html, body {
  margin: 0;
  padding: 0;
  inline-size: 100%;
  block-size: 100%;
  overflow: hidden;
  background: var(--as-bg);
  color: var(--as-fg);
  -webkit-font-smoothing: antialiased;
}

body {
  font-family: var(--as-sans);
  font-size: 0.8125rem;
  line-height: 1.45;
  container: ed-root / inline-size;
}

a, summary {
  text-underline-offset: 0.2em;
}

summary {
  min-block-size: 24px;
  padding-block: 3px;
}

button, input, select, textarea {
  font: inherit;
  color: inherit;
}

input, textarea {
  caret-color: var(--as-primary);
}

input[type="checkbox"] {
  accent-color: var(--as-primary);
  inline-size: 15px;
  block-size: 15px;
  margin: 0;
  cursor: pointer;
}

::placeholder {
  color: var(--as-muted-fg);
  opacity: 1;
}

.cb-hit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 24px;
  min-block-size: 24px;
  cursor: pointer;
  flex: none;
  border-radius: 4px;
}

.cb-hit:hover {
  background: var(--as-accent);
}

.as-icon {
  flex: none;
  display: inline-block;
  vertical-align: middle;
}

@keyframes as-spin {
  to {
    transform: rotate(360deg);
  }
}

.as-spin {
  @media (prefers-reduced-motion: no-preference) {
    animation: as-spin 0.9s linear infinite;
  }
}

.sr-only {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

button {
  cursor: pointer;
  border: 1px solid var(--as-input);
  background: var(--as-secondary);
  color: var(--as-secondary-fg);
  border-radius: var(--as-radius);
  padding: 5px 10px;
  min-block-size: 28px;
  min-inline-size: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  line-height: 1.2;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

button:hover:not(:disabled) {
  background: var(--as-accent);
  color: var(--as-accent-fg);
}

@media (prefers-reduced-motion: no-preference) {
  button:active:not(:disabled) {
    transform: translateY(0.5px);
  }
}

button:focus-visible,
input:focus-visible,
select:focus-visible,
textarea:focus-visible,
summary:focus-visible,
[tabindex]:focus-visible {
  outline: 2px solid var(--as-ring);
  outline-offset: 2px;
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
  background: var(--as-primary-hover);
  color: var(--as-primary-fg);
}

button.primary:focus-visible {
  box-shadow: 0 0 0 1px var(--as-bg);
}

button.danger {
  color: var(--as-err);
  border-color: var(--as-input);
  background: transparent;
}

button.danger:hover:not(:disabled) {
  background: var(--as-err-bg);
  border-color: var(--as-err);
}

button.danger-solid {
  background: var(--as-danger);
  color: var(--as-danger-fg);
  border-color: transparent;
  font-weight: 600;
}

button.danger-solid:hover:not(:disabled) {
  background: color-mix(in oklab, var(--as-danger) 85%, black);
  color: var(--as-danger-fg);
}

button[aria-haspopup="menu"][aria-expanded="true"]:not(.primary) {
  background: var(--as-accent);
  color: var(--as-accent-fg);
  border-color: var(--as-primary);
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
  padding: 4px 8px;
  font-size: 0.75rem;
  min-block-size: 26px;
  min-inline-size: 26px;
}

button.icon-btn {
  padding: 4px;
  min-block-size: 26px;
  min-inline-size: 26px;
}

button.pill-status {
  border-radius: 999px;
  font-family: var(--as-mono);
  font-size: 0.75rem;
  font-weight: 600;
  padding: 3px 9px;
  min-block-size: 26px;
  max-inline-size: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  border-color: var(--as-border);
  background: var(--as-muted);
  color: var(--as-fg);
}

button.pill-status.ok {
  background: var(--as-ok-bg);
  color: var(--as-ok);
  border-color: var(--as-ok);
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
  padding: 4px 8px;
  min-inline-size: 0;
  max-inline-size: 100%;
  min-block-size: 26px;
}

select {
  text-overflow: ellipsis;
}

.pane-head select[aria-label="Active environment"],
.pn-head select {
  max-inline-size: min(180px, 100%);
}

/* Keep technical code, JSON, wire/hex dumps, diffs, and URLs strictly LTR even under RTL UI locales */
pre.code-view,
textarea.code,
.wire-dump,
.hex-table,
.diff-box,
.url-preview-btn,
input[type="url"],
input[aria-label*="URL"],
input[aria-label*="url"] {
  direction: ltr;
  unicode-bidi: isolate;
}

pre.code-view,
textarea.code,
.wire-dump,
.hex-table,
.diff-box {
  text-align: left;
}

input:disabled,
select:disabled,
textarea:disabled {
  background: var(--as-muted);
  opacity: 0.72;
  cursor: not-allowed;
}

input.title-input {
  font-weight: 600;
  border-color: transparent;
  background: transparent;
  padding-inline: 5px;
}

input.title-input:hover:not(:disabled) {
  border-color: var(--as-border);
  background: var(--as-surface-inset);
}

input.title-input:focus-visible {
  border-color: var(--as-input);
  background: var(--as-bg);
}

textarea.code,
pre.code,
.mono {
  font-family: var(--as-mono);
  font-size: 0.75rem;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

.num {
  font-variant-numeric: tabular-nums;
}

textarea.code {
  inline-size: 100%;
  resize: vertical;
  min-block-size: 4.5rem;
  max-block-size: 60vh;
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

.stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-inline-size: 0;
}

.stack-sm {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-inline-size: 0;
}

.grow {
  flex: 1 1 auto;
  min-inline-size: 0;
}

.spacer {
  flex: 1 1 auto;
}

.pane-head {
  padding: 8px 10px;
  border-block-end: 1px solid var(--as-border);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-inline-size: 0;
  flex: none;
}

.pane-body {
  flex: 1 1 auto;
  min-block-size: 0;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.field-label {
  display: block;
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--as-muted-fg);
  margin-block-end: 2px;
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-inline-size: 0;
}

.field-error {
  font-size: 0.75rem;
  color: var(--as-err);
  display: flex;
  align-items: center;
  gap: 5px;
}

.field-warn {
  font-size: 0.75rem;
  color: var(--as-warn);
  background: var(--as-warn-bg);
  border-radius: var(--as-radius);
  padding: 5px 8px;
  display: flex;
  align-items: center;
  gap: 6px;
}

/* Segmented Toggle Group */
.segmented {
  display: inline-flex;
  align-items: center;
  background: var(--as-muted);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 2px;
  gap: 2px;
  flex: none;
}

.segmented button {
  border: 0;
  background: transparent;
  color: var(--as-muted-fg);
  padding: 3px 8px;
  min-block-size: 24px;
  min-inline-size: 24px;
  font-size: 0.75rem;
  border-radius: calc(var(--as-radius) - 2px);
}

.segmented button[aria-pressed="true"] {
  background: var(--as-bg);
  color: var(--as-fg);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
}

/* Badges */
.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-family: var(--as-mono);
  font-size: 0.75rem;
  font-weight: 700;
  letter-spacing: 0.015em;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
  flex: none;
}

.badge.m-fixed {
  min-inline-size: 58px;
}

.badge.tree-kind {
  min-inline-size: 46px;
}

.m-GET { color: var(--as-ok); background: var(--as-ok-bg); }
.m-POST { color: var(--as-warn); background: var(--as-warn-bg); }
.m-PUT { color: var(--as-info); background: var(--as-info-bg); }
.m-PATCH { color: var(--as-violet); background: var(--as-violet-bg); }
.m-DELETE { color: var(--as-err); background: var(--as-err-bg); }
.m-HEAD, .m-OPTIONS, .m-ANY { color: var(--as-muted-fg); background: var(--as-muted); }

.st-2xx { color: var(--as-ok); background: var(--as-ok-bg); }
.st-3xx { color: var(--as-info); background: var(--as-info-bg); }
.st-4xx { color: var(--as-warn); background: var(--as-warn-bg); }
.st-5xx, .st-err { color: var(--as-err); background: var(--as-err-bg); }

/* Method-colored select text */
select.method-sel {
  font-family: var(--as-mono);
  font-weight: 700;
  font-size: 0.75rem;
}
select.method-sel.m-GET { color: var(--as-ok); background: var(--as-bg); }
select.method-sel.m-POST { color: var(--as-warn); background: var(--as-bg); }
select.method-sel.m-PUT { color: var(--as-info); background: var(--as-bg); }
select.method-sel.m-PATCH { color: var(--as-violet); background: var(--as-bg); }
select.method-sel.m-DELETE { color: var(--as-err); background: var(--as-bg); }
select.method-sel.m-HEAD,
select.method-sel.m-OPTIONS { color: var(--as-fg); background: var(--as-bg); }

/* Accessible Tabs with Scroll-Driven Overflow Fade (Modern Web Guidance compliant) */
.tablist {
  display: flex;
  align-items: stretch;
  gap: 2px;
  overflow-x: auto;
  scroll-snap-type: inline proximity;
  scroll-padding-inline: var(--fade-size);
  border-block-end: 1px solid var(--as-border);
  padding-inline: 8px;
  flex: none;
  scrollbar-width: none;
  --fade-size: 1.75rem;
  --fade-dir: right;
  --fade-start-pos: 0;
  --fade-end-pos: 100%;
  mask:
    linear-gradient(black, black) no-clip subtract,
    linear-gradient(to var(--fade-dir), black, transparent) var(--fade-start-pos) 0 / var(--fade-start) 100% no-repeat no-clip,
    linear-gradient(to var(--fade-dir), transparent, black) var(--fade-end-pos) 0 / var(--fade-end) 100% no-repeat no-clip;
  animation: as-reveal-fade-start linear both, as-hide-fade-end linear both;
  animation-timeline: scroll(self inline);
  animation-range: 0 var(--fade-size), calc(100% - var(--fade-size)) 100%;
}

.tablist:dir(rtl) {
  --fade-dir: left;
  --fade-start-pos: 100%;
  --fade-end-pos: 0;
}

@keyframes as-reveal-fade-start {
  to {
    --fade-start: var(--fade-size);
  }
}

@keyframes as-hide-fade-end {
  from {
    --fade-end: var(--fade-size);
  }
}

.tablist::-webkit-scrollbar {
  display: none;
}

.tablist [role="tab"],
.tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--as-muted-fg);
  padding: 7px 8px;
  min-block-size: 30px;
  min-inline-size: auto;
  font-size: 0.75rem;
  flex: none;
  scroll-snap-align: start;
  white-space: nowrap;
}

.tab-label-text {
  line-height: 1.2;
}

.tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 5px;
  min-block-size: 16px;
  border-radius: 999px;
  background: var(--as-muted);
  color: var(--as-muted-fg);
  font-family: var(--as-mono);
  font-size: 0.6875rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.tablist [role="tab"][aria-selected="true"] .tab-count {
  background: var(--as-info-bg);
  color: var(--as-info);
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

/* Popup Menu (Popover + Anchor Positioning with JS fallback) */
.popover-menu[popover] {
  padding: 4px;
  background: var(--as-card);
  color: var(--as-fg);
  border: 1px solid var(--as-input);
  border-radius: var(--as-radius);
  box-shadow: var(--as-shadow-md);
  min-inline-size: 180px;
  max-inline-size: min(280px, 92vw);
}

@supports (position-area: block-end) {
  .popover-menu[popover] {
    margin: 0;
    inset: auto;
    position-area: block-end span-inline-start;
    position-try-fallbacks: flip-inline, flip-block, flip-block flip-inline;
  }
}

@supports not (position-area: block-end) {
  .popover-menu[popover] {
    margin: 0;
    inset: auto;
  }
}

.popover-menu[popover] {
  opacity: 0;
  transition: opacity 130ms ease-out, display 130ms, overlay 130ms;
  transition-behavior: allow-discrete;
}

.popover-menu[popover]:popover-open {
  opacity: 1;
  transition-duration: 100ms;
  @starting-style {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: no-preference) {
  .popover-menu[popover] {
    transition: opacity 130ms ease-out, translate 130ms ease-out, display 130ms, overlay 130ms;
    transition-behavior: allow-discrete;
  }
  @supports selector(:popover-open) {
    .popover-menu[popover] {
      translate: 0 -0.25rem;
    }
    .popover-menu[popover]:popover-open {
      translate: 0 0;
      @starting-style {
        translate: 0 -0.25rem;
      }
    }
  }
}

.popover-menu-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.popover-menu-list button {
  inline-size: 100%;
  justify-content: flex-start;
  border: 0;
  background: transparent;
  color: var(--as-fg);
  padding: 6px 8px;
  min-block-size: 28px;
  font-size: 0.75rem;
  text-align: start;
}

.popover-menu-list button:hover:not(:disabled),
.popover-menu-list button:focus-visible {
  background: var(--as-accent);
  color: var(--as-accent-fg);
}

.popover-menu-list button.menu-danger {
  color: var(--as-err);
}

.popover-menu-list button.menu-danger:hover:not(:disabled) {
  background: var(--as-err-bg);
}

.popover-menu-list hr {
  border: 0;
  border-block-start: 1px solid var(--as-border);
  margin: 3px 0;
}

.popover-menu-list .hint {
  margin-inline-start: auto;
  color: var(--as-muted-fg);
  font-family: var(--as-mono);
  font-size: 0.75rem;
}

/* Key-Value Table (zoom-safe tracks) */
.kv-table {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) minmax(0, 1.4fr) auto;
  gap: 6px;
  align-items: center;
}

.kv-table input[type="text"],
.kv-table input[type="password"] {
  padding: 4px 7px;
  font-family: var(--as-mono);
  font-size: 0.75rem;
}

/* Cards & Recessed Inset Surfaces (Zero nested-card violations) */
.card {
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 10px;
}

.card-divider {
  border-block-start: 1px solid var(--as-border);
  padding-block-start: 8px;
  margin-block-start: 4px;
}

.inline-result {
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 7px 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.list-item {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  min-block-size: 30px;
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
  font-size: 0.75rem;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
}

.card pre.code-view,
.card .diff-box,
dialog pre.code-view,
.inline-result pre.code-view {
  background: var(--as-surface-inset);
  border-color: var(--as-border);
}

/* Timing Waterfall (zoom & i18n safe) */
.waterfall {
  display: grid;
  grid-template-columns: minmax(5.25rem, max-content) minmax(4rem, 1fr) minmax(4.5rem, max-content);
  gap: 7px 10px;
  align-items: center;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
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

/* Diff View (padded rows + content-visibility for below-fold lines) */
.diff-box {
  font-family: var(--as-mono);
  font-size: 0.75rem;
  line-height: 1.5;
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  overflow: auto;
}

.diff-line {
  display: grid;
  grid-template-columns: minmax(2.4rem, max-content) minmax(2.4rem, max-content) 1.25rem minmax(0, 1fr);
  align-items: baseline;
  padding: 2px 6px;
  white-space: pre-wrap;
  word-break: break-word;
}

.diff-line.deferred-row {
  content-visibility: auto;
  contain-intrinsic-size: auto none auto 22px;
}

.diff-line .ln {
  color: var(--as-muted-fg);
  user-select: none;
  text-align: end;
  padding-inline-end: 6px;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}

.diff-add { background: var(--as-ok-bg); color: var(--as-ok); }
.diff-remove { background: var(--as-err-bg); color: var(--as-err); }

/* JSON Syntax Highlighting (tokenized) */
.tok-key { color: var(--as-tok-key); }
.tok-str { color: var(--as-tok-str); }
.tok-num { color: var(--as-tok-num); }
.tok-bool { color: var(--as-tok-bool); font-weight: 600; }
.tok-null { color: var(--as-muted-fg); font-style: italic; }

.rail-status-ok { color: var(--as-ok); display: inline-flex; flex: none; }
.rail-status-err { color: var(--as-err); display: inline-flex; flex: none; }

/* Collapsible details inside panel */
details.section-disclosure {
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 0;
}

details.section-disclosure > summary {
  list-style: none;
  cursor: pointer;
  padding: 9px 10px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  min-block-size: 34px;
}

details.section-disclosure > summary::-webkit-details-marker {
  display: none;
}

details.section-disclosure > .section-body {
  padding: 0 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* Native Modal Dialog (Modern Web Guidance compliant) */
dialog {
  padding: 0;
  border: 1px solid var(--as-input);
  border-radius: calc(var(--as-radius) + 2px);
  background: var(--as-card);
  color: var(--as-fg);
  max-inline-size: min(580px, 92vw);
  inline-size: 100%;
  box-shadow: var(--as-shadow-lg);
}

dialog:modal {
  overscroll-behavior: contain;
}

dialog::backdrop {
  background: transparent;
  overflow: hidden;
  overscroll-behavior: contain;
  transition: background-color 140ms ease-out, display 140ms, overlay 140ms;
  transition-behavior: allow-discrete;
}

dialog[open]::backdrop {
  background: var(--as-backdrop);
  @starting-style {
    background: transparent;
  }
}

.dialog-body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dialog-title {
  margin: 0;
  font-size: 1.0625rem;
  font-weight: 600;
  text-wrap: balance;
}

.dialog-hint {
  margin: 0;
  font-size: 0.78rem;
  color: var(--as-muted-fg);
  text-wrap: pretty;
}

/* Persistent Live Toast Region */
.toast-region {
  position: fixed;
  inset: auto 12px 12px auto;
  z-index: 60;
  max-inline-size: min(380px, calc(100vw - 24px));
  pointer-events: none;
}

.toast {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--as-card);
  border: 1px solid var(--as-input);
  color: var(--as-fg);
  padding: 8px 12px;
  border-radius: var(--as-radius);
  font-size: 0.78rem;
  box-shadow: var(--as-shadow-md);
}

.toast.toast-ok { border-color: var(--as-ok); }
.toast.toast-warn { border-color: var(--as-warn); }
.toast.toast-err { border-color: var(--as-err); }

/* Interactive JSON leaf pickers */
button.json-pick {
  display: inline;
  border: 0;
  background: transparent;
  padding: 0 2px;
  margin: 0 -2px;
  min-block-size: auto;
  min-inline-size: auto;
  border-radius: 3px;
  font: inherit;
  line-height: inherit;
  white-space: inherit;
  vertical-align: baseline;
  cursor: pointer;
}

button.json-pick:hover {
  background: var(--as-selection-bg);
  text-decoration: underline;
  text-underline-offset: 0.15em;
}

.json-action-bar {
  background: var(--as-surface-inset);
  border: 1px solid var(--as-primary);
  border-radius: var(--as-radius);
  padding: 6px 8px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

/* Draggable Splitters (keyboard & pointer-capture accessible) */
.splitter {
  position: relative;
  inline-size: 6px;
  block-size: 100%;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  flex: none;
  z-index: 2;
}

.splitter::after {
  content: "";
  position: absolute;
  inset-block: 0;
  inset-inline-start: 2px;
  inline-size: 1px;
  background: var(--as-border);
  transition: background-color 120ms ease, inline-size 120ms ease;
}

.splitter:hover::after,
.splitter:focus-visible::after,
.splitter[data-dragging="true"]::after {
  background: var(--as-primary);
  inline-size: 2px;
}

/* Editor Shell (resizable fluid rail + narrow pane collapse without text-occlusion) */
.ed-shell {
  --as-rail-w: clamp(200px, 24cqi, 256px);
  display: grid;
  grid-template-columns: min(var(--as-rail-w), 40cqi) 6px minmax(0, 1fr);
  block-size: 100%;
  inline-size: 100%;
}

.ed-rail {
  background: var(--as-card);
  display: flex;
  flex-direction: column;
  min-block-size: 0;
  min-inline-size: 0;
  overflow: hidden;
}

.ed-main {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  min-inline-size: 0;
  min-block-size: 0;
}

.ed-split {
  --as-split-left: 50%;
  display: grid;
  grid-template-columns: minmax(0, min(var(--as-split-left), calc(100% - 226px))) 6px minmax(0, 1fr);
  min-inline-size: 0;
  min-block-size: 0;
}

.ed-pane {
  display: flex;
  flex-direction: column;
  min-inline-size: 0;
  min-block-size: 0;
}

.ed-pane-req {
  container: req-pane / inline-size;
}

.ed-pane-res {
  container: res-pane / inline-size;
}

.narrow-only {
  display: none;
}

@container ed-root (inline-size < 780px) {
  .ed-shell {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }
  .splitter {
    display: none;
  }
  .ed-rail {
    border-block-end: 1px solid var(--as-border);
    max-block-size: 196px;
    overflow: auto;
  }
  .ed-rail .pane-head {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    padding: 6px 8px;
  }
  .ed-rail > .scroll {
    flex: 0 1 auto;
    min-block-size: 64px;
    max-block-size: 108px;
  }
  .ed-rail .rail-order-row {
    display: none;
  }
  .narrow-only {
    display: flex;
  }
  .ed-split {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
  }
  .ed-split[data-narrow-pane="request"] .ed-pane-res,
  .ed-split[data-narrow-pane="response"] .ed-pane-req {
    display: none;
  }
}

@container pn-shell (inline-size < 430px) {
  .pn-shell .tablist {
    padding-inline: 4px;
    gap: 0;
  }
  .pn-shell .tablist [role="tab"] {
    padding: 7px 5px;
    gap: 3px;
    font-size: 0.72rem;
  }
  .pn-shell .tablist .tab-count {
    padding: 0 4px;
  }
}

/* Sidebar Panel Shell */
.pn-shell {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto auto minmax(0, 1fr);
  block-size: 100%;
  inline-size: 100%;
  container: pn-shell / inline-size;
}

.pn-head {
  padding: 8px 10px;
  border-block-end: 1px solid var(--as-border);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-inline-size: 0;
}

.pn-head > .row {
  flex-wrap: wrap;
}

.pn-body {
  min-block-size: 0;
  min-inline-size: 0;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  container: pn-body / inline-size;
}

.pn-tabpanel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-inline-size: 0;
}

.empty-state {
  padding: 24px 14px;
  text-align: center;
  color: var(--as-muted-fg);
  font-size: 0.78rem;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.empty-state kbd,
.empty-state code,
.kbd-chip {
  font-family: var(--as-mono);
  font-size: 0.75rem;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  color: var(--as-fg);
}

.url-preview {
  font-family: var(--as-mono);
  font-size: 0.75rem;
  color: var(--as-muted-fg);
  padding-inline-start: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: flex;
  align-items: center;
  gap: 6px;
}

.url-preview.has-unresolved {
  color: var(--as-warn);
}

.url-preview-btn {
  border: 0;
  background: transparent;
  padding: 0;
  min-block-size: 24px;
  min-inline-size: 24px;
  font-family: var(--as-mono);
  font-size: 0.75rem;
  color: inherit;
  justify-content: flex-start;
  overflow: hidden;
  text-overflow: ellipsis;
  max-inline-size: 100%;
}

.url-preview-btn:hover:not(:disabled) {
  background: transparent;
  text-decoration: underline;
  text-underline-offset: 0.2em;
}

/* ============================================================================
 * API Studio v2.0 UI Foundation (Modern Web Guidance + WCAG AA Dark & Light)
 * ============================================================================ */

/* Below-fold rendering deferral (apply ONLY to items at idx >= 40) */
.cv-row {
  content-visibility: auto;
  contain-intrinsic-size: auto none auto 28px;
}

/* Native Command Palette & Wide Modal Dialogs */
dialog.cmd-palette {
  max-inline-size: min(560px, 92vw);
  inline-size: 100%;
  margin-block-start: min(12dvh, 96px);
  margin-inline: auto;
  overflow: hidden;
}

dialog.cmd-palette[open] {
  display: flex;
  flex-direction: column;
  max-block-size: min(72dvh, 520px);
}

dialog.env-matrix-dialog,
dialog.wide-dialog {
  max-inline-size: min(940px, 94vw);
  inline-size: 100%;
  overflow: hidden;
}

dialog.env-matrix-dialog[open],
dialog.wide-dialog[open] {
  display: flex;
  flex-direction: column;
  max-block-size: min(84dvh, 720px);
}

dialog.cmd-palette,
dialog.env-matrix-dialog,
dialog.wide-dialog,
dialog.guide-dialog {
  opacity: 0;
  transition: opacity 130ms ease-out, display 130ms, overlay 130ms;
  transition-behavior: allow-discrete;
}

dialog.cmd-palette[open],
dialog.env-matrix-dialog[open],
dialog.wide-dialog[open],
dialog.guide-dialog[open] {
  opacity: 1;
  @starting-style {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: no-preference) {
  dialog.cmd-palette,
  dialog.env-matrix-dialog,
  dialog.wide-dialog,
  dialog.guide-dialog {
    translate: 0 -6px;
    transition: opacity 130ms ease-out, translate 130ms ease-out, display 130ms, overlay 130ms;
    transition-behavior: allow-discrete;
  }
  dialog.cmd-palette[open],
  dialog.env-matrix-dialog[open],
  dialog.wide-dialog[open],
  dialog.guide-dialog[open] {
    translate: 0 0;
    @starting-style {
      translate: 0 -6px;
    }
  }
}

.cmd-trigger {
  gap: 5px;
  color: var(--as-muted-fg);
  border-color: var(--as-border);
  background: var(--as-surface-inset);
}

.cmd-palette-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-block-end: 1px solid var(--as-border);
  flex: none;
}

.cmd-palette-input {
  flex: 1 1 auto;
  min-inline-size: 0;
  border: 0;
  background: transparent;
  padding: 4px 2px;
  min-block-size: 28px;
  font-size: 0.875rem;
}

.cmd-palette-list {
  list-style: none;
  margin: 0;
  padding: 6px;
  overflow: auto;
  flex: 1 1 auto;
  min-block-size: 0;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cmd-palette-group {
  padding: 6px 8px 3px;
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--as-muted-fg);
}

.cmd-palette-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  min-block-size: 32px;
  border-radius: var(--as-radius);
  border: 1px solid transparent;
  cursor: pointer;
  color: var(--as-fg);
  min-inline-size: 0;
}

.cmd-palette-item:hover,
.cmd-palette-item[aria-selected="true"],
.cmd-palette-item.is-active {
  background: var(--as-accent);
  color: var(--as-accent-fg);
  border-color: var(--as-primary);
}

.cmd-palette-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 6px 12px;
  border-block-start: 1px solid var(--as-border);
  background: var(--as-surface-inset);
  font-size: 0.75rem;
  color: var(--as-muted-fg);
  flex: none;
}

.env-matrix-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 16px;
  border-block-end: 1px solid var(--as-border);
  flex: none;
}

.env-matrix-body {
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1 1 auto;
  min-block-size: 0;
  overflow: hidden;
}

.env-matrix-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 16px;
  border-block-start: 1px solid var(--as-border);
  background: var(--as-surface-inset);
  flex: none;
}

.env-matrix-cell-missing {
  background: var(--as-warn-bg);
}

.env-matrix-cell-missing input {
  border-color: var(--as-warn);
}

/* Native Timing Popover (Anchor Positioning + safe centered fallback) */
.timing-trigger {
  font-family: var(--as-mono);
  font-variant-numeric: tabular-nums;
  font-size: 0.75rem;
  border-color: var(--as-border);
  background: var(--as-surface-inset);
  color: var(--as-fg);
  padding: 3px 8px;
  min-block-size: 26px;
}

.timing-popover[popover] {
  padding: 10px 12px;
  background: var(--as-card);
  color: var(--as-fg);
  border: 1px solid var(--as-input);
  border-radius: var(--as-radius);
  box-shadow: var(--as-shadow-md);
  inline-size: min(330px, 92vw);
  max-block-size: min(70dvh, 420px);
  overflow: auto;
  overscroll-behavior: contain;
}

@supports (position-area: block-end) {
  .timing-popover[popover] {
    inset: auto;
    margin: 4px 0 0;
    position-area: block-end span-inline-end;
    position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
  }
}

.timing-popover[popover] {
  opacity: 0;
  transition: opacity 110ms ease-out, display 110ms, overlay 110ms;
  transition-behavior: allow-discrete;
}

.timing-popover[popover]:popover-open {
  opacity: 1;
  @starting-style {
    opacity: 0;
  }
}

/* Sidebar ARIA Workspace Tree ([role="tree"] / [role="treeitem"] / [role="group"]) */
.api-tree,
ul[role="tree"] {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-inline-size: 0;
}

[role="tree"] [role="group"] {
  list-style: none;
  margin: 0;
  padding: 0;
  padding-inline-start: 14px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

[role="tree"] [role="group"][hidden] {
  display: none;
}

[role="treeitem"] {
  min-inline-size: 0;
  border-radius: var(--as-radius);
}

.tree-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  min-block-size: 28px;
  border-radius: var(--as-radius);
  border: 1px solid transparent;
  color: var(--as-fg);
  cursor: pointer;
  min-inline-size: 0;
  user-select: none;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.tree-row:hover {
  background: var(--as-accent);
  color: var(--as-accent-fg);
}

[role="treeitem"][aria-selected="true"] > .tree-row,
[role="treeitem"][aria-current="true"] > .tree-row,
.tree-row[aria-selected="true"],
.tree-row.active {
  background: var(--as-accent);
  border-color: var(--as-primary);
}

[role="treeitem"]:focus-visible {
  outline: 2px solid var(--as-ring);
  outline-offset: 1px;
}

.tree-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 16px;
  block-size: 16px;
  flex: none;
  color: var(--as-muted-fg);
}

.tree-label {
  flex: 1 1 auto;
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 0.78rem;
}

.tree-meta {
  font-family: var(--as-mono);
  font-size: 0.75rem;
  color: var(--as-muted-fg);
  font-variant-numeric: tabular-nums;
  flex: none;
}

.tree-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

.tree-actions button:not(.icon-btn) {
  min-inline-size: 54px;
}

/* Env Matrix (role="grid") & CSV Data Table (sticky headers + zoom-safe scroll) */
.table-wrapper {
  overflow: auto;
  inline-size: 100%;
  max-inline-size: 100%;
  max-block-size: min(460px, 64dvh);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  background: var(--as-bg);
  overscroll-behavior: contain;
  container: data-table / inline-size;
}

table.data-table,
table[role="grid"] {
  inline-size: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}

table.data-table caption,
table[role="grid"] caption {
  text-align: start;
  padding: 6px 10px;
  font-weight: 600;
  color: var(--as-muted-fg);
  background: var(--as-card);
  border-block-end: 1px solid var(--as-border);
}

table.data-table thead th,
table[role="grid"] thead th {
  position: sticky;
  inset-block-start: 0;
  z-index: 2;
  background: var(--as-card);
  color: var(--as-fg);
  font-weight: 600;
  text-align: start;
  padding: 6px 8px;
  border-block-end: 1px solid var(--as-border);
  border-inline-end: 1px solid var(--as-border);
  white-space: nowrap;
}

table.data-table thead th:has(> button) {
  padding: 0;
}

table.data-table thead th > button {
  padding: 6px 8px;
}

table.data-table thead th:first-child,
table[role="grid"] thead th:first-child {
  inset-inline-start: 0;
  z-index: 3;
}

table.data-table tbody th,
table[role="grid"] tbody th {
  position: sticky;
  inset-inline-start: 0;
  z-index: 1;
  background: var(--as-surface-inset);
  color: var(--as-fg);
  font-family: var(--as-mono);
  font-weight: 600;
  text-align: start;
  padding: 5px 8px;
  border-block-end: 1px solid var(--as-border);
  border-inline-end: 1px solid var(--as-border);
  white-space: nowrap;
}

table.data-table td {
  padding: 4px 8px;
  border-block-end: 1px solid var(--as-border);
  border-inline-end: 1px solid var(--as-border);
  vertical-align: middle;
  max-inline-size: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

table[role="grid"] td {
  padding: 4px 6px;
  border-block-end: 1px solid var(--as-border);
  border-inline-end: 1px solid var(--as-border);
  vertical-align: middle;
}

table.data-table th:last-child,
table.data-table td:last-child,
table[role="grid"] th:last-child,
table[role="grid"] td:last-child {
  border-inline-end: 0;
}

table.data-table tbody tr:last-child th,
table.data-table tbody tr:last-child td,
table[role="grid"] tbody tr:last-child th,
table[role="grid"] tbody tr:last-child td {
  border-block-end: 0;
}

table.data-table tbody tr:hover td {
  background: var(--as-accent);
}

table[role="grid"] td input[type="text"],
table[role="grid"] td input[type="password"] {
  inline-size: 100%;
  min-inline-size: 110px;
  font-family: var(--as-mono);
  font-size: 0.75rem;
}

/* Safe Sandboxed Response Preview Iframe */
.preview-frame-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-block-size: 0;
  flex: 1 1 auto;
}

iframe.preview-frame {
  inline-size: 100%;
  min-block-size: 260px;
  flex: 1 1 auto;
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  background: var(--as-preview-canvas);
}

/* Hex Dump Viewer */
.hex-table {
  font-family: var(--as-mono);
  font-size: 0.75rem;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  overflow: auto;
  max-block-size: 420px;
}

.hex-row {
  display: grid;
  grid-template-columns: minmax(5.2rem, max-content) minmax(24ch, 1fr) minmax(10.5rem, max-content);
  gap: 12px;
  padding: 2px 10px;
  align-items: baseline;
  white-space: pre;
  min-inline-size: max-content;
}

.hex-row:hover {
  background: var(--as-accent);
}

.hex-offset {
  color: var(--as-muted-fg);
  user-select: none;
}

.hex-bytes {
  color: var(--as-fg);
  letter-spacing: 0.02em;
}

.hex-ascii {
  color: var(--as-tok-str);
  border-inline-start: 1px solid var(--as-border);
  padding-inline-start: 10px;
}

/* Pre/Post Script Console */
.script-console {
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 6px 8px;
  font-family: var(--as-mono);
  font-size: 0.75rem;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-block-size: 240px;
  overflow: auto;
}

.script-log-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 2px 5px;
  border-radius: 3px;
  white-space: pre-wrap;
  word-break: break-word;
}

.script-log-line.is-warn {
  background: var(--as-warn-bg);
  color: var(--as-warn);
}

.script-log-line.is-error {
  background: var(--as-err-bg);
  color: var(--as-err);
}

.script-log-time {
  color: var(--as-muted-fg);
  font-size: 0.75rem;
  flex: none;
}

/* TLS Certificate Card, Redirect Timeline & Sent Wire Snapshot */
.tls-card {
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tls-grid {
  display: grid;
  grid-template-columns: minmax(6.5rem, max-content) minmax(0, 1fr);
  gap: 5px 10px;
  margin: 0;
  font-size: 0.75rem;
  align-items: baseline;
}

.tls-grid dt {
  color: var(--as-muted-fg);
  font-weight: 500;
}

.tls-grid dd {
  margin: 0;
  font-family: var(--as-mono);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.redirect-timeline {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.redirect-hop {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) minmax(4rem, max-content);
  gap: 8px;
  align-items: center;
  padding: 5px 8px;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}

.wire-dump {
  margin: 0;
  padding: 10px;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  font-family: var(--as-mono);
  font-size: 0.75rem;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  max-block-size: 320px;
}

/* Path Params Banner, JSON Lint Inline Bar, # @auth-default Inheritance & History Filters */
.path-params-banner {
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.path-param-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 4px;
  font-family: var(--as-mono);
  font-size: 0.75rem;
  background: var(--as-info-bg);
  color: var(--as-info);
}

.json-lint-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px 9px;
  border-radius: var(--as-radius);
  border: 1px solid var(--as-err);
  background: var(--as-err-bg);
  color: var(--as-err);
  font-size: 0.75rem;
}

.json-lint-bar.is-ok {
  border-color: var(--as-ok);
  background: var(--as-ok-bg);
  color: var(--as-ok);
}

.auth-default-banner {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--as-radius);
  border: 1px solid var(--as-border);
  background: var(--as-surface-inset);
  font-size: 0.75rem;
  color: var(--as-fg);
}

.filter-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-inline-size: 0;
}

.pin-btn[aria-pressed="true"] {
  color: var(--as-primary);
  background: var(--as-info-bg);
  border-color: var(--as-primary);
}

/* Split-pane & Narrow-container Reflow Rules (Zoom & 320px Sidebar Safe) */
@container req-pane (inline-size < 400px) {
  .kv-table {
    grid-template-columns: auto minmax(0, 1fr) minmax(0, 1.15fr) auto;
    gap: 4px;
  }
}

@container res-pane (inline-size < 380px) {
  .tls-grid {
    grid-template-columns: 1fr;
    gap: 2px;
  }
  .tls-grid dd {
    margin-block-end: 6px;
  }
  .redirect-hop {
    grid-template-columns: auto minmax(0, 1fr);
  }
}

@container pn-body (inline-size < 280px) {
  .filter-bar > input[type="search"] {
    flex: 1 1 100%;
  }
}

@container pn-body (inline-size < 320px) {
  .tree-meta {
    display: none;
  }
}

@container data-table (inline-size < 460px) {
  table.data-table thead th,
  table.data-table tbody th,
  table.data-table td,
  table[role="grid"] thead th,
  table[role="grid"] tbody th,
  table[role="grid"] td {
    padding: 4px 6px;
  }
}

/* Coarse Pointer Touch Target Bump (WCAG 2.5.8) */
@media (pointer: coarse) {
  button:not(.json-pick),
  button.sm,
  button.icon-btn,
  .cb-hit,
  .list-item,
  .tree-row,
  .cmd-palette-item,
  input[type="text"],
  input[type="url"],
  input[type="password"],
  input[type="number"],
  input[type="search"],
  select {
    min-block-size: 36px;
    min-inline-size: 36px;
  }
}

/* Forced Colors / Windows High Contrast Mode Fallbacks */
@media (forced-colors: active) {
  .tablist [role="tab"][aria-selected="true"]::after {
    border-block-end-color: Highlight;
  }
  .list-item.active,
  [role="treeitem"][aria-selected="true"] > .tree-row,
  [role="treeitem"][aria-current="true"] > .tree-row,
  .tree-row[aria-selected="true"],
  .tree-row.active,
  .cmd-palette-item[aria-selected="true"],
  .cmd-palette-item.is-active {
    border-color: Highlight;
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
  .wf-track,
  .tls-bar-track,
  .spark-bar,
  .bench-status-bar {
    border: 1px solid CanvasText;
  }
  .wf-bar,
  .tls-bar-fill,
  .spark-bar-fill,
  .bench-status-seg {
    border: 2px solid Highlight;
  }
  .env-dot,
  .live-pulse-dot {
    border: 2px solid Highlight;
  }
  .jt-swatch {
    forced-color-adjust: none;
    border-color: CanvasText;
  }
  .badge,
  .var-chip,
  .jwt-claim-pill,
  .prod-danger-pill,
  .segmented button[aria-pressed="true"] {
    border: 1px solid ButtonBorder;
  }
  .segmented button[aria-pressed="true"] {
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
  .splitter::after {
    background: CanvasText;
  }
  button:focus-visible,
  input:focus-visible,
  select:focus-visible,
  textarea:focus-visible,
  summary:focus-visible,
  [tabindex]:focus-visible,
  [role="treeitem"]:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: 2px;
  }
}

/* ============================================================================
 * API Studio v2.0.1 Visual Craft & Telemetry Components (WCAG AA Dark & Light)
 * ============================================================================ */

/* Unified Request Capsule & Split Send Control */
.req-capsule {
  display: flex;
  align-items: stretch;
  gap: 0;
  min-inline-size: 0;
  background: var(--as-bg);
  border: 1px solid var(--as-input);
  border-radius: var(--as-radius);
  padding: 2px;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}

.req-capsule:focus-within {
  border-color: var(--as-primary);
  box-shadow: 0 0 0 1px var(--as-primary);
}

.req-capsule > select.method-sel {
  border: 0;
  background: var(--as-surface-inset);
  border-radius: calc(var(--as-radius) - 2px);
  margin-inline-end: 2px;
  padding-inline: 8px;
  min-block-size: 28px;
  flex: none;
}

.req-capsule > input[type="url"],
.req-capsule > input[type="text"] {
  border: 0;
  background: transparent;
  flex: 1 1 auto;
  min-inline-size: 80px;
  min-block-size: 28px;
  padding-inline: 8px;
}

.req-capsule > select:focus-visible,
.req-capsule > input:focus-visible {
  outline: none;
}

@container ed-root (inline-size < 540px) {
  .req-capsule {
    flex-wrap: wrap;
    gap: 4px;
    padding: 4px;
  }
  .req-capsule > select.method-sel {
    margin-inline-end: 0;
  }
  .req-capsule > input[type="url"],
  .req-capsule > input[type="text"] {
    flex: 1 1 150px;
    min-inline-size: 0;
  }
  .req-capsule > .send-split {
    margin-inline-start: auto;
  }
}

.send-split {
  display: inline-flex;
  align-items: stretch;
  gap: 1px;
  flex: none;
  border-radius: calc(var(--as-radius) - 1px);
  overflow: hidden;
}

.send-split > button:first-child {
  border-start-end-radius: 0;
  border-end-end-radius: 0;
  min-block-size: 28px;
}

.send-split > button:last-child,
.send-split > .send-split-menu > button {
  border-start-start-radius: 0;
  border-end-start-radius: 0;
  padding-inline: 6px;
  min-inline-size: 26px;
  min-block-size: 28px;
}

.send-split-menu {
  display: inline-flex;
  align-items: stretch;
  position: relative;
}

/* Environment Semantic Dots & PROD Safety Guard */
.env-dot {
  display: inline-block;
  inline-size: 8px;
  block-size: 8px;
  border-radius: 999px;
  flex: none;
  background: var(--as-muted-fg);
}

.env-dot-prod {
  background: var(--as-danger);
}

.env-dot-staging {
  background: var(--as-warn);
}

.env-dot-dev {
  background: var(--as-ok);
}

.env-dot-default {
  background: var(--as-info);
}

.env-prod-guard {
  border-color: var(--as-err) !important;
  background: var(--as-err-bg);
}

.prod-danger-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--as-err-bg);
  color: var(--as-err);
  border: 1px solid var(--as-err);
  font-family: var(--as-mono);
  font-size: 0.72rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  flex: none;
}

/* Live Variable Chips Bar */
.var-chips-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  min-inline-size: 0;
}

.var-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  min-block-size: 24px;
  border-radius: 999px;
  border: 1px solid var(--as-border);
  background: var(--as-surface-inset);
  color: var(--as-fg);
  font-family: var(--as-mono);
  font-size: 0.72rem;
  max-inline-size: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: none;
}

.var-chip-secret {
  color: var(--as-violet);
  background: var(--as-violet-bg);
  border-color: color-mix(in oklab, var(--as-violet) 42%, var(--as-border));
}

.var-chip-env {
  color: var(--as-ok);
  background: var(--as-ok-bg);
  border-color: color-mix(in oklab, var(--as-ok) 42%, var(--as-border));
}

.var-chip-file {
  color: var(--as-info);
  background: var(--as-info-bg);
  border-color: color-mix(in oklab, var(--as-info) 42%, var(--as-border));
}

.var-chip-dyn {
  color: var(--as-fg);
  background: var(--as-muted);
  border-color: var(--as-border);
}

.var-chip-missing {
  color: var(--as-warn);
  background: var(--as-warn-bg);
  border-color: var(--as-warn);
}

/* Split-Pane Layout Presets (Horizontal default, Vertical stack, Focus-Response) */
@container ed-root (inline-size >= 780px) {
  .ed-workspace.layout-vertical .ed-split,
  .ed-split.layout-vertical {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(170px, 46%) minmax(180px, 1fr);
  }

  .ed-workspace.layout-vertical .ed-split > .splitter,
  .ed-split.layout-vertical > .splitter {
    display: none;
  }

  .ed-workspace.layout-vertical .ed-pane-req,
  .ed-split.layout-vertical .ed-pane-req {
    border-block-end: 1px solid var(--as-border);
  }

  .ed-workspace.layout-focus-res .ed-split,
  .ed-split.layout-focus-res {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
  }

  .ed-workspace.layout-focus-res .ed-pane-req,
  .ed-workspace.layout-focus-res .ed-split > .splitter,
  .ed-split.layout-focus-res .ed-pane-req,
  .ed-split.layout-focus-res > .splitter {
    display: none;
  }
}

/* Interactive Collapsible JSON Tree Explorer */
.json-tree {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-inline-size: 0;
}

.jt-toolbar {
  padding: 6px 8px;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
}

.jt-body {
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 6px 4px;
  max-block-size: 460px;
  font-family: var(--as-mono);
  font-size: 0.75rem;
  line-height: 1.5;
  direction: ltr;
  unicode-bidi: isolate;
}

.jt-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-block-size: 26px;
  padding-inline-end: 6px;
  border-radius: 4px;
  min-inline-size: 0;
}

.jt-row:hover,
.jt-row:focus-within {
  background: var(--as-accent);
}

.jt-toggle {
  border: 0;
  background: transparent;
  color: var(--as-muted-fg);
  padding: 2px;
  min-inline-size: 24px;
  min-block-size: 24px;
  border-radius: 4px;
  flex: none;
}

.jt-toggle:hover:not(:disabled) {
  background: var(--as-muted);
  color: var(--as-fg);
}

.jt-leaf-pad {
  display: inline-block;
  inline-size: 24px;
  flex: none;
}

.jt-key {
  color: var(--as-tok-key);
  font-weight: 600;
  flex: none;
}

.jt-summary {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--as-muted);
  color: var(--as-muted-fg);
  font-size: 0.7rem;
  flex: none;
}

.jt-val {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-inline-size: 0;
}

.jt-swatch {
  display: inline-block;
  inline-size: 12px;
  block-size: 12px;
  border-radius: 3px;
  border: 1px solid var(--as-input);
  flex: none;
}

.jt-url-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 0;
  background: transparent;
  color: var(--as-info);
  padding: 1px 4px;
  min-block-size: 24px;
  min-inline-size: 24px;
  max-inline-size: min(420px, 60%);
  text-decoration: underline;
  text-underline-offset: 0.2em;
  font-family: var(--as-mono);
  font-size: 0.75rem;
}

.jt-url-btn:hover:not(:disabled) {
  background: var(--as-info-bg);
  color: var(--as-info);
}

.jt-meta-pill {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  color: var(--as-muted-fg);
  font-size: 0.7rem;
  flex: none;
}

.jt-actions {
  position: absolute;
  inset-inline-end: 4px;
  inset-block: 1px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding-inline: 8px 2px;
  border-radius: 4px;
  background: var(--as-accent);
  opacity: 0;
  pointer-events: none;
  transition: opacity 110ms ease;
  flex: none;
}

.jt-row:hover .jt-actions,
.jt-row:focus-within .jt-actions {
  opacity: 1;
  pointer-events: auto;
}

.jt-actions button {
  padding: 2px 6px;
  min-block-size: 24px;
  font-size: 0.7rem;
}

@media (hover: none) {
  .jt-actions {
    position: static;
    background: transparent;
    padding-inline: 0;
    margin-inline-start: auto;
    opacity: 1;
    pointer-events: auto;
  }
}

/* Visual 3-Part JWT Anatomy Card */
.jwt-anatomy {
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 8px 10px;
}

.jwt-ribbon {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  font-family: var(--as-mono);
  font-size: 0.72rem;
  font-weight: 600;
}

.jwt-seg-hdr,
.jwt-seg-pay,
.jwt-seg-sig {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 5px;
  max-inline-size: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.jwt-seg-hdr {
  background: var(--as-info-bg);
  color: var(--as-info);
}

.jwt-seg-pay {
  background: var(--as-violet-bg);
  color: var(--as-violet);
}

.jwt-seg-sig {
  background: var(--as-ok-bg);
  color: var(--as-ok);
}

.jwt-dot {
  color: var(--as-muted-fg);
  font-weight: 700;
}

.jwt-claims {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.jwt-claim-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--as-card);
  border: 1px solid var(--as-border);
  font-size: 0.72rem;
}

/* Benchmark Visuals, Dependency DAG & TLS / OAuth TTL Timelines */
.bench-visuals {
  background: var(--as-card);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 10px;
}

.bench-chart-svg {
  display: block;
  inline-size: 100%;
  block-size: auto;
  border-radius: 4px;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
}

.bench-status-bar {
  display: flex;
  align-items: stretch;
  block-size: 10px;
  inline-size: 100%;
  border-radius: 999px;
  overflow: hidden;
  background: var(--as-muted);
  gap: 1px;
}

.bench-status-seg {
  min-inline-size: 4px;
  block-size: 100%;
}

.dag-wrap {
  overflow: auto;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 8px;
  max-block-size: 320px;
  overscroll-behavior: contain;
}

.dag-svg {
  display: block;
}

.tls-timeline {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 8px 10px;
  border-radius: var(--as-radius);
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
}

.tls-bar-track {
  position: relative;
  inline-size: 100%;
  block-size: 8px;
  border-radius: 999px;
  background: var(--as-muted);
  overflow: visible;
}

.tls-bar-fill {
  block-size: 100%;
  border-radius: 999px;
  background: var(--as-ok);
  transition: inline-size 180ms ease-out;
}

.tls-bar-fill.is-warn {
  background: var(--as-warn);
}

.tls-bar-fill.is-err {
  background: var(--as-err);
}

.tls-bar-marker {
  position: absolute;
  inset-block-start: 50%;
  inline-size: 11px;
  block-size: 11px;
  border-radius: 999px;
  transform: translate(-50%, -50%);
  background: var(--as-bg);
  border: 2.5px solid var(--as-ok);
}

.tls-bar-marker.is-warn {
  border-color: var(--as-warn);
}

.tls-bar-marker.is-err {
  border-color: var(--as-err);
}

.tls-timeline-foot {
  font-size: 0.72rem;
}

.oauth-ttl-card {
  gap: 6px;
}

/* Illustrated Empty States & Live Pulse Indicator */
.empty-illustrated {
  padding: 26px 16px;
  gap: 7px;
}

.empty-svg {
  display: block;
  margin-block-end: 2px;
}

.empty-title {
  color: var(--as-fg);
  font-size: 0.875rem;
  text-wrap: balance;
}

.empty-subtitle {
  margin: 0;
  max-inline-size: 46ch;
  color: var(--as-muted-fg);
  font-size: 0.78rem;
  text-wrap: pretty;
}

.live-pulse-dot {
  display: inline-block;
  inline-size: 7px;
  block-size: 7px;
  border-radius: 999px;
  background: var(--as-ok);
  box-shadow: 0 0 0 2px var(--as-ok-bg);
  flex: none;
}

/* Studio Guide Modal & Onboarding Surfaces */
dialog.guide-dialog {
  max-inline-size: min(860px, 94vw);
  inline-size: 100%;
  overflow: hidden;
}

dialog.guide-dialog[open] {
  display: flex;
  flex-direction: column;
  max-block-size: min(86dvh, 720px);
}

.guide-head {
  padding: 12px 16px;
  border-block-end: 1px solid var(--as-border);
  flex: none;
}

.guide-tabs {
  padding-inline: 12px;
  background: var(--as-surface-inset);
}

.guide-body {
  padding: 14px 16px;
  flex: 1 1 auto;
  min-block-size: 0;
}

.guide-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 10px;
}

.guide-card {
  background: var(--as-bg);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 11px 12px;
  min-inline-size: 0;
}

.onboard-card {
  background: var(--as-info-bg);
  border: 1px solid var(--as-primary);
  border-radius: var(--as-radius);
  padding: 12px 14px;
}

.onboard-step {
  background: var(--as-bg);
  border: 1px solid var(--as-border);
  border-radius: var(--as-radius);
  padding: 11px 12px;
}

.guide-prose {
  margin: 0;
  max-inline-size: 68ch;
  font-size: 0.78rem;
  line-height: 1.5;
  text-wrap: pretty;
}

.guide-shortcut-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
  gap: 7px 14px;
}

.guide-shortcut-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.76rem;
}

.protocol-flow-svg {
  display: block;
  inline-size: 100%;
  block-size: auto;
  max-inline-size: 560px;
}

/* Preset Chips, Status Explainer Popover, Latency Spark Bars & Copy Feedback */
.preset-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.status-explainer-wrap {
  display: inline-flex;
  align-items: center;
  position: relative;
}

button.status-badge-btn {
  border: 1px solid transparent;
  min-block-size: 24px;
  min-inline-size: 24px;
  padding: 2px 8px;
  cursor: pointer;
}

button.status-badge-btn:hover:not(:disabled) {
  filter: brightness(0.95);
  border-color: currentColor;
}

.status-explainer-pop[popover],
.status-explainer-pop {
  padding: 10px 12px;
  background: var(--as-card);
  color: var(--as-fg);
  border: 1px solid var(--as-input);
  border-radius: var(--as-radius);
  box-shadow: var(--as-shadow-md);
  inline-size: min(310px, 92vw);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.status-explainer-pop[popover]:not(:popover-open) {
  display: none;
}

@supports (position-area: block-end) {
  .status-explainer-pop[popover] {
    inset: auto;
    margin: 5px 0 0;
    position-area: block-end span-inline-end;
    position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
  }
}

.status-explainer-pop[popover] {
  opacity: 0;
  transition: opacity 110ms ease-out, display 110ms, overlay 110ms;
  transition-behavior: allow-discrete;
}

.status-explainer-pop[popover]:popover-open {
  opacity: 1;
  @starting-style {
    opacity: 0;
  }
}

.status-explainer-detail {
  margin: 0;
  font-size: 0.78rem;
  color: var(--as-fg);
  line-height: 1.45;
  text-wrap: pretty;
}

.spark-bar {
  display: inline-flex;
  align-items: center;
  inline-size: 36px;
  block-size: 4px;
  border-radius: 999px;
  background: var(--as-muted);
  overflow: hidden;
  flex: none;
}

.spark-bar-fill {
  display: block;
  block-size: 100%;
  border-radius: 999px;
  background: var(--as-ok);
}

.spark-bar-fill.is-med {
  background: var(--as-warn);
}

.spark-bar-fill.is-slow {
  background: var(--as-err);
}

button.btn-copied,
button.is-copied {
  color: var(--as-ok);
  border-color: var(--as-ok);
  background: var(--as-ok-bg);
}

.cmd-shortcut {
  margin-inline-start: auto;
  font-family: var(--as-mono);
  font-size: 0.72rem;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--as-surface-inset);
  border: 1px solid var(--as-border);
  color: var(--as-muted-fg);
  flex: none;
}

.diff-line.diff-active-hunk {
  outline: 1.5px solid var(--as-primary);
  outline-offset: -1.5px;
}

@media (forced-colors: active) {
  .req-capsule:focus-within {
    border-color: Highlight;
    outline: 2px solid Highlight;
    outline-offset: 2px;
  }
  .req-capsule > select:focus-visible,
  .req-capsule > input:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
  .segmented button,
  .url-preview-btn {
    border: 1px solid ButtonBorder;
  }
}

@media (prefers-reduced-motion: reduce) {
  .live-pulse-dot {
    animation: none;
  }
  button,
  .tree-row,
  .splitter::after,
  .req-capsule,
  .jt-actions,
  .tls-bar-fill {
    transition: none;
  }
  .popover-menu[popover],
  .popover-menu[popover]:popover-open,
  .timing-popover[popover],
  .timing-popover[popover]:popover-open,
  .status-explainer-pop[popover],
  .status-explainer-pop[popover]:popover-open,
  dialog,
  dialog.cmd-palette,
  dialog.cmd-palette[open],
  dialog.env-matrix-dialog,
  dialog.env-matrix-dialog[open],
  dialog.wide-dialog,
  dialog.wide-dialog[open],
  dialog.guide-dialog,
  dialog.guide-dialog[open],
  dialog::backdrop {
    transition-duration: 80ms;
    translate: none;
  }
}
`
  const appendFallbackStyle = () => {
    if (document.querySelector('style[data-as-styles="1"]')) return
    const style = document.createElement('style')
    style.setAttribute('data-as-styles', '1')
    style.textContent = cssText
    document.head.append(style)
  }

  const canAdopt =
    typeof CSSStyleSheet === 'function' &&
    typeof CSSStyleSheet.prototype?.replaceSync === 'function' &&
    Array.isArray((document as Document & { adoptedStyleSheets?: CSSStyleSheet[] }).adoptedStyleSheets)
  if (canAdopt) {
    try {
      let sheet = adoptedStudioSheets.get(document)
      if (!sheet) {
        sheet = new CSSStyleSheet()
        sheet.replaceSync(cssText)
        adoptedStudioSheets.set(document, sheet)
      }
      const docWithSheets = document as Document & { adoptedStyleSheets: CSSStyleSheet[] }
      if (!docWithSheets.adoptedStyleSheets.includes(sheet)) {
        docWithSheets.adoptedStyleSheets = [...docWithSheets.adoptedStyleSheets, sheet]
      }
    } catch {
      appendFallbackStyle()
    }
  } else {
    appendFallbackStyle()
  }

  // Mount one persistent live region for screen-reader-reliable toasts
  if (!toastRegionEl || !toastRegionEl.isConnected || toastRegionEl.parentNode !== document.body) {
    const region = document.createElement('div')
    region.id = 'as-toast-region'
    region.className = 'toast-region'
    region.setAttribute('aria-live', 'polite')
    region.setAttribute('aria-atomic', 'true')
    document.body.append(region)
    toastRegionEl = region
  }
}

export function statusClass(status: number): string {
  if (status >= 200 && status < 300) return 'st-2xx'
  if (status >= 300 && status < 400) return 'st-3xx'
  if (status >= 400 && status < 500) return 'st-4xx'
  return 'st-5xx'
}

export function formatBytes(bytes: number): string {
  const numFmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
  if (bytes < 1024) return `${new Intl.NumberFormat().format(bytes)} B`
  if (bytes < 1024 * 1024) return `${numFmt.format(bytes / 1024)} KB`
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(bytes / (1024 * 1024))} MB`
}

export function formatTimeAgo(ts: number): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diff < 5) return 'just now'
  try {
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' })
    if (diff < 60) return rtf.format(-diff, 'second')
    if (diff < 3600) return rtf.format(-Math.floor(diff / 60), 'minute')
    if (diff < 86400) return rtf.format(-Math.floor(diff / 3600), 'hour')
  } catch {
    if (diff < 60) return `${diff}s ago`
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  }
  return new Date(ts).toLocaleDateString()
}

let lastToastAnnouncement = ''

export function showToast(message: string, variant: ToastVariant = 'info'): void {
  if (!toastRegionEl || !toastRegionEl.isConnected || toastRegionEl.parentNode !== document.body) {
    const region = document.createElement('div')
    region.id = 'as-toast-region'
    region.className = 'toast-region'
    region.setAttribute('aria-live', 'polite')
    region.setAttribute('aria-atomic', 'true')
    document.body.append(region)
    toastRegionEl = region
  }

  if (toastTimer !== null) {
    window.clearTimeout(toastTimer)
    toastTimer = null
  }

  // Toggle trailing NBSP on identical repeated announcements so VoiceOver re-announces them
  const announced = message === lastToastAnnouncement ? `${message}\u00A0` : message
  lastToastAnnouncement = announced

  toastRegionEl.textContent = ''
  const toast = document.createElement('div')
  toast.className = `toast toast-${variant}`
  if (variant === 'err' || variant === 'warn') {
    toast.setAttribute('role', 'alert')
  }

  const msg = document.createElement('span')
  msg.className = 'grow'
  msg.textContent = announced
  toast.append(msg)

  if (variant === 'err' || variant === 'warn') {
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'ghost icon-btn'
    closeBtn.setAttribute('aria-label', 'Dismiss notification')
    closeBtn.textContent = 'Dismiss'
    closeBtn.style.minInlineSize = 'auto'
    closeBtn.style.paddingInline = '6px'
    closeBtn.addEventListener('click', () => {
      if (toastRegionEl) toastRegionEl.textContent = ''
      if (toastTimer !== null) {
        window.clearTimeout(toastTimer)
        toastTimer = null
      }
    })
    toast.append(closeBtn)
  }

  toastRegionEl.append(toast)
  const duration = variant === 'err' ? 6000 : variant === 'warn' ? 4800 : 3200
  toastTimer = window.setTimeout(() => {
    if (toastRegionEl) toastRegionEl.textContent = ''
    toastTimer = null
  }, duration)
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;inset-block-start:0;opacity:0'
    document.body.append(ta)
    ta.select()
    try {
      return document.execCommand('copy')
    } finally {
      ta.remove()
      if (previousFocus && previousFocus.isConnected) {
        try {
          previousFocus.focus({ preventScroll: true })
        } catch {
          // ignore unfocusable element
        }
      }
    }
  }
}
