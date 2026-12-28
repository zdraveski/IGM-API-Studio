import * as http from 'node:http'
import * as net from 'node:net'
import * as zlib from 'node:zlib'
import { serializeHttpDocument } from '../shared/http-parser'
import { redactBody, redactHeaders, redactUrl } from '../shared/redaction'
import type {
  HttpDocument,
  HttpMethod,
  HttpRequestBlock,
  KeyValueRow,
  ProxyRecordedEntry,
  RecordingProxyStatus
} from '../shared/types'

export type { ProxyRecordedEntry, RecordingProxyStatus }

export interface ProxyExportHttpOptions {
  includeStatic?: boolean
  excludeStatic?: boolean
  entryIds?: string[]
}

const MAX_ENTRIES = 200
const MAX_CAPTURE_BYTES = 256 * 1024
const MAX_STORED_BODY_CHARS = 16 * 1024
const MAX_STATUS_PAYLOAD_BYTES = 140 * 1024
const HTTP_UPSTREAM_TIMEOUT_MS = 30_000
const CONNECT_TIMEOUT_MS = 15_000
const MAX_STORED_HEADERS = 128
const MAX_HEADER_VALUE_CHARS = 4096
const LOOP_HEADER_LOWER = 'x-orca-proxy-hop'

const VALID_HTTP_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

const EXPORT_STRIP_HEADERS = new Set<string>([
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'connection',
  'host',
  'content-length',
  LOOP_HEADER_LOWER
])

const FORWARD_STRIP_HEADERS = new Set<string>([
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'keep-alive',
  'connection',
  'expect',
  'upgrade'
])

const STATIC_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|svg|bmp|css|scss|less|map|m?c?js|jsx|tsx?|woff2?|ttf|eot|otf|mp3|mp4|webm|ogg|wav|pdf)$/i

const STATIC_CONTENT_TYPE_RE =
  /^(?:image\/|font\/|audio\/|video\/|text\/css\b|(?:text|application)\/(?:x-)?javascript\b)/i

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function expandIpv6ToWords(rawAddr: string): number[] | null {
  let addr = rawAddr.trim().toLowerCase()
  const zoneIdx = addr.indexOf('%')
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx)
  if (!addr.includes(':')) return null

  // Convert trailing embedded dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex words
  const lastColon = addr.lastIndexOf(':')
  const tail = addr.slice(lastColon + 1)
  if (tail.includes('.')) {
    const m = tail.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
    if (!m) return null
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
    if (octets.some((o) => o < 0 || o > 255)) return null
    const wHi = ((octets[0] << 8) | octets[1]).toString(16)
    const wLo = ((octets[2] << 8) | octets[3]).toString(16)
    addr = `${addr.slice(0, lastColon + 1)}${wHi}:${wLo}`
  }

  const halves = addr.split('::')
  if (halves.length > 2) return null

  const parseGroups = (part: string): number[] | null => {
    if (!part) return []
    const tokens = part.split(':')
    const out: number[] = []
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
      out.push(parseInt(tok, 16))
    }
    return out
  }

  const left = parseGroups(halves[0])
  if (!left) return null
  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parseGroups(halves[1])
  if (!right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isLoopbackHost(rawHost: string): boolean {
  const host = stripIpv6Brackets(rawHost.trim().replace(/\.+$/, '')).toLowerCase().replace(/\.+$/, '')
  if (!host) return false
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    host === '0.0.0.0'
  ) {
    return true
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true

  if (host.includes(':')) {
    const words = expandIpv6ToWords(host)
    if (!words) return false
    const prefixZero5 =
      words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0
    if (!prefixZero5) return false
    // :: (unspecified) or ::1 (IPv6 loopback)
    if (words[5] === 0 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
      return true
    }
    // IPv4-mapped (::ffff:127.0.0.0/8, ::ffff:7f00:0..::ffff:7fff:ffff, or ::ffff:0.0.0.0)
    // and legacy IPv4-compatible (::127.0.0.0/8)
    if (words[5] === 0xffff || words[5] === 0) {
      const firstOctet = (words[6] >> 8) & 0xff
      if (firstOctet === 127) return true
      if (words[5] === 0xffff && words[6] === 0 && words[7] === 0) return true
    }
    return false
  }

  // Catch alternate IPv4 encodings (e.g. 127.1, 0x7f000001, 2130706433) via WHATWG URL host parser
  try {
    const normalized = new URL(`http://${host}/`).hostname
    if (normalized === '0.0.0.0' || /^127(?:\.\d{1,3}){3}$/.test(normalized)) {
      return true
    }
  } catch {
    // ignore non-URL hostnames
  }
  return false
}

function parseConnectAuthority(rawTarget: string): { host: string; port: number } | null {
  const trimmed = (rawTarget || '').trim()
  if (!trimmed || /[\r\n\s\0]/.test(trimmed)) return null

  let host = ''
  let portStr = ''
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx <= 1) return null
    host = trimmed.slice(1, closeIdx)
    const rest = trimmed.slice(closeIdx + 1)
    if (!rest) {
      portStr = '443'
    } else if (rest.startsWith(':')) {
      portStr = rest.slice(1)
    } else {
      return null
    }
  } else {
    const colonIdx = trimmed.lastIndexOf(':')
    if (colonIdx === -1) {
      host = trimmed
      portStr = '443'
    } else {
      host = trimmed.slice(0, colonIdx)
      portStr = trimmed.slice(colonIdx + 1)
    }
  }

  if (!host || !/^\d+$/.test(portStr)) return null
  const port = Number(portStr)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function normalizeHeadersRecord(
  headers: http.IncomingHttpHeaders,
  excludeLower?: ReadonlySet<string>
): Record<string, string> {
  const out: Record<string, string> = {}
  let count = 0
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined) continue
    if (count >= MAX_STORED_HEADERS) break
    const lower = k.toLowerCase()
    if (excludeLower?.has(lower)) continue
    const rawVal = Array.isArray(v) ? v.join(', ') : String(v)
    out[k] =
      rawVal.length > MAX_HEADER_VALUE_CHARS
        ? `${rawVal.slice(0, MAX_HEADER_VALUE_CHARS)}...`
        : rawVal
    count += 1
  }
  return out
}

function parseConnectionHeaderTokens(headers: Record<string, string> | http.IncomingHttpHeaders): Set<string> {
  const tokens = new Set<string>()
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() !== 'connection' || v === undefined) continue
    const raw = Array.isArray(v) ? v.join(',') : String(v)
    for (const part of raw.split(',')) {
      const tok = part.trim().toLowerCase()
      if (tok) tokens.add(tok)
    }
  }
  return tokens
}

function decodeCapturedBody(
  buf: Buffer,
  contentEncoding: string | undefined,
  wasCaptureTruncated: boolean
): string {
  if (buf.byteLength === 0) return ''
  const encodings = (contentEncoding || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== 'identity')
  if (!wasCaptureTruncated && encodings.length > 0 && encodings.length <= 5) {
    try {
      let current = buf
      for (let i = encodings.length - 1; i >= 0; i--) {
        const enc = encodings[i]
        if (enc === 'gzip' || enc === 'x-gzip') {
          current = zlib.gunzipSync(current, { maxOutputLength: MAX_CAPTURE_BYTES })
        } else if (enc === 'br') {
          current = zlib.brotliDecompressSync(current, { maxOutputLength: MAX_CAPTURE_BYTES })
        } else if (enc === 'deflate') {
          try {
            current = zlib.inflateSync(current, { maxOutputLength: MAX_CAPTURE_BYTES })
          } catch {
            // RFC 1951 raw deflate fallback when server omits zlib header
            current = zlib.inflateRawSync(current, { maxOutputLength: MAX_CAPTURE_BYTES })
          }
        } else {
          return buf.toString('utf8')
        }
      }
      return current.toString('utf8')
    } catch {
      // Fallback to raw UTF-8 preview if decompression fails or exceeds cap
    }
  }
  return buf.toString('utf8')
}

function isStaticAssetEntry(entry: ProxyRecordedEntry): boolean {
  try {
    const u = new URL(entry.url)
    if (STATIC_EXT_RE.test(u.pathname)) return true
  } catch {
    const cleanPath = entry.url.split(/[?#]/, 1)[0]
    if (STATIC_EXT_RE.test(cleanPath)) return true
  }
  for (const [k, v] of Object.entries(entry.responseHeaders || {})) {
    if (k.toLowerCase() === 'content-type' && STATIC_CONTENT_TYPE_RE.test(v.trim())) {
      return true
    }
  }
  return false
}

function buildEntryRequestName(method: string, rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    const p = `${u.pathname}${u.search}`.slice(0, 48) || '/'
    return `${method} ${p}`
  } catch {
    return `${method} ${rawUrl.slice(0, 48)}`
  }
}

export class RecordingProxyServer {
  private server: http.Server | null = null
  private lifecycleChain: Promise<void> = Promise.resolve()
  private port: number | null = null
  private entries: ProxyRecordedEntry[] = []
  private totalCaptured = 0
  private seq = 0
  private generation = 0
  private sockets = new Set<net.Socket>()
  private activeUpstreamReqs = new Set<http.ClientRequest>()
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>()
  private onStatus: (status: RecordingProxyStatus) => void
  private onHit: (entry: ProxyRecordedEntry) => void

  constructor(
    onStatus: (status: RecordingProxyStatus) => void = () => {},
    onHit: (entry: ProxyRecordedEntry) => void = () => {}
  ) {
    this.onStatus = onStatus
    this.onHit = onHit
  }

  private enqueueLifecycle<T>(op: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(op, op)
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  isRunning(): boolean {
    return this.server !== null && this.port !== null
  }

  getStatus(): RecordingProxyStatus {
    const running = this.isRunning()
    const base: RecordingProxyStatus = {
      running,
      port: this.port,
      url: this.port !== null ? `http://127.0.0.1:${this.port}` : null,
      totalCaptured: this.totalCaptured,
      entries: []
    }

    const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8')
    let usedBytes = baseBytes
    const boundedEntries: ProxyRecordedEntry[] = []

    for (const entry of this.entries) {
      const serializedBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
      if (usedBytes + serializedBytes < MAX_STATUS_PAYLOAD_BYTES) {
        boundedEntries.push(entry)
        usedBytes += serializedBytes
        continue
      }
      if (boundedEntries.length === 0) {
        // Guarantee at least the latest entry fits strictly below 140 KiB
        const compact: ProxyRecordedEntry = {
          ...entry,
          requestBody: entry.requestBody.slice(0, 2048),
          responseBody: entry.responseBody.slice(0, 2048),
          truncated: true
        }
        const compactBytes = Buffer.byteLength(JSON.stringify(compact), 'utf8') + 1
        if (usedBytes + compactBytes < MAX_STATUS_PAYLOAD_BYTES) {
          boundedEntries.push(compact)
        }
      }
      break
    }

    return {
      ...base,
      entries: boundedEntries
    }
  }

  clear(): RecordingProxyStatus {
    this.entries = []
    this.totalCaptured = 0
    const status = this.getStatus()
    this.onStatus(status)
    return status
  }

  async start(
    portOrOptions?: number | { port?: number }
  ): Promise<RecordingProxyStatus> {
    const desiredPort =
      typeof portOrOptions === 'number'
        ? portOrOptions
        : typeof portOrOptions === 'object' && portOrOptions !== null
          ? (portOrOptions.port ?? 0)
          : 0

    if (
      !Number.isInteger(desiredPort) ||
      (desiredPort !== 0 && (desiredPort < 1024 || desiredPort > 65535))
    ) {
      throw new Error(
        `Invalid proxy port: ${desiredPort} (expected 0 or an integer between 1024 and 65535).`
      )
    }

    return await this.enqueueLifecycle(async () => {
      if (this.isRunning()) return this.getStatus()

      const server = http.createServer((req, res) => {
        this.handleHttpRequest(req, res)
      })

      server.on('connection', (socket: net.Socket) => {
        this.trackSocket(socket)
      })

      server.on('connect', (req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
        this.handleConnectRequest(req, clientSocket, head)
      })

      server.on('clientError', (_err, socket) => {
        if (!socket.destroyed && socket.writable) {
          try {
            socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
          } catch {
            // ignore write error on dying socket
          }
        }
      })

      await new Promise<void>((resolve, reject) => {
        const onStartErr = (err: NodeJS.ErrnoException) => {
          if (err?.code === 'EADDRINUSE') {
            reject(
              new Error(
                `Recording proxy port ${desiredPort} is already in use. Choose another port or use 0 for an ephemeral port.`
              )
            )
            return
          }
          reject(err)
        }
        server.once('error', onStartErr)
        server.listen(desiredPort, '127.0.0.1', () => {
          server.removeListener('error', onStartErr)
          server.on('error', () => {
            // Keep proxy resilient to late socket errors
          })
          resolve()
        })
      })

      const addr = server.address()
      this.generation += 1
      this.server = server
      this.port = typeof addr === 'object' && addr ? addr.port : desiredPort
      const status = this.getStatus()
      this.onStatus(status)
      return status
    })
  }

  async stop(): Promise<RecordingProxyStatus> {
    return await this.enqueueLifecycle(async () => {
      this.generation += 1
      for (const timer of this.pendingTimers) {
        clearTimeout(timer)
      }
      this.pendingTimers.clear()

      for (const req of this.activeUpstreamReqs) {
        try {
          req.destroy()
        } catch {
          // ignore
        }
      }
      this.activeUpstreamReqs.clear()

      for (const sock of this.sockets) {
        try {
          sock.destroy()
        } catch {
          // ignore
        }
      }
      this.sockets.clear()

      if (!this.server) return this.getStatus()
      const srv = this.server
      this.server = null
      this.port = null

      await new Promise<void>((resolve) => {
        srv.close(() => resolve())
        srv.closeAllConnections?.()
      })

      for (const timer of this.pendingTimers) {
        clearTimeout(timer)
      }
      this.pendingTimers.clear()

      const status = this.getStatus()
      this.onStatus(status)
      return status
    })
  }

  exportHttp(options?: ProxyExportHttpOptions): { content: string; count: number } {
    const skipStatic =
      options?.includeStatic !== undefined
        ? !options.includeStatic
        : options?.excludeStatic !== undefined
          ? options.excludeStatic
          : true

    const idFilter =
      Array.isArray(options?.entryIds) && options.entryIds.length > 0
        ? new Set(options.entryIds)
        : null

    // Entries are stored newest-first; export in chronological replay order (oldest -> newest)
    const chronological = [...this.entries].reverse()
    const requests: HttpRequestBlock[] = []

    for (const entry of chronological) {
      if (entry.kind === 'connect' || entry.method.toUpperCase() === 'CONNECT') continue
      if (idFilter && !idFilter.has(entry.id)) continue
      if (skipStatic && isStaticAssetEntry(entry)) continue

      const upperMethod = entry.method.toUpperCase() as HttpMethod
      const method: HttpMethod = VALID_HTTP_METHODS.has(upperMethod) ? upperMethod : 'GET'

      const dynamicConnectionTokens = parseConnectionHeaderTokens(entry.requestHeaders)
      const headers: KeyValueRow[] = []
      for (const [k, v] of Object.entries(entry.requestHeaders || {})) {
        const lower = k.trim().toLowerCase()
        if (!lower || EXPORT_STRIP_HEADERS.has(lower) || dynamicConnectionTokens.has(lower)) {
          continue
        }
        headers.push({ key: k.trim(), value: v, enabled: true })
      }

      const expects: HttpRequestBlock['expects'] =
        entry.status >= 100 && entry.status <= 599
          ? [
              {
                raw: `status ${entry.status}`,
                kind: 'status',
                operator: '==',
                expected: String(entry.status)
              }
            ]
          : []

      requests.push({
        id: entry.id,
        name: buildEntryRequestName(method, entry.url),
        method,
        url: entry.url,
        headers,
        body: entry.requestBody || '',
        bodyKind: 'raw',
        auth: { type: 'none' },
        expects,
        captures: [],
        comments: []
      })
    }

    if (requests.length === 0) {
      return { content: '', count: 0 }
    }

    const doc: HttpDocument = {
      preamble: ['# Recorded by API Studio Local Recording Proxy'],
      variables: [],
      requests
    }

    return {
      content: serializeHttpDocument(doc),
      count: requests.length
    }
  }

  private trackSocket(socket: net.Socket): void {
    this.sockets.add(socket)
    socket.once('close', () => {
      this.sockets.delete(socket)
    })
  }

  private recordEntry(entry: ProxyRecordedEntry, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return
    }
    this.totalCaptured += 1
    this.entries = [entry, ...this.entries].slice(0, MAX_ENTRIES)
    this.onHit(entry)
  }

  private isSelfLoopTarget(host: string, targetPort: number, headers: http.IncomingHttpHeaders): boolean {
    if (headers[LOOP_HEADER_LOWER] !== undefined) return true
    if (this.port !== null && targetPort === this.port && isLoopbackHost(host)) {
      return true
    }
    return false
  }

  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    req.on('error', () => {
      // ignore client reset
    })
    res.on('error', () => {
      // ignore write error on closed client socket
    })

    // Immediate header-based loop guard before URL parsing
    if (req.headers[LOOP_HEADER_LOWER] !== undefined) {
      this.sendPlainError(res, 508, 'Loop Detected', 'Proxy self-loop detected.')
      return
    }

    const rawUrl = (req.url || '').trim()
    let parsedUrl: URL
    try {
      if (/^https?:\/\//i.test(rawUrl)) {
        parsedUrl = new URL(rawUrl)
      } else if (rawUrl.startsWith('/') && typeof req.headers.host === 'string' && req.headers.host.trim()) {
        parsedUrl = new URL(rawUrl, `http://${req.headers.host.trim()}`)
      } else {
        this.sendPlainError(res, 400, 'Bad Request', 'Expected absolute proxy URL (http://host[:port]/path).')
        return
      }
    } catch {
      this.sendPlainError(res, 400, 'Bad Request', 'Malformed proxy request URL.')
      return
    }

    if (parsedUrl.protocol !== 'http:') {
      this.sendPlainError(
        res,
        400,
        'Bad Request',
        `Unsupported plain proxy protocol "${parsedUrl.protocol}". Use HTTP CONNECT for HTTPS.`
      )
      return
    }

    const targetHost = stripIpv6Brackets(parsedUrl.hostname)
    const targetPort = parsedUrl.port ? Number(parsedUrl.port) : 80
    if (!targetHost || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      this.sendPlainError(res, 400, 'Bad Request', 'Invalid proxy target host or port.')
      return
    }

    if (this.isSelfLoopTarget(targetHost, targetPort, req.headers)) {
      this.sendPlainError(res, 508, 'Loop Detected', 'Refusing to proxy request back to the recording proxy.')
      return
    }

    const gen = this.generation
    const t0 = performance.now()
    const method = (req.method || 'GET').toUpperCase()
    const capturedReqHeadersRaw = normalizeHeadersRecord(req.headers, new Set([LOOP_HEADER_LOWER]))

    // Build clean outbound headers and stamp anti-loop hop marker
    const connectionTokens = parseConnectionHeaderTokens(req.headers)
    const forwardHeaders: http.OutgoingHttpHeaders = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue
      const lower = k.toLowerCase()
      if (FORWARD_STRIP_HEADERS.has(lower) || connectionTokens.has(lower)) continue
      forwardHeaders[k] = v
    }
    forwardHeaders['host'] = parsedUrl.host
    forwardHeaders['X-Orca-Proxy-Hop'] = '1'

    const reqChunks: Buffer[] = []
    let reqCapturedBytes = 0
    let reqTruncated = false

    req.on('data', (chunk: Buffer) => {
      if (reqCapturedBytes < MAX_CAPTURE_BYTES) {
        const remaining = MAX_CAPTURE_BYTES - reqCapturedBytes
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
        reqChunks.push(slice)
        reqCapturedBytes += slice.byteLength
        if (chunk.byteLength > remaining) reqTruncated = true
      } else {
        reqTruncated = true
      }
    })

    let recorded = false
    const finalizeRecord = (
      status: number,
      respHeadersRaw: Record<string, string>,
      respBodyRaw: string,
      respSizeBytes: number,
      respTruncated: boolean
    ) => {
      if (recorded) return
      recorded = true

      const reqEncoding =
        typeof req.headers['content-encoding'] === 'string'
          ? req.headers['content-encoding']
          : undefined
      const rawReqText = decodeCapturedBody(Buffer.concat(reqChunks), reqEncoding, reqTruncated)
      const safeReqBody = redactBody(rawReqText, MAX_STORED_BODY_CHARS)
      const safeRespBody = redactBody(respBodyRaw, MAX_STORED_BODY_CHARS)
      const bodyPreviewTruncated =
        reqTruncated ||
        respTruncated ||
        rawReqText.length > MAX_STORED_BODY_CHARS ||
        respBodyRaw.length > MAX_STORED_BODY_CHARS

      const entry: ProxyRecordedEntry = {
        id: `px-${Date.now().toString(36)}-${++this.seq}`,
        timestamp: Date.now(),
        kind: 'http',
        method,
        url: redactUrl(parsedUrl.toString()),
        host: parsedUrl.host,
        status,
        durationMs: Math.round((performance.now() - t0) * 10) / 10,
        requestHeaders: redactHeaders(capturedReqHeadersRaw),
        requestBody: safeReqBody,
        responseHeaders: redactHeaders(respHeadersRaw),
        responseBody: safeRespBody,
        sizeBytes: respSizeBytes,
        ...(bodyPreviewTruncated ? { truncated: true } : {})
      }

      this.recordEntry(entry, gen)
    }

    const upstreamReq = http.request({
      hostname: targetHost,
      port: targetPort,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: forwardHeaders,
      agent: false
    })

    this.activeUpstreamReqs.add(upstreamReq)
    const cleanupUpstreamRef = () => {
      this.activeUpstreamReqs.delete(upstreamReq)
    }
    upstreamReq.once('close', cleanupUpstreamRef)

    upstreamReq.on('socket', (sock: net.Socket) => {
      this.trackSocket(sock)
    })

    let timedOut = false
    upstreamReq.setTimeout(HTTP_UPSTREAM_TIMEOUT_MS, () => {
      timedOut = true
      upstreamReq.destroy(new Error(`Upstream timed out after ${HTTP_UPSTREAM_TIMEOUT_MS}ms`))
    })

    upstreamReq.on('response', (upstreamRes) => {
      const statusCode = upstreamRes.statusCode || 502
      const respHeadersRaw = normalizeHeadersRecord(upstreamRes.headers)
      const respConnTokens = parseConnectionHeaderTokens(upstreamRes.headers)
      const respHeadersToClient: http.OutgoingHttpHeaders = {}
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (v === undefined) continue
        const lower = k.toLowerCase()
        if (FORWARD_STRIP_HEADERS.has(lower) || respConnTokens.has(lower)) continue
        respHeadersToClient[k] = v
      }

      if (!res.headersSent && !res.destroyed) {
        try {
          res.writeHead(statusCode, upstreamRes.statusMessage, respHeadersToClient)
        } catch {
          // ignore if client disconnected concurrently
        }
      }

      const respChunks: Buffer[] = []
      let respCapturedBytes = 0
      let respTotalBytes = 0
      let respTruncated = false

      upstreamRes.on('data', (chunk: Buffer) => {
        respTotalBytes += chunk.byteLength
        if (respCapturedBytes < MAX_CAPTURE_BYTES) {
          const remaining = MAX_CAPTURE_BYTES - respCapturedBytes
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
          respChunks.push(slice)
          respCapturedBytes += slice.byteLength
          if (chunk.byteLength > remaining) respTruncated = true
        } else {
          respTruncated = true
        }
      })

      upstreamRes.on('end', () => {
        const respEncoding =
          typeof upstreamRes.headers['content-encoding'] === 'string'
            ? upstreamRes.headers['content-encoding']
            : undefined
        const rawRespText = decodeCapturedBody(
          Buffer.concat(respChunks),
          respEncoding,
          respTruncated
        )
        finalizeRecord(statusCode, respHeadersRaw, rawRespText, respTotalBytes, respTruncated)
      })

      upstreamRes.on('error', (err) => {
        const msg = err instanceof Error ? err.message : String(err)
        finalizeRecord(502, respHeadersRaw, msg, respTotalBytes, respTruncated)
        if (!res.destroyed) {
          res.destroy()
        }
      })

      upstreamRes.pipe(res)
    })

    upstreamReq.on('error', (err) => {
      cleanupUpstreamRef()
      const status = timedOut ? 504 : 502
      const reason = timedOut ? 'Gateway Timeout' : 'Bad Gateway'
      const msg = err instanceof Error ? err.message : String(err)
      finalizeRecord(status, {}, msg, Buffer.byteLength(msg, 'utf8'), false)
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        this.sendPlainError(res, status, reason, msg)
      } else if (!res.destroyed) {
        res.destroy()
      }
    })

    res.once('close', () => {
      if (!res.writableEnded && !upstreamReq.destroyed) {
        upstreamReq.destroy()
      }
    })

    req.once('aborted', () => {
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy()
      }
    })

    req.pipe(upstreamReq)
  }

  private handleConnectRequest(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer
  ): void {
    this.trackSocket(clientSocket)
    clientSocket.on('error', () => {
      // Prevent unhandled socket error crashes
    })

    if (req.headers[LOOP_HEADER_LOWER] !== undefined) {
      this.endConnectWithStatus(clientSocket, 508, 'Loop Detected', 'Proxy self-loop detected.')
      return
    }

    const authority = parseConnectAuthority(req.url || '')
    if (!authority) {
      this.endConnectWithStatus(clientSocket, 400, 'Bad Request', 'Malformed CONNECT target.')
      return
    }

    const { host, port } = authority
    if (this.isSelfLoopTarget(host, port, req.headers)) {
      this.endConnectWithStatus(
        clientSocket,
        508,
        'Loop Detected',
        'Refusing to open CONNECT tunnel back to the recording proxy.'
      )
      return
    }

    const gen = this.generation
    const t0 = performance.now()
    const hostPort = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
    const reqHeadersRaw = normalizeHeadersRecord(req.headers, new Set([LOOP_HEADER_LOWER]))

    let connected = false
    let settled = false

    const upstreamSocket = net.connect({ host, port })
    this.trackSocket(upstreamSocket)

    const clearTimer = () => {
      if (connectTimer) {
        clearTimeout(connectTimer)
        this.pendingTimers.delete(connectTimer)
        connectTimer = null
      }
    }

    const teardown = () => {
      clearTimer()
      if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      if (!clientSocket.destroyed) clientSocket.destroy()
    }

    let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (connectTimer) {
        this.pendingTimers.delete(connectTimer)
        connectTimer = null
      }
      if (connected || settled) return
      settled = true
      this.endConnectWithStatus(
        clientSocket,
        504,
        'Gateway Timeout',
        `CONNECT tunnel timed out after ${CONNECT_TIMEOUT_MS}ms.`
      )
      if (!upstreamSocket.destroyed) upstreamSocket.destroy()
    }, CONNECT_TIMEOUT_MS)
    this.pendingTimers.add(connectTimer)

    upstreamSocket.once('connect', () => {
      if (settled) {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
        return
      }
      connected = true
      settled = true
      clearTimer()

      if (clientSocket.destroyed || !clientSocket.writable) {
        upstreamSocket.destroy()
        return
      }

      try {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head && head.byteLength > 0) {
          upstreamSocket.write(head)
        }
      } catch {
        teardown()
        return
      }

      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)

      const entry: ProxyRecordedEntry = {
        id: `px-${Date.now().toString(36)}-${++this.seq}`,
        timestamp: Date.now(),
        kind: 'connect',
        method: 'CONNECT',
        url: `https://${hostPort}`,
        host: hostPort,
        status: 200,
        durationMs: Math.round((performance.now() - t0) * 10) / 10,
        requestHeaders: redactHeaders(reqHeadersRaw),
        requestBody: '',
        responseHeaders: {},
        responseBody: '',
        sizeBytes: 0
      }
      this.recordEntry(entry, gen)
    })

    upstreamSocket.on('error', () => {
      clearTimer()
      if (!connected && !settled) {
        settled = true
        this.endConnectWithStatus(
          clientSocket,
          502,
          'Bad Gateway',
          `Failed to open tunnel to ${hostPort}.`
        )
      }
      teardown()
    })

    upstreamSocket.once('close', () => {
      clearTimer()
      if (!clientSocket.destroyed) clientSocket.destroy()
    })

    clientSocket.once('close', () => {
      clearTimer()
      if (!upstreamSocket.destroyed) upstreamSocket.destroy()
    })
  }

  private sendPlainError(
    res: http.ServerResponse,
    statusCode: number,
    statusMessage: string,
    message: string
  ): void {
    if (res.writableEnded || res.destroyed) return
    try {
      res.writeHead(statusCode, statusMessage, {
        'Content-Type': 'text/plain; charset=utf-8',
        Connection: 'close'
      })
      res.end(message)
    } catch {
      // ignore closed socket
    }
  }

  private endConnectWithStatus(
    socket: net.Socket,
    statusCode: number,
    statusMessage: string,
    message: string
  ): void {
    if (socket.destroyed) return
    try {
      if (socket.writable) {
        socket.end(
          `HTTP/1.1 ${statusCode} ${statusMessage}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${message}\r\n`
        )
      }
    } catch {
      // ignore
    } finally {
      socket.destroy()
    }
  }
}
