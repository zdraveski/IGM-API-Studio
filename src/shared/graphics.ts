import { createIcon, type IconName } from './icons'
import { renderHighlightedJson } from './json-highlight'
import { copyText, showToast } from './styles'
import type { BenchmarkResult, TimingBreakdown, TlsCertInfo } from './types'

const SVG_NS = 'http://www.w3.org/2000/svg'

export type HttpTimingBreakdown = TimingBreakdown
export type EnvTone = 'prod' | 'staging' | 'dev' | 'default'
export type EmptyGraphicKind = 'workspace' | 'response' | 'history' | 'streams' | 'proxy' | 'schema'
export type ProtocolDiagramKind = 'http-auth' | 'graphql' | 'grpc' | 'mcp' | 'proxy' | 'security'

export type BenchmarkVisualData = BenchmarkResult & {
  latenciesMs?: number[]
  samples?: number[]
}

export interface HttpStatusExplanation {
  title: string
  detail: string
  hint: string
  severity: '2xx' | '3xx' | '4xx' | '5xx'
}

export interface JwtAnatomyData {
  header: Record<string, unknown>
  payload: Record<string, unknown>
  signature?: string
  expired?: boolean
  expiresInSec?: number
  alg?: string
}

let svgUidCounter = 0
function nextSvgId(prefix: string): string {
  svgUidCounter += 1
  return `as-gfx-${prefix}-${svgUidCounter}`
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v))
    }
  }
  return el
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function finiteNonNeg(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0
}

function formatMsCompact(ms: number): string {
  if (!Number.isFinite(ms)) return '0ms'
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  return `${Math.round(ms)}ms`
}

function formatDurationShort(seconds: number): string {
  if (!Number.isFinite(seconds)) return '0s'
  const abs = Math.abs(Math.round(seconds))
  if (abs < 60) return `${abs}s`
  if (abs < 3600) return `${Math.round(abs / 60)}m`
  if (abs < 86400) return `${Math.round(abs / 3600)}h`
  return `${Math.round(abs / 86400)}d`
}

function formatShortDate(raw?: string): string {
  if (!raw) return '—'
  const ts = Date.parse(raw)
  if (!Number.isFinite(ts)) return raw.slice(0, 12)
  try {
    return new Date(ts).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    })
  } catch {
    return new Date(ts).toISOString().slice(0, 10)
  }
}

/**
 * Classifies an environment name into a semantic tone for safety badges and dots.
 */
export function classifyEnvTone(envName: string): EnvTone {
  const clean = (envName || '').trim()
  if (!clean) return 'default'
  if (/(^|[-_.\s])(prod|production|live)($|[-_.\s])/i.test(clean)) return 'prod'
  if (/(stage|staging|uat|preprod)/i.test(clean)) return 'staging'
  if (/(dev|local|demo|test|sandbox)/i.test(clean)) return 'dev'
  return 'default'
}

/**
 * Renders a crisp 8px semantic environment indicator dot with accessible title.
 */
export function createEnvDot(envName: string): HTMLSpanElement {
  const tone = classifyEnvTone(envName)
  const dot = document.createElement('span')
  dot.className = `env-dot env-dot-${tone}`
  dot.setAttribute('aria-hidden', 'true')
  const toneLabel =
    tone === 'prod'
      ? 'Production'
      : tone === 'staging'
        ? 'Staging'
        : tone === 'dev'
          ? 'Development'
          : 'Default'
  dot.title = envName ? `${envName} (${toneLabel})` : toneLabel
  return dot
}

const HTTP_STATUS_MAP: Record<number, HttpStatusExplanation> = {
  0: {
    title: 'Connection Failed',
    detail: 'No HTTP response was received from the target host.',
    hint: 'Check the URL hostname/port, local server status, TLS certificates, or proxy settings.',
    severity: '5xx'
  },
  200: {
    title: 'OK',
    detail: 'The request succeeded and the server returned the expected payload.',
    hint: 'Pin this response as a Golden Snapshot to guard against future contract regressions.',
    severity: '2xx'
  },
  201: {
    title: 'Created',
    detail: 'The request succeeded and created a new server-side resource.',
    hint: 'Use # @set id = $.id to capture the created resource ID for chained follow-up calls.',
    severity: '2xx'
  },
  202: {
    title: 'Accepted',
    detail: 'The request was accepted for asynchronous processing, not yet completed.',
    hint: 'Poll the returned status URL or use # @sleep + # @retry to check completion.',
    severity: '2xx'
  },
  204: {
    title: 'No Content',
    detail: 'The request succeeded and intentionally returned an empty response body.',
    hint: 'Inspect response headers (ETag, Location, RateLimit) rather than body content.',
    severity: '2xx'
  },
  301: {
    title: 'Moved Permanently',
    detail: 'The target resource has permanently moved to the URI in the Location header.',
    hint: 'Update your .http URL or inspect the Redirects tab to verify the final destination.',
    severity: '3xx'
  },
  302: {
    title: 'Found',
    detail: 'The resource temporarily resides at a different URI specified in Location.',
    hint: 'Inspect the Redirects tab; auth headers are not forwarded across origins.',
    severity: '3xx'
  },
  304: {
    title: 'Not Modified',
    detail: 'The resource has not changed since the conditional ETag or Last-Modified check.',
    hint: 'Remove If-None-Match / If-Modified-Since headers if you need a fresh full body.',
    severity: '3xx'
  },
  307: {
    title: 'Temporary Redirect',
    detail: 'Temporarily redirected while strictly preserving the original HTTP method and body.',
    hint: 'Review the Redirects tab to confirm the downstream endpoint URL.',
    severity: '3xx'
  },
  308: {
    title: 'Permanent Redirect',
    detail: 'Permanently redirected while preserving the original HTTP method and payload.',
    hint: 'Update the request URL in your .http file to avoid an extra round-trip.',
    severity: '3xx'
  },
  400: {
    title: 'Bad Request',
    detail: 'The server could not process the request due to malformed syntax or invalid input.',
    hint: 'Verify JSON syntax, Content-Type header, query params, and required schema fields.',
    severity: '4xx'
  },
  401: {
    title: 'Unauthorized',
    detail: 'Valid authentication credentials are missing, expired, or rejected.',
    hint: 'Check the Auth tab, refresh your OAuth 2.0 token, or verify {{API_TOKEN}} in the active env.',
    severity: '4xx'
  },
  403: {
    title: 'Forbidden',
    detail: 'Credentials were recognized, but the caller lacks permission for this resource.',
    hint: 'Inspect JWT scopes/roles in the Auth tab or confirm you are targeting the right environment.',
    severity: '4xx'
  },
  404: {
    title: 'Not Found',
    detail: 'The server could not find a route or entity matching the requested URL.',
    hint: 'Double-check # @path parameters, base URL path prefix, and HTTP method.',
    severity: '4xx'
  },
  405: {
    title: 'Method Not Allowed',
    detail: 'The route exists, but does not accept this HTTP verb.',
    hint: 'Check the Allow response header to see which HTTP methods this endpoint supports.',
    severity: '4xx'
  },
  408: {
    title: 'Request Timeout',
    detail: 'The server closed the connection while waiting for the complete request.',
    hint: 'Retry the call or increase defaultTimeoutMs in API Studio settings.',
    severity: '4xx'
  },
  409: {
    title: 'Conflict',
    detail: 'The request conflicts with the current state of the target resource (e.g. duplicate key or stale version).',
    hint: 'Use {{$uuid}} for idempotency keys or fetch the latest ETag/version before updating.',
    severity: '4xx'
  },
  413: {
    title: 'Payload Too Large',
    detail: 'The request body exceeds the maximum size permitted by the server or gateway.',
    hint: 'Reduce payload size, paginate batch items, or check reverse-proxy body size limits.',
    severity: '4xx'
  },
  415: {
    title: 'Unsupported Media Type',
    detail: 'The server refused the request payload format.',
    hint: 'Ensure the Content-Type header matches the body format (e.g. application/json).',
    severity: '4xx'
  },
  422: {
    title: 'Unprocessable Content',
    detail: 'The payload parsed cleanly, but failed semantic or field validation rules.',
    hint: 'Inspect the response JSON error details for the exact invalid field paths.',
    severity: '4xx'
  },
  429: {
    title: 'Too Many Requests',
    detail: 'Rate limit exceeded for the current client, token, or IP address.',
    hint: 'Check Retry-After / X-RateLimit-Reset headers and add # @sleep or # @retry backoff.',
    severity: '4xx'
  },
  500: {
    title: 'Internal Server Error',
    detail: 'The server encountered an unhandled error while fulfilling the request.',
    hint: 'Use "Debug with Agent" to share the redacted request/response trace and locate the handler bug.',
    severity: '5xx'
  },
  502: {
    title: 'Bad Gateway',
    detail: 'A proxy or gateway received an invalid response from the upstream service.',
    hint: 'Verify the upstream server is running and check gateway/ingress logs.',
    severity: '5xx'
  },
  503: {
    title: 'Service Unavailable',
    detail: 'The server is temporarily overloaded, starting up, or under maintenance.',
    hint: 'Check Retry-After header and configure # @retry 3 1000ms for transient recovery.',
    severity: '5xx'
  },
  504: {
    title: 'Gateway Timeout',
    detail: 'An upstream service did not respond to the gateway before its deadline.',
    hint: 'Inspect the Timing waterfall to see TTFB and check downstream database or RPC latency.',
    severity: '5xx'
  }
}

/**
 * Explains an HTTP status code with human-readable title, detail, recovery hint, and severity.
 */
export function explainHttpStatus(status: number): HttpStatusExplanation {
  const exact = HTTP_STATUS_MAP[status]
  if (exact) return exact
  if (status >= 200 && status < 300) {
    return {
      title: `Success (${status})`,
      detail: 'The request was successfully received, understood, and accepted.',
      hint: 'Verify response payload fields and assertions in the Tests tab.',
      severity: '2xx'
    }
  }
  if (status >= 300 && status < 400) {
    return {
      title: `Redirection (${status})`,
      detail: 'Further action or redirection is required to complete the request.',
      hint: 'Check the Location header and Redirects tab for the resolved hop chain.',
      severity: '3xx'
    }
  }
  if (status >= 400 && status < 500) {
    return {
      title: `Client Error (${status})`,
      detail: 'The server rejected the request due to a client-side parameter, auth, or state issue.',
      hint: 'Inspect Sent Wire headers, request body, and server error details.',
      severity: '4xx'
    }
  }
  return {
    title: status >= 500 ? `Server Error (${status})` : `Status (${status})`,
    detail: 'The server failed to fulfill an apparently valid request.',
    hint: 'Check server logs, retry with backoff, or launch "Debug with Agent".',
    severity: '5xx'
  }
}

/**
 * Compact 48x10px stacked horizontal SVG timing breakdown bar (DNS, TCP, TLS, TTFB, Download).
 */
export function createTimingMiniBar(timing: HttpTimingBreakdown): SVGSVGElement {
  const svg = svgEl('svg', {
    viewBox: '0 0 48 10',
    width: 48,
    height: 10,
    'aria-hidden': 'true',
    focusable: 'false',
    class: 'as-icon timing-mini-bar'
  })

  const clipId = nextSvgId('tmb')
  const defs = svgEl('defs')
  const clip = svgEl('clipPath', { id: clipId })
  clip.append(svgEl('rect', { x: 0, y: 1, width: 48, height: 8, rx: 4 }))
  defs.append(clip)
  svg.append(defs)

  const g = svgEl('g', { 'clip-path': `url(#${clipId})` })
  g.append(svgEl('rect', { x: 0, y: 1, width: 48, height: 8, fill: 'var(--as-muted)' }))

  const rawSegments: Array<{ ms: number; color: string }> = [
    { ms: finiteNonNeg(timing.dnsMs ?? 0), color: 'var(--as-info)' },
    { ms: finiteNonNeg(timing.tcpMs ?? 0), color: 'var(--as-primary)' },
    { ms: finiteNonNeg(timing.tlsMs ?? 0), color: 'var(--as-violet)' },
    { ms: finiteNonNeg(timing.ttfbMs ?? 0), color: 'var(--as-ok)' },
    { ms: finiteNonNeg(timing.downloadMs ?? 0), color: 'var(--as-warn)' }
  ]

  const sumPositive = rawSegments.reduce((acc, s) => acc + s.ms, 0)
  const denom = Math.max(1, sumPositive, finiteNonNeg(timing.totalMs ?? 0))

  // Guarantee positive segments stay visible (>= 2px) while preserving exact 48px width
  const positiveCount = rawSegments.filter((s) => s.ms > 0).length
  if (positiveCount > 0) {
    const rawWidths = rawSegments.map((s) => (s.ms > 0 ? Math.max(2, (s.ms / denom) * 48) : 0))
    const totalW = rawWidths.reduce((a, b) => a + b, 0)
    const scale = totalW > 48 ? 48 / totalW : 1
    let x = 0
    for (let i = 0; i < rawSegments.length; i++) {
      const w = rawWidths[i] * scale
      if (w <= 0) continue
      g.append(
        svgEl('rect', {
          x: x.toFixed(2),
          y: 1,
          width: Math.max(1, w).toFixed(2),
          height: 8,
          fill: rawSegments[i].color
        })
      )
      x += w
    }
  }

  svg.append(g)
  return svg
}

/**
 * Visual TLS certificate validity gauge (`Issued ──●──── Expires · Nd left`) + protocol/cipher badges.
 */
export function createTlsTimelineBar(tls: TlsCertInfo): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'tls-timeline'

  const days = Number.isFinite(tls.daysRemaining) ? Math.round(tls.daysRemaining) : 0
  const expired = days <= 0
  const expiringSoon = !expired && days <= 30
  const toneClass = expired ? 'is-err' : expiringSoon ? 'is-warn' : 'is-ok'

  const top = document.createElement('div')
  top.className = 'row wrap'

  const protoBadge = document.createElement('span')
  protoBadge.className = 'badge m-PUT'
  protoBadge.append(createIcon('lock', 11))
  const protoTxt = document.createElement('span')
  protoTxt.textContent = tls.protocol || 'TLS'
  protoBadge.append(protoTxt)
  top.append(protoBadge)

  if (tls.cipher) {
    const cipherSpan = document.createElement('span')
    cipherSpan.className = 'mono muted truncate'
    cipherSpan.style.fontSize = '0.75rem'
    cipherSpan.title = tls.cipher
    cipherSpan.textContent = tls.cipher
    top.append(cipherSpan)
  }

  const daysBadge = document.createElement('span')
  daysBadge.className = `badge ${expired ? 'st-5xx' : expiringSoon ? 'st-4xx' : 'st-2xx'}`
  daysBadge.style.marginInlineStart = 'auto'
  daysBadge.append(createIcon(expired ? 'xCircle' : expiringSoon ? 'alertTriangle' : 'shieldCheck', 11))
  const daysTxt = document.createElement('span')
  daysTxt.textContent = expired ? `Expired ${Math.abs(days)}d ago` : `${days}d left`
  daysBadge.append(daysTxt)
  top.append(daysBadge)
  wrap.append(top)

  // Compute progress along certificate validity window
  let pct = 50
  const fromMs = tls.validFrom ? Date.parse(tls.validFrom) : Number.NaN
  const toMs = tls.validTo ? Date.parse(tls.validTo) : Number.NaN
  if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs) {
    pct = clamp(((Date.now() - fromMs) / (toMs - fromMs)) * 100, 2, 100)
  } else if (expired) {
    pct = 100
  } else {
    // Estimate assuming standard 90-day or 365-day cert when validFrom is omitted
    const windowDays = days > 90 ? 365 : 90
    pct = clamp(((windowDays - days) / windowDays) * 100, 4, 98)
  }

  const track = document.createElement('div')
  track.className = 'tls-bar-track'
  track.setAttribute('role', 'img')
  track.setAttribute(
    'aria-label',
    expired
      ? `TLS certificate expired ${Math.abs(days)} days ago`
      : `TLS certificate valid with ${days} days remaining`
  )

  const fill = document.createElement('div')
  fill.className = `tls-bar-fill ${toneClass}`
  fill.style.inlineSize = `${pct.toFixed(1)}%`

  const marker = document.createElement('div')
  marker.className = `tls-bar-marker ${toneClass}`
  marker.style.insetInlineStart = `${clamp(pct, 2, 98).toFixed(1)}%`

  track.append(fill, marker)
  wrap.append(track)

  const foot = document.createElement('div')
  foot.className = 'row wrap tls-timeline-foot'

  const issuedEl = document.createElement('span')
  issuedEl.className = 'mono muted'
  issuedEl.textContent = `Issued ${formatShortDate(tls.validFrom)}`

  const authEl = document.createElement('span')
  authEl.className = 'muted'
  authEl.style.marginInline = 'auto'
  authEl.textContent =
    tls.authorized === false ? 'Unverified / Self-signed' : 'Trusted chain'

  const expEl = document.createElement('span')
  expEl.className = 'mono muted'
  expEl.textContent = `Expires ${formatShortDate(tls.validTo)}`

  foot.append(issuedEl, authEl, expEl)
  wrap.append(foot)

  return wrap
}

interface InternalBin {
  minMs: number
  maxMs: number
  count: number
}

function deriveHistogramBins(result: BenchmarkVisualData): InternalBin[] {
  const rawSamples =
    Array.isArray(result.latenciesMs) && result.latenciesMs.length > 0
      ? result.latenciesMs
      : Array.isArray(result.samples) && result.samples.length > 0
        ? result.samples
        : null

  if (rawSamples) {
    const clean = rawSamples.filter((n) => Number.isFinite(n) && n >= 0)
    if (clean.length > 0) {
      const min = Math.min(...clean)
      const max = Math.max(...clean)
      const binCount = clamp(Math.round(Math.sqrt(clean.length)) + 2, 6, 12)
      if (max <= min) {
        return [{ minMs: min, maxMs: min + 1, count: clean.length }]
      }
      const step = (max - min) / binCount
      const bins: InternalBin[] = Array.from({ length: binCount }, (_, i) => ({
        minMs: min + i * step,
        maxMs: min + (i + 1) * step,
        count: 0
      }))
      for (const v of clean) {
        const idx = Math.min(binCount - 1, Math.floor((v - min) / step))
        bins[idx].count += 1
      }
      return bins
    }
  }

  if (Array.isArray(result.histogram) && result.histogram.length > 0) {
    return result.histogram.map((b) => {
      const minMs = finiteNonNeg(b.minMs)
      const maxMs = Math.max(finiteNonNeg(b.maxMs), minMs + 0.1)
      return {
        minMs,
        maxMs,
        count: finiteNonNeg(b.count)
      }
    })
  }

  // Synthesize a clean 8-bin profile from quantiles when only summary stats are available
  const min = finiteNonNeg(result.minMs)
  const max = Math.max(
    min + 1,
    finiteNonNeg(result.maxMs) || finiteNonNeg(result.p99Ms) || finiteNonNeg(result.avgMs) || 1
  )
  const total = Math.max(1, finiteNonNeg(result.totalRequests) || 1)
  const p50 = clamp(
    finiteNonNeg(result.p50Ms) || finiteNonNeg(result.avgMs) || (min + max) / 2,
    min,
    max
  )
  const p95 = clamp(finiteNonNeg(result.p95Ms) || max, p50, max)
  const binCount = 8
  const step = (max - min) / binCount
  const sigma = Math.max(step, (p95 - min) / 2.2)
  const weights: number[] = []
  for (let i = 0; i < binCount; i++) {
    const mid = min + (i + 0.5) * step
    const z = (mid - p50) / sigma
    weights.push(Math.exp(-0.5 * z * z) + 0.08)
  }
  const wSum = weights.reduce((a, b) => a + b, 0)
  return weights.map((w, i) => ({
    minMs: min + i * step,
    maxMs: min + (i + 1) * step,
    count: Math.max(0, Math.round((w / wSum) * total))
  }))
}

/**
 * Pure inline-SVG Benchmark analytics card:
 * 1. Latency Distribution Histogram (with P50/P95/P99 vertical dashed pins)
 * 2. Run-by-Run Sparkline (or quantile latency curve)
 * 3. Status Code Stacked Breakdown Bar + optional Baseline Delta Badges
 */
export function createBenchmarkVisuals(
  result: BenchmarkVisualData,
  baseline?: BenchmarkVisualData
): HTMLDivElement {
  const card = document.createElement('div')
  card.className = 'bench-visuals stack-sm'

  // Optional baseline delta strip
  if (baseline) {
    const deltaRow = document.createElement('div')
    deltaRow.className = 'row wrap'
    const addDeltaBadge = (
      label: string,
      cur: number,
      base: number,
      higherIsBetter = false
    ) => {
      if (!Number.isFinite(base) || base <= 0 || !Number.isFinite(cur)) return
      const pct = Math.round(((cur - base) / base) * 100)
      const improved = higherIsBetter ? pct > 0 : pct < 0
      const neutral = Math.abs(pct) < 2
      const b = document.createElement('span')
      b.className = `badge ${neutral ? 'm-HEAD' : improved ? 'st-2xx' : 'st-4xx'}`
      if (!neutral) b.append(createIcon(improved ? 'checkCircle' : 'alertTriangle', 11))
      const sign = pct > 0 ? '+' : ''
      const word = higherIsBetter
        ? pct > 0
          ? 'higher'
          : 'lower'
        : pct < 0
          ? 'faster'
          : 'slower'
      const span = document.createElement('span')
      span.textContent = neutral ? `${label} ~0%` : `${label} ${sign}${pct}% ${word}`
      b.append(span)
      deltaRow.append(b)
    }
    addDeltaBadge('P50', result.p50Ms, baseline.p50Ms, false)
    addDeltaBadge('P95', result.p95Ms, baseline.p95Ms, false)
    addDeltaBadge('RPS', result.rps, baseline.rps, true)
    if (deltaRow.childElementCount > 0) card.append(deltaRow)
  }

  // 1. Latency Distribution Histogram SVG (viewBox="0 0 360 110")
  const bins = deriveHistogramBins(result)
  const safeMinMs = finiteNonNeg(result.minMs)
  const safeMaxMs = finiteNonNeg(result.maxMs)
  const safeP50Ms = finiteNonNeg(result.p50Ms)
  const safeP95Ms = finiteNonNeg(result.p95Ms)
  const safeP99Ms = finiteNonNeg(result.p99Ms)
  const safeAvgMs = finiteNonNeg(result.avgMs)
  const maxCount = Math.max(1, ...bins.map((b) => finiteNonNeg(b.count)))
  const domainMin = Math.min(safeMinMs, finiteNonNeg(bins[0]?.minMs ?? 0))
  const domainMax = Math.max(
    domainMin + 1,
    safeMaxMs,
    safeP99Ms,
    finiteNonNeg(bins[bins.length - 1]?.maxMs ?? 1)
  )

  const histSvg = svgEl('svg', {
    viewBox: '0 0 360 110',
    class: 'bench-chart-svg',
    role: 'img',
    'aria-label': `Latency histogram: min ${formatMsCompact(result.minMs)}, P50 ${formatMsCompact(result.p50Ms)}, P95 ${formatMsCompact(result.p95Ms)}, P99 ${formatMsCompact(result.p99Ms)}, max ${formatMsCompact(result.maxMs)}`
  })

  const plotL = 12
  const plotR = 348
  const plotT = 22
  const plotB = 90
  const plotW = plotR - plotL
  const plotH = plotB - plotT

  // Subtle horizontal guides
  for (const frac of [0, 0.5, 1]) {
    const y = plotB - frac * plotH
    histSvg.append(
      svgEl('line', {
        x1: plotL,
        y1: y.toFixed(1),
        x2: plotR,
        y2: y.toFixed(1),
        stroke: 'var(--as-border)',
        'stroke-width': frac === 0 ? '1' : '0.75',
        'stroke-dasharray': frac === 0 ? 'none' : '2 3'
      })
    )
  }

  // Bars
  const slotW = plotW / Math.max(1, bins.length)
  const gap = Math.min(4, slotW * 0.18)
  const barW = Math.max(3, slotW - gap)
  bins.forEach((b, idx) => {
    const h = b.count > 0 ? Math.max(3, (b.count / maxCount) * (plotH - 2)) : 0
    const x = plotL + idx * slotW + gap / 2
    const y = plotB - h
    if (h > 0) {
      const rect = svgEl('rect', {
        x: x.toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: h.toFixed(1),
        rx: 2,
        fill: 'var(--as-primary)',
        'fill-opacity': '0.72'
      })
      const t = svgEl('title')
      t.textContent = `${formatMsCompact(b.minMs)}–${formatMsCompact(b.maxMs)}: ${b.count} req`
      rect.append(t)
      histSvg.append(rect)
    }
  })

  // Vertical dashed P50 / P95 / P99 pins with non-overlapping labels
  const toX = (val: number) =>
    plotL + clamp((val - domainMin) / (domainMax - domainMin), 0, 1) * plotW
  const pins: Array<{ label: string; ms: number; color: string }> = [
    { label: 'P50', ms: result.p50Ms, color: 'var(--as-ok)' },
    { label: 'P95', ms: result.p95Ms, color: 'var(--as-warn)' },
    { label: 'P99', ms: result.p99Ms, color: 'var(--as-err)' }
  ]

  let lastLabelX = -100
  for (const pin of pins) {
    if (!Number.isFinite(pin.ms)) continue
    const x = toX(pin.ms)
    histSvg.append(
      svgEl('line', {
        x1: x.toFixed(1),
        y1: plotT - 4,
        x2: x.toFixed(1),
        y2: plotB,
        stroke: pin.color,
        'stroke-width': '1.5',
        'stroke-dasharray': '3 2'
      })
    )
    const labelX = clamp(Math.max(x, lastLabelX + 46), plotL + 18, plotR - 18)
    lastLabelX = labelX
    const lbl = svgEl('text', {
      x: labelX.toFixed(1),
      y: 12,
      'text-anchor': 'middle',
      fill: pin.color,
      'font-family': 'var(--as-mono)',
      'font-size': '9',
      'font-weight': '700'
    })
    lbl.textContent = `${pin.label} ${formatMsCompact(pin.ms)}`
    histSvg.append(lbl)
  }

  // X-axis range ticks
  const axisTicks: Array<{ x: number; anchor: string; text: string }> = [
    { x: plotL, anchor: 'start', text: formatMsCompact(domainMin) },
    { x: (plotL + plotR) / 2, anchor: 'middle', text: `avg ${formatMsCompact(result.avgMs)}` },
    { x: plotR, anchor: 'end', text: formatMsCompact(domainMax) }
  ]
  for (const tk of axisTicks) {
    const tEl = svgEl('text', {
      x: tk.x.toFixed(1),
      y: 104,
      'text-anchor': tk.anchor,
      fill: 'var(--as-muted-fg)',
      'font-family': 'var(--as-mono)',
      'font-size': '9'
    })
    tEl.textContent = tk.text
    histSvg.append(tEl)
  }

  card.append(histSvg)

  // 2. Run-by-Run Sparkline SVG (viewBox="0 0 360 46")
  const rawSamplesInput =
    Array.isArray(result.latenciesMs) && result.latenciesMs.length > 0
      ? result.latenciesMs
      : Array.isArray(result.samples) && result.samples.length > 0
        ? result.samples
        : null
  const cleanSamples = rawSamplesInput
    ? rawSamplesInput.filter((v) => Number.isFinite(v) && v >= 0)
    : null
  const rawSeries = cleanSamples && cleanSamples.length >= 2 ? cleanSamples : null

  const series = rawSeries
    ? rawSeries.slice(0, 120)
    : [
        safeMinMs,
        (safeMinMs + safeP50Ms) / 2,
        safeP50Ms,
        safeAvgMs,
        (safeP50Ms + safeP95Ms) / 2,
        safeP95Ms,
        safeP99Ms,
        safeMaxMs
      ]

  const sparkSvg = svgEl('svg', {
    viewBox: '0 0 360 46',
    class: 'bench-chart-svg',
    role: 'img',
    'aria-label': rawSeries
      ? `Run-by-run latency sparkline across ${rawSeries.length} requests`
      : 'Latency quantile curve from min to max'
  })

  const sL = 12
  const sR = 348
  const sT = 6
  const sB = 34
  const sW = sR - sL
  const sH = sB - sT
  const sMin = Math.min(...series)
  const sMax = Math.max(sMin + 1, ...series)

  // P50 horizontal reference
  const p50Y = sB - clamp((safeP50Ms - sMin) / (sMax - sMin), 0, 1) * sH
  sparkSvg.append(
    svgEl('line', {
      x1: sL,
      y1: p50Y.toFixed(1),
      x2: sR,
      y2: p50Y.toFixed(1),
      stroke: 'var(--as-ok)',
      'stroke-width': '1',
      'stroke-dasharray': '2 3',
      'stroke-opacity': '0.7'
    })
  )

  const pts = series.map((v, idx) => {
    const x = sL + (series.length > 1 ? (idx / (series.length - 1)) * sW : 0)
    const y = sB - clamp((v - sMin) / (sMax - sMin), 0, 1) * sH
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })

  sparkSvg.append(
    svgEl('polygon', {
      points: `${sL},${sB} ${pts.join(' ')} ${sR},${sB}`,
      fill: 'var(--as-primary)',
      'fill-opacity': '0.14'
    })
  )
  sparkSvg.append(
    svgEl('polyline', {
      points: pts.join(' '),
      fill: 'none',
      stroke: 'var(--as-primary)',
      'stroke-width': '1.6',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    })
  )

  const sparkCaption = svgEl('text', {
    x: sL,
    y: 44,
    fill: 'var(--as-muted-fg)',
    'font-family': 'var(--as-mono)',
    'font-size': '8.5'
  })
  sparkCaption.textContent = rawSeries
    ? `Run-by-run latency (${rawSeries.length} runs)`
    : 'Latency profile (min → P50 → P95 → P99 → max)'
  sparkSvg.append(sparkCaption)

  card.append(sparkSvg)

  // 3. Status Code Stacked Breakdown Bar
  const buckets: Array<{ key: string; count: number; cls: string; color: string }> = [
    { key: '2xx', count: 0, cls: 'st-2xx', color: 'var(--as-ok)' },
    { key: '3xx', count: 0, cls: 'st-3xx', color: 'var(--as-info)' },
    { key: '4xx', count: 0, cls: 'st-4xx', color: 'var(--as-warn)' },
    { key: '5xx', count: 0, cls: 'st-5xx', color: 'var(--as-err)' },
    { key: 'ERR', count: 0, cls: 'st-err', color: 'var(--as-danger)' }
  ]
  for (const [code, count] of Object.entries(result.statusCounts || {})) {
    const c = finiteNonNeg(count)
    if (c <= 0) continue
    const n = Number(code)
    if (Number.isFinite(n) && n >= 200 && n < 300) buckets[0].count += c
    else if (Number.isFinite(n) && n >= 300 && n < 400) buckets[1].count += c
    else if (Number.isFinite(n) && n >= 400 && n < 500) buckets[2].count += c
    else if (Number.isFinite(n) && n >= 500) buckets[3].count += c
    else buckets[4].count += c
  }
  const activeBuckets = buckets.filter((b) => b.count > 0)
  const totalStatuses = Math.max(
    1,
    activeBuckets.reduce((a, b) => a + b.count, 0)
  )

  if (activeBuckets.length > 0) {
    const bar = document.createElement('div')
    bar.className = 'bench-status-bar'
    bar.setAttribute('role', 'img')
    bar.setAttribute(
      'aria-label',
      `Status breakdown: ${activeBuckets.map((b) => `${b.key} ${b.count}`).join(', ')}`
    )
    for (const b of activeBuckets) {
      const seg = document.createElement('div')
      seg.className = 'bench-status-seg'
      seg.style.inlineSize = `${(b.count / totalStatuses) * 100}%`
      seg.style.background = b.color
      seg.title = `${b.key}: ${b.count} (${Math.round((b.count / totalStatuses) * 100)}%)`
      bar.append(seg)
    }

    const legend = document.createElement('div')
    legend.className = 'row wrap'
    for (const b of activeBuckets) {
      const pill = document.createElement('span')
      pill.className = `badge ${b.cls}`
      pill.textContent = `${b.key}: ${b.count}`
      legend.append(pill)
    }
    card.append(bar, legend)
  }

  return card
}

/**
 * Crisp 46x46px SVG pass-rate ring gauge showing percentage centered in monospace.
 */
export function createPassRateDonut(
  passed: number,
  failed: number,
  skipped = 0
): SVGSVGElement {
  const p = Math.round(finiteNonNeg(passed))
  const f = Math.round(finiteNonNeg(failed))
  const s = Math.round(finiteNonNeg(skipped))
  const total = p + f + s
  const pct = total > 0 ? Math.round((p / total) * 100) : 0

  const svg = svgEl('svg', {
    viewBox: '0 0 46 46',
    width: 46,
    height: 46,
    class: 'as-icon pass-donut',
    role: 'img',
    'aria-label':
      total > 0
        ? `Pass rate ${pct}% (${p} passed, ${f} failed${s > 0 ? `, ${s} skipped` : ''})`
        : 'No test results yet'
  })

  const r = 18
  const circ = 2 * Math.PI * r

  // Background track
  svg.append(
    svgEl('circle', {
      cx: 23,
      cy: 23,
      r,
      fill: 'none',
      stroke: 'var(--as-muted)',
      'stroke-width': 4.5
    })
  )

  if (total > 0) {
    let offset = 0
    const arcs: Array<{ count: number; color: string }> = [
      { count: p, color: 'var(--as-ok)' },
      { count: f, color: 'var(--as-err)' },
      { count: s, color: 'var(--as-warn)' }
    ]
    for (const arc of arcs) {
      if (arc.count <= 0) continue
      const len = (arc.count / total) * circ
      svg.append(
        svgEl('circle', {
          cx: 23,
          cy: 23,
          r,
          fill: 'none',
          stroke: arc.color,
          'stroke-width': 4.5,
          'stroke-dasharray': `${len.toFixed(2)} ${(circ - len).toFixed(2)}`,
          'stroke-dashoffset': (-offset).toFixed(2),
          transform: 'rotate(-90 23 23)'
        })
      )
      offset += len
    }
  }

  const label = svgEl('text', {
    x: 23,
    y: 26,
    'text-anchor': 'middle',
    fill: total === 0 ? 'var(--as-muted-fg)' : f > 0 ? 'var(--as-fg)' : 'var(--as-ok)',
    'font-family': 'var(--as-mono)',
    'font-size': '10.5',
    'font-weight': '700'
  })
  label.textContent = total > 0 ? `${pct}%` : '—'
  svg.append(label)

  return svg
}

const MAX_DAG_NODES = 30

function methodStrokeColor(method: string): string {
  switch (method.toUpperCase()) {
    case 'GET':
      return 'var(--as-ok)'
    case 'POST':
      return 'var(--as-warn)'
    case 'PUT':
      return 'var(--as-info)'
    case 'PATCH':
      return 'var(--as-violet)'
    case 'DELETE':
      return 'var(--as-err)'
    default:
      return 'var(--as-muted-fg)'
  }
}

/**
 * Scrollable inline SVG dependency DAG laying out chained `.http` requests in topological
 * columns with curved arrows and `# @set` variable pill labels. Safely caps >30 nodes.
 */
export function createDependencyDagSvg(
  nodes: Array<{
    id: string
    index: number
    name: string
    method: string
    status?: 'pass' | 'fail' | 'pending'
  }>,
  edges: Array<{ from: number; to: number; vars: string[] }>
): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'dag-wrap'
  wrap.setAttribute('role', 'region')
  wrap.setAttribute('aria-label', 'Request dependency graph')

  if (nodes.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.style.fontSize = '0.75rem'
    empty.textContent = 'No chained requests detected yet.'
    wrap.append(empty)
    return wrap
  }

  const truncated = nodes.length > MAX_DAG_NODES
  const visibleNodes = truncated ? nodes.slice(0, MAX_DAG_NODES) : nodes
  const visibleIndices = new Set(visibleNodes.map((n) => n.index))
  const visibleEdges = edges.filter(
    (e) => visibleIndices.has(e.from) && visibleIndices.has(e.to) && e.from !== e.to
  )

  // Identify back-edges via iterative DFS so cycles stay compact without empty left columns
  const adj = new Map<number, number[]>()
  for (const e of visibleEdges) {
    const list = adj.get(e.from)
    if (list) list.push(e.to)
    else adj.set(e.from, [e.to])
  }
  const visitState = new Map<number, 0 | 1 | 2>()
  const backEdges = new Set<string>()
  const dfsVisit = (start: number) => {
    const stack: Array<{ idx: number; nextEdge: number }> = [{ idx: start, nextEdge: 0 }]
    visitState.set(start, 1)
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const neighbors = adj.get(top.idx) || []
      if (top.nextEdge < neighbors.length) {
        const to = neighbors[top.nextEdge]
        top.nextEdge += 1
        const st = visitState.get(to) ?? 0
        if (st === 1) {
          backEdges.add(`${top.idx}->${to}`)
        } else if (st === 0) {
          visitState.set(to, 1)
          stack.push({ idx: to, nextEdge: 0 })
        }
      } else {
        visitState.set(top.idx, 2)
        stack.pop()
      }
    }
  }
  for (const n of visibleNodes) {
    if ((visitState.get(n.index) ?? 0) === 0) dfsVisit(n.index)
  }
  const acyclicEdges = visibleEdges.filter((e) => !backEdges.has(`${e.from}->${e.to}`))

  // Compute topological columns over acyclic edges and densely remap populated columns to 0..K-1
  const colByIdx = new Map<number, number>()
  for (const n of visibleNodes) colByIdx.set(n.index, 0)
  for (let pass = 0; pass < visibleNodes.length; pass++) {
    let changed = false
    for (const e of acyclicEdges) {
      const fromCol = colByIdx.get(e.from) ?? 0
      const toCol = colByIdx.get(e.to) ?? 0
      const nextCol = Math.min(visibleNodes.length - 1, fromCol + 1)
      if (nextCol > toCol) {
        colByIdx.set(e.to, nextCol)
        changed = true
      }
    }
    if (!changed) break
  }

  const rawColumns = new Map<number, typeof visibleNodes>()
  for (const n of visibleNodes) {
    const c = colByIdx.get(n.index) ?? 0
    const arr = rawColumns.get(c)
    if (arr) arr.push(n)
    else rawColumns.set(c, [n])
  }

  const sortedColKeys = Array.from(rawColumns.keys()).sort((a, b) => a - b)
  const columns = new Map<number, typeof visibleNodes>()
  sortedColKeys.forEach((origCol, denseIdx) => {
    columns.set(denseIdx, rawColumns.get(origCol)!)
  })

  const colCount = Math.max(1, sortedColKeys.length)
  const maxRows = Math.max(1, ...Array.from(columns.values()).map((arr) => arr.length))

  const nodeW = 148
  const nodeH = 42
  const colGap = 76
  const rowGap = 20
  const padX = 14
  const padY = 14

  const svgW = padX * 2 + colCount * nodeW + (colCount - 1) * colGap
  const svgH = padY * 2 + maxRows * nodeH + (maxRows - 1) * rowGap

  const posByIdx = new Map<number, { x: number; y: number }>()
  for (let c = 0; c < colCount; c++) {
    const colNodes = columns.get(c) || []
    const colHeight = colNodes.length * nodeH + Math.max(0, colNodes.length - 1) * rowGap
    const startY = padY + (svgH - padY * 2 - colHeight) / 2
    colNodes.forEach((n, r) => {
      posByIdx.set(n.index, {
        x: padX + c * (nodeW + colGap),
        y: startY + r * (nodeH + rowGap)
      })
    })
  }

  const arrowId = nextSvgId('dag-arrow')
  const svg = svgEl('svg', {
    viewBox: `0 0 ${svgW} ${svgH}`,
    width: svgW,
    height: svgH,
    class: 'dag-svg',
    role: 'img',
    'aria-label': `Dependency graph with ${visibleNodes.length} requests and ${visibleEdges.length} variable links`
  })

  const defs = svgEl('defs')
  const marker = svgEl('marker', {
    id: arrowId,
    viewBox: '0 0 10 10',
    refX: 8.5,
    refY: 5,
    markerWidth: 6,
    markerHeight: 6,
    orient: 'auto-start-reverse'
  })
  marker.append(
    svgEl('path', {
      d: 'M 1 1.5 L 8.5 5 L 1 8.5 z',
      fill: 'var(--as-primary)'
    })
  )
  defs.append(marker)
  svg.append(defs)

  // Draw curved edges first (underneath nodes)
  for (const e of visibleEdges) {
    const p1 = posByIdx.get(e.from)
    const p2 = posByIdx.get(e.to)
    if (!p1 || !p2) continue

    const x1 = p1.x + nodeW
    const y1 = p1.y + nodeH / 2
    const x2 = p2.x
    const y2 = p2.y + nodeH / 2
    const dx = Math.max(28, Math.abs(x2 - x1) * 0.45)

    const d =
      x2 >= x1
        ? `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2 - 2} ${y2}`
        : `M ${x1} ${y1} C ${x1 + 36} ${y1 - 36}, ${x2 - 36} ${y2 - 36}, ${x2 - 2} ${y2}`

    svg.append(
      svgEl('path', {
        d,
        fill: 'none',
        stroke: 'var(--as-primary)',
        'stroke-width': '1.5',
        'stroke-opacity': '0.78',
        'marker-end': `url(#${arrowId})`
      })
    )

    if (e.vars.length > 0) {
      const labelTxt =
        e.vars.length === 1 ? `{{${e.vars[0]}}}` : `{{${e.vars[0]}}} +${e.vars.length - 1}`
      const mx = (x1 + x2) / 2
      const my = (y1 + y2) / 2 - (x2 < x1 ? 26 : 0)
      const pillW = Math.min(92, Math.max(44, labelTxt.length * 5.6 + 12))
      svg.append(
        svgEl('rect', {
          x: (mx - pillW / 2).toFixed(1),
          y: (my - 9).toFixed(1),
          width: pillW.toFixed(1),
          height: 17,
          rx: 8.5,
          fill: 'var(--as-card)',
          stroke: 'var(--as-primary)',
          'stroke-width': '1'
        })
      )
      const txt = svgEl('text', {
        x: mx.toFixed(1),
        y: (my + 3).toFixed(1),
        'text-anchor': 'middle',
        fill: 'var(--as-info)',
        'font-family': 'var(--as-mono)',
        'font-size': '8.5',
        'font-weight': '600'
      })
      txt.textContent = labelTxt.length > 15 ? `${labelTxt.slice(0, 14)}…` : labelTxt
      svg.append(txt)
    }
  }

  // Draw request nodes
  for (const n of visibleNodes) {
    const pos = posByIdx.get(n.index)
    if (!pos) continue

    const stroke =
      n.status === 'pass'
        ? 'var(--as-ok)'
        : n.status === 'fail'
          ? 'var(--as-err)'
          : 'var(--as-border)'

    const g = svgEl('g')
    g.append(
      svgEl('rect', {
        x: pos.x,
        y: pos.y,
        width: nodeW,
        height: nodeH,
        rx: 6,
        fill: 'var(--as-card)',
        stroke,
        'stroke-width': n.status === 'pass' || n.status === 'fail' ? '1.5' : '1'
      })
    )

    // Method badge pill inside node
    const methodText = (n.method || 'GET').toUpperCase().slice(0, 6)
    const mColor = methodStrokeColor(methodText)
    const methodLbl = svgEl('text', {
      x: pos.x + 9,
      y: pos.y + 16,
      fill: mColor,
      'font-family': 'var(--as-mono)',
      'font-size': '9',
      'font-weight': '700'
    })
    methodLbl.textContent = `#${n.index + 1} ${methodText}`
    g.append(methodLbl)

    // Status indicator dot top-right
    if (n.status) {
      g.append(
        svgEl('circle', {
          cx: pos.x + nodeW - 10,
          cy: pos.y + 12,
          r: 3.5,
          fill:
            n.status === 'pass'
              ? 'var(--as-ok)'
              : n.status === 'fail'
                ? 'var(--as-err)'
                : 'var(--as-muted-fg)'
        })
      )
    }

    const cleanName = n.name.length > 20 ? `${n.name.slice(0, 19)}…` : n.name
    const nameLbl = svgEl('text', {
      x: pos.x + 9,
      y: pos.y + 32,
      fill: 'var(--as-fg)',
      'font-family': 'var(--as-sans)',
      'font-size': '10.5',
      'font-weight': '500'
    })
    nameLbl.textContent = cleanName
    g.append(nameLbl)

    const titleEl = svgEl('title')
    titleEl.textContent = `#${n.index + 1} ${n.method} ${n.name}${n.status ? ` (${n.status})` : ''}`
    g.append(titleEl)
    svg.append(g)
  }

  wrap.append(svg)

  if (truncated) {
    const note = document.createElement('div')
    note.className = 'muted'
    note.style.fontSize = '0.75rem'
    note.style.marginBlockStart = '6px'
    note.textContent = `Showing first ${MAX_DAG_NODES} of ${nodes.length} requests in graph view.`
    wrap.append(note)
  }

  return wrap
}

/**
 * Crisp 36x4px relative latency spark-bar for History, Proxy, and Runner rows.
 */
export function createLatencySparkBar(ms: number, maxMs: number): HTMLSpanElement {
  const safeMs = Number.isFinite(ms) && ms >= 0 ? ms : 0
  const safeMax = Math.max(1, Number.isFinite(maxMs) ? maxMs : 1)
  const pct = clamp((safeMs / safeMax) * 100, 6, 100)
  const tone = safeMs < 200 ? 'is-fast' : safeMs < 800 ? 'is-med' : 'is-slow'

  const track = document.createElement('span')
  track.className = 'spark-bar'
  track.setAttribute('aria-hidden', 'true')
  track.title = `${Math.round(safeMs)} ms`

  const fill = document.createElement('span')
  fill.className = `spark-bar-fill ${tone}`
  fill.style.inlineSize = `${pct.toFixed(1)}%`
  track.append(fill)

  return track
}

/**
 * Visual 3-part colored JWT inspector card (`[Header] · [Payload] · [Signature]`)
 * with live expiry badge, claim pills, and collapsible JSON payload preview.
 */
export function createJwtAnatomyCard(
  decoded: JwtAnatomyData,
  rawToken?: string
): HTMLDivElement {
  const card = document.createElement('div')
  card.className = 'jwt-anatomy stack-sm'

  const alg =
    decoded.alg ||
    (typeof decoded.header.alg === 'string' ? decoded.header.alg : undefined) ||
    'JWT'

  let expiresInSec =
    typeof decoded.expiresInSec === 'number' && Number.isFinite(decoded.expiresInSec)
      ? decoded.expiresInSec
      : undefined
  if (
    expiresInSec === undefined &&
    typeof decoded.payload.exp === 'number' &&
    Number.isFinite(decoded.payload.exp)
  ) {
    expiresInSec = Math.floor(decoded.payload.exp - Date.now() / 1000)
  }
  const hasFiniteExpiry = typeof expiresInSec === 'number' && Number.isFinite(expiresInSec)
  const expired =
    decoded.expired !== undefined
      ? decoded.expired
      : hasFiniteExpiry
        ? expiresInSec! <= 0
        : false

  // Top summary bar
  const head = document.createElement('div')
  head.className = 'row wrap'
  head.append(createIcon('key', 13))

  const algBadge = document.createElement('span')
  algBadge.className = 'badge m-PUT'
  algBadge.textContent = alg
  head.append(algBadge)

  if (hasFiniteExpiry) {
    const expSec = expiresInSec!
    const expBadge = document.createElement('span')
    expBadge.className = `badge ${
      expired ? 'st-5xx' : expSec < 300 ? 'st-4xx' : 'st-2xx'
    }`
    expBadge.append(
      createIcon(
        expired ? 'xCircle' : expSec < 300 ? 'alertTriangle' : 'checkCircle',
        11
      )
    )
    const expTxt = document.createElement('span')
    expTxt.textContent = expired
      ? `Expired ${formatDurationShort(expSec)} ago`
      : `Valid · ${formatDurationShort(expSec)} left`
    expBadge.append(expTxt)
    head.append(expBadge)
  } else {
    const noExp = document.createElement('span')
    noExp.className = 'badge m-HEAD'
    noExp.textContent = 'No exp claim'
    head.append(noExp)
  }

  const unverified = document.createElement('span')
  unverified.className = 'muted grow'
  unverified.style.fontSize = '0.75rem'
  unverified.textContent = 'Decoded locally (signature unverified)'
  head.append(unverified)

  if (rawToken) {
    const cpBtn = document.createElement('button')
    cpBtn.type = 'button'
    cpBtn.className = 'sm ghost'
    cpBtn.append(createIcon('copy', 12))
    const cpTxt = document.createElement('span')
    cpTxt.textContent = 'Copy JWT'
    cpBtn.append(cpTxt)
    cpBtn.addEventListener('click', async () => {
      await copyText(rawToken)
      showToast('JWT copied to clipboard', 'ok')
    })
    head.append(cpBtn)
  }
  card.append(head)

  // Visual 3-part colored ribbon
  const cleanRaw = rawToken ? rawToken.trim().replace(/^Bearer\s+/i, '').trim() : ''
  const rawParts = cleanRaw ? cleanRaw.split('.') : []
  const segLabel = (idx: number, name: string, fallback: string): string => {
    const seg = rawParts[idx]
    if (seg && seg.length > 0) {
      return `${name}: ${seg.length > 12 ? `${seg.slice(0, 10)}…` : seg}`
    }
    return fallback
  }

  const ribbon = document.createElement('div')
  ribbon.className = 'jwt-ribbon'
  ribbon.setAttribute('aria-label', 'JWT 3-part structure: Header, Payload, Signature')

  const hdrSeg = document.createElement('span')
  hdrSeg.className = 'jwt-seg-hdr'
  hdrSeg.textContent = segLabel(0, 'Header', `Header (${Object.keys(decoded.header).length})`)
  hdrSeg.title = 'Base64url JOSE Header'

  const dot1 = document.createElement('span')
  dot1.className = 'jwt-dot'
  dot1.setAttribute('aria-hidden', 'true')
  dot1.textContent = '·'

  const paySeg = document.createElement('span')
  paySeg.className = 'jwt-seg-pay'
  paySeg.textContent = segLabel(1, 'Payload', `Payload (${Object.keys(decoded.payload).length})`)
  paySeg.title = 'Base64url Claims Payload'

  const dot2 = document.createElement('span')
  dot2.className = 'jwt-dot'
  dot2.setAttribute('aria-hidden', 'true')
  dot2.textContent = '·'

  const sigSeg = document.createElement('span')
  sigSeg.className = 'jwt-seg-sig'
  sigSeg.textContent = decoded.signature
    ? `Signature: ${decoded.signature.length > 10 ? `${decoded.signature.slice(0, 8)}…` : decoded.signature}`
    : segLabel(2, 'Signature', 'Signature')
  sigSeg.title = 'Cryptographic Signature Segment'

  ribbon.append(hdrSeg, dot1, paySeg, dot2, sigSeg)
  card.append(ribbon)

  // Claim pills (alg, iss, sub, aud, scope)
  const claimsList: Array<{ k: string; v: string; title?: string }> = []
  if (typeof decoded.header.alg === 'string') claimsList.push({ k: 'alg', v: decoded.header.alg })
  if (typeof decoded.payload.iss === 'string') claimsList.push({ k: 'iss', v: decoded.payload.iss })
  if (typeof decoded.payload.sub === 'string') claimsList.push({ k: 'sub', v: decoded.payload.sub })
  if (typeof decoded.payload.aud === 'string') {
    claimsList.push({ k: 'aud', v: decoded.payload.aud })
  } else if (Array.isArray(decoded.payload.aud) && decoded.payload.aud.length > 0) {
    claimsList.push({ k: 'aud', v: decoded.payload.aud.map(String).join(', ') })
  }
  const scopeVal = decoded.payload.scope ?? decoded.payload.scp
  if (typeof scopeVal === 'string' && scopeVal.trim()) {
    claimsList.push({ k: 'scope', v: scopeVal })
  } else if (Array.isArray(scopeVal) && scopeVal.length > 0) {
    claimsList.push({ k: 'scope', v: scopeVal.map(String).join(' ') })
  }
  if (typeof decoded.payload.exp === 'number' && Number.isFinite(decoded.payload.exp)) {
    const expDate = new Date(decoded.payload.exp * 1000)
    if (!Number.isNaN(expDate.getTime())) {
      const expIso = expDate.toLocaleString()
      claimsList.push({ k: 'exp', v: formatShortDate(expDate.toISOString()), title: expIso })
    }
  }

  if (claimsList.length > 0) {
    const claimsWrap = document.createElement('div')
    claimsWrap.className = 'jwt-claims'
    for (const c of claimsList) {
      const pill = document.createElement('span')
      pill.className = 'jwt-claim-pill'
      pill.title = c.title ? `${c.k}: ${c.title}` : `${c.k}: ${c.v}`
      const kEl = document.createElement('span')
      kEl.className = 'muted'
      kEl.textContent = `${c.k}:`
      const vEl = document.createElement('span')
      vEl.className = 'mono truncate'
      vEl.style.maxInlineSize = '18ch'
      vEl.textContent = c.v
      pill.append(kEl, vEl)
      claimsWrap.append(pill)
    }
    card.append(claimsWrap)
  }

  // Collapsible highlighted JSON payload preview
  const details = document.createElement('details')
  const summary = document.createElement('summary')
  summary.className = 'muted'
  summary.style.cursor = 'pointer'
  summary.style.fontSize = '0.75rem'
  summary.textContent = 'Inspect JWT Header & Claims JSON'

  const pre = document.createElement('pre')
  pre.className = 'code-view'
  pre.style.maxBlockSize = '190px'
  pre.style.marginBlockStart = '6px'
  renderHighlightedJson(
    pre,
    JSON.stringify({ header: decoded.header, payload: decoded.payload }, null, 2)
  )
  details.append(summary, pre)
  card.append(details)

  return card
}

function buildEmptyIllustration(kind: EmptyGraphicKind): SVGSVGElement {
  const svg = svgEl('svg', {
    viewBox: '0 0 120 76',
    width: 120,
    height: 76,
    fill: 'none',
    'aria-hidden': 'true',
    focusable: 'false',
    class: 'empty-svg'
  })

  // Subtle ambient backing oval
  svg.append(
    svgEl('ellipse', {
      cx: 60,
      cy: 42,
      rx: 46,
      ry: 24,
      fill: 'var(--as-muted)',
      'fill-opacity': '0.65'
    })
  )

  if (kind === 'workspace') {
    // Stacked protocol cards (.http, .graphql, .proto)
    svg.append(
      svgEl('rect', {
        x: 20,
        y: 16,
        width: 44,
        height: 46,
        rx: 6,
        fill: 'var(--as-card)',
        stroke: 'var(--as-border)',
        'stroke-width': '1.4'
      })
    )
    svg.append(
      svgEl('rect', {
        x: 42,
        y: 10,
        width: 56,
        height: 52,
        rx: 6,
        fill: 'var(--as-bg)',
        stroke: 'var(--as-primary)',
        'stroke-width': '1.5'
      })
    )
    svg.append(svgEl('rect', { x: 50, y: 20, width: 18, height: 7, rx: 3.5, fill: 'var(--as-ok)', 'fill-opacity': '0.28' }))
    svg.append(svgEl('line', { x1: 72, y1: 23.5, x2: 90, y2: 23.5, stroke: 'var(--as-fg)', 'stroke-width': '2', 'stroke-linecap': 'round' }))
    svg.append(svgEl('rect', { x: 50, y: 33, width: 18, height: 7, rx: 3.5, fill: 'var(--as-warn)', 'fill-opacity': '0.3' }))
    svg.append(svgEl('line', { x1: 72, y1: 36.5, x2: 86, y2: 36.5, stroke: 'var(--as-muted-fg)', 'stroke-width': '2', 'stroke-linecap': 'round' }))
    svg.append(svgEl('rect', { x: 50, y: 46, width: 18, height: 7, rx: 3.5, fill: 'var(--as-violet)', 'fill-opacity': '0.3' }))
    svg.append(svgEl('line', { x1: 72, y1: 49.5, x2: 88, y2: 49.5, stroke: 'var(--as-muted-fg)', 'stroke-width': '2', 'stroke-linecap': 'round' }))
    svg.append(svgEl('circle', { cx: 96, cy: 13, r: 4, fill: 'var(--as-ok)' }))
  } else if (kind === 'response') {
    // Request-to-Response capsule with `{ }` JSON preview
    svg.append(
      svgEl('rect', {
        x: 18,
        y: 12,
        width: 84,
        height: 52,
        rx: 8,
        fill: 'var(--as-bg)',
        stroke: 'var(--as-border)',
        'stroke-width': '1.5'
      })
    )
    svg.append(svgEl('rect', { x: 26, y: 20, width: 24, height: 9, rx: 4.5, fill: 'var(--as-ok)', 'fill-opacity': '0.26' }))
    svg.append(svgEl('circle', { cx: 31, cy: 24.5, r: 2.2, fill: 'var(--as-ok)' }))
    svg.append(svgEl('line', { x1: 56, y1: 24.5, x2: 92, y2: 24.5, stroke: 'var(--as-primary)', 'stroke-width': '2.2', 'stroke-linecap': 'round' }))
    svg.append(
      svgEl('path', {
        d: 'M34 38c-2 0-2.5 1-2.5 2.5v2c0 1-.8 2-2 2 1.2 0 2 1 2 2v2c0 1.5.5 2.5 2.5 2.5',
        stroke: 'var(--as-primary)',
        'stroke-width': '1.8',
        'stroke-linecap': 'round'
      })
    )
    svg.append(
      svgEl('path', {
        d: 'M86 38c2 0 2.5 1 2.5 2.5v2c0 1 .8 2 2 2-1.2 0-2 1-2 2v2c0 1.5-.5 2.5-2.5 2.5',
        stroke: 'var(--as-primary)',
        'stroke-width': '1.8',
        'stroke-linecap': 'round'
      })
    )
    svg.append(svgEl('line', { x1: 42, y1: 41, x2: 76, y2: 41, stroke: 'var(--as-muted-fg)', 'stroke-width': '2', 'stroke-linecap': 'round' }))
    svg.append(svgEl('line', { x1: 42, y1: 48, x2: 66, y2: 48, stroke: 'var(--as-info)', 'stroke-width': '2', 'stroke-linecap': 'round' }))
    svg.append(svgEl('line', { x1: 42, y1: 55, x2: 72, y2: 55, stroke: 'var(--as-muted-fg)', 'stroke-width': '2', 'stroke-linecap': 'round' }))
  } else if (kind === 'history') {
    // Timeline rail with 3 request rows
    svg.append(svgEl('line', { x1: 24, y1: 14, x2: 24, y2: 62, stroke: 'var(--as-border)', 'stroke-width': '1.6', 'stroke-dasharray': '3 3' }))
    const rows = [
      { y: 18, c: 'var(--as-ok)', w: 42 },
      { y: 38, c: 'var(--as-warn)', w: 54 },
      { y: 58, c: 'var(--as-info)', w: 34 }
    ]
    for (const r of rows) {
      svg.append(svgEl('circle', { cx: 24, cy: r.y, r: 4, fill: r.c }))
      svg.append(
        svgEl('rect', {
          x: 36,
          y: r.y - 7,
          width: 66,
          height: 14,
          rx: 5,
          fill: 'var(--as-bg)',
          stroke: 'var(--as-border)',
          'stroke-width': '1.2'
        })
      )
      svg.append(svgEl('line', { x1: 43, y1: r.y, x2: 43 + r.w, y2: r.y, stroke: r.c, 'stroke-width': '2.4', 'stroke-linecap': 'round' }))
    }
  } else if (kind === 'streams') {
    // Bidirectional WebSocket / SSE waveform
    svg.append(svgEl('rect', { x: 14, y: 24, width: 22, height: 28, rx: 5, fill: 'var(--as-bg)', stroke: 'var(--as-border)', 'stroke-width': '1.5' }))
    svg.append(svgEl('rect', { x: 84, y: 24, width: 22, height: 28, rx: 5, fill: 'var(--as-bg)', stroke: 'var(--as-primary)', 'stroke-width': '1.5' }))
    svg.append(
      svgEl('path', {
        d: 'M38 33h10l4-8 6 16 5-11 4 3h15',
        stroke: 'var(--as-primary)',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round'
      })
    )
    svg.append(
      svgEl('path', {
        d: 'M82 47H42',
        stroke: 'var(--as-ok)',
        'stroke-width': '1.6',
        'stroke-dasharray': '4 3',
        'stroke-linecap': 'round'
      })
    )
    svg.append(svgEl('circle', { cx: 95, cy: 38, r: 3.5, fill: 'var(--as-ok)' }))
  } else if (kind === 'proxy') {
    // App -> Local Proxy -> API relay
    svg.append(svgEl('rect', { x: 12, y: 26, width: 22, height: 24, rx: 5, fill: 'var(--as-bg)', stroke: 'var(--as-border)', 'stroke-width': '1.4' }))
    svg.append(svgEl('rect', { x: 86, y: 26, width: 22, height: 24, rx: 5, fill: 'var(--as-bg)', stroke: 'var(--as-border)', 'stroke-width': '1.4' }))
    svg.append(svgEl('line', { x1: 34, y1: 38, x2: 46, y2: 38, stroke: 'var(--as-primary)', 'stroke-width': '1.8' }))
    svg.append(svgEl('line', { x1: 74, y1: 38, x2: 86, y2: 38, stroke: 'var(--as-ok)', 'stroke-width': '1.8' }))
    svg.append(svgEl('circle', { cx: 60, cy: 38, r: 14, fill: 'var(--as-bg)', stroke: 'var(--as-primary)', 'stroke-width': '1.8' }))
    svg.append(svgEl('circle', { cx: 59, cy: 37, r: 5.5, stroke: 'var(--as-violet)', 'stroke-width': '1.6' }))
    svg.append(svgEl('line', { x1: 63.2, y1: 41.2, x2: 67, y2: 45, stroke: 'var(--as-violet)', 'stroke-width': '1.8', 'stroke-linecap': 'round' }))
  } else {
    // GraphQL / Schema explorer hex-graph
    svg.append(
      svgEl('polygon', {
        points: '60,12 86,27 86,51 60,66 34,51 34,27',
        fill: 'var(--as-bg)',
        stroke: 'var(--as-violet)',
        'stroke-width': '1.6'
      })
    )
    svg.append(
      svgEl('polygon', {
        points: '60,12 86,51 34,51',
        fill: 'var(--as-violet)',
        'fill-opacity': '0.12',
        stroke: 'var(--as-primary)',
        'stroke-width': '1.4'
      })
    )
    for (const [cx, cy, fill] of [
      [60, 12, 'var(--as-primary)'],
      [86, 27, 'var(--as-violet)'],
      [86, 51, 'var(--as-ok)'],
      [60, 66, 'var(--as-info)'],
      [34, 51, 'var(--as-ok)'],
      [34, 27, 'var(--as-violet)']
    ] as const) {
      svg.append(svgEl('circle', { cx, cy, r: 3.5, fill }))
    }
  }

  return svg
}

/**
 * Illustrated empty state component with bespoke duotone theme-aware SVG,
 * title, subtitle, optional shortcut hint, and 1–3 CTA buttons.
 */
export function createEmptyStateGraphic(
  kind: EmptyGraphicKind,
  opts: {
    title: string
    subtitle: string
    hint?: string
    actions?: Array<{
      label: string
      icon?: IconName
      primary?: boolean
      onClick: () => void
    }>
  }
): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'empty-state empty-illustrated'

  wrap.append(buildEmptyIllustration(kind))

  const titleEl = document.createElement('strong')
  titleEl.className = 'empty-title'
  titleEl.textContent = opts.title

  const subEl = document.createElement('p')
  subEl.className = 'empty-subtitle'
  subEl.textContent = opts.subtitle

  wrap.append(titleEl, subEl)

  if (opts.hint) {
    const hintEl = document.createElement('span')
    hintEl.className = 'kbd-chip'
    hintEl.textContent = opts.hint
    wrap.append(hintEl)
  }

  if (opts.actions && opts.actions.length > 0) {
    const actionsRow = document.createElement('div')
    actionsRow.className = 'row wrap'
    actionsRow.style.justifyContent = 'center'
    actionsRow.style.marginBlockStart = '4px'
    for (const act of opts.actions.slice(0, 3)) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = act.primary ? 'sm primary' : 'sm'
      if (act.icon) btn.append(createIcon(act.icon, 13))
      const span = document.createElement('span')
      span.textContent = act.label
      btn.append(span)
      btn.addEventListener('click', act.onClick)
      actionsRow.append(btn)
    }
    wrap.append(actionsRow)
  }

  return wrap
}

interface FlowStep {
  title: string
  sub: string
  accent: string
}

const PROTOCOL_DIAGRAMS: Record<ProtocolDiagramKind, { label: string; steps: FlowStep[] }> = {
  'http-auth': {
    label: 'HTTP request lifecycle from .http file through Auth Signer and assertions',
    steps: [
      { title: '.http File', sub: 'Git-tracked', accent: 'var(--as-primary)' },
      { title: 'Env + Auth', sub: '9 schemes', accent: 'var(--as-violet)' },
      { title: 'HTTP / TLS', sub: 'Timing + wire', accent: 'var(--as-info)' },
      { title: '@expect / @set', sub: 'Chain vars', accent: 'var(--as-ok)' }
    ]
  },
  graphql: {
    label: 'GraphQL workflow from .graphql operations through schema introspection and live subscriptions',
    steps: [
      { title: '.graphql Op', sub: 'Query / Mut', accent: 'var(--as-violet)' },
      { title: 'Schema Tree', sub: 'Introspected', accent: 'var(--as-primary)' },
      { title: 'HTTP / WS', sub: 'Live subs', accent: 'var(--as-info)' },
      { title: 'JSON Tree', sub: 'Click-to-set', accent: 'var(--as-ok)' }
    ]
  },
  grpc: {
    label: 'gRPC HTTP/2 workflow from .proto or Server Reflection through Protobuf codec',
    steps: [
      { title: '.proto / Refl', sub: 'v1 + WKTs', accent: 'var(--as-info)' },
      { title: 'Protobuf', sub: 'Zero-dep', accent: 'var(--as-violet)' },
      { title: 'HTTP/2', sub: 'Unary / Bidi', accent: 'var(--as-primary)' },
      { title: 'Messages', sub: 'JSON + Hex', accent: 'var(--as-ok)' }
    ]
  },
  mcp: {
    label: 'Model Context Protocol workflow from server discovery to schema-driven tool forms',
    steps: [
      { title: 'MCP Server', sub: 'HTTP / SSE', accent: 'var(--as-primary)' },
      { title: 'tools/list', sub: 'JSON Schema', accent: 'var(--as-violet)' },
      { title: 'Auto Form', sub: 'Typed inputs', accent: 'var(--as-info)' },
      { title: 'tools/call', sub: 'Live output', accent: 'var(--as-ok)' }
    ]
  },
  proxy: {
    label: 'Local Recording Proxy capturing traffic on 127.0.0.1:8888 into replayable .http files',
    steps: [
      { title: 'App / CLI', sub: 'HTTP_PROXY', accent: 'var(--as-info)' },
      { title: 'Local Proxy', sub: '127.0.0.1:8888', accent: 'var(--as-primary)' },
      { title: 'Upstream API', sub: 'Live traffic', accent: 'var(--as-violet)' },
      { title: 'Save .http', sub: 'Redacted', accent: 'var(--as-ok)' }
    ]
  },
  security: {
    label: 'Zero-leak security boundary from OS Keyring through isolated worker to redacted output',
    steps: [
      { title: 'OS Keyring', sub: 'Secrets store', accent: 'var(--as-ok)' },
      { title: 'Memory Vars', sub: 'Never in Git', accent: 'var(--as-primary)' },
      { title: 'Isolated VM', sub: 'Opt-in scripts', accent: 'var(--as-violet)' },
      { title: 'Redacted UI', sub: 'Safe handoff', accent: 'var(--as-info)' }
    ]
  }
}

/**
 * Clean architectural node-and-arrow SVG diagram (`viewBox="0 0 440 84"`) for the Guide Hub.
 */
export function createProtocolFlowDiagram(kind: ProtocolDiagramKind): SVGSVGElement {
  const def = PROTOCOL_DIAGRAMS[kind]
  const arrowId = nextSvgId(`pf-${kind}`)
  const svg = svgEl('svg', {
    viewBox: '0 0 440 84',
    class: 'protocol-flow-svg',
    role: 'img',
    'aria-label': def.label
  })

  const defs = svgEl('defs')
  const marker = svgEl('marker', {
    id: arrowId,
    viewBox: '0 0 10 10',
    refX: 8,
    refY: 5,
    markerWidth: 6,
    markerHeight: 6,
    orient: 'auto'
  })
  marker.append(svgEl('path', { d: 'M 1 1.5 L 8.5 5 L 1 8.5 z', fill: 'var(--as-muted-fg)' }))
  defs.append(marker)
  svg.append(defs)

  const boxW = 92
  const boxH = 54
  const gap = 18
  const startX = 9
  const startY = 15

  def.steps.forEach((step, idx) => {
    const x = startX + idx * (boxW + gap)

    if (idx > 0) {
      svg.append(
        svgEl('line', {
          x1: x - gap + 2,
          y1: startY + boxH / 2,
          x2: x - 3,
          y2: startY + boxH / 2,
          stroke: 'var(--as-muted-fg)',
          'stroke-width': '1.5',
          'marker-end': `url(#${arrowId})`
        })
      )
    }

    svg.append(
      svgEl('rect', {
        x,
        y: startY,
        width: boxW,
        height: boxH,
        rx: 7,
        fill: 'var(--as-surface-inset)',
        stroke: 'var(--as-border)',
        'stroke-width': '1.25'
      })
    )

    // Subtle colored status dot inside top-left (avoids one-sided border stripes)
    svg.append(
      svgEl('circle', {
        cx: x + 11,
        cy: startY + 15,
        r: 3.2,
        fill: step.accent
      })
    )

    const titleEl = svgEl('text', {
      x: x + 19,
      y: startY + 19,
      fill: 'var(--as-fg)',
      'font-family': 'var(--as-sans)',
      'font-size': '10.5',
      'font-weight': '600'
    })
    titleEl.textContent = step.title
    svg.append(titleEl)

    const subEl = svgEl('text', {
      x: x + 11,
      y: startY + 39,
      fill: 'var(--as-muted-fg)',
      'font-family': 'var(--as-mono)',
      'font-size': '9.5'
    })
    subEl.textContent = step.sub
    svg.append(subEl)
  })

  return svg
}
