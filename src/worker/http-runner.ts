import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { buildEffectiveHeaders, resolveTemplate } from '../shared/http-parser'
import type {
  AssertionResult,
  BenchmarkResult,
  ExpectRule,
  FormFieldRow,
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
  workspaceRoot?: string | null
  cookieHeader?: string | null
  signal?: AbortSignal
}

const MAX_BODY_CAPTURE_BYTES = 512 * 1024
const MAX_BINARY_PREVIEW_BYTES = 256 * 1024
const MAX_REDIRECTS = 10
const MAX_UPLOAD_FILE_BYTES = 16 * 1024 * 1024

function isBinaryContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase().split(';')[0].trim()
  if (!ct) return false
  if (ct === 'image/svg+xml') return false
  return (
    ct.startsWith('image/') ||
    ct.startsWith('audio/') ||
    ct.startsWith('video/') ||
    ct.startsWith('font/') ||
    ct === 'application/pdf' ||
    ct === 'application/zip' ||
    ct === 'application/gzip' ||
    ct === 'application/octet-stream' ||
    ct === 'application/wasm'
  )
}

export function diagnoseNetworkError(message: string, targetUrl: string): string {
  const m = message.toLowerCase()
  if (m.includes('econnrefused')) {
    let host = targetUrl
    try {
      host = new URL(targetUrl).host
    } catch {
      // keep raw
    }
    return `Connection refused at ${host}. Is your local dev server running, or start API Studio's Mock Server on that port?`
  }
  if (m.includes('enotfound') || m.includes('getaddrinfo')) {
    return 'DNS lookup failed. Check the hostname spelling or switch your active Environment ({{baseUrl}}).'
  }
  if (m.includes('cert') || m.includes('self signed') || m.includes('unable to verify') || m.includes('tls')) {
    return 'TLS certificate verification failed. For local HTTPS, enable "Allow self-signed HTTPS on localhost" in API Studio Settings.'
  }
  if (m.includes('timed out') || m.includes('etimedout')) {
    return 'Request timed out. Increase "Request timeout (ms)" in API Studio Settings or verify the server handler responds.'
  }
  if (m.includes('cancelled') || m.includes('abort')) {
    return 'Request was cancelled.'
  }
  return 'Verify the URL scheme (http/https), network connectivity, and server logs.'
}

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
    // Fall back to raw UTF-8
  }
  return buf.toString('utf8')
}

function guessMime(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase()
  const map: Record<string, string> = {
    '.json': 'application/json',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.xml': 'application/xml',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.zip': 'application/zip'
  }
  return map[ext] || 'application/octet-stream'
}

function buildMultipartBody(
  fields: FormFieldRow[],
  variables: Record<string, string>,
  workspaceRoot?: string | null
): { buffer: Buffer; contentType: string; summary: string } {
  const boundary = `----OrcaApiStudio${Date.now().toString(16)}${Math.random().toString(16).slice(2, 8)}`
  const parts: Buffer[] = []
  const summaryLines: string[] = []

  for (const field of fields) {
    if (!field.enabled || !field.key.trim()) continue
    const fieldName = field.key.trim().replace(/"/g, '')
    const resolvedVal = resolveTemplate(field.value, variables)

    if (field.kind === 'file') {
      const cleanPath = resolvedVal.replace(/^@/, '').trim()
      const filePath =
        path.isAbsolute(cleanPath) || !workspaceRoot
          ? cleanPath
          : path.resolve(workspaceRoot, cleanPath)
      if (!fs.existsSync(filePath)) {
        throw new Error(`Upload file not found: ${filePath}`)
      }
      const stat = fs.statSync(filePath)
      if (stat.size > MAX_UPLOAD_FILE_BYTES) {
        throw new Error(`Upload file exceeds 16 MB limit: ${path.basename(filePath)}`)
      }
      const fileData = fs.readFileSync(filePath)
      const fileName = path.basename(filePath).replace(/"/g, '')
      const mime = guessMime(fileName)
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`,
          'utf8'
        ),
        fileData,
        Buffer.from('\r\n', 'utf8')
      )
      summaryLines.push(`${fieldName}=@${fileName} (${stat.size} bytes)`)
    } else {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"\r\n\r\n${resolvedVal}\r\n`,
          'utf8'
        )
      )
      summaryLines.push(`${fieldName}=${resolvedVal}`)
    }
  }

  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return {
    buffer: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
    summary: summaryLines.join('\n')
  }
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
      return { rule: rule.raw, passed, actual: val ?? '(missing)' }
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
      if (!found) return { rule: rule.raw, passed: false, actual: '(missing)' }
      const actualStr = typeof value === 'string' ? value : JSON.stringify(value)
      let passed = false
      if (op === 'contains') {
        passed = actualStr.toLowerCase().includes(rule.expected.toLowerCase())
      } else if (typeof value === 'number' && !Number.isNaN(Number(rule.expected))) {
        passed = compareNumber(value, op, Number(rule.expected))
      } else if (op === '==') {
        passed = actualStr === rule.expected
      } else if (op === '!=') {
        passed = actualStr !== rule.expected
      }
      return { rule: rule.raw, passed, actual: actualStr }
    }
    const passed = response.body.includes(rule.expected)
    return { rule: rule.raw, passed, actual: passed ? 'matched' : 'not found' }
  })
}

async function performSingleRequest(params: {
  url: string
  method: string
  headers: Record<string, string>
  bodyBuffer: Buffer | null
  timeoutMs: number
  allowInsecureLocalhost: boolean
  signal?: AbortSignal
}): Promise<{
  status: number
  statusText: string
  headers: Record<string, string>
  setCookies: string[]
  body: string
  bodyTruncated: boolean
  isBinary: boolean
  bodyBase64?: string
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
      'User-Agent': 'Orca-API-Studio/1.0.0',
      ...params.headers
    }

    const bodyBuf =
      params.bodyBuffer && !['GET', 'HEAD'].includes(params.method.toUpperCase())
        ? params.bodyBuffer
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
        const rawSetCookies: string[] = []
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue
          if (k.toLowerCase() === 'set-cookie') {
            if (Array.isArray(v)) rawSetCookies.push(...v)
            else rawSetCookies.push(v)
          }
          headers[k] = Array.isArray(v) ? v.join(', ') : v
        }
        const encoding = res.headers['content-encoding']
        const ctHeader = headers['content-type'] || ''
        const binary = isBinaryContentType(ctHeader)
        let body = ''
        let bodyBase64: string | undefined
        if (binary) {
          body = `[Binary ${ctHeader || 'application/octet-stream'} — ${totalBytes} bytes]`
          if (combined.byteLength <= MAX_BINARY_PREVIEW_BYTES && !truncated) {
            bodyBase64 = combined.toString('base64')
          }
        } else {
          body = truncated
            ? combined.toString('utf8')
            : decodeBody(combined, Array.isArray(encoding) ? encoding[0] : encoding)
        }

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
          setCookies: rawSetCookies,
          body,
          bodyTruncated: truncated,
          isBinary: binary,
          ...(bodyBase64 ? { bodyBase64 } : {}),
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

    const onAbort = () => req.destroy(new Error('Request cancelled'))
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
  setCookies: string[]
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
  if (
    options.cookieHeader &&
    !Object.keys(resolvedHeaders).some((k) => k.toLowerCase() === 'cookie')
  ) {
    resolvedHeaders['Cookie'] = options.cookieHeader
  }

  let resolvedBody = ''
  let bodyBuffer: Buffer | null = null
  const startedAt = Date.now()
  const redirects: RedirectHop[] = []
  const allSetCookies: string[] = []
  let currentUrl = resolvedUrl
  let currentMethod = request.method

  try {
    if (request.bodyKind === 'multipart' && request.formFields && request.formFields.length > 0) {
      const mp = buildMultipartBody(request.formFields, options.variables, options.workspaceRoot)
      bodyBuffer = mp.buffer
      resolvedBody = mp.summary
      // Replace any user Content-Type so boundary matches exact multipart buffer
      for (const k of Object.keys(resolvedHeaders)) {
        if (k.toLowerCase() === 'content-type') delete resolvedHeaders[k]
      }
      resolvedHeaders['Content-Type'] = mp.contentType
    } else if (request.bodyKind === 'form' && request.formFields && request.formFields.length > 0) {
      resolvedBody = request.formFields
        .filter((f) => f.enabled && f.key.trim())
        .map(
          (f) =>
            `${encodeURIComponent(f.key.trim())}=${encodeURIComponent(resolveTemplate(f.value, options.variables))}`
        )
        .join('&')
      bodyBuffer = resolvedBody ? Buffer.from(resolvedBody, 'utf8') : null
      if (!Object.keys(resolvedHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        resolvedHeaders['Content-Type'] = 'application/x-www-form-urlencoded'
      }
    } else {
      resolvedBody = resolveTemplate(request.body || '', options.variables)
      bodyBuffer = resolvedBody ? Buffer.from(resolvedBody, 'utf8') : null
    }

    let currentBuf = bodyBuffer
    let lastResult = await performSingleRequest({
      url: currentUrl,
      method: currentMethod,
      headers: resolvedHeaders,
      bodyBuffer: currentBuf,
      timeoutMs: options.timeoutMs,
      allowInsecureLocalhost: options.allowInsecureLocalhost,
      signal: options.signal
    })
    allSetCookies.push(...lastResult.setCookies)

    while (
      options.followRedirects &&
      redirects.length < MAX_REDIRECTS &&
      [301, 302, 303, 307, 308].includes(lastResult.status) &&
      lastResult.headers['location']
    ) {
      const nextUrl = new URL(lastResult.headers['location'], currentUrl).toString()
      redirects.push({ status: lastResult.status, from: currentUrl, to: nextUrl })
      if (
        lastResult.status === 303 ||
        ((lastResult.status === 301 || lastResult.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET'
        currentBuf = null
      }
      currentUrl = nextUrl
      lastResult = await performSingleRequest({
        url: currentUrl,
        method: currentMethod,
        headers: resolvedHeaders,
        bodyBuffer: currentBuf,
        timeoutMs: options.timeoutMs,
        allowInsecureLocalhost: options.allowInsecureLocalhost,
        signal: options.signal
      })
      allSetCookies.push(...lastResult.setCookies)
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
      ...(lastResult.isBinary ? { isBinary: true } : {}),
      ...(lastResult.bodyBase64 ? { bodyBase64: lastResult.bodyBase64 } : {}),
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
        // Non-JSON response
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
      setCookies: allSetCookies,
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
      errorHint: diagnoseNetworkError(msg, currentUrl),
      timestamp: startedAt
    }
    return {
      resolvedUrl,
      resolvedHeaders,
      resolvedBody,
      setCookies: allSetCookies,
      response
    }
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return roundMs(sorted[idx])
}

export async function runHttpBenchmark(
  request: HttpRequestBlock,
  options: ExecuteOptions,
  totalRequests: number,
  concurrency: number
): Promise<BenchmarkResult> {
  const count = Math.min(100, Math.max(1, Math.round(totalRequests)))
  const workers = Math.min(10, Math.max(1, Math.min(count, Math.round(concurrency))))
  const latencies: number[] = []
  const statusCounts: Record<string, number> = {}
  let okCount = 0
  let errorCount = 0
  let nextIdx = 0
  let resolvedUrl = request.url

  const startedAt = performance.now()
  const runWorker = async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= count || options.signal?.aborted) break
      const res = await executeHttpRequest(request, options)
      resolvedUrl = res.resolvedUrl
      latencies.push(res.response.timing.totalMs)
      const stKey = res.response.status ? String(res.response.status) : 'ERR'
      statusCounts[stKey] = (statusCounts[stKey] || 0) + 1
      if (res.response.ok) okCount += 1
      else errorCount += 1
    }
  }

  await Promise.all(Array.from({ length: workers }, () => runWorker()))
  const durationMs = roundMs(Math.max(1, performance.now() - startedAt))
  latencies.sort((a, b) => a - b)
  const sum = latencies.reduce((a, b) => a + b, 0)

  return {
    url: resolvedUrl,
    method: request.method,
    totalRequests: latencies.length,
    concurrency: workers,
    okCount,
    errorCount,
    durationMs,
    rps: roundMs((latencies.length / durationMs) * 1000),
    minMs: latencies.length ? roundMs(latencies[0]) : 0,
    avgMs: latencies.length ? roundMs(sum / latencies.length) : 0,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    maxMs: latencies.length ? roundMs(latencies[latencies.length - 1]) : 0,
    statusCounts
  }
}
