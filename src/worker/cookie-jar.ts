import type { CookieEntry } from '../shared/types'

const MAX_COOKIES = 500
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/
const MAX_AGE_RE = /^-?\d+$/

function isIpLiteral(host: string): boolean {
  return IPV4_RE.test(host) || host.includes(':')
}

function defaultCookiePath(pathname: string): string {
  if (!pathname || !pathname.startsWith('/')) return '/'
  const lastSlash = pathname.lastIndexOf('/')
  if (lastSlash <= 0) return '/'
  return pathname.slice(0, lastSlash)
}

function domainMatches(reqHost: string, cookieDomain: string, hostOnly: boolean): boolean {
  if (hostOnly) return reqHost === cookieDomain
  return reqHost === cookieDomain || reqHost.endsWith(`.${cookieDomain}`)
}

function pathMatches(reqPath: string, cookiePath: string): boolean {
  if (reqPath === cookiePath) return true
  if (reqPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith('/')) return true
    if (reqPath[cookiePath.length] === '/') return true
  }
  return false
}

function validateCookieDomain(reqHost: string, rawDomain: string): string | null {
  const candidate = rawDomain.trim().replace(/^\./, '').toLowerCase()
  if (!candidate || candidate.endsWith('.') || candidate.includes('..')) return null
  if (isIpLiteral(reqHost) || isIpLiteral(candidate)) {
    return candidate === reqHost ? candidate : null
  }
  // Reject single-label TLD supercookies (e.g. Domain=com), allowing localhost only for localhost
  if (!candidate.includes('.')) {
    return candidate === 'localhost' && reqHost === 'localhost' ? candidate : null
  }
  if (reqHost === candidate || reqHost.endsWith(`.${candidate}`)) {
    return candidate
  }
  return null
}

function stripControlChars(raw: string): string {
  return raw.replace(/[\r\n\0]+/g, '')
}

function normalizeManualDomain(raw: string): string {
  const candidate = stripControlChars(raw).trim().replace(/^\.+/, '').toLowerCase()
  if (
    !candidate ||
    candidate.endsWith('.') ||
    candidate.includes('..') ||
    /[\s/;?#@]/.test(candidate)
  ) {
    throw new Error('Cookie domain must be a valid non-empty hostname.')
  }
  return candidate
}

function normalizeManualPath(raw: string): string {
  const cleaned = stripControlChars(raw).trim().replace(/;/g, '')
  if (!cleaned) return '/'
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`
}

const MAX_COOKIE_VALUE_BYTES = 8192

function capCookieValueUtf8(raw: string): string {
  const buf = Buffer.from(raw, 'utf8')
  if (buf.byteLength <= MAX_COOKIE_VALUE_BYTES) return raw
  let end = MAX_COOKIE_VALUE_BYTES
  // Back up over any trailing UTF-8 continuation bytes (10xxxxxx) and lead byte if truncated mid-char
  let contCount = 0
  while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1
    contCount += 1
  }
  if (end > 0) {
    const lead = buf[end - 1]
    const expectedLen =
      (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4
    if (1 + contCount < expectedLen) {
      end -= 1
    } else {
      end += contCount
    }
  }
  return buf.subarray(0, end).toString('utf8')
}

export class CookieJar {
  private entries: CookieEntry[] = []

  load(raw: unknown): void {
    if (!Array.isArray(raw)) {
      this.entries = []
      return
    }
    const valid: CookieEntry[] = []
    for (const x of raw) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) continue
      const c = x as Record<string, unknown>
      if (typeof c.domain !== 'string' || typeof c.name !== 'string') continue
      const domain = stripControlChars(c.domain).trim().replace(/^\.+/, '').toLowerCase()
      if (
        !domain ||
        domain.endsWith('.') ||
        domain.includes('..') ||
        /[\s/;?#@]/.test(domain)
      ) {
        continue
      }
      const name = stripControlChars(c.name).trim()
      if (!name || /[=;\s]/.test(name)) continue
      const rawPath = typeof c.path === 'string' ? c.path : '/'
      const cookiePath = normalizeManualPath(rawPath)
      const rawValue =
        typeof c.value === 'string'
          ? stripControlChars(c.value)
          : c.value === undefined || c.value === null
            ? ''
            : stripControlChars(String(c.value))
      const value = capCookieValueUtf8(rawValue)
      valid.push({
        domain,
        path: cookiePath,
        name,
        value,
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        hostOnly: c.hostOnly === undefined ? false : Boolean(c.hostOnly),
        ...(typeof c.expiresAt === 'number' && Number.isFinite(c.expiresAt)
          ? { expiresAt: c.expiresAt }
          : {})
      })
    }
    this.entries = valid.slice(-MAX_COOKIES)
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
      hostOnly: Boolean(c.hostOnly),
      ...(typeof c.expiresAt === 'number' && Number.isFinite(c.expiresAt)
        ? { expiresAt: c.expiresAt }
        : {})
    }))
  }

  list(): CookieEntry[] {
    return this.toJSON()
  }

  clear(): void {
    this.entries = []
  }

  clearDomain(domain: string): CookieEntry[] {
    const target = stripControlChars(String(domain ?? ''))
      .trim()
      .replace(/^\.+/, '')
      .toLowerCase()
    if (!target) return this.toJSON()
    this.entries = this.entries.filter(
      (c) => !(c.domain === target || c.domain.endsWith(`.${target}`))
    )
    return this.toJSON()
  }

  setCookie(
    cookie: CookieEntry,
    previous?: { domain: string; name: string; path: string }
  ): CookieEntry[] {
    if (!cookie || typeof cookie !== 'object') {
      throw new Error('Cookie entry is required.')
    }
    const domain = normalizeManualDomain(String(cookie.domain ?? ''))
    const name = stripControlChars(String(cookie.name ?? '')).trim()
    if (!name || /[=;\s]/.test(name)) {
      throw new Error('Cookie name must be non-empty and must not contain spaces, "=" or ";".')
    }
    const cookiePath = normalizeManualPath(String(cookie.path ?? '/'))
    const value = capCookieValueUtf8(stripControlChars(String(cookie.value ?? '')))
    const secure = Boolean(cookie.secure)
    const httpOnly = Boolean(cookie.httpOnly)
    const hostOnly = cookie.hostOnly === undefined ? false : Boolean(cookie.hostOnly)
    const expiresAt =
      typeof cookie.expiresAt === 'number' && Number.isFinite(cookie.expiresAt)
        ? cookie.expiresAt
        : undefined

    // Atomic replacement: remove `previous` entry (if renamed/moved) and any duplicate target key
    if (previous && typeof previous === 'object') {
      const prevDomain = stripControlChars(String(previous.domain ?? ''))
        .trim()
        .replace(/^\.+/, '')
        .toLowerCase()
      const prevName = stripControlChars(String(previous.name ?? '')).trim()
      const prevRawPath = stripControlChars(String(previous.path ?? '/')).trim() || '/'
      const prevNormPath = normalizeManualPath(prevRawPath)
      this.entries = this.entries.filter(
        (c) =>
          !(
            c.domain === prevDomain &&
            c.name === prevName &&
            (c.path === prevRawPath || c.path === prevNormPath)
          )
      )
    }

    this.entries = this.entries.filter(
      (c) => !(c.domain === domain && c.name === name && c.path === cookiePath)
    )

    if (expiresAt === undefined || expiresAt > Date.now()) {
      this.entries.push({
        domain,
        path: cookiePath,
        name,
        value,
        secure,
        httpOnly,
        hostOnly,
        ...(expiresAt !== undefined ? { expiresAt } : {})
      })
      if (this.entries.length > MAX_COOKIES) {
        this.entries = this.entries.slice(-MAX_COOKIES)
      }
    }

    return this.toJSON()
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
    const isHttps = parsedUrl.protocol === 'https:'
    const defPath = defaultCookiePath(parsedUrl.pathname || '/')

    for (const rawHeader of setCookies) {
      if (typeof rawHeader !== 'string') continue
      const cleanedHeader = stripControlChars(rawHeader)
      // RFC 6265 §5.2: split on first ';' BEFORE trimming/filtering empty parts so leading '; Path=/' is rejected
      const semiIdx = cleanedHeader.indexOf(';')
      const nameValuePart = (semiIdx >= 0 ? cleanedHeader.slice(0, semiIdx) : cleanedHeader).trim()
      if (!nameValuePart) continue
      const eq = nameValuePart.indexOf('=')
      if (eq <= 0) continue
      const name = nameValuePart.slice(0, eq).trim()
      const value = capCookieValueUtf8(nameValuePart.slice(eq + 1).trim())
      if (!name || /[=;\s]/.test(name)) continue

      let domain = reqHost
      let hostOnly = true
      let domainInvalid = false
      let cookiePath = defPath
      let secure = false
      let httpOnly = false
      let expiresAt: number | undefined
      let hasMaxAge = false

      const attrParts = semiIdx >= 0 ? cleanedHeader.slice(semiIdx + 1).split(';') : []
      for (const rawAttr of attrParts) {
        const attr = rawAttr.trim()
        if (!attr) continue
        const aEq = attr.indexOf('=')
        const aKey = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase()
        const aVal = aEq >= 0 ? attr.slice(aEq + 1).trim() : ''
        if (aKey === 'domain') {
          if (!aVal) continue
          const valid = validateCookieDomain(reqHost, aVal)
          if (!valid) {
            domainInvalid = true
            break
          }
          domain = valid
          // RFC 6265 §5.1.3 / §5.3: IP literals always remain host-only
          hostOnly = isIpLiteral(reqHost)
        } else if (aKey === 'path') {
          // RFC 6265 §5.2.4: empty or non-'/' Path resets to default-path
          cookiePath = aVal.startsWith('/') ? aVal : defPath
        } else if (aKey === 'secure') {
          secure = true
        } else if (aKey === 'httponly') {
          httpOnly = true
        } else if (aKey === 'max-age' && aVal) {
          if (MAX_AGE_RE.test(aVal)) {
            hasMaxAge = true
            const secs = Number(aVal)
            expiresAt = secs <= 0 ? 0 : Date.now() + secs * 1000
          }
        } else if (aKey === 'expires' && aVal && !hasMaxAge) {
          // Guard against V8 Date.parse accepting bare numeric strings like "0" as year 2000
          if (!/^[+-]?\d+(?:\.\d+)?$/.test(aVal)) {
            const ts = Date.parse(aVal)
            if (!Number.isNaN(ts)) expiresAt = ts
          }
        }
      }

      if (domainInvalid) continue

      // Prevent non-HTTPS responses from setting or overwriting Secure cookies
      const existing = this.entries.find(
        (c) => c.domain === domain && c.path === cookiePath && c.name === name
      )
      if (!isHttps && (secure || existing?.secure)) {
        continue
      }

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
          hostOnly,
          ...(expiresAt !== undefined ? { expiresAt } : {})
        })
        if (this.entries.length > MAX_COOKIES) {
          this.entries = this.entries.slice(-MAX_COOKIES)
        }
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

    const matched = this.entries
      .filter((c) => {
        if (c.secure && !isHttps) return false
        if (!domainMatches(host, c.domain, Boolean(c.hostOnly))) return false
        return pathMatches(reqPath, c.path)
      })
      .sort((a, b) => b.path.length - a.path.length)

    if (matched.length === 0) return null
    return matched.map((c) => `${c.name}=${c.value}`).join('; ')
  }
}
