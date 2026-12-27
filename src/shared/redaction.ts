import type {
  AgentHandoffGoal,
  HistoryEntry,
  ScriptRunResult,
  SentWireSnapshot
} from './types'

export const SENSITIVE_HEADER_RE =
  /(auth|token|secret|api[-_]?key|access[-_]?key|jwt|hmac|sig(?:nature)?|csrf|xsrf|cookie|session|password|credential|private[-_]?key|subscription[-_]?key|functions[-_]?key)/i

export const SENSITIVE_PARAM_RE =
  /^(api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|secret|password|passwd|passphrase|private[_-]?key|jwt|bearer|credential|subscription[_-]?key|code|client[_-]?assertion|key|sig|signature|client[_-]?secret|session[_-]?id|x-amz-signature|x-amz-security-token|x-amz-credential|oauth_signature|oauth_token|device_code)$/i

export const SENSITIVE_JSON_KEY_RE =
  /(token|password|passwd|passphrase|secret|api[_-]?key|private[_-]?key|auth(?:orization)?|bearer|jwt|cookie|credential|session[_-]?id|sig(?:nature)?|device[_-]?code|x[-_]?amz[-_]?(?:signature|security[-_]?token|credential)|oauth[_-]?(?:signature|token)|client[_-]?assertion|subscription[_-]?key)/i

const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

const PURE_TEMPLATE_RE = /^\{\{[^{}\s]+\}\}$/

const FORM_SECRET_RE =
  /(^|[&\n])((?:client[_-]?secret|client[_-]?assertion|password|passwd|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|private[_-]?key|subscription[_-]?key|jwt|bearer|credential|token|secret|auth|signature|sig|device[_-]?code|oauth[_-]?signature|oauth[_-]?token|x-amz-signature|x-amz-security-token|x-amz-credential)=)([^&\n#]+)/gi

const GQL_SECRET_NAME_PART =
  '\\w*(?:password|passwd|passphrase|secret|api_?key|token|private_?key|credential)'

const GRAPHQL_BLOCK_ARG_SECRET_RE = new RegExp(
  `(^|[^"'\\w])(${GQL_SECRET_NAME_PART}\\s*:\\s*)"""([\\s\\S]*?)"""`,
  'gi'
)

const GRAPHQL_ARG_SECRET_RE = new RegExp(
  `(^|[^"'\\w])(${GQL_SECRET_NAME_PART}\\s*:\\s*)"((?:\\\\.|[^"\\\\\\r\\n])*)"`,
  'gi'
)

const JSON_SENSITIVE_KEY_PART =
  '(?:token|password|passwd|passphrase|secret|api[_-]?key|private[_-]?key|auth(?:orization)?|bearer|jwt|cookie|credential|session[_-]?id|sig(?:nature)?|device[_-]?code|x[-_]?amz[-_]?(?:signature|security[-_]?token|credential)|oauth[_-]?(?:signature|token)|client[_-]?assertion|subscription[_-]?key)'

const JSON_ESCAPED_KV_SECRET_RE = new RegExp(
  `(\\\\"[^"\\\\\\r\\n]{0,64}${JSON_SENSITIVE_KEY_PART}[^"\\\\\\r\\n]{0,64}\\\\"\\s*:\\s*\\\\")((?:\\\\\\\\|\\\\[^"\\r\\n]|[^"\\\\\\r\\n])*)(\\\\")`,
  'gi'
)

const JSON_KV_SECRET_RE = new RegExp(
  `((?<!\\\\)"[^"\\\\\\r\\n]{0,64}${JSON_SENSITIVE_KEY_PART}[^"\\\\\\r\\n]{0,64}"\\s*:\\s*")((?:\\\\.|[^"\\\\\\r\\n])*)(")`,
  'gi'
)

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g

const PEM_TRUNCATED_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:\\r|\\n|[A-Za-z0-9+/=\s-])+/g

const URL_IN_TEXT_RE = /(?:https?|wss?):\/\/[^\s`"')>]+/gi

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

const REDACTED = '[REDACTED]'
const REDACTED_PRIVATE_KEY = '[REDACTED_PRIVATE_KEY]'

function encodeBase64Utf8Safe(str: string): string {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i])
  }
  return btoa(bin)
}

function buildSecretVariants(secretValues?: string[]): string[] {
  if (!Array.isArray(secretValues) || secretValues.length === 0) return []
  const set = new Set<string>()
  for (const raw of secretValues) {
    if (typeof raw !== 'string' || raw.length < 6) continue
    set.add(raw)
    try {
      const urlEnc = encodeURIComponent(raw)
      if (urlEnc.length >= 6) set.add(urlEnc)
      const plusEnc = urlEnc.replace(/%20/g, '+')
      if (plusEnc.length >= 6) set.add(plusEnc)
    } catch {
      // ignore unpaired surrogates
    }
    try {
      const b64 = encodeBase64Utf8Safe(raw)
      if (b64.length >= 6) set.add(b64)
    } catch {
      // ignore encoding error
    }
    try {
      const jsonEsc = JSON.stringify(raw).slice(1, -1)
      if (jsonEsc !== raw && jsonEsc.length >= 6) set.add(jsonEsc)
    } catch {
      // ignore
    }
  }
  return Array.from(set).sort((a, b) => b.length - a.length)
}

function scrubSecretValues(text: string, secretValues?: string[]): string {
  if (!text || !Array.isArray(secretValues) || secretValues.length === 0) return text
  const variants = buildSecretVariants(secretValues)
  if (variants.length === 0) return text
  let out = text
  for (const variant of variants) {
    if (out.includes(variant)) {
      out = out.split(variant).join(REDACTED)
    }
  }
  return out
}

function decodeKeyIterative(raw: string): string {
  let cur = raw
  for (let i = 0; i < 2; i++) {
    if (!cur.includes('%')) break
    try {
      const next = decodeURIComponent(cur)
      if (next === cur) break
      cur = next
    } catch {
      break
    }
  }
  return cur
}

function redactParamListString(raw: string): { value: string; changed: boolean } {
  if (!raw || !raw.includes('=')) return { value: raw, changed: false }
  let changed = false
  const parts = raw.split('&').map((part) => {
    const eq = part.indexOf('=')
    if (eq <= 0) return part
    const key = part.slice(0, eq)
    const val = part.slice(eq + 1)
    if (!val) return part
    if (SENSITIVE_PARAM_RE.test(decodeKeyIterative(key.trim()))) {
      changed = true
      return `${key}=${REDACTED}`
    }
    return part
  })
  return { value: changed ? parts.join('&') : raw, changed }
}

function redactHashFragment(hash: string): { value: string; changed: boolean } {
  if (!hash || hash.length <= 1 || !hash.includes('=')) {
    return { value: hash, changed: false }
  }
  const body = hash.slice(1)
  const qIdx = body.indexOf('?')
  if (qIdx >= 0) {
    const before = body.slice(0, qIdx + 1)
    const after = body.slice(qIdx + 1)
    const res = redactParamListString(after)
    return { value: res.changed ? `#${before}${res.value}` : hash, changed: res.changed }
  }
  const res = redactParamListString(body)
  return { value: res.changed ? `#${res.value}` : hash, changed: res.changed }
}

export function redactTextSecrets(text: string, secretValues?: string[]): string {
  if (!text) return text
  const out = text
    .replace(PEM_PRIVATE_KEY_RE, REDACTED_PRIVATE_KEY)
    .replace(PEM_TRUNCATED_PRIVATE_KEY_RE, REDACTED_PRIVATE_KEY)
    .replace(/\b(Bearer[ \t]+)(\[REDACTED\]|[^\s"'`,;)\]]+)/gi, (full, prefix: string, val: string) => {
      if (val === REDACTED || PURE_TEMPLATE_RE.test(val)) return full
      return `${prefix}${REDACTED}`
    })
    .replace(/\b((?:Bearer|Basic)(?:%20|\+))(\[REDACTED\]|[^\s"'`,;&)\]]+)/gi, (full, prefix: string, val: string) => {
      if (val === REDACTED || PURE_TEMPLATE_RE.test(val)) return full
      return `${prefix}${REDACTED}`
    })
    .replace(/\b(Basic[ \t]+)(\[REDACTED\]|[A-Za-z0-9+/=._~:-]{4,})/gi, (full, prefix: string, val: string) => {
      if (val === REDACTED || PURE_TEMPLATE_RE.test(val)) return full
      return `${prefix}${REDACTED}`
    })
    .replace(/\b(AWS4-HMAC-SHA256\s+)(?=[^\r\n]*Credential=)[^\r\n]+/gi, `$1${REDACTED}`)
    .replace(/\b(Digest\s+)(?=[^\r\n]*(?:username|realm|nonce|response)=)[^\r\n]+/gi, `$1${REDACTED}`)
    .replace(/\b(OAuth\s+)(?=[^\r\n]*oauth_)[^\r\n]+/gi, `$1${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(FORM_SECRET_RE, (full, lead: string, keyEq: string, val: string) => {
      if (val.trim() === REDACTED || PURE_TEMPLATE_RE.test(val.trim())) return full
      return `${lead}${keyEq}${REDACTED}`
    })
    .replace(JSON_ESCAPED_KV_SECRET_RE, (full, prefix: string, val: string, suffix: string) => {
      const trimmed = val.trim()
      if (!trimmed || trimmed === REDACTED || PURE_TEMPLATE_RE.test(trimmed)) return full
      return `${prefix}${REDACTED}${suffix}`
    })
    .replace(JSON_KV_SECRET_RE, (full, prefix: string, val: string, suffix: string) => {
      const trimmed = val.trim()
      if (!trimmed || trimmed === REDACTED || PURE_TEMPLATE_RE.test(trimmed)) return full
      return `${prefix}${REDACTED}${suffix}`
    })
    .replace(GRAPHQL_BLOCK_ARG_SECRET_RE, (full, lead: string, keyColon: string, val: string) => {
      const trimmed = val.trim()
      if (!trimmed || trimmed === REDACTED || PURE_TEMPLATE_RE.test(trimmed)) return full
      return `${lead}${keyColon}"""${REDACTED}"""`
    })
    .replace(GRAPHQL_ARG_SECRET_RE, (full, lead: string, keyColon: string, val: string) => {
      const trimmed = val.trim()
      if (!trimmed || trimmed === REDACTED || PURE_TEMPLATE_RE.test(trimmed)) return full
      return `${lead}${keyColon}"${REDACTED}"`
    })
  return scrubSecretValues(out, secretValues)
}

export function redactHeaders(
  headers: Record<string, string>,
  secretValues?: string[]
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers || {})) {
    if (FORBIDDEN_KEYS.has(k)) continue
    const valStr = typeof v === 'string' ? v : String(v ?? '')
    if (SENSITIVE_HEADER_RE.test(k.trim())) {
      if (
        k.toLowerCase() === 'authorization' &&
        /^(Bearer|Basic|Digest|OAuth|AWS4-HMAC-SHA256)\s+/i.test(valStr)
      ) {
        const scheme = valStr.split(/\s+/)[0]
        out[k] = `${scheme} ${REDACTED}`
      } else {
        out[k] = REDACTED
      }
    } else {
      out[k] = redactInlineUrlsAndSecrets(valStr, secretValues)
    }
  }
  return out
}

export function redactUrl(url: string, secretValues?: string[]): string {
  if (!url) return url
  let result: string
  try {
    const u = new URL(url)
    let changed = false
    const keys: string[] = []
    u.searchParams.forEach((_val, key) => {
      keys.push(key)
    })
    for (const key of keys) {
      if (SENSITIVE_PARAM_RE.test(decodeKeyIterative(key.trim()))) {
        u.searchParams.set(key, REDACTED)
        changed = true
      }
    }
    if (u.hash) {
      const hashRes = redactHashFragment(u.hash)
      if (hashRes.changed) {
        u.hash = hashRes.value
        changed = true
      }
    }
    if (u.password) {
      u.password = REDACTED
      changed = true
    } else if (u.username) {
      // Redact passwordless userinfo tokens (e.g. https://sk_live_SECRET:@api.stripe.com or https://ghp_SECRET@github.com)
      u.username = REDACTED
      changed = true
    }
    result = changed ? u.toString() : url
  } catch {
    let working = url.replace(
      /(:\/\/)([^/@\s]+)(@)/g,
      (_m, p1: string, userinfo: string, p3: string) => {
        const sep = userinfo.indexOf(':')
        if (sep >= 0) {
          const user = userinfo.slice(0, sep)
          const pass = userinfo.slice(sep + 1)
          return pass ? `${p1}${user}:${REDACTED}${p3}` : `${p1}${REDACTED}:${p3}`
        }
        return `${p1}${REDACTED}${p3}`
      }
    )
    const hashIdx = working.indexOf('#')
    let hashPart = ''
    if (hashIdx >= 0) {
      hashPart = redactHashFragment(working.slice(hashIdx)).value
      working = working.slice(0, hashIdx)
    }
    const qIdx = working.indexOf('?')
    if (qIdx >= 0) {
      const before = working.slice(0, qIdx + 1)
      const qRes = redactParamListString(working.slice(qIdx + 1))
      working = `${before}${qRes.value}`
    }
    result = `${working}${hashPart}`
  }
  return scrubSecretValues(result, secretValues)
}

function redactJsonValue(
  value: unknown,
  secretValues?: string[],
  seen = new WeakSet<object>()
): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactInlineUrlsAndSecrets(value, secretValues)
  if (typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, secretValues, seen))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    if (SENSITIVE_JSON_KEY_RE.test(k)) {
      if (typeof v === 'string' || typeof v === 'number') {
        out[k] = REDACTED
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) =>
          typeof item === 'string' || typeof item === 'number'
            ? REDACTED
            : redactJsonValue(item, secretValues, seen)
        )
      } else {
        out[k] = redactJsonValue(v, secretValues, seen)
      }
    } else {
      out[k] = redactJsonValue(v, secretValues, seen)
    }
  }
  return out
}

export function redactBody(body: string, maxChars = 6000, secretValues?: string[]): string {
  if (!body) return ''
  let text = body
  try {
    const parsed = JSON.parse(body)
    text = JSON.stringify(redactJsonValue(parsed, secretValues), null, 2)
  } catch {
    text = redactInlineUrlsAndSecrets(body, secretValues)
  }
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
  }
  return text
}

export function redactSentWire(
  wire: SentWireSnapshot,
  secretValues?: string[]
): SentWireSnapshot {
  return {
    method: wire.method,
    url: redactUrl(wire.url, secretValues),
    headers: redactHeaders(wire.headers, secretValues),
    bodyPreview: redactBody(wire.bodyPreview, 8192, secretValues),
    bodyBytes: wire.bodyBytes,
    ...(wire.truncated ? { truncated: true } : {})
  }
}

export function redactInlineUrlsAndSecrets(text: string, secretValues?: string[]): string {
  if (!text) return text
  return redactTextSecrets(
    text.replace(URL_IN_TEXT_RE, (u) => redactUrl(u, secretValues)),
    secretValues
  )
}

export function redactScriptResult(
  scriptResult: ScriptRunResult,
  secretValues?: string[]
): ScriptRunResult {
  return {
    ...(scriptResult.skipped !== undefined ? { skipped: scriptResult.skipped } : {}),
    ...(scriptResult.skippedReason ? { skippedReason: scriptResult.skippedReason } : {}),
    ...(scriptResult.preDurationMs !== undefined
      ? { preDurationMs: scriptResult.preDurationMs }
      : {}),
    ...(scriptResult.postDurationMs !== undefined
      ? { postDurationMs: scriptResult.postDurationMs }
      : {}),
    ...(scriptResult.preError
      ? { preError: redactInlineUrlsAndSecrets(scriptResult.preError, secretValues) }
      : {}),
    ...(scriptResult.postError
      ? { postError: redactInlineUrlsAndSecrets(scriptResult.postError, secretValues) }
      : {}),
    logs: (scriptResult.logs || []).map((entry) => ({
      level: entry.level,
      phase: entry.phase,
      message: redactInlineUrlsAndSecrets(entry.message, secretValues),
      timestamp: entry.timestamp
    }))
  }
}

export function redactHistoryEntry(
  entry: HistoryEntry,
  secretValues?: string[]
): HistoryEntry {
  const rawResp: HistoryEntry['response'] =
    entry && entry.response && typeof entry.response === 'object'
      ? entry.response
      : {
          ok: false,
          status: 0,
          statusText: '',
          url: entry?.resolvedUrl || entry?.url || '',
          method: entry?.method || 'GET',
          headers: {},
          body: '',
          bodyTruncated: false,
          contentType: '',
          sizeBytes: 0,
          timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
          redirects: [],
          assertions: [],
          timestamp: Date.now()
        }

  const { bodyBase64: _stripBin, ...restResp } = rawResp
  const safeRedirects = (Array.isArray(rawResp.redirects) ? rawResp.redirects : []).map((hop) => ({
    status: hop.status,
    from: redactUrl(hop.from, secretValues),
    to: redactUrl(hop.to, secretValues),
    ...(hop.latencyMs !== undefined ? { latencyMs: hop.latencyMs } : {})
  }))
  const safeAssertions = (Array.isArray(rawResp.assertions) ? rawResp.assertions : []).map((a) => ({
    rule: redactInlineUrlsAndSecrets(a.rule || '', secretValues),
    passed: a.passed,
    actual: redactInlineUrlsAndSecrets(a.actual || '', secretValues)
  }))
  let safeCaptured: Record<string, string> | undefined
  if (rawResp.capturedVars && typeof rawResp.capturedVars === 'object') {
    safeCaptured = {}
    for (const [k, v] of Object.entries(rawResp.capturedVars)) {
      if (FORBIDDEN_KEYS.has(k)) continue
      safeCaptured[k] = SENSITIVE_JSON_KEY_RE.test(k)
        ? REDACTED
        : redactInlineUrlsAndSecrets(String(v ?? ''), secretValues)
    }
  }
  const safeSentWire = rawResp.sentWire
    ? redactSentWire(rawResp.sentWire, secretValues)
    : undefined
  const safeScriptResult = rawResp.scriptResult
    ? redactScriptResult(rawResp.scriptResult, secretValues)
    : undefined

  return {
    ...entry,
    name: redactInlineUrlsAndSecrets(entry.name || '', secretValues),
    url: redactUrl(entry.url || '', secretValues),
    resolvedUrl: redactUrl(entry.resolvedUrl || '', secretValues),
    requestHeaders: redactHeaders(entry.requestHeaders || {}, secretValues),
    requestBody: redactBody(entry.requestBody || '', 16000, secretValues),
    response: {
      ...restResp,
      statusText: redactInlineUrlsAndSecrets(rawResp.statusText || '', secretValues),
      ...(rawResp.error
        ? { error: redactInlineUrlsAndSecrets(rawResp.error, secretValues) }
        : {}),
      ...(rawResp.errorHint
        ? { errorHint: redactInlineUrlsAndSecrets(rawResp.errorHint, secretValues) }
        : {}),
      url: redactUrl(rawResp.url || '', secretValues),
      headers: redactHeaders(rawResp.headers || {}, secretValues),
      body: redactBody(rawResp.body || '', 32000, secretValues),
      redirects: safeRedirects,
      assertions: safeAssertions,
      ...(safeSentWire ? { sentWire: safeSentWire } : {}),
      ...(safeScriptResult ? { scriptResult: safeScriptResult } : {}),
      ...(safeCaptured ? { capturedVars: safeCaptured } : {})
    }
  }
}

export function buildAgentBrief(
  goal: AgentHandoffGoal,
  entry: HistoryEntry,
  extraInstruction?: string,
  secretValues?: string[]
): string {
  const safe = redactHistoryEntry(entry, secretValues)
  const r = safe.response

  const goalPrompts: Record<AgentHandoffGoal, string> = {
    debug:
      'Diagnose why this API request failed or behaved unexpectedly. Locate the matching route/handler in this workspace, explain the root cause, and propose or implement a clean fix.',
    types:
      'Generate strict TypeScript interfaces and matching Zod validation schemas for this endpoint request and response payload. Match the conventions already used in this workspace.',
    tests:
      'Write clean automated API/integration tests (matching the test framework already in this workspace, e.g. Vitest/Jest/Pytest) covering the happy path and error cases for this endpoint.',
    explain:
      'Explain what this endpoint does in this codebase, trace its handler/validation/auth flow, and note any edge cases or performance issues.',
    contract:
      'A breaking API contract regression was detected compared to the pinned golden response. Inspect the handler/serializer in this workspace, explain why the response shape or status changed, and fix or migrate consumers cleanly.',
    perf:
      'This endpoint showed high latency (p95/p99) during benchmarking. Locate the route handler and downstream queries/calls in this workspace, identify bottlenecks, and propose concrete optimizations.'
  }

  const lines: string[] = [
    `# API Studio Handoff (${goal.toUpperCase()})`,
    '',
    goalPrompts[goal]
  ]

  if (extraInstruction?.trim()) {
    const cleanNote = redactInlineUrlsAndSecrets(extraInstruction.trim(), secretValues)
    const clipped =
      cleanNote.length > 2400
        ? `${cleanNote.slice(0, 2400)}\n... [truncated ${cleanNote.length - 2400} chars]`
        : cleanNote
    lines.push('', `Additional user note: ${clipped}`)
  }

  lines.push(
    '',
    '## Request (secrets redacted)',
    `- **Method:** \`${safe.method || 'GET'}\``,
    `- **URL:** \`${safe.resolvedUrl || safe.url || ''}\``,
    `- **Environment:** \`${safe.envName || 'default'}\``
  )

  const reqHdrEntries = Object.entries(safe.requestHeaders || {})
  if (reqHdrEntries.length > 0) {
    lines.push('- **Headers:**')
    for (const [k, v] of reqHdrEntries) {
      lines.push(`  - \`${k}: ${v}\``)
    }
  }

  if ((safe.requestBody || '').trim()) {
    lines.push('', '```json', redactBody(safe.requestBody, 3500, secretValues), '```')
  }

  const totalMs = r.timing?.totalMs ?? 0
  const dnsMs = r.timing?.dnsMs ?? 0
  const tcpMs = r.timing?.tcpMs ?? 0
  const tlsMs = r.timing?.tlsMs ?? 0
  const ttfbMs = r.timing?.ttfbMs ?? 0
  const downloadMs = r.timing?.downloadMs ?? 0

  lines.push(
    '',
    '## Response (secrets redacted)',
    `- **Status:** \`${r.status ?? 0} ${r.statusText || ''}\`${r.error ? ` (Error: ${r.error})` : ''}`,
    `- **Timing:** total \`${totalMs}ms\` (DNS ${dnsMs}ms, TCP ${tcpMs}ms, TLS ${tlsMs}ms, TTFB ${ttfbMs}ms, DL ${downloadMs}ms)`,
    `- **Size:** \`${r.sizeBytes ?? 0} bytes\` | **Content-Type:** \`${r.contentType || 'unknown'}\``
  )

  const assertions = r.assertions || []
  if (assertions.length > 0) {
    lines.push('- **Assertions:**')
    for (const a of assertions) {
      lines.push(`  - [${a.passed ? 'PASS' : 'FAIL'}] \`${a.rule}\` (actual: ${a.actual})`)
    }
  }

  const redirects = r.redirects || []
  if (redirects.length > 0) {
    lines.push('- **Redirects:**')
    for (const hop of redirects) {
      lines.push(`  - ${hop.status}: \`${hop.from}\` -> \`${hop.to}\``)
    }
  }

  if ((r.body || '').trim()) {
    lines.push('', '```json', redactBody(r.body, 5000, secretValues), '```')
  }

  return lines.join('\n')
}
