import * as http from 'node:http'
import * as https from 'node:https'
import type { StreamMessage, StreamStatus } from '../shared/types'
import { formatNetError, isLocalHostname } from './http-runner'

const MAX_SSE_BUFFER_BYTES = 128 * 1024
const MAX_SSE_REDIRECTS = 5

interface ActiveConnection {
  status: StreamStatus
  close: () => void
  send?: (data: string) => void
}

function stripError(status: StreamStatus): Omit<StreamStatus, 'error'> {
  const { error: _ignored, ...rest } = status
  return rest
}

export class StreamManager {
  private connections = new Map<string, ActiveConnection>()
  private lastKnownMeta = new Map<string, { kind: 'ws' | 'sse'; url: string }>()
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

  connect(params: {
    kind: 'ws' | 'sse'
    url: string
    headers?: Record<string, string>
    allowInsecureLocalhost?: boolean
  }): StreamStatus {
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
      return this.connectWs(connectionId, rawUrl, params.headers || {}, status)
    }
    return this.connectSse(
      connectionId,
      rawUrl,
      params.headers || {},
      Boolean(params.allowInsecureLocalhost),
      status
    )
  }

  private connectWs(
    connectionId: string,
    url: string,
    headers: Record<string, string>,
    status: StreamStatus
  ): StreamStatus {
    let wsUrl = url
    if (/^http:\/\//i.test(wsUrl)) wsUrl = `ws://${wsUrl.slice(7)}`
    else if (/^https:\/\//i.test(wsUrl)) wsUrl = `wss://${wsUrl.slice(8)}`
    else if (!/^wss?:\/\//i.test(wsUrl)) wsUrl = `ws://${wsUrl}`

    // Validate URL before constructing WebSocket
    try {
      const parsed = new URL(wsUrl)
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`)
      }
    } catch (err) {
      throw new Error(
        `Invalid WebSocket URL: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    status.url = wsUrl
    this.lastKnownMeta.set(connectionId, { kind: 'ws', url: wsUrl })

    const WsCtor = globalThis.WebSocket as unknown as {
      new (url: string, options?: unknown): WebSocket
    }
    if (typeof WsCtor !== 'function') {
      const errStatus: StreamStatus = {
        ...status,
        state: 'error',
        error: 'Native WebSocket is not available in this Node runtime.'
      }
      this.emitStatus(errStatus)
      return errStatus
    }

    const hasHeaders = Object.keys(headers).length > 0
    let ws: WebSocket
    if (hasHeaders) {
      try {
        // Node 22+ / undici WebSocket accepts { headers } init object
        ws = new WsCtor(wsUrl, { headers })
      } catch {
        ws = new WsCtor(wsUrl)
      }
    } else {
      ws = new WsCtor(wsUrl)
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
      entry.status = { ...stripError(entry.status), state: 'open' }
      this.emitStatus(entry.status)
      this.emitMessage({
        id: this.nextMsgId(),
        connectionId,
        direction: 'system',
        data: `Connected to ${wsUrl}`,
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

    status.url = httpUrl
    this.lastKnownMeta.set(connectionId, { kind: 'sse', url: httpUrl })

    let aborted = false
    let currentReq: http.ClientRequest | null = null
    let closedEmitted = false

    const finishClosed = (errMsg?: string) => {
      if (closedEmitted || aborted) return
      closedEmitted = true
      this.connections.delete(connectionId)
      if (errMsg) {
        entry.status = { ...stripError(entry.status), state: 'error', error: errMsg }
      } else {
        entry.status = { ...stripError(entry.status), state: 'closed' }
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

        entry.status = { ...stripError(entry.status), state: 'open' }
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

        const flushEvent = () => {
          if (dataLines.length === 0) return
          this.emitMessage({
            id: this.nextMsgId(),
            connectionId,
            direction: 'in',
            eventType,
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

    openRequest(initialParsed, headers, 0)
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

  closeAll(): void {
    this.shuttingDown = true
    for (const conn of this.connections.values()) {
      conn.close()
    }
    this.connections.clear()
    this.lastKnownMeta.clear()
  }
}
