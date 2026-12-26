import type {
  AuthConfig,
  CaptureRule,
  ExpectRule,
  HttpDocument,
  HttpMethod,
  HttpRequestBlock,
  KeyValueRow
} from './types'

const HTTP_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

const REQUEST_LINE_RE =
  /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)(?:\s+HTTP\/[\d.]+)?\s*$/i
const VAR_LINE_RE = /^@([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/
const EXPECT_RE = /^#\s*@expect\s+(.+)$/i
const SET_CAPTURE_RE = /^#\s*@set\s+([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(\S+)\s*$/i
const NAME_TAG_RE = /^#\s*@name\s+(.+)$/i
const HEADER_RE = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s*(.*)$/

function makeStableId(name: string, method: string, url: string, idx: number): string {
  const base = (name || `${method}-${url}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return base ? `${base}-${idx}` : `req-${idx}`
}

export function createEmptyRequest(idx = 1): HttpRequestBlock {
  return {
    id: `request-${idx}`,
    name: `Request ${idx}`,
    method: 'GET',
    url: 'http://localhost:3000/',
    headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
    body: '',
    auth: { type: 'none' },
    expects: [],
    captures: [],
    comments: []
  }
}

export function parseExpectRule(raw: string): ExpectRule {
  const trimmed = raw.trim()
  // Examples:
  // status 200 | status == 200 | status < 400
  // time < 500
  // header content-type contains json
  // contains "ok"
  // json $.ok == true
  const statusMatch = trimmed.match(/^status\s*(==|!=|<=|>=|<|>)?\s*(\d{3})$/i)
  if (statusMatch) {
    return {
      raw: trimmed,
      kind: 'status',
      operator: (statusMatch[1] as ExpectRule['operator']) || '==',
      expected: statusMatch[2]
    }
  }
  const timeMatch = trimmed.match(/^time\s*(<=|>=|<|>)\s*(\d+)\s*(?:ms)?$/i)
  if (timeMatch) {
    return {
      raw: trimmed,
      kind: 'time',
      operator: timeMatch[1] as ExpectRule['operator'],
      expected: timeMatch[2]
    }
  }
  const headerMatch = trimmed.match(/^header\s+(\S+)\s+(==|!=|contains|exists)\s*(.*)$/i)
  if (headerMatch) {
    return {
      raw: trimmed,
      kind: 'header',
      target: headerMatch[1].toLowerCase(),
      operator: headerMatch[2].toLowerCase() as ExpectRule['operator'],
      expected: stripQuotes(headerMatch[3].trim())
    }
  }
  const jsonMatch = trimmed.match(/^json\s+(\S+)\s*(==|!=|contains|exists|<|<=|>|>=)?\s*(.*)$/i)
  if (jsonMatch) {
    return {
      raw: trimmed,
      kind: 'json',
      target: jsonMatch[1],
      operator: (jsonMatch[2]?.toLowerCase() as ExpectRule['operator']) || 'exists',
      expected: stripQuotes((jsonMatch[3] || '').trim())
    }
  }
  const containsMatch = trimmed.match(/^contains\s+(.+)$/i)
  if (containsMatch) {
    return {
      raw: trimmed,
      kind: 'contains',
      operator: 'contains',
      expected: stripQuotes(containsMatch[1].trim())
    }
  }
  return {
    raw: trimmed,
    kind: 'contains',
    operator: 'contains',
    expected: stripQuotes(trimmed)
  }
}

function stripQuotes(s: string): string {
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1)
  }
  return s
}

function extractAuthFromHeaders(headers: KeyValueRow[]): {
  auth: AuthConfig
  headers: KeyValueRow[]
} {
  const authIdx = headers.findIndex(
    (h) => h.enabled && h.key.toLowerCase() === 'authorization'
  )
  if (authIdx === -1) {
    return { auth: { type: 'none' }, headers }
  }
  const val = headers[authIdx].value.trim()
  if (/^Bearer\s+/i.test(val)) {
    const token = val.replace(/^Bearer\s+/i, '').trim()
    const rest = headers.filter((_, i) => i !== authIdx)
    return { auth: { type: 'bearer', token }, headers: rest }
  }
  if (/^Basic\s+/i.test(val)) {
    const raw = val.replace(/^Basic\s+/i, '').trim()
    let username = ''
    let password = ''
    if (raw.includes(':')) {
      const sep = raw.indexOf(':')
      username = raw.slice(0, sep)
      password = raw.slice(sep + 1)
    } else {
      try {
        const decoded =
          typeof atob === 'function'
            ? atob(raw)
            : Buffer.from(raw, 'base64').toString('utf8')
        const sep = decoded.indexOf(':')
        if (sep >= 0) {
          username = decoded.slice(0, sep)
          password = decoded.slice(sep + 1)
        } else {
          username = decoded
        }
      } catch {
        return { auth: { type: 'none' }, headers }
      }
    }
    const rest = headers.filter((_, i) => i !== authIdx)
    return { auth: { type: 'basic', username, password }, headers: rest }
  }
  return { auth: { type: 'none' }, headers }
}

export function parseHttpDocument(text: string): HttpDocument {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const variables: KeyValueRow[] = []
  const preamble: string[] = []
  const requests: HttpRequestBlock[] = []

  // Split into sections by ### dividers, keeping top-level @vars before the first request
  interface RawSection {
    title: string
    lines: string[]
  }
  const sections: RawSection[] = []
  let current: RawSection = { title: '', lines: [] }
  let seenRequestOrDivider = false

  for (const line of lines) {
    if (line.startsWith('###')) {
      if (current.lines.length > 0 || current.title) {
        sections.push(current)
      }
      current = { title: line.replace(/^#+\s*/, '').trim(), lines: [] }
      seenRequestOrDivider = true
      continue
    }

    if (!seenRequestOrDivider) {
      const varMatch = line.match(VAR_LINE_RE)
      if (varMatch) {
        variables.push({ key: varMatch[1], value: varMatch[2].trim(), enabled: true })
        continue
      }
      if (REQUEST_LINE_RE.test(line.trim())) {
        seenRequestOrDivider = true
        current.lines.push(line)
        continue
      }
      if (line.trim() === '' || line.trim().startsWith('#') || line.trim().startsWith('//')) {
        if (
          EXPECT_RE.test(line.trim()) ||
          SET_CAPTURE_RE.test(line.trim()) ||
          NAME_TAG_RE.test(line.trim())
        ) {
          seenRequestOrDivider = true
          current.lines.push(line)
        } else if (line.trim() !== '') {
          preamble.push(line)
        }
        continue
      }
    }

    // Inline @var inside file before a request line
    const inlineVar = line.match(VAR_LINE_RE)
    if (inlineVar && !current.lines.some((l) => REQUEST_LINE_RE.test(l.trim()))) {
      variables.push({ key: inlineVar[1], value: inlineVar[2].trim(), enabled: true })
      continue
    }

    current.lines.push(line)
  }

  if (current.lines.length > 0 || current.title) {
    sections.push(current)
  }

  let reqIdx = 0
  for (const sec of sections) {
    let name = sec.title
    const expects: ExpectRule[] = []
    const captures: CaptureRule[] = []
    const comments: string[] = []
    let method: HttpMethod | null = null
    let url = ''
    const rawHeaders: KeyValueRow[] = []
    const bodyLines: string[] = []

    let phase: 'before' | 'headers' | 'body' = 'before'
    for (let i = 0; i < sec.lines.length; i++) {
      const line = sec.lines[i]
      const trimmed = line.trim()

      if (phase === 'before') {
        if (!trimmed) continue
        const exp = trimmed.match(EXPECT_RE)
        if (exp) {
          expects.push(parseExpectRule(exp[1]))
          continue
        }
        const cap = trimmed.match(SET_CAPTURE_RE)
        if (cap) {
          captures.push({ raw: `${cap[1]} = ${cap[2]}`, varName: cap[1], jsonPath: cap[2] })
          continue
        }
        const nameTag = trimmed.match(NAME_TAG_RE)
        if (nameTag) {
          name = nameTag[1].trim()
          continue
        }
        if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
          comments.push(line)
          continue
        }
        const reqMatch = trimmed.match(REQUEST_LINE_RE)
        if (reqMatch) {
          const m = reqMatch[1].toUpperCase() as HttpMethod
          method = HTTP_METHODS.has(m) ? m : 'GET'
          url = reqMatch[2]
          phase = 'headers'
          continue
        }
        // Bare URL without explicit method defaults to GET
        if (/^https?:\/\//i.test(trimmed) || /^\{\{[^}]+\}\}/.test(trimmed)) {
          method = 'GET'
          url = trimmed
          phase = 'headers'
          continue
        }
        comments.push(line)
        continue
      }

      if (phase === 'headers') {
        if (!trimmed) {
          phase = 'body'
          continue
        }
        // Multiline query parameter continuation
        if ((trimmed.startsWith('?') || trimmed.startsWith('&')) && rawHeaders.length === 0) {
          url += trimmed
          continue
        }
        // Disabled header comment: # Header-Name: value
        if (trimmed.startsWith('#')) {
          const disabledHdr = trimmed.slice(1).trim().match(HEADER_RE)
          if (disabledHdr && !trimmed.toLowerCase().startsWith('# @')) {
            rawHeaders.push({
              key: disabledHdr[1].trim(),
              value: disabledHdr[2].trim(),
              enabled: false
            })
            continue
          }
          const exp = trimmed.match(EXPECT_RE)
          if (exp) {
            expects.push(parseExpectRule(exp[1]))
            continue
          }
          continue
        }
        const hdr = line.match(HEADER_RE)
        if (hdr) {
          rawHeaders.push({
            key: hdr[1].trim(),
            value: hdr[2].trim(),
            enabled: true
          })
          continue
        }
        // If not a header, treat as start of body
        phase = 'body'
        bodyLines.push(line)
        continue
      }

      bodyLines.push(line)
    }

    if (!method && !url && !name) continue

    reqIdx += 1
    const resolvedMethod: HttpMethod = method || 'GET'
    const resolvedName = name || `${resolvedMethod} ${shortenUrlForName(url || '/')}`
    const { auth, headers } = extractAuthFromHeaders(rawHeaders)
    const body = bodyLines.join('\n').replace(/\n+$/, '')

    requests.push({
      id: makeStableId(resolvedName, resolvedMethod, url, reqIdx),
      name: resolvedName,
      method: resolvedMethod,
      url: url || '',
      headers,
      body,
      auth,
      expects,
      captures,
      comments
    })
  }

  return { variables, requests, preamble }
}

function shortenUrlForName(url: string): string {
  const cleaned = url.replace(/^https?:\/\/[^/]+/i, '').replace(/^\{\{[^}]+\}\}/, '')
  return cleaned.slice(0, 42) || url.slice(0, 42) || 'Untitled'
}

export function serializeHttpDocument(doc: HttpDocument): string {
  const out: string[] = []

  if (doc.preamble.length > 0) {
    for (const line of doc.preamble) out.push(line)
    out.push('')
  }

  const enabledVars = doc.variables.filter((v) => v.key.trim() !== '')
  if (enabledVars.length > 0) {
    for (const v of enabledVars) {
      if (v.enabled) {
        out.push(`@${v.key.trim()} = ${v.value}`)
      }
    }
    out.push('')
  }

  for (let i = 0; i < doc.requests.length; i++) {
    const req = doc.requests[i]
    if (i > 0) out.push('')
    out.push(`### ${req.name || `Request ${i + 1}`}`)
    for (const c of req.comments) {
      if (c.trim()) out.push(c)
    }
    for (const exp of req.expects) {
      if (exp.raw.trim()) out.push(`# @expect ${exp.raw.trim()}`)
    }
    for (const cap of req.captures || []) {
      if (cap.varName.trim() && cap.jsonPath.trim()) {
        out.push(`# @set ${cap.varName.trim()} = ${cap.jsonPath.trim()}`)
      }
    }

    let finalUrl = req.url.trim()
    if (req.auth.type === 'apikey' && req.auth.in === 'query' && req.auth.key.trim()) {
      const sep = finalUrl.includes('?') ? '&' : '?'
      const encoded = `${encodeURIComponent(req.auth.key.trim())}=${encodeURIComponent(req.auth.value)}`
      if (!finalUrl.includes(`${req.auth.key.trim()}=`)) {
        finalUrl = `${finalUrl}${sep}${encoded}`
      }
    }

    out.push(`${req.method} ${finalUrl}`)

    // Auth header serialization
    if (req.auth.type === 'bearer' && req.auth.token.trim()) {
      out.push(`Authorization: Bearer ${req.auth.token.trim()}`)
    } else if (req.auth.type === 'basic' && (req.auth.username || req.auth.password)) {
      const pair = `${req.auth.username}:${req.auth.password}`
      const b64 =
        typeof btoa === 'function'
          ? btoa(pair)
          : Buffer.from(pair, 'utf8').toString('base64')
      out.push(`Authorization: Basic ${b64}`)
    } else if (req.auth.type === 'apikey' && req.auth.in === 'header' && req.auth.key.trim()) {
      out.push(`${req.auth.key.trim()}: ${req.auth.value}`)
    }

    for (const h of req.headers) {
      if (!h.key.trim()) continue
      if (h.enabled) {
        out.push(`${h.key.trim()}: ${h.value}`)
      } else {
        out.push(`# ${h.key.trim()}: ${h.value}`)
      }
    }

    if (req.body.trim().length > 0) {
      out.push('')
      out.push(req.body.replace(/\r\n/g, '\n'))
    }
  }

  return out.join('\n') + '\n'
}

function randomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

export function resolveTemplate(
  input: string,
  variables: Record<string, string>
): string {
  if (!input || !input.includes('{{')) return input
  return input.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (full, expr: string) => {
    const trimmed = expr.trim()
    if (trimmed === '$timestamp') return String(Math.floor(Date.now() / 1000))
    if (trimmed === '$isoTimestamp') return new Date().toISOString()
    if (trimmed === '$guid' || trimmed === '$uuid') return randomUuid()
    if (trimmed.startsWith('$randomInt')) {
      const parts = trimmed.split(/\s+/)
      const min = parts.length >= 3 ? Number(parts[1]) : 0
      const max = parts.length >= 3 ? Number(parts[2]) : 1000
      if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
        return String(Math.floor(Math.random() * (max - min + 1)) + min)
      }
      return String(Math.floor(Math.random() * 1000))
    }
    if (Object.prototype.hasOwnProperty.call(variables, trimmed)) {
      return variables[trimmed]
    }
    return full
  })
}

export function parseQueryParams(url: string): { baseUrl: string; params: KeyValueRow[] } {
  const qIdx = url.indexOf('?')
  if (qIdx === -1) return { baseUrl: url, params: [] }
  const hashIdx = url.indexOf('#', qIdx)
  const baseUrl = url.slice(0, qIdx)
  const queryStr = hashIdx === -1 ? url.slice(qIdx + 1) : url.slice(qIdx + 1, hashIdx)
  if (!queryStr) return { baseUrl, params: [] }
  const params: KeyValueRow[] = []
  for (const part of queryStr.split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq === -1) {
      params.push({ key: safeDecode(part), value: '', enabled: true })
    } else {
      params.push({
        key: safeDecode(part.slice(0, eq)),
        value: safeDecode(part.slice(eq + 1)),
        enabled: true
      })
    }
  }
  return { baseUrl, params }
}

export function buildUrlWithParams(baseUrl: string, params: KeyValueRow[]): string {
  const active = params.filter((p) => p.enabled && p.key.trim() !== '')
  if (active.length === 0) return baseUrl
  const qs = active
    .map((p) => {
      const k = p.key.includes('{{') ? p.key : encodeURIComponent(p.key)
      const v = p.value.includes('{{') ? p.value : encodeURIComponent(p.value)
      return `${k}=${v}`
    })
    .join('&')
  return `${baseUrl}?${qs}`
}

function safeDecode(v: string): string {
  if (v.includes('{{')) return v
  try {
    return decodeURIComponent(v.replace(/\+/g, ' '))
  } catch {
    return v
  }
}

export function buildEffectiveHeaders(
  req: HttpRequestBlock,
  variables: Record<string, string>
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const h of req.headers) {
    if (!h.enabled || !h.key.trim()) continue
    result[h.key.trim()] = resolveTemplate(h.value, variables)
  }
  if (req.auth.type === 'bearer' && req.auth.token.trim()) {
    result['Authorization'] = `Bearer ${resolveTemplate(req.auth.token.trim(), variables)}`
  } else if (req.auth.type === 'basic' && (req.auth.username || req.auth.password)) {
    const u = resolveTemplate(req.auth.username, variables)
    const p = resolveTemplate(req.auth.password, variables)
    const b64 =
      typeof btoa === 'function'
        ? btoa(`${u}:${p}`)
        : Buffer.from(`${u}:${p}`, 'utf8').toString('base64')
    result['Authorization'] = `Basic ${b64}`
  } else if (req.auth.type === 'apikey' && req.auth.in === 'header' && req.auth.key.trim()) {
    result[req.auth.key.trim()] = resolveTemplate(req.auth.value, variables)
  }
  return result
}

export function toCurlCommand(
  req: HttpRequestBlock,
  variables: Record<string, string> = {}
): string {
  let url = resolveTemplate(req.url.trim(), variables)
  if (req.auth.type === 'apikey' && req.auth.in === 'query' && req.auth.key.trim()) {
    const sep = url.includes('?') ? '&' : '?'
    url += `${sep}${encodeURIComponent(req.auth.key.trim())}=${encodeURIComponent(resolveTemplate(req.auth.value, variables))}`
  }
  const headers = buildEffectiveHeaders(req, variables)
  const parts = [`curl -X ${req.method} '${url.replace(/'/g, "'\\''")}'`]
  for (const [k, v] of Object.entries(headers)) {
    parts.push(`  -H '${k}: ${v.replace(/'/g, "'\\''")}'`)
  }
  const body = resolveTemplate(req.body, variables)
  if (body.trim()) {
    parts.push(`  -d '${body.replace(/'/g, "'\\''")}'`)
  }
  return parts.join(' \\\n')
}

/**
 * 3-way merge of two HttpDocuments by request id / name and variable key,
 * preserving external writes (e.g., from an Orca coding agent) alongside unsaved UI edits.
 */
export function mergeHttpDocuments(
  base: HttpDocument,
  outside: HttpDocument,
  mine: HttpDocument
): HttpDocument {
  const baseText = serializeHttpDocument(base)
  const outsideText = serializeHttpDocument(outside)
  const mineText = serializeHttpDocument(mine)
  if (mineText === baseText) return outside
  if (outsideText === baseText) return mine

  // Merge variables by key
  const baseVarMap = new Map(base.variables.map((v) => [v.key, v]))
  const outVarMap = new Map(outside.variables.map((v) => [v.key, v]))
  const myVarMap = new Map(mine.variables.map((v) => [v.key, v]))
  const mergedVars: KeyValueRow[] = []
  const seenVars = new Set<string>()
  for (const v of outside.variables) {
    seenVars.add(v.key)
    const bv = baseVarMap.get(v.key)
    const mv = myVarMap.get(v.key)
    if (!mv) {
      // Deleted locally only if it existed in base
      if (!bv) mergedVars.push(v)
    } else if (bv && mv.value !== bv.value) {
      mergedVars.push(mv)
    } else {
      mergedVars.push(v)
    }
  }
  for (const v of mine.variables) {
    if (!seenVars.has(v.key) && !outVarMap.has(v.key)) {
      mergedVars.push(v)
    }
  }

  // Merge requests by stable id
  const baseReqMap = new Map(base.requests.map((r) => [r.id, r]))
  const myReqMap = new Map(mine.requests.map((r) => [r.id, r]))
  const outReqMap = new Map(outside.requests.map((r) => [r.id, r]))
  const mergedReqs: HttpRequestBlock[] = []
  const seenReqs = new Set<string>()

  for (const r of outside.requests) {
    seenReqs.add(r.id)
    const br = baseReqMap.get(r.id)
    const mr = myReqMap.get(r.id)
    if (!mr) {
      if (!br) mergedReqs.push(r)
      continue
    }
    const baseSer = br ? JSON.stringify(br) : ''
    const outSer = JSON.stringify(r)
    const mySer = JSON.stringify(mr)
    if (mySer !== baseSer && outSer === baseSer) {
      mergedReqs.push(mr)
    } else if (outSer !== baseSer && mySer === baseSer) {
      mergedReqs.push(r)
    } else {
      // Both changed same request: prefer local fields that differ from base
      mergedReqs.push(mr)
    }
  }

  for (const r of mine.requests) {
    if (!seenReqs.has(r.id) && !outReqMap.has(r.id)) {
      mergedReqs.push(r)
    }
  }

  return {
    preamble: outside.preamble.length > 0 ? outside.preamble : mine.preamble,
    variables: mergedVars,
    requests: mergedReqs
  }
}
