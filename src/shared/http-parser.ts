import type {
  AuthConfig,
  BodyKind,
  CaptureRule,
  ExpectRule,
  FormFieldRow,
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
const DEFAULT_MULTIPART_BOUNDARY = '----ApiStudioFormBoundary'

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
    bodyKind: 'raw',
    auth: { type: 'none' },
    expects: [],
    captures: [],
    comments: []
  }
}

export function parseExpectRule(raw: string): ExpectRule {
  const trimmed = raw.trim()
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

function parseFormUrlEncoded(body: string): FormFieldRow[] {
  const rows: FormFieldRow[] = []
  for (const part of body.trim().split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq === -1) {
      rows.push({ key: safeDecode(part), value: '', kind: 'text', enabled: true })
    } else {
      rows.push({
        key: safeDecode(part.slice(0, eq)),
        value: safeDecode(part.slice(eq + 1)),
        kind: 'text',
        enabled: true
      })
    }
  }
  return rows
}

function parseMultipartBodyText(body: string, contentType: string): FormFieldRow[] {
  const bMatch = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i)
  const boundary = bMatch ? bMatch[1] || bMatch[2] : ''
  const delim = boundary ? `--${boundary}` : /^--[A-Za-z0-9._-]+/m.exec(body)?.[0] || ''
  if (!delim) return []

  const chunks = body.split(delim).slice(1)
  const fields: FormFieldRow[] = []
  for (const chunk of chunks) {
    const trimmed = chunk.trim()
    if (!trimmed || trimmed === '--' || trimmed.startsWith('--\n')) continue
    const sepIdx = chunk.search(/\r?\n\r?\n/)
    if (sepIdx === -1) continue
    const partHeaders = chunk.slice(0, sepIdx)
    const partBody = chunk
      .slice(sepIdx)
      .replace(/^\r?\n\r?\n/, '')
      .replace(/\r?\n$/, '')
    const nameMatch = partHeaders.match(/name="([^"]+)"/i)
    if (!nameMatch) continue
    const key = nameMatch[1]
    const fileDirective = partBody.trim().match(/^<\s*(.+)$/)
    if (fileDirective) {
      fields.push({ key, value: fileDirective[1].trim(), kind: 'file', enabled: true })
    } else {
      fields.push({ key, value: partBody, kind: 'text', enabled: true })
    }
  }
  return fields
}

function detectBodyKindAndFields(
  body: string,
  headers: KeyValueRow[]
): { bodyKind: BodyKind; formFields?: FormFieldRow[] } {
  const ctRaw =
    headers.find((h) => h.enabled && h.key.toLowerCase() === 'content-type')?.value || ''
  const ct = ctRaw.toLowerCase()
  if (ct.includes('multipart/form-data')) {
    const parsed = parseMultipartBodyText(body, ctRaw)
    return {
      bodyKind: 'multipart',
      formFields: parsed.length > 0 ? parsed : [{ key: '', value: '', kind: 'text', enabled: true }]
    }
  }
  if (ct.includes('application/x-www-form-urlencoded')) {
    const parsed = parseFormUrlEncoded(body)
    return {
      bodyKind: 'form',
      formFields: parsed.length > 0 ? parsed : [{ key: '', value: '', kind: 'text', enabled: true }]
    }
  }
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      if (
        obj &&
        typeof obj === 'object' &&
        typeof obj.query === 'string' &&
        Object.keys(obj).every((k) => k === 'query' || k === 'variables' || k === 'operationName')
      ) {
        return { bodyKind: 'graphql' }
      }
    } catch {
      // normal raw body
    }
  }
  return { bodyKind: 'raw' }
}

export function parseHttpDocument(text: string): HttpDocument {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const variables: KeyValueRow[] = []
  const preamble: string[] = []
  const requests: HttpRequestBlock[] = []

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
        if ((trimmed.startsWith('?') || trimmed.startsWith('&')) && rawHeaders.length === 0) {
          url += trimmed
          continue
        }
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
          const cap = trimmed.match(SET_CAPTURE_RE)
          if (cap) {
            captures.push({ raw: `${cap[1]} = ${cap[2]}`, varName: cap[1], jsonPath: cap[2] })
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
    const { bodyKind, formFields } = detectBodyKindAndFields(body, headers)

    requests.push({
      id: makeStableId(resolvedName, resolvedMethod, url, reqIdx),
      name: resolvedName,
      method: resolvedMethod,
      url: url || '',
      headers,
      body,
      bodyKind,
      ...(formFields ? { formFields } : {}),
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

function serializeMultipartFields(fields: FormFieldRow[]): string {
  const lines: string[] = []
  for (const f of fields) {
    if (!f.enabled || !f.key.trim()) continue
    const cleanKey = f.key.trim().replace(/"/g, '')
    lines.push(`--${DEFAULT_MULTIPART_BOUNDARY}`)
    if (f.kind === 'file') {
      const filePath = f.value.replace(/^@/, '').trim()
      const fileName = filePath.split(/[\\/]/).pop() || 'upload'
      lines.push(`Content-Disposition: form-data; name="${cleanKey}"; filename="${fileName}"`)
      lines.push('')
      lines.push(`< ${filePath}`)
    } else {
      lines.push(`Content-Disposition: form-data; name="${cleanKey}"`)
      lines.push('')
      lines.push(f.value)
    }
  }
  lines.push(`--${DEFAULT_MULTIPART_BOUNDARY}--`)
  return lines.join('\n')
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
      if (v.enabled) out.push(`@${v.key.trim()} = ${v.value}`)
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

    // Prepare effective body + Content-Type so form & multipart persist losslessly into .http!
    let bodyToWrite = req.body.replace(/\r\n/g, '\n')
    let overrideContentType: string | null = null
    if (req.bodyKind === 'form' && req.formFields) {
      overrideContentType = 'application/x-www-form-urlencoded'
      bodyToWrite = req.formFields
        .filter((f) => f.enabled && f.key.trim())
        .map((f) => {
          const k = f.key.includes('{{') ? f.key.trim() : encodeURIComponent(f.key.trim())
          const v = f.value.includes('{{') ? f.value : encodeURIComponent(f.value)
          return `${k}=${v}`
        })
        .join('&')
    } else if (req.bodyKind === 'multipart' && req.formFields) {
      overrideContentType = `multipart/form-data; boundary=${DEFAULT_MULTIPART_BOUNDARY}`
      const activeFields = req.formFields.filter((f) => f.enabled && f.key.trim())
      bodyToWrite = activeFields.length > 0 ? serializeMultipartFields(activeFields) : ''
    }

    let wroteCt = false
    for (const h of req.headers) {
      if (!h.key.trim()) continue
      if (overrideContentType && h.key.toLowerCase() === 'content-type' && h.enabled) {
        out.push(`Content-Type: ${overrideContentType}`)
        wroteCt = true
        continue
      }
      if (h.enabled) out.push(`${h.key.trim()}: ${h.value}`)
      else out.push(`# ${h.key.trim()}: ${h.value}`)
    }
    if (overrideContentType && !wroteCt) {
      out.push(`Content-Type: ${overrideContentType}`)
    }

    if (bodyToWrite.trim().length > 0) {
      out.push('')
      out.push(bodyToWrite)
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
    if (req.bodyKind === 'multipart' && k.toLowerCase() === 'content-type') continue
    parts.push(`  -H '${k}: ${v.replace(/'/g, "'\\''")}'`)
  }
  if (req.bodyKind === 'multipart' && req.formFields) {
    for (const f of req.formFields) {
      if (!f.enabled || !f.key.trim()) continue
      const val = resolveTemplate(f.value, variables)
      if (f.kind === 'file') {
        parts.push(`  -F '${f.key.trim()}=@${val.replace(/^@/, '').replace(/'/g, "'\\''")}'`)
      } else {
        parts.push(`  -F '${f.key.trim()}=${val.replace(/'/g, "'\\''")}'`)
      }
    }
  } else if (req.bodyKind === 'form' && req.formFields) {
    for (const f of req.formFields) {
      if (!f.enabled || !f.key.trim()) continue
      const val = resolveTemplate(f.value, variables)
      parts.push(`  --data-urlencode '${f.key.trim()}=${val.replace(/'/g, "'\\''")}'`)
    }
  } else {
    const body = resolveTemplate(req.body, variables)
    if (body.trim()) {
      parts.push(`  -d '${body.replace(/'/g, "'\\''")}'`)
    }
  }
  return parts.join(' \\\n')
}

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
      if (!bv) mergedVars.push(v)
    } else if (bv && mv.value !== bv.value) {
      mergedVars.push(mv)
    } else {
      mergedVars.push(v)
    }
  }
  for (const v of mine.variables) {
    if (!seenVars.has(v.key) && !outVarMap.has(v.key)) mergedVars.push(v)
  }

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
    if (mySer !== baseSer && outSer === baseSer) mergedReqs.push(mr)
    else if (outSer !== baseSer && mySer === baseSer) mergedReqs.push(r)
    else mergedReqs.push(mr)
  }

  for (const r of mine.requests) {
    if (!seenReqs.has(r.id) && !outReqMap.has(r.id)) mergedReqs.push(r)
  }

  return {
    preamble: outside.preamble.length > 0 ? outside.preamble : mine.preamble,
    variables: mergedVars,
    requests: mergedReqs
  }
}

/**
 * Lightweight bounded Undo/Redo stack for Orca custom editors (Orca delegates Cmd/Ctrl+Z to frames).
 */
export function createUndoHistory<T>(initial: T, maxDepth = 60) {
  let stack: T[] = [structuredClone(initial)]
  let cursor = 0

  return {
    reset(next: T): void {
      stack = [structuredClone(next)]
      cursor = 0
    },
    push(next: T): void {
      const snap = structuredClone(next)
      if (JSON.stringify(stack[cursor]) === JSON.stringify(snap)) return
      stack = stack.slice(0, cursor + 1)
      stack.push(snap)
      if (stack.length > maxDepth) {
        stack.shift()
      } else {
        cursor += 1
      }
    },
    canUndo(): boolean {
      return cursor > 0
    },
    canRedo(): boolean {
      return cursor < stack.length - 1
    },
    undo(): T | null {
      if (cursor <= 0) return null
      cursor -= 1
      return structuredClone(stack[cursor])
    },
    redo(): T | null {
      if (cursor >= stack.length - 1) return null
      cursor += 1
      return structuredClone(stack[cursor])
    }
  }
}
