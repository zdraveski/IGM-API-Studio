import * as http from 'node:http'
import * as https from 'node:https'
import type { StreamMessage, StreamStatus } from '../shared/types'

interface ActiveConnection {
  status: StreamStatus
  close: () => void
  send?: (data: string) => void
}

export class StreamManager {
  private connections = new Map<string, ActiveConnection>()
  private seq = 0
  private onStatus: (status: StreamStatus) => void
  private onMessage: (msg: StreamMessage) => void

  constructor(
    onStatus: (status: StreamStatus) => void,
    onMessage: (msg: StreamMessage) => void
  ) {
    this.onStatus = onStatus
    this.onMessage = onMessage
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
    const connectionId = `${params.kind}-${Date.now().toString(36)}-${++this.seq}`
    const status: StreamStatus = {
      connectionId,
      kind: params.kind,
      url: params.url,
      state: 'connecting'
    }

    if (params.kind === 'ws') {
      return this.connectWs(connectionId, params.url, status)
    }
    return this.connectSse(
      connectionId,
      params.url,
      params.headers || {},
      Boolean(params.allowInsecureLocalhost),
      status
    )
  }

  private connectWs(connectionId: string, url: string, status: StreamStatus): StreamStatus {
    const wsUrl = /^wss?:\/\//i.test(url) ? url : `ws://${url}`
    status.url = wsUrl

    const WsCtor = globalThis.WebSocket
    if (typeof WsCtor !== 'function') {
      const errStatus: StreamStatus = {
        ...status,
        state: 'error',
        error: 'Native WebSocket is not available in this Node runtime.'
      }
      this.onStatus(errStatus)
      return errStatus
    }

    const ws = new WsCtor(wsUrl)
    const entry: ActiveConnection = {
      status,
      close: () => {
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
        this.onMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'out',
          data,
          timestamp: Date.now()
        })
      }
    }
    this.connections.set(connectionId, entry)
    this.onStatus(status)

    ws.addEventListener('open', () => {
      const { error: _ignored, ...rest } = entry.status
      entry.status = { ...rest, state: 'open' }
      this.onStatus(entry.status)
      this.onMessage({
        id: this.nextMsgId(),
        connectionId,
        direction: 'system',
        data: `Connected to ${wsUrl}`,
        timestamp: Date.now()
      })
    })

    ws.addEventListener('message', (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : String(ev.data)
      this.onMessage({
        id: this.nextMsgId(),
        connectionId,
        direction: 'in',
        data: raw.slice(0, 64 * 1024),
        timestamp: Date.now()
      })
    })

    ws.addEventListener('error', () => {
      entry.status = { ...entry.status, state: 'error', error: 'WebSocket connection error' }
      this.onStatus(entry.status)
    })

    ws.addEventListener('close', (ev) => {
      entry.status = { ...entry.status, state: 'closed' }
      this.connections.delete(connectionId)
      this.onStatus(entry.status)
      this.onMessage({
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
    status.url = httpUrl
    const parsed = new URL(httpUrl)
    const isHttps = parsed.protocol === 'https:'
    const transport = isHttps ? https : http

    const opts: https.RequestOptions = {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        ...headers
      }
    }
    if (
      isHttps &&
      allowInsecureLocalhost &&
      ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname.toLowerCase())
    ) {
      opts.rejectUnauthorized = false
    }

    let aborted = false
    const req = transport.request(parsed, opts, (res) => {
      if ((res.statusCode ?? 0) >= 400) {
        entry.status = {
          ...entry.status,
          state: 'error',
          error: `HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim()
        }
        this.connections.delete(connectionId)
        this.onStatus(entry.status)
        res.resume()
        return
      }
      entry.status = { ...entry.status, state: 'open' }
      this.onStatus(entry.status)
      this.onMessage({
        id: this.nextMsgId(),
        connectionId,
        direction: 'system',
        data: `SSE connected (${res.statusCode}) to ${httpUrl}`,
        timestamp: Date.now()
      })

      let buffer = ''
      let eventType = 'message'
      let dataLines: string[] = []

      const flushEvent = () => {
        if (dataLines.length === 0) return
        this.onMessage({
          id: this.nextMsgId(),
          connectionId,
          direction: 'in',
          eventType,
          data: dataLines.join('\n').slice(0, 64 * 1024),
          timestamp: Date.now()
        })
        eventType = 'message'
        dataLines = []
      }

      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        buffer += chunk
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
            dataLines.push(line.slice(5).replace(/^ /, ''))
          }
        }
      })

      res.on('end', () => {
        flushEvent()
        if (!aborted) {
          entry.status = { ...entry.status, state: 'closed' }
          this.connections.delete(connectionId)
          this.onStatus(entry.status)
        }
      })
    })

    const entry: ActiveConnection = {
      status,
      close: () => {
        aborted = true
        req.destroy()
      }
    }
    this.connections.set(connectionId, entry)
    this.onStatus(status)

    req.on('error', (err) => {
      if (aborted) return
      entry.status = { ...entry.status, state: 'error', error: err.message }
      this.connections.delete(connectionId)
      this.onStatus(entry.status)
    })
    req.end()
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
    if (!conn) return
    this.connections.delete(connectionId)
    conn.close()
    this.onStatus({ ...conn.status, state: 'closed' })
  }

  closeAll(): void {
    for (const id of Array.from(this.connections.keys())) {
      this.disconnect(id)
    }
  }
}
