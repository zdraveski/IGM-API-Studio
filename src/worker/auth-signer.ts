import * as crypto from 'node:crypto'

export type JwtAlgorithm = 'HS256' | 'HS384' | 'HS512' | 'RS256' | 'ES256'

export interface AwsSigV4Config {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  region: string
  service: string
  unsignedPayload?: boolean
}

export interface AwsSigV4Input {
  method: string
  url: string
  headers?: Record<string, string>
  body?: string | Buffer | Uint8Array | null
  config: AwsSigV4Config
  /** Optional timestamp override for deterministic signing/tests. */
  date?: Date
}

export interface AwsSigV4Result {
  /** Signed headers map with stale auth/amz headers stripped and new signing headers applied. */
  headers: Record<string, string>
  authorization: string
  amzDate: string
  payloadHash: string
  signedHeaders: string
  credentialScope: string
}

export interface DigestChallenge {
  realm: string
  nonce: string
  opaque?: string
  algorithm?: string
  qop?: string[]
  stale?: boolean
  domain?: string
  charset?: string
  userhash?: boolean
}

export interface DigestAuthInput {
  username: string
  password: string
  method: string
  /** Request-target path+query (e.g. `/api/items?a=1`) or full HTTP(S) URL. */
  uri: string
  challenge: DigestChallenge
  /** Fallback algorithm when the server challenge omits `algorithm` (defaults to `'MD5'`). */
  algorithm?: 'MD5' | 'SHA-256'
  /** Optional request body for `qop=auth-int`. */
  body?: string | Buffer | Uint8Array | null
  /** Optional nonce count (defaults to `1` -> `'00000001'`). */
  nc?: number | string
  /** Optional client nonce override for deterministic testing. */
  cnonce?: string
}

export interface OAuth1Config {
  consumerKey: string
  consumerSecret: string
  token?: string
  tokenSecret?: string
  signatureMethod?: 'HMAC-SHA1' | 'HMAC-SHA256'
}

export interface OAuth1Input {
  method: string
  url: string
  config: OAuth1Config
  /** Request Content-Type header; body params are merged when `application/x-www-form-urlencoded`. */
  contentType?: string
  /** Request body (used only when `contentType` is `application/x-www-form-urlencoded`). */
  body?: string | Buffer | Uint8Array | null
  /** Optional nonce override for deterministic testing. */
  nonce?: string
  /** Optional Unix timestamp (seconds) override for deterministic testing. */
  timestamp?: string | number
  /** Optional OAuth realm parameter. */
  realm?: string
}

export interface SignJwtInput {
  algorithm: JwtAlgorithm
  payload: Record<string, unknown>
  /** Shared HMAC secret (for HS*) or PEM private key (for RS256/ES256). */
  secret: string | Buffer
  header?: Record<string, unknown>
  /** Expiration offset in seconds (applied when `payload.exp` and `exp` are absent). */
  expiresInSec?: number
  iss?: string
  sub?: string
  aud?: string | string[]
  /** Override `iat` claim; pass `false` to omit auto-generated `iat`. */
  iat?: number | boolean
  exp?: number
  /** Optional fixed current epoch milliseconds for deterministic testing. */
  nowMs?: number
}

export interface SignJwtResult {
  token: string
  header: Record<string, unknown>
  payload: Record<string, unknown>
  /** Expiration timestamp in epoch milliseconds when `payload.exp` is set. */
  expiresAt?: number
}

export interface DecodedJwtToken {
  header: Record<string, unknown>
  payload: Record<string, unknown>
  expired: boolean
  /** Expiration timestamp in epoch milliseconds when `payload.exp` is numeric. */
  expiresAt?: number
}

const VALID_JWT_ALGORITHMS = new Set<string>(['HS256', 'HS384', 'HS512', 'RS256', 'ES256'])
const AWS_STRIP_HEADERS = new Set<string>([
  'authorization',
  'x-amz-date',
  'x-amz-content-sha256',
  'x-amz-security-token'
])
const FORBIDDEN_OBJECT_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

/**
 * Computes lowercase SHA-256 hex digest of a UTF-8 string or byte buffer.
 */
export function sha256Hex(input: string | Buffer | Uint8Array): string {
  const hash = crypto.createHash('sha256')
  if (typeof input === 'string') {
    hash.update(input, 'utf8')
  } else {
    hash.update(input)
  }
  return hash.digest('hex')
}

function hmacRaw(alg: string, key: string | Buffer, data: string): Buffer {
  return crypto.createHmac(alg, key).update(data, 'utf8').digest()
}

function hmacHex(alg: string, key: string | Buffer, data: string): string {
  return crypto.createHmac(alg, key).update(data, 'utf8').digest('hex')
}

/**
 * RFC 3986 / RFC 5849 percent-encoding: encodes all bytes except unreserved
 * `ALPHA / DIGIT / "-" / "." / "_" / "~"` using uppercase hex escapes.
 */
function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

function safeDecodePercent(value: string): string {
  if (!value.includes('%')) return value
  try {
    return decodeURIComponent(value)
  } catch {
    // Decode only valid UTF-8 percent-encoded runs if malformed escapes exist
    return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq)
      } catch {
        return seq
      }
    })
  }
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString()
  // YYYY-MM-DDTHH:mm:ss.sssZ -> YYYYMMDDTHHMMSSZ
  const amzDate = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`
  return { amzDate, dateStamp: amzDate.slice(0, 8) }
}

function canonicalizeAwsPath(pathname: string, service: string): string {
  const isS3 = service.toLowerCase() === 's3'
  let normalized = pathname || '/'
  if (!normalized.startsWith('/')) {
    normalized = `/${normalized}`
  }
  if (!isS3) {
    normalized = normalized.replace(/\/+/g, '/')
  }
  const segments = normalized.split('/')
  const encoded = segments.map((seg) => {
    if (!seg) return ''
    const single = rfc3986Encode(safeDecodePercent(seg))
    return isS3 ? single : rfc3986Encode(single)
  })
  return encoded.join('/') || '/'
}

function canonicalizeAwsQuery(rawSearch: string): string {
  const query = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch
  if (!query) return ''
  const pairs: [string, string][] = []
  for (const part of query.split('&')) {
    if (part === '') continue
    const eqIdx = part.indexOf('=')
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : ''
    pairs.push([
      rfc3986Encode(safeDecodePercent(rawKey)),
      rfc3986Encode(safeDecodePercent(rawVal))
    ])
  }
  pairs.sort((a, b) => compareAscii(a[0], b[0]) || compareAscii(a[1], b[1]))
  return pairs.map(([k, v]) => `${k}=${v}`).join('&')
}

function trimCanonicalHeaderValue(value: string): string {
  return value.trim().replace(/[\r\n \t]+/g, ' ')
}

/**
 * Signs an HTTP request using AWS Signature Version 4 (`AWS4-HMAC-SHA256`).
 * Strips stale `Authorization`, `X-Amz-Date`, `X-Amz-Content-Sha256`, and `X-Amz-Security-Token`
 * headers before computing the canonical request and signature.
 */
export function signAwsSigV4(input: AwsSigV4Input): AwsSigV4Result {
  const accessKeyId = (input.config.accessKeyId || '').trim()
  const secretAccessKey = input.config.secretAccessKey || ''
  const region = (input.config.region || '').trim()
  const service = (input.config.service || '').trim()
  const sessionToken = (input.config.sessionToken || '').trim()

  if (!accessKeyId) throw new Error('AWS SigV4 requires accessKeyId.')
  if (!secretAccessKey) throw new Error('AWS SigV4 requires secretAccessKey.')
  if (!region) throw new Error('AWS SigV4 requires region.')
  if (!service) throw new Error('AWS SigV4 requires service.')

  let parsedUrl: URL
  try {
    parsedUrl = new URL(input.url)
  } catch {
    throw new Error(`Invalid URL for AWS SigV4 signing: ${input.url}`)
  }

  const now = input.date ?? new Date()
  if (Number.isNaN(now.getTime())) {
    throw new Error('Invalid date provided for AWS SigV4 signing.')
  }
  const { amzDate, dateStamp } = formatAmzDate(now)

  const payloadHash = input.config.unsignedPayload
    ? 'UNSIGNED-PAYLOAD'
    : sha256Hex(input.body ?? '')

  // Clone input headers while stripping stale authorization / x-amz signing headers.
  // Merge duplicate case-insensitive keys into a single header with comma-joined trimmed
  // values so canonical signed headers match the exact wire bytes sent by Node http.request.
  const outputHeaders: Record<string, string> = {}
  const canonicalKeyMap = new Map<string, string>()
  let explicitHost: string | undefined
  for (const [k, v] of Object.entries(input.headers || {})) {
    const trimmedKey = k.trim()
    const lower = trimmedKey.toLowerCase()
    if (!lower || AWS_STRIP_HEADERS.has(lower)) continue
    if (lower === 'host') {
      explicitHost =
        explicitHost !== undefined
          ? `${trimCanonicalHeaderValue(explicitHost)},${trimCanonicalHeaderValue(v)}`
          : v
    }
    const existingKey = canonicalKeyMap.get(lower)
    if (existingKey !== undefined) {
      outputHeaders[existingKey] = `${trimCanonicalHeaderValue(outputHeaders[existingKey])},${trimCanonicalHeaderValue(v)}`
    } else {
      canonicalKeyMap.set(lower, trimmedKey)
      outputHeaders[trimmedKey] = v
    }
  }

  outputHeaders['X-Amz-Date'] = amzDate
  outputHeaders['X-Amz-Content-Sha256'] = payloadHash
  if (sessionToken) {
    outputHeaders['X-Amz-Security-Token'] = sessionToken
  }

  // Collect canonical signed headers: host, all x-amz-*, and content-type if present
  const signedMap = new Map<string, string[]>()
  const addSignedHeader = (nameLower: string, value: string) => {
    const cleaned = trimCanonicalHeaderValue(value)
    const list = signedMap.get(nameLower)
    if (list) list.push(cleaned)
    else signedMap.set(nameLower, [cleaned])
  }

  addSignedHeader('host', explicitHost !== undefined ? explicitHost : parsedUrl.host)
  for (const [k, v] of Object.entries(outputHeaders)) {
    const lower = k.trim().toLowerCase()
    if (lower === 'content-type' || lower.startsWith('x-amz-')) {
      addSignedHeader(lower, v)
    }
  }

  const sortedNames = Array.from(signedMap.keys()).sort(compareAscii)
  const canonicalHeaders = sortedNames
    .map((name) => `${name}:${(signedMap.get(name) || []).join(',')}\n`)
    .join('')
  const signedHeaders = sortedNames.join(';')

  const method = (input.method || 'GET').trim().toUpperCase()
  const canonicalUri = canonicalizeAwsPath(parsedUrl.pathname, service)
  const canonicalQuery = canonicalizeAwsQuery(parsedUrl.search)

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n')

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n')

  const kDate = hmacRaw('sha256', `AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacRaw('sha256', kDate, region)
  const kService = hmacRaw('sha256', kRegion, service)
  const kSigning = hmacRaw('sha256', kService, 'aws4_request')
  const signature = hmacHex('sha256', kSigning, stringToSign)

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  outputHeaders['Authorization'] = authorization

  return {
    headers: outputHeaders,
    authorization,
    amzDate,
    payloadHash,
    signedHeaders,
    credentialScope
  }
}

const HTTP_TOKEN_CHAR_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]$/

function isWs(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

function digestAlgorithmRank(alg: string | undefined): number {
  const norm = (alg || 'MD5').trim().toUpperCase()
  if (norm === 'SHA-256') return 4
  if (norm === 'SHA-256-SESS') return 3
  if (norm === 'MD5') return 2
  if (norm === 'MD5-SESS') return 1
  return 0
}

function parseSingleWwwAuthenticateHeader(header: string): DigestChallenge[] {
  const results: DigestChallenge[] = []
  const len = header.length
  let i = 0

  const skipWsAndCommas = () => {
    while (i < len && (isWs(header[i]) || header[i] === ',')) i += 1
  }
  const skipWs = () => {
    while (i < len && isWs(header[i])) i += 1
  }
  const readToken = (): string => {
    const start = i
    while (i < len && HTTP_TOKEN_CHAR_RE.test(header[i])) i += 1
    return header.slice(start, i)
  }
  const readQuotedString = (): string => {
    // Assumes header[i] === '"'
    i += 1
    let out = ''
    while (i < len) {
      const ch = header[i]
      if (ch === '\\' && i + 1 < len) {
        out += header[i + 1]
        i += 2
        continue
      }
      if (ch === '"') {
        i += 1
        break
      }
      out += ch
      i += 1
    }
    return out
  }
  const readUnquotedValue = (): string => {
    const start = i
    while (i < len && header[i] !== ',' && !isWs(header[i])) i += 1
    return header.slice(start, i)
  }

  let currentDigestParams: Record<string, string> | null = null
  const flushDigest = () => {
    if (!currentDigestParams) return
    if (currentDigestParams.nonce) {
      const qopRaw = currentDigestParams.qop
      const qop = qopRaw
        ? qopRaw
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        : undefined
      results.push({
        realm: currentDigestParams.realm ?? '',
        nonce: currentDigestParams.nonce,
        ...(currentDigestParams.opaque !== undefined
          ? { opaque: currentDigestParams.opaque }
          : {}),
        ...(currentDigestParams.algorithm !== undefined
          ? { algorithm: currentDigestParams.algorithm }
          : {}),
        ...(qop && qop.length > 0 ? { qop } : {}),
        ...(currentDigestParams.stale !== undefined
          ? { stale: currentDigestParams.stale.toLowerCase() === 'true' }
          : {}),
        ...(currentDigestParams.domain !== undefined
          ? { domain: currentDigestParams.domain }
          : {}),
        ...(currentDigestParams.charset !== undefined
          ? { charset: currentDigestParams.charset }
          : {}),
        ...(currentDigestParams.userhash !== undefined
          ? { userhash: currentDigestParams.userhash.toLowerCase() === 'true' }
          : {})
      })
    }
    currentDigestParams = null
  }

  while (i < len) {
    skipWsAndCommas()
    if (i >= len) break

    const token = readToken()
    if (!token) {
      // Advance past unexpected character to guarantee progress
      i += 1
      continue
    }

    const afterToken = i
    skipWs()

    if (i < len && header[i] === '=') {
      // auth-param: key = value
      i += 1
      skipWs()
      const value = i < len && header[i] === '"' ? readQuotedString() : readUnquotedValue()
      if (currentDigestParams) {
        currentDigestParams[token.toLowerCase()] = value
      }
      continue
    }

    // Check if this is a scheme name (followed by params/token68 or end)
    // Wait: if we saw `token` NOT followed by `=`, it is a new auth-scheme (or a token68 belonging to a previous non-Digest scheme).
    if (token.toLowerCase() === 'digest') {
      flushDigest()
      currentDigestParams = Object.create(null) as Record<string, string>
      continue
    }

    // Any other auth scheme terminates an active Digest challenge
    if (currentDigestParams) {
      flushDigest()
    }

    // Consume trailing token68 / whitespace gracefully on non-Digest schemes
    if (i === afterToken && i < len && header[i] !== ',') {
      while (i < len && header[i] !== ',' && !isWs(header[i])) i += 1
    }
  }

  flushDigest()
  return results
}

/**
 * Parses one or more `WWW-Authenticate` headers for RFC 7616 HTTP Digest challenges.
 * Handles multi-scheme headers, multiple Digest challenges (preferring SHA-256 over MD5),
 * and quoted values containing commas or escaped quotes.
 */
export function parseDigestChallenge(
  wwwAuthenticate: string | string[] | undefined | null
): DigestChallenge | null {
  if (!wwwAuthenticate) return null
  const rawHeaders = Array.isArray(wwwAuthenticate) ? wwwAuthenticate : [wwwAuthenticate]
  const candidates: DigestChallenge[] = []
  for (const h of rawHeaders) {
    if (typeof h === 'string' && h.trim()) {
      candidates.push(...parseSingleWwwAuthenticateHeader(h))
    }
  }
  if (candidates.length === 0) return null

  // Prefer the strongest supported Digest algorithm per RFC 7616 §3.3
  const supported = candidates.filter((c) => digestAlgorithmRank(c.algorithm) > 0)
  const pool = supported.length > 0 ? supported : candidates
  pool.sort((a, b) => digestAlgorithmRank(b.algorithm) - digestAlgorithmRank(a.algorithm))
  return pool[0]
}

function escapeDigestQuoted(value: string): string {
  return value.replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * RFC 5987 §3.2.1 percent-encoding for extended header parameter values (`username*=UTF-8''...`).
 */
function rfc5987Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

function resolveDigestAlgorithm(raw: string): {
  hashAlg: 'md5' | 'sha256'
  sess: boolean
  headerAlg: 'MD5' | 'MD5-sess' | 'SHA-256' | 'SHA-256-sess'
} {
  const norm = raw.trim().toUpperCase()
  switch (norm) {
    case 'MD5':
      return { hashAlg: 'md5', sess: false, headerAlg: 'MD5' }
    case 'MD5-SESS':
      return { hashAlg: 'md5', sess: true, headerAlg: 'MD5-sess' }
    case 'SHA-256':
      return { hashAlg: 'sha256', sess: false, headerAlg: 'SHA-256' }
    case 'SHA-256-SESS':
      return { hashAlg: 'sha256', sess: true, headerAlg: 'SHA-256-sess' }
    default:
      throw new Error(`Unsupported HTTP Digest algorithm: ${raw}`)
  }
}

function resolveDigestUri(uri: string): string {
  const trimmed = (uri || '').trim()
  if (!trimmed) return '/'
  if (/^https?:\/\//i.test(trimmed)) {
    const u = new URL(trimmed)
    return `${u.pathname || '/'}${u.search}`
  }
  return trimmed.split('#', 1)[0] || '/'
}

function formatNonceCount(nc: number | string | undefined): string {
  if (typeof nc === 'string') {
    const cleaned = nc.trim().toLowerCase()
    if (/^[0-9a-f]{1,8}$/.test(cleaned)) {
      return cleaned.padStart(8, '0')
    }
  }
  if (typeof nc === 'number' && Number.isFinite(nc) && nc >= 1) {
    return Math.floor(nc).toString(16).padStart(8, '0')
  }
  return '00000001'
}

/**
 * Builds an RFC 7616 HTTP Digest `Authorization` header value (`Digest ...`).
 * Supports `MD5`, `MD5-sess`, `SHA-256`, `SHA-256-sess`, `qop=auth`, `qop=auth-int`,
 * and legacy RFC 2069 (no `qop`).
 */
export function buildDigestAuthHeader(input: DigestAuthInput): string {
  const challenge = input.challenge
  if (!challenge || !challenge.nonce) {
    throw new Error('HTTP Digest auth requires a challenge with a nonce.')
  }

  const algSpec = resolveDigestAlgorithm(challenge.algorithm || input.algorithm || 'MD5')
  const hash = (data: string | Buffer | Uint8Array): string => {
    const h = crypto.createHash(algSpec.hashAlg)
    if (typeof data === 'string') h.update(data, 'utf8')
    else h.update(data)
    return h.digest('hex')
  }

  let selectedQop: 'auth' | 'auth-int' | undefined
  if (challenge.qop && challenge.qop.length > 0) {
    if (challenge.qop.includes('auth')) {
      selectedQop = 'auth'
    } else if (challenge.qop.includes('auth-int')) {
      selectedQop = 'auth-int'
    } else {
      throw new Error(`Unsupported HTTP Digest qop options: ${challenge.qop.join(', ')}`)
    }
  }

  const digestUri = resolveDigestUri(input.uri)
  const method = (input.method || 'GET').trim().toUpperCase()
  const ncHex = formatNonceCount(input.nc)
  const needsCnonce = Boolean(selectedQop || algSpec.sess)
  const cnonce = needsCnonce
    ? input.cnonce || crypto.randomBytes(16).toString('hex')
    : ''

  let ha1 = hash(`${input.username}:${challenge.realm}:${input.password}`)
  if (algSpec.sess) {
    ha1 = hash(`${ha1}:${challenge.nonce}:${cnonce}`)
  }

  let ha2: string
  if (selectedQop === 'auth-int') {
    const entityHash = hash(input.body ?? '')
    ha2 = hash(`${method}:${digestUri}:${entityHash}`)
  } else {
    ha2 = hash(`${method}:${digestUri}`)
  }

  const response = selectedQop
    ? hash(`${ha1}:${challenge.nonce}:${ncHex}:${cnonce}:${selectedQop}:${ha2}`)
    : hash(`${ha1}:${challenge.nonce}:${ha2}`)

  const outUsername = challenge.userhash
    ? hash(`${input.username}:${challenge.realm}`)
    : input.username

  const useExtendedUsername = !challenge.userhash && /[^\x20-\x7e]/.test(outUsername)
  const usernamePart = useExtendedUsername
    ? `username*=UTF-8''${rfc5987Encode(outUsername.replace(/[\r\n]/g, ''))}`
    : `username="${escapeDigestQuoted(outUsername)}"`

  const parts: string[] = [
    usernamePart,
    `realm="${escapeDigestQuoted(challenge.realm)}"`,
    `nonce="${escapeDigestQuoted(challenge.nonce)}"`,
    `uri="${escapeDigestQuoted(digestUri)}"`,
    `algorithm=${algSpec.headerAlg}`
  ]

  if (selectedQop) {
    parts.push(`qop=${selectedQop}`)
    parts.push(`nc=${ncHex}`)
    parts.push(`cnonce="${escapeDigestQuoted(cnonce)}"`)
  } else if (algSpec.sess) {
    parts.push(`cnonce="${escapeDigestQuoted(cnonce)}"`)
  }

  parts.push(`response="${response}"`)

  if (challenge.opaque !== undefined) {
    parts.push(`opaque="${escapeDigestQuoted(challenge.opaque)}"`)
  }
  if (challenge.userhash) {
    parts.push('userhash=true')
  }

  return `Digest ${parts.join(', ')}`
}

function parseFormUrlEncodedPairs(raw: string): [string, string][] {
  if (!raw) return []
  const pairs: [string, string][] = []
  for (const part of raw.split('&')) {
    if (part === '') continue
    const eqIdx = part.indexOf('=')
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : ''
    const key = safeDecodePercent(rawKey.replace(/\+/g, ' '))
    const val = safeDecodePercent(rawVal.replace(/\+/g, ' '))
    pairs.push([key, val])
  }
  return pairs
}

/**
 * Generates an RFC 5849 OAuth 1.0a `Authorization` header value (`OAuth ...`).
 * Supports `HMAC-SHA1` (default) and `HMAC-SHA256`, merging URL query parameters
 * and `application/x-www-form-urlencoded` body parameters into the signature base string.
 */
export function signOAuth1Header(input: OAuth1Input): string {
  const consumerKey = input.config.consumerKey || ''
  const consumerSecret = input.config.consumerSecret || ''
  const token = input.config.token || ''
  const tokenSecret = input.config.tokenSecret || ''
  const signatureMethod = input.config.signatureMethod || 'HMAC-SHA1'

  if (!consumerKey) throw new Error('OAuth 1.0a requires consumerKey.')
  if (!consumerSecret) throw new Error('OAuth 1.0a requires consumerSecret.')
  if (signatureMethod !== 'HMAC-SHA1' && signatureMethod !== 'HMAC-SHA256') {
    throw new Error(`Unsupported OAuth 1.0a signatureMethod: ${String(signatureMethod)}`)
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(input.url)
  } catch {
    throw new Error(`Invalid URL for OAuth 1.0a signing: ${input.url}`)
  }

  const nonce = input.nonce ?? crypto.randomBytes(16).toString('hex')
  const timestamp =
    input.timestamp !== undefined
      ? String(input.timestamp)
      : String(Math.floor(Date.now() / 1000))

  const oauthParams: Record<string, string> = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: signatureMethod,
    oauth_timestamp: timestamp,
    oauth_version: '1.0'
  }
  if (token) {
    oauthParams.oauth_token = token
  }

  // Collect all signature parameters: OAuth params + URL query + optional form-urlencoded body
  const rawParams: [string, string][] = Object.entries(oauthParams)

  const queryStr = parsedUrl.search.startsWith('?')
    ? parsedUrl.search.slice(1)
    : parsedUrl.search
  if (queryStr) {
    for (const pair of parseFormUrlEncodedPairs(queryStr)) {
      if (pair[0] !== 'oauth_signature') rawParams.push(pair)
    }
  }

  const mediaType = (input.contentType || '').split(';')[0].trim().toLowerCase()
  if (mediaType === 'application/x-www-form-urlencoded' && input.body !== null && input.body !== undefined) {
    const bodyText =
      typeof input.body === 'string'
        ? input.body
        : Buffer.from(input.body).toString('utf8')
    if (bodyText) {
      for (const pair of parseFormUrlEncodedPairs(bodyText)) {
        if (pair[0] !== 'oauth_signature') rawParams.push(pair)
      }
    }
  }

  const encodedParams: [string, string][] = rawParams.map(([k, v]) => [
    rfc3986Encode(k),
    rfc3986Encode(v)
  ])
  encodedParams.sort((a, b) => compareAscii(a[0], b[0]) || compareAscii(a[1], b[1]))
  const normalizedParams = encodedParams.map(([k, v]) => `${k}=${v}`).join('&')

  // RFC 5849 §3.4.1.2 Base String URI (scheme + authority without default port + path)
  const baseStringUri = `${parsedUrl.protocol.toLowerCase()}//${parsedUrl.host.toLowerCase()}${parsedUrl.pathname || '/'}`
  const method = (input.method || 'GET').trim().toUpperCase()
  const signatureBaseString = `${method}&${rfc3986Encode(baseStringUri)}&${rfc3986Encode(normalizedParams)}`

  const signingKey = `${rfc3986Encode(consumerSecret)}&${rfc3986Encode(tokenSecret)}`
  const hmacAlg = signatureMethod === 'HMAC-SHA256' ? 'sha256' : 'sha1'
  const signature = crypto
    .createHmac(hmacAlg, signingKey)
    .update(signatureBaseString, 'utf8')
    .digest('base64')

  const headerPairs: string[] = []
  if (input.realm) {
    headerPairs.push(`realm="${escapeDigestQuoted(input.realm)}"`)
  }
  const allHeaderOAuthParams: [string, string][] = [
    ...Object.entries(oauthParams),
    ['oauth_signature', signature] as [string, string]
  ].sort((a, b) => compareAscii(a[0], b[0]))

  for (const [k, v] of allHeaderOAuthParams) {
    headerPairs.push(`${rfc3986Encode(k)}="${rfc3986Encode(v)}"`)
  }

  return `OAuth ${headerPairs.join(', ')}`
}

function sanitizeJsonRecord(obj: unknown, label: string): Record<string, unknown> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`Invalid JWT ${label}: expected JSON object.`)
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue
    out[k] = v
  }
  return out
}

function decodeBase64UrlSegment(segment: string, label: string): Record<string, unknown> {
  if (!segment || segment.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new Error(`Invalid JWT ${label} encoding.`)
  }
  let parsed: unknown
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8')
    parsed = JSON.parse(json)
  } catch {
    throw new Error(`Failed to decode JWT ${label} JSON.`)
  }
  return sanitizeJsonRecord(parsed, label)
}

/**
 * Signs a compact JWS JWT (`header.payload.signature`) using pure `node:crypto`.
 * Supports `HS256`, `HS384`, `HS512`, `RS256`, and `ES256` (IEEE P1363 raw 64-byte signature).
 * Always enforces `header.alg = algorithm` (explicitly rejecting `alg: "none"`).
 */
export function signJwtToken(input: SignJwtInput): SignJwtResult {
  const alg = input.algorithm
  if (!VALID_JWT_ALGORITHMS.has(alg)) {
    throw new Error(`Unsupported JWT algorithm: ${String(alg)}`)
  }

  const secret = input.secret
  const hasSecret =
    typeof secret === 'string'
      ? secret.length > 0
      : Buffer.isBuffer(secret) && secret.byteLength > 0
  if (!hasSecret) {
    throw new Error(`JWT signing with ${alg} requires a non-empty secret or PEM private key.`)
  }

  const nowMs = input.nowMs ?? Date.now()
  const nowSec = Math.floor(nowMs / 1000)

  const header: Record<string, unknown> = {
    typ: 'JWT',
    ...(input.header ? sanitizeJsonRecord(input.header, 'header') : {}),
    alg
  }

  const payload: Record<string, unknown> = sanitizeJsonRecord(input.payload || {}, 'payload')

  if (input.iss !== undefined && payload.iss === undefined) payload.iss = input.iss
  if (input.sub !== undefined && payload.sub === undefined) payload.sub = input.sub
  if (input.aud !== undefined && payload.aud === undefined) payload.aud = input.aud

  if (typeof input.iat === 'number' && Number.isFinite(input.iat)) {
    payload.iat = Math.floor(input.iat)
  } else if (input.iat !== false && payload.iat === undefined) {
    payload.iat = nowSec
  }

  if (typeof input.exp === 'number' && Number.isFinite(input.exp)) {
    payload.exp = Math.floor(input.exp)
  } else if (
    typeof input.expiresInSec === 'number' &&
    Number.isFinite(input.expiresInSec) &&
    input.expiresInSec > 0 &&
    payload.exp === undefined
  ) {
    const baseSec =
      typeof payload.iat === 'number' && Number.isFinite(payload.iat) ? payload.iat : nowSec
    payload.exp = Math.floor(baseSec + input.expiresInSec)
  }

  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url')
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signingInput = `${encodedHeader}.${encodedPayload}`

  let signature: string
  if (alg === 'HS256' || alg === 'HS384' || alg === 'HS512') {
    const digest = alg === 'HS256' ? 'sha256' : alg === 'HS384' ? 'sha384' : 'sha512'
    signature = crypto
      .createHmac(digest, secret)
      .update(signingInput, 'utf8')
      .digest('base64url')
  } else if (alg === 'RS256') {
    signature = crypto
      .sign('sha256', Buffer.from(signingInput, 'utf8'), secret)
      .toString('base64url')
  } else {
    // ES256 (RFC 7518 §3.4): raw 64-byte r||s signature via IEEE P1363 encoding
    signature = crypto
      .sign('sha256', Buffer.from(signingInput, 'utf8'), {
        key: secret,
        dsaEncoding: 'ieee-p1363'
      })
      .toString('base64url')
  }

  const expiresAt =
    typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : undefined

  return {
    token: `${signingInput}.${signature}`,
    header,
    payload,
    ...(expiresAt !== undefined ? { expiresAt } : {})
  }
}

/**
 * Safely decodes a JWT without verifying its signature.
 * Strips optional leading `Bearer ` prefix, guards against prototype-polluting keys,
 * and computes `expired` / `expiresAt` (epoch ms) from numeric `payload.exp`.
 */
export function decodeJwtToken(token: string, nowMs = Date.now()): DecodedJwtToken {
  const cleaned = (token || '').trim().replace(/^Bearer\s+/i, '').trim()
  const parts = cleaned.split('.')
  if (parts.length !== 3) {
    throw new Error('Invalid JWT format: expected 3 dot-separated segments.')
  }

  const header = decodeBase64UrlSegment(parts[0], 'header')
  const payload = decodeBase64UrlSegment(parts[1], 'payload')
  if (!/^[A-Za-z0-9_-]*$/.test(parts[2]) || parts[2].length % 4 === 1) {
    throw new Error('Invalid JWT signature encoding.')
  }

  let expiresAt: number | undefined
  let expired = false
  if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
    expiresAt = payload.exp * 1000
    expired = nowMs >= expiresAt
  }

  return {
    header,
    payload,
    expired,
    ...(expiresAt !== undefined ? { expiresAt } : {})
  }
}
