import * as http from 'node:http'
import type { MockRouteRule, WebhookHit, WebhookServerStatus } from '../shared/types'

const MAX_HITS = 100
const MAX_BODY_BYTES = 256 * 1024

function matchMockRoute(
  rule: MockRouteRule,
  method: string,
  pathname: string
): Record<string, string> | null {
  if (!rule.enabled) return null
  if (rule.method !== 'ANY' && rule.method.toUpperCase() !== method.toUpperCase()) {
    return null
  }
  const pat = rule.pathPattern.trim() || '/'
  if (pat === '*' || pat === '/*') return {}
  if (pat.endsWith('/*')) {
    const prefix = pat.slice(0, -1)
    return pathname.startsWith(prefix) ? { '*': pathname.slice(prefix.length) } : null
  }
  const patSegs = pat.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  const pathSegs = pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  if (patSegs.length !== pathSegs.length) return null

  const params: Record<string, string> = {}
  for (let i = 0; i < patSegs.length; i++) {
    const ps = patSegs[i]
    const actual = pathSegs[i]
    if (ps.startsWith(':')) {
      params[ps.slice(1)] = decodeURIComponent(actual)
    } else if (ps !== '*' && ps !== actual) {
      return null
    }
  }
  return params
}

function interpolateMockBody(
  template: string,
  params: Record<string, string>,
  query: Record<string, string>
): string {
  if (!template.includes('{{')) return template
  return template.replace(/\{\{\s*(params|query)\.([^}]+?)\s*\}\}/g, (full, ns, key) => {
    const map = ns === 'params' ? params : query
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : full
  })
}

export class WebhookCatcherServer {
  private server: http.Server | null = null
  private port: number | null = null
  private replyStatus = 200
  private replyContentType = 'application/json'
  private replyBody = JSON.stringify({ ok: true, receivedBy: 'Orca API Studio' }, null, 2)
  private mockRoutes: MockRouteRule[] = []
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
      mockRoutes: this.mockRoutes,
      hits: this.hits
    }
  }

  setMockRoutes(routes: MockRouteRule[]): WebhookServerStatus {
    this.mockRoutes = routes.map((r) => ({
      id: r.id || `mock-${Date.now().toString(36)}`,
      enabled: Boolean(r.enabled),
      method: r.method || 'ANY',
      pathPattern: r.pathPattern.trim() || '/',
      status: Math.min(599, Math.max(100, Math.round(r.status) || 200)),
      delayMs: Math.min(10000, Math.max(0, Math.round(r.delayMs) || 0)),
      contentType: r.contentType.trim() || 'application/json',
      body: r.body ?? ''
    }))
    const status = this.getStatus()
    this.onStatus(status)
    return status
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
        const method = (req.method || 'GET').toUpperCase()
        const query: Record<string, string> = {}
        parsed.searchParams.forEach((v, k) => {
          query[k] = v
        })
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue
          headers[k] = Array.isArray(v) ? v.join(', ') : v
        }

        // Check multi-route mock rules first
        let statusToSend = this.replyStatus
        let ctToSend = this.replyContentType
        let bodyToSend = this.replyBody
        let delayMs = 0

        for (const rule of this.mockRoutes) {
          const params = matchMockRoute(rule, method, parsed.pathname)
          if (params !== null) {
            statusToSend = rule.status
            ctToSend = rule.contentType
            bodyToSend = interpolateMockBody(rule.body, params, query)
            delayMs = rule.delayMs
            break
          }
        }

        const hit: WebhookHit = {
          id: `wh-${Date.now().toString(36)}-${++this.seq}`,
          timestamp: Date.now(),
          method,
          path: parsed.pathname,
          query,
          headers,
          body: Buffer.concat(chunks).toString('utf8'),
          remoteAddress: req.socket.remoteAddress || '127.0.0.1',
          responseStatus: statusToSend
        }

        this.hits = [hit, ...this.hits].slice(0, MAX_HITS)
        this.onHit(hit)

        const finish = () => {
          if (res.writableEnded) return
          res.statusCode = statusToSend
          res.setHeader('Content-Type', ctToSend)
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Access-Control-Allow-Headers', '*')
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
          res.end(bodyToSend)
        }

        if (delayMs > 0) {
          setTimeout(finish, delayMs)
        } else {
          finish()
        }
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
