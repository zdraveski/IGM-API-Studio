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
const AUTH_BEARER_RE = /^#\s*@auth\s+bearer\s+(.+)$/i
const AUTH_BASIC_RE = /^#\s*@auth\s+basic\s+(.+)$/i
const AUTH_APIKEY_RE = /^#\s*@auth\s+apikey\s+(header|query)\s+(\S+)\s*(.*)$/i

export function parseGraphqlDocument(text: string): GraphqlDocument {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  let endpoint = 'http://localhost:4000/graphql'
  const headers: KeyValueRow[] = []
  let auth: AuthConfig = { type: 'none' }
  let variables = '{}'
  const leadingComments: string[] = []
  const queryLines: string[] = []
  let inHeaderMeta = true

  for (const line of lines) {
    if (inHeaderMeta) {
      const trimmed = line.trim()
      const ep = trimmed.match(ENDPOINT_RE)
      if (ep) {
        endpoint = ep[1].trim()
        continue
      }
      const ab = trimmed.match(AUTH_BEARER_RE)
      if (ab) {
        auth = { type: 'bearer', token: ab[1].trim() }
        continue
      }
      const abas = trimmed.match(AUTH_BASIC_RE)
      if (abas) {
        const raw = abas[1].trim()
        if (raw.includes(':')) {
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
        continue
      }
      const hdr = trimmed.match(HEADER_DIRECTIVE_RE)
      if (hdr) {
        headers.push({ key: hdr[1].trim(), value: hdr[2].trim(), enabled: true })
        continue
      }
      const disHdr = trimmed.match(DISABLED_HEADER_DIRECTIVE_RE)
      if (disHdr) {
        headers.push({ key: disHdr[1].trim(), value: disHdr[2].trim(), enabled: false })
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
        continue
      }
      if (trimmed === '' && queryLines.length === 0) {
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
  if (!auth || auth.type === 'none') return ''
  if (auth.type === 'bearer' && auth.token.trim()) {
    return `# @auth bearer ${auth.token.trim()}`
  }
  if (auth.type === 'basic' && (auth.username || auth.password)) {
    if (auth.username.includes('{{') || auth.password.includes('{{')) {
      return `# @auth basic ${auth.username}:${auth.password}`
    }
    return `# @auth basic ${encodeBase64Utf8(`${auth.username}:${auth.password}`)}`
  }
  if (auth.type === 'apikey' && auth.key.trim()) {
    return `# @auth apikey ${auth.in} ${auth.key.trim()} ${auth.value}`.trimEnd()
  }
  return ''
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
  out.push(doc.query.replace(/\r\n/g, '\n').trimEnd())
  return out.join('\n') + '\n'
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

  const bMap = new Map(base.map((h) => [h.key.toLowerCase(), h]))
  const oMap = new Map(outside.map((h) => [h.key.toLowerCase(), h]))
  const mMap = new Map(mine.map((h) => [h.key.toLowerCase(), h]))
  const merged: KeyValueRow[] = []
  const seen = new Set<string>()
  for (const oh of outside) {
    const k = oh.key.toLowerCase()
    seen.add(k)
    const bh = bMap.get(k)
    const mh = mMap.get(k)
    if (!mh) {
      if (!bh) merged.push(oh)
    } else if (bh && JSON.stringify(mh) !== JSON.stringify(bh)) {
      merged.push(mh)
    } else {
      merged.push(oh)
    }
  }
  for (const mh of mine) {
    const k = mh.key.toLowerCase()
    if (!seen.has(k) && !oMap.has(k) && !bMap.has(k)) {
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
    variables: mine.variables !== base.variables ? mine.variables : outside.variables,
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
