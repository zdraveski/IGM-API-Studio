import * as http from 'node:http'
import type { WebhookHit, WebhookServerStatus } from '../shared/types'

const MAX_HITS = 100
const MAX_BODY_BYTES = 256 * 1024

export class WebhookCatcherServer {
  private server: http.Server | null = null
  private port: number | null = null
  private replyStatus = 200
  private replyContentType = 'application/json'
  private replyBody = JSON.stringify({ ok: true, receivedBy: 'Orca API Studio' }, null, 2)
  private hits: WebhookHit[] = []
  private seq = 0
  private onStatus: (status: WebhookServerStatus) => void
  private onHit: (hit: WebhookHit) => void

  constructor(
    onStatus: (status: WebhookServerStatus) => void,
    onHit: (hit: WebhookHit) => void
  ) {
    this.onStatus = onStatus
    this.onHit = onHit
  }

  getStatus(): WebhookServerStatus {
    return {
      running: this.server !== null && this.port !== null,
      port: this.port,
      url: this.port !== null ? `http://127.0.0.1:${this.port}` : null,
      replyStatus: this.replyStatus,
      replyContentType: this.replyContentType,
      replyBody: this.replyBody,
      hits: this.hits
    }
  }

  updateReply(replyStatus: number, replyContentType: string, replyBody: string): WebhookServerStatus {
    this.replyStatus = Math.min(599, Math.max(100, Math.round(replyStatus) || 200))
    this.replyContentType = replyContentType.trim() || 'application/json'
    this.replyBody = replyBody
    const status = this.getStatus()
    this.onStatus(status)
    return status
  }

  clearHits(): WebhookServerStatus {
    this.hits = []
    const status = this.getStatus()
    this.onStatus(status)
    return status
  }

  async start(options?: {
    port?: number
    replyStatus?: number
    replyContentType?: string
    replyBody?: string
  }): Promise<WebhookServerStatus> {
    if (options?.replyStatus !== undefined) this.replyStatus = options.replyStatus
    if (options?.replyContentType !== undefined) this.replyContentType = options.replyContentType
    if (options?.replyBody !== undefined) this.replyBody = options.replyBody

    if (this.server) {
      return this.getStatus()
    }

    const desiredPort = options?.port ?? 0
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      let bytes = 0
      req.on('data', (chunk: Buffer) => {
        if (bytes < MAX_BODY_BYTES) {
          const take = chunk.subarray(0, MAX_BODY_BYTES - bytes)
          chunks.push(take)
          bytes += take.byteLength
        }
      })
      req.on('end', () => {
        const rawUrl = req.url || '/'
        const parsed = new URL(rawUrl, `http://127.0.0.1:${this.port || 80}`)
        const query: Record<string, string> = {}
        parsed.searchParams.forEach((v, k) => {
          query[k] = v
        })
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue
          headers[k] = Array.isArray(v) ? v.join(', ') : v
        }

        const hit: WebhookHit = {
          id: `wh-${Date.now().toString(36)}-${++this.seq}`,
          timestamp: Date.now(),
          method: (req.method || 'GET').toUpperCase(),
          path: parsed.pathname,
          query,
          headers,
          body: Buffer.concat(chunks).toString('utf8'),
          remoteAddress: req.socket.remoteAddress || '127.0.0.1',
          responseStatus: this.replyStatus
        }

        this.hits = [hit, ...this.hits].slice(0, MAX_HITS)
        res.statusCode = this.replyStatus
        res.setHeader('Content-Type', this.replyContentType)
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.end(this.replyBody)

        this.onHit(hit)
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(desiredPort, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })

    const addr = server.address()
    this.server = server
    this.port = typeof addr === 'object' && addr ? addr.port : desiredPort
    const status = this.getStatus()
    this.onStatus(status)
    return status
  }

  async stop(): Promise<WebhookServerStatus> {
    if (!this.server) return this.getStatus()
    const srv = this.server
    this.server = null
    this.port = null
    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
      srv.closeAllConnections?.()
    })
    const status = this.getStatus()
    this.onStatus(status)
    return status
  }
}
