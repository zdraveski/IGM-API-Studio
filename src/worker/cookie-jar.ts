import type { CookieEntry } from '../shared/types'

export class CookieJar {
  private entries: CookieEntry[] = []

  load(raw: unknown): void {
    if (!Array.isArray(raw)) {
      this.entries = []
      return
    }
    this.entries = raw
      .filter((x): x is CookieEntry => Boolean(x && typeof x === 'object' && 'name' in x && 'domain' in x))
      .map((c) => ({
        domain: String(c.domain).toLowerCase(),
        path: String(c.path || '/'),
        name: String(c.name),
        value: String(c.value ?? ''),
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        ...(typeof c.expiresAt === 'number' ? { expiresAt: c.expiresAt } : {})
      }))
    this.pruneExpired()
  }

  toJSON(): CookieEntry[] {
    this.pruneExpired()
    return this.entries.map((c) => ({
      domain: c.domain,
      path: c.path,
      name: c.name,
      value: c.value,
      secure: c.secure,
      httpOnly: c.httpOnly,
      ...(typeof c.expiresAt === 'number' ? { expiresAt: c.expiresAt } : {})
    }))
  }

  list(): CookieEntry[] {
    return this.toJSON()
  }

  clear(): void {
    this.entries = []
  }

  delete(domain: string, name: string, cookiePath = '/'): void {
    const d = domain.toLowerCase()
    this.entries = this.entries.filter(
      (c) => !(c.domain === d && c.name === name && c.path === cookiePath)
    )
  }

  pruneExpired(now = Date.now()): void {
    this.entries = this.entries.filter(
      (c) => c.expiresAt === undefined || c.expiresAt > now
    )
  }

  storeFromSetCookie(requestUrl: string, setCookies: string[]): boolean {
    if (!setCookies || setCookies.length === 0) return false
    let parsedUrl: URL
    try {
      parsedUrl = new URL(requestUrl)
    } catch {
      return false
    }

    let changed = false
    const reqHost = parsedUrl.hostname.toLowerCase()
    const defaultPath = parsedUrl.pathname.includes('/')
      ? parsedUrl.pathname.slice(0, parsedUrl.pathname.lastIndexOf('/') + 1) || '/'
      : '/'

    for (const rawHeader of setCookies) {
      const parts = rawHeader.split(';').map((s) => s.trim()).filter(Boolean)
      if (parts.length === 0) continue
      const eq = parts[0].indexOf('=')
      if (eq <= 0) continue
      const name = parts[0].slice(0, eq).trim()
      const value = parts[0].slice(eq + 1).trim()
      if (!name) continue

      let domain = reqHost
      let cookiePath = defaultPath
      let secure = false
      let httpOnly = false
      let expiresAt: number | undefined

      for (const attr of parts.slice(1)) {
        const aEq = attr.indexOf('=')
        const aKey = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase()
        const aVal = aEq >= 0 ? attr.slice(aEq + 1).trim() : ''
        if (aKey === 'domain' && aVal) {
          domain = aVal.replace(/^\./, '').toLowerCase()
        } else if (aKey === 'path' && aVal) {
          cookiePath = aVal
        } else if (aKey === 'secure') {
          secure = true
        } else if (aKey === 'httponly') {
          httpOnly = true
        } else if (aKey === 'max-age' && aVal) {
          const secs = Number(aVal)
          if (Number.isFinite(secs)) {
            expiresAt = Date.now() + secs * 1000
          }
        } else if (aKey === 'expires' && aVal && expiresAt === undefined) {
          const ts = Date.parse(aVal)
          if (!Number.isNaN(ts)) expiresAt = ts
        }
      }

      // Remove existing cookie with same (domain, path, name)
      this.entries = this.entries.filter(
        (c) => !(c.domain === domain && c.path === cookiePath && c.name === name)
      )

      if (expiresAt === undefined || expiresAt > Date.now()) {
        this.entries.push({
          domain,
          path: cookiePath,
          name,
          value,
          secure,
          httpOnly,
          ...(expiresAt !== undefined ? { expiresAt } : {})
        })
      }
      changed = true
    }

    this.pruneExpired()
    return changed
  }

  getCookieHeader(requestUrl: string): string | null {
    this.pruneExpired()
    let parsed: URL
    try {
      parsed = new URL(requestUrl)
    } catch {
      return null
    }
    const host = parsed.hostname.toLowerCase()
    const isHttps = parsed.protocol === 'https:'
    const reqPath = parsed.pathname || '/'

    const matched = this.entries.filter((c) => {
      if (c.secure && !isHttps) return false
      const domainMatch = host === c.domain || host.endsWith(`.${c.domain}`)
      if (!domainMatch) return false
      return reqPath.startsWith(c.path)
    })

    if (matched.length === 0) return null
    return matched.map((c) => `${c.name}=${c.value}`).join('; ')
  }
}
