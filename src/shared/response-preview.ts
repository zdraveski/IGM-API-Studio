import { createIcon } from './icons'
import { suggestVarName } from './json-highlight'
import { copyText, formatBytes, showToast } from './styles'
import {
  copyWithFeedback,
  debounce,
  nextUid,
  renderTruncationNotice,
  supportsInvokerCommands
} from './ui-components'

export interface JsonPathEvalResult {
  ok: boolean
  matches: unknown[]
  error?: string
}

export interface CsvPreviewData {
  headers: string[]
  rows: string[][]
  truncated: boolean
}

const MAX_JSONPATH_DEPTH = 20
const MAX_JSONPATH_RESULTS = 500
const MAX_JSONPATH_VISITED = 10_000
const MAX_PREVIEW_BYTES = 256 * 1024
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const HTML_VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
])
const HTML_RAW_TEXT_ELEMENTS = new Set(['style', 'xmp', 'noembed', 'noframes', 'plaintext'])
const DISALLOWED_PREVIEW_TAGS = new Set([
  'script',
  'base',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'foreignobject'
])
const VALID_HTML_ATTR_NAME_RE = /^[A-Za-z_:][A-Za-z0-9_.:-]*$/
const DANGEROUS_URL_SCHEME_RE = /^(?:javascript|vbscript):/i
const SANDBOX_CSP_CONTENT =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none';"
const SANDBOX_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP_CONTENT}">`

type JsonPathStep =
  | { kind: 'prop'; key: string; recursive: boolean }
  | { kind: 'wildcard'; recursive: boolean }
  | { kind: 'index'; index: number; recursive: boolean }
  | { kind: 'slice'; start?: number; end?: number; recursive: boolean }
  | { kind: 'filter'; expr: string; recursive: boolean }

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function safeOwnProp(obj: Record<string, unknown>, key: string): { found: boolean; value: unknown } {
  if (FORBIDDEN_KEYS.has(key)) return { found: false, value: undefined }
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return { found: false, value: undefined }
  return { found: true, value: obj[key] }
}

function parseQuotedString(src: string, start: number): { value: string; next: number } | null {
  const quote = src[start]
  if (quote !== "'" && quote !== '"') return null
  let out = ''
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\' && i + 1 < src.length) {
      const nxt = src[i + 1]
      if (nxt === 'n') out += '\n'
      else if (nxt === 't') out += '\t'
      else if (nxt === 'r') out += '\r'
      else out += nxt
      i += 2
      continue
    }
    if (ch === quote) {
      return { value: out, next: i + 1 }
    }
    out += ch
    i += 1
  }
  return null
}

function findMatchingBracket(src: string, openIdx: number): number {
  let depth = 0
  let inQuote = ''
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]
    if (inQuote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inQuote) inQuote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function parseJsonPathSteps(rawExpr: string): { ok: true; steps: JsonPathStep[] } | { ok: false; error: string } {
  if (typeof rawExpr !== 'string') {
    return { ok: false, error: 'Enter a JSONPath expression (e.g. $.items[*].name).' }
  }
  const trimmed = rawExpr.trim()
  if (!trimmed) return { ok: false, error: 'Enter a JSONPath expression (e.g. $.items[*].name).' }
  if (trimmed.length > 512) return { ok: false, error: 'JSONPath expression is too long (max 512 chars).' }

  let i = 0
  if (trimmed[0] === '$') {
    i = 1
  } else if (trimmed[0] !== '.' && trimmed[0] !== '[') {
    // Allow shorthand like items[0].id
    const m = trimmed.match(/^[A-Za-z_$][A-Za-z0-9_$-]*/)
    if (!m) return { ok: false, error: 'JSONPath must start with $ or a property name.' }
  }

  const steps: JsonPathStep[] = []
  while (i < trimmed.length) {
    if (steps.length >= 64) {
      return { ok: false, error: 'JSONPath has too many segments (max 64).' }
    }
    let recursive = false
    if (trimmed.startsWith('..', i)) {
      recursive = true
      i += 2
      if (i >= trimmed.length) return { ok: false, error: 'Unexpected trailing ".." in JSONPath.' }
    } else if (trimmed[i] === '.') {
      i += 1
      if (i >= trimmed.length) return { ok: false, error: 'Unexpected trailing "." in JSONPath.' }
    }

    if (trimmed[i] === '[') {
      const closeIdx = findMatchingBracket(trimmed, i)
      if (closeIdx === -1) return { ok: false, error: 'Unclosed "[" in JSONPath.' }
      const inner = trimmed.slice(i + 1, closeIdx).trim()
      i = closeIdx + 1
      if (!inner) return { ok: false, error: 'Empty "[]" bracket in JSONPath.' }

      if (inner === '*') {
        steps.push({ kind: 'wildcard', recursive })
      } else if (inner.startsWith('?')) {
        let body = inner.slice(1).trim()
        while (isWrappedInParens(body)) {
          body = body.slice(1, -1).trim()
        }
        if (!body) return { ok: false, error: 'Empty filter predicate in JSONPath.' }
        steps.push({ kind: 'filter', expr: body, recursive })
      } else if (inner[0] === "'" || inner[0] === '"') {
        const parsed = parseQuotedString(inner, 0)
        if (!parsed || inner.slice(parsed.next).trim() !== '') {
          return { ok: false, error: `Invalid quoted key [${inner}] in JSONPath.` }
        }
        steps.push({ kind: 'prop', key: parsed.value, recursive })
      } else if (/^-?\d+$/.test(inner)) {
        steps.push({ kind: 'index', index: Number(inner), recursive })
      } else if (/^-?\d*:-?\d*$/.test(inner)) {
        const [sPart, ePart] = inner.split(':')
        steps.push({
          kind: 'slice',
          ...(sPart !== '' ? { start: Number(sPart) } : {}),
          ...(ePart !== '' ? { end: Number(ePart) } : {}),
          recursive
        })
      } else {
        return { ok: false, error: `Unsupported bracket selector [${inner}] in JSONPath.` }
      }
      continue
    }

    if (trimmed[i] === '*') {
      steps.push({ kind: 'wildcard', recursive })
      i += 1
      continue
    }

    const start = i
    while (i < trimmed.length && trimmed[i] !== '.' && trimmed[i] !== '[') {
      i += 1
    }
    const key = trimmed.slice(start, i).trim()
    if (!key) return { ok: false, error: `Unexpected token near "${trimmed.slice(start, start + 12)}".` }
    steps.push({ kind: 'prop', key, recursive })
  }

  return { ok: true, steps }
}

function resolveRelativeFilterPath(item: unknown, pathExpr: string): { found: boolean; value: unknown } {
  const trimmed = pathExpr.trim()
  if (trimmed === '@') return { found: true, value: item }
  if (!trimmed.startsWith('@')) return { found: false, value: undefined }
  const sub = trimmed.slice(1)
  const parsed = parseJsonPathSteps(`$${sub}`)
  if (!parsed.ok) return { found: false, value: undefined }
  let cur: unknown = item
  for (const step of parsed.steps) {
    if (step.kind === 'prop' && isPlainRecord(cur)) {
      const got = safeOwnProp(cur, step.key)
      if (!got.found) return { found: false, value: undefined }
      cur = got.value
    } else if (step.kind === 'index' && Array.isArray(cur)) {
      const idx = step.index < 0 ? cur.length + step.index : step.index
      if (idx < 0 || idx >= cur.length) return { found: false, value: undefined }
      cur = cur[idx]
    } else {
      return { found: false, value: undefined }
    }
  }
  return { found: true, value: cur }
}

function parseFilterLiteral(raw: string): { ok: true; value: unknown } | { ok: false } {
  const t = raw.trim()
  if (!t) return { ok: false }
  if (t === 'true') return { ok: true, value: true }
  if (t === 'false') return { ok: true, value: false }
  if (t === 'null') return { ok: true, value: null }
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    const parsed = parseQuotedString(t, 0)
    if (parsed && t.slice(parsed.next).trim() === '') return { ok: true, value: parsed.value }
    return { ok: false }
  }
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(t)) {
    const n = Number(t)
    if (Number.isFinite(n)) return { ok: true, value: n }
  }
  return { ok: false }
}

function splitLogicalClauses(expr: string, op: '&&' | '||'): string[] {
  const parts: string[] = []
  let start = 0
  let inQuote = ''
  let parenDepth = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (inQuote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inQuote) inQuote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (parenDepth === 0 && expr.startsWith(op, i)) {
      parts.push(expr.slice(start, i).trim())
      i += op.length - 1
      start = i + 1
    }
  }
  parts.push(expr.slice(start).trim())
  return parts.filter(Boolean)
}

function isWrappedInParens(s: string): boolean {
  if (s.length < 2 || s[0] !== '(' || s[s.length - 1] !== ')') return false
  let depth = 0
  let inQuote = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inQuote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inQuote) inQuote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0 && i < s.length - 1) return false
    }
  }
  return depth === 0
}

function evalSingleFilterClause(item: unknown, clause: string, depth = 0): boolean {
  if (depth > 32) return false
  const clean = clause.trim()
  if (!clean) return false
  if (isWrappedInParens(clean)) {
    return evalFilterPredicate(item, clean.slice(1, -1), depth + 1)
  }
  if (clean.startsWith('!') && !clean.startsWith('!=')) {
    return !evalSingleFilterClause(item, clean.slice(1), depth + 1)
  }
  const ops = ['===', '!==', '==', '!=', '>=', '<=', '>', '<'] as const
  let opMatch: { op: (typeof ops)[number]; idx: number } | null = null
  let inQuote = ''
  let parenDepth = 0
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]
    if (inQuote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inQuote) inQuote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch
      continue
    }
    if (ch === '(') {
      parenDepth += 1
      continue
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      continue
    }
    if (parenDepth > 0) continue
    for (const op of ops) {
      if (clean.startsWith(op, i)) {
        opMatch = { op, idx: i }
        break
      }
    }
    if (opMatch) break
  }

  if (!opMatch) {
    const resolved = resolveRelativeFilterPath(item, clean)
    return resolved.found && Boolean(resolved.value)
  }

  const leftRaw = clean.slice(0, opMatch.idx).trim()
  const rightRaw = clean.slice(opMatch.idx + opMatch.op.length).trim()
  const leftRes = resolveRelativeFilterPath(item, leftRaw)
  if (!leftRes.found) return opMatch.op === '!=' || opMatch.op === '!=='

  const rightVal = rightRaw.startsWith('@')
    ? resolveRelativeFilterPath(item, rightRaw).value
    : (() => {
        const lit = parseFilterLiteral(rightRaw)
        return lit.ok ? lit.value : rightRaw
      })()

  const lv = leftRes.value
  switch (opMatch.op) {
    case '==':
    case '===':
      return lv === rightVal
    case '!=':
    case '!==':
      return lv !== rightVal
    case '>':
      return typeof lv === 'number' && typeof rightVal === 'number'
        ? lv > rightVal
        : typeof lv === 'string' && typeof rightVal === 'string'
          ? lv > rightVal
          : false
    case '>=':
      return typeof lv === 'number' && typeof rightVal === 'number'
        ? lv >= rightVal
        : typeof lv === 'string' && typeof rightVal === 'string'
          ? lv >= rightVal
          : false
    case '<':
      return typeof lv === 'number' && typeof rightVal === 'number'
        ? lv < rightVal
        : typeof lv === 'string' && typeof rightVal === 'string'
          ? lv < rightVal
          : false
    case '<=':
      return typeof lv === 'number' && typeof rightVal === 'number'
        ? lv <= rightVal
        : typeof lv === 'string' && typeof rightVal === 'string'
          ? lv <= rightVal
          : false
  }
}

function evalFilterPredicate(item: unknown, expr: string, depth = 0): boolean {
  if (depth > 32) return false
  const orClauses = splitLogicalClauses(expr, '||')
  for (const orPart of orClauses) {
    const andClauses = splitLogicalClauses(orPart, '&&')
    if (andClauses.every((c) => evalSingleFilterClause(item, c, depth + 1))) {
      return true
    }
  }
  return false
}

function collectDescendants(node: unknown, depth: number, out: unknown[]): void {
  if (depth > MAX_JSONPATH_DEPTH || out.length >= MAX_JSONPATH_VISITED) return
  out.push(node)
  if (Array.isArray(node)) {
    for (const el of node) {
      if (out.length >= MAX_JSONPATH_VISITED) break
      collectDescendants(el, depth + 1, out)
    }
  } else if (isPlainRecord(node)) {
    for (const k of Object.keys(node)) {
      if (FORBIDDEN_KEYS.has(k)) continue
      if (out.length >= MAX_JSONPATH_VISITED) break
      collectDescendants(node[k], depth + 1, out)
    }
  }
}

function applyStep(candidates: unknown[], step: JsonPathStep): unknown[] {
  const next: unknown[] = []
  const push = (val: unknown) => {
    if (next.length < MAX_JSONPATH_RESULTS) next.push(val)
  }

  const targets: unknown[] = []
  if (step.recursive) {
    for (const c of candidates) {
      collectDescendants(c, 0, targets)
      if (targets.length >= MAX_JSONPATH_VISITED) break
    }
  } else {
    targets.push(...candidates)
  }

  for (const cur of targets) {
    if (next.length >= MAX_JSONPATH_RESULTS) break
    if (step.kind === 'prop') {
      if (isPlainRecord(cur)) {
        const got = safeOwnProp(cur, step.key)
        if (got.found) push(got.value)
      }
    } else if (step.kind === 'wildcard') {
      if (Array.isArray(cur)) {
        for (const el of cur) push(el)
      } else if (isPlainRecord(cur)) {
        for (const k of Object.keys(cur)) {
          if (!FORBIDDEN_KEYS.has(k)) push(cur[k])
        }
      }
    } else if (step.kind === 'index') {
      if (Array.isArray(cur)) {
        const idx = step.index < 0 ? cur.length + step.index : step.index
        if (idx >= 0 && idx < cur.length) push(cur[idx])
      }
    } else if (step.kind === 'slice') {
      if (Array.isArray(cur)) {
        const len = cur.length
        let s = step.start ?? 0
        let e = step.end ?? len
        if (s < 0) s = Math.max(0, len + s)
        if (e < 0) e = Math.max(0, len + e)
        s = Math.min(len, Math.max(0, s))
        e = Math.min(len, Math.max(0, e))
        for (let k = s; k < e; k++) push(cur[k])
      }
    } else if (step.kind === 'filter') {
      if (Array.isArray(cur)) {
        for (const el of cur) {
          if (evalFilterPredicate(el, step.expr)) push(el)
        }
      } else if (isPlainRecord(cur)) {
        for (const k of Object.keys(cur)) {
          if (!FORBIDDEN_KEYS.has(k) && evalFilterPredicate(cur[k], step.expr)) {
            push(cur[k])
          }
        }
      }
    }
  }

  return next
}

/**
 * Safe, zero-eval JSONPath evaluator supporting `$.a.b`, `['key']`, `[0]`, `[-1]`,
 * `[start:end]`, `[*]`, `$..key`, and filter predicates `[?(@.k==v)]`, `[?(@.k>n)]`.
 */
export function evaluateJsonPathExpression(root: unknown, expr: string): JsonPathEvalResult {
  const parsed = parseJsonPathSteps(expr)
  if (!parsed.ok) return { ok: false, matches: [], error: parsed.error }
  if (parsed.steps.length === 0) return { ok: true, matches: [root] }

  let current: unknown[] = [root]
  for (const step of parsed.steps) {
    current = applyStep(current, step)
    if (current.length === 0) break
  }
  return { ok: true, matches: current }
}

function cellToString(val: unknown): string {
  if (val === null || val === undefined) return ''
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  try {
    return JSON.stringify(val)
  } catch {
    return String(val)
  }
}

function detectDelimiter(text: string, contentType?: string): ',' | '\t' {
  const ct = (contentType || '').toLowerCase()
  if (ct.includes('tab-separated') || ct.includes('tsv')) return '\t'
  const normalized = text.replace(/\r\n?/g, '\n')
  const firstNewline = normalized.indexOf('\n')
  const firstLine = firstNewline >= 0 ? normalized.slice(0, firstNewline) : normalized
  let commas = 0
  let tabs = 0
  let inQuotes = false
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i]
    if (ch === '"') inQuotes = !inQuotes
    else if (!inQuotes) {
      if (ch === ',') commas += 1
      else if (ch === '\t') tabs += 1
    }
  }
  return tabs > 0 && tabs >= commas ? '\t' : ','
}

function parseRfc4180Rows(src: string, delimiter: ',' | '\t', maxDataRows: number): {
  headers: string[]
  rows: string[][]
  truncated: boolean
} | null {
  const allRows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let i = 0
  let truncated = false
  const rowCap = maxDataRows + 1 // header + data rows

  while (i < src.length) {
    const ch = src[i]
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"'
          i += 2
        } else {
          inQuotes = false
          i += 1
        }
      } else {
        cell += ch
        i += 1
      }
      continue
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true
      i += 1
      continue
    }
    if (ch === delimiter) {
      row.push(cell)
      cell = ''
      i += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i += 2
      else i += 1
      row.push(cell)
      cell = ''
      if (!(row.length === 1 && row[0].trim() === '')) {
        if (allRows.length < rowCap) {
          allRows.push(row)
        } else {
          truncated = true
          break
        }
      }
      row = []
      continue
    }
    cell += ch
    i += 1
  }

  if (!truncated && (cell.length > 0 || row.length > 0)) {
    row.push(cell)
    if (!(row.length === 1 && row[0].trim() === '')) {
      if (allRows.length < rowCap) allRows.push(row)
      else truncated = true
    }
  }

  if (allRows.length === 0) return null
  const headers = allRows[0].map((h, idx) => h.trim() || `col_${idx + 1}`)
  if (headers.length < 2 && allRows.length < 2) return null

  const rows = allRows.slice(1).map((r) => {
    const normalized = new Array<string>(headers.length)
    for (let c = 0; c < headers.length; c++) {
      normalized[c] = r[c] ?? ''
    }
    return normalized
  })
  return { headers, rows, truncated }
}

/**
 * Parses RFC 4180 CSV/TSV text OR a JSON array of objects into a tabular preview.
 */
export function parseCsvPreviewRows(
  text: string,
  maxRows = 500,
  contentType?: string
): CsvPreviewData | null {
  if (typeof text !== 'string') return null
  const clean = text.replace(/^\uFEFF/, '')
  const trimmed = clean.trim()
  if (!trimmed) return null

  // JSON array-of-objects tabular extraction
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.some(isPlainRecord)) {
        const cap = Math.max(1, maxRows)
        const truncated = parsed.length > cap
        const slice = parsed.slice(0, cap)
        const headerSet = new Set<string>()
        const headers: string[] = []
        for (const item of slice) {
          if (isPlainRecord(item)) {
            for (const key of Object.keys(item)) {
              if (!FORBIDDEN_KEYS.has(key) && !headerSet.has(key)) {
                headerSet.add(key)
                headers.push(key)
              }
            }
          }
        }
        if (headers.length === 0) return null
        const rows = slice.map((item) => {
          if (!isPlainRecord(item)) {
            const r = new Array<string>(headers.length).fill('')
            r[0] = cellToString(item)
            return r
          }
          return headers.map((h) => {
            const got = safeOwnProp(item, h)
            return got.found ? cellToString(got.value) : ''
          })
        })
        return { headers, rows, truncated }
      }
    } catch {
      // fall through to CSV/TSV parser
    }
  }

  const delimiter = detectDelimiter(clean, contentType)
  return parseRfc4180Rows(clean, delimiter, Math.max(1, maxRows))
}

function truncateUtf8(str: string, maxBytes: number): { text: string; totalBytes: number; truncated: boolean } {
  const enc = new TextEncoder()
  const bytes = enc.encode(str)
  if (bytes.byteLength <= maxBytes) {
    return { text: str, totalBytes: bytes.byteLength, truncated: false }
  }
  const dec = new TextDecoder('utf-8', { fatal: false })
  return {
    text: dec.decode(bytes.subarray(0, maxBytes)),
    totalBytes: bytes.byteLength,
    truncated: true
  }
}

function escapeHtmlAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeHtmlText(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function serializeSanitizedNode(
  node: Node,
  insideRawTag = false,
  allowedCspMeta?: Element
): string {
  if (node.nodeType === 3) {
    const txt = node.nodeValue || ''
    return insideRawTag
      ? txt.replace(/<\/(style|xmp|noembed|noframes)/gi, '<\\/$1')
      : escapeHtmlText(txt)
  }
  if (node.nodeType !== 1) return ''
  const el = node as Element
  const tag = el.tagName.toLowerCase()
  if (DISALLOWED_PREVIEW_TAGS.has(tag)) return ''
  if (tag === 'meta' && el !== allowedCspMeta && el.hasAttribute('http-equiv')) {
    return ''
  }
  let attrs = ''
  for (const attr of Array.from(el.attributes)) {
    if (!VALID_HTML_ATTR_NAME_RE.test(attr.name)) continue
    const attrLow = attr.name.toLowerCase()
    if (attrLow.startsWith('on') || attrLow === 'srcdoc') continue
    const normalizedVal = attr.value.replace(/[\u0000-\u0020]+/g, '')
    if (DANGEROUS_URL_SCHEME_RE.test(normalizedVal)) continue
    attrs += ` ${attr.name}="${escapeHtmlAttr(attr.value)}"`
  }
  if (HTML_VOID_ELEMENTS.has(tag)) {
    return `<${tag}${attrs}>`
  }
  const rawChild = HTML_RAW_TEXT_ELEMENTS.has(tag)
  let inner = ''
  for (const child of Array.from(el.childNodes)) {
    inner += serializeSanitizedNode(child, rawChild, allowedCspMeta)
  }
  return `<${tag}${attrs}>${inner}</${tag}>`
}

function stripUnsafeHtmlFallback(source: string): string {
  let out = source
  let iter = 0
  while (iter < 20) {
    const prev = out
    out = out
      .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, '')
      .replace(/<\/?script\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/<iframe\b[\s\S]*?(?:<\/iframe\s*>|$)/gi, '')
      .replace(/<\/?iframe\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/<object\b[\s\S]*?(?:<\/object\s*>|$)/gi, '')
      .replace(/<\/?object\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/<applet\b[\s\S]*?(?:<\/applet\s*>|$)/gi, '')
      .replace(/<\/?applet\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/<frameset\b[\s\S]*?(?:<\/frameset\s*>|$)/gi, '')
      .replace(/<\/?(?:frame|frameset)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/<foreignobject\b[\s\S]*?(?:<\/foreignobject\s*>|$)/gi, '')
      .replace(/<\/?foreignobject\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/<\/?embed\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/<\/?base\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/<\/?meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, '')
      .replace(/[\s/]+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/[\s/]+srcdoc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(
        /[\s/]+[a-z0-9_:-]+\s*=\s*(?:"[\s\u0000-\u0020]*(?:javascript|vbscript):[^"]*"|'[\s\u0000-\u0020]*(?:javascript|vbscript):[^']*'|[\s\u0000-\u0020]*(?:javascript|vbscript):[^\s>]*)/gi,
        ''
      )
    if (out === prev) break
    iter += 1
  }
  return out
}

export function buildSandboxedPreviewSrcdoc(rawSource: string, isSvg: boolean): string {
  const safeSource = typeof rawSource === 'string' ? rawSource : String(rawSource ?? '')
  const withoutDoctype = safeSource.replace(/^\s*<!doctype\b[^>]*>/i, '')
  const wrapped = isSvg
    ? `<head><style>html,body{margin:0;padding:12px;min-height:100vh;box-sizing:border-box;display:grid;place-items:center;background:#fff;}svg{max-width:100%;max-height:88vh;height:auto;}</style></head><body>${withoutDoctype}</body>`
    : withoutDoctype

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(wrapped, 'text/html')
    for (const el of Array.from(
      doc.querySelectorAll(
        'base, script, iframe, frame, frameset, object, embed, applet, foreignobject, meta[http-equiv]'
      )
    )) {
      el.remove()
    }
    const cspMeta = doc.createElement('meta')
    cspMeta.setAttribute('http-equiv', 'Content-Security-Policy')
    cspMeta.setAttribute('content', SANDBOX_CSP_CONTENT)
    const head =
      doc.head || doc.documentElement.insertBefore(doc.createElement('head'), doc.documentElement.firstChild)
    head.insertBefore(cspMeta, head.firstChild)
    return `<!doctype html>${serializeSanitizedNode(doc.documentElement, false, cspMeta)}`
  }

  // Fallback for non-DOM environments (Node unit tests)
  const stripped = stripUnsafeHtmlFallback(wrapped)
  return `<!doctype html>${SANDBOX_CSP_META}${stripped}`
}

/**
 * Renders untrusted HTML or SVG inside a strictly sandboxed `<iframe sandbox="">`
 * with a restrictive `default-src 'none'` CSP meta tag and 256 KiB cap.
 * Never injects into host DOM or renders SVG inside a host `<img>`.
 */
export function renderSandboxedHtmlPreview(htmlOrSvg: string, contentType: string): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'preview-frame-wrap'

  const ctLow = (contentType || '').toLowerCase()
  const isSvg =
    ctLow.includes('svg') || /^\s*(?:<\?xml[\s\S]*?\?>\s*)?<svg[\s>]/i.test(htmlOrSvg)

  const { text: safeSrc, totalBytes, truncated } = truncateUtf8(htmlOrSvg, MAX_PREVIEW_BYTES)

  const infoRow = document.createElement('div')
  infoRow.className = 'row wrap'
  const secTag = document.createElement('span')
  secTag.className = 'row muted grow'
  secTag.style.fontSize = '0.75rem'
  secTag.append(createIcon('shieldCheck', 13))
  const secTxt = document.createElement('span')
  secTxt.textContent = isSvg
    ? 'Sandboxed SVG preview (scripts, network & same-origin disabled)'
    : 'Sandboxed HTML preview (scripts, forms, network & same-origin disabled)'
  secTag.append(secTxt)
  infoRow.append(secTag)
  wrap.append(infoRow)

  if (truncated) {
    const warn = document.createElement('div')
    warn.className = 'field-warn'
    warn.setAttribute('role', 'status')
    warn.append(createIcon('alertTriangle', 14))
    const wt = document.createElement('span')
    wt.textContent = `Preview truncated at 256 KiB (original size: ${formatBytes(totalBytes)}).`
    warn.append(wt)
    wrap.append(warn)
  }

  const srcdoc = buildSandboxedPreviewSrcdoc(safeSrc, isSvg)

  const iframe = document.createElement('iframe')
  iframe.className = 'preview-frame'
  iframe.setAttribute('sandbox', '')
  iframe.setAttribute('referrerpolicy', 'no-referrer')
  iframe.title = isSvg ? 'Sandboxed SVG response preview' : 'Sandboxed HTML response preview'
  iframe.srcdoc = srcdoc

  wrap.append(iframe)
  return wrap
}

const tableCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function compareCells(a: string, b: string, dir: 'ascending' | 'descending'): number {
  const ta = a.trim()
  const tb = b.trim()
  if (ta === '' && tb === '') return 0
  if (ta === '') return 1
  if (tb === '') return -1

  const na = Number(ta)
  const nb = Number(tb)
  let cmp: number
  if (Number.isFinite(na) && Number.isFinite(nb)) {
    cmp = na - nb
  } else {
    cmp = tableCollator.compare(ta, tb)
  }
  return dir === 'ascending' ? cmp : -cmp
}

/**
 * Renders an accessible, horizontally scrollable, click-to-sort data table
 * (Modern Web Guidance `sortable-table` compliant: Invoker Commands `--sort` with fallback,
 * in-place `moveBefore` row reordering preserving DOM state, `aria-sort` only on the active
 * column, `aria-description="Sortable"`, `role="status"` announcements, and `.cv-row` at `idx >= 40`).
 */
export function renderSortableDataTable(
  headers: string[],
  rows: string[][],
  caption: string,
  truncated = false
): HTMLDivElement {
  const outer = document.createElement('div')
  outer.className = 'stack-sm'

  const tableId = nextUid('sort-tbl')
  const capId = nextUid('sort-cap')

  const scrollWrap = document.createElement('div')
  scrollWrap.className = 'table-wrapper'
  scrollWrap.tabIndex = 0
  scrollWrap.setAttribute('role', 'region')
  scrollWrap.setAttribute('aria-labelledby', capId)

  const table = document.createElement('table')
  table.id = tableId
  table.className = 'data-table'

  const safeHeaders = Array.isArray(headers) ? headers : []
  const safeRows = Array.isArray(rows) ? rows : []
  headers = safeHeaders
  rows = safeRows
  const capEl = document.createElement('caption')
  capEl.id = capId
  capEl.textContent = `${caption} · ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}${truncated ? ' (capped)' : ''}`
  table.append(capEl)

  const statusLive = document.createElement('div')
  statusLive.className = 'sr-only'
  statusLive.setAttribute('role', 'status')
  statusLive.setAttribute('aria-atomic', 'true')
  let lastStatusMsg = ''
  const announceSort = (msg: string) => {
    const next = msg === lastStatusMsg ? `${msg}\u00A0` : msg
    lastStatusMsg = next
    statusLive.textContent = next
  }

  let sortCol = -1
  let sortDir: 'none' | 'ascending' | 'descending' = 'none'

  const thead = document.createElement('thead')
  const headTr = document.createElement('tr')
  const thCells: HTMLTableCellElement[] = []

  const tbody = document.createElement('tbody')

  // Build row elements once so sorting moves existing <tr> nodes in place via moveBefore()
  const rowRecords = rows.map((r, origIdx) => {
    const tr = document.createElement('tr')
    if (origIdx >= 40) tr.className = 'cv-row'
    for (let c = 0; c < headers.length; c++) {
      const td = document.createElement('td')
      const val = r[c] ?? ''
      td.textContent = val
      if (val.length > 44) td.title = val
      tr.append(td)
    }
    return { tr, cells: r, origIdx }
  })

  if (rowRecords.length === 0) {
    const tr = document.createElement('tr')
    const td = document.createElement('td')
    td.colSpan = Math.max(1, headers.length)
    td.className = 'muted'
    td.textContent = '(no data rows)'
    tr.append(td)
    tbody.append(tr)
  } else {
    const frag = document.createDocumentFragment()
    for (const rec of rowRecords) frag.append(rec.tr)
    tbody.append(frag)
  }

  const moveRowInPlace = (tr: HTMLTableRowElement) => {
    const parentWithMove = tbody as HTMLElement & {
      moveBefore?: (node: Node, child: Node | null) => void
    }
    if (typeof parentWithMove.moveBefore === 'function') {
      parentWithMove.moveBefore(tr, null)
    } else {
      tbody.append(tr)
    }
  }

  const reorderRows = () => {
    if (rowRecords.length === 0) return
    const dir = sortDir
    const ordered =
      sortCol >= 0 && dir !== 'none'
        ? [...rowRecords].sort(
            (a, b) => compareCells(a.cells[sortCol] ?? '', b.cells[sortCol] ?? '', dir) || a.origIdx - b.origIdx
          )
        : rowRecords
    ordered.forEach((rec, idx) => {
      rec.tr.classList.toggle('cv-row', idx >= 40)
      moveRowInPlace(rec.tr)
    })
  }

  const syncHeaderSort = () => {
    thCells.forEach((th, idx) => {
      const state = idx === sortCol ? sortDir : 'none'
      if (state === 'none') {
        th.removeAttribute('aria-sort')
      } else {
        th.setAttribute('aria-sort', state)
      }
      const iconSlot = th.querySelector<HTMLElement>('[data-sort-icon="true"]')
      if (iconSlot) {
        iconSlot.textContent = ''
        if (state === 'ascending') iconSlot.append(createIcon('arrowUp', 11))
        else if (state === 'descending') iconSlot.append(createIcon('arrowDown', 11))
      }
    })
  }

  const triggerSortByCol = (colIdx: number) => {
    if (sortCol !== colIdx) {
      sortCol = colIdx
      sortDir = 'ascending'
    } else if (sortDir === 'ascending') {
      sortDir = 'descending'
    } else {
      sortCol = -1
      sortDir = 'none'
    }
    syncHeaderSort()
    reorderRows()
    const colName = headers[colIdx] || `column ${colIdx + 1}`
    const rowWord = rows.length === 1 ? 'row' : 'rows'
    announceSort(
      sortDir === 'none'
        ? `Restored original row order, ${rows.length} ${rowWord}`
        : `Sorted by ${colName}, ${sortDir}, ${rows.length} ${rowWord}`
    )
  }

  const hasInvokers = supportsInvokerCommands()
  if (hasInvokers) {
    table.addEventListener('command', (ev) => {
      const ce = ev as Event & { command?: string; source?: Element | null }
      if (ce.command !== '--sort' || !ce.source) return
      const colAttr = ce.source.getAttribute('data-sort-col')
      const colIdx = colAttr !== null ? Number(colAttr) : -1
      if (Number.isInteger(colIdx) && colIdx >= 0 && colIdx < headers.length) {
        triggerSortByCol(colIdx)
      }
    })
  }

  headers.forEach((h, colIdx) => {
    const th = document.createElement('th')
    th.scope = 'col'

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sm ghost'
    btn.dataset.sortCol = String(colIdx)
    btn.setAttribute('commandfor', tableId)
    btn.setAttribute('command', '--sort')
    btn.setAttribute('aria-description', 'Sortable')
    btn.style.cssText =
      'inline-size:100%;justify-content:flex-start;border:0;min-block-size:24px;font-weight:600;'
    const lbl = document.createElement('span')
    lbl.textContent = h
    const iconSlot = document.createElement('span')
    iconSlot.dataset.sortIcon = 'true'
    iconSlot.setAttribute('aria-hidden', 'true')
    iconSlot.style.display = 'inline-flex'
    btn.append(lbl, iconSlot)

    if (!hasInvokers) {
      btn.addEventListener('click', () => triggerSortByCol(colIdx))
    }

    th.append(btn)
    thCells.push(th)
    headTr.append(th)
  })

  thead.append(headTr)
  table.append(thead, tbody)
  scrollWrap.append(table)
  outer.append(scrollWrap, statusLive)

  if (truncated) {
    const note = document.createElement('div')
    note.className = 'muted'
    note.style.fontSize = '0.75rem'
    note.textContent = `Showing first ${rows.length} rows (display cap reached).`
    outer.append(note)
  }

  return outer
}

function decodeBase64ToBytes(raw: string): Uint8Array<ArrayBuffer> {
  const safeRaw = typeof raw === 'string' ? raw : String(raw ?? '')
  const clean = safeRaw.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '')
  if (!clean) return new Uint8Array(new ArrayBuffer(0))
  try {
    const bin = atob(clean)
    const out = new Uint8Array(new ArrayBuffer(bin.length))
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    const encoded = new TextEncoder().encode(safeRaw)
    const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength))
    copy.set(encoded)
    return copy
  }
}

/**
 * Renders a 16-byte-per-row hexadecimal + ASCII dump table (`.hex-table`)
 * with `tabular-nums`, `.cv-row` deferral at `idx >= 40`, and a 16 KiB cap.
 */
export function renderHexDumpView(
  textOrBase64: string,
  isBase64 = false,
  maxBytes = 16384
): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'stack-sm'

  const allBytes = isBase64
    ? decodeBase64ToBytes(textOrBase64)
    : new TextEncoder().encode(textOrBase64)
  const totalBytes = allBytes.byteLength

  if (totalBytes === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    empty.textContent = '(empty response — 0 bytes)'
    wrap.append(empty)
    return wrap
  }

  const shownBytes = Math.min(totalBytes, Math.max(16, maxBytes))
  const slice = allBytes.subarray(0, shownBytes)

  const head = document.createElement('div')
  head.className = 'row wrap'
  const meta = document.createElement('span')
  meta.className = 'mono muted grow'
  meta.style.fontSize = '0.75rem'
  meta.textContent = `${formatBytes(totalBytes)} (${totalBytes} bytes)${totalBytes > shownBytes ? ` · showing first ${formatBytes(shownBytes)}` : ''}`

  const cpBtn = document.createElement('button')
  cpBtn.type = 'button'
  cpBtn.className = 'sm ghost'
  cpBtn.append(createIcon('copy', 12))
  const cpTxt = document.createElement('span')
  cpTxt.textContent = 'Copy Hex'
  cpBtn.append(cpTxt)
  cpBtn.addEventListener('click', async () => {
    let hex = ''
    for (let i = 0; i < slice.length; i++) {
      hex += slice[i].toString(16).padStart(2, '0')
    }
    await copyText(hex)
    showToast('Hex dump copied', 'ok')
  })

  head.append(meta, cpBtn)
  wrap.append(head)

  const table = document.createElement('div')
  table.className = 'hex-table'
  table.setAttribute('role', 'region')
  table.setAttribute('aria-label', 'Response hexadecimal dump')

  const totalRows = Math.ceil(shownBytes / 16)
  for (let rowIdx = 0; rowIdx < totalRows; rowIdx++) {
    const offset = rowIdx * 16
    const pairs: string[] = []
    let ascii = ''
    for (let col = 0; col < 16; col++) {
      const idx = offset + col
      if (idx < shownBytes) {
        const b = slice[idx]
        pairs.push(b.toString(16).padStart(2, '0'))
        ascii += b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'
      } else {
        pairs.push('  ')
        ascii += ' '
      }
    }

    const row = document.createElement('div')
    row.className = rowIdx >= 40 ? 'hex-row cv-row' : 'hex-row'

    const offEl = document.createElement('span')
    offEl.className = 'hex-offset'
    offEl.textContent = offset.toString(16).padStart(8, '0')

    const hexEl = document.createElement('span')
    hexEl.className = 'hex-bytes'
    hexEl.textContent = `${pairs.slice(0, 8).join(' ')}  ${pairs.slice(8).join(' ')}`

    const ascEl = document.createElement('span')
    ascEl.className = 'hex-ascii'
    ascEl.textContent = ascii

    row.append(offEl, hexEl, ascEl)
    table.append(row)
  }

  wrap.append(table)
  if (totalBytes > shownBytes) {
    wrap.append(renderTruncationNotice(shownBytes, totalBytes, 'bytes'))
  }
  return wrap
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  const lowHay = haystack.toLowerCase()
  const lowNeedle = needle.toLowerCase()
  let count = 0
  let pos = 0
  while (pos <= lowHay.length - lowNeedle.length) {
    const idx = lowHay.indexOf(lowNeedle, pos)
    if (idx === -1) break
    count += 1
    pos = idx + Math.max(1, lowNeedle.length)
    if (count >= 10000) break
  }
  return count
}

export type ResponseSearchBarElement = HTMLDivElement & {
  refresh: () => boolean
}

/**
 * Creates a Ctrl+F response search bar with live match counter (`3 / 12`),
 * Previous/Next match stepping, and Escape reset.
 */
export function createResponseSearchBar(
  getText: () => string,
  onHighlight: (query: string, activeIdx: number, total: number) => void
): ResponseSearchBarElement {
  const bar = document.createElement('div') as ResponseSearchBarElement
  bar.className = 'filter-bar'
  bar.setAttribute('role', 'search')
  bar.setAttribute('aria-label', 'Find in response')

  const inputId = nextUid('res-find')
  const inp = document.createElement('input')
  inp.id = inputId
  inp.type = 'search'
  inp.className = 'grow'
  inp.style.minInlineSize = '120px'
  inp.placeholder = 'Find in response (Ctrl+F)…'
  inp.setAttribute('aria-label', 'Find in response')

  const counter = document.createElement('span')
  counter.className = 'mono muted'
  counter.style.cssText = 'font-size:0.75rem;min-inline-size:3.5rem;text-align:center;'
  counter.setAttribute('aria-live', 'polite')

  let currentQuery = ''
  let activeIdx = -1
  let totalMatches = 0

  const syncUi = (notify = true) => {
    if (!currentQuery) {
      counter.textContent = ''
      prevBtn.disabled = true
      nextBtn.disabled = true
      clearBtn.disabled = true
      if (notify) onHighlight('', -1, 0)
      return
    }
    counter.textContent = totalMatches > 0 ? `${activeIdx + 1} / ${totalMatches}` : '0 / 0'
    prevBtn.disabled = totalMatches === 0
    nextBtn.disabled = totalMatches === 0
    clearBtn.disabled = false
    if (notify) onHighlight(currentQuery, activeIdx, totalMatches)
  }

  const recompute = () => {
    currentQuery = inp.value
    if (!currentQuery) {
      activeIdx = -1
      totalMatches = 0
      syncUi(true)
      return
    }
    totalMatches = countOccurrences(getText(), currentQuery)
    activeIdx = totalMatches > 0 ? 0 : -1
    syncUi(true)
  }

  const stepMatch = (delta: number) => {
    if (totalMatches <= 0) return
    activeIdx = (activeIdx + delta + totalMatches) % totalMatches
    syncUi(true)
  }

  const prevBtn = document.createElement('button')
  prevBtn.type = 'button'
  prevBtn.className = 'sm ghost icon-btn'
  prevBtn.setAttribute('aria-label', 'Previous match')
  prevBtn.title = 'Previous match (Shift+Enter)'
  prevBtn.disabled = true
  prevBtn.append(createIcon('arrowUp', 13))
  prevBtn.addEventListener('click', () => stepMatch(-1))

  const nextBtn = document.createElement('button')
  nextBtn.type = 'button'
  nextBtn.className = 'sm ghost icon-btn'
  nextBtn.setAttribute('aria-label', 'Next match')
  nextBtn.title = 'Next match (Enter)'
  nextBtn.disabled = true
  nextBtn.append(createIcon('arrowDown', 13))
  nextBtn.addEventListener('click', () => stepMatch(1))

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = 'sm ghost icon-btn'
  clearBtn.setAttribute('aria-label', 'Clear search')
  clearBtn.title = 'Clear search (Escape)'
  clearBtn.disabled = true
  clearBtn.append(createIcon('close', 13))
  clearBtn.addEventListener('click', () => {
    inp.value = ''
    recompute()
    inp.focus()
  })

  const debouncedRecompute = debounce(() => {
    if (inp.value === currentQuery) return
    recompute()
  }, 120)
  inp.addEventListener('input', debouncedRecompute)
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      if (inp.value !== currentQuery) recompute()
      else stepMatch(e.shiftKey ? -1 : 1)
    } else if (e.key === 'Escape') {
      if (e.isComposing || e.keyCode === 229) return
      if (inp.value) {
        e.preventDefault()
        inp.value = ''
        recompute()
      }
    }
  })

  bar.refresh = (): boolean => {
    currentQuery = inp.value
    if (!currentQuery) {
      activeIdx = -1
      totalMatches = 0
      syncUi(false)
      return false
    }
    totalMatches = countOccurrences(getText(), currentQuery)
    activeIdx = totalMatches > 0 ? Math.min(Math.max(0, activeIdx), totalMatches - 1) : -1
    syncUi(true)
    return true
  }

  bar.append(inp, counter, prevBtn, nextBtn, clearBtn)
  return bar
}

/**
 * Downloads response body via `orca.files.saveAs` when available for text payloads,
 * or falls back cleanly to a browser Blob download (supporting binary base64 payloads).
 */
export async function downloadResponseBody(
  body: string,
  contentType: string,
  suggestedName: string,
  isBase64 = false
): Promise<void> {
  const mimeType = (contentType || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream'
  const safeName = suggestedName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'response.bin'

  if (!isBase64 && typeof orca !== 'undefined' && orca.files?.saveAs) {
    try {
      await orca.files.saveAs({
        suggestedName: safeName,
        mimeType,
        data: body
      })
      return
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save dialog cancelled or failed', 'warn')
      return
    }
  }

  const blobPart: BlobPart = isBase64 ? decodeBase64ToBytes(body) : body
  const blob = new Blob([blobPart], { type: mimeType })
  const url = URL.createObjectURL(blob)
  try {
    const a = document.createElement('a')
    a.href = url
    a.download = safeName
    a.style.display = 'none'
    document.body.append(a)
    a.click()
    a.remove()
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export interface DetectedResponseJwt {
  token: string
  source: string
  decoded: {
    header: Record<string, unknown>
    payload: Record<string, unknown>
    signature: string
    expired?: boolean
    expiresInSec?: number
    alg?: string
  }
}

const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]{4,}$/
const MAX_JWT_SCAN_BODY_CHARS = 512_000
const MAX_JWT_TOKEN_CHARS = 16_384
const MAX_JWT_SCAN_DEPTH = 4
const MAX_JWT_SCAN_VISITED = 400
const PRIORITY_JWT_KEYS = new Set([
  'access_token',
  'accesstoken',
  'id_token',
  'idtoken',
  'token',
  'jwt',
  'auth_token',
  'authtoken',
  'bearer',
  'refresh_token',
  'refreshtoken'
])
const PRIORITY_JWT_HEADERS = new Set([
  'authorization',
  'x-access-token',
  'x-auth-token',
  'x-jwt',
  'x-id-token',
  'set-cookie'
])

function decodeBase64UrlToUtf8(seg: string): string | null {
  if (!JWT_SEGMENT_RE.test(seg)) return null
  const padded = seg.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (seg.length % 4)) % 4)
  try {
    const bin = atob(padded)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return null
  }
}

function tryDecodeStrictJwt(rawCandidate: string): DetectedResponseJwt['decoded'] & { token: string } | null {
  const cleaned = rawCandidate.trim().replace(/^Bearer\s+/i, '').trim()
  if (!cleaned || cleaned.length > MAX_JWT_TOKEN_CHARS || cleaned.includes(' ')) return null
  const parts = cleaned.split('.')
  if (parts.length !== 3) return null
  const [hSeg, pSeg, sigSeg] = parts
  if (!JWT_SEGMENT_RE.test(hSeg) || !JWT_SEGMENT_RE.test(pSeg) || !JWT_SEGMENT_RE.test(sigSeg)) {
    return null
  }
  const hTxt = decodeBase64UrlToUtf8(hSeg)
  const pTxt = decodeBase64UrlToUtf8(pSeg)
  if (!hTxt || !pTxt) return null
  try {
    const header: unknown = JSON.parse(hTxt)
    const payload: unknown = JSON.parse(pTxt)
    if (!isPlainRecord(header) || !isPlainRecord(payload)) return null
    const hasJwtHeaderHint =
      typeof header.alg === 'string' ||
      typeof header.typ === 'string' ||
      typeof header.kid === 'string'
    if (!hasJwtHeaderHint) return null

    const alg = typeof header.alg === 'string' ? header.alg : undefined
    const expiresInSec =
      typeof payload.exp === 'number' && Number.isFinite(payload.exp)
        ? Math.floor(payload.exp - Date.now() / 1000)
        : undefined
    const expired = expiresInSec !== undefined ? expiresInSec <= 0 : undefined

    return {
      token: cleaned,
      header,
      payload,
      signature: sigSeg,
      ...(alg !== undefined ? { alg } : {}),
      ...(expiresInSec !== undefined ? { expiresInSec } : {}),
      ...(expired !== undefined ? { expired } : {})
    }
  } catch {
    return null
  }
}

function extractJwtFromHeaderValue(val: string): ReturnType<typeof tryDecodeStrictJwt> {
  const direct = tryDecodeStrictJwt(val)
  if (direct) return direct
  // Scan Set-Cookie / key=value pairs without backtracking regexes
  for (const part of val.split(/[;,\s]+/)) {
    const eq = part.indexOf('=')
    const candidate = eq >= 0 ? part.slice(eq + 1) : part
    if (candidate.includes('.')) {
      const hit = tryDecodeStrictJwt(candidate)
      if (hit) return hit
    }
  }
  return null
}

/**
 * Safely scans response headers and top-level/nested JSON response fields for a valid
 * RFC 7515 3-segment JWT. Caps scan depth, node visits, and body size for safety.
 */
export function detectJwtInResponse(
  body: string,
  headers?: Record<string, string>
): DetectedResponseJwt | null {
  // 1. Scan response headers (priority auth headers first)
  if (headers && typeof headers === 'object') {
    const entries = Object.entries(headers)
    const prioritized = [
      ...entries.filter(([k]) => PRIORITY_JWT_HEADERS.has(k.toLowerCase())),
      ...entries.filter(([k]) => !PRIORITY_JWT_HEADERS.has(k.toLowerCase()))
    ]
    for (const [k, v] of prioritized) {
      if (typeof v !== 'string' || v.length < 16 || v.length > MAX_JWT_TOKEN_CHARS * 2) continue
      const hit = extractJwtFromHeaderValue(v)
      if (hit) {
        const { token, ...decoded } = hit
        return { token, source: `header:${k}`, decoded }
      }
    }
  }

  // 2. Scan response body
  if (typeof body !== 'string' || !body.trim()) return null
  const trimmed = body.trim()

  if (trimmed.length <= MAX_JWT_TOKEN_CHARS && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    const direct = tryDecodeStrictJwt(trimmed)
    if (direct) {
      const { token, ...decoded } = direct
      return { token, source: 'response body', decoded }
    }
    return null
  }

  if (trimmed.length > MAX_JWT_SCAN_BODY_CHARS) return null
  if (trimmed[0] !== '{' && trimmed[0] !== '[') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }

  let visited = 0
  let fallbackHit: DetectedResponseJwt | null = null

  const walk = (
    node: unknown,
    curPath: string,
    depth: number,
    inPriority: boolean
  ): DetectedResponseJwt | null => {
    if (depth > MAX_JWT_SCAN_DEPTH || visited >= MAX_JWT_SCAN_VISITED) return null
    visited += 1
    if (typeof node === 'string') {
      if (node.length >= 20 && node.length <= MAX_JWT_TOKEN_CHARS && node.includes('.')) {
        const hit = tryDecodeStrictJwt(node)
        if (hit) {
          const { token, ...decoded } = hit
          const res: DetectedResponseJwt = { token, source: curPath, decoded }
          if (inPriority) return res
          if (!fallbackHit) fallbackHit = res
        }
      }
      return null
    }
    if (Array.isArray(node)) {
      const cap = Math.min(node.length, 20)
      for (let i = 0; i < cap; i++) {
        if (visited >= MAX_JWT_SCAN_VISITED) break
        const found = walk(node[i], `${curPath}[${i}]`, depth + 1, inPriority)
        if (found) return found
      }
      return null
    }
    if (isPlainRecord(node)) {
      const keys = Object.keys(node).filter((k) => !FORBIDDEN_KEYS.has(k))
      const priorityKeys = keys.filter((k) => PRIORITY_JWT_KEYS.has(k.toLowerCase()))
      const otherKeys = keys.filter((k) => !PRIORITY_JWT_KEYS.has(k.toLowerCase()))
      for (const k of priorityKeys) {
        if (visited >= MAX_JWT_SCAN_VISITED) break
        const nextPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)
          ? `${curPath}.${k}`
          : `${curPath}[${JSON.stringify(k)}]`
        const val = node[k]
        if (typeof val === 'string') {
          const hit = tryDecodeStrictJwt(val)
          if (hit) {
            const { token, ...decoded } = hit
            return { token, source: nextPath, decoded }
          }
        } else {
          const found = walk(val, nextPath, depth + 1, true)
          if (found) return found
        }
      }
      for (const k of otherKeys) {
        if (visited >= MAX_JWT_SCAN_VISITED) break
        const nextPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)
          ? `${curPath}.${k}`
          : `${curPath}[${JSON.stringify(k)}]`
        const found = walk(node[k], nextPath, depth + 1, inPriority)
        if (found) return found
      }
    }
    return null
  }

  return walk(parsed, '$', 0, false) || fallbackHit
}

export interface InteractiveJsonTreeOptions {
  onCopyPath?: (jsonPath: string) => void
  onAddCapture?: (jsonPath: string, suggestedVar: string) => void
  onAddAssert?: (jsonPath: string, sampleValue: unknown) => void
  onOpenUrl?: (url: string) => void
}

const COLOR_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const COLOR_RGB_RE =
  /^rgba?\(\s*(?:\d{1,3}%?\s*,\s*){2}\d{1,3}%?(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i
const COLOR_HSL_RE =
  /^hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/
const HTTP_URL_RE = /^https?:\/\/[^\s"'<>\x00-\x1f\x7f]+$/i
const TREE_NODE_CHUNK = 1500
const MAX_TREE_RENDER_DEPTH = 64
const MAX_TREE_COUNT_CAP = 5_000
const MAX_TREE_FILTER_VISITS = 50_000

function isSafeCssColor(val: string): boolean {
  const t = val.trim()
  if (t.length > 48) return false
  return COLOR_HEX_RE.test(t) || COLOR_RGB_RE.test(t) || COLOR_HSL_RE.test(t)
}

function formatRelativeDateInfo(tsMs: number): { short: string; full: string } | null {
  if (!Number.isFinite(tsMs)) return null
  const date = new Date(tsMs)
  if (Number.isNaN(date.getTime())) return null
  const diffSec = Math.round((tsMs - Date.now()) / 1000)
  const abs = Math.abs(diffSec)
  let short: string
  if (abs < 5) {
    short = 'now'
  } else {
    try {
      const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' })
      if (abs < 60) short = rtf.format(diffSec, 'second')
      else if (abs < 3600) short = rtf.format(Math.round(diffSec / 60), 'minute')
      else if (abs < 86400) short = rtf.format(Math.round(diffSec / 3600), 'hour')
      else if (abs < 86400 * 365) short = rtf.format(Math.round(diffSec / 86400), 'day')
      else short = rtf.format(Math.round(diffSec / (86400 * 365)), 'year')
    } catch {
      const dir = diffSec >= 0 ? 'in ' : ''
      const suffix = diffSec < 0 ? ' ago' : ''
      if (abs < 60) short = `${dir}${abs}s${suffix}`
      else if (abs < 3600) short = `${dir}${Math.round(abs / 60)}m${suffix}`
      else if (abs < 86400) short = `${dir}${Math.round(abs / 3600)}h${suffix}`
      else short = `${dir}${Math.round(abs / 86400)}d${suffix}`
    }
  }
  return { short, full: `${date.toLocaleString()} (${date.toISOString()})` }
}

function detectDateDecorator(val: unknown): { short: string; full: string } | null {
  if (typeof val === 'string' && val.length >= 17 && val.length <= 40 && ISO_DATE_RE.test(val)) {
    return formatRelativeDateInfo(Date.parse(val))
  }
  if (typeof val === 'number' && Number.isInteger(val)) {
    if (val >= 1_500_000_000 && val <= 2_200_000_000) {
      return formatRelativeDateInfo(val * 1000)
    }
    if (val >= 1_500_000_000_000 && val <= 2_200_000_000_000) {
      return formatRelativeDateInfo(val)
    }
  }
  return null
}

function countJsonNodes(val: unknown, cap = MAX_TREE_COUNT_CAP): { count: number; capped: boolean } {
  let count = 0
  let capped = false
  const stack: unknown[] = [val]
  while (stack.length > 0) {
    const cur = stack.pop()
    count += 1
    if (count >= cap) {
      capped = true
      break
    }
    if (Array.isArray(cur)) {
      if (cur.length >= cap - count) {
        count = cap
        capped = true
        break
      }
      for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i])
    } else if (isPlainRecord(cur)) {
      const keys = Object.keys(cur)
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]
        if (!FORBIDDEN_KEYS.has(k)) stack.push(cur[k])
      }
    }
  }
  return { count, capped }
}

function formatChildJsonPath(parentPath: string, key: string | number): string {
  if (typeof key === 'number') return `${parentPath}[${key}]`
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${parentPath}.${key}`
    : `${parentPath}[${JSON.stringify(key)}]`
}

interface TreeFilterIndex {
  matchedPaths: Set<string>
  matchedSubtrees: Set<string>
}

function computeTreeFilterIndex(
  root: unknown,
  queryLow: string,
  maxVisits = MAX_TREE_FILTER_VISITS
): TreeFilterIndex {
  const matchedPaths = new Set<string>()
  const matchedSubtrees = new Set<string>()
  const checkPath = /[.\[\]"'$]/.test(queryLow)

  // Parallel arrays for O(1) amortized ancestor marking up to MAX_TREE_RENDER_DEPTH
  const nodePaths: string[] = ['$']
  const parentOf: number[] = [-1]

  const markAncestors = (idx: number) => {
    let cur = idx
    while (cur >= 0) {
      const p = nodePaths[cur]
      if (matchedPaths.has(p)) break
      matchedPaths.add(p)
      cur = parentOf[cur]
    }
  }

  interface Frame {
    node: unknown
    keyLabel: string
    pathIdx: number
    depth: number
    tailPath: string
  }

  const stack: Frame[] = [{ node: root, keyLabel: '$', pathIdx: 0, depth: 0, tailPath: '$' }]
  let visited = 0

  while (stack.length > 0 && visited < maxVisits) {
    const frame = stack.pop()!
    visited += 1
    const { node, keyLabel, pathIdx, depth, tailPath } = frame

    const keyOrPathHit =
      keyLabel.toLowerCase().includes(queryLow) ||
      (checkPath &&
        (depth <= MAX_TREE_RENDER_DEPTH
          ? nodePaths[pathIdx].toLowerCase().includes(queryLow)
          : tailPath.toLowerCase().includes(queryLow)))

    if (keyOrPathHit) {
      markAncestors(pathIdx)
      if (depth <= MAX_TREE_RENDER_DEPTH) {
        matchedSubtrees.add(nodePaths[pathIdx])
      }
      continue
    }

    if (node === null || typeof node !== 'object') {
      if (String(node).toLowerCase().includes(queryLow)) {
        markAncestors(pathIdx)
      }
      continue
    }

    const nextDepth = depth + 1
    if (Array.isArray(node)) {
      const remainingBudget = maxVisits - visited
      const lim = Math.min(node.length, remainingBudget)
      for (let i = lim - 1; i >= 0; i--) {
        const childLabel = `[${i}]`
        let childPathIdx = pathIdx
        let childTail = tailPath
        if (nextDepth <= MAX_TREE_RENDER_DEPTH) {
          const nextPath = `${nodePaths[pathIdx]}[${i}]`
          childPathIdx = nodePaths.length
          nodePaths.push(nextPath)
          parentOf.push(pathIdx)
          childTail = nextPath.length > 256 ? nextPath.slice(-256) : nextPath
        } else if (checkPath) {
          const combined = `${tailPath}[${i}]`
          childTail = combined.length > 256 ? combined.slice(-256) : combined
        }
        stack.push({
          node: node[i],
          keyLabel: childLabel,
          pathIdx: childPathIdx,
          depth: nextDepth,
          tailPath: childTail
        })
      }
    } else if (isPlainRecord(node)) {
      const keys = Object.keys(node)
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]
        if (FORBIDDEN_KEYS.has(k)) continue
        let childPathIdx = pathIdx
        let childTail = tailPath
        if (nextDepth <= MAX_TREE_RENDER_DEPTH) {
          const nextPath = formatChildJsonPath(nodePaths[pathIdx], k)
          childPathIdx = nodePaths.length
          nodePaths.push(nextPath)
          parentOf.push(pathIdx)
          childTail = nextPath.length > 256 ? nextPath.slice(-256) : nextPath
        } else if (checkPath) {
          const combined = formatChildJsonPath(tailPath, k)
          childTail = combined.length > 256 ? combined.slice(-256) : combined
        }
        stack.push({
          node: node[k],
          keyLabel: k,
          pathIdx: childPathIdx,
          depth: nextDepth,
          tailPath: childTail
        })
      }
    }
  }

  return { matchedPaths, matchedSubtrees }
}

/**
 * Interactive collapsible JSON Tree explorer with toolbar (`Expand All`, `Collapse All`,
 * `Depth 2`, node count, quick filter), smart inline decorators (color swatches, relative
 * timestamps, clickable URLs), per-node actions (`Copy Path`, `+ Set`, `+ Expect`), and
 * a safe 1,500-node render cap with incremental `"Show more…"`.
 */
export function renderInteractiveJsonTree(
  rawBody: string,
  opts?: InteractiveJsonTreeOptions
): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'json-tree stack-sm'

  let parsed: unknown
  try {
    parsed = JSON.parse((rawBody || '').trim())
  } catch {
    const notice = document.createElement('div')
    notice.className = 'inline-result muted'
    notice.textContent = 'Response body is not valid JSON — switch to Pretty/Raw to inspect.'
    wrap.append(notice)
    return wrap
  }

  const totalInfo = countJsonNodes(parsed)
  let defaultExpandDepth = 2
  let maxRendered = TREE_NODE_CHUNK
  let filterQuery = ''
  const expandedOverrides = new Map<string, boolean>()

  // Toolbar
  const toolbar = document.createElement('div')
  toolbar.className = 'jt-toolbar row wrap'

  const expandBtn = document.createElement('button')
  expandBtn.type = 'button'
  expandBtn.className = 'sm ghost'
  expandBtn.textContent = 'Expand All'

  const collapseBtn = document.createElement('button')
  collapseBtn.type = 'button'
  collapseBtn.className = 'sm ghost'
  collapseBtn.textContent = 'Collapse All'

  const depth2Btn = document.createElement('button')
  depth2Btn.type = 'button'
  depth2Btn.className = 'sm ghost'
  depth2Btn.textContent = 'Depth 2'

  const countBadge = document.createElement('span')
  countBadge.className = 'badge m-HEAD'
  countBadge.textContent = `${totalInfo.count.toLocaleString()}${totalInfo.capped ? '+' : ''} nodes`

  const filterInput = document.createElement('input')
  filterInput.type = 'search'
  filterInput.className = 'grow'
  filterInput.style.minInlineSize = '120px'
  filterInput.placeholder = 'Filter path, key, or value…'
  filterInput.setAttribute('aria-label', 'Filter JSON tree nodes')

  toolbar.append(expandBtn, collapseBtn, depth2Btn, countBadge, filterInput)
  wrap.append(toolbar)

  const treeHost = document.createElement('div')
  treeHost.className = 'jt-body scroll'
  treeHost.setAttribute('role', 'tree')
  treeHost.setAttribute('aria-label', 'JSON response tree')
  wrap.append(treeHost)

  const footerSlot = document.createElement('div')
  wrap.append(footerSlot)

  const isExpanded = (path: string, depth: number): boolean => {
    if (filterQuery) return true
    const override = expandedOverrides.get(path)
    if (override !== undefined) return override
    return depth < defaultExpandDepth
  }

  const buildActionButtons = (
    jsonPath: string,
    keyLabel: string,
    value: unknown,
    isLeaf: boolean
  ): HTMLSpanElement => {
    const actions = document.createElement('span')
    actions.className = 'jt-actions'

    const cpBtn = document.createElement('button')
    cpBtn.type = 'button'
    cpBtn.className = 'sm ghost'
    cpBtn.title = `Copy JSONPath ${jsonPath}`
    cpBtn.setAttribute('aria-label', `Copy path ${jsonPath}`)
    cpBtn.append(createIcon('copy', 11))
    const cpTxt = document.createElement('span')
    cpTxt.textContent = 'Path'
    cpBtn.append(cpTxt)
    cpBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void copyWithFeedback(cpBtn, jsonPath, `Copied ${jsonPath}`)
      opts?.onCopyPath?.(jsonPath)
    })
    actions.append(cpBtn)

    if (opts?.onAddCapture && jsonPath !== '$') {
      const setBtn = document.createElement('button')
      setBtn.type = 'button'
      setBtn.className = 'sm ghost'
      setBtn.title = `Add # @set capture for ${jsonPath}`
      setBtn.setAttribute('aria-label', `Add capture for ${jsonPath}`)
      setBtn.textContent = '+ Set'
      setBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        opts.onAddCapture?.(jsonPath, suggestVarName(jsonPath, keyLabel))
      })
      actions.append(setBtn)
    }

    if (isLeaf && opts?.onAddAssert && jsonPath !== '$') {
      const expBtn = document.createElement('button')
      expBtn.type = 'button'
      expBtn.className = 'sm ghost'
      expBtn.title = `Add # @expect assertion for ${jsonPath}`
      expBtn.setAttribute('aria-label', `Add assertion for ${jsonPath}`)
      expBtn.textContent = '+ Expect'
      expBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        opts.onAddAssert?.(jsonPath, value)
      })
      actions.append(expBtn)
    }

    return actions
  }

  let cachedFilterQuery = ''
  let cachedFilterIndex: TreeFilterIndex | null = null
  const chevronDownTpl = createIcon('chevronDown', 12)
  const chevronRightTpl = createIcon('chevronRight', 12)
  const externalLinkTpl = createIcon('externalLink', 11)

  interface TreeRowMeta {
    path: string
    keyLabel: string
    value: unknown
    isLeaf: boolean
    expanded?: boolean
    url?: string
  }
  const rowMeta = new WeakMap<HTMLElement, TreeRowMeta>()

  const hydrateRowActions = (row: HTMLElement | null) => {
    if (!row || row.dataset.actionsBuilt === '1') return
    const meta = rowMeta.get(row)
    if (!meta) return
    row.dataset.actionsBuilt = '1'
    row.append(buildActionButtons(meta.path, meta.keyLabel, meta.value, meta.isLeaf))
  }

  const findRowFromEvent = (e: Event): HTMLElement | null => {
    const target = e.target as HTMLElement | null
    return target && typeof target.closest === 'function'
      ? (target.closest('.jt-row') as HTMLElement | null)
      : null
  }

  treeHost.addEventListener('mouseover', (e) => {
    hydrateRowActions(findRowFromEvent(e))
  })
  treeHost.addEventListener('focusin', (e) => {
    hydrateRowActions(findRowFromEvent(e))
  })
  treeHost.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    if (!target || typeof target.closest !== 'function') return
    const toggleBtn = target.closest('.jt-toggle') as HTMLButtonElement | null
    if (toggleBtn && !toggleBtn.disabled) {
      const row = toggleBtn.closest('.jt-row') as HTMLElement | null
      const meta = row ? rowMeta.get(row) : undefined
      if (meta && !meta.isLeaf) {
        expandedOverrides.set(meta.path, !meta.expanded)
        renderTree()
      }
      return
    }
    const urlBtn = target.closest('.jt-url-btn') as HTMLButtonElement | null
    if (urlBtn) {
      e.stopPropagation()
      const row = urlBtn.closest('.jt-row') as HTMLElement | null
      const meta = row ? rowMeta.get(row) : undefined
      if (meta?.url) {
        if (opts?.onOpenUrl) opts.onOpenUrl(meta.url)
        else void copyText(meta.url).then(() => showToast('URL copied to clipboard', 'ok'))
      }
    }
  })

  const renderTree = () => {
    treeHost.textContent = ''
    footerSlot.textContent = ''
    const frag = document.createDocumentFragment()
    let renderedCount = 0
    let hitCap = false
    const qLow = filterQuery.trim().toLowerCase()
    let filterIdx: TreeFilterIndex | null = null
    if (qLow) {
      if (qLow !== cachedFilterQuery || !cachedFilterIndex) {
        cachedFilterQuery = qLow
        cachedFilterIndex = computeTreeFilterIndex(parsed, qLow)
      }
      filterIdx = cachedFilterIndex
    } else {
      cachedFilterQuery = ''
      cachedFilterIndex = null
    }

    const renderNode = (
      node: unknown,
      keyLabel: string,
      path: string,
      depth: number,
      ancestorMatched: boolean
    ) => {
      if (renderedCount >= maxRendered) {
        hitCap = true
        return
      }
      if (filterIdx && !ancestorMatched && !filterIdx.matchedPaths.has(path)) {
        return
      }
      if (depth >= MAX_TREE_RENDER_DEPTH) {
        renderedCount += 1
        const limitRow = document.createElement('div')
        limitRow.className = 'jt-row muted'
        limitRow.setAttribute('role', 'treeitem')
        limitRow.style.paddingInlineStart = `${depth * 16 + 6}px`
        limitRow.textContent = `Max depth reached (${MAX_TREE_RENDER_DEPTH})`
        frag.append(limitRow)
        return
      }

      renderedCount += 1
      const isArr = Array.isArray(node)
      const isObj = !isArr && isPlainRecord(node)
      const isContainer = isArr || isObj
      const nextAncestorMatched =
        ancestorMatched || (filterIdx ? filterIdx.matchedSubtrees.has(path) : false)

      const row = document.createElement('div')
      row.className = renderedCount > 60 ? 'jt-row cv-row' : 'jt-row'
      row.setAttribute('role', 'treeitem')
      row.tabIndex = 0
      row.style.paddingInlineStart = `${depth * 16 + 6}px`

      if (isContainer) {
        const arrRef = isArr ? (node as unknown[]) : null
        const objRef = isObj ? (node as Record<string, unknown>) : null
        const objKeys = objRef
          ? Object.keys(objRef).filter((k) => !FORBIDDEN_KEYS.has(k))
          : null
        const count = arrRef ? arrRef.length : objKeys!.length
        const expanded = count > 0 && isExpanded(path, depth)
        row.setAttribute('aria-expanded', String(expanded))
        rowMeta.set(row, { path, keyLabel, value: node, isLeaf: false, expanded })

        const toggle = document.createElement('button')
        toggle.type = 'button'
        toggle.className = 'jt-toggle'
        toggle.setAttribute('aria-expanded', String(expanded))
        toggle.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${keyLabel || 'root'}`)
        toggle.disabled = count === 0
        toggle.append((expanded ? chevronDownTpl : chevronRightTpl).cloneNode(true))
        row.append(toggle)

        const keyEl = document.createElement('span')
        keyEl.className = 'jt-key'
        keyEl.textContent = keyLabel
        row.append(keyEl)

        const summary = document.createElement('span')
        summary.className = 'jt-summary'
        summary.textContent = isArr ? `Array(${count})` : `Object(${count})`
        row.append(summary)

        frag.append(row)

        if (expanded) {
          if (arrRef) {
            for (let i = 0; i < arrRef.length; i++) {
              if (renderedCount >= maxRendered) {
                hitCap = true
                break
              }
              renderNode(arrRef[i], `[${i}]`, `${path}[${i}]`, depth + 1, nextAncestorMatched)
            }
          } else if (objRef && objKeys) {
            for (let i = 0; i < objKeys.length; i++) {
              if (renderedCount >= maxRendered) {
                hitCap = true
                break
              }
              const childKey = objKeys[i]
              renderNode(
                objRef[childKey],
                childKey,
                formatChildJsonPath(path, childKey),
                depth + 1,
                nextAncestorMatched
              )
            }
          }
        }
      } else {
        const spacer = document.createElement('span')
        spacer.className = 'jt-leaf-pad'
        spacer.setAttribute('aria-hidden', 'true')
        row.append(spacer)

        if (keyLabel) {
          const keyEl = document.createElement('span')
          keyEl.className = 'jt-key'
          keyEl.textContent = `${keyLabel}:`
          row.append(keyEl)
        }

        // Smart decorators for leaf values
        const isStr = typeof node === 'string'
        if (isStr && isSafeCssColor(node)) {
          const swatch = document.createElement('span')
          swatch.className = 'jt-swatch'
          swatch.style.backgroundColor = node.trim()
          swatch.title = `Color swatch: ${node.trim()}`
          swatch.setAttribute('aria-hidden', 'true')
          row.append(swatch)
        }

        let matchedUrl: string | undefined
        if (isStr && HTTP_URL_RE.test(node)) {
          matchedUrl = node
          const urlBtn = document.createElement('button')
          urlBtn.type = 'button'
          urlBtn.className = 'jt-url-btn'
          urlBtn.title = opts?.onOpenUrl ? `Open ${node} as New Request` : `Copy ${node}`
          const urlTxt = document.createElement('span')
          urlTxt.className = 'truncate'
          urlTxt.textContent = JSON.stringify(node)
          urlBtn.append(urlTxt, externalLinkTpl.cloneNode(true))
          row.append(urlBtn)
        } else {
          const valEl = document.createElement('span')
          valEl.className = isStr
            ? 'jt-val tok-str'
            : typeof node === 'number'
              ? 'jt-val tok-num'
              : typeof node === 'boolean'
                ? 'jt-val tok-bool'
                : 'jt-val tok-null'
          const serialized =
            typeof node === 'number' || typeof node === 'boolean'
              ? String(node)
              : node === null
                ? 'null'
                : JSON.stringify(node)
          valEl.textContent =
            serialized.length > 180 ? `${serialized.slice(0, 178)}…"` : serialized
          if (serialized.length > 180) valEl.title = serialized
          row.append(valEl)
        }

        const dateInfo = detectDateDecorator(node)
        if (dateInfo) {
          const datePill = document.createElement('span')
          datePill.className = 'jt-meta-pill'
          datePill.title = dateInfo.full
          datePill.textContent = dateInfo.short
          row.append(datePill)
        }

        rowMeta.set(row, {
          path,
          keyLabel,
          value: node,
          isLeaf: true,
          ...(matchedUrl ? { url: matchedUrl } : {})
        })
        frag.append(row)
      }
    }

    renderNode(parsed, '$', '$', 0, false)

    if (renderedCount === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.style.padding = '16px 10px'
      empty.textContent = `No JSON nodes matching "${filterQuery}".`
      treeHost.append(empty)
    } else {
      treeHost.append(frag)
    }

    if (hitCap) {
      const footRow = document.createElement('div')
      footRow.className = 'row wrap'
      const note = document.createElement('span')
      note.className = 'muted'
      note.style.fontSize = '0.75rem'
      note.textContent = `Rendered ${renderedCount.toLocaleString()} nodes (capped for fast interaction).`
      const moreBtn = document.createElement('button')
      moreBtn.type = 'button'
      moreBtn.className = 'sm ghost'
      moreBtn.textContent = `Show more (+${TREE_NODE_CHUNK.toLocaleString()})…`
      moreBtn.addEventListener('click', () => {
        maxRendered += TREE_NODE_CHUNK
        renderTree()
      })
      footRow.append(note, moreBtn)
      footerSlot.append(footRow)
    }
  }

  expandBtn.addEventListener('click', () => {
    expandedOverrides.clear()
    defaultExpandDepth = 64
    renderTree()
  })
  collapseBtn.addEventListener('click', () => {
    expandedOverrides.clear()
    defaultExpandDepth = 1
    renderTree()
  })
  depth2Btn.addEventListener('click', () => {
    expandedOverrides.clear()
    defaultExpandDepth = 2
    renderTree()
  })

  const debouncedFilter = debounce(() => {
    filterQuery = filterInput.value
    maxRendered = TREE_NODE_CHUNK
    renderTree()
  }, 120)
  filterInput.addEventListener('input', debouncedFilter)

  renderTree()
  return wrap
}
