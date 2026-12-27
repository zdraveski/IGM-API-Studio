import { createIcon } from './icons'
import { copyText, formatBytes, showToast } from './styles'
import { debounce, nextUid, renderTruncationNotice } from './ui-components'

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
  const withoutDoctype = rawSource.replace(/^\s*<!doctype\b[^>]*>/i, '')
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
    cmp = ta.localeCompare(tb, undefined, { numeric: true, sensitivity: 'base' })
  }
  return dir === 'ascending' ? cmp : -cmp
}

/**
 * Renders an accessible, horizontally scrollable, click-to-sort data table
 * with sticky column headers, `aria-sort`, `tabular-nums`, and `.cv-row` at `idx >= 40`.
 */
export function renderSortableDataTable(
  headers: string[],
  rows: string[][],
  caption: string,
  truncated = false
): HTMLDivElement {
  const outer = document.createElement('div')
  outer.className = 'stack-sm'

  const scrollWrap = document.createElement('div')
  scrollWrap.className = 'table-wrapper'
  scrollWrap.tabIndex = 0
  scrollWrap.setAttribute('role', 'region')
  scrollWrap.setAttribute('aria-label', caption)

  const table = document.createElement('table')
  table.className = 'data-table'

  const capEl = document.createElement('caption')
  capEl.textContent = `${caption} · ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}${truncated ? ' (capped)' : ''}`
  table.append(capEl)

  let sortCol = -1
  let sortDir: 'none' | 'ascending' | 'descending' = 'none'

  const thead = document.createElement('thead')
  const headTr = document.createElement('tr')
  const thCells: HTMLTableCellElement[] = []

  const tbody = document.createElement('tbody')

  const renderRows = () => {
    tbody.textContent = ''
    const dir = sortDir
    const displayRows =
      sortCol >= 0 && dir !== 'none'
        ? [...rows].sort((ra, rb) => compareCells(ra[sortCol] ?? '', rb[sortCol] ?? '', dir))
        : rows

    if (displayRows.length === 0) {
      const tr = document.createElement('tr')
      const td = document.createElement('td')
      td.colSpan = Math.max(1, headers.length)
      td.className = 'muted'
      td.textContent = '(no data rows)'
      tr.append(td)
      tbody.append(tr)
      return
    }

    displayRows.forEach((r, idx) => {
      const tr = document.createElement('tr')
      if (idx >= 40) tr.className = 'cv-row'
      for (let c = 0; c < headers.length; c++) {
        const td = document.createElement('td')
        const val = r[c] ?? ''
        td.textContent = val
        if (val.length > 44) td.title = val
        tr.append(td)
      }
      tbody.append(tr)
    })
  }

  const syncHeaderSort = () => {
    thCells.forEach((th, idx) => {
      const state = idx === sortCol ? sortDir : 'none'
      th.setAttribute('aria-sort', state)
      const iconSlot = th.querySelector<HTMLElement>('[data-sort-icon="true"]')
      if (iconSlot) {
        iconSlot.textContent = ''
        if (state === 'ascending') iconSlot.append(createIcon('arrowUp', 11))
        else if (state === 'descending') iconSlot.append(createIcon('arrowDown', 11))
      }
    })
  }

  headers.forEach((h, colIdx) => {
    const th = document.createElement('th')
    th.scope = 'col'
    th.setAttribute('aria-sort', 'none')

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sm ghost'
    btn.style.cssText =
      'inline-size:100%;justify-content:flex-start;padding:0;border:0;min-block-size:24px;font-weight:600;'
    const lbl = document.createElement('span')
    lbl.textContent = h
    const iconSlot = document.createElement('span')
    iconSlot.dataset.sortIcon = 'true'
    iconSlot.style.display = 'inline-flex'
    btn.append(lbl, iconSlot)

    btn.addEventListener('click', () => {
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
      renderRows()
    })

    th.append(btn)
    thCells.push(th)
    headTr.append(th)
  })

  thead.append(headTr)
  table.append(thead, tbody)
  scrollWrap.append(table)
  outer.append(scrollWrap)

  renderRows()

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
  const clean = raw.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '')
  if (!clean) return new Uint8Array(new ArrayBuffer(0))
  try {
    const bin = atob(clean)
    const out = new Uint8Array(new ArrayBuffer(bin.length))
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    const encoded = new TextEncoder().encode(raw)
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
      e.preventDefault()
      if (inp.value !== currentQuery) recompute()
      else stepMatch(e.shiftKey ? -1 : 1)
    } else if (e.key === 'Escape') {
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
