import type { KeyValueRow } from '../shared/types'

export interface GraphqlDocument {
  endpoint: string
  headers: KeyValueRow[]
  query: string
}

const ENDPOINT_RE = /^#\s*@endpoint\s+(.+)$/i
const HEADER_DIRECTIVE_RE = /^#\s*@header\s+([^:]+):\s*(.*)$/i

export function parseGraphqlDocument(text: string): GraphqlDocument {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let endpoint = 'http://localhost:4000/graphql'
  const headers: KeyValueRow[] = []
  const queryLines: string[] = []
  let inHeaderMeta = true

  for (const line of lines) {
    if (inHeaderMeta) {
      const ep = line.trim().match(ENDPOINT_RE)
      if (ep) {
        endpoint = ep[1].trim()
        continue
      }
      const hdr = line.trim().match(HEADER_DIRECTIVE_RE)
      if (hdr) {
        headers.push({ key: hdr[1].trim(), value: hdr[2].trim(), enabled: true })
        continue
      }
      if (line.trim() === '' && queryLines.length === 0) {
        continue
      }
      inHeaderMeta = false
    }
    queryLines.push(line)
  }

  return {
    endpoint,
    headers,
    query: queryLines.join('\n').trimEnd()
  }
}

export function serializeGraphqlDocument(doc: GraphqlDocument): string {
  const out: string[] = []
  if (doc.endpoint.trim()) {
    out.push(`# @endpoint ${doc.endpoint.trim()}`)
  }
  for (const h of doc.headers) {
    if (h.enabled && h.key.trim()) {
      out.push(`# @header ${h.key.trim()}: ${h.value}`)
    }
  }
  if (out.length > 0) out.push('')
  out.push(doc.query.replace(/\r\n/g, '\n').trimEnd())
  return out.join('\n') + '\n'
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
    headers:
      JSON.stringify(mine.headers) !== JSON.stringify(base.headers)
        ? mine.headers
        : outside.headers,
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
