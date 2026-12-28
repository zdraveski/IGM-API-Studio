import { decodeBase64Utf8, encodeBase64Utf8 } from '../shared/http-parser'
import type { AuthConfig, KeyValueRow } from '../shared/types'

export interface GraphqlDocument {
  endpoint: string
  headers: KeyValueRow[]
  auth?: AuthConfig
  variables: string
  query: string
}

const ENDPOINT_RE = /^#\s*@endpoint\s+(.+)$/i
const HEADER_DIRECTIVE_RE = /^#\s*@header\s+([^:]+):\s*(.*)$/i
const DISABLED_HEADER_DIRECTIVE_RE = /^#\s*@header-disabled\s+([^:]+):\s*(.*)$/i
const VARS_DIRECTIVE_RE = /^#\s*@variables\s+(.+)$/i
const AUTH_BEARER_RE = /^#\s*@auth\s+bearer(?:\s+(.*))?$/i
const AUTH_BASIC_RE = /^#\s*@auth\s+basic(?:\s+(.*))?$/i
const AUTH_APIKEY_RE = /^#\s*@auth\s+apikey\s+(header|query)\s+(\S+)\s*(.*)$/i
const AUTH_OAUTH2_RE = /^#\s*@auth\s+oauth2\s+(\{.+\})\s*$/i
const AUTH_SIGV4_RE = /^#\s*@auth\s+aws-sigv4\s+(\{.+\})\s*$/i
const AUTH_DIGEST_RE = /^#\s*@auth\s+digest\s+(\{.+\})\s*$/i
const AUTH_OAUTH1_RE = /^#\s*@auth\s+oauth1\s+(\{.+\})\s*$/i
const AUTH_NONE_RE = /^#\s*@auth\s+none\s*$/i

function parseJsonAuthDirective(
  kind: 'oauth2' | 'aws-sigv4' | 'digest' | 'oauth1',
  jsonStr: string
): AuthConfig | null {
  try {
    const p = JSON.parse(jsonStr) as Record<string, unknown>
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null
    if (kind === 'oauth2') {
      const grantType =
        p.grantType === 'refresh_token'
          ? 'refresh_token'
          : p.grantType === 'authorization_code'
            ? 'authorization_code'
            : p.grantType === 'device_code'
              ? 'device_code'
              : 'client_credentials'
      return {
        type: 'oauth2',
        tokenUrl: String(p.tokenUrl || ''),
        ...(p.authUrl ? { authUrl: String(p.authUrl) } : {}),
        ...(p.deviceAuthUrl ? { deviceAuthUrl: String(p.deviceAuthUrl) } : {}),
        ...(p.redirectUri ? { redirectUri: String(p.redirectUri) } : {}),
        grantType,
        clientId: String(p.clientId || ''),
        clientSecret: String(p.clientSecret || ''),
        ...(p.refreshToken ? { refreshToken: String(p.refreshToken) } : {}),
        ...(p.scope ? { scope: String(p.scope) } : {}),
        ...(p.audience ? { audience: String(p.audience) } : {})
      }
    }
    if (kind === 'aws-sigv4') {
      return {
        type: 'aws-sigv4',
        accessKeyId: String(p.accessKeyId || ''),
        secretAccessKey: String(p.secretAccessKey || ''),
        ...(p.sessionToken ? { sessionToken: String(p.sessionToken) } : {}),
        region: String(p.region || ''),
        service: String(p.service || ''),
        ...(p.unsignedPayload === true ? { unsignedPayload: true } : {})
      }
    }
    if (kind === 'digest') {
      const alg = p.algorithm === 'SHA-256' ? 'SHA-256' : p.algorithm === 'MD5' ? 'MD5' : undefined
      return {
        type: 'digest',
        username: String(p.username || ''),
        password: String(p.password || ''),
        ...(alg ? { algorithm: alg } : {})
      }
    }
    const sigMethod =
      p.signatureMethod === 'HMAC-SHA256'
        ? 'HMAC-SHA256'
        : p.signatureMethod === 'HMAC-SHA1'
          ? 'HMAC-SHA1'
          : undefined
    return {
      type: 'oauth1',
      consumerKey: String(p.consumerKey || ''),
      consumerSecret: String(p.consumerSecret || ''),
      ...(p.token ? { token: String(p.token) } : {}),
      ...(p.tokenSecret ? { tokenSecret: String(p.tokenSecret) } : {}),
      ...(sigMethod ? { signatureMethod: sigMethod } : {})
    }
  } catch {
    return null
  }
}

export function parseGraphqlDocument(text: string): GraphqlDocument {
  const lines = text.replace(/^\uFEFF+/, '').replace(/\r\n?/g, '\n').split('\n')
  let endpoint = 'http://localhost:4000/graphql'
  const headers: KeyValueRow[] = []
  let auth: AuthConfig = { type: 'none' }
  let variables = '{}'
  const leadingComments: string[] = []
  const queryLines: string[] = []
  let inHeaderMeta = true
  let sawHeaderDirective = false

  for (const line of lines) {
    if (inHeaderMeta) {
      const trimmed = line.trim()
      const ep = trimmed.match(ENDPOINT_RE)
      if (ep) {
        endpoint = ep[1].trim()
        sawHeaderDirective = true
        continue
      }
      const ab = trimmed.match(AUTH_BEARER_RE)
      if (ab) {
        auth = { type: 'bearer', token: (ab[1] || '').trim() }
        sawHeaderDirective = true
        continue
      }
      const abas = trimmed.match(AUTH_BASIC_RE)
      if (abas) {
        const raw = (abas[1] || '').trim()
        if (!raw) {
          auth = { type: 'basic', username: '', password: '' }
        } else if (raw.includes(':')) {
          const sep = raw.indexOf(':')
          auth = { type: 'basic', username: raw.slice(0, sep), password: raw.slice(sep + 1) }
        } else {
          try {
            const dec = decodeBase64Utf8(raw)
            const sep = dec.indexOf(':')
            auth = {
              type: 'basic',
              username: sep >= 0 ? dec.slice(0, sep) : dec,
              password: sep >= 0 ? dec.slice(sep + 1) : ''
            }
          } catch {
            auth = { type: 'basic', username: raw, password: '' }
          }
        }
        sawHeaderDirective = true
        continue
      }
      const aak = trimmed.match(AUTH_APIKEY_RE)
      if (aak) {
        auth = {
          type: 'apikey',
          in: aak[1].toLowerCase() === 'query' ? 'query' : 'header',
          key: aak[2].trim(),
          value: (aak[3] || '').trim()
        }
        sawHeaderDirective = true
        continue
      }
      const aoa2 = trimmed.match(AUTH_OAUTH2_RE)
      if (aoa2) {
        const parsed = parseJsonAuthDirective('oauth2', aoa2[1])
        if (parsed) auth = parsed
        sawHeaderDirective = true
        continue
      }
      const asig = trimmed.match(AUTH_SIGV4_RE)
      if (asig) {
        const parsed = parseJsonAuthDirective('aws-sigv4', asig[1])
        if (parsed) auth = parsed
        sawHeaderDirective = true
        continue
      }
      const adig = trimmed.match(AUTH_DIGEST_RE)
      if (adig) {
        const parsed = parseJsonAuthDirective('digest', adig[1])
        if (parsed) auth = parsed
        sawHeaderDirective = true
        continue
      }
      const aoa1 = trimmed.match(AUTH_OAUTH1_RE)
      if (aoa1) {
        const parsed = parseJsonAuthDirective('oauth1', aoa1[1])
        if (parsed) auth = parsed
        sawHeaderDirective = true
        continue
      }
      if (AUTH_NONE_RE.test(trimmed)) {
        auth = { type: 'none' }
        sawHeaderDirective = true
        continue
      }
      const hdr = trimmed.match(HEADER_DIRECTIVE_RE)
      if (hdr) {
        headers.push({ key: hdr[1].trim(), value: hdr[2].trim(), enabled: true })
        sawHeaderDirective = true
        continue
      }
      const disHdr = trimmed.match(DISABLED_HEADER_DIRECTIVE_RE)
      if (disHdr) {
        headers.push({ key: disHdr[1].trim(), value: disHdr[2].trim(), enabled: false })
        sawHeaderDirective = true
        continue
      }
      const vMatch = trimmed.match(VARS_DIRECTIVE_RE)
      if (vMatch) {
        const rawVars = vMatch[1].trim()
        try {
          variables = JSON.stringify(JSON.parse(rawVars), null, 2)
        } catch {
          variables = rawVars
        }
        sawHeaderDirective = true
        continue
      }
      if (trimmed === '' && queryLines.length === 0) {
        if (sawHeaderDirective) inHeaderMeta = false
        continue
      }
      if (trimmed.startsWith('#')) {
        leadingComments.push(line)
        continue
      }
      inHeaderMeta = false
    }
    queryLines.push(line)
  }

  const allQueryLines =
    leadingComments.length > 0 ? [...leadingComments, ...queryLines] : queryLines

  return {
    endpoint,
    headers,
    ...(auth.type !== 'none' ? { auth } : {}),
    variables,
    query: allQueryLines.join('\n').trimEnd()
  }
}

function serializeAuthDirective(auth?: AuthConfig): string {
  if (!auth || auth.type === 'none' || auth.type === 'inherit') return ''
  if (auth.type === 'bearer') {
    return auth.token.trim() ? `# @auth bearer ${auth.token.trim()}` : '# @auth bearer'
  }
  if (auth.type === 'basic') {
    if (!auth.username && !auth.password) return '# @auth basic'
    if (auth.username.includes('{{') || auth.password.includes('{{')) {
      return `# @auth basic ${auth.username}:${auth.password}`
    }
    return `# @auth basic ${encodeBase64Utf8(`${auth.username}:${auth.password}`)}`
  }
  if (auth.type === 'apikey' && auth.key.trim()) {
    return `# @auth apikey ${auth.in} ${auth.key.trim()} ${auth.value}`.trimEnd()
  }
  if (auth.type === 'oauth2') {
    const clean: Record<string, string> = {
      tokenUrl: auth.tokenUrl,
      grantType: auth.grantType,
      clientId: auth.clientId,
      clientSecret: auth.clientSecret
    }
    if (auth.authUrl) clean.authUrl = auth.authUrl
    if (auth.deviceAuthUrl) clean.deviceAuthUrl = auth.deviceAuthUrl
    if (auth.redirectUri) clean.redirectUri = auth.redirectUri
    if (auth.refreshToken) clean.refreshToken = auth.refreshToken
    if (auth.scope) clean.scope = auth.scope
    if (auth.audience) clean.audience = auth.audience
    return `# @auth oauth2 ${JSON.stringify(clean)}`
  }
  if (auth.type === 'aws-sigv4') {
    const clean: Record<string, string | boolean> = {
      accessKeyId: auth.accessKeyId,
      secretAccessKey: auth.secretAccessKey,
      region: auth.region,
      service: auth.service
    }
    if (auth.sessionToken) clean.sessionToken = auth.sessionToken
    if (auth.unsignedPayload) clean.unsignedPayload = true
    return `# @auth aws-sigv4 ${JSON.stringify(clean)}`
  }
  if (auth.type === 'digest') {
    const clean: Record<string, string> = {
      username: auth.username,
      password: auth.password
    }
    if (auth.algorithm) clean.algorithm = auth.algorithm
    return `# @auth digest ${JSON.stringify(clean)}`
  }
  if (auth.type === 'oauth1') {
    const clean: Record<string, string> = {
      consumerKey: auth.consumerKey,
      consumerSecret: auth.consumerSecret
    }
    if (auth.token) clean.token = auth.token
    if (auth.tokenSecret) clean.tokenSecret = auth.tokenSecret
    if (auth.signatureMethod) clean.signatureMethod = auth.signatureMethod
    return `# @auth oauth1 ${JSON.stringify(clean)}`
  }
  return ''
}

const GQL_SDL_PREV_TOKENS = new Set([
  '@',
  '$',
  ':',
  'on',
  'type',
  'interface',
  'input',
  'enum',
  'union',
  'scalar',
  'fragment'
])

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return isIdentStart(ch) || (c >= 48 && c <= 57)
}

function skipGqlWsAndComments(src: string, start: number): number {
  let i = start
  while (i < src.length) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ',' || ch === '\uFEFF') {
      i += 1
      continue
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    break
  }
  return i
}

function skipGqlString(src: string, start: number): number {
  if (src.startsWith('"""', start)) {
    let i = start + 3
    while (i < src.length) {
      if (src[i] === '\\' && src.startsWith('"""', i + 1)) {
        i += 4
        continue
      }
      if (src.startsWith('"""', i)) return i + 3
      i += 1
    }
    return src.length
  }
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '"' || ch === '\n' || ch === '\r') return ch === '"' ? i + 1 : i
    i += 1
  }
  return src.length
}

/**
 * Extracts top-level named GraphQL operations (`query`, `mutation`, `subscription`)
 * for multi-operation selection in GraphQL Studio.
 */
export function listGraphqlOperations(
  query: string
): { name: string; kind: 'query' | 'mutation' | 'subscription' }[] {
  const ops: { name: string; kind: 'query' | 'mutation' | 'subscription' }[] = []
  const seen = new Set<string>()
  const src = query || ''
  let i = 0
  let braceDepth = 0
  let parenDepth = 0
  let prevToken = ''

  while (i < src.length) {
    i = skipGqlWsAndComments(src, i)
    if (i >= src.length) break
    const ch = src[i]
    if (ch === '"') {
      i = skipGqlString(src, i)
      prevToken = '""'
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      prevToken = '{'
      i += 1
      continue
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      prevToken = '}'
      i += 1
      continue
    }
    if (ch === '(') {
      parenDepth += 1
      prevToken = '('
      i += 1
      continue
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      prevToken = ')'
      i += 1
      continue
    }
    if (isIdentStart(ch)) {
      let end = i + 1
      while (end < src.length && isIdentPart(src[end])) end += 1
      const ident = src.slice(i, end)
      i = end
      if (
        braceDepth === 0 &&
        parenDepth === 0 &&
        !GQL_SDL_PREV_TOKENS.has(prevToken) &&
        (ident === 'query' || ident === 'mutation' || ident === 'subscription')
      ) {
        const np = skipGqlWsAndComments(src, i)
        if (np < src.length && isIdentStart(src[np])) {
          let nEnd = np + 1
          while (nEnd < src.length && isIdentPart(src[nEnd])) nEnd += 1
          const opName = src.slice(np, nEnd)
          const after = skipGqlWsAndComments(src, nEnd)
          const nextCh = src[after]
          if (nextCh === '{' || nextCh === '(' || nextCh === '@') {
            const key = `${ident}:${opName}`
            if (!seen.has(key)) {
              seen.add(key)
              ops.push({ name: opName, kind: ident })
            }
            i = nEnd
            prevToken = opName
            continue
          }
        }
      }
      prevToken = ident
      continue
    }
    prevToken = ch
    i += 1
  }
  return ops
}

export function serializeGraphqlDocument(doc: GraphqlDocument): string {
  const out: string[] = []
  if (doc.endpoint.trim()) {
    out.push(`# @endpoint ${doc.endpoint.trim()}`)
  }
  const authLine = serializeAuthDirective(doc.auth)
  if (authLine) out.push(authLine)
  for (const h of doc.headers) {
    if (!h.key.trim()) continue
    if (h.enabled) out.push(`# @header ${h.key.trim()}: ${h.value}`)
    else out.push(`# @header-disabled ${h.key.trim()}: ${h.value}`)
  }
  const trimmedVars = (doc.variables || '').trim()
  if (trimmedVars) {
    let isEmptyObj = false
    try {
      const parsed = JSON.parse(trimmedVars)
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        Object.keys(parsed as Record<string, unknown>).length === 0
      ) {
        isEmptyObj = true
      } else {
        out.push(`# @variables ${JSON.stringify(parsed)}`)
      }
    } catch {
      if (trimmedVars !== '{}') {
        out.push(`# @variables ${trimmedVars.replace(/\r?\n/g, ' ')}`)
      }
    }
    if (isEmptyObj) {
      // Omit redundant empty {}
    }
  }
  if (out.length > 0) out.push('')
  out.push(doc.query.replace(/\r\n?/g, '\n').trimEnd())
  return out.join('\n') + '\n'
}

function canonicalJsonValue(val: unknown): unknown {
  if (val === null || typeof val !== 'object') return val
  if (Array.isArray(val)) return val.map(canonicalJsonValue)
  const rec = val as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(rec).sort()) {
    sorted[k] = canonicalJsonValue(rec[k])
  }
  return sorted
}

function canonicalJson(raw: string): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) return '{}'
  try {
    return JSON.stringify(canonicalJsonValue(JSON.parse(trimmed)))
  } catch {
    return trimmed
  }
}

function indexHeaderOccurrences(rows: KeyValueRow[]): {
  entries: { id: string; row: KeyValueRow }[]
  map: Map<string, KeyValueRow>
} {
  const counts = new Map<string, number>()
  const entries: { id: string; row: KeyValueRow }[] = []
  const map = new Map<string, KeyValueRow>()
  for (const row of rows) {
    const low = row.key.toLowerCase()
    const occ = counts.get(low) ?? 0
    counts.set(low, occ + 1)
    const id = `${low}#${occ}`
    entries.push({ id, row })
    map.set(id, row)
  }
  return { entries, map }
}

function mergeHeadersByKey(
  base: KeyValueRow[],
  outside: KeyValueRow[],
  mine: KeyValueRow[]
): KeyValueRow[] {
  const bStr = JSON.stringify(base)
  const oStr = JSON.stringify(outside)
  const mStr = JSON.stringify(mine)
  if (mStr === bStr) return outside
  if (oStr === bStr) return mine

  const bIdx = indexHeaderOccurrences(base)
  const oIdx = indexHeaderOccurrences(outside)
  const mIdx = indexHeaderOccurrences(mine)
  const merged: KeyValueRow[] = []
  const seen = new Set<string>()
  for (const { id, row: oh } of oIdx.entries) {
    seen.add(id)
    const bh = bIdx.map.get(id)
    const mh = mIdx.map.get(id)
    if (!mh) {
      if (!bh) merged.push(oh)
    } else if (!bh) {
      // Concurrent add of same header key: local wins (consistent with endpoint/auth/query/vars)
      merged.push(mh)
    } else if (JSON.stringify(mh) !== JSON.stringify(bh)) {
      merged.push(mh)
    } else {
      merged.push(oh)
    }
  }
  for (const { id, row: mh } of mIdx.entries) {
    if (seen.has(id) || oIdx.map.has(id)) continue
    const bh = bIdx.map.get(id)
    if (!bh || JSON.stringify(mh) !== JSON.stringify(bh)) {
      merged.push(mh)
    }
  }
  return merged
}

export function mergeGraphqlDocuments(
  base: GraphqlDocument,
  outside: GraphqlDocument,
  mine: GraphqlDocument
): GraphqlDocument {
  const baseText = serializeGraphqlDocument(base)
  const outText = serializeGraphqlDocument(outside)
  const myText = serializeGraphqlDocument(mine)
  if (myText === baseText) return outside
  if (outText === baseText) return mine
  const baseAuth = serializeAuthDirective(base.auth)
  const mineAuth = serializeAuthDirective(mine.auth)
  const resolvedAuth = mineAuth !== baseAuth ? mine.auth : outside.auth
  return {
    endpoint: mine.endpoint !== base.endpoint ? mine.endpoint : outside.endpoint,
    headers: mergeHeadersByKey(base.headers, outside.headers, mine.headers),
    ...(resolvedAuth && resolvedAuth.type !== 'none' ? { auth: resolvedAuth } : {}),
    variables:
      canonicalJson(mine.variables) !== canonicalJson(base.variables)
        ? mine.variables
        : outside.variables,
    query: mine.query !== base.query ? mine.query : outside.query
  }
}

export function startGraphqlEditorSession() {
  const docApi = orca.document
  if (!docApi) {
    throw new Error('GraphQL Studio must run inside an Orca custom editor frame.')
  }
  return docApi.session<GraphqlDocument>({
    decode: (content) =>
      parseGraphqlDocument(content.kind === 'text' ? content.text : ''),
    encode: (doc) => ({ kind: 'text', text: serializeGraphqlDocument(doc) }),
    merge: mergeGraphqlDocuments,
    debounceMs: 200
  })
}
