import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as path from 'node:path'
import * as tls from 'node:tls'
import * as zlib from 'node:zlib'
import {
  appendQueryParamSafe,
  buildEffectiveHeaders,
  resolveTemplate
} from '../shared/http-parser'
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
  proxyUrl?: string | null
  customCaPath?: string | null
  clientCertPath?: string | null
  clientKeyPath?: string | null
  skipTemplate?: boolean
  cookieHeader?: string | null
  getCookieHeader?: (url: string) => string | null
  storeSetCookies?: (url: string, setCookies: string[]) => void
  signal?: AbortSignal
}

const MAX_PEM_FILE_BYTES = 1024 * 1024

function nodeHmac(alg: string, secret: string, data: string): string {
  return crypto.createHmac(alg, secret).update(data, 'utf8').digest('hex')
}

export function resolveTemplateNode(input: string, variables: Record<string, string>): string {
  return resolveTemplate(input, variables, { hmac: nodeHmac })
}

export function loadWorkspacePemFile(
  relPath: string | null | undefined,
  workspaceRoot?: string | null,
  label = 'PEM file'
): Buffer | undefined {
  const clean = (relPath || '').trim()
  if (!clean) return undefined
  if (!workspaceRoot) {
    throw new Error(`${label} requires an active local workspace.`)
  }
  const realRoot = fs.realpathSync(workspaceRoot)
  if (path.isAbsolute(clean)) {
    throw new Error(`${label} path must be relative to the active workspace.`)
  }
  const candidate = path.resolve(realRoot, clean)
  if (!fs.existsSync(candidate)) {
    throw new Error(`${label} not found: ${clean}`)
  }
  const realTarget = fs.realpathSync(candidate)
  const rel = path.relative(realRoot, realTarget)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${label} path must stay inside the active workspace.`)
  }
  const stat = fs.statSync(realTarget)
  if (!stat.isFile() || stat.size > MAX_PEM_FILE_BYTES) {
    throw new Error(`${label} must be a regular file under 1 MB.`)
  }
  return fs.readFileSync(realTarget)
}

async function openProxyConnectTunnel(
  proxyParsed: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ socket: net.Socket; detachEarlyError: () => void }> {
  if (signal?.aborted) {
    throw new Error('Request cancelled')
  }
  return await new Promise((resolve, reject) => {
    let settled = false
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`
    }
    if (proxyParsed.username || proxyParsed.password) {
      const cred = Buffer.from(
        `${decodeURIComponent(proxyParsed.username)}:${decodeURIComponent(proxyParsed.password)}`,
        'utf8'
      ).toString('base64')
      headers['Proxy-Authorization'] = `Basic ${cred}`
    }
    const proxyTransport = proxyParsed.protocol === 'https:' ? https : http
    const proxyReq = proxyTransport.request({
      host: proxyParsed.hostname,
      port: proxyParsed.port ? Number(proxyParsed.port) : proxyParsed.protocol === 'https:' ? 443 : 80,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs
    })
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      proxyReq.removeAllListeners('connect')
      proxyReq.removeAllListeners('timeout')
      proxyReq.removeAllListeners('error')
      proxyReq.on('error', () => {
        // absorb late error events emitted by proxyReq.destroy() after settlement
      })
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onAbort = () => {
      fail(new Error('Request cancelled'))
      proxyReq.destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    proxyReq.once('connect', (res, socket) => {
      if (settled) {
        socket.destroy()
        return
      }
      settled = true
      cleanup()
      socket.setTimeout(0)
      if (signal?.aborted) {
        socket.destroy()
        reject(new Error('Request cancelled'))
        return
      }
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
        const earlyErr = () => {
          socket.destroy()
        }
        socket.on('error', earlyErr)
        resolve({
          socket,
          detachEarlyError: () => socket.off('error', earlyErr)
        })
      } else {
        socket.destroy()
        reject(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode || 0}`))
      }
    })
    proxyReq.once('timeout', () => {
      const err = new Error(`Proxy tunnel timed out after ${timeoutMs}ms`)
      proxyReq.destroy(err)
      fail(err)
    })
    proxyReq.once('error', (err) => {
      fail(err instanceof Error ? err : new Error(String(err)))
    })
    proxyReq.end()
  })
}

const MAX_BODY_CAPTURE_BYTES = 512 * 1024
const MAX_RAW_DRAIN_BYTES = 4 * 1024 * 1024
const MAX_BINARY_PREVIEW_BYTES = 256 * 1024
const MAX_REDIRECTS = 10
const MAX_UPLOAD_FILE_BYTES = 16 * 1024 * 1024

export function formatNetError(err: unknown): string {
  if (typeof AggregateError !== 'undefined' && err instanceof AggregateError) {
    const first = err.errors.find((e) => e instanceof Error && e.message)
    if (first instanceof Error) return first.message
    const code = (err as NodeJS.ErrnoException).code
    if (code) return `Network error (${code})`
  }
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code
    if (err.message) return err.message
    if (code) return `Network error (${code})`
    return err.name || 'Network error'
  }
  return String(err)
}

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
  if (
    m.includes('cert') ||
    m.includes('self signed') ||
    m.includes('unable to verify') ||
    m.includes('tls')
  ) {
    return 'TLS certificate verification failed. For local HTTPS, enable "Allow self-signed HTTPS on localhost" in API Studio Settings.'
  }
  if (m.includes('timed out') || m.includes('etimedout')) {
    return 'Request timed out. Increase "Request timeout (ms)" in API Studio Settings or verify the server handler responds.'
  }
  if (m.includes('econnreset') || m.includes('socket hang up') || m.includes('epipe')) {
    return 'Server closed the connection unexpectedly (ECONNRESET). Check server logs for a crash, payload size limit, or TLS mismatch.'
  }
  if (m.includes('invalid url') || m.includes('err_invalid_url')) {
    return 'Malformed URL. Check for unresolved {{variables}} or missing http:// / https:// prefix.'
  }
  if (m.includes('cancelled') || m.includes('abort')) {
    return 'Request was cancelled.'
  }
  if (m.includes('redirect')) {
    return 'Check the server redirect rules or disable "Follow HTTP redirects" in API Studio Settings.'
  }
  return 'Verify the URL scheme (http/https), network connectivity, and server logs.'
}

export function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

function roundMs(n: number): number {
  return Math.max(0, Math.round(n * 10) / 10)
}

function createDecompressor(encoding: string | undefined): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  const enc = (encoding || '').toLowerCase().trim()
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip()
  if (enc === 'deflate') return zlib.createInflate()
  if (enc === 'br') return zlib.createBrotliDecompress()
  return null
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

function resolveSafeUploadPath(cleanPath: string, workspaceRoot?: string | null): string {
  if (!workspaceRoot) {
    throw new Error('File uploads require an active local workspace.')
  }
  const realRoot = fs.realpathSync(workspaceRoot)
  if (path.isAbsolute(cleanPath)) {
    throw new Error('Upload file path must be relative to the active workspace.')
  }
  const candidate = path.resolve(realRoot, cleanPath)
  if (!fs.existsSync(candidate)) {
    throw new Error(`Upload file not found: ${cleanPath}`)
  }
  const realTarget = fs.realpathSync(candidate)
  const rel = path.relative(realRoot, realTarget)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Upload file path must stay inside the active workspace.')
  }
  const stat = fs.statSync(realTarget)
  if (!stat.isFile()) {
    throw new Error(`Upload target must be a regular file: ${cleanPath}`)
  }
  if (stat.size > MAX_UPLOAD_FILE_BYTES) {
    throw new Error(`Upload file exceeds 16 MB limit: ${path.basename(realTarget)}`)
  }
  return realTarget
}

function buildMultipartBody(
  fields: FormFieldRow[],
  variables: Record<string, string>,
  workspaceRoot?: string | null,
  skipTemplate = false
): { buffer: Buffer; contentType: string; summary: string } {
  const boundary = `----OrcaApiStudio${Date.now().toString(16)}${Math.random().toString(16).slice(2, 8)}`
  const parts: Buffer[] = []
  const summaryLines: string[] = []
  const resolveVal = (s: string) => (skipTemplate ? s : resolveTemplateNode(s, variables))

  for (const field of fields) {
    if (!field.enabled || !field.key.trim()) continue
    const fieldName = resolveVal(field.key.trim()).replace(/["\r\n]/g, '')
    const resolvedVal = resolveVal(field.value)

    if (field.kind === 'file') {
      const cleanPath = resolvedVal.replace(/^@/, '').trim()
      const filePath = resolveSafeUploadPath(cleanPath, workspaceRoot)
      const fileData = fs.readFileSync(filePath)
      const fileName = path.basename(filePath).replace(/["\r\n]/g, '')
      const mime = guessMime(fileName)
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`,
          'utf8'
        ),
        fileData,
        Buffer.from('\r\n', 'utf8')
      )
      summaryLines.push(`${fieldName}=@${fileName} (${fileData.byteLength} bytes)`)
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

function unescapeBracketKey(raw: string, quote: string): string {
  return raw.replace(new RegExp(`\\\\([${quote}\\\\])`, 'g'), '$1')
}

function resolveJsonPath(obj: unknown, pathExpr: string): { found: boolean; value: unknown } {
  const normalized = pathExpr.replace(/^\$\.?/, '')
  if (!normalized) return { found: true, value: obj }
  const segments: (string | number)[] = []
  const tokenRe = /\["((?:\\.|[^"\\])*)"\]|\['((?:\\.|[^'\\])*)'\]|\[(\d+)\]|([^.[\]]+)/g
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(normalized)) !== null) {
    if (m[1] !== undefined) segments.push(unescapeBracketKey(m[1], '"'))
    else if (m[2] !== undefined) segments.push(unescapeBracketKey(m[2], "'"))
    else if (m[3] !== undefined) segments.push(Number(m[3]))
    else if (m[4] !== undefined) segments.push(m[4])
  }
  let cur: unknown = obj
  for (const seg of segments) {
    if (cur === null || cur === undefined) return { found: false, value: undefined }
    if (typeof seg === 'number') {
      if (!Array.isArray(cur) || seg >= cur.length) return { found: false, value: undefined }
      cur = cur[seg]
    } else {
      if (typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, seg)) {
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

function safeActualString(value: unknown): string {
  if (typeof value === 'string') return value
  const s = JSON.stringify(value)
  return s === undefined ? String(value) : s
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
        passed: Number.isFinite(exp) && compareNumber(response.status, op, exp),
        actual: String(response.status)
      }
    }
    if (rule.kind === 'time') {
      const exp = Number(rule.expected)
      const op = rule.operator || '<'
      return {
        rule: rule.raw,
        passed: Number.isFinite(exp) && compareNumber(response.timing.totalMs, op, exp),
        actual: `${response.timing.totalMs}ms`
      }
    }
    if (rule.kind === 'header') {
      const key = (rule.target || '').toLowerCase()
      const foundEntry = Object.entries(response.headers).find(([k]) => k.toLowerCase() === key)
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
          actual: found ? safeActualString(value) : '(missing)'
        }
      }
      if (!found) return { rule: rule.raw, passed: false, actual: '(missing)' }
      const actualStr = safeActualString(value)
      let passed = false
      const hasNumericExpected =
        rule.expected.trim() !== '' && Number.isFinite(Number(rule.expected))
      if (op === 'contains') {
        passed = actualStr.toLowerCase().includes(rule.expected.toLowerCase())
      } else if (typeof value === 'number' && hasNumericExpected) {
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
  proxyUrl?: string | null
  ca?: Buffer
  cert?: Buffer
  key?: Buffer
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
  if (params.signal?.aborted) {
    throw new Error('Request cancelled')
  }

  const parsedUrl = new URL(params.url)
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`)
  }
  const isHttps = parsedUrl.protocol === 'https:'
  const proxyRaw = (params.proxyUrl || '').trim()
  let proxyParsed: URL | null = null
  if (proxyRaw) {
    proxyParsed = new URL(proxyRaw)
    if (proxyParsed.protocol !== 'http:' && proxyParsed.protocol !== 'https:') {
      throw new Error(`Unsupported proxy protocol: ${proxyParsed.protocol}`)
    }
  }

  let tunnel: { socket: net.Socket; detachEarlyError: () => void } | undefined
  if (proxyParsed && isHttps) {
    const targetPort = parsedUrl.port ? Number(parsedUrl.port) : 443
    tunnel = await openProxyConnectTunnel(
      proxyParsed,
      parsedUrl.hostname,
      targetPort,
      params.timeoutMs,
      params.signal
    )
    if (params.signal?.aborted) {
      tunnel.socket.destroy()
      throw new Error('Request cancelled')
    }
  }

  const transport =
    proxyParsed && !isHttps
      ? proxyParsed.protocol === 'https:'
        ? https
        : http
      : isHttps
        ? https
        : http

  return await new Promise((resolve, reject) => {
    let settled = false
    const done = (err: unknown, val?: Awaited<ReturnType<typeof performSingleRequest>>) => {
      if (settled) return
      settled = true
      if (err) {
        tunnel?.socket.destroy()
        reject(err)
      } else {
        resolve(val!)
      }
    }

    const t0 = performance.now()
    let tLookup = t0
    let tConnect = t0
    let tTls = t0
    let tFirstByte = t0

    const reqHeaders: Record<string, string> = {
      'Accept-Encoding': 'gzip, deflate, br',
      'User-Agent': 'Orca-API-Studio/1.1.0',
      ...params.headers
    }

    const bodyBuf =
      params.bodyBuffer && !['GET', 'HEAD'].includes(params.method.toUpperCase())
        ? params.bodyBuffer
        : null
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(bodyBuf.byteLength)
    }

    let reqOptions: https.RequestOptions
    if (proxyParsed && !isHttps) {
      if (proxyParsed.username || proxyParsed.password) {
        const cred = Buffer.from(
          `${decodeURIComponent(proxyParsed.username)}:${decodeURIComponent(proxyParsed.password)}`,
          'utf8'
        ).toString('base64')
        reqHeaders['Proxy-Authorization'] = `Basic ${cred}`
      }
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host')) {
        reqHeaders['Host'] = parsedUrl.host
      }
      reqOptions = {
        hostname: proxyParsed.hostname,
        port: proxyParsed.port ? Number(proxyParsed.port) : proxyParsed.protocol === 'https:' ? 443 : 80,
        method: params.method,
        path: parsedUrl.toString(),
        headers: reqHeaders,
        timeout: params.timeoutMs
      }
    } else if (tunnel && isHttps) {
      const allowInsecure = Boolean(
        params.allowInsecureLocalhost && isLocalHostname(parsedUrl.hostname)
      )
      const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, '')
      const servername = net.isIP(rawHost) ? undefined : rawHost
      reqOptions = {
        host: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: params.method,
        headers: reqHeaders,
        timeout: params.timeoutMs,
        agent: false,
        createConnection: () => {
          tunnel!.detachEarlyError()
          return tls.connect({
            socket: tunnel!.socket,
            ...(servername ? { servername } : {}),
            ...(params.ca ? { ca: params.ca } : {}),
            ...(params.cert ? { cert: params.cert } : {}),
            ...(params.key ? { key: params.key } : {}),
            ...(allowInsecure ? { rejectUnauthorized: false } : {})
          })
        }
      }
    } else {
      reqOptions = {
        method: params.method,
        headers: reqHeaders,
        timeout: params.timeoutMs
      }
    }

    if (isHttps) {
      if (params.ca) reqOptions.ca = params.ca
      if (params.cert) reqOptions.cert = params.cert
      if (params.key) reqOptions.key = params.key
      if (params.allowInsecureLocalhost && isLocalHostname(parsedUrl.hostname)) {
        reqOptions.rejectUnauthorized = false
      }
    }

    const onResponse = (res: http.IncomingMessage) => {
      tFirstByte = performance.now()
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

      const rawEncoding = res.headers['content-encoding']
      const encStr = Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding
      const ctHeader = headers['content-type'] || ''
      const binary = isBinaryContentType(ctHeader)

      const decodedChunks: Buffer[] = []
      const rawFallbackChunks: Buffer[] = []
      let capturedBytes = 0
      let rawBytes = 0
      let decodedTotalBytes = 0
      let truncated = false
      let stoppedEarly = false

      const finish = (useRawFallback = false) => {
        const tEnd = performance.now()
        const combined = Buffer.concat(useRawFallback ? rawFallbackChunks : decodedChunks)
        const reportedBytes = useRawFallback ? rawBytes : Math.max(rawBytes, decodedTotalBytes)
        let body = ''
        let bodyBase64: string | undefined
        if (binary) {
          body = `[Binary ${ctHeader || 'application/octet-stream'} — ${reportedBytes} bytes]`
          if (combined.byteLength <= MAX_BINARY_PREVIEW_BYTES && !truncated) {
            bodyBase64 = combined.toString('base64')
          }
        } else {
          body = combined.toString('utf8')
        }

        const dnsMs = roundMs(tLookup - t0)
        const tcpMs = roundMs(tConnect - tLookup)
        const tlsMs = isHttps ? roundMs(Math.max(0, tTls - tConnect)) : 0
        const handshakeEnd = isHttps ? Math.max(tTls, tConnect) : tConnect
        const ttfbMs = roundMs(Math.max(0, tFirstByte - handshakeEnd))
        const downloadMs = roundMs(Math.max(0, tEnd - tFirstByte))
        const totalMs = roundMs(tEnd - t0)

        done(null, {
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          headers,
          setCookies: rawSetCookies,
          body,
          bodyTruncated: truncated,
          isBinary: binary,
          ...(bodyBase64 ? { bodyBase64 } : {}),
          sizeBytes: reportedBytes,
          timing: { dnsMs, tcpMs, tlsMs, ttfbMs, downloadMs, totalMs }
        })
      }

      const decomp = createDecompressor(encStr)

      if (decomp) {
        let decompFailed = false
        const pushDecoded = (chunk: Buffer) => {
          decodedTotalBytes += chunk.byteLength
          if (capturedBytes < MAX_BODY_CAPTURE_BYTES) {
            const rem = MAX_BODY_CAPTURE_BYTES - capturedBytes
            if (chunk.byteLength <= rem) {
              decodedChunks.push(chunk)
              capturedBytes += chunk.byteLength
            } else {
              decodedChunks.push(chunk.subarray(0, rem))
              capturedBytes += rem
              truncated = true
            }
          } else {
            truncated = true
          }
          // Stop gzip bomb / infinite compressed stream safely once cap reached
          if (decodedTotalBytes > MAX_BODY_CAPTURE_BYTES * 2 && !stoppedEarly) {
            stoppedEarly = true
            truncated = true
            res.unpipe(decomp)
            decomp.destroy()
            res.destroy()
            finish(false)
          }
        }

        decomp.on('data', pushDecoded)
        decomp.on('end', () => {
          if (!decompFailed && !stoppedEarly) finish(false)
        })
        decomp.on('error', () => {
          if (stoppedEarly) return
          decompFailed = true
          // Wait for res to finish if still open, or finish immediately with raw bytes
          if (res.readableEnded || res.destroyed) finish(true)
        })

        res.on('data', (chunk: Buffer) => {
          rawBytes += chunk.byteLength
          if (rawFallbackChunks.reduce((s, c) => s + c.byteLength, 0) < MAX_BODY_CAPTURE_BYTES) {
            rawFallbackChunks.push(chunk)
          }
          if (rawBytes > MAX_RAW_DRAIN_BYTES && !stoppedEarly) {
            stoppedEarly = true
            truncated = true
            res.destroy()
            decomp.destroy()
            finish(decompFailed)
            return
          }
          if (!decompFailed && !stoppedEarly) {
            decomp.write(chunk)
          }
        })
        res.on('end', () => {
          if (stoppedEarly) return
          if (decompFailed) finish(true)
          else decomp.end()
        })
        res.on('error', (err) => {
          if (!stoppedEarly) done(err)
        })
      } else {
        res.on('data', (chunk: Buffer) => {
          rawBytes += chunk.byteLength
          decodedTotalBytes = rawBytes
          if (capturedBytes < MAX_BODY_CAPTURE_BYTES) {
            const remaining = MAX_BODY_CAPTURE_BYTES - capturedBytes
            if (chunk.byteLength <= remaining) {
              decodedChunks.push(chunk)
              capturedBytes += chunk.byteLength
            } else {
              decodedChunks.push(chunk.subarray(0, remaining))
              capturedBytes += remaining
              truncated = true
            }
          } else {
            truncated = true
          }
          if (rawBytes > MAX_RAW_DRAIN_BYTES && !stoppedEarly) {
            stoppedEarly = true
            truncated = true
            res.destroy()
            finish(false)
          }
        })
        res.on('end', () => {
          if (!stoppedEarly) finish(false)
        })
        res.on('error', (err) => {
          if (!stoppedEarly) done(err)
        })
      }
    }

    const req = proxyParsed
      ? transport.request(reqOptions, onResponse)
      : transport.request(parsedUrl, reqOptions, onResponse)

    // Prevent EventEmitter listener leak on reused keep-alive sockets
    req.on('socket', (socket) => {
      if (!socket.connecting) return
      const onLookup = () => {
        tLookup = performance.now()
      }
      const onConnect = () => {
        tConnect = performance.now()
        if (!isHttps) tTls = tConnect
      }
      const onSecure = () => {
        tTls = performance.now()
      }
      socket.once('lookup', onLookup)
      socket.once('connect', onConnect)
      socket.once('secureConnect', onSecure)
      req.once('close', () => {
        socket.off('lookup', onLookup)
        socket.off('connect', onConnect)
        socket.off('secureConnect', onSecure)
      })
    })

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${params.timeoutMs}ms`))
    })
    req.on('error', (err) => done(err))

    const onAbort = () => req.destroy(new Error('Request cancelled'))
    if (params.signal) {
      params.signal.addEventListener('abort', onAbort, { once: true })
      req.once('close', () => params.signal?.removeEventListener('abort', onAbort))
    }

    if (bodyBuf) req.write(bodyBuf)
    req.end()
  })
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, nameLower: string): void {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === nameLower) delete headers[k]
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new Error('Request cancelled'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Request cancelled'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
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
  const sleepMs = Math.min(60_000, Math.max(0, Math.round(request.sleepMs || 0)))
  const maxRetries = Math.min(10, Math.max(0, Math.round(request.retryCount || 0)))
  const baseDelayMs = Math.min(30_000, Math.max(50, Math.round(request.retryDelayMs || 500)))

  if (sleepMs > 0) {
    try {
      await abortableSleep(sleepMs, options.signal)
    } catch (err) {
      const msg = formatNetError(err)
      return {
        resolvedUrl: request.url,
        resolvedHeaders: {},
        resolvedBody: '',
        setCookies: [],
        response: {
          ok: false,
          status: 0,
          statusText: 'Cancelled',
          url: request.url,
          method: request.method,
          headers: {},
          body: '',
          bodyTruncated: false,
          contentType: '',
          sizeBytes: 0,
          timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
          redirects: [],
          assertions: (request.expects || []).map((rule) => ({
            rule: rule.raw,
            passed: false,
            actual: msg
          })),
          error: msg,
          errorHint: diagnoseNetworkError(msg, request.url),
          timestamp: Date.now()
        }
      }
    }
  }

  let attempt = 0
  while (true) {
    attempt += 1
    const result = await executeHttpRequestOnce(request, options)
    if (attempt > 1) {
      result.response.attempts = attempt
    }
    if (attempt > maxRetries || options.signal?.aborted) {
      return result
    }
    const r = result.response
    const hasFailedAssertion = r.assertions.some((a) => !a.passed)
    const shouldRetry =
      Boolean(r.error && !/cancel|abort/i.test(r.error)) ||
      r.status === 429 ||
      r.status >= 500 ||
      hasFailedAssertion
    if (!shouldRetry) {
      return result
    }
    const retryAfterRaw = r.headers['retry-after']
    const retryAfterSec = retryAfterRaw && /^\d+$/.test(retryAfterRaw.trim()) ? Number(retryAfterRaw.trim()) : 0
    const delayMs =
      retryAfterSec > 0
        ? Math.min(10_000, retryAfterSec * 1000)
        : Math.min(30_000, baseDelayMs * attempt)
    try {
      await abortableSleep(delayMs, options.signal)
    } catch {
      return result
    }
  }
}

async function executeHttpRequestOnce(
  request: HttpRequestBlock,
  options: ExecuteOptions
): Promise<{
  resolvedUrl: string
  resolvedHeaders: Record<string, string>
  resolvedBody: string
  setCookies: string[]
  response: HttpResponseRecord
}> {
  const tpl = (s: string) => (options.skipTemplate ? s : resolveTemplateNode(s, options.variables))
  let resolvedUrl = tpl(request.url.trim())
  if (!/^https?:\/\//i.test(resolvedUrl)) {
    resolvedUrl = `http://${resolvedUrl}`
  }
  const auth = request.auth || { type: 'none' }
  if (auth.type === 'apikey' && auth.in === 'query' && auth.key.trim()) {
    resolvedUrl = appendQueryParamSafe(
      resolvedUrl,
      auth.key.trim(),
      tpl(auth.value)
    )
  }

  let initialHeaders: Record<string, string>
  if (options.skipTemplate) {
    initialHeaders = {}
    for (const h of request.headers || []) {
      if (h.enabled && h.key.trim()) initialHeaders[h.key.trim()] = h.value
    }
  } else {
    initialHeaders = buildEffectiveHeaders(request, options.variables, { hmac: nodeHmac })
  }
  const userProvidedCookie = Object.keys(initialHeaders).some(
    (k) => k.toLowerCase() === 'cookie'
  )
  const initialCookie =
    !userProvidedCookie
      ? options.getCookieHeader
        ? options.getCookieHeader(resolvedUrl)
        : options.cookieHeader || null
      : null
  if (initialCookie) {
    initialHeaders['Cookie'] = initialCookie
  }

  // Keep snapshot of first hop headers for history
  const resolvedHeaders: Record<string, string> = { ...initialHeaders }
  const hopHeaders: Record<string, string> = { ...initialHeaders }

  let resolvedBody = ''
  let bodyBuffer: Buffer | null = null
  const startedAt = Date.now()
  const redirects: RedirectHop[] = []
  const allSetCookies: string[] = []
  let currentUrl = resolvedUrl
  let currentMethod = request.method

  // Overall deadline across all redirect hops
  const deadlineAc = new AbortController()
  let timedOutOverall = false
  const deadlineTimer = setTimeout(() => {
    timedOutOverall = true
    deadlineAc.abort()
  }, Math.max(100, options.timeoutMs))
  const onExternalAbort = () => deadlineAc.abort()
  if (options.signal) {
    if (options.signal.aborted) deadlineAc.abort()
    else options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  try {
    const caBuf = loadWorkspacePemFile(options.customCaPath, options.workspaceRoot, 'Custom CA file')
    const certBuf = loadWorkspacePemFile(
      options.clientCertPath,
      options.workspaceRoot,
      'Client certificate file'
    )
    const keyBuf = loadWorkspacePemFile(
      options.clientKeyPath,
      options.workspaceRoot,
      'Client key file'
    )

    if (request.bodyKind === 'multipart') {
      const fields = request.formFields || []
      const mp = buildMultipartBody(
        fields,
        options.variables,
        options.workspaceRoot,
        Boolean(options.skipTemplate)
      )
      bodyBuffer = mp.buffer
      resolvedBody = mp.summary
      deleteHeaderCaseInsensitive(hopHeaders, 'content-type')
      deleteHeaderCaseInsensitive(resolvedHeaders, 'content-type')
      hopHeaders['Content-Type'] = mp.contentType
      resolvedHeaders['Content-Type'] = mp.contentType
    } else if (request.bodyKind === 'form') {
      const fields = request.formFields || []
      resolvedBody = fields
        .filter((f) => f.enabled && f.key.trim())
        .map(
          (f) =>
            `${encodeURIComponent(tpl(f.key.trim()))}=${encodeURIComponent(tpl(f.value))}`
        )
        .join('&')
      bodyBuffer = resolvedBody ? Buffer.from(resolvedBody, 'utf8') : null
      deleteHeaderCaseInsensitive(hopHeaders, 'content-type')
      deleteHeaderCaseInsensitive(resolvedHeaders, 'content-type')
      hopHeaders['Content-Type'] = 'application/x-www-form-urlencoded'
      resolvedHeaders['Content-Type'] = 'application/x-www-form-urlencoded'
    } else {
      resolvedBody = tpl(request.body || '')
      bodyBuffer = resolvedBody ? Buffer.from(resolvedBody, 'utf8') : null
    }

    let currentBuf = bodyBuffer
    const visited = new Set<string>([`${currentMethod} ${currentUrl}`])

    let lastResult = await performSingleRequest({
      url: currentUrl,
      method: currentMethod,
      headers: hopHeaders,
      bodyBuffer: currentBuf,
      timeoutMs: options.timeoutMs,
      allowInsecureLocalhost: options.allowInsecureLocalhost,
      proxyUrl: options.proxyUrl,
      ca: caBuf,
      cert: certBuf,
      key: keyBuf,
      signal: deadlineAc.signal
    })
    if (lastResult.setCookies.length > 0) {
      allSetCookies.push(...lastResult.setCookies)
      options.storeSetCookies?.(currentUrl, lastResult.setCookies)
    }

    const apiKeyHeaderLower =
      auth.type === 'apikey' && auth.in === 'header' && auth.key.trim()
        ? auth.key.trim().toLowerCase()
        : null

    while (
      options.followRedirects &&
      redirects.length < MAX_REDIRECTS &&
      [301, 302, 303, 307, 308].includes(lastResult.status) &&
      lastResult.headers['location']
    ) {
      const prevParsed = new URL(currentUrl)
      const nextParsed = new URL(lastResult.headers['location'], currentUrl)
      if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
        throw new Error(`Blocked redirect to unsupported protocol: ${nextParsed.protocol}`)
      }
      const nextUrl = nextParsed.toString()
      redirects.push({ status: lastResult.status, from: currentUrl, to: nextUrl })

      const isCrossOrigin = nextParsed.origin !== prevParsed.origin
      if (isCrossOrigin) {
        deleteHeaderCaseInsensitive(hopHeaders, 'authorization')
        deleteHeaderCaseInsensitive(hopHeaders, 'proxy-authorization')
        deleteHeaderCaseInsensitive(hopHeaders, 'cookie')
        deleteHeaderCaseInsensitive(hopHeaders, 'host')
        if (apiKeyHeaderLower) deleteHeaderCaseInsensitive(hopHeaders, apiKeyHeaderLower)
      }

      if (
        (lastResult.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
        ((lastResult.status === 301 || lastResult.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET'
        currentBuf = null
        deleteHeaderCaseInsensitive(hopHeaders, 'content-length')
        deleteHeaderCaseInsensitive(hopHeaders, 'content-type')
        deleteHeaderCaseInsensitive(hopHeaders, 'content-encoding')
        deleteHeaderCaseInsensitive(hopHeaders, 'content-language')
        deleteHeaderCaseInsensitive(hopHeaders, 'transfer-encoding')
      }

      // Recompute cookies for redirect hop from cookie jar (respecting manual same-origin Cookie)
      if (options.getCookieHeader) {
        if (isCrossOrigin || !userProvidedCookie) {
          deleteHeaderCaseInsensitive(hopHeaders, 'cookie')
          const hopCookie = options.getCookieHeader(nextUrl)
          if (hopCookie) hopHeaders['Cookie'] = hopCookie
        }
      }

      const visitKey = `${currentMethod} ${nextUrl}`
      if (visited.has(visitKey)) {
        throw new Error(`Redirect loop detected at ${nextUrl}`)
      }
      visited.add(visitKey)
      currentUrl = nextUrl

      const remainingMs = Math.max(100, options.timeoutMs - (Date.now() - startedAt))
      lastResult = await performSingleRequest({
        url: currentUrl,
        method: currentMethod,
        headers: hopHeaders,
        bodyBuffer: currentBuf,
        timeoutMs: remainingMs,
        allowInsecureLocalhost: options.allowInsecureLocalhost,
        proxyUrl: options.proxyUrl,
        ca: caBuf,
        cert: certBuf,
        key: keyBuf,
        signal: deadlineAc.signal
      })
      if (lastResult.setCookies.length > 0) {
        allSetCookies.push(...lastResult.setCookies)
        options.storeSetCookies?.(currentUrl, lastResult.setCookies)
      }
    }

    if (
      options.followRedirects &&
      redirects.length >= MAX_REDIRECTS &&
      [301, 302, 303, 307, 308].includes(lastResult.status) &&
      lastResult.headers['location']
    ) {
      throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS})`)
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
    if (request.captures && request.captures.length > 0) {
      let parsedBody: unknown = undefined
      let bodyParsed = false
      const getParsedBody = () => {
        if (!bodyParsed) {
          bodyParsed = true
          try {
            parsedBody = baseResponse.body ? JSON.parse(baseResponse.body) : undefined
          } catch {
            parsedBody = undefined
          }
        }
        return parsedBody
      }
      for (const cap of request.captures) {
        const expr = (cap.jsonPath || '').trim()
        if (!cap.varName.trim() || !expr) continue
        if (expr.toLowerCase() === 'status') {
          capturedVars[cap.varName] = String(baseResponse.status)
        } else if (expr.toLowerCase().startsWith('header.')) {
          const targetHdr = expr.slice(7).trim().toLowerCase()
          const hit = Object.entries(baseResponse.headers).find(
            ([k]) => k.toLowerCase() === targetHdr
          )
          if (hit) capturedVars[cap.varName] = hit[1]
        } else if (expr.toLowerCase().startsWith('cookie.')) {
          const targetCk = expr.slice(7).trim()
          for (const sc of allSetCookies) {
            const firstPair = sc.split(';')[0] || ''
            const eq = firstPair.indexOf('=')
            if (eq > 0 && firstPair.slice(0, eq).trim() === targetCk) {
              capturedVars[cap.varName] = firstPair.slice(eq + 1).trim()
            }
          }
        } else {
          const json = getParsedBody()
          if (json !== undefined) {
            const { found, value } = resolveJsonPath(json, expr)
            if (found && value !== undefined && value !== null) {
              capturedVars[cap.varName] = safeActualString(value)
            }
          }
        }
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
    const rawMsg = formatNetError(err)
    const msg =
      timedOutOverall && !options.signal?.aborted
        ? `Request timed out after ${options.timeoutMs}ms`
        : rawMsg
    const isCancelled = Boolean(options.signal?.aborted) || /cancel|abort/i.test(msg)
    const response: HttpResponseRecord = {
      ok: false,
      status: 0,
      statusText: isCancelled ? 'Cancelled' : 'Network Error',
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
  } finally {
    clearTimeout(deadlineTimer)
    options.signal?.removeEventListener('abort', onExternalAbort)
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
  const safeCount = Number.isFinite(Number(totalRequests)) ? Math.round(Number(totalRequests)) : 1
  const safeConc = Number.isFinite(Number(concurrency)) ? Math.round(Number(concurrency)) : 1
  const count = Math.min(100, Math.max(1, safeCount))
  const workers = Math.min(10, Math.max(1, Math.min(count, safeConc)))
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
