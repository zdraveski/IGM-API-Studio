import {
  mergeHttpDocuments,
  parseHttpDocument,
  serializeHttpDocument
} from '../shared/http-parser'
import type { HttpDocument } from '../shared/types'

/**
 * Syncs a `.http` / `.rest` document with Orca via `orca.document.session`,
 * preserving external writes (for example from coding agents) with 3-way block merge.
 */
export function startHttpEditorSession() {
  const docApi = orca.document
  if (!docApi) {
    throw new Error('API Studio editor must run inside an Orca custom editor frame.')
  }
  return docApi.session<HttpDocument>({
    decode: (content) =>
      parseHttpDocument(content.kind === 'text' ? content.text : ''),
    encode: (doc) => ({
      kind: 'text',
      text: serializeHttpDocument(doc)
    }),
    merge: (base, outside, mine) => mergeHttpDocuments(base, outside, mine),
    debounceMs: 200
  })
}
