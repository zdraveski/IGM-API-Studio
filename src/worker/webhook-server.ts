import * as http from 'node:http'
import type { MockRouteRule, WebhookHit, WebhookServerStatus } from '../shared/types'
import { clipStringForJsonBytes } from './stream-manager'

const MAX_HITS = 50
const MAX_BODY_BYTES = 256 * 1024
const MAX_HIT_STORED_BODY = 16 * 1024
const VALID_MOCK_METHODS = new Set<string>([
  'ANY',
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

function sanitizeStatus(status: unknown, fallback = 200): number {
  const n = Number(status)
  if (!Number.isFinite(n)) return fallback
  return Math.min(599, Math.max(100, Math.round(n)))
}

function sanitizeHeaderValue(val: unknown, fallback = 'application/json'): string {
  const s = typeof val === 'string' ? val.replace(/[\r\n]+/g, '').trim() : ''
  return s || fallback
}

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

function matchMockRoute(
  rule: MockRouteRule,
  method: string,
  pathname: string
): Record<string, string> | null {
  if (!rule.enabled) return null
  const ruleMethod = typeof rule.method === 'string' && rule.method.trim()
    ? rule.method.trim().toUpperCase()
    : 'ANY'
  if (ruleMethod !== 'ANY' && ruleMethod !== method.toUpperCase()) {
    return null
  }
  const rawPat = (typeof rule.pathPattern === 'string' ? rule.pathPattern : '/').trim() || '/'
  if (rawPat === '*' || rawPat === '/*') return {}
  const pat = rawPat.startsWith('/') ? rawPat : `/${rawPat}`
  if (pat.endsWith('/*')) {
    const base = pat.slice(0, -2) || '/'
    if (pathname === base) return { '*': '' }
    const prefix = base === '/' ? '/' : `${base}/`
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
      params[ps.slice(1)] = safeDecodeSegment(actual)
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
  private lifecycleChain: Promise<unknown> = Promise.resolve()
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>()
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

  getRawMockRoutes(): MockRouteRule[] {
    return this.mockRoutes.map((r) => ({ ...r }))
  }

  getStatus(): WebhookServerStatus {
    // Keep serialized status payload strictly below Orca's 256 KiB panel.post limit (<= 180 KiB)
    const MAX_STATUS_BYTES = 180 * 1024

    const boundedReplyBody = clipStringForJsonBytes(this.replyBody, 48 * 1024)
    let routesBudget = 64 * 1024
    let mockRoutesTruncated = false
    const boundedRoutes: MockRouteRule[] = []
    for (const r of this.mockRoutes) {
      const fullBytes = Buffer.byteLength(JSON.stringify(r), 'utf8') + 1
      if (fullBytes <= routesBudget) {
        routesBudget -= fullBytes
        boundedRoutes.push(r)
        continue
      }
      mockRoutesTruncated = true
      if (routesBudget < 256 && boundedRoutes.length > 0) break
      const allowedBody = Math.max(0, Math.min(4096, routesBudget - 512))
      const trimmed: MockRouteRule = { ...r, body: clipStringForJsonBytes(r.body, allowedBody) }
      const trimBytes = Buffer.byteLength(JSON.stringify(trimmed), 'utf8') + 1
      if (trimBytes > routesBudget && boundedRoutes.length > 0) break
      routesBudget = Math.max(0, routesBudget - trimBytes)
      boundedRoutes.push(trimmed)
    }

    const baseStatus: WebhookServerStatus = {
      running: this.server !== null && this.port !== null,
      port: this.port,
      url: this.port !== null ? `http://127.0.0.1:${this.port}` : null,
      replyStatus: this.replyStatus,
      replyContentType: this.replyContentType,
      replyBody: boundedReplyBody,
      mockRoutes: boundedRoutes,
      ...(mockRoutesTruncated
        ? { mockRoutesTruncated: true, totalMockRoutes: this.mockRoutes.length }
        : {}),
      hits: []
    }
    let remaining = MAX_STATUS_BYTES - Buffer.byteLength(JSON.stringify(baseStatus), 'utf8')
    const boundedHits: WebhookHit[] = []
    for (const h of this.hits) {
      let candidate = h
      let hBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + 2
      if (hBytes > remaining) {
        if (boundedHits.length > 0) break
        const bodyBudget = Math.max(0, remaining - 2048)
        candidate = { ...h, body: clipStringForJsonBytes(h.body, bodyBudget) }
        hBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8') + 2
        if (hBytes > remaining) break
      }
      remaining -= hBytes
      boundedHits.push(candidate)
    }
    return {
      ...baseStatus,
      hits: boundedHits
    }
  }

  setMockRoutes(routes: MockRouteRule[]): WebhookServerStatus {
    const safeList = Array.isArray(routes) ? routes : []
    this.mockRoutes = safeList
      .filter((r): r is MockRouteRule => Boolean(r && typeof r === 'object' && !Array.isArray(r)))
      .map((r) => {
        const rawMethod =
          typeof r.method === 'string' && r.method.trim()
            ? r.method.trim().toUpperCase()
            : 'ANY'
        const method: MockRouteRule['method'] = VALID_MOCK_METHODS.has(rawMethod)
          ? (rawMethod as MockRouteRule['method'])
          : 'ANY'
        const rawDelay = Number(r.delayMs)
        return {
          id: (typeof r.id === 'string' && r.id) || `mock-${Date.now().toString(36)}`,
          enabled: Boolean(r.enabled),
          method,
          pathPattern: (typeof r.pathPattern === 'string' ? r.pathPattern.trim() : '') || '/',
          status: sanitizeStatus(r.status, 200),
          delayMs: Math.min(
            10000,
            Math.max(0, Number.isFinite(rawDelay) ? Math.round(rawDelay) : 0)
          ),
          contentType: sanitizeHeaderValue(r.contentType, 'application/json'),
          body: typeof r.body === 'string' ? r.body : ''
        }
      })
    const status = this.getStatus()
    this.onStatus(status)
    return status
  }

  updateReply(
    replyStatus: number,
    replyContentType: string,
    replyBody: string
  ): WebhookServerStatus {
    this.replyStatus = sanitizeStatus(replyStatus, 200)
    this.replyContentType = sanitizeHeaderValue(replyContentType, 'application/json')
    this.replyBody = typeof replyBody === 'string' ? replyBody : ''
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

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleChain.then(fn, fn)
    this.lifecycleChain = next.catch(() => undefined)
    return next
  }

  async start(options?: {
    port?: number
    replyStatus?: number
    replyContentType?: string
    replyBody?: string
  }): Promise<WebhookServerStatus> {
    const desiredPort = options?.port ?? 0
    if (!Number.isInteger(desiredPort) || desiredPort < 0 || desiredPort > 65535) {
      throw new Error(`Invalid port: ${desiredPort} (expected integer 0..65535).`)
    }

    return await this.enqueueLifecycle(async () => {
      if (options?.replyStatus !== undefined) {
        this.replyStatus = sanitizeStatus(options.replyStatus, 200)
      }
      if (options?.replyContentType !== undefined) {
        this.replyContentType = sanitizeHeaderValue(options.replyContentType, 'application/json')
      }
      if (options?.replyBody !== undefined) {
        this.replyBody = typeof options.replyBody === 'string' ? options.replyBody : ''
      }

      if (this.server) return this.getStatus()

      const server = http.createServer((req, res) => {
        req.on('error', () => {
          // ignore client reset
        })
        res.on('error', () => {
          // ignore write error on aborted socket
        })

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
          try {
            const rawUrl = req.url || '/'
            let parsed: URL
            try {
              parsed = new URL(rawUrl, `http://127.0.0.1:${this.port || 80}`)
            } catch {
              if (!res.writableEnded && !res.destroyed) {
                res.statusCode = 400
                res.setHeader('Content-Type', 'application/json')
                res.end(JSON.stringify({ error: 'Malformed request URL' }))
              }
              return
            }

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

            const fullBody = Buffer.concat(chunks).toString('utf8')
            const storedBody =
              fullBody.length > MAX_HIT_STORED_BODY
                ? `${fullBody.slice(0, MAX_HIT_STORED_BODY)}\n... [truncated ${fullBody.length - MAX_HIT_STORED_BODY} chars]`
                : fullBody

            const hit: WebhookHit = {
              id: `wh-${Date.now().toString(36)}-${++this.seq}`,
              timestamp: Date.now(),
              method,
              path: parsed.pathname,
              query,
              headers,
              body: storedBody,
              remoteAddress: req.socket.remoteAddress || '127.0.0.1',
              responseStatus: statusToSend
            }

            this.hits = [hit, ...this.hits].slice(0, MAX_HITS)
            this.onHit(hit)

            const finish = () => {
              if (res.writableEnded || res.destroyed) return
              try {
                res.statusCode = sanitizeStatus(statusToSend, 200)
                res.setHeader('Content-Type', sanitizeHeaderValue(ctToSend, 'application/json'))
                res.setHeader('Access-Control-Allow-Origin', '*')
                res.setHeader('Access-Control-Allow-Headers', '*')
                res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
                res.end(bodyToSend)
              } catch {
                // socket may have closed concurrently
              }
            }

            if (delayMs > 0) {
              const timer = setTimeout(() => {
                this.pendingTimers.delete(timer)
                finish()
              }, delayMs)
              this.pendingTimers.add(timer)
              res.once('close', () => {
                clearTimeout(timer)
                this.pendingTimers.delete(timer)
              })
            } else {
              finish()
            }
          } catch (err) {
            if (!res.writableEnded && !res.destroyed) {
              res.statusCode = 500
              res.setHeader('Content-Type', 'application/json')
              res.end(
                JSON.stringify({
                  error: err instanceof Error ? err.message : 'Mock server internal error'
                })
              )
            }
          }
        })
      })

      await new Promise<void>((resolve, reject) => {
        const onStartErr = (err: NodeJS.ErrnoException) => {
          if (err?.code === 'EADDRINUSE') {
            reject(
              new Error(
                `Port ${desiredPort} is already in use. Stop the process using it or set "Preferred webhook catcher port" to 0 in API Studio Settings.`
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
            // Keep server resilient to late socket errors
          })
          resolve()
        })
      })

      const addr = server.address()
      this.server = server
      this.port = typeof addr === 'object' && addr ? addr.port : desiredPort
      const status = this.getStatus()
      this.onStatus(status)
      return status
    })
  }

  async stop(): Promise<WebhookServerStatus> {
    return await this.enqueueLifecycle(async () => {
      for (const t of this.pendingTimers) clearTimeout(t)
      this.pendingTimers.clear()

      if (!this.server) return this.getStatus()
      const srv = this.server
      this.server = null
      this.port = null
      await new Promise<void>((resolve) => {
        srv.close(() => resolve())
        srv.closeAllConnections?.()
      })
      for (const t of this.pendingTimers) clearTimeout(t)
      this.pendingTimers.clear()
      const status = this.getStatus()
      this.onStatus(status)
      return status
    })
  }
}
