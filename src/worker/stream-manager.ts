import * as crypto from 'node:crypto'
import * as http from 'node:http'
import * as https from 'node:https'
import type * as net from 'node:net'
import { SENSITIVE_HEADER_RE } from '../shared/redaction'
import type {
  GraphqlSubEvent,
  StreamConnectOptions,
  StreamMessage,
  StreamStatus
} from '../shared/types'
import { formatNetError, isLocalHostname } from './http-runner'

const MAX_SSE_BUFFER_BYTES = 128 * 1024
const MAX_SSE_REDIRECTS = 5
const MAX_GQL_SUBSCRIPTIONS = 8
const DEFAULT_GQL_ACK_TIMEOUT_MS = 10_000
const MAX_LAST_KNOWN_META = 100
const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024
const VALID_HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

interface ActiveConnection {
  status: StreamStatus
  close: () => void
  send?: (data: string) => void
}

interface ActiveGraphqlSub {
  id: string
  close: (emitClosed: boolean) => void
}

export interface GraphqlSubscriptionOptions {
  url: string
  query: string
  variables?: Record<string, unknown>
  operationName?: string
  headers?: Record<string, string>
  connectionParams?: Record<string, unknown>
  ackTimeoutMs?: number
  allowInsecureLocalhost?: boolean
}

function stripError(status: StreamStatus): Omit<StreamStatus, 'error'> {
  const { error: _ignored, ...rest } = status
  return rest
}

function normalizeWsUrl(rawUrl: string): string {
  let wsUrl = rawUrl.trim()
  if (/^http:\/\//i.test(wsUrl)) wsUrl = `ws://${wsUrl.slice(7)}`
  else if (/^https:\/\//i.test(wsUrl)) wsUrl = `wss://${wsUrl.slice(8)}`
  else if (!/^wss?:\/\//i.test(wsUrl)) wsUrl = `ws://${wsUrl}`
  const parsed = new URL(wsUrl)
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`)
  }
  return wsUrl
}

function sanitizeSubprotocols(protocols?: string[]): string[] {
  if (!Array.isArray(protocols)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of protocols) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim()
    if (!clean || /[\s,\r\n\0]/.test(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function validateWsHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [rawKey, rawVal] of Object.entries(headers || {})) {
    if (/[\x00-\x1f\x7f]/.test(rawKey)) {
      throw new Error(
        `Invalid WebSocket header name "${rawKey.replace(/[\x00-\x1f\x7f]/g, ' ')}".`
      )
    }
    const key = rawKey.trim()
    if (!key) continue
    if (!VALID_HTTP_HEADER_NAME_RE.test(key)) {
      throw new Error(
        `Invalid WebSocket header name "${rawKey.replace(/[\x00-\x1f\x7f]/g, ' ')}".`
      )
    }
    const val = String(rawVal ?? '')
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(val)) {
      throw new Error(`Invalid control characters in WebSocket header "${key}".`)
    }
    out[key] = val
  }
  return out
}

interface ManagedWebSocket {
  readonly readyState: number
  readonly protocol: string
  send(data: string): void
  close(code?: number, reason?: string): void
  terminate?(): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void
  addEventListener(type: 'error', listener: (ev: unknown) => void): void
  addEventListener(type: 'close', listener: (ev: { code: number; reason: string }) => void): void
}

const MAX_STREAM_JSON_BYTES = 64 * 1024
const MAX_GQL_ERROR_JSON_BYTES = 4 * 1024

export function clipStringForJsonBytes(str: string, maxJsonBytes: number): string {
  if (!str || maxJsonBytes <= 2) return ''
  // Fast path: worst-case JSON expansion per UTF-16 code unit is 6 bytes (\u00xx)
  if (str.length * 6 + 2 <= maxJsonBytes) return str
  if (Buffer.byteLength(JSON.stringify(str), 'utf8') <= maxJsonBytes) return str
  let lo = 0
  let hi = Math.min(str.length, maxJsonBytes)
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    const candidate = str.slice(0, mid)
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxJsonBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  // Avoid splitting a UTF-16 surrogate pair
  if (lo > 0) {
    const code = str.charCodeAt(lo - 1)
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1
  }
  return str.slice(0, lo)
}

function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength
  let headerLen = 2
  if (len >= 126 && len <= 65535) headerLen = 4
  else if (len > 65535) headerLen = 10
  const frame = Buffer.allocUnsafe(headerLen + 4 + len)
  frame[0] = 0x80 | (opcode & 0x0f)
  if (len < 126) {
    frame[1] = 0x80 | len
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(len, 2)
  } else {
    frame[1] = 0x80 | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
  }
  const mask = crypto.randomBytes(4)
  mask.copy(frame, headerLen)
  const dataOff = headerLen + 4
  for (let i = 0; i < len; i++) {
    frame[dataOff + i] = payload[i] ^ mask[i & 3]
  }
  return frame
}

/**
 * Pure-Node RFC 6455 client over `http.request` / `https.request` with explicit socket
 * ownership so `close()` and `terminate()` never leak ref'd TCP/TLS sockets when a peer
 * ignores WebSocket Close handshakes.
 */
function createRawNodeWebSocket(
  parsedUrl: URL,
  headers: Record<string, string>,
  protocols: string[],
  allowInsecureLocalhost: boolean
): ManagedWebSocket {
  const listeners: Record<string, ((ev: never) => void)[]> = {
    open: [],
    message: [],
    error: [],
    close: []
  }
  const dispatch = (type: string, ev?: unknown) => {
    for (const fn of [...(listeners[type] || [])]) {
      fn(ev as never)
    }
  }

  let readyState = 0
  let negotiatedProtocol = ''
  let sock: net.Socket | null = null
  let forceDestroyTimer: ReturnType<typeof setTimeout> | null = null
  let closedEmitted = false
  let recvBuf: Buffer = Buffer.alloc(0)
  let fragOpcode: number | null = null
  let fragChunks: Buffer[] = []
  let fragBytes = 0

  const clearForceDestroyTimer = () => {
    if (forceDestroyTimer) {
      clearTimeout(forceDestroyTimer)
      forceDestroyTimer = null
    }
  }

  const emitCloseOnce = (code: number, reason: string) => {
    if (closedEmitted) return
    closedEmitted = true
    readyState = 3
    dispatch('close', { code, reason })
  }

  const failProtocol = (code: number, msg: string) => {
    dispatch('error', { message: msg })
    clearForceDestroyTimer()
    if (sock && !sock.destroyed) {
      try {
        const closePayload = Buffer.alloc(2)
        closePayload.writeUInt16BE(code, 0)
        sock.end(encodeClientWsFrame(0x8, closePayload))
      } catch {
        // ignore
      }
      sock.destroy()
    }
    emitCloseOnce(code, msg)
  }

  const processFrames = () => {
    while (recvBuf.byteLength >= 2) {
      const b0 = recvBuf[0]
      const b1 = recvBuf[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let off = 2

      if (rsv !== 0) {
        failProtocol(1002, 'WebSocket protocol error: non-zero RSV bits.')
        return
      }
      if (payloadLen === 126) {
        if (recvBuf.byteLength < 4) return
        payloadLen = recvBuf.readUInt16BE(2)
        off = 4
      } else if (payloadLen === 127) {
        if (recvBuf.byteLength < 10) return
        const bigLen = recvBuf.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          failProtocol(1009, 'WebSocket frame exceeded size limit.')
          return
        }
        payloadLen = Number(bigLen)
        off = 10
      }
      if (payloadLen > MAX_WS_FRAME_BYTES) {
        failProtocol(1009, 'WebSocket frame exceeded size limit.')
        return
      }
      const maskLen = masked ? 4 : 0
      if (recvBuf.byteLength < off + maskLen + payloadLen) return

      let payload = Buffer.from(recvBuf.subarray(off + maskLen, off + maskLen + payloadLen))
      if (masked) {
        const maskKey = recvBuf.subarray(off, off + 4)
        for (let i = 0; i < payload.byteLength; i++) payload[i] ^= maskKey[i & 3]
      }
      recvBuf =
        off + maskLen + payloadLen >= recvBuf.byteLength
          ? Buffer.alloc(0)
          : Buffer.from(recvBuf.subarray(off + maskLen + payloadLen))

      if (opcode === 0x8) {
        const closeCode = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1005
        const closeReason = payload.byteLength > 2 ? payload.subarray(2).toString('utf8') : ''
        if (readyState === 1 && sock && !sock.destroyed) {
          readyState = 2
          try {
            sock.end(encodeClientWsFrame(0x8, payload.subarray(0, Math.min(2, payload.byteLength))))
          } catch {
            // ignore
          }
        }
        clearForceDestroyTimer()
        sock?.destroy()
        emitCloseOnce(closeCode, closeReason)
        return
      }
      if (opcode === 0x9) {
        if (readyState === 1 && sock && !sock.destroyed) {
          try {
            sock.write(encodeClientWsFrame(0xa, payload))
          } catch {
            // ignore
          }
        }
        continue
      }
      if (opcode === 0xa) continue

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          const data =
            opcode === 0x1
              ? payload.toString('utf8')
              : payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
          dispatch('message', { data })
        } else {
          fragOpcode = opcode
          fragChunks = [payload]
          fragBytes = payload.byteLength
        }
      } else if (opcode === 0x0 && fragOpcode !== null) {
        fragBytes += payload.byteLength
        if (fragBytes > MAX_WS_FRAME_BYTES) {
          failProtocol(1009, 'Fragmented WebSocket message exceeded size limit.')
          return
        }
        fragChunks.push(payload)
        if (fin) {
          const full = Buffer.concat(fragChunks)
          const op = fragOpcode
          fragOpcode = null
          fragChunks = []
          fragBytes = 0
          const data =
            op === 0x1
              ? full.toString('utf8')
              : full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength)
          dispatch('message', { data })
        }
      } else {
        failProtocol(1002, `Unsupported WebSocket opcode: ${opcode}`)
        return
      }
    }
  }

  const wsKey = crypto.randomBytes(16).toString('base64')
  const expectedAccept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64')
  const hostBare = parsedUrl.hostname.startsWith('[') && parsedUrl.hostname.endsWith(']')
    ? parsedUrl.hostname.slice(1, -1)
    : parsedUrl.hostname

  const reqHeaders: http.OutgoingHttpHeaders = {
    ...headers,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': wsKey,
    'Sec-WebSocket-Version': '13',
    ...(protocols.length > 0 ? { 'Sec-WebSocket-Protocol': protocols.join(', ') } : {})
  }

  const isSecure = parsedUrl.protocol === 'wss:'
  const rejectUnauthorized = !(
    isSecure &&
    allowInsecureLocalhost &&
    isLocalHostname(parsedUrl.hostname)
  )
  const req = isSecure
    ? https.request({
        hostname: hostBare,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname || '/'}${parsedUrl.search}`,
        method: 'GET',
        headers: reqHeaders,
        agent: false,
        rejectUnauthorized
      })
    : http.request({
        hostname: hostBare,
        port: parsedUrl.port ? Number(parsedUrl.port) : 80,
        path: `${parsedUrl.pathname || '/'}${parsedUrl.search}`,
        method: 'GET',
        headers: reqHeaders,
        agent: false
      })

  req.on('upgrade', (res, socket, head) => {
    if (closedEmitted) {
      socket.destroy()
      return
    }
    const accept = typeof res.headers['sec-websocket-accept'] === 'string'
      ? res.headers['sec-websocket-accept'].trim()
      : ''
    if (accept !== expectedAccept) {
      socket.destroy()
      dispatch('error', { message: 'Invalid WebSocket Sec-WebSocket-Accept header.' })
      emitCloseOnce(1002, 'Invalid Sec-WebSocket-Accept')
      return
    }
    negotiatedProtocol =
      typeof res.headers['sec-websocket-protocol'] === 'string'
        ? res.headers['sec-websocket-protocol'].trim()
        : ''
    if (
      negotiatedProtocol &&
      (protocols.length === 0 || !protocols.includes(negotiatedProtocol))
    ) {
      socket.destroy()
      dispatch('error', {
        message: `Unexpected WebSocket Sec-WebSocket-Protocol "${negotiatedProtocol}".`
      })
      emitCloseOnce(1002, 'Unexpected Sec-WebSocket-Protocol')
      return
    }
    sock = socket
    readyState = 1
    dispatch('open')

    socket.on('data', (chunk: Buffer) => {
      recvBuf = recvBuf.byteLength === 0 ? chunk : Buffer.concat([recvBuf, chunk])
      processFrames()
    })
    socket.on('error', (err) => {
      dispatch('error', { message: formatNetError(err) })
    })
    socket.on('close', () => {
      clearForceDestroyTimer()
      emitCloseOnce(1006, '')
    })

    if (head && head.byteLength > 0) {
      recvBuf = Buffer.from(head)
      processFrames()
    }
  })

  req.on('response', (res) => {
    res.resume()
    dispatch('error', { message: `WebSocket handshake failed: HTTP ${res.statusCode ?? 0}` })
    emitCloseOnce(1006, `HTTP ${res.statusCode ?? 0}`)
  })

  req.on('error', (err) => {
    dispatch('error', { message: formatNetError(err) })
    emitCloseOnce(1006, formatNetError(err))
  })

  req.end()

  return {
    get readyState() {
      return readyState
    },
    get protocol() {
      return negotiatedProtocol
    },
    send(data: string) {
      if (readyState !== 1 || !sock || sock.destroyed) {
        throw new Error('WebSocket is not open.')
      }
      sock.write(encodeClientWsFrame(0x1, Buffer.from(data, 'utf8')))
    },
    close(code = 1000, reason = '') {
      if (readyState === 3) {
        if (sock && !sock.destroyed) sock.destroy()
        return
      }
      if (readyState === 0) {
        readyState = 3
        req.destroy()
        emitCloseOnce(code, reason)
        return
      }
      readyState = 2
      if (sock && !sock.destroyed) {
        const s = sock
        const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123)
        const payload = Buffer.allocUnsafe(2 + reasonBuf.byteLength)
        payload.writeUInt16BE(code, 0)
        reasonBuf.copy(payload, 2)
        try {
          s.end(encodeClientWsFrame(0x8, payload))
        } catch {
          s.destroy()
        }
        clearForceDestroyTimer()
        forceDestroyTimer = setTimeout(() => {
          forceDestroyTimer = null
          if (!s.destroyed) s.destroy()
        }, 200)
        forceDestroyTimer.unref?.()
      }
      emitCloseOnce(code, reason)
    },
    terminate() {
      clearForceDestroyTimer()
      readyState = 3
      try {
        req.destroy()
      } catch {
        // ignore
      }
      if (sock && !sock.destroyed) {
        try {
          sock.destroy()
        } catch {
          // ignore
        }
      }
      emitCloseOnce(1000, '')
    },
    addEventListener(type: string, listener: (ev: never) => void) {
      if (!listeners[type]) listeners[type] = []
      listeners[type].push(listener)
    }
  }
}

function createNodeWebSocket(
  wsUrl: string,
  headers: Record<string, string>,
  protocols: string[],
  allowInsecureLocalhost = false
): ManagedWebSocket {
  const cleanHeaders = validateWsHeaders(headers)
  const parsed = new URL(wsUrl)
  return createRawNodeWebSocket(parsed, cleanHeaders, protocols, allowInsecureLocalhost)
}

export class StreamManager {
  private connections = new Map<string, ActiveConnection>()
  private lastKnownMeta = new Map<string, { kind: 'ws' | 'sse'; url: string }>()
  private gqlSubs = new Map<string, ActiveGraphqlSub>()
  private seq = 0
  private shuttingDown = false
  private onStatus: (status: StreamStatus) => void
  private onMessage: (msg: StreamMessage) => void

  constructor(
    onStatus: (status: StreamStatus) => void,
    onMessage: (msg: StreamMessage) => void
  ) {
    this.onStatus = onStatus
    this.onMessage = onMessage
  }

  private emitStatus(status: StreamStatus): void {
    if (this.shuttingDown) return
    this.onStatus(status)
  }

  private emitMessage(msg: StreamMessage): void {
    if (this.shuttingDown) return
    this.onMessage(msg)
  }

  private nextMsgId(): string {
    this.seq += 1
    return `sm-${Date.now().toString(36)}-${this.seq}`
  }

  private recordLastKnownMeta(connectionId: string, meta: { kind: 'ws' | 'sse'; url: string }): void {
    this.lastKnownMeta.delete(connectionId)
    this.lastKnownMeta.set(connectionId, meta)
    while (this.lastKnownMeta.size > MAX_LAST_KNOWN_META) {
      const oldest = this.lastKnownMeta.keys().next().value
      if (oldest === undefined) break
      this.lastKnownMeta.delete(oldest)
    }
  }

  list(): StreamStatus[] {
    return Array.from(this.connections.values()).map((c) => c.status)
  }

  connect(params: StreamConnectOptions): StreamStatus {
    const rawUrl = typeof params?.url === 'string' ? params.url.trim() : ''
    if (!rawUrl) {
      throw new Error('Stream URL is required.')
    }
    const kind = params.kind === 'sse' ? 'sse' : 'ws'
    const connectionId = `${kind}-${Date.now().toString(36)}-${++this.seq}`
    const status: StreamStatus = {
      connectionId,
      kind,
      url: rawUrl,
      state: 'connecting'
    }

    if (kind === 'ws') {
      return this.connectWs(
        connectionId,
        rawUrl,
        params.headers || {},
        sanitizeSubprotocols(params.protocols),
        Boolean(params.allowInsecureLocalhost),
        status
      )
    }
    return this.connectSse(
      connectionId,
      rawUrl,
      params.headers || {},
      Boolean(params.allowInsecureLocalhost),
      typeof params.lastEventId === 'string' ? params.lastEventId : undefined,
      status
    )
  }

  private connectWs(
    connectionId: string,
    url: string,
    headers: Record<string, string>,
    protocols: string[],
    allowInsecureLocalhost: boolean,
    status: StreamStatus
  ): StreamStatus {
    let wsUrl: string
    try {
      wsUrl = normalizeWsUrl(url)
    } catch (err) {
      throw new Error(
        `Invalid WebSocket URL: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      )
    }

    status.url = wsUrl
    const ws = createNodeWebSocket(wsUrl, headers, protocols, allowInsecureLocalhost)
    this.recordLastKnownMeta(connectionId, { kind: 'ws', url: wsUrl })

    let aborted = false
    let hadError = false
    let lastErrorDetail = ''

    const entry: ActiveConnection = {
      status,
      close: () => {
        aborted = true
        try {
          if (this.shuttingDown && ws.terminate) ws.terminate()
          else ws.close()
        } catch {
          // ignore
        }
      },
      send: (data: string) => {
        if (ws.readyState !== 1) {
          throw new Error('WebSocket is not open.')
        }
        ws.send(data)
        this.emitMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'out',
          data,
          timestamp: Date.now()
        })
      }
    }
    this.connections.set(connectionId, entry)
    this.emitStatus(status)

    ws.addEventListener('open', () => {
      if (aborted) return
      const negotiatedProto = typeof ws.protocol === 'string' && ws.protocol ? ws.protocol : undefined
      entry.status = {
        ...stripError(entry.status),
        state: 'open',
        ...(negotiatedProto ? { protocol: negotiatedProto } : {})
      }
      this.emitStatus(entry.status)
      this.emitMessage({
        id: this.nextMsgId(),
        connectionId,
        direction: 'system',
        data: `Connected to ${wsUrl}${negotiatedProto ? ` (protocol: ${negotiatedProto})` : ''}`,
        timestamp: Date.now()
      })
    })

    ws.addEventListener('message', (ev) => {
      if (aborted) return
      const payload = ev.data
      if (typeof payload === 'string') {
        this.emitMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'in',
          data: clipStringForJsonBytes(payload, MAX_STREAM_JSON_BYTES),
          timestamp: Date.now()
        })
      } else if (payload instanceof ArrayBuffer) {
        const buf = Buffer.from(payload)
        const text = buf.subarray(0, 64 * 1024).toString('utf8')
        this.emitMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'in',
          data: clipStringForJsonBytes(`[Binary ${buf.byteLength} bytes] ${text}`, MAX_STREAM_JSON_BYTES),
          timestamp: Date.now()
        })
      } else {
        this.emitMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'in',
          data: clipStringForJsonBytes(String(payload), MAX_STREAM_JSON_BYTES),
          timestamp: Date.now()
        })
      }
    })

    ws.addEventListener('error', (ev) => {
      if (aborted) return
      hadError = true
      const evMsg =
        ev &&
        typeof ev === 'object' &&
        'message' in ev &&
        typeof (ev as { message?: unknown }).message === 'string' &&
        (ev as { message: string }).message
          ? (ev as { message: string }).message
          : 'WebSocket connection error'
      lastErrorDetail = evMsg
      entry.status = {
        ...stripError(entry.status),
        state: 'error',
        error: evMsg
      }
      this.emitStatus(entry.status)
    })

    ws.addEventListener('close', (ev) => {
      this.connections.delete(connectionId)
      if (aborted) return
      const isAbnormalAfterError =
        hadError && (ev.code === 1006 || ev.code === 1002 || ev.code === 1011)
      if (isAbnormalAfterError) {
        const suffix = ev.reason ? ` (${ev.code}: ${ev.reason})` : ` (code ${ev.code})`
        entry.status = {
          ...stripError(entry.status),
          state: 'error',
          error: `${lastErrorDetail || 'WebSocket connection error'}${suffix}`
        }
      } else {
        this.lastKnownMeta.delete(connectionId)
        entry.status = { ...stripError(entry.status), state: 'closed' }
      }
      this.emitStatus(entry.status)
      this.emitMessage({
        id: this.nextMsgId(),
        connectionId,
        direction: 'system',
        data: `Closed (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`,
        timestamp: Date.now()
      })
    })

    return status
  }

  private connectSse(
    connectionId: string,
    url: string,
    headers: Record<string, string>,
    allowInsecureLocalhost: boolean,
    initialLastEventId: string | undefined,
    status: StreamStatus
  ): StreamStatus {
    const httpUrl = /^https?:\/\//i.test(url) ? url : `http://${url}`
    let initialParsed: URL
    try {
      initialParsed = new URL(httpUrl)
      if (initialParsed.protocol !== 'http:' && initialParsed.protocol !== 'https:') {
        throw new Error(`Unsupported SSE protocol: ${initialParsed.protocol}`)
      }
    } catch (err) {
      throw new Error(`Invalid SSE URL: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err
      })
    }

    const cleanLastEventId =
      initialLastEventId && !/[\r\n\0]/.test(initialLastEventId)
        ? initialLastEventId
        : undefined
    status.url = httpUrl
    if (cleanLastEventId) status.lastEventId = cleanLastEventId
    this.recordLastKnownMeta(connectionId, { kind: 'sse', url: httpUrl })

    const initialHeaders: Record<string, string> = { ...headers }
    const hasManualLastEventId = Object.keys(initialHeaders).some(
      (k) => k.toLowerCase() === 'last-event-id'
    )
    if (cleanLastEventId && !hasManualLastEventId) {
      initialHeaders['Last-Event-ID'] = cleanLastEventId
    }

    let aborted = false
    let currentReq: http.ClientRequest | null = null
    let closedEmitted = false
    let trackedLastEventId: string | undefined = cleanLastEventId

    const finishClosed = (errMsg?: string) => {
      if (closedEmitted || aborted) return
      closedEmitted = true
      this.connections.delete(connectionId)
      if (errMsg) {
        entry.status = {
          ...stripError(entry.status),
          state: 'error',
          ...(trackedLastEventId !== undefined ? { lastEventId: trackedLastEventId } : {}),
          error: errMsg
        }
      } else {
        this.lastKnownMeta.delete(connectionId)
        entry.status = {
          ...stripError(entry.status),
          state: 'closed',
          ...(trackedLastEventId !== undefined ? { lastEventId: trackedLastEventId } : {})
        }
      }
      this.emitStatus(entry.status)
    }

    const entry: ActiveConnection = {
      status,
      close: () => {
        aborted = true
        currentReq?.destroy()
      }
    }
    this.connections.set(connectionId, entry)
    this.emitStatus(status)

    const openRequest = (targetParsed: URL, reqHeaders: Record<string, string>, hop: number) => {
      if (aborted) return
      const isHttps = targetParsed.protocol === 'https:'
      const transport = isHttps ? https : http

      const opts: https.RequestOptions = {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          ...reqHeaders
        }
      }
      if (isHttps && allowInsecureLocalhost && isLocalHostname(targetParsed.hostname)) {
        opts.rejectUnauthorized = false
      }

      const req = transport.request(targetParsed, opts, (res) => {
        if (aborted) {
          res.destroy()
          return
        }
        const sc = res.statusCode ?? 0
        const isRedirect = [301, 302, 303, 307, 308].includes(sc) && Boolean(res.headers.location)
        if (isRedirect) {
          res.resume()
          if (hop >= MAX_SSE_REDIRECTS) {
            finishClosed(`Exceeded maximum SSE redirects (${MAX_SSE_REDIRECTS})`)
            return
          }
          try {
            const nextParsed = new URL(res.headers.location!, targetParsed)
            if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
              finishClosed(`Blocked redirect to ${nextParsed.protocol}`)
              return
            }
            const nextHeaders = { ...reqHeaders }
            if (nextParsed.origin !== targetParsed.origin) {
              for (const k of Object.keys(nextHeaders)) {
                const trimmedKey = k.trim()
                const low = trimmedKey.toLowerCase()
                if (
                  low === 'host' ||
                  low === 'proxy-authorization' ||
                  low.startsWith('x-amz-') ||
                  SENSITIVE_HEADER_RE.test(trimmedKey)
                ) {
                  delete nextHeaders[k]
                }
              }
            }
            entry.status = { ...stripError(entry.status), url: nextParsed.toString() }
            openRequest(nextParsed, nextHeaders, hop + 1)
          } catch (err) {
            finishClosed(formatNetError(err))
          }
          return
        }

        if (sc >= 300 || sc < 200) {
          res.resume()
          finishClosed(`HTTP ${sc} ${res.statusMessage || ''}`.trim())
          return
        }

        entry.status = {
          ...stripError(entry.status),
          state: 'open',
          ...(trackedLastEventId !== undefined ? { lastEventId: trackedLastEventId } : {})
        }
        this.emitStatus(entry.status)
        this.emitMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'system',
          data: `SSE connected (${sc}) to ${targetParsed.toString()}`,
          timestamp: Date.now()
        })

        let buffer = ''
        let oversizedLine = false
        let isFirstChunk = true
        let skipLeadingLf = false
        let endFlushed = false
        let eventType = 'message'
        let dataLines: string[] = []
        let dataSize = 0
        let eventIdUpdated = false

        const flushEvent = () => {
          if (dataLines.length === 0) {
            eventType = 'message'
            return
          }
          if (eventIdUpdated && trackedLastEventId !== undefined) {
            eventIdUpdated = false
            entry.status = { ...stripError(entry.status), lastEventId: trackedLastEventId }
          }
          this.emitMessage({
            id: this.nextMsgId(),
            connectionId,
            direction: 'in',
            eventType,
            ...(trackedLastEventId !== undefined ? { eventId: trackedLastEventId } : {}),
            data: clipStringForJsonBytes(dataLines.join('\n'), MAX_STREAM_JSON_BYTES),
            timestamp: Date.now()
          })
          eventType = 'message'
          dataLines = []
          dataSize = 0
        }

        const processLine = (line: string) => {
          if (line === '') {
            flushEvent()
            return
          }
          if (line.startsWith(':')) return
          const colonIdx = line.indexOf(':')
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
          const rawVal =
            colonIdx === -1 ? '' : line.slice(colonIdx + 1).replace(/^ /, '')
          if (field === 'event') {
            eventType = rawVal.trim() || 'message'
          } else if (field === 'id') {
            if (!rawVal.includes('\0')) {
              trackedLastEventId = rawVal
              eventIdUpdated = true
            }
          } else if (field === 'data') {
            if (dataSize < MAX_SSE_BUFFER_BYTES) {
              dataLines.push(rawVal)
              dataSize += rawVal.length
            }
          }
        }

        const findNextEol = (str: string, start: number): number => {
          for (let idx = start; idx < str.length; idx++) {
            const c = str[idx]
            if (c === '\n' || c === '\r') return idx
          }
          return -1
        }

        res.setEncoding('utf8')
        res.on('data', (rawChunk: string) => {
          if (aborted || !rawChunk) return
          let chunk = rawChunk
          if (isFirstChunk) {
            isFirstChunk = false
            if (chunk.startsWith('\uFEFF')) {
              chunk = chunk.slice(1)
            }
          }
          if (!chunk) return
          if (skipLeadingLf) {
            skipLeadingLf = false
            if (chunk[0] === '\n') {
              chunk = chunk.slice(1)
              if (!chunk) return
            }
          }

          let pos = 0
          while (pos < chunk.length) {
            const eolIdx = findNextEol(chunk, pos)
            if (oversizedLine) {
              if (eolIdx === -1) {
                // Still inside oversized line with no EOL: discard chunk
                return
              }
              if (chunk[eolIdx] === '\r') {
                if (eolIdx + 1 === chunk.length) {
                  skipLeadingLf = true
                  pos = eolIdx + 1
                } else if (chunk[eolIdx + 1] === '\n') {
                  pos = eolIdx + 2
                } else {
                  pos = eolIdx + 1
                }
              } else {
                pos = eolIdx + 1
              }
              oversizedLine = false
              continue
            }

            if (eolIdx === -1) {
              const rest = chunk.slice(pos)
              if (buffer.length + rest.length > MAX_SSE_BUFFER_BYTES) {
                buffer = ''
                oversizedLine = true
              } else {
                buffer += rest
              }
              return
            }

            const piece = chunk.slice(pos, eolIdx)
            if (buffer.length + piece.length > MAX_SSE_BUFFER_BYTES) {
              // Drop oversized line without wedging parser
              buffer = ''
            } else {
              const line = buffer.length > 0 ? buffer + piece : piece
              buffer = ''
              processLine(line)
            }

            if (chunk[eolIdx] === '\r') {
              if (eolIdx + 1 === chunk.length) {
                skipLeadingLf = true
                pos = eolIdx + 1
              } else if (chunk[eolIdx + 1] === '\n') {
                pos = eolIdx + 2
              } else {
                pos = eolIdx + 1
              }
            } else {
              pos = eolIdx + 1
            }
          }
        })

        const flushOnEnd = () => {
          if (aborted || closedEmitted || endFlushed) return
          endFlushed = true
          if (!oversizedLine && buffer.length > 0) {
            const leftover = buffer
            buffer = ''
            processLine(leftover)
          }
          flushEvent()
        }

        res.on('end', () => {
          flushOnEnd()
          finishClosed()
        })

        res.on('error', (err) => {
          finishClosed(formatNetError(err))
        })

        res.on('close', () => {
          finishClosed()
        })
      })

      currentReq = req
      req.on('error', (err) => {
        finishClosed(formatNetError(err))
      })
      req.end()
    }

    openRequest(initialParsed, initialHeaders, 0)
    return status
  }

  send(connectionId: string, data: string): void {
    const conn = this.connections.get(connectionId)
    if (!conn || !conn.send) {
      throw new Error('No writable WebSocket connection found.')
    }
    conn.send(data)
  }

  disconnect(connectionId: string): void {
    const conn = this.connections.get(connectionId)
    if (conn) {
      this.connections.delete(connectionId)
      this.lastKnownMeta.delete(connectionId)
      conn.close()
      this.emitStatus({ ...stripError(conn.status), state: 'closed' })
      return
    }
    // Emit closed even if connection already exited with error so UI never deadlocks
    const meta = this.lastKnownMeta.get(connectionId)
    if (meta) {
      this.lastKnownMeta.delete(connectionId)
      this.emitStatus({
        connectionId,
        kind: meta.kind,
        url: meta.url,
        state: 'closed'
      })
    }
  }

  // --- GraphQL `graphql-transport-ws` Live Subscriptions ---

  startGraphqlSubscription(
    options: GraphqlSubscriptionOptions,
    onEvent: (ev: GraphqlSubEvent) => void
  ): { subscriptionId: string; url: string; state: 'connecting' } {
    if (this.gqlSubs.size >= MAX_GQL_SUBSCRIPTIONS) {
      throw new Error(
        `Maximum concurrent GraphQL subscriptions (${MAX_GQL_SUBSCRIPTIONS}) reached. Stop an active subscription first.`
      )
    }
    if (!options || typeof options.url !== 'string' || !options.url.trim()) {
      throw new Error('GraphQL subscription URL is required.')
    }
    if (typeof options.query !== 'string' || !options.query.trim()) {
      throw new Error('GraphQL subscription operation query is required.')
    }

    let wsUrl: string
    try {
      wsUrl = normalizeWsUrl(options.url)
    } catch (err) {
      throw new Error(
        `Invalid GraphQL subscription URL: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      )
    }

    const subscriptionId = `gqlsub-${Date.now().toString(36)}-${++this.seq}`
    const emitSub = (ev: GraphqlSubEvent) => {
      if (this.shuttingDown) return
      onEvent(ev)
    }

    const ws = createNodeWebSocket(
      wsUrl,
      options.headers || {},
      ['graphql-transport-ws'],
      Boolean(options.allowInsecureLocalhost)
    )

    let acked = false
    let finished = false
    const ackTimeoutMs = Math.min(
      60_000,
      Math.max(1000, Math.round(options.ackTimeoutMs ?? DEFAULT_GQL_ACK_TIMEOUT_MS))
    )

    const clearAckTimer = () => {
      if (ackTimer) {
        clearTimeout(ackTimer)
        ackTimer = null
      }
    }

    let ackTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      ackTimer = null
      if (finished || acked) return
      finished = true
      this.gqlSubs.delete(subscriptionId)
      try {
        ws.close(4408, 'Connection initialisation timeout')
      } catch {
        // ignore
      }
      emitSub({
        subscriptionId,
        kind: 'error',
        error: `Timed out waiting for GraphQL connection_ack (${Math.round(ackTimeoutMs / 1000)}s).`,
        timestamp: Date.now()
      })
      emitSub({
        subscriptionId,
        kind: 'closed',
        timestamp: Date.now()
      })
    }, ackTimeoutMs)

    const subEntry: ActiveGraphqlSub = {
      id: subscriptionId,
      close: (emitClosed: boolean) => {
        if (finished) return
        finished = true
        clearAckTimer()
        this.gqlSubs.delete(subscriptionId)
        try {
          if (ws.readyState === 1 && acked) {
            ws.send(JSON.stringify({ id: '1', type: 'complete' }))
          }
        } catch {
          // ignore send error on teardown
        }
        try {
          if (this.shuttingDown && ws.terminate) ws.terminate()
          else ws.close(1000, 'Stopped')
        } catch {
          // ignore
        }
        if (emitClosed) {
          emitSub({
            subscriptionId,
            kind: 'closed',
            timestamp: Date.now()
          })
        }
      }
    }

    this.gqlSubs.set(subscriptionId, subEntry)
    emitSub({ subscriptionId, kind: 'connecting', timestamp: Date.now() })

    ws.addEventListener('open', () => {
      if (finished) return
      try {
        const initMsg: Record<string, unknown> = { type: 'connection_init' }
        if (options.connectionParams && Object.keys(options.connectionParams).length > 0) {
          initMsg.payload = options.connectionParams
        }
        ws.send(JSON.stringify(initMsg))
      } catch (err) {
        clearAckTimer()
        finished = true
        this.gqlSubs.delete(subscriptionId)
        try {
          ws.close()
        } catch {
          // ignore
        }
        emitSub({
          subscriptionId,
          kind: 'error',
          error: formatNetError(err),
          timestamp: Date.now()
        })
        emitSub({ subscriptionId, kind: 'closed', timestamp: Date.now() })
      }
    })

    ws.addEventListener('message', (ev) => {
      if (finished) return
      const raw = typeof ev.data === 'string' ? ev.data : ''
      if (!raw) return
      let msg: { id?: string; type?: string; payload?: unknown }
      try {
        msg = JSON.parse(raw) as { id?: string; type?: string; payload?: unknown }
      } catch {
        return
      }
      if (!msg || typeof msg.type !== 'string') return

      if (msg.type === 'connection_ack') {
        if (acked) return
        acked = true
        clearAckTimer()
        emitSub({ subscriptionId, kind: 'connected', timestamp: Date.now() })
        const subPayload: Record<string, unknown> = { query: options.query }
        if (options.variables && Object.keys(options.variables).length > 0) {
          subPayload.variables = options.variables
        }
        if (options.operationName) {
          subPayload.operationName = options.operationName
        }
        try {
          ws.send(JSON.stringify({ id: '1', type: 'subscribe', payload: subPayload }))
        } catch (err) {
          clearAckTimer()
          finished = true
          this.gqlSubs.delete(subscriptionId)
          try {
            ws.close()
          } catch {
            // ignore
          }
          emitSub({
            subscriptionId,
            kind: 'error',
            error: formatNetError(err),
            timestamp: Date.now()
          })
          emitSub({ subscriptionId, kind: 'closed', timestamp: Date.now() })
        }
        return
      }

      if (msg.type === 'ping') {
        try {
          const pong: Record<string, unknown> = { type: 'pong' }
          if (msg.payload !== undefined) pong.payload = msg.payload
          ws.send(JSON.stringify(pong))
        } catch {
          // ignore
        }
        return
      }

      if (msg.type === 'pong') return

      if (msg.type === 'next') {
        let dataStr = ''
        try {
          dataStr = JSON.stringify(msg.payload ?? null)
        } catch {
          dataStr = String(msg.payload ?? '')
        }
        emitSub({
          subscriptionId,
          kind: 'next',
          data: clipStringForJsonBytes(dataStr, MAX_STREAM_JSON_BYTES),
          timestamp: Date.now()
        })
        return
      }

      if (msg.type === 'error') {
        clearAckTimer()
        finished = true
        this.gqlSubs.delete(subscriptionId)
        let errText = 'GraphQL subscription error'
        if (Array.isArray(msg.payload)) {
          const msgs = msg.payload
            .map((e) =>
              e && typeof e === 'object' && 'message' in e
                ? String((e as { message?: unknown }).message || '')
                : JSON.stringify(e)
            )
            .filter(Boolean)
          if (msgs.length > 0) errText = msgs.join('; ')
        } else if (typeof msg.payload === 'string' && msg.payload) {
          errText = msg.payload
        } else if (msg.payload && typeof msg.payload === 'object' && 'message' in msg.payload) {
          errText = String((msg.payload as { message?: unknown }).message || errText)
        }
        const safeErrText = clipStringForJsonBytes(errText, MAX_GQL_ERROR_JSON_BYTES)
        let rawPayloadStr = ''
        try {
          rawPayloadStr = clipStringForJsonBytes(
            JSON.stringify(msg.payload ?? null),
            MAX_STREAM_JSON_BYTES
          )
        } catch {
          rawPayloadStr = safeErrText
        }
        emitSub({
          subscriptionId,
          kind: 'error',
          error: safeErrText,
          data: rawPayloadStr,
          timestamp: Date.now()
        })
        try {
          ws.close(1000, 'Error')
        } catch {
          // ignore
        }
        emitSub({ subscriptionId, kind: 'closed', timestamp: Date.now() })
        return
      }

      if (msg.type === 'complete') {
        clearAckTimer()
        finished = true
        this.gqlSubs.delete(subscriptionId)
        emitSub({ subscriptionId, kind: 'complete', timestamp: Date.now() })
        try {
          ws.close(1000, 'Complete')
        } catch {
          // ignore
        }
        emitSub({ subscriptionId, kind: 'closed', timestamp: Date.now() })
      }
    })

    ws.addEventListener('error', () => {
      if (finished) return
      clearAckTimer()
      emitSub({
        subscriptionId,
        kind: 'error',
        error: 'GraphQL subscription WebSocket error.',
        timestamp: Date.now()
      })
    })

    ws.addEventListener('close', (ev) => {
      clearAckTimer()
      this.gqlSubs.delete(subscriptionId)
      if (finished) return
      finished = true
      emitSub({
        subscriptionId,
        kind: 'closed',
        ...(ev.reason ? { data: ev.reason } : {}),
        timestamp: Date.now()
      })
    })

    return { subscriptionId, url: wsUrl, state: 'connecting' }
  }

  stopGraphqlSubscription(subscriptionId: string): void {
    const sub = this.gqlSubs.get(subscriptionId)
    if (sub) sub.close(true)
  }

  closeAllGraphqlSubscriptions(): void {
    for (const sub of Array.from(this.gqlSubs.values())) {
      sub.close(false)
    }
    this.gqlSubs.clear()
  }

  closeAll(): void {
    this.shuttingDown = true
    this.closeAllGraphqlSubscriptions()
    for (const conn of this.connections.values()) {
      conn.close()
    }
    this.connections.clear()
    this.lastKnownMeta.clear()
  }
}
