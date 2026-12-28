import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as path from 'node:path'
import * as stream from 'node:stream'
import * as tls from 'node:tls'
import * as zlib from 'node:zlib'
import {
  appendQueryParamSafe,
  applyPathParams,
  buildEffectiveHeaders,
  resolveEffectiveAuth,
  resolveTemplate,
  type ResolveTemplateOptions
} from '../shared/http-parser'
import {
  redactScriptResult,
  redactSentWire,
  redactUrl,
  SENSITIVE_HEADER_RE
} from '../shared/redaction'
import type {
  AssertionResult,
  BenchmarkHistogramBucket,
  BenchmarkResult,
  EffectiveAuthConfig,
  ExpectRule,
  FormFieldRow,
  HttpMethod,
  HttpRequestBlock,
  HttpResponseRecord,
  JwtAlgorithm,
  RedirectHop,
  ScriptLogEntry,
  ScriptRunResult,
  SentWireSnapshot,
  TimingBreakdown,
  TlsCertInfo
} from '../shared/types'
import {
  buildDigestAuthHeader,
  parseDigestChallenge,
  sha256Hex,
  signAwsSigV4,
  signJwtToken,
  signOAuth1Header
} from './auth-signer'
import { resolveContainedWorkspaceFile } from './env-loader'
import { runPostScript, runPreScript } from './script-runner'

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
  defaultAuth?: EffectiveAuthConfig
  allowScripts?: boolean
  secretValues?: string[]
  maxBodyBytes?: number
  resolveOAuth?: (
    req: HttpRequestBlock,
    vars: Record<string, string>
  ) => Promise<HttpRequestBlock>
}

const MAX_PEM_FILE_BYTES = 1024 * 1024
const VALID_TEMPLATE_JWT_ALGS = new Set<string>(['HS256', 'HS384', 'HS512', 'RS256', 'ES256'])

function nodeHmac(alg: string, secret: string, data: string): string {
  return crypto.createHmac(alg, secret).update(data, 'utf8').digest('hex')
}

function nodeSignJwt(alg: string, secret: string, payloadJson: string): string {
  const upperAlg = alg.trim().toUpperCase()
  if (!VALID_TEMPLATE_JWT_ALGS.has(upperAlg)) {
    throw new Error(`Unsupported JWT template algorithm: ${alg}`)
  }
  const parsed: unknown = JSON.parse(payloadJson)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JWT template payload must be a JSON object.')
  }
  return signJwtToken({
    algorithm: upperAlg as JwtAlgorithm,
    payload: parsed as Record<string, unknown>,
    secret
  }).token
}

export const NODE_TEMPLATE_OPTIONS: ResolveTemplateOptions = {
  hmac: nodeHmac,
  sha256: sha256Hex,
  jwt: nodeSignJwt
}

export function resolveTemplateNode(input: string, variables: Record<string, string>): string {
  return resolveTemplate(input, variables, NODE_TEMPLATE_OPTIONS)
}

export function loadWorkspacePemFile(
  relPath: string | null | undefined,
  workspaceRoot?: string | null,
  label = 'PEM file'
): Buffer | undefined {
  const raw = typeof relPath === 'string' ? relPath : ''
  if (!raw.trim()) return undefined
  if (!workspaceRoot) {
    throw new Error(`${label} requires an active local workspace.`)
  }
  const { realTarget } = resolveContainedWorkspaceFile(raw, workspaceRoot, label)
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
  signal?: AbortSignal,
  proxyTls?: { ca?: string | Buffer; allowInsecureLocalhost?: boolean }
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
    const isProxyHttps = proxyParsed.protocol === 'https:'
    const proxyTransport = isProxyHttps ? https : http
    const proxyReqOpts: https.RequestOptions = {
      host: proxyParsed.hostname,
      port: proxyParsed.port ? Number(proxyParsed.port) : isProxyHttps ? 443 : 80,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs
    }
    if (isProxyHttps) {
      const rawProxyHost = proxyParsed.hostname.replace(/^\[|\]$/g, '')
      proxyReqOpts.servername = net.isIP(rawProxyHost) ? '' : rawProxyHost
      proxyReqOpts.agent = false
      if (proxyTls?.ca) proxyReqOpts.ca = proxyTls.ca
      if (proxyTls?.allowInsecureLocalhost && isLocalHostname(proxyParsed.hostname)) {
        proxyReqOpts.rejectUnauthorized = false
      }
    }
    const proxyReq = proxyTransport.request(proxyReqOpts)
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

const MIN_BODY_CAPTURE_BYTES = 16 * 1024
const MAX_BODY_CAPTURE_BYTES = 512 * 1024
const MAX_ALLOWED_BODY_CAPTURE_BYTES = 2 * 1024 * 1024
const MAX_RAW_DRAIN_BYTES = 4 * 1024 * 1024
const MAX_BINARY_PREVIEW_BYTES = 256 * 1024
const MAX_REDIRECTS = 10
const MAX_UPLOAD_FILE_BYTES = 16 * 1024 * 1024
const MAX_BINARY_BODY_BYTES = 10 * 1024 * 1024
const MAX_WIRE_PREVIEW_CHARS = 8192
const MAX_WIRE_REDACT_INPUT_BYTES = 256 * 1024

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  const len = buf.byteLength
  if (len === 0) return buf
  let i = len - 1
  let contBytes = 0
  while (i >= 0 && contBytes < 3 && (buf[i] & 0xc0) === 0x80) {
    i -= 1
    contBytes += 1
  }
  if (i < 0) return buf
  const lead = buf[i]
  if (lead < 0x80) return buf
  let expectedLen = 1
  if ((lead & 0xe0) === 0xc0) expectedLen = 2
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4
  else return buf
  if (len - i < expectedLen) {
    return buf.subarray(0, i)
  }
  return buf
}

function resolveMaxBodyBytes(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return MAX_BODY_CAPTURE_BYTES
  return Math.min(
    MAX_ALLOWED_BODY_CAPTURE_BYTES,
    Math.max(MIN_BODY_CAPTURE_BYTES, Math.round(raw))
  )
}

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

function parseContentEncodings(rawEncoding: string | string[] | undefined): string[] {
  if (!rawEncoding) return []
  const combined = Array.isArray(rawEncoding) ? rawEncoding.join(',') : rawEncoding
  return combined
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && s !== 'identity')
}

function createAutoDeflateStream(): stream.Transform {
  let inner: zlib.Inflate | zlib.InflateRaw | null = null
  let innerEnded = false
  let headerBuf: Buffer = Buffer.alloc(0)
  let failed = false
  let pendingWriteCb: ((err?: Error | null) => void) | null = null
  let pendingFlushCb: ((err?: Error | null) => void) | null = null

  const settleFlush = () => {
    const fcb = pendingFlushCb
    pendingFlushCb = null
    if (fcb && !failed) fcb()
  }

  const attachInner = (z: zlib.Inflate | zlib.InflateRaw) => {
    inner = z
    innerEnded = false
    z.on('data', (d: Buffer) => {
      if (!failed) out.push(d)
    })
    z.once('end', () => {
      innerEnded = true
      settleFlush()
    })
    z.once('close', () => {
      innerEnded = true
      settleFlush()
    })
    z.on('error', (err) => {
      if (failed) return
      failed = true
      const fcb = pendingFlushCb
      pendingFlushCb = null
      const wcb = pendingWriteCb
      pendingWriteCb = null
      if (fcb) fcb(err)
      else if (wcb) wcb(err)
      else out.destroy(err)
    })
  }

  const out = new stream.Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (failed) {
        cb()
        return
      }
      if (inner && (innerEnded || inner.readableEnded || inner.destroyed || inner.writableEnded)) {
        // Ignore trailing bytes after the deflate stream has already finished (Z_STREAM_END)
        cb()
        return
      }
      if (!inner) {
        headerBuf = headerBuf.byteLength === 0 ? chunk : Buffer.concat([headerBuf, chunk])
        if (headerBuf.byteLength < 2) {
          cb()
          return
        }
        const b0 = headerBuf[0]
        const b1 = headerBuf[1]
        const isZlib =
          (b0 & 0x0f) === 8 && (b0 >>> 4) <= 7 && (b0 * 256 + b1) % 31 === 0
        attachInner(isZlib ? zlib.createInflate() : zlib.createInflateRaw())
        const toWrite = headerBuf
        headerBuf = Buffer.alloc(0)
        pendingWriteCb = cb
        inner!.write(toWrite, (err) => {
          const wcb = pendingWriteCb
          pendingWriteCb = null
          if (!wcb) return
          wcb(failed ? undefined : err || undefined)
        })
        return
      }
      pendingWriteCb = cb
      inner.write(chunk, (err) => {
        const wcb = pendingWriteCb
        pendingWriteCb = null
        if (!wcb) return
        wcb(failed ? undefined : err || undefined)
      })
    },
    flush(cb) {
      if (failed) {
        cb()
        return
      }
      if (!inner) {
        if (headerBuf.byteLength === 0) {
          cb()
          return
        }
        attachInner(zlib.createInflateRaw())
        const toWrite = headerBuf
        headerBuf = Buffer.alloc(0)
        pendingFlushCb = cb
        inner!.end(toWrite)
        if (innerEnded || inner!.readableEnded || inner!.destroyed) {
          settleFlush()
        }
        return
      }
      if (innerEnded || inner.readableEnded || inner.destroyed) {
        cb()
        return
      }
      pendingFlushCb = cb
      inner.end()
      if (innerEnded || inner.readableEnded || inner.destroyed) {
        settleFlush()
      }
    },
    destroy(err, cb) {
      failed = true
      pendingWriteCb = null
      pendingFlushCb = null
      if (inner && !inner.destroyed) {
        inner.destroy()
      }
      cb(err)
    }
  })
  return out
}

function createDecompressorChain(rawEncoding: string | string[] | undefined): {
  input: stream.Writable
  output: stream.Readable
  stages: stream.Transform[]
  hasDeflate: boolean
  encodings: string[]
} | null {
  const encodings = parseContentEncodings(rawEncoding)
  if (encodings.length === 0 || encodings.length > 5) return null
  const stages: stream.Transform[] = []
  // RFC 9110 §8.4: decode in reverse order of Content-Encoding tokens
  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i]
    if (enc === 'gzip' || enc === 'x-gzip') {
      stages.push(zlib.createGunzip())
    } else if (enc === 'deflate') {
      stages.push(createAutoDeflateStream())
    } else if (enc === 'br') {
      stages.push(zlib.createBrotliDecompress())
    } else {
      for (const s of stages) s.destroy()
      return null
    }
  }
  for (let i = 0; i < stages.length - 1; i++) {
    stages[i].pipe(stages[i + 1])
  }
  return {
    input: stages[0],
    output: stages[stages.length - 1],
    stages,
    hasDeflate: encodings.includes('deflate'),
    encodings
  }
}

function tryFallbackDeflateRawChain(
  rawChunks: Buffer[],
  encodings: string[],
  maxOutputLength: number
): Buffer | null {
  try {
    let cur = Buffer.concat(rawChunks)
    for (let i = encodings.length - 1; i >= 0; i--) {
      const enc = encodings[i]
      if (enc === 'gzip' || enc === 'x-gzip') {
        cur = zlib.gunzipSync(cur, { maxOutputLength })
      } else if (enc === 'deflate') {
        try {
          cur = zlib.inflateRawSync(cur, { maxOutputLength })
        } catch {
          cur = zlib.inflateSync(cur, { maxOutputLength })
        }
      } else if (enc === 'br') {
        cur = zlib.brotliDecompressSync(cur, { maxOutputLength })
      } else {
        return null
      }
    }
    return cur
  } catch {
    return null
  }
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

function resolveSafeUploadPath(
  cleanPath: string,
  workspaceRoot?: string | null,
  maxBytes = MAX_UPLOAD_FILE_BYTES,
  label = 'Upload file'
): string {
  if (!workspaceRoot) {
    throw new Error(`${label}s require an active local workspace.`)
  }
  const { realTarget } = resolveContainedWorkspaceFile(cleanPath, workspaceRoot, label)
  const stat = fs.statSync(realTarget)
  if (!stat.isFile()) {
    throw new Error(`${label} target must be a regular file: ${cleanPath}`)
  }
  if (stat.size > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024))
    throw new Error(`${label} exceeds ${mb} MB limit: ${path.basename(realTarget)}`)
  }
  return realTarget
}

function formatCertDn(dn: tls.PeerCertificate['subject'] | undefined): string {
  if (!dn || typeof dn !== 'object') return ''
  const orderedKeys = ['CN', 'O', 'OU', 'L', 'ST', 'C']
  const seen = new Set<string>()
  const parts: string[] = []
  const record = dn as unknown as Record<string, string | string[] | undefined>
  const pushKey = (key: string) => {
    const val = record[key]
    if (val === undefined) return
    const text = Array.isArray(val) ? val.filter(Boolean).join(', ') : String(val)
    if (text.trim()) parts.push(`${key}=${text.trim()}`)
  }
  for (const key of orderedKeys) {
    seen.add(key)
    pushKey(key)
  }
  for (const key of Object.keys(record)) {
    if (!seen.has(key)) pushKey(key)
  }
  return parts.join(', ')
}

function parseCertDate(raw: string | undefined): { iso?: string; ms?: number } {
  if (!raw || typeof raw !== 'string') return {}
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return {}
  return { iso: new Date(ms).toISOString(), ms }
}

function extractTlsCertInfo(socket: net.Socket | null | undefined): TlsCertInfo | undefined {
  if (!socket) return undefined
  const maybeTls = socket as unknown as Partial<tls.TLSSocket>
  if (typeof maybeTls.getPeerCertificate !== 'function') return undefined
  try {
    const cert = maybeTls.getPeerCertificate(false)
    if (!cert || Object.keys(cert).length === 0) return undefined
    const validFromParsed = parseCertDate(cert.valid_from)
    const validToParsed = parseCertDate(cert.valid_to)
    const daysRemaining =
      validToParsed.ms !== undefined
        ? Math.floor((validToParsed.ms - Date.now()) / 86_400_000)
        : 0
    const sans =
      typeof cert.subjectaltname === 'string' && cert.subjectaltname.trim()
        ? cert.subjectaltname
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 32)
        : []
    const protocol =
      typeof maybeTls.getProtocol === 'function' ? maybeTls.getProtocol() || '' : ''
    const cipherObj =
      typeof maybeTls.getCipher === 'function' ? maybeTls.getCipher() : undefined
    const cipher = cipherObj?.name || ''
    return {
      subject: formatCertDn(cert.subject) || '(unknown)',
      issuer: formatCertDn(cert.issuer) || '(unknown)',
      ...(validFromParsed.iso ? { validFrom: validFromParsed.iso } : {}),
      validTo: validToParsed.iso || cert.valid_to || '',
      daysRemaining,
      protocol,
      cipher,
      sans,
      ...(typeof maybeTls.authorized === 'boolean' ? { authorized: maybeTls.authorized } : {})
    }
  } catch {
    return undefined
  }
}

function buildRedactedSentWire(params: {
  method: string
  url: string
  headers: Record<string, string>
  bodyBuffer: Buffer | null
  bodySummary?: string
  secretValues?: string[]
}): SentWireSnapshot {
  const effectiveBuf =
    params.bodyBuffer && !['GET', 'HEAD'].includes(params.method.toUpperCase())
      ? params.bodyBuffer
      : null
  const bodyBytes = effectiveBuf ? effectiveBuf.byteLength : 0
  let rawBody = ''
  let truncated = false
  if (params.bodySummary !== undefined) {
    rawBody = params.bodySummary
    if (rawBody.length > MAX_WIRE_REDACT_INPUT_BYTES) {
      rawBody = rawBody.slice(0, MAX_WIRE_REDACT_INPUT_BYTES)
      truncated = true
    } else if (rawBody.length > MAX_WIRE_PREVIEW_CHARS) {
      truncated = true
    }
  } else if (effectiveBuf && bodyBytes > 0) {
    if (effectiveBuf.byteLength > MAX_WIRE_REDACT_INPUT_BYTES) {
      rawBody = trimIncompleteTrailingUtf8(
        effectiveBuf.subarray(0, MAX_WIRE_REDACT_INPUT_BYTES)
      ).toString('utf8')
      truncated = true
    } else {
      rawBody = effectiveBuf.toString('utf8')
      if (rawBody.length > MAX_WIRE_PREVIEW_CHARS) {
        truncated = true
      }
    }
  }
  // Pass full body (up to 256 KiB) into redactSentWire/redactBody so JSON parsing & key redaction
  // run BEFORE truncation to MAX_WIRE_PREVIEW_CHARS (8192).
  return redactSentWire(
    {
      method: params.method.toUpperCase(),
      url: params.url,
      headers: params.headers,
      bodyPreview: rawBody,
      bodyBytes,
      ...(truncated ? { truncated: true } : {})
    },
    params.secretValues
  )
}

export function buildMultipartBody(
  fields: FormFieldRow[],
  variables: Record<string, string>,
  workspaceRoot?: string | null,
  skipTemplate = false,
  boundaryGenerator?: () => string
): { buffer: Buffer; contentType: string; summary: string } {
  const resolveVal = (s: string) => (skipTemplate ? s : resolveTemplateNode(s, variables))

  type ResolvedPart =
    | { kind: 'file'; fieldName: string; fileName: string; mime: string; data: Buffer }
    | { kind: 'text'; fieldName: string; value: string; valueBuf: Buffer }

  const resolvedParts: ResolvedPart[] = []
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
      resolvedParts.push({ kind: 'file', fieldName, fileName, mime, data: fileData })
    } else {
      resolvedParts.push({
        kind: 'text',
        fieldName,
        value: resolvedVal,
        valueBuf: Buffer.from(resolvedVal, 'utf8')
      })
    }
  }

  // RFC 2046 §5.1.1 / RFC 7578: cryptographically strong boundary guaranteed absent from all parts
  const newBoundary =
    boundaryGenerator || (() => `----OrcaApiStudio${crypto.randomBytes(16).toString('hex')}`)
  let boundary = newBoundary()
  while (
    resolvedParts.some((p) =>
      p.kind === 'file'
        ? p.data.includes(boundary) ||
          p.fieldName.includes(boundary) ||
          p.fileName.includes(boundary)
        : p.valueBuf.includes(boundary) || p.fieldName.includes(boundary)
    )
  ) {
    boundary = newBoundary()
  }

  const parts: Buffer[] = []
  const summaryLines: string[] = []
  for (const p of resolvedParts) {
    if (p.kind === 'file') {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${p.fieldName}"; filename="${p.fileName}"\r\nContent-Type: ${p.mime}\r\n\r\n`,
          'utf8'
        ),
        p.data,
        Buffer.from('\r\n', 'utf8')
      )
      summaryLines.push(`${p.fieldName}=@${p.fileName} (${p.data.byteLength} bytes)`)
    } else {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${p.fieldName}"\r\n\r\n`,
          'utf8'
        ),
        p.valueBuf,
        Buffer.from('\r\n', 'utf8')
      )
      summaryLines.push(`${p.fieldName}=${p.value}`)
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
  bodySummary?: string
  timeoutMs: number
  allowInsecureLocalhost: boolean
  proxyUrl?: string | null
  ca?: Buffer
  cert?: Buffer
  key?: Buffer
  maxBodyBytes?: number
  secretValues?: string[]
  signal?: AbortSignal
  onSentWire?: (wire: SentWireSnapshot) => void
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
  tlsInfo?: TlsCertInfo
  sentWire: SentWireSnapshot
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
      params.signal,
      { ca: params.ca, allowInsecureLocalhost: params.allowInsecureLocalhost }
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
    let capturedTlsInfo: TlsCertInfo | undefined

    const hasAcceptEncoding = Object.keys(params.headers).some(
      (k) => k.toLowerCase() === 'accept-encoding'
    )
    const hasUserAgent = Object.keys(params.headers).some(
      (k) => k.toLowerCase() === 'user-agent'
    )
    const reqHeaders: Record<string, string> = {
      ...(hasAcceptEncoding ? {} : { 'Accept-Encoding': 'gzip, deflate, br' }),
      ...(hasUserAgent ? {} : { 'User-Agent': 'Orca-API-Studio/2.0.0' }),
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

    const sentWire = buildRedactedSentWire({
      method: params.method,
      url: params.url,
      headers: reqHeaders,
      bodyBuffer: bodyBuf,
      bodySummary: params.bodySummary,
      secretValues: params.secretValues
    })
    params.onSentWire?.(sentWire)

    if (isHttps) {
      if (params.ca) reqOptions.ca = params.ca
      if (params.cert) reqOptions.cert = params.cert
      if (params.key) reqOptions.key = params.key
      if (params.allowInsecureLocalhost && isLocalHostname(parsedUrl.hostname)) {
        reqOptions.rejectUnauthorized = false
      }
    } else if (proxyParsed && proxyParsed.protocol === 'https:') {
      const rawProxyHost = proxyParsed.hostname.replace(/^\[|\]$/g, '')
      reqOptions.servername = net.isIP(rawProxyHost) ? '' : rawProxyHost
      reqOptions.agent = false
      if (params.ca) reqOptions.ca = params.ca
      if (params.allowInsecureLocalhost && isLocalHostname(proxyParsed.hostname)) {
        reqOptions.rejectUnauthorized = false
      }
    }

    const onResponse = (res: http.IncomingMessage) => {
      tFirstByte = performance.now()
      if (isHttps && !capturedTlsInfo) {
        capturedTlsInfo = extractTlsCertInfo(res.socket)
      }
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
      const ctHeader = headers['content-type'] || ''
      const binary = isBinaryContentType(ctHeader)

      const decodedChunks: Buffer[] = []
      const rawFallbackChunks: Buffer[] = []
      let rawFallbackBytes = 0
      let capturedBytes = 0
      let rawBytes = 0
      let decodedTotalBytes = 0
      let truncated = false
      let stoppedEarly = false

      const finish = (useRawFallback = false, overrideBuf?: Buffer) => {
        const tEnd = performance.now()
        const combined = overrideBuf
          ? overrideBuf
          : Buffer.concat(useRawFallback ? rawFallbackChunks : decodedChunks)
        const reportedBytes = overrideBuf
          ? Math.max(rawBytes, overrideBuf.byteLength)
          : useRawFallback
            ? rawBytes
            : Math.max(rawBytes, decodedTotalBytes)
        let body = ''
        let bodyBase64: string | undefined
        if (binary) {
          body = `[Binary ${ctHeader || 'application/octet-stream'} — ${reportedBytes} bytes]`
          if (combined.byteLength <= MAX_BINARY_PREVIEW_BYTES && !truncated) {
            bodyBase64 = combined.toString('base64')
          }
        } else {
          const textBuf = truncated ? trimIncompleteTrailingUtf8(combined) : combined
          body = textBuf.toString('utf8')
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
          timing: { dnsMs, tcpMs, tlsMs, ttfbMs, downloadMs, totalMs },
          ...(capturedTlsInfo ? { tlsInfo: capturedTlsInfo } : {}),
          sentWire
        })
      }

      const bodyCap = resolveMaxBodyBytes(params.maxBodyBytes)
      const rawDrainCap = Math.max(MAX_RAW_DRAIN_BYTES, bodyCap * 2)
      const decompChain = createDecompressorChain(rawEncoding)

      if (decompChain) {
        let decompFailed = false
        const destroyAllStages = () => {
          for (const st of decompChain.stages) {
            if (!st.destroyed) st.destroy()
          }
        }
        const pushDecoded = (chunk: Buffer) => {
          decodedTotalBytes += chunk.byteLength
          if (capturedBytes < bodyCap) {
            const rem = bodyCap - capturedBytes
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
          if (decodedTotalBytes > bodyCap * 2 && !stoppedEarly) {
            stoppedEarly = true
            truncated = true
            destroyAllStages()
            res.destroy()
            finish(false)
          }
        }

        const finishFallback = () => {
          if (
            decompChain.hasDeflate &&
            rawBytes > 0 &&
            rawFallbackBytes === rawBytes &&
            rawBytes <= bodyCap
          ) {
            const recovered = tryFallbackDeflateRawChain(
              rawFallbackChunks,
              decompChain.encodings,
              bodyCap * 2
            )
            if (recovered) {
              if (recovered.byteLength > bodyCap) {
                truncated = true
                finish(false, recovered.subarray(0, bodyCap))
              } else {
                finish(false, recovered)
              }
              return
            }
          }
          if (rawBytes > rawFallbackBytes) truncated = true
          finish(true)
        }

        const onStageError = () => {
          if (stoppedEarly || decompFailed) return
          decompFailed = true
          destroyAllStages()
          // Wait for res to finish if still open, or finish immediately with fallback
          if (res.readableEnded || res.destroyed) finishFallback()
        }

        for (const st of decompChain.stages) {
          st.on('error', onStageError)
        }
        decompChain.output.on('data', pushDecoded)
        decompChain.output.on('end', () => {
          if (!decompFailed && !stoppedEarly) finish(false)
        })

        res.on('data', (chunk: Buffer) => {
          rawBytes += chunk.byteLength
          if (rawFallbackBytes < bodyCap) {
            const rem = bodyCap - rawFallbackBytes
            const slice = chunk.byteLength <= rem ? chunk : chunk.subarray(0, rem)
            rawFallbackChunks.push(slice)
            rawFallbackBytes += slice.byteLength
          }
          if (rawBytes > rawDrainCap && !stoppedEarly) {
            stoppedEarly = true
            truncated = true
            res.destroy()
            destroyAllStages()
            if (decompFailed) finishFallback()
            else finish(false)
            return
          }
          if (!decompFailed && !stoppedEarly) {
            decompChain.input.write(chunk)
          }
        })
        res.on('end', () => {
          if (stoppedEarly) return
          if (decompFailed) finishFallback()
          else decompChain.input.end()
        })
        res.on('error', (err) => {
          destroyAllStages()
          if (!stoppedEarly) done(err)
        })
      } else {
        res.on('data', (chunk: Buffer) => {
          rawBytes += chunk.byteLength
          decodedTotalBytes = rawBytes
          if (capturedBytes < bodyCap) {
            const remaining = bodyCap - capturedBytes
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
          if (rawBytes > rawDrainCap && !stoppedEarly) {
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

    // Prevent EventEmitter listener leak on reused keep-alive sockets while still capturing TLS cert info
    req.on('socket', (socket) => {
      if (!socket.connecting) {
        if (isHttps && !capturedTlsInfo) {
          capturedTlsInfo = extractTlsCertInfo(socket)
        }
        return
      }
      const onLookup = () => {
        tLookup = performance.now()
      }
      const onConnect = () => {
        tConnect = performance.now()
        if (!isHttps) tTls = tConnect
      }
      const onSecure = () => {
        tTls = performance.now()
        if (isHttps) {
          capturedTlsInfo = extractTlsCertInfo(socket)
        }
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

    const expectEntry = Object.entries(reqHeaders).find(
      ([k]) => k.toLowerCase() === 'expect'
    )
    const expects100Continue = Boolean(
      bodyBuf && expectEntry && /\b100-continue\b/i.test(expectEntry[1])
    )
    if (expects100Continue && bodyBuf) {
      let bodyDispatched = false
      let continueTimer: ReturnType<typeof setTimeout> | null = null
      const clearContinue = () => {
        if (continueTimer) {
          clearTimeout(continueTimer)
          continueTimer = null
        }
        req.off('continue', sendBody)
      }
      const sendBody = () => {
        if (bodyDispatched || req.destroyed || req.writableEnded) return
        bodyDispatched = true
        clearContinue()
        req.write(bodyBuf)
        req.end()
      }
      req.once('continue', sendBody)
      req.once('response', () => {
        bodyDispatched = true
        clearContinue()
        if (!req.writableEnded && !req.destroyed) req.end()
      })
      req.once('error', clearContinue)
      req.once('close', clearContinue)
      continueTimer = setTimeout(sendBody, Math.min(1000, Math.max(100, params.timeoutMs)))
      req.flushHeaders()
    } else {
      if (bodyBuf) req.write(bodyBuf)
      req.end()
    }
  })
}

function parseRetryAfterMs(raw: string | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed)
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(10_000, secs * 1000)
    }
    return null
  }
  const parsedMs = Date.parse(trimmed)
  if (Number.isFinite(parsedMs)) {
    return Math.min(10_000, Math.max(0, parsedMs - Date.now()))
  }
  return null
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
  mutatedVars?: Record<string, string>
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
    if (r.statusText === 'Scripts Disabled' || r.statusText === 'Pre-Script Error') {
      return result
    }
    const hasFailedAssertion = r.assertions.some((a) => !a.passed)
    const shouldRetry =
      Boolean(r.error && !/cancel|abort/i.test(r.error)) ||
      r.status === 429 ||
      r.status >= 500 ||
      hasFailedAssertion
    if (!shouldRetry) {
      return result
    }
    const retryAfterMs = parseRetryAfterMs(r.headers['retry-after'])
    const delayMs =
      retryAfterMs !== null
        ? retryAfterMs
        : Math.min(30_000, baseDelayMs * attempt)
    try {
      await abortableSleep(delayMs, options.signal)
    } catch (err) {
      const msg = formatNetError(err)
      return {
        resolvedUrl: result.resolvedUrl,
        resolvedHeaders: result.resolvedHeaders,
        resolvedBody: result.resolvedBody,
        setCookies: result.setCookies,
        ...(result.mutatedVars ? { mutatedVars: result.mutatedVars } : {}),
        response: {
          ok: false,
          status: 0,
          statusText: 'Cancelled',
          url: result.response.url || request.url,
          method: result.response.method || request.method,
          headers: {},
          body: '',
          bodyTruncated: false,
          contentType: '',
          sizeBytes: 0,
          timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
          redirects: result.response.redirects || [],
          assertions: (request.expects || []).map((rule) => ({
            rule: rule.raw,
            passed: false,
            actual: msg
          })),
          attempts: attempt,
          error: msg,
          errorHint: diagnoseNetworkError(msg, result.response.url || request.url),
          timestamp: Date.now()
        }
      }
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
  mutatedVars?: Record<string, string>
  response: HttpResponseRecord
}> {
  const startedAt = Date.now()
  const vars: Record<string, string> = { ...(options.variables || {}) }
  const scriptLogs: ScriptLogEntry[] = []
  const scriptMutatedVars: Record<string, string> = {}
  const preAssertions: AssertionResult[] = []
  let preDurationMs: number | undefined
  let postDurationMs: number | undefined
  let preError: string | undefined
  let postError: string | undefined
  let scriptSkipped = false
  let scriptSkippedReason: string | undefined

  const hasPreScript = Boolean(request.preScript?.trim())
  const hasPostScript = Boolean(request.postScript?.trim())

  let effectiveRequest: HttpRequestBlock = request

  if (hasPreScript) {
    const rawPreHeaders: Record<string, string> = {}
    for (const h of request.headers || []) {
      if (h.enabled && h.key.trim()) rawPreHeaders[h.key.trim()] = h.value
    }
    const preOut = runPreScript(
      request.preScript || '',
      {
        method: request.method,
        url: request.url,
        headers: rawPreHeaders,
        body: request.body || ''
      },
      {
        allowScripts: options.allowScripts === true,
        vars,
        secretValues: options.secretValues,
        resolveTemplate: resolveTemplateNode
      }
    )

    preDurationMs = preOut.durationMs
    if (preOut.logs.length > 0) scriptLogs.push(...preOut.logs)
    if (preOut.assertions.length > 0) preAssertions.push(...preOut.assertions)
    for (const [k, v] of Object.entries(preOut.mutatedVars || {})) {
      vars[k] = v
      scriptMutatedVars[k] = v
    }
    for (const k of preOut.unsetVars || []) {
      delete vars[k]
    }

    if (options.allowScripts !== true) {
      const reason =
        preOut.error || 'Scripts are disabled in API Studio Settings (allowScripts: false).'
      const safeScriptResult = redactScriptResult(
        {
          skipped: true,
          skippedReason: reason,
          preError: reason,
          logs: scriptLogs
        },
        options.secretValues
      )
      return {
        resolvedUrl: request.url,
        resolvedHeaders: rawPreHeaders,
        resolvedBody: request.body || '',
        setCookies: [],
        response: {
          ok: false,
          status: 0,
          statusText: 'Scripts Disabled',
          url: request.url,
          method: request.method,
          headers: {},
          body: '',
          bodyTruncated: false,
          contentType: '',
          sizeBytes: 0,
          timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
          scriptResult: safeScriptResult,
          redirects: [],
          assertions: (request.expects || []).map((rule) => ({
            rule: rule.raw,
            passed: false,
            actual: reason
          })),
          error: reason,
          errorHint:
            'Enable "Allow pre/post request scripts" (allowScripts) in API Studio Settings to execute # @pre-script blocks.',
          timestamp: startedAt
        }
      }
    }

    if (!preOut.ok) {
      preError = preOut.error || 'Pre-script failed'
      const safeScriptResult = redactScriptResult(
        {
          preDurationMs,
          preError,
          logs: scriptLogs
        },
        options.secretValues
      )
      return {
        resolvedUrl: request.url,
        resolvedHeaders: rawPreHeaders,
        resolvedBody: request.body || '',
        setCookies: [],
        ...(Object.keys(scriptMutatedVars).length > 0 ? { mutatedVars: scriptMutatedVars } : {}),
        response: {
          ok: false,
          status: 0,
          statusText: 'Pre-Script Error',
          url: request.url,
          method: request.method,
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
            totalMs: roundMs(preOut.durationMs)
          },
          scriptResult: safeScriptResult,
          redirects: [],
          assertions: [
            ...preAssertions,
            ...(request.expects || []).map((rule) => ({
              rule: rule.raw,
              passed: false,
              actual: preError || 'Pre-script failed'
            }))
          ],
          ...(Object.keys(scriptMutatedVars).length > 0
            ? { capturedVars: { ...scriptMutatedVars } }
            : {}),
          error: preError,
          errorHint: 'Check the Script Console in the Tests tab to inspect your # @pre-script error.',
          timestamp: startedAt
        }
      }
    }

    if (preOut.mutatedReq) {
      effectiveRequest = {
        ...request,
        method: preOut.mutatedReq.method as HttpMethod,
        url: preOut.mutatedReq.url,
        body: preOut.mutatedReq.body,
        headers: Object.entries(preOut.mutatedReq.headers).map(([key, value]) => ({
          key,
          value,
          enabled: true
        }))
      }
    }
  }

  if (options.resolveOAuth) {
    effectiveRequest = await options.resolveOAuth(effectiveRequest, vars)
  }

  const tpl = (s: string) => (options.skipTemplate ? s : resolveTemplateNode(s, vars))
  const effectiveAuth = resolveEffectiveAuth(effectiveRequest.auth, options.defaultAuth)

  const urlWithPathParams = options.skipTemplate
    ? applyPathParams(effectiveRequest.url.trim(), effectiveRequest.pathParams)
    : applyPathParams(
        effectiveRequest.url.trim(),
        effectiveRequest.pathParams,
        vars,
        NODE_TEMPLATE_OPTIONS
      )
  let resolvedUrl = tpl(urlWithPathParams)
  if (!/^https?:\/\//i.test(resolvedUrl)) {
    resolvedUrl = `http://${resolvedUrl}`
  }
  if (effectiveAuth.type === 'apikey' && effectiveAuth.in === 'query' && effectiveAuth.key.trim()) {
    resolvedUrl = appendQueryParamSafe(
      resolvedUrl,
      effectiveAuth.key.trim(),
      tpl(effectiveAuth.value)
    )
  }

  let initialHeaders: Record<string, string>
  if (options.skipTemplate) {
    initialHeaders = {}
    for (const h of effectiveRequest.headers || []) {
      if (h.enabled && h.key.trim()) initialHeaders[h.key.trim()] = h.value
    }
  } else {
    initialHeaders = buildEffectiveHeaders(
      effectiveRequest,
      vars,
      NODE_TEMPLATE_OPTIONS,
      options.defaultAuth
    )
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
  let bodySummaryForWire: string | undefined
  const redirects: RedirectHop[] = []
  const allSetCookies: string[] = []
  let currentUrl = resolvedUrl
  let currentMethod = effectiveRequest.method
  let finalSentWire: SentWireSnapshot | undefined
  let finalTlsInfo: TlsCertInfo | undefined

  // Overall deadline across all redirect hops & digest retries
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

    if (effectiveRequest.bodyKind === 'multipart') {
      const fields = effectiveRequest.formFields || []
      const mp = buildMultipartBody(
        fields,
        vars,
        options.workspaceRoot,
        Boolean(options.skipTemplate)
      )
      bodyBuffer = mp.buffer
      resolvedBody = mp.summary
      bodySummaryForWire = mp.summary
      deleteHeaderCaseInsensitive(hopHeaders, 'content-type')
      deleteHeaderCaseInsensitive(resolvedHeaders, 'content-type')
      hopHeaders['Content-Type'] = mp.contentType
      resolvedHeaders['Content-Type'] = mp.contentType
    } else if (effectiveRequest.bodyKind === 'form') {
      const fields = effectiveRequest.formFields || []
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
    } else if (effectiveRequest.bodyKind === 'binary') {
      const cleanPath = tpl(effectiveRequest.binaryFilePath || '').trim()
      if (!cleanPath) {
        throw new Error('Binary body requires a workspace-relative file path.')
      }
      const filePath = resolveSafeUploadPath(
        cleanPath,
        options.workspaceRoot,
        MAX_BINARY_BODY_BYTES,
        'Binary body file'
      )
      bodyBuffer = fs.readFileSync(filePath)
      const fileName = path.basename(filePath)
      resolvedBody = `[Binary file: ${fileName} (${bodyBuffer.byteLength} bytes)]`
      bodySummaryForWire = resolvedBody
      if (!Object.keys(hopHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        const mime = guessMime(fileName)
        hopHeaders['Content-Type'] = mime
        resolvedHeaders['Content-Type'] = mime
      }
    } else {
      resolvedBody = tpl(effectiveRequest.body || '')
      bodyBuffer = resolvedBody ? Buffer.from(resolvedBody, 'utf8') : null
    }

    // GET and HEAD requests never transmit a body on the wire; clear any leftover draft
    // bodyBuffer before request signing (AWS SigV4, OAuth 1.0a) and Digest auth-int hashing.
    if (currentMethod.toUpperCase() === 'GET' || currentMethod.toUpperCase() === 'HEAD') {
      bodyBuffer = null
      bodySummaryForWire = undefined
    }

    // Apply request-level cryptographic signing AFTER exact URL + bodyBuffer are finalized
    const applyRequestSigning = (
      targetMethod: string,
      targetUrl: string,
      targetHeaders: Record<string, string>,
      targetBuf: Buffer | null
    ): void => {
      if (effectiveAuth.type === 'aws-sigv4') {
        deleteHeaderCaseInsensitive(targetHeaders, 'authorization')
        deleteHeaderCaseInsensitive(targetHeaders, 'x-amz-date')
        deleteHeaderCaseInsensitive(targetHeaders, 'x-amz-content-sha256')
        deleteHeaderCaseInsensitive(targetHeaders, 'x-amz-security-token')
        const signed = signAwsSigV4({
          method: targetMethod,
          url: targetUrl,
          headers: targetHeaders,
          body: targetBuf,
          config: {
            accessKeyId: tpl(effectiveAuth.accessKeyId),
            secretAccessKey: tpl(effectiveAuth.secretAccessKey),
            ...(effectiveAuth.sessionToken
              ? { sessionToken: tpl(effectiveAuth.sessionToken) }
              : {}),
            region: tpl(effectiveAuth.region),
            service: tpl(effectiveAuth.service),
            unsignedPayload: effectiveAuth.unsignedPayload
          }
        })
        for (const k of Object.keys(targetHeaders)) delete targetHeaders[k]
        Object.assign(targetHeaders, signed.headers)
      } else if (effectiveAuth.type === 'oauth1') {
        const ctEntry = Object.entries(targetHeaders).find(
          ([k]) => k.toLowerCase() === 'content-type'
        )
        const oauthHeader = signOAuth1Header({
          method: targetMethod,
          url: targetUrl,
          contentType: ctEntry ? ctEntry[1] : undefined,
          body: targetBuf,
          config: {
            consumerKey: tpl(effectiveAuth.consumerKey),
            consumerSecret: tpl(effectiveAuth.consumerSecret),
            ...(effectiveAuth.token ? { token: tpl(effectiveAuth.token) } : {}),
            ...(effectiveAuth.tokenSecret
              ? { tokenSecret: tpl(effectiveAuth.tokenSecret) }
              : {}),
            signatureMethod: effectiveAuth.signatureMethod
          }
        })
        deleteHeaderCaseInsensitive(targetHeaders, 'authorization')
        targetHeaders['Authorization'] = oauthHeader
      }
    }

    if (effectiveAuth.type === 'aws-sigv4' || effectiveAuth.type === 'oauth1') {
      applyRequestSigning(currentMethod, currentUrl, hopHeaders, bodyBuffer)
      for (const k of Object.keys(resolvedHeaders)) delete resolvedHeaders[k]
      Object.assign(resolvedHeaders, hopHeaders)
    }

    let currentBuf = bodyBuffer
    const initialOrigin = new URL(currentUrl).origin
    let leftInitialOrigin = false
    const visited = new Set<string>([`${currentMethod} ${currentUrl}`])

    let lastResult = await performSingleRequest({
      url: currentUrl,
      method: currentMethod,
      headers: hopHeaders,
      bodyBuffer: currentBuf,
      bodySummary: bodySummaryForWire,
      timeoutMs: options.timeoutMs,
      allowInsecureLocalhost: options.allowInsecureLocalhost,
      proxyUrl: options.proxyUrl,
      ca: caBuf,
      cert: certBuf,
      key: keyBuf,
      maxBodyBytes: options.maxBodyBytes,
      secretValues: options.secretValues,
      signal: deadlineAc.signal,
      onSentWire: (wire) => {
        finalSentWire = wire
      }
    })
    finalSentWire = lastResult.sentWire
    if (lastResult.tlsInfo) finalTlsInfo = lastResult.tlsInfo
    if (lastResult.setCookies.length > 0) {
      allSetCookies.push(...lastResult.setCookies)
      options.storeSetCookies?.(currentUrl, lastResult.setCookies)
    }

    // Transparent RFC 7616 HTTP Digest 401 challenge-response (same-origin only, max 1 retry + 1 stale retry)
    let digestRetries = 0
    let digestStaleRetries = 0
    const maybeRetryDigest = async (): Promise<void> => {
      if (effectiveAuth.type !== 'digest') return
      while (lastResult.status === 401 && lastResult.headers['www-authenticate']) {
        if (new URL(currentUrl).origin !== initialOrigin) return
        const challenge = parseDigestChallenge(lastResult.headers['www-authenticate'])
        if (!challenge) return
        if (digestRetries === 0) {
          digestRetries += 1
        } else if (challenge.stale === true && digestStaleRetries === 0) {
          digestStaleRetries += 1
        } else {
          return
        }
        const digestHeader = buildDigestAuthHeader({
          username: tpl(effectiveAuth.username),
          password: tpl(effectiveAuth.password),
          method: currentMethod,
          uri: currentUrl,
          challenge,
          algorithm: effectiveAuth.algorithm,
          body: currentBuf,
          nc: 1
        })
        deleteHeaderCaseInsensitive(hopHeaders, 'authorization')
        deleteHeaderCaseInsensitive(resolvedHeaders, 'authorization')
        hopHeaders['Authorization'] = digestHeader
        resolvedHeaders['Authorization'] = digestHeader
        // Refresh cookies received on the 401 challenge response before retrying
        if (options.getCookieHeader && !userProvidedCookie) {
          deleteHeaderCaseInsensitive(hopHeaders, 'cookie')
          const refreshedCookie = options.getCookieHeader(currentUrl)
          if (refreshedCookie) {
            hopHeaders['Cookie'] = refreshedCookie
          }
        }
        const remainingMs = Math.max(100, options.timeoutMs - (Date.now() - startedAt))
        lastResult = await performSingleRequest({
          url: currentUrl,
          method: currentMethod,
          headers: hopHeaders,
          bodyBuffer: currentBuf,
          bodySummary: bodySummaryForWire,
          timeoutMs: remainingMs,
          allowInsecureLocalhost: options.allowInsecureLocalhost,
          proxyUrl: options.proxyUrl,
          ca: caBuf,
          cert: certBuf,
          key: keyBuf,
          maxBodyBytes: options.maxBodyBytes,
          secretValues: options.secretValues,
          signal: deadlineAc.signal,
          onSentWire: (wire) => {
            finalSentWire = wire
          }
        })
        finalSentWire = lastResult.sentWire
        if (lastResult.tlsInfo) finalTlsInfo = lastResult.tlsInfo
        if (lastResult.setCookies.length > 0) {
          allSetCookies.push(...lastResult.setCookies)
          options.storeSetCookies?.(currentUrl, lastResult.setCookies)
        }
      }
    }

    await maybeRetryDigest()

    const apiKeyHeaderLower =
      effectiveAuth.type === 'apikey' &&
      effectiveAuth.in === 'header' &&
      effectiveAuth.key.trim()
        ? effectiveAuth.key.trim().toLowerCase()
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
      redirects.push({
        status: lastResult.status,
        from: currentUrl,
        to: nextUrl,
        latencyMs: lastResult.timing.totalMs
      })

      const isCrossOrigin = nextParsed.origin !== prevParsed.origin
      if (nextParsed.origin !== initialOrigin) {
        leftInitialOrigin = true
      }
      if (isCrossOrigin) {
        for (const k of Object.keys(hopHeaders)) {
          const lower = k.trim().toLowerCase()
          if (
            lower === 'authorization' ||
            lower === 'proxy-authorization' ||
            lower === 'cookie' ||
            lower === 'host' ||
            lower.startsWith('x-amz-') ||
            (apiKeyHeaderLower !== null && lower === apiKeyHeaderLower) ||
            SENSITIVE_HEADER_RE.test(lower)
          ) {
            delete hopHeaders[k]
          }
        }
      }

      if (
        (lastResult.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
        ((lastResult.status === 301 || lastResult.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET'
        currentBuf = null
        bodySummaryForWire = undefined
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

      // Re-sign AWS SigV4 & OAuth 1.0a for updated method/URL/body on same-origin redirects
      if (
        !leftInitialOrigin &&
        !isCrossOrigin &&
        nextParsed.origin === initialOrigin &&
        (effectiveAuth.type === 'aws-sigv4' || effectiveAuth.type === 'oauth1')
      ) {
        applyRequestSigning(currentMethod, nextUrl, hopHeaders, currentBuf)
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
        bodySummary: bodySummaryForWire,
        timeoutMs: remainingMs,
        allowInsecureLocalhost: options.allowInsecureLocalhost,
        proxyUrl: options.proxyUrl,
        ca: caBuf,
        cert: certBuf,
        key: keyBuf,
        maxBodyBytes: options.maxBodyBytes,
        secretValues: options.secretValues,
        signal: deadlineAc.signal,
        onSentWire: (wire) => {
          finalSentWire = wire
        }
      })
      finalSentWire = lastResult.sentWire
      if (lastResult.tlsInfo) finalTlsInfo = lastResult.tlsInfo
      if (lastResult.setCookies.length > 0) {
        allSetCookies.push(...lastResult.setCookies)
        options.storeSetCookies?.(currentUrl, lastResult.setCookies)
      }
      await maybeRetryDigest()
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
      ...(finalTlsInfo ? { tlsInfo: finalTlsInfo } : {}),
      ...(finalSentWire ? { sentWire: finalSentWire } : {}),
      redirects,
      timestamp: startedAt
    }

    const assertions: AssertionResult[] = [
      ...preAssertions,
      ...evaluateAssertions(effectiveRequest.expects || [], baseResponse)
    ]
    const capturedVars: Record<string, string> = { ...scriptMutatedVars }
    if (effectiveRequest.captures && effectiveRequest.captures.length > 0) {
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
      for (const cap of effectiveRequest.captures) {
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

    if (hasPostScript) {
      if (options.allowScripts !== true) {
        scriptSkipped = true
        scriptSkippedReason = 'Scripts are disabled in API Studio Settings (allowScripts: false).'
      } else {
        const postVars: Record<string, string> = { ...vars, ...capturedVars }
        const postOut = runPostScript(
          effectiveRequest.postScript || '',
          {
            method: currentMethod,
            url: currentUrl,
            headers: resolvedHeaders,
            body: resolvedBody
          },
          {
            status: baseResponse.status,
            statusText: baseResponse.statusText,
            ok: baseResponse.ok,
            url: baseResponse.url,
            headers: baseResponse.headers,
            body: baseResponse.body,
            timing: baseResponse.timing
          },
          {
            allowScripts: true,
            vars: postVars,
            secretValues: options.secretValues,
            resolveTemplate: resolveTemplateNode
          }
        )
        postDurationMs = postOut.durationMs
        if (postOut.logs.length > 0) scriptLogs.push(...postOut.logs)
        if (postOut.assertions.length > 0) assertions.push(...postOut.assertions)
        for (const [k, v] of Object.entries(postOut.mutatedVars || {})) {
          capturedVars[k] = v
          scriptMutatedVars[k] = v
        }
        if (!postOut.ok) {
          postError = postOut.error || 'Post-script failed'
        }
      }
    }

    let scriptResult: ScriptRunResult | undefined
    if (hasPreScript || hasPostScript) {
      scriptResult = redactScriptResult(
        {
          ...(scriptSkipped ? { skipped: true } : {}),
          ...(scriptSkippedReason ? { skippedReason: scriptSkippedReason } : {}),
          ...(preDurationMs !== undefined ? { preDurationMs } : {}),
          ...(postDurationMs !== undefined ? { postDurationMs } : {}),
          ...(preError ? { preError } : {}),
          ...(postError ? { postError } : {}),
          logs: scriptLogs
        },
        options.secretValues
      )
    }

    const response: HttpResponseRecord = {
      ...baseResponse,
      ...(scriptResult ? { scriptResult } : {}),
      assertions,
      ...(Object.keys(capturedVars).length > 0 ? { capturedVars } : {})
    }
    return {
      resolvedUrl,
      resolvedHeaders,
      resolvedBody,
      setCookies: allSetCookies,
      ...(Object.keys(scriptMutatedVars).length > 0 ? { mutatedVars: scriptMutatedVars } : {}),
      response
    }
  } catch (err) {
    const rawMsg = formatNetError(err)
    const msg =
      timedOutOverall && !options.signal?.aborted
        ? `Request timed out after ${options.timeoutMs}ms`
        : rawMsg
    const isCancelled = Boolean(options.signal?.aborted) || /cancel|abort/i.test(msg)
    const errScriptResult =
      hasPreScript || hasPostScript
        ? redactScriptResult(
            {
              ...(scriptSkipped ? { skipped: true } : {}),
              ...(scriptSkippedReason ? { skippedReason: scriptSkippedReason } : {}),
              ...(preDurationMs !== undefined ? { preDurationMs } : {}),
              ...(preError ? { preError } : {}),
              logs: scriptLogs
            },
            options.secretValues
          )
        : undefined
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
      ...(finalTlsInfo ? { tlsInfo: finalTlsInfo } : {}),
      ...(finalSentWire ? { sentWire: finalSentWire } : {}),
      ...(errScriptResult ? { scriptResult: errScriptResult } : {}),
      redirects,
      assertions: [
        ...preAssertions,
        ...(effectiveRequest.expects || []).map((rule) => ({
          rule: rule.raw,
          passed: false,
          actual: msg
        }))
      ],
      ...(Object.keys(scriptMutatedVars).length > 0
        ? { capturedVars: { ...scriptMutatedVars } }
        : {}),
      error: msg,
      errorHint: diagnoseNetworkError(msg, currentUrl),
      timestamp: startedAt
    }
    return {
      resolvedUrl,
      resolvedHeaders,
      resolvedBody,
      setCookies: allSetCookies,
      ...(Object.keys(scriptMutatedVars).length > 0 ? { mutatedVars: scriptMutatedVars } : {}),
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

function buildLatencyHistogram(sorted: number[]): BenchmarkHistogramBucket[] {
  if (sorted.length === 0) return []
  const minVal = sorted[0]
  const maxVal = sorted[sorted.length - 1]
  if (maxVal <= minVal) {
    const v = roundMs(minVal)
    return [{ bucketLabel: `${v} ms`, minMs: v, maxMs: v, count: sorted.length }]
  }

  const bucketCount = 6
  const step = (maxVal - minVal) / bucketCount
  const fmtBound = (v: number): string => {
    if (v >= 1000) return `${roundMs(v / 1000)}s`
    return step >= 2 ? String(Math.round(v)) : String(roundMs(v))
  }

  const buckets: BenchmarkHistogramBucket[] = []
  for (let i = 0; i < bucketCount; i++) {
    const lo = minVal + i * step
    const hi = i === bucketCount - 1 ? maxVal : minVal + (i + 1) * step
    const loR = roundMs(lo)
    const hiR = roundMs(hi)
    const unit = hi >= 1000 && lo >= 1000 ? '' : ' ms'
    buckets.push({
      bucketLabel: `${fmtBound(lo)}–${fmtBound(hi)}${unit}`,
      minMs: loR,
      maxMs: hiR,
      count: 0
    })
  }

  for (const sample of sorted) {
    const rawIdx = Math.floor((sample - minVal) / step)
    const idx = Math.min(bucketCount - 1, Math.max(0, rawIdx))
    buckets[idx].count += 1
  }

  return buckets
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

  // Never spin VM sandboxes during load benchmarks
  const benchmarkReq: HttpRequestBlock = {
    ...request,
    preScript: undefined,
    postScript: undefined
  }
  const benchmarkOpts: ExecuteOptions = {
    ...options,
    allowScripts: false
  }

  const startedAt = performance.now()
  const runWorker = async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= count || options.signal?.aborted) break
      const res = await executeHttpRequest(benchmarkReq, benchmarkOpts)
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
    url: redactUrl(resolvedUrl, options.secretValues),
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
    statusCounts,
    histogram: buildLatencyHistogram(latencies)
  }
}
