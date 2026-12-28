import {
  createEmptyRequest,
  mergeHttpDocuments,
  parseExpectRule,
  parseHttpDocument,
  serializeHttpDocument
} from '../shared/http-parser'
import type { CaptureRule, ExpectRule, HttpDocument, HttpRequestBlock } from '../shared/types'

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const UNSAFE_EXPECT_STRING_RE = /[\r\n\t"'\x00-\x1f\x7f]/
const MAX_EXPECT_LITERAL_LEN = 200

/**
 * Safely builds a `# @set <var> = <jsonPath>` capture rule from an untrusted JSON Tree node,
 * stripping CR/LF/control bytes as defense-in-depth.
 */
export function buildCaptureRuleFromJsonPath(
  jsonPath: string,
  suggestedVar: string
): CaptureRule | null {
  const cleanPath = String(jsonPath ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .trim()
  if (!cleanPath) return null

  const cleanVarRaw = String(suggestedVar ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const cleanVar = !cleanVarRaw
    ? 'value'
    : /^[A-Za-z_]/.test(cleanVarRaw)
      ? cleanVarRaw
      : `v_${cleanVarRaw}`

  return {
    raw: `${cleanVar} = ${cleanPath}`,
    varName: cleanVar,
    jsonPath: cleanPath
  }
}

/**
 * Safely builds a `# @expect json <path> ...` assertion from an untrusted JSON leaf value.
 * Falls back to `json <path> exists` whenever a string contains CR/LF/tab/quotes/control chars
 * or exceeds 200 characters so generated assertions always round-trip cleanly and never bloat `.http`.
 */
export function buildExpectRuleFromJsonLeaf(
  jsonPath: string,
  sampleValue: unknown
): ExpectRule | null {
  const cleanPath = String(jsonPath ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .trim()
  if (!cleanPath) return null

  let ruleRaw: string
  if (
    sampleValue === null ||
    sampleValue === undefined ||
    typeof sampleValue === 'object'
  ) {
    ruleRaw = `json ${cleanPath} exists`
  } else if (typeof sampleValue === 'string') {
    if (
      sampleValue.length > MAX_EXPECT_LITERAL_LEN ||
      UNSAFE_EXPECT_STRING_RE.test(sampleValue)
    ) {
      ruleRaw = `json ${cleanPath} exists`
    } else if (sampleValue === '' || /\s/.test(sampleValue)) {
      ruleRaw = `json ${cleanPath} == "${sampleValue}"`
    } else {
      ruleRaw = `json ${cleanPath} == ${sampleValue}`
    }
  } else if (typeof sampleValue === 'number' && !Number.isFinite(sampleValue)) {
    ruleRaw = `json ${cleanPath} exists`
  } else {
    ruleRaw = `json ${cleanPath} == ${String(sampleValue)}`
  }

  return parseExpectRule(ruleRaw)
}

/**
 * Safely validates an untrusted URL from a JSON response and builds a new `GET` request block.
 * Rejects non-HTTP(S) schemes, whitespace, and C0/DEL control bytes.
 */
export function buildGetRequestFromUrl(
  rawUrl: string,
  nextIndex: number
): HttpRequestBlock | null {
  if (
    typeof rawUrl !== 'string' ||
    !rawUrl ||
    CONTROL_CHARS_RE.test(rawUrl) ||
    /\s/.test(rawUrl)
  ) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  const rawName =
    parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : parsed.host
  const cleanName =
    rawName.replace(/[\x00-\x1f\x7f]+/g, '').trim().slice(0, 48) ||
    parsed.host.replace(/[\x00-\x1f\x7f]+/g, '').slice(0, 48) ||
    `Request ${nextIndex}`
  return {
    ...createEmptyRequest(nextIndex),
    name: cleanName,
    method: 'GET',
    url: rawUrl
  }
}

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
