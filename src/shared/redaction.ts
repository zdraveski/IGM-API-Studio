import type { AgentHandoffGoal, HistoryEntry } from './types'

export const SENSITIVE_HEADER_RE =
  /(auth|token|secret|api[-_]?key|signature|cookie|session|password|credential|private[-_]?key|subscription[-_]?key|functions[-_]?key)/i

export const SENSITIVE_PARAM_RE =
  /^(api[_-]?key|token|access[_-]?token|refresh[_-]?token|auth|secret|password|passwd|key|sig|signature|client[_-]?secret|session[_-]?id)$/i

export const SENSITIVE_JSON_KEY_RE =
  /(token|password|passwd|passphrase|secret|api[_-]?key|private[_-]?key|auth(?:orization)?|bearer|jwt|cookie|credential|session[_-]?id|sig(?:nature)?)/i

const FORM_SECRET_RE =
  /(^|[&\n])((?:client[_-]?secret|password|passwd|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|auth|signature|sig)=)([^&\n]+)/gi

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

const REDACTED = '[REDACTED]'

export function redactTextSecrets(text: string): string {
  if (!text) return text
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, `$1${REDACTED}`)
    .replace(/\b(Basic\s+)[A-Za-z0-9+/=]{4,}/gi, `$1${REDACTED}`)
    .replace(JWT_RE, REDACTED)
    .replace(FORM_SECRET_RE, `$1$2${REDACTED}`)
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers || {})) {
    if (SENSITIVE_HEADER_RE.test(k.trim())) {
      if (k.toLowerCase() === 'authorization' && /^(Bearer|Basic)\s+/i.test(v)) {
        const scheme = v.split(/\s+/)[0]
        out[k] = `${scheme} ${REDACTED}`
      } else {
        out[k] = REDACTED
      }
    } else {
      out[k] = v
    }
  }
  return out
}

export function redactUrl(url: string): string {
  if (!url) return url
  try {
    const u = new URL(url)
    let changed = false
    for (const key of Array.from(u.searchParams.keys())) {
      if (SENSITIVE_PARAM_RE.test(key)) {
        u.searchParams.set(key, REDACTED)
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
    return changed ? u.toString() : url
  } catch {
    return url
      .replace(/(:\/\/)([^/@\s]+)(@)/g, (_m, p1: string, userinfo: string, p3: string) => {
        const sep = userinfo.indexOf(':')
        if (sep >= 0) {
          const user = userinfo.slice(0, sep)
          const pass = userinfo.slice(sep + 1)
          return pass ? `${p1}${user}:${REDACTED}${p3}` : `${p1}${REDACTED}:${p3}`
        }
        return `${p1}${REDACTED}${p3}`
      })
      .replace(
        /([?&](?:api[_-]?key|token|access[_-]?token|refresh[_-]?token|auth|secret|password|passwd|key|sig|signature|client[_-]?secret|session[_-]?id)=)([^&#]+)/gi,
        `$1${REDACTED}`
      )
  }
}

function redactJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactTextSecrets(value)
  if (typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, seen))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_JSON_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'number')) {
      out[k] = REDACTED
    } else {
      out[k] = redactJsonValue(v, seen)
    }
  }
  return out
}

export function redactBody(body: string, maxChars = 6000): string {
  if (!body) return ''
  let text = body
  try {
    const parsed = JSON.parse(body)
    text = JSON.stringify(redactJsonValue(parsed), null, 2)
  } catch {
    text = redactTextSecrets(body)
  }
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
  }
  return text
}

export function redactHistoryEntry(entry: HistoryEntry): HistoryEntry {
  const { bodyBase64: _stripBin, ...restResp } = entry.response
  const safeRedirects = (entry.response.redirects || []).map((hop) => ({
    status: hop.status,
    from: redactUrl(hop.from),
    to: redactUrl(hop.to)
  }))
  const safeAssertions = (entry.response.assertions || []).map((a) => ({
    rule: a.rule,
    passed: a.passed,
    actual: redactTextSecrets(a.actual)
  }))
  let safeCaptured: Record<string, string> | undefined
  if (entry.response.capturedVars) {
    safeCaptured = {}
    for (const [k, v] of Object.entries(entry.response.capturedVars)) {
      safeCaptured[k] = SENSITIVE_JSON_KEY_RE.test(k) ? REDACTED : redactTextSecrets(v)
    }
  }

  return {
    ...entry,
    url: redactUrl(entry.url),
    resolvedUrl: redactUrl(entry.resolvedUrl),
    requestHeaders: redactHeaders(entry.requestHeaders),
    requestBody: redactBody(entry.requestBody, 16000),
    response: {
      ...restResp,
      url: redactUrl(entry.response.url),
      headers: redactHeaders(entry.response.headers),
      body: redactBody(entry.response.body, 32000),
      redirects: safeRedirects,
      assertions: safeAssertions,
      ...(safeCaptured ? { capturedVars: safeCaptured } : {})
    }
  }
}

export function buildAgentBrief(
  goal: AgentHandoffGoal,
  entry: HistoryEntry,
  extraInstruction?: string
): string {
  const safe = redactHistoryEntry(entry)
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
    const cleanNote = redactTextSecrets(
      extraInstruction
        .trim()
        .replace(/https?:\/\/[^\s`"')>]+/gi, (u) => redactUrl(u))
    )
    const clipped =
      cleanNote.length > 2400
        ? `${cleanNote.slice(0, 2400)}\n... [truncated ${cleanNote.length - 2400} chars]`
        : cleanNote
    lines.push('', `Additional user note: ${clipped}`)
  }

  lines.push(
    '',
    '## Request (secrets redacted)',
    `- **Method:** \`${safe.method}\``,
    `- **URL:** \`${safe.resolvedUrl}\``,
    `- **Environment:** \`${safe.envName || 'default'}\``
  )

  const reqHdrEntries = Object.entries(safe.requestHeaders)
  if (reqHdrEntries.length > 0) {
    lines.push('- **Headers:**')
    for (const [k, v] of reqHdrEntries) {
      lines.push(`  - \`${k}: ${v}\``)
    }
  }

  if (safe.requestBody.trim()) {
    lines.push('', '```json', redactBody(safe.requestBody, 3500), '```')
  }

  lines.push(
    '',
    '## Response (secrets redacted)',
    `- **Status:** \`${r.status} ${r.statusText}\`${r.error ? ` (Error: ${r.error})` : ''}`,
    `- **Timing:** total \`${r.timing.totalMs}ms\` (DNS ${r.timing.dnsMs}ms, TCP ${r.timing.tcpMs}ms, TLS ${r.timing.tlsMs}ms, TTFB ${r.timing.ttfbMs}ms, DL ${r.timing.downloadMs}ms)`,
    `- **Size:** \`${r.sizeBytes} bytes\` | **Content-Type:** \`${r.contentType || 'unknown'}\``
  )

  if (r.assertions.length > 0) {
    lines.push('- **Assertions:**')
    for (const a of r.assertions) {
      lines.push(`  - [${a.passed ? 'PASS' : 'FAIL'}] \`${a.rule}\` (actual: ${a.actual})`)
    }
  }

  if (r.body.trim()) {
    lines.push('', '```json', redactBody(r.body, 5000), '```')
  }

  return lines.join('\n')
}
