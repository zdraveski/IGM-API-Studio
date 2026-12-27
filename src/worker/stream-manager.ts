import * as http from 'node:http'
import * as https from 'node:https'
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
const MAX_GQL_EVENT_CHARS = 64 * 1024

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

type NodeWebSocketCtor = {
  new (url: string, options?: unknown): WebSocket
}

function createNodeWebSocket(
  wsUrl: string,
  headers: Record<string, string>,
  protocols: string[]
): WebSocket | null {
  const WsCtor = globalThis.WebSocket as unknown as NodeWebSocketCtor
  if (typeof WsCtor !== 'function') return null
  const hasHeaders = Object.keys(headers).length > 0
  const hasProtocols = protocols.length > 0
  if (hasHeaders || hasProtocols) {
    try {
      return new WsCtor(wsUrl, {
        ...(hasProtocols ? { protocols } : {}),
        ...(hasHeaders ? { headers } : {})
      })
    } catch {
      if (hasProtocols) {
        try {
          return new WsCtor(wsUrl, protocols)
        } catch {
          return new WsCtor(wsUrl)
        }
      }
      return new WsCtor(wsUrl)
    }
  }
  return new WsCtor(wsUrl)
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
    status: StreamStatus
  ): StreamStatus {
    let wsUrl: string
    try {
      wsUrl = normalizeWsUrl(url)
    } catch (err) {
      throw new Error(
        `Invalid WebSocket URL: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    status.url = wsUrl
    this.lastKnownMeta.set(connectionId, { kind: 'ws', url: wsUrl })

    const ws = createNodeWebSocket(wsUrl, headers, protocols)
    if (!ws) {
      const errStatus: StreamStatus = {
        ...status,
        state: 'error',
        error: 'Native WebSocket is not available in this Node runtime.'
      }
      this.emitStatus(errStatus)
      return errStatus
    }

    let aborted = false
    const entry: ActiveConnection = {
      status,
      close: () => {
        aborted = true
        try {
          ws.close()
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
          data: payload.slice(0, 64 * 1024),
          timestamp: Date.now()
        })
      } else if (payload instanceof ArrayBuffer) {
        const buf = Buffer.from(payload)
        const text = buf.subarray(0, 64 * 1024).toString('utf8')
        this.emitMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'in',
          data: `[Binary ${buf.byteLength} bytes] ${text}`.slice(0, 64 * 1024),
          timestamp: Date.now()
        })
      } else if (typeof Blob !== 'undefined' && payload instanceof Blob) {
        void payload
          .arrayBuffer()
          .then((ab) => {
            if (aborted) return
            const buf = Buffer.from(ab)
            const text = buf.subarray(0, 64 * 1024).toString('utf8')
            this.emitMessage({
              id: this.nextMsgId(),
              connectionId,
              direction: 'in',
              data: `[Binary ${buf.byteLength} bytes] ${text}`.slice(0, 64 * 1024),
              timestamp: Date.now()
            })
          })
          .catch(() => {
            // ignore blob read errors on close
          })
      } else {
        this.emitMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'in',
          data: String(payload).slice(0, 64 * 1024),
          timestamp: Date.now()
        })
      }
    })

    ws.addEventListener('error', () => {
      if (aborted) return
      entry.status = {
        ...stripError(entry.status),
        state: 'error',
        error: 'WebSocket connection error'
      }
      this.emitStatus(entry.status)
    })

    ws.addEventListener('close', (ev) => {
      this.connections.delete(connectionId)
      if (aborted) return
      entry.status = { ...stripError(entry.status), state: 'closed' }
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
      throw new Error(`Invalid SSE URL: ${err instanceof Error ? err.message : String(err)}`)
    }

    const cleanLastEventId =
      initialLastEventId && !/[\r\n\0]/.test(initialLastEventId)
        ? initialLastEventId
        : undefined
    status.url = httpUrl
    if (cleanLastEventId) status.lastEventId = cleanLastEventId
    this.lastKnownMeta.set(connectionId, { kind: 'sse', url: httpUrl })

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
        if ([301, 302, 307, 308].includes(sc) && res.headers.location && hop < MAX_SSE_REDIRECTS) {
          res.resume()
          try {
            const nextParsed = new URL(res.headers.location, targetParsed)
            if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
              finishClosed(`Blocked redirect to ${nextParsed.protocol}`)
              return
            }
            const nextHeaders = { ...reqHeaders }
            if (nextParsed.origin !== targetParsed.origin) {
              for (const k of Object.keys(nextHeaders)) {
                const low = k.toLowerCase()
                if (low === 'authorization' || low === 'cookie' || low === 'proxy-authorization') {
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

        if (sc >= 400 || sc < 200) {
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
            this.emitStatus(entry.status)
          }
          this.emitMessage({
            id: this.nextMsgId(),
            connectionId,
            direction: 'in',
            eventType,
            ...(trackedLastEventId !== undefined ? { eventId: trackedLastEventId } : {}),
            data: dataLines.join('\n').slice(0, 64 * 1024),
            timestamp: Date.now()
          })
          eventType = 'message'
          dataLines = []
          dataSize = 0
        }

        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          if (aborted) return
          buffer += chunk
          if (buffer.length > MAX_SSE_BUFFER_BYTES) {
            buffer = buffer.slice(0, MAX_SSE_BUFFER_BYTES)
          }
          let nl: number
          while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl).replace(/\r$/, '')
            buffer = buffer.slice(nl + 1)
            if (line === '') {
              flushEvent()
            } else if (line.startsWith(':')) {
              continue
            } else if (line.startsWith('event:')) {
              eventType = line.slice(6).trim() || 'message'
            } else if (line.startsWith('id:')) {
              const rawId = line.slice(3).replace(/^ /, '')
              if (!rawId.includes('\0')) {
                trackedLastEventId = rawId
                eventIdUpdated = true
              }
            } else if (line.startsWith('data:')) {
              const part = line.slice(5).replace(/^ /, '')
              if (dataSize < MAX_SSE_BUFFER_BYTES) {
                dataLines.push(part)
                dataSize += part.length
              }
            }
          }
        })

        res.on('end', () => {
          flushEvent()
          finishClosed()
        })

        res.on('error', (err) => {
          finishClosed(formatNetError(err))
        })

        res.on('close', () => {
          flushEvent()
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
        `Invalid GraphQL subscription URL: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    const subscriptionId = `gqlsub-${Date.now().toString(36)}-${++this.seq}`
    const emitSub = (ev: GraphqlSubEvent) => {
      if (this.shuttingDown) return
      onEvent(ev)
    }

    const ws = createNodeWebSocket(wsUrl, options.headers || {}, ['graphql-transport-ws'])
    if (!ws) {
      throw new Error('Native WebSocket is not available in this Node runtime.')
    }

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
          ws.close(1000, 'Stopped')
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
          data: dataStr.slice(0, MAX_GQL_EVENT_CHARS),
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
        let rawPayloadStr = ''
        try {
          rawPayloadStr = JSON.stringify(msg.payload ?? null).slice(0, MAX_GQL_EVENT_CHARS)
        } catch {
          rawPayloadStr = errText
        }
        emitSub({
          subscriptionId,
          kind: 'error',
          error: errText,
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
