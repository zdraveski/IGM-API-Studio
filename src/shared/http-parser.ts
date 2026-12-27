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
const BARE_URL_LINE_RE = /^(?:https?:\/\/\S+|\{\{[^}]+\}\}\S*)$/i
const VAR_LINE_RE = /^@([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/
const DISABLED_VAR_LINE_RE = /^#\s*@var-disabled\s+([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/i
const EXPECT_RE = /^#\s*@expect\s+(.+)$/i
const SET_CAPTURE_RE = /^#\s*@set\s+([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.+?)\s*$/i
const SLEEP_RE = /^#\s*@sleep\s+(\d+)\s*(ms|s)?\s*$/i
const RETRY_RE = /^#\s*@retry\s+(\d+)(?:\s+(\d+)\s*(ms|s)?)?\s*$/i
const AUTH_APIKEY_RE = /^#\s*@auth\s+apikey\s+(header|query)\s+(\S+)\s*$/i
const AUTH_OAUTH2_RE = /^#\s*@auth\s+oauth2\s+(\{.+\})\s*$/i
const NAME_TAG_RE = /^#\s*@name\s+(.+)$/i
const HEADER_RE = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s*(.*)$/
const DEFAULT_MULTIPART_BOUNDARY = '----ApiStudioFormBoundary'

export function encodeBase64Utf8(str: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf8').toString('base64')
  }
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

export function decodeBase64Utf8(b64: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(b64, 'base64').toString('utf8')
  }
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

export function encodePreservingTemplates(val: string): string {
  if (!val) return ''
  if (!val.includes('{{')) return encodeURIComponent(val)
  return val
    .split(/(\{\{[^}]+\}\})/g)
    .map((part, idx) => (idx % 2 === 1 ? part : encodeURIComponent(part)))
    .join('')
}

export function appendQueryParamSafe(url: string, key: string, value: string): string {
  const cleanKey = key.trim()
  if (!cleanKey) return url
  const { baseUrl, params, hash } = parseQueryParams(url)
  const exists = params.some((p) => p.enabled && p.key === cleanKey)
  if (exists) return url
  return buildUrlWithParams(
    baseUrl,
    [...params, { key: cleanKey, value, enabled: true }],
    hash
  )
}

function makeStableId(name: string, method: string, url: string, idx: number): string {
  const base = (name || `${method}-${url}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return base ? `${base}-${idx}` : `req-${idx}`
}

export function createEmptyRequest(idx = 1): HttpRequestBlock {
  const rand = Math.random().toString(36).slice(2, 6)
  return {
    id: `request-${idx}-${rand}`,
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
  const jsonMatch = trimmed.match(
    /^json\s+((?:[^\s"'[\]]+|\[(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\]]*)\])+)\s*(==|!=|<=|>=|<|>|contains|exists)?\s*(.*)$/i
  )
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

function extractAuthFromHeaders(
  headers: KeyValueRow[],
  url: string,
  apiKeyHint?: { in: 'header' | 'query'; key: string }
): {
  auth: AuthConfig
  headers: KeyValueRow[]
  url: string
} {
  if (apiKeyHint) {
    if (apiKeyHint.in === 'header') {
      const idx = headers.findIndex(
        (h) => h.enabled && h.key.toLowerCase() === apiKeyHint.key.toLowerCase()
      )
      if (idx >= 0) {
        const value = headers[idx].value
        const rest = headers.filter((_, i) => i !== idx)
        return {
          auth: { type: 'apikey', in: 'header', key: apiKeyHint.key, value },
          headers: rest,
          url
        }
      }
      return {
        auth: { type: 'apikey', in: 'header', key: apiKeyHint.key, value: '' },
        headers,
        url
      }
    }
    if (apiKeyHint.in === 'query') {
      const { baseUrl, params, hash } = parseQueryParams(url)
      const pIdx = params.findIndex((p) => p.key === apiKeyHint.key)
      if (pIdx >= 0) {
        const value = params[pIdx].value
        const remaining = params.filter((_, i) => i !== pIdx)
        return {
          auth: { type: 'apikey', in: 'query', key: apiKeyHint.key, value },
          headers,
          url: buildUrlWithParams(baseUrl, remaining, hash)
        }
      }
      return {
        auth: { type: 'apikey', in: 'query', key: apiKeyHint.key, value: '' },
        headers,
        url
      }
    }
  }

  const authIdx = headers.findIndex(
    (h) => h.enabled && h.key.toLowerCase() === 'authorization'
  )
  if (authIdx === -1) {
    return { auth: { type: 'none' }, headers, url }
  }
  const val = headers[authIdx].value.trim()
  if (/^Bearer\s+/i.test(val)) {
    const token = val.replace(/^Bearer\s+/i, '').trim()
    const rest = headers.filter((_, i) => i !== authIdx)
    return { auth: { type: 'bearer', token }, headers: rest, url }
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
        const decoded = decodeBase64Utf8(raw)
        const sep = decoded.indexOf(':')
        if (sep >= 0) {
          username = decoded.slice(0, sep)
          password = decoded.slice(sep + 1)
        } else {
          username = decoded
        }
      } catch {
        return { auth: { type: 'none' }, headers, url }
      }
    }
    const rest = headers.filter((_, i) => i !== authIdx)
    return { auth: { type: 'basic', username, password }, headers: rest, url }
  }
  return { auth: { type: 'none' }, headers, url }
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
    const hasFilename = /;\s*filename=/i.test(partHeaders)
    const fileDirective = hasFilename ? partBody.trim().match(/^<\s+(.+)$/) : null
    if (fileDirective) {
      fields.push({ key, value: fileDirective[1].trim(), kind: 'file', enabled: true })
    } else {
      fields.push({ key, value: partBody, kind: 'text', enabled: true })
    }
  }
  return fields
}

function looksLikeGraphqlQuery(str: string): boolean {
  return /^\s*(?:query|mutation|subscription|fragment|\{)/i.test(str)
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
  if (ct.includes('application/graphql')) {
    return { bodyKind: 'graphql' }
  }
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      if (
        obj &&
        typeof obj === 'object' &&
        typeof obj.query === 'string' &&
        looksLikeGraphqlQuery(obj.query) &&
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

function isRequestStartLine(trimmed: string): boolean {
  return REQUEST_LINE_RE.test(trimmed) || BARE_URL_LINE_RE.test(trimmed)
}

export function parseHttpDocument(text: string): HttpDocument {
  const cleanText = text.replace(/^\uFEFF/, '')
  const lines = cleanText.replace(/\r\n/g, '\n').split('\n')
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
    const trimmed = line.trim()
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
      const disVarMatch = trimmed.match(DISABLED_VAR_LINE_RE)
      if (disVarMatch) {
        variables.push({ key: disVarMatch[1], value: disVarMatch[2].trim(), enabled: false })
        continue
      }
      if (isRequestStartLine(trimmed)) {
        seenRequestOrDivider = true
        current.lines.push(line)
        continue
      }
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')) {
        if (
          EXPECT_RE.test(trimmed) ||
          SET_CAPTURE_RE.test(trimmed) ||
          SLEEP_RE.test(trimmed) ||
          RETRY_RE.test(trimmed) ||
          AUTH_APIKEY_RE.test(trimmed) ||
          AUTH_OAUTH2_RE.test(trimmed) ||
          NAME_TAG_RE.test(trimmed)
        ) {
          seenRequestOrDivider = true
          current.lines.push(line)
        } else if (trimmed !== '') {
          preamble.push(line)
        }
        continue
      }
    }

    const hasRequestLineYet = current.lines.some((l) => isRequestStartLine(l.trim()))
    if (!hasRequestLineYet) {
      const inlineVar = line.match(VAR_LINE_RE)
      if (inlineVar) {
        variables.push({ key: inlineVar[1], value: inlineVar[2].trim(), enabled: true })
        continue
      }
      const inlineDisVar = trimmed.match(DISABLED_VAR_LINE_RE)
      if (inlineDisVar) {
        variables.push({ key: inlineDisVar[1], value: inlineDisVar[2].trim(), enabled: false })
        continue
      }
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
    let sleepMs: number | undefined
    let retryCount: number | undefined
    let retryDelayMs: number | undefined
    let apiKeyHint: { in: 'header' | 'query'; key: string } | undefined
    let oauth2Hint: Extract<AuthConfig, { type: 'oauth2' }> | undefined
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
        const slp = trimmed.match(SLEEP_RE)
        if (slp) {
          const val = Number(slp[1]) * ((slp[2] || '').toLowerCase() === 's' ? 1000 : 1)
          sleepMs = Math.min(60_000, Math.max(0, Math.round(val)))
          continue
        }
        const rty = trimmed.match(RETRY_RE)
        if (rty) {
          retryCount = Math.min(10, Math.max(0, Math.round(Number(rty[1]))))
          if (rty[2]) {
            const dVal = Number(rty[2]) * ((rty[3] || '').toLowerCase() === 's' ? 1000 : 1)
            retryDelayMs = Math.min(30_000, Math.max(50, Math.round(dVal)))
          }
          continue
        }
        const ak = trimmed.match(AUTH_APIKEY_RE)
        if (ak) {
          apiKeyHint = { in: ak[1].toLowerCase() as 'header' | 'query', key: ak[2].trim() }
          continue
        }
        const oa = trimmed.match(AUTH_OAUTH2_RE)
        if (oa) {
          const parsedOauth = parseOAuth2Directive(oa[1])
          if (parsedOauth) oauth2Hint = parsedOauth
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
        if (BARE_URL_LINE_RE.test(trimmed)) {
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
        if (trimmed.startsWith('//')) {
          comments.push(line)
          continue
        }
        if (trimmed.startsWith('#')) {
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
          const slp = trimmed.match(SLEEP_RE)
          if (slp) {
            const val = Number(slp[1]) * ((slp[2] || '').toLowerCase() === 's' ? 1000 : 1)
            sleepMs = Math.min(60_000, Math.max(0, Math.round(val)))
            continue
          }
          const rty = trimmed.match(RETRY_RE)
          if (rty) {
            retryCount = Math.min(10, Math.max(0, Math.round(Number(rty[1]))))
            if (rty[2]) {
              const dVal = Number(rty[2]) * ((rty[3] || '').toLowerCase() === 's' ? 1000 : 1)
              retryDelayMs = Math.min(30_000, Math.max(50, Math.round(dVal)))
            }
            continue
          }
          const ak = trimmed.match(AUTH_APIKEY_RE)
          if (ak) {
            apiKeyHint = { in: ak[1].toLowerCase() as 'header' | 'query', key: ak[2].trim() }
            continue
          }
          const oa = trimmed.match(AUTH_OAUTH2_RE)
          if (oa) {
            const parsedOauth = parseOAuth2Directive(oa[1])
            if (parsedOauth) oauth2Hint = parsedOauth
            continue
          }
          const disabledHdr = trimmed.slice(1).trim().match(HEADER_RE)
          if (disabledHdr && !trimmed.toLowerCase().startsWith('# @')) {
            rawHeaders.push({
              key: disabledHdr[1].trim(),
              value: disabledHdr[2].trim(),
              enabled: false
            })
            continue
          }
          comments.push(line)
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
    const extracted = oauth2Hint
      ? { auth: oauth2Hint as AuthConfig, headers: rawHeaders, url: url || '' }
      : extractAuthFromHeaders(rawHeaders, url || '', apiKeyHint)
    const body = bodyLines.join('\n').replace(/\n+$/, '')
    const { bodyKind, formFields } = detectBodyKindAndFields(body, extracted.headers)

    requests.push({
      id: makeStableId(resolvedName, resolvedMethod, extracted.url, reqIdx),
      name: resolvedName,
      method: resolvedMethod,
      url: extracted.url,
      headers: extracted.headers,
      body,
      bodyKind,
      ...(formFields ? { formFields } : {}),
      auth: extracted.auth,
      expects,
      captures,
      ...(sleepMs ? { sleepMs } : {}),
      ...(retryCount ? { retryCount } : {}),
      ...(retryDelayMs && retryCount ? { retryDelayMs } : {}),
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
    const cleanKey = f.key.trim().replace(/["\r\n]/g, '')
    lines.push(`--${DEFAULT_MULTIPART_BOUNDARY}`)
    if (f.kind === 'file') {
      const filePath = f.value.replace(/^@/, '').trim()
      const fileName = (filePath.split(/[\\/]/).pop() || 'upload').replace(/["\r\n]/g, '')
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

  const nonEmptyVars = doc.variables.filter((v) => v.key.trim() !== '')
  if (nonEmptyVars.length > 0) {
    for (const v of nonEmptyVars) {
      if (v.enabled) out.push(`@${v.key.trim()} = ${v.value}`)
      else out.push(`# @var-disabled ${v.key.trim()} = ${v.value}`)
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
    if (req.sleepMs && req.sleepMs > 0) {
      out.push(`# @sleep ${Math.min(60_000, Math.round(req.sleepMs))}ms`)
    }
    if (req.retryCount && req.retryCount > 0) {
      const cnt = Math.min(10, Math.round(req.retryCount))
      const dly =
        req.retryDelayMs && req.retryDelayMs > 0
          ? ` ${Math.min(30_000, Math.max(50, Math.round(req.retryDelayMs)))}ms`
          : ''
      out.push(`# @retry ${cnt}${dly}`)
    }
    if (req.auth.type === 'apikey' && req.auth.key.trim()) {
      out.push(`# @auth apikey ${req.auth.in} ${req.auth.key.trim()}`)
    } else if (req.auth.type === 'oauth2') {
      const cleanOauth: Record<string, string> = {
        tokenUrl: req.auth.tokenUrl,
        grantType: req.auth.grantType,
        clientId: req.auth.clientId,
        clientSecret: req.auth.clientSecret
      }
      if (req.auth.authUrl) cleanOauth.authUrl = req.auth.authUrl
      if (req.auth.redirectUri) cleanOauth.redirectUri = req.auth.redirectUri
      if (req.auth.refreshToken) cleanOauth.refreshToken = req.auth.refreshToken
      if (req.auth.scope) cleanOauth.scope = req.auth.scope
      if (req.auth.audience) cleanOauth.audience = req.auth.audience
      out.push(`# @auth oauth2 ${JSON.stringify(cleanOauth)}`)
    }

    let finalUrl = req.url.trim()
    if (req.auth.type === 'apikey' && req.auth.in === 'query' && req.auth.key.trim()) {
      finalUrl = appendQueryParamSafe(finalUrl, req.auth.key.trim(), req.auth.value)
    }

    out.push(`${req.method} ${finalUrl}`)

    if (req.auth.type === 'bearer' && req.auth.token.trim()) {
      out.push(`Authorization: Bearer ${req.auth.token.trim()}`)
    } else if (req.auth.type === 'basic' && (req.auth.username || req.auth.password)) {
      if (req.auth.username.includes('{{') || req.auth.password.includes('{{')) {
        out.push(`Authorization: Basic ${req.auth.username}:${req.auth.password}`)
      } else {
        const pair = `${req.auth.username}:${req.auth.password}`
        out.push(`Authorization: Basic ${encodeBase64Utf8(pair)}`)
      }
    } else if (req.auth.type === 'apikey' && req.auth.in === 'header' && req.auth.key.trim()) {
      out.push(`${req.auth.key.trim()}: ${req.auth.value}`)
    }

    const apiKeyHeaderLower =
      req.auth.type === 'apikey' && req.auth.in === 'header' && req.auth.key.trim()
        ? req.auth.key.trim().toLowerCase()
        : null

    let bodyToWrite = req.body.replace(/\r\n/g, '\n')
    let overrideContentType: string | null = null
    if (req.bodyKind === 'form' && req.formFields) {
      overrideContentType = 'application/x-www-form-urlencoded'
      bodyToWrite = req.formFields
        .filter((f) => f.enabled && f.key.trim())
        .map(
          (f) =>
            `${encodePreservingTemplates(f.key.trim())}=${encodePreservingTemplates(f.value)}`
        )
        .join('&')
    } else if (req.bodyKind === 'multipart' && req.formFields) {
      overrideContentType = `multipart/form-data; boundary=${DEFAULT_MULTIPART_BOUNDARY}`
      const activeFields = req.formFields.filter((f) => f.enabled && f.key.trim())
      bodyToWrite = activeFields.length > 0 ? serializeMultipartFields(activeFields) : ''
    }

    let wroteCt = false
    for (const h of req.headers) {
      if (!h.key.trim()) continue
      const lower = h.key.trim().toLowerCase()
      if (apiKeyHeaderLower && lower === apiKeyHeaderLower && h.enabled) {
        continue
      }
      if (overrideContentType && lower === 'content-type' && h.enabled) {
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

function parseOAuth2Directive(jsonStr: string): Extract<AuthConfig, { type: 'oauth2' }> | null {
  try {
    const p = JSON.parse(jsonStr) as Partial<Extract<AuthConfig, { type: 'oauth2' }>>
    const grantType =
      p.grantType === 'refresh_token'
        ? 'refresh_token'
        : p.grantType === 'authorization_code'
          ? 'authorization_code'
          : 'client_credentials'
    return {
      type: 'oauth2',
      tokenUrl: String(p.tokenUrl || ''),
      ...(p.authUrl ? { authUrl: String(p.authUrl) } : {}),
      ...(p.redirectUri ? { redirectUri: String(p.redirectUri) } : {}),
      grantType,
      clientId: String(p.clientId || ''),
      clientSecret: String(p.clientSecret || ''),
      ...(p.refreshToken ? { refreshToken: String(p.refreshToken) } : {}),
      ...(p.scope ? { scope: String(p.scope) } : {}),
      ...(p.audience ? { audience: String(p.audience) } : {})
    }
  } catch {
    return null
  }
}

export interface ResolveTemplateOptions {
  hmac?: (alg: string, secret: string, data: string) => string
}

function evalTemplateExpr(
  full: string,
  expr: string,
  variables: Record<string, string>,
  options?: ResolveTemplateOptions,
  depth = 0
): string {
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
  if (trimmed.startsWith('$base64 ')) {
    const payload = resolveTemplateDepth(trimmed.slice(8), variables, options, depth + 1)
    return encodeBase64Utf8(payload)
  }
  if (trimmed.startsWith('$env ')) {
    const envKey = trimmed.slice(5).trim()
    if (Object.prototype.hasOwnProperty.call(variables, envKey)) {
      return variables[envKey]
    }
    return full
  }
  if (trimmed.startsWith('$hmac ') && options?.hmac) {
    const m = trimmed.match(/^\$hmac\s+(sha256|sha512|sha1)\s+(\S+)\s+([\s\S]+)$/i)
    if (m) {
      const alg = m[1].toLowerCase()
      const secretKey = m[2].trim()
      const secretVal = Object.prototype.hasOwnProperty.call(variables, secretKey)
        ? variables[secretKey]
        : secretKey
      const dataVal = resolveTemplateDepth(m[3].trim(), variables, options, depth + 1)
      return options.hmac(alg, secretVal, dataVal)
    }
  }
  if (Object.prototype.hasOwnProperty.call(variables, trimmed)) {
    return variables[trimmed]
  }
  return full
}

function resolveTemplateDepth(
  input: string,
  variables: Record<string, string>,
  options?: ResolveTemplateOptions,
  depth = 0
): string {
  if (!input || !input.includes('{{') || depth > 5) return input
  let out = ''
  let i = 0
  while (i < input.length) {
    const open = input.indexOf('{{', i)
    if (open === -1) {
      out += input.slice(i)
      break
    }
    out += input.slice(i, open)
    let nest = 1
    let j = open + 2
    while (j < input.length && nest > 0) {
      if (input[j] === '{' && input[j + 1] === '{') {
        nest += 1
        j += 2
      } else if (input[j] === '}' && input[j + 1] === '}') {
        nest -= 1
        j += 2
      } else {
        j += 1
      }
    }
    if (nest !== 0) {
      out += input.slice(open)
      break
    }
    const full = input.slice(open, j)
    const inner = input.slice(open + 2, j - 2)
    out += evalTemplateExpr(full, inner, variables, options, depth)
    i = j
  }
  return out
}

export function resolveTemplate(
  input: string,
  variables: Record<string, string>,
  options?: ResolveTemplateOptions
): string {
  return resolveTemplateDepth(input, variables, options, 0)
}

export function parseQueryParams(url: string): {
  baseUrl: string
  params: KeyValueRow[]
  hash: string
} {
  const hashIdx = url.indexOf('#')
  const beforeHash = hashIdx === -1 ? url : url.slice(0, hashIdx)
  const hash = hashIdx === -1 ? '' : url.slice(hashIdx)
  const qIdx = beforeHash.indexOf('?')
  if (qIdx === -1) return { baseUrl: beforeHash, params: [], hash }
  const baseUrl = beforeHash.slice(0, qIdx)
  const queryStr = beforeHash.slice(qIdx + 1)
  if (!queryStr) return { baseUrl, params: [], hash }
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
  return { baseUrl, params, hash }
}

export function buildUrlWithParams(
  baseUrl: string,
  params: KeyValueRow[],
  hash = ''
): string {
  const hashIdx = baseUrl.indexOf('#')
  const cleanBase = hashIdx === -1 ? baseUrl : baseUrl.slice(0, hashIdx)
  const effectiveHash = hash || (hashIdx === -1 ? '' : baseUrl.slice(hashIdx))
  const active = params.filter((p) => p.enabled && p.key.trim() !== '')
  if (active.length === 0) return `${cleanBase}${effectiveHash}`
  const qs = active
    .map(
      (p) => `${encodePreservingTemplates(p.key)}=${encodePreservingTemplates(p.value)}`
    )
    .join('&')
  return `${cleanBase}?${qs}${effectiveHash}`
}

function safeDecode(v: string): string {
  if (!v) return ''
  if (v.includes('{{')) {
    return v
      .split(/(\{\{[^}]+\}\})/g)
      .map((part, idx) => {
        if (idx % 2 === 1) return part
        try {
          return decodeURIComponent(part.replace(/\+/g, ' '))
        } catch {
          return part
        }
      })
      .join('')
  }
  try {
    return decodeURIComponent(v.replace(/\+/g, ' '))
  } catch {
    return v
  }
}

export function buildEffectiveHeaders(
  req: HttpRequestBlock,
  variables: Record<string, string>,
  options?: ResolveTemplateOptions
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const h of req.headers || []) {
    if (!h.enabled || !h.key.trim()) continue
    result[h.key.trim()] = resolveTemplate(h.value, variables, options)
  }
  const auth = req.auth || { type: 'none' }
  if (auth.type === 'bearer' && auth.token.trim()) {
    result['Authorization'] = `Bearer ${resolveTemplate(auth.token.trim(), variables, options)}`
  } else if (auth.type === 'basic' && (auth.username || auth.password)) {
    const u = resolveTemplate(auth.username, variables, options)
    const p = resolveTemplate(auth.password, variables, options)
    result['Authorization'] = `Basic ${encodeBase64Utf8(`${u}:${p}`)}`
  } else if (auth.type === 'apikey' && auth.in === 'header' && auth.key.trim()) {
    result[auth.key.trim()] = resolveTemplate(auth.value, variables, options)
  }
  return result
}

function escShellSingle(s: string): string {
  return s.replace(/'/g, "'\\''")
}

export function toCurlCommand(
  req: HttpRequestBlock,
  variables: Record<string, string> = {}
): string {
  let url = resolveTemplate(req.url.trim(), variables)
  if (req.auth.type === 'apikey' && req.auth.in === 'query' && req.auth.key.trim()) {
    url = appendQueryParamSafe(
      url,
      req.auth.key.trim(),
      resolveTemplate(req.auth.value, variables)
    )
  }
  const headers = buildEffectiveHeaders(req, variables)
  if (
    req.auth.type === 'oauth2' &&
    !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
  ) {
    headers['Authorization'] = 'Bearer <OAUTH2_ACCESS_TOKEN>'
  }
  const parts = [`curl -X ${req.method} '${escShellSingle(url)}'`]
  for (const [k, v] of Object.entries(headers)) {
    if (req.bodyKind === 'multipart' && k.toLowerCase() === 'content-type') continue
    parts.push(`  -H '${escShellSingle(k)}: ${escShellSingle(v)}'`)
  }
  if (req.bodyKind === 'multipart' && req.formFields) {
    for (const f of req.formFields) {
      if (!f.enabled || !f.key.trim()) continue
      const k = escShellSingle(resolveTemplate(f.key.trim(), variables))
      const val = resolveTemplate(f.value, variables)
      if (f.kind === 'file') {
        parts.push(`  -F '${k}=@${escShellSingle(val.replace(/^@/, ''))}'`)
      } else {
        parts.push(`  -F '${k}=${escShellSingle(val)}'`)
      }
    }
  } else if (req.bodyKind === 'form' && req.formFields) {
    for (const f of req.formFields) {
      if (!f.enabled || !f.key.trim()) continue
      const k = escShellSingle(resolveTemplate(f.key.trim(), variables))
      const val = resolveTemplate(f.value, variables)
      parts.push(`  --data-urlencode '${k}=${escShellSingle(val)}'`)
    }
  } else {
    const body = resolveTemplate(req.body, variables)
    if (body.trim()) {
      parts.push(`  -d '${escShellSingle(body)}'`)
    }
  }
  return parts.join(' \\\n')
}

function reqSignature(r: HttpRequestBlock): string {
  return `${r.method}|${r.url.trim()}|${r.name.trim()}`
}

function mergeRequestFields(
  base: HttpRequestBlock,
  outside: HttpRequestBlock,
  mine: HttpRequestBlock
): HttpRequestBlock {
  const pick = <K extends keyof HttpRequestBlock>(field: K): HttpRequestBlock[K] => {
    const bStr = JSON.stringify(base[field])
    const mStr = JSON.stringify(mine[field])
    const oStr = JSON.stringify(outside[field])
    if (mStr !== bStr && oStr === bStr) return mine[field]
    if (oStr !== bStr && mStr === bStr) return outside[field]
    return mine[field]
  }
  return {
    id: outside.id,
    name: pick('name'),
    method: pick('method'),
    url: pick('url'),
    headers: pick('headers'),
    body: pick('body'),
    bodyKind: pick('bodyKind'),
    ...(pick('formFields') !== undefined ? { formFields: pick('formFields') } : {}),
    auth: pick('auth'),
    expects: pick('expects'),
    captures: pick('captures'),
    ...(pick('sleepMs') !== undefined ? { sleepMs: pick('sleepMs') } : {}),
    ...(pick('retryCount') !== undefined ? { retryCount: pick('retryCount') } : {}),
    ...(pick('retryDelayMs') !== undefined ? { retryDelayMs: pick('retryDelayMs') } : {}),
    comments: pick('comments')
  }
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

  // 3-way preamble merge
  const basePre = base.preamble.join('\n')
  const outPre = outside.preamble.join('\n')
  const myPre = mine.preamble.join('\n')
  const preamble =
    myPre !== basePre && outPre === basePre
      ? mine.preamble
      : outPre !== basePre && myPre === basePre
        ? outside.preamble
        : outside.preamble

  // 3-way variables merge (respecting external deletes & enabled toggles)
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
    } else if (bv && (mv.value !== bv.value || mv.enabled !== bv.enabled)) {
      mergedVars.push(mv)
    } else {
      mergedVars.push(v)
    }
  }
  for (const v of mine.variables) {
    if (!seenVars.has(v.key) && !outVarMap.has(v.key) && !baseVarMap.has(v.key)) {
      mergedVars.push(v)
    }
  }

  // 3-way requests merge with signature fallback so positional ID shifts / renames don't duplicate
  const usedBase = new Set<number>()
  const usedMine = new Set<number>()

  const findMatch = (
    target: HttpRequestBlock,
    list: HttpRequestBlock[],
    used: Set<number>
  ): number => {
    const exactId = list.findIndex((x, i) => !used.has(i) && x.id === target.id)
    if (exactId >= 0) return exactId
    const sig = reqSignature(target)
    const exactSig = list.findIndex((x, i) => !used.has(i) && reqSignature(x) === sig)
    if (exactSig >= 0) return exactSig
    const methodUrl = list.findIndex(
      (x, i) => !used.has(i) && x.method === target.method && x.url.trim() === target.url.trim()
    )
    if (methodUrl >= 0) return methodUrl
    return list.findIndex((x, i) => !used.has(i) && x.name.trim() === target.name.trim())
  }

  const mergedReqs: HttpRequestBlock[] = []
  for (const outReq of outside.requests) {
    const bIdx = findMatch(outReq, base.requests, usedBase)
    const br = bIdx >= 0 ? base.requests[bIdx] : undefined
    if (bIdx >= 0) usedBase.add(bIdx)

    const mIdx = br
      ? findMatch(br, mine.requests, usedMine)
      : findMatch(outReq, mine.requests, usedMine)
    const mr = mIdx >= 0 ? mine.requests[mIdx] : undefined
    if (mIdx >= 0) usedMine.add(mIdx)

    if (!mr) {
      // Only keep if genuinely added externally (not locally deleted from base)
      if (!br) mergedReqs.push(outReq)
      continue
    }
    if (!br) {
      mergedReqs.push(mr)
      continue
    }
    mergedReqs.push(mergeRequestFields(br, outReq, mr))
  }

  // Append requests newly added locally (skip ones that existed in base and were deleted externally)
  for (let i = 0; i < mine.requests.length; i++) {
    if (usedMine.has(i)) continue
    const mr = mine.requests[i]
    const bIdx = findMatch(mr, base.requests, usedBase)
    if (bIdx >= 0) {
      usedBase.add(bIdx)
      continue
    }
    mergedReqs.push(mr)
  }

  return {
    preamble,
    variables: mergedVars,
    requests: mergedReqs
  }
}

/**
 * Lightweight bounded Undo/Redo stack with optional time-based coalescing for rapid typing.
 */
export function createUndoHistory<T>(initial: T, maxDepth = 60) {
  let stack: T[] = [structuredClone(initial)]
  let cursor = 0
  let lastPushAt = 0

  return {
    reset(next: T): void {
      stack = [structuredClone(next)]
      cursor = 0
      lastPushAt = 0
    },
    push(next: T, opts?: { coalesceMs?: number }): void {
      const snap = structuredClone(next)
      if (JSON.stringify(stack[cursor]) === JSON.stringify(snap)) return
      const now = Date.now()
      const coalesceMs = opts?.coalesceMs ?? 0
      if (coalesceMs > 0 && cursor > 0 && cursor === stack.length - 1 && now - lastPushAt <= coalesceMs) {
        stack[cursor] = snap
        lastPushAt = now
        return
      }
      stack = stack.slice(0, cursor + 1)
      stack.push(snap)
      if (stack.length > maxDepth) {
        stack.shift()
      } else {
        cursor += 1
      }
      lastPushAt = now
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
      lastPushAt = 0
      return structuredClone(stack[cursor])
    },
    redo(): T | null {
      if (cursor >= stack.length - 1) return null
      cursor += 1
      lastPushAt = 0
      return structuredClone(stack[cursor])
    }
  }
}
