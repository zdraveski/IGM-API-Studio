import type { KeyValueRow } from '../shared/types'

export interface GraphqlDocument {
  endpoint: string
  headers: KeyValueRow[]
  variables: string
  query: string
}

const ENDPOINT_RE = /^#\s*@endpoint\s+(.+)$/i
const HEADER_DIRECTIVE_RE = /^#\s*@header\s+([^:]+):\s*(.*)$/i
const DISABLED_HEADER_DIRECTIVE_RE = /^#\s*@header-disabled\s+([^:]+):\s*(.*)$/i
const VARS_DIRECTIVE_RE = /^#\s*@variables\s+(.+)$/i

export function parseGraphqlDocument(text: string): GraphqlDocument {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  let endpoint = 'http://localhost:4000/graphql'
  const headers: KeyValueRow[] = []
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
      // Keep scanning past normal leading `#` comments so directives below them still parse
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
    variables,
    query: allQueryLines.join('\n').trimEnd()
  }
}

export function serializeGraphqlDocument(doc: GraphqlDocument): string {
  const out: string[] = []
  if (doc.endpoint.trim()) {
    out.push(`# @endpoint ${doc.endpoint.trim()}`)
  }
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
  return {
    endpoint: mine.endpoint !== base.endpoint ? mine.endpoint : outside.endpoint,
    headers: mergeHeadersByKey(base.headers, outside.headers, mine.headers),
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
