import * as http from 'node:http'
import * as https from 'node:https'
import * as zlib from 'node:zlib'
import { buildEffectiveHeaders, resolveTemplate } from '../shared/http-parser'
import type {
  AssertionResult,
  ExpectRule,
  HttpRequestBlock,
  HttpResponseRecord,
  RedirectHop,
  TimingBreakdown
} from '../shared/types'

export interface ExecuteOptions {
  variables: Record<string, string>
  timeoutMs: number
  followRedirects: boolean
  allowInsecureLocalhost: boolean
  signal?: AbortSignal
}

const MAX_BODY_CAPTURE_BYTES = 512 * 1024 // 512 KiB keeps RPC payloads well under Orca's 1 MiB cap
const MAX_REDIRECTS = 10

function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

function roundMs(n: number): number {
  return Math.max(0, Math.round(n * 10) / 10)
}

function decodeBody(buf: Buffer, encoding: string | undefined): string {
  const enc = (encoding || '').toLowerCase().trim()
  try {
    if (enc === 'gzip') return zlib.gunzipSync(buf).toString('utf8')
    if (enc === 'deflate') return zlib.inflateSync(buf).toString('utf8')
    if (enc === 'br') return zlib.brotliDecompressSync(buf).toString('utf8')
  } catch {
    // Fall back to raw UTF-8 if server sent invalid compression header
  }
  return buf.toString('utf8')
}

function resolveJsonPath(obj: unknown, pathExpr: string): { found: boolean; value: unknown } {
  const normalized = pathExpr.replace(/^\$\.?/, '')
  if (!normalized) return { found: true, value: obj }
  const segments: (string | number)[] = []
  const tokenRe = /([^.[\]]+)|\[(\d+)\]/g
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(normalized)) !== null) {
    if (m[1] !== undefined) segments.push(m[1])
    else if (m[2] !== undefined) segments.push(Number(m[2]))
  }
  let cur: unknown = obj
  for (const seg of segments) {
    if (cur === null || cur === undefined) return { found: false, value: undefined }
    if (typeof seg === 'number') {
      if (!Array.isArray(cur) || seg >= cur.length) return { found: false, value: undefined }
      cur = cur[seg]
    } else {
      if (typeof cur !== 'object' || !(seg in (cur as Record<string, unknown>))) {
        return { found: false, value: undefined }
      }
      cur = (cur as Record<string, unknown>)[seg]
    }
  }
  return { found: true, value: cur }
}

function compareNumber(actual: number, op: string, expected: number): boolean {
  if (op === '==') return actual === expected
  if (op === '!=') return actual !== expected
  if (op === '<') return actual < expected
  if (op === '<=') return actual <= expected
  if (op === '>') return actual > expected
  if (op === '>=') return actual >= expected
  return actual === expected
}

export function evaluateAssertions(
  rules: ExpectRule[],
  response: Omit<HttpResponseRecord, 'assertions'>
): AssertionResult[] {
  if (!rules || rules.length === 0) return []
  let parsedJson: unknown = undefined
  let jsonParsed = false
  const getJson = () => {
    if (!jsonParsed) {
      jsonParsed = true
      try {
        parsedJson = JSON.parse(response.body)
      } catch {
        parsedJson = undefined
      }
    }
    return parsedJson
  }

  return rules.map((rule): AssertionResult => {
    if (rule.kind === 'status') {
      const exp = Number(rule.expected)
      const op = rule.operator || '=='
      return {
        rule: rule.raw,
        passed: compareNumber(response.status, op, exp),
        actual: String(response.status)
      }
    }
    if (rule.kind === 'time') {
      const exp = Number(rule.expected)
      const op = rule.operator || '<'
      return {
        rule: rule.raw,
        passed: compareNumber(response.timing.totalMs, op, exp),
        actual: `${response.timing.totalMs}ms`
      }
    }
    if (rule.kind === 'header') {
      const key = (rule.target || '').toLowerCase()
      const foundEntry = Object.entries(response.headers).find(
        ([k]) => k.toLowerCase() === key
      )
      const val = foundEntry ? foundEntry[1] : undefined
      const op = rule.operator || 'contains'
      let passed = false
      if (op === 'exists') passed = val !== undefined
      else if (val !== undefined) {
        if (op === '==') passed = val.toLowerCase() === rule.expected.toLowerCase()
        else if (op === '!=') passed = val.toLowerCase() !== rule.expected.toLowerCase()
        else passed = val.toLowerCase().includes(rule.expected.toLowerCase())
      }
      return {
        rule: rule.raw,
        passed,
        actual: val ?? '(missing)'
      }
    }
    if (rule.kind === 'json') {
      const json = getJson()
      if (json === undefined) {
        return { rule: rule.raw, passed: false, actual: '(invalid JSON)' }
      }
      const { found, value } = resolveJsonPath(json, rule.target || '$')
      const op = rule.operator || 'exists'
      if (op === 'exists') {
        return {
          rule: rule.raw,
          passed: found && value !== undefined,
          actual: found ? JSON.stringify(value) : '(missing)'
        }
      }
      if (!found) {
        return { rule: rule.raw, passed: false, actual: '(missing)' }
      }
      const actualStr = typeof value === 'string' ? value : JSON.stringify(value)
      let passed = false
      if (op === 'contains') {
        passed = actualStr.toLowerCase().includes(rule.expected.toLowerCase())
      } else if (
        typeof value === 'number' &&
        !Number.isNaN(Number(rule.expected))
      ) {
        passed = compareNumber(value, op, Number(rule.expected))
      } else if (op === '==') {
        passed = actualStr === rule.expected
      } else if (op === '!=') {
        passed = actualStr !== rule.expected
      }
      return { rule: rule.raw, passed, actual: actualStr }
    }
    // contains
    const passed = response.body.includes(rule.expected)
    return {
      rule: rule.raw,
      passed,
      actual: passed ? 'matched' : 'not found'
    }
  })
}

async function performSingleRequest(params: {
  url: string
  method: string
  headers: Record<string, string>
  body: string
  timeoutMs: number
  allowInsecureLocalhost: boolean
  signal?: AbortSignal
}): Promise<{
  status: number
  statusText: string
  headers: Record<string, string>
  body: string
  bodyTruncated: boolean
  sizeBytes: number
  timing: TimingBreakdown
}> {
  const parsedUrl = new URL(params.url)
  const isHttps = parsedUrl.protocol === 'https:'
  const transport = isHttps ? https : http

  return await new Promise((resolve, reject) => {
    const t0 = performance.now()
    let tLookup = t0
    let tConnect = t0
    let tTls = t0
    let tFirstByte = t0

    const reqHeaders: Record<string, string> = {
      'Accept-Encoding': 'gzip, deflate, br',
      'User-Agent': 'Orca-API-Studio/0.1.0',
      ...params.headers
    }

    const bodyBuf =
      params.body && !['GET', 'HEAD'].includes(params.method.toUpperCase())
        ? Buffer.from(params.body, 'utf8')
        : null
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(bodyBuf.byteLength)
    }

    const reqOptions: https.RequestOptions = {
      method: params.method,
      headers: reqHeaders,
      timeout: params.timeoutMs
    }
    if (isHttps && params.allowInsecureLocalhost && isLocalHostname(parsedUrl.hostname)) {
      reqOptions.rejectUnauthorized = false
    }

    const req = transport.request(parsedUrl, reqOptions, (res) => {
      tFirstByte = performance.now()
      const chunks: Buffer[] = []
      let capturedBytes = 0
      let totalBytes = 0
      let truncated = false

      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.byteLength
        if (capturedBytes < MAX_BODY_CAPTURE_BYTES) {
          const remaining = MAX_BODY_CAPTURE_BYTES - capturedBytes
          if (chunk.byteLength <= remaining) {
            chunks.push(chunk)
            capturedBytes += chunk.byteLength
          } else {
            chunks.push(chunk.subarray(0, remaining))
            capturedBytes += remaining
            truncated = true
          }
        } else {
          truncated = true
        }
      })

      res.on('end', () => {
        const tEnd = performance.now()
        const combined = Buffer.concat(chunks)
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue
          headers[k] = Array.isArray(v) ? v.join(', ') : v
        }
        const encoding = res.headers['content-encoding']
        const body = truncated
          ? combined.toString('utf8')
          : decodeBody(combined, Array.isArray(encoding) ? encoding[0] : encoding)

        const dnsMs = roundMs(tLookup - t0)
        const tcpMs = roundMs(tConnect - tLookup)
        const tlsMs = isHttps ? roundMs(Math.max(0, tTls - tConnect)) : 0
        const handshakeEnd = isHttps ? Math.max(tTls, tConnect) : tConnect
        const ttfbMs = roundMs(Math.max(0, tFirstByte - handshakeEnd))
        const downloadMs = roundMs(Math.max(0, tEnd - tFirstByte))
        const totalMs = roundMs(tEnd - t0)

        resolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          headers,
          body,
          bodyTruncated: truncated,
          sizeBytes: totalBytes,
          timing: { dnsMs, tcpMs, tlsMs, ttfbMs, downloadMs, totalMs }
        })
      })

      res.on('error', (err) => reject(err))
    })

    req.on('socket', (socket) => {
      socket.on('lookup', () => {
        tLookup = performance.now()
      })
      socket.on('connect', () => {
        tConnect = performance.now()
        if (!isHttps) tTls = tConnect
      })
      socket.on('secureConnect', () => {
        tTls = performance.now()
      })
    })

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${params.timeoutMs}ms`))
    })
    req.on('error', (err) => reject(err))

    const onAbort = () => {
      req.destroy(new Error('Request cancelled'))
    }
    if (params.signal) {
      if (params.signal.aborted) {
        onAbort()
        return
      }
      params.signal.addEventListener('abort', onAbort, { once: true })
      req.on('close', () => params.signal?.removeEventListener('abort', onAbort))
    }

    if (bodyBuf) req.write(bodyBuf)
    req.end()
  })
}

export async function executeHttpRequest(
  request: HttpRequestBlock,
  options: ExecuteOptions
): Promise<{
  resolvedUrl: string
  resolvedHeaders: Record<string, string>
  resolvedBody: string
  response: HttpResponseRecord
}> {
  let resolvedUrl = resolveTemplate(request.url.trim(), options.variables)
  if (!/^https?:\/\//i.test(resolvedUrl)) {
    resolvedUrl = `http://${resolvedUrl}`
  }
  if (
    request.auth.type === 'apikey' &&
    request.auth.in === 'query' &&
    request.auth.key.trim()
  ) {
    const sep = resolvedUrl.includes('?') ? '&' : '?'
    const key = encodeURIComponent(request.auth.key.trim())
    const val = encodeURIComponent(resolveTemplate(request.auth.value, options.variables))
    if (!resolvedUrl.includes(`${request.auth.key.trim()}=`)) {
      resolvedUrl = `${resolvedUrl}${sep}${key}=${val}`
    }
  }

  const resolvedHeaders = buildEffectiveHeaders(request, options.variables)
  const resolvedBody = resolveTemplate(request.body || '', options.variables)
  const redirects: RedirectHop[] = []
  let currentUrl = resolvedUrl
  let currentMethod = request.method
  let currentBody = resolvedBody

  const startedAt = Date.now()
  try {
    let lastResult = await performSingleRequest({
      url: currentUrl,
      method: currentMethod,
      headers: resolvedHeaders,
      body: currentBody,
      timeoutMs: options.timeoutMs,
      allowInsecureLocalhost: options.allowInsecureLocalhost,
      signal: options.signal
    })

    while (
      options.followRedirects &&
      redirects.length < MAX_REDIRECTS &&
      [301, 302, 303, 307, 308].includes(lastResult.status) &&
      lastResult.headers['location']
    ) {
      const nextUrl = new URL(lastResult.headers['location'], currentUrl).toString()
      redirects.push({ status: lastResult.status, from: currentUrl, to: nextUrl })
      if (lastResult.status === 303 || ((lastResult.status === 301 || lastResult.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET'
        currentBody = ''
      }
      currentUrl = nextUrl
      lastResult = await performSingleRequest({
        url: currentUrl,
        method: currentMethod,
        headers: resolvedHeaders,
        body: currentBody,
        timeoutMs: options.timeoutMs,
        allowInsecureLocalhost: options.allowInsecureLocalhost,
        signal: options.signal
      })
    }

    const baseResponse: Omit<HttpResponseRecord, 'assertions'> = {
      ok: lastResult.status >= 200 && lastResult.status < 400,
      status: lastResult.status,
      statusText: lastResult.statusText,
      url: currentUrl,
      method: currentMethod,
      headers: lastResult.headers,
      body: lastResult.body,
      bodyTruncated: lastResult.bodyTruncated,
      contentType: lastResult.headers['content-type'] || '',
      sizeBytes: lastResult.sizeBytes,
      timing: lastResult.timing,
      redirects,
      timestamp: startedAt
    }

    const assertions = evaluateAssertions(request.expects || [], baseResponse)
    const capturedVars: Record<string, string> = {}
    if (request.captures && request.captures.length > 0 && baseResponse.body) {
      try {
        const parsedBody = JSON.parse(baseResponse.body)
        for (const cap of request.captures) {
          const { found, value } = resolveJsonPath(parsedBody, cap.jsonPath)
          if (found && value !== undefined && value !== null) {
            capturedVars[cap.varName] =
              typeof value === 'string' ? value : JSON.stringify(value)
          }
        }
      } catch {
        // Non-JSON response cannot satisfy JSON path captures
      }
    }
    const response: HttpResponseRecord = {
      ...baseResponse,
      assertions,
      ...(Object.keys(capturedVars).length > 0 ? { capturedVars } : {})
    }
    return {
      resolvedUrl,
      resolvedHeaders,
      resolvedBody,
      response
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const response: HttpResponseRecord = {
      ok: false,
      status: 0,
      statusText: 'Network Error',
      url: currentUrl,
      method: currentMethod,
      headers: {},
      body: '',
      bodyTruncated: false,
      contentType: '',
      sizeBytes: 0,
      timing: {
        dnsMs: 0,
        tcpMs: 0,
        tlsMs: 0,
        ttfbMs: 0,
        downloadMs: 0,
        totalMs: roundMs(Date.now() - startedAt)
      },
      redirects,
      assertions: (request.expects || []).map((rule) => ({
        rule: rule.raw,
        passed: false,
        actual: msg
      })),
      error: msg,
      timestamp: startedAt
    }
    return { resolvedUrl, resolvedHeaders, resolvedBody, response }
  }
}
