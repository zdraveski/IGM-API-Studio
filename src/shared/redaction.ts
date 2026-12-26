import type { AgentHandoffGoal, HistoryEntry } from './types'

const SENSITIVE_HEADER_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|x-secret|x-signature|token|secret)$/i

const SENSITIVE_PARAM_RE =
  /^(api[_-]?key|token|access[_-]?token|refresh[_-]?token|auth|secret|password|passwd|key|sig|signature|client[_-]?secret)$/i

const SENSITIVE_JSON_KEY_RE =
  /(^token$|[_-]token$|password|passwd|secret|api[_-]?key|private[_-]?key|bearer|jwt)/i

const REDACTED = '[REDACTED]'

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
    }
    return changed ? u.toString() : url
  } catch {
    return url.replace(
      /([?&](?:api[_-]?key|token|access[_-]?token|secret|password|key)=)([^&]+)/gi,
      `$1${REDACTED}`
    )
  }
}

function redactJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_JSON_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'number')) {
        out[k] = REDACTED
      } else {
        out[k] = redactJsonValue(v, depth + 1)
      }
    }
    return out
  }
  return value
}

export function redactBody(body: string, maxChars = 6000): string {
  if (!body) return ''
  let text = body
  try {
    const parsed = JSON.parse(body)
    text = JSON.stringify(redactJsonValue(parsed), null, 2)
  } catch {
    // Redact obvious Bearer/JWT tokens inside plain text
    text = body.replace(
      /\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,
      `$1${REDACTED}`
    )
  }
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
  }
  return text
}

export function redactHistoryEntry(entry: HistoryEntry): HistoryEntry {
  const { bodyBase64: _stripBin, ...restResp } = entry.response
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
      body: redactBody(entry.response.body, 32000)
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
    lines.push('', `Additional user note: ${extraInstruction.trim()}`)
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
