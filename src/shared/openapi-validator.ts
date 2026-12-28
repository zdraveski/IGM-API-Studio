import {
  buildUrlWithParams,
  parseQueryParams,
  serializeHttpDocument
} from './http-parser'
import { importOpenApiSpec } from './importers'
import { parseSimpleYaml } from './yaml-parser'
import type {
  DiscoveredRoute,
  HttpDocument,
  HttpMethod,
  HttpRequestBlock,
  KeyValueRow
} from './types'

export interface SchemaValidationIssue {
  path: string
  keyword: string
  message: string
  expected?: string
  actual?: string
}

export interface OpenApiValidationResult {
  matched: boolean
  operationLabel?: string
  valid: boolean
  issues: SchemaValidationIssue[]
  summary: string
}

export type OpenApiValidationReport = OpenApiValidationResult

export interface OpenApiSyncDiff {
  added: number
  updated: number
  preserved: number
  doc: HttpDocument
  httpText: string
  addedNames?: string[]
  updatedNames?: string[]
  orphanedNames?: string[]
}

const VALID_HTTP_METHODS = new Set<string>([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options'
])

const MAX_SCHEMA_DEPTH = 16
const MAX_VALIDATION_ISSUES = 100
const MAX_ARRAY_VALIDATE_ITEMS = 500
const MAX_PATTERN_LENGTH = 200
const MAX_PATTERN_INPUT_LENGTH = 4096
const MAX_QUANTIFIER_BOUND = 1000
const MAX_UNBOUNDED_QUANTIFIERS = 6

const PARAM_SEG_RE =
  /^(?:\{\{[^}]+\}\}|\{[^}]+\}|:[A-Za-z_][A-Za-z0-9_-]*|\[\[\.\.\.[^\]]+\]\]|\[\.\.\.[^\]]+\]|\[[^\]]+\]|<[^>]+>)$/

const EMAIL_RE = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/i
const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/

function stripQueryAndHash(url: string): string {
  const safe = typeof url === 'string' ? url : String(url ?? '')
  const cut = safe.search(/[?#]/)
  return cut === -1 ? safe.trim() : safe.slice(0, cut).trim()
}

function extractUrlPrefixAndPathname(rawUrl: string): { prefix: string; pathname: string } {
  const clean = stripQueryAndHash(rawUrl)
  if (!clean) return { prefix: '', pathname: '/' }

  const schemeMatch = clean.match(/^https?:\/\//i)
  if (schemeMatch) {
    const slashIdx = clean.indexOf('/', schemeMatch[0].length)
    if (slashIdx === -1) return { prefix: clean, pathname: '/' }
    return { prefix: clean.slice(0, slashIdx), pathname: clean.slice(slashIdx) || '/' }
  }

  if (clean.startsWith('{{')) {
    let nest = 1
    let idx = 2
    while (idx < clean.length && nest > 0) {
      if (clean[idx] === '{' && clean[idx + 1] === '{') {
        nest += 1
        idx += 2
      } else if (clean[idx] === '}' && clean[idx + 1] === '}') {
        nest -= 1
        idx += 2
      } else {
        idx += 1
      }
    }
    const prefix = clean.slice(0, idx)
    const rest = clean.slice(idx)
    if (!rest) return { prefix, pathname: '/' }
    return { prefix, pathname: rest.startsWith('/') ? rest : `/${rest}` }
  }

  if (clean.startsWith('/')) {
    return { prefix: '', pathname: clean }
  }

  const slashIdx = clean.indexOf('/')
  if (slashIdx === -1) return { prefix: clean, pathname: '/' }
  return { prefix: clean.slice(0, slashIdx), pathname: clean.slice(slashIdx) || '/' }
}

function splitPathSegments(pathname: string): string[] {
  return pathname
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function stripBasePathPrefix(pathname: string, basePath: string): string {
  if (!basePath || basePath === '/') return pathname
  const normBase = `/${splitPathSegments(basePath).join('/')}`
  const normPath = `/${splitPathSegments(pathname).join('/')}`
  if (normPath === normBase) return '/'
  if (normPath.startsWith(`${normBase}/`)) {
    return normPath.slice(normBase.length) || '/'
  }
  return pathname
}

function normalizePathForSync(pathname: string): string {
  const segs = splitPathSegments(pathname)
  if (segs.length === 0) return '/'
  return (
    '/' +
    segs
      .map((seg) => {
        if (PARAM_SEG_RE.test(seg)) return '{*}'
        return seg
          .replace(/\{\{[^}]+\}\}/g, '{*}')
          .replace(/\{[^}]+\}/g, '{*}')
          .toLowerCase()
      })
      .join('/')
  )
}

function pathMatchesNormalizedTemplate(actualPathname: string, templatePathname: string): number {
  const actualSegs = splitPathSegments(actualPathname)
  const tplSegs = splitPathSegments(templatePathname)
  if (actualSegs.length !== tplSegs.length) return -1
  let score = 0
  for (let i = 0; i < tplSegs.length; i++) {
    const t = tplSegs[i]
    const a = actualSegs[i]
    if (PARAM_SEG_RE.test(t) || t === '{*}') {
      score += 1
    } else if (t.toLowerCase() === a.toLowerCase()) {
      score += 10
    } else {
      return -1
    }
  }
  return score
}

function cloneRequest(req: HttpRequestBlock): HttpRequestBlock {
  return {
    ...req,
    headers: req.headers.map((h) => ({ ...h })),
    ...(req.pathParams ? { pathParams: req.pathParams.map((p) => ({ ...p })) } : {}),
    ...(req.formFields ? { formFields: req.formFields.map((f) => ({ ...f })) } : {}),
    auth: { ...req.auth },
    expects: req.expects.map((e) => ({ ...e })),
    ...(req.captures ? { captures: req.captures.map((c) => ({ ...c })) } : {}),
    comments: [...req.comments]
  }
}

function mergeRequestHeaders(
  existingHeaders: KeyValueRow[],
  incomingHeaders: KeyValueRow[]
): { headers: KeyValueRow[]; changed: boolean } {
  const next = existingHeaders.map((h) => ({ ...h }))
  const seenLower = new Set(
    existingHeaders.map((h) => h.key.trim().toLowerCase()).filter(Boolean)
  )
  let changed = false
  for (const hdr of incomingHeaders) {
    const key = hdr.key.trim()
    const lower = key.toLowerCase()
    if (!key || !hdr.enabled || seenLower.has(lower)) continue
    seenLower.add(lower)
    next.push({ key, value: hdr.value, enabled: true })
    changed = true
  }
  return { headers: next, changed }
}

function mergeRequestUrl(
  existingUrl: string,
  incomingUrl: string,
  specBasePath: string
): { url: string; changed: boolean } {
  const exParsed = parseQueryParams(existingUrl)
  const inParsed = parseQueryParams(incomingUrl)

  const exParts = extractUrlPrefixAndPathname(exParsed.baseUrl)
  const inParts = extractUrlPrefixAndPathname(inParsed.baseUrl)

  let nextBaseUrl: string
  if (!exParsed.baseUrl.trim()) {
    nextBaseUrl = inParsed.baseUrl
  } else if (exParts.prefix === '{{baseUrl}}') {
    nextBaseUrl = `${exParts.prefix}${inParts.pathname}`
  } else if (exParts.prefix && specBasePath && specBasePath !== '/') {
    const normExPath = `/${splitPathSegments(exParts.pathname).join('/')}`
    const normBase = `/${splitPathSegments(specBasePath).join('/')}`
    const hasSpecBase =
      normExPath === normBase || normExPath.startsWith(`${normBase}/`)
    const combinedPath = hasSpecBase
      ? `${normBase}${inParts.pathname === '/' ? '' : inParts.pathname}`
      : inParts.pathname
    nextBaseUrl = `${exParts.prefix}${combinedPath}`
  } else {
    nextBaseUrl = `${exParts.prefix}${inParts.pathname}`
  }

  // Merge query params: preserve existing values/enabled flags, append newly discovered params
  const mergedParams: KeyValueRow[] = exParsed.params.map((p) => ({ ...p }))
  const existingParamKeys = new Set(
    exParsed.params.map((p) => p.key.trim().toLowerCase()).filter(Boolean)
  )
  for (const p of inParsed.params) {
    const k = p.key.trim()
    const lower = k.toLowerCase()
    if (!k || !p.enabled || existingParamKeys.has(lower)) continue
    existingParamKeys.add(lower)
    mergedParams.push({ key: k, value: p.value, enabled: true })
  }

  const nextUrl = buildUrlWithParams(nextBaseUrl, mergedParams, exParsed.hash)
  return { url: nextUrl, changed: nextUrl !== existingUrl }
}

/**
 * Performs a non-destructive 2-way sync of an OpenAPI 3.x / Swagger 2.0 specification
 * into an existing `.http` document. Matches endpoints by `(method, normalizedPath)`,
 * updates URLs/base headers, preserves manual assertions/captures/scripts/flow/auth/comments,
 * retains orphaned requests untouched, and appends newly discovered endpoints.
 */
export function syncOpenApiIntoHttpDoc(
  existingDoc: HttpDocument,
  specText: string
): OpenApiSyncDiff {
  const incomingDoc = importOpenApiSpec(specText)

  const incomingBaseVar = incomingDoc.variables.find(
    (v) => v.enabled && v.key.trim() === 'baseUrl'
  )
  let specBasePath = ''
  if (incomingBaseVar?.value) {
    try {
      const parsed = new URL(incomingBaseVar.value)
      specBasePath = parsed.pathname.replace(/\/+$/, '')
    } catch {
      specBasePath = ''
    }
  }

  const existingBaseVar = existingDoc.variables.find(
    (v) => v.enabled && v.key.trim() === 'baseUrl'
  )
  let existingBasePath = ''
  if (existingBaseVar?.value) {
    try {
      const parsed = new URL(existingBaseVar.value)
      existingBasePath = parsed.pathname.replace(/\/+$/, '')
    } catch {
      existingBasePath = ''
    }
  }

  const getSyncPath = (url: string): string => {
    const { prefix, pathname } = extractUrlPrefixAndPathname(url)
    if (prefix === '{{baseUrl}}') {
      return pathname
    }
    if (specBasePath && specBasePath !== '/') {
      const stripped = stripBasePathPrefix(pathname, specBasePath)
      if (stripped !== pathname) return stripped
    }
    if (existingBasePath && existingBasePath !== '/') {
      const stripped = stripBasePathPrefix(pathname, existingBasePath)
      if (stripped !== pathname) return stripped
    }
    return pathname
  }

  // Index existing requests by exact normalized (method, path)
  const matchedExistingToIncoming = new Map<number, number>()
  const matchedIncoming = new Set<number>()

  const existingNormKeys = existingDoc.requests.map((r) => ({
    method: r.method.toUpperCase(),
    rawPath: getSyncPath(r.url),
    normPath: normalizePathForSync(getSyncPath(r.url))
  }))

  const incomingNormKeys = incomingDoc.requests.map((r) => ({
    method: r.method.toUpperCase(),
    rawPath: getSyncPath(r.url),
    normPath: normalizePathForSync(getSyncPath(r.url))
  }))

  // Pass 1: exact normalized (method, path) match
  for (let inIdx = 0; inIdx < incomingDoc.requests.length; inIdx++) {
    const inKey = incomingNormKeys[inIdx]
    const exIdx = existingNormKeys.findIndex(
      (ex, idx) =>
        !matchedExistingToIncoming.has(idx) &&
        ex.method === inKey.method &&
        ex.normPath === inKey.normPath
    )
    if (exIdx >= 0) {
      matchedExistingToIncoming.set(exIdx, inIdx)
      matchedIncoming.add(inIdx)
    }
  }

  // Pass 2: fallback template match (e.g. concrete existing `/users/42` vs spec `/users/{id}`)
  for (let inIdx = 0; inIdx < incomingDoc.requests.length; inIdx++) {
    if (matchedIncoming.has(inIdx)) continue
    const inKey = incomingNormKeys[inIdx]
    let bestExIdx = -1
    let bestScore = -1
    for (let exIdx = 0; exIdx < existingDoc.requests.length; exIdx++) {
      if (matchedExistingToIncoming.has(exIdx)) continue
      const exKey = existingNormKeys[exIdx]
      if (exKey.method !== inKey.method) continue
      const score = pathMatchesNormalizedTemplate(exKey.rawPath, inKey.normPath)
      if (score > bestScore) {
        bestScore = score
        bestExIdx = exIdx
      }
    }
    if (bestExIdx >= 0) {
      matchedExistingToIncoming.set(bestExIdx, inIdx)
      matchedIncoming.add(inIdx)
    }
  }

  // Merge variables: preserve existing, append missing from incoming spec
  const mergedVariables: KeyValueRow[] = existingDoc.variables.map((v) => ({ ...v }))
  const existingVarKeys = new Set(
    existingDoc.variables.map((v) => v.key.trim()).filter(Boolean)
  )
  for (const v of incomingDoc.variables) {
    const k = v.key.trim()
    if (!k || existingVarKeys.has(k)) continue
    existingVarKeys.add(k)
    mergedVariables.push({ ...v })
  }

  const nextRequests: HttpRequestBlock[] = []
  const usedIds = new Set<string>()
  let updated = 0
  let preserved = 0
  const updatedNames: string[] = []
  const orphanedNames: string[] = []
  const addedNames: string[] = []

  for (let exIdx = 0; exIdx < existingDoc.requests.length; exIdx++) {
    const exReq = cloneRequest(existingDoc.requests[exIdx])
    usedIds.add(exReq.id)
    const inIdx = matchedExistingToIncoming.get(exIdx)
    if (inIdx === undefined) {
      // Orphaned / manual request: retain completely untouched
      nextRequests.push(exReq)
      preserved += 1
      orphanedNames.push(exReq.name || `${exReq.method} ${exReq.url}`)
      continue
    }

    const inReq = incomingDoc.requests[inIdx]
    let changed = false

    const urlMerge = mergeRequestUrl(exReq.url, inReq.url, specBasePath)
    if (urlMerge.changed) {
      exReq.url = urlMerge.url
      changed = true
    }

    const hdrMerge = mergeRequestHeaders(exReq.headers, inReq.headers)
    if (hdrMerge.changed) {
      exReq.headers = hdrMerge.headers
      changed = true
    }

    // Adopt spec auth ONLY when existing request has auth.type === 'none'
    if (exReq.auth.type === 'none' && inReq.auth.type !== 'none') {
      exReq.auth = { ...inReq.auth }
      changed = true
    }

    // Preserve custom bodies; only populate body if existing request had none
    const hasExistingBody =
      exReq.body.trim().length > 0 ||
      Boolean(exReq.binaryFilePath?.trim()) ||
      Boolean(exReq.formFields && exReq.formFields.some((f) => f.key.trim()))
    const hasIncomingBody =
      inReq.body.trim().length > 0 ||
      Boolean(inReq.formFields && inReq.formFields.some((f) => f.key.trim()))
    if (!hasExistingBody && hasIncomingBody) {
      exReq.body = inReq.body
      if (inReq.bodyKind) exReq.bodyKind = inReq.bodyKind
      if (inReq.formFields) {
        exReq.formFields = inReq.formFields.map((f) => ({ ...f }))
      }
      changed = true
    }

    // Strictly preserved untouched: expects, captures, preScript, postScript,
    // sleepMs, retryCount, retryDelayMs, pathParams, comments, non-none auth.
    nextRequests.push(exReq)
    if (changed) {
      updated += 1
      updatedNames.push(exReq.name || `${exReq.method} ${exReq.url}`)
    } else {
      preserved += 1
    }
  }

  // Append newly discovered endpoints
  let added = 0
  let suffixCounter = 1
  for (let inIdx = 0; inIdx < incomingDoc.requests.length; inIdx++) {
    if (matchedIncoming.has(inIdx)) continue
    const newReq = cloneRequest(incomingDoc.requests[inIdx])
    if (
      existingDoc.defaultAuth &&
      existingDoc.defaultAuth.type !== 'none' &&
      newReq.auth.type === 'none'
    ) {
      newReq.auth = { type: 'inherit' }
    }
    while (usedIds.has(newReq.id)) {
      newReq.id = `${incomingDoc.requests[inIdx].id}-sync-${suffixCounter++}`
    }
    usedIds.add(newReq.id)
    nextRequests.push(newReq)
    added += 1
    addedNames.push(newReq.name || `${newReq.method} ${newReq.url}`)
  }

  const preamble =
    existingDoc.preamble.length > 0 ? [...existingDoc.preamble] : [...incomingDoc.preamble]

  const doc: HttpDocument = {
    preamble,
    variables: mergedVariables,
    requests: nextRequests,
    ...(existingDoc.defaultAuth ? { defaultAuth: { ...existingDoc.defaultAuth } } : {})
  }

  return {
    added,
    updated,
    preserved,
    doc,
    httpText: serializeHttpDocument(doc),
    addedNames,
    updatedNames,
    orphanedNames
  }
}

// ---------------------------------------------------------------------------
// OpenAPI 3.0 / 3.1 & Swagger 2.0 Live Response Validator
// ---------------------------------------------------------------------------

function resolveJsonPointer(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined
  const parts = ref
    .slice(2)
    .split('/')
    .map((seg) => {
      const unescaped = seg.replace(/~1/g, '/').replace(/~0/g, '~')
      try {
        return decodeURIComponent(unescaped)
      } catch {
        return unescaped
      }
    })
  let cur: unknown = root
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return undefined
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function collectSpecBasePaths(spec: Record<string, unknown>): string[] {
  const found = new Set<string>()
  if (Array.isArray(spec.servers)) {
    for (const sRaw of spec.servers) {
      if (!sRaw || typeof sRaw !== 'object') continue
      const s = sRaw as {
        url?: unknown
        variables?: Record<string, { default?: unknown }>
      }
      if (typeof s.url !== 'string' || !s.url.trim()) continue
      let resolved = s.url.trim()
      if (s.variables && typeof s.variables === 'object') {
        resolved = resolved.replace(/\{([^}]+)\}/g, (_m, k: string) => {
          const defVal = s.variables?.[k]?.default
          return defVal !== undefined && defVal !== null ? String(defVal) : ''
        })
      }
      const { pathname } = extractUrlPrefixAndPathname(resolved)
      const norm = pathname.replace(/\/+$/, '')
      if (norm && norm !== '/') found.add(norm)
    }
  }
  if (typeof spec.basePath === 'string' && spec.basePath.trim()) {
    const clean = spec.basePath.trim().replace(/\/+$/, '')
    const norm = clean.startsWith('/') ? clean : `/${clean}`
    if (norm !== '/') found.add(norm)
  }
  return Array.from(found).sort((a, b) => b.length - a.length)
}

function escapeRegExpLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchInlineParamSegment(
  tplSeg: string,
  actualSeg: string,
  paramSplitter: RegExp,
  isParamPart: (part: string) => boolean
): boolean {
  if (!actualSeg || actualSeg.includes('/')) return false
  const rawParts = tplSeg.split(paramSplitter).filter((p) => p.length > 0)
  // Collapse consecutive params into one param slot while tracking minimum required characters
  const parts: { isParam: boolean; text: string; minChars: number }[] = []
  for (const part of rawParts) {
    const isParam = isParamPart(part)
    if (isParam && parts.length > 0 && parts[parts.length - 1].isParam) {
      parts[parts.length - 1].minChars += 1
      continue
    }
    parts.push({ isParam, text: part, minChars: isParam ? 1 : part.length })
  }
  if (parts.length === 0) return actualSeg === ''
  if (parts.length === 1) {
    return parts[0].isParam ? actualSeg.length >= parts[0].minChars : actualSeg === parts[0].text
  }

  let cursor = 0
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (!p.isParam) {
      if (i === 0) {
        if (!actualSeg.startsWith(p.text)) return false
        cursor = p.text.length
      } else if (i === parts.length - 1) {
        if (!actualSeg.endsWith(p.text)) return false
        // Preceding param(s) must match at least their minimum characters
        return actualSeg.length - p.text.length >= cursor
      } else {
        const found = actualSeg.indexOf(p.text, cursor)
        if (found === -1) return false
        cursor = found + p.text.length
      }
    } else {
      // Each collapsed parameter slot must consume at least 1 character per original parameter
      cursor += p.minChars
      if (cursor > actualSeg.length) return false
    }
  }
  return cursor <= actualSeg.length
}

function matchOpenApiSegment(tplSeg: string, actualSeg: string): number {
  if (tplSeg === actualSeg) return 10
  if (/^\{[^}]+\}$/.test(tplSeg)) {
    return actualSeg.length > 0 ? 1 : -1
  }
  if (tplSeg.includes('{') && tplSeg.includes('}')) {
    if (
      matchInlineParamSegment(tplSeg, actualSeg, /(\{[^}]+\})/g, (part) =>
        /^\{[^}]+\}$/.test(part)
      )
    ) {
      return 5
    }
  }
  return -1
}

function matchOpenApiPath(templatePath: string, candidatePathname: string): number {
  const tplSegs = splitPathSegments(templatePath)
  const actSegs = splitPathSegments(candidatePathname)
  if (tplSegs.length !== actSegs.length) return -1
  if (tplSegs.length === 0) return 10
  let total = 0
  for (let i = 0; i < tplSegs.length; i++) {
    const segScore = matchOpenApiSegment(tplSegs[i], actSegs[i])
    if (segScore < 0) return -1
    total += segScore
  }
  return total
}

function joinJsonPath(parent: string, key: string): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
    return `${parent}.${key}`
  }
  return `${parent}[${JSON.stringify(key)}]`
}

function getJsonValueType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') {
    return Number.isInteger(value) ? 'integer' : 'number'
  }
  return typeof value
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aObj = a as Record<string, unknown>
    const bObj = b as Record<string, unknown>
    const aKeys = Object.keys(aObj)
    const bKeys = Object.keys(bObj)
    if (aKeys.length !== bKeys.length) return false
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(bObj, k)) return false
      if (!deepEqualJson(aObj[k], bObj[k])) return false
    }
    return true
  }
  return false
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(Date.UTC(year, month - 1, day))
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  )
}

function validateStringFormat(format: string, value: string): boolean {
  switch (format.toLowerCase()) {
    case 'email': {
      if (value.length > 320 || !EMAIL_RE.test(value)) return false
      const atIdx = value.indexOf('@')
      const local = value.slice(0, atIdx)
      const domain = value.slice(atIdx + 1)
      if (!local || !domain || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
        return false
      }
      return true
    }
    case 'uuid':
      return UUID_RE.test(value)
    case 'date': {
      const m = value.match(DATE_RE)
      if (!m) return false
      return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))
    }
    case 'date-time': {
      const m = value.match(DATE_TIME_RE)
      if (!m) return false
      const year = Number(m[1])
      const month = Number(m[2])
      const day = Number(m[3])
      const hour = Number(m[4])
      const min = Number(m[5])
      const sec = Number(m[6])
      if (!isValidCalendarDate(year, month, day)) return false
      if (hour > 23 || min > 59 || sec > 60) return false
      if (m[7] !== undefined && m[8] !== undefined) {
        if (Number(m[7]) > 23 || Number(m[8]) > 59) return false
      }
      return true
    }
    case 'uri':
    case 'url': {
      if (!URI_SCHEME_RE.test(value) || /\s/.test(value)) return false
      try {
        const parsed = new URL(value)
        return Boolean(parsed.protocol)
      } catch {
        return false
      }
    }
    case 'ipv4':
      return IPV4_RE.test(value)
    default:
      return true
  }
}

interface QuantifierToken {
  endIndex: number
  isRepeatable: boolean
  isVariableRepeat: boolean
  isOptional: boolean
  isUnbounded: boolean
  tooLarge: boolean
}

function readQuantifierAt(pattern: string, start: number): QuantifierToken | null {
  const ch = pattern[start]
  if (ch === '+' || ch === '*') {
    const lazy = pattern[start + 1] === '?' ? 1 : 0
    return {
      endIndex: start + 1 + lazy,
      isRepeatable: true,
      isVariableRepeat: true,
      isOptional: ch === '*',
      isUnbounded: true,
      tooLarge: false
    }
  }
  if (ch === '?') {
    const lazy = pattern[start + 1] === '?' ? 1 : 0
    return {
      endIndex: start + 1 + lazy,
      isRepeatable: false,
      isVariableRepeat: false,
      isOptional: true,
      isUnbounded: false,
      tooLarge: false
    }
  }
  if (ch === '{') {
    const m = pattern.slice(start).match(/^\{(\d+)(?:,(\d*))?\}\??/)
    if (!m) return null
    const min = Number(m[1])
    const hasComma = m[2] !== undefined
    const max = hasComma ? (m[2] === '' ? Infinity : Number(m[2])) : min
    const tooLarge = min > MAX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_QUANTIFIER_BOUND)
    const isRepeatable = max > 1
    const isVariableRepeat = max === Infinity || (Number.isFinite(max) && max > min)
    return {
      endIndex: start + m[0].length,
      isRepeatable,
      isVariableRepeat,
      isOptional: !isRepeatable && min < max,
      isUnbounded: max === Infinity,
      tooLarge
    }
  }
  return null
}

function branchHasClassOrWildcard(branch: string): boolean {
  for (let k = 0; k < branch.length; k++) {
    const c = branch[k]
    if (c === '\\') {
      const nxt = branch[k + 1]
      if (!nxt) break
      if (
        nxt === 'w' ||
        nxt === 'W' ||
        nxt === 'd' ||
        nxt === 'D' ||
        nxt === 's' ||
        nxt === 'S' ||
        nxt === 'p' ||
        nxt === 'P'
      ) {
        return true
      }
      k += 1
      continue
    }
    if (c === '[' || c === '.') return true
  }
  return false
}

function isWildcardAtom(token: string): boolean {
  return (
    token === '.' ||
    token.startsWith('[^') ||
    token === '\\S' ||
    token === '\\W' ||
    token === '\\D'
  )
}

function atomAsciiCharMask(token: string): Uint8Array | null {
  const mask = new Uint8Array(128)
  const markWord = (val: number) => {
    for (let c = 48; c <= 57; c++) mask[c] = val
    for (let c = 65; c <= 90; c++) mask[c] = val
    for (let c = 97; c <= 122; c++) mask[c] = val
    mask[95] = val
  }
  const markDigit = (val: number) => {
    for (let c = 48; c <= 57; c++) mask[c] = val
  }
  const markSpace = (val: number) => {
    mask[9] = val
    mask[10] = val
    mask[11] = val
    mask[12] = val
    mask[13] = val
    mask[32] = val
  }
  if (token === '.') {
    mask.fill(1)
    mask[10] = 0
    mask[13] = 0
    return mask
  }
  if (token.startsWith('\\') && token.length === 2) {
    const esc = token[1]
    if (esc === 'd') {
      markDigit(1)
      return mask
    }
    if (esc === 'D') {
      mask.fill(1)
      markDigit(0)
      return mask
    }
    if (esc === 'w') {
      markWord(1)
      return mask
    }
    if (esc === 'W') {
      mask.fill(1)
      markWord(0)
      return mask
    }
    if (esc === 's') {
      markSpace(1)
      return mask
    }
    if (esc === 'S') {
      mask.fill(1)
      markSpace(0)
      return mask
    }
    if (
      esc === 'p' ||
      esc === 'P' ||
      esc === 'x' ||
      esc === 'u' ||
      esc === 'c' ||
      esc === 'b' ||
      esc === 'B' ||
      esc === 'k'
    ) {
      return null
    }
    const code =
      esc === 't'
        ? 9
        : esc === 'n'
          ? 10
          : esc === 'v'
            ? 11
            : esc === 'f'
              ? 12
              : esc === 'r'
                ? 13
                : esc === '0'
                  ? 0
                  : esc.charCodeAt(0)
    if (code < 128) {
      mask[code] = 1
      return mask
    }
    return null
  }
  if (token.startsWith('[') && token.endsWith(']')) {
    const inner = token.slice(1, -1)
    const negated = inner.startsWith('^')
    let idx = negated ? 1 : 0
    let prevCode: number | null = null
    while (idx < inner.length) {
      const ch = inner[idx]
      if (ch === '\\' && idx + 1 < inner.length) {
        const nxt = inner[idx + 1]
        idx += 2
        if (nxt === 'd') {
          markDigit(1)
          prevCode = null
          continue
        }
        if (
          nxt === 'D' ||
          nxt === 'W' ||
          nxt === 'S' ||
          nxt === 'p' ||
          nxt === 'P' ||
          nxt === 'x' ||
          nxt === 'u' ||
          nxt === 'c' ||
          nxt === 'b' ||
          nxt === 'B' ||
          nxt === 'k'
        ) {
          return null
        }
        if (nxt === 'w') {
          markWord(1)
          prevCode = null
          continue
        }
        if (nxt === 's') {
          markSpace(1)
          prevCode = null
          continue
        }
        const c =
          nxt === 't'
            ? 9
            : nxt === 'n'
              ? 10
              : nxt === 'v'
                ? 11
                : nxt === 'f'
                  ? 12
                  : nxt === 'r'
                    ? 13
                    : nxt === '0'
                      ? 0
                      : nxt.charCodeAt(0)
        if (c < 128) {
          mask[c] = 1
          prevCode = c
        } else {
          return null
        }
        continue
      }
      if (ch === '-' && prevCode !== null && idx + 1 < inner.length) {
        const endChar = inner[idx + 1]
        if (endChar === '\\') return null
        const endCode = endChar.charCodeAt(0)
        if (endCode >= 128 || endCode < prevCode) return null
        for (let c = prevCode; c <= endCode; c++) mask[c] = 1
        prevCode = null
        idx += 2
        continue
      }
      const code = ch.charCodeAt(0)
      if (code >= 128) return null
      mask[code] = 1
      prevCode = code
      idx += 1
    }
    if (negated) {
      for (let c = 0; c < 128; c++) mask[c] = mask[c] ? 0 : 1
    }
    return mask
  }
  if (token.length === 1) {
    const code = token.charCodeAt(0)
    if (code < 128) {
      mask[code] = 1
      return mask
    }
  }
  return null
}

function atomsMayOverlap(a: string, b: string): boolean {
  if (a === b) return true
  const ma = atomAsciiCharMask(a)
  const mb = atomAsciiCharMask(b)
  if (!ma || !mb) return true
  for (let c = 0; c < 128; c++) {
    if (ma[c] && mb[c]) return true
  }
  return false
}

/**
 * Static ReDoS safety analyzer for JSON Schema / OpenAPI `pattern` regexes.
 * Rejects patterns longer than 200 chars, backreferences, nested quantifiers
 * (e.g. `(a+)+`, `([a-z]*)+`, `(a|b+)+`), overlapping repeated alternations
 * (e.g. `(a|aa)+`, `((?:a)|a)+`), adjacent/excessive unbounded quantifiers or
 * multi-wildcard patterns (`.*a.*b`), and huge `{m,n}` bounds.
 */
export function checkPatternSafety(pattern: string): string | null {
  if (typeof pattern !== 'string') {
    return 'Regex pattern must be a string.'
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return `Regex pattern length (${pattern.length}) exceeds safe limit of ${MAX_PATTERN_LENGTH}.`
  }

  interface GroupFrame {
    startIdx: number
    hasQuantifier: boolean
    optionalCount: number
    hasAlternation: boolean
    hasNestedGroup: boolean
    branches: string[]
    currentBranchStart: number
    prevUnboundedBeforeGroup: string | null
  }

  const stack: GroupFrame[] = []
  let inCharClass = false
  let charClassStart = -1
  let prevUnboundedToken: string | null = null
  let totalUnboundedCount = 0
  let totalUnboundedWildcards = 0

  const applyQuantifier = (q: QuantifierToken, atomToken: string): string | null => {
    if (q.tooLarge) return `Regex quantifier bound exceeds safe limit of ${MAX_QUANTIFIER_BOUND}.`
    if (q.isRepeatable) {
      for (const frame of stack) frame.hasQuantifier = true
    } else if (q.isOptional) {
      for (const frame of stack) frame.optionalCount += 1
    }
    if (q.isVariableRepeat) {
      totalUnboundedCount += 1
      if (totalUnboundedCount > MAX_UNBOUNDED_QUANTIFIERS) {
        return `Pattern exceeds safe limit of ${MAX_UNBOUNDED_QUANTIFIERS} variable-length quantifiers (ReDoS risk).`
      }
      if (isWildcardAtom(atomToken)) {
        totalUnboundedWildcards += 1
        if (totalUnboundedWildcards > 1) {
          return 'Multiple variable-length wildcard quantifiers (ReDoS risk) are rejected.'
        }
      }
      if (prevUnboundedToken !== null && atomsMayOverlap(prevUnboundedToken, atomToken)) {
        return 'Adjacent overlapping variable-length quantifiers are rejected for ReDoS safety.'
      }
      prevUnboundedToken = atomToken
    } else {
      prevUnboundedToken = null
    }
    return null
  }

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]

    if (ch === '\\') {
      const next = pattern[i + 1]
      if (!next) break
      if (!inCharClass && next >= '1' && next <= '9') {
        return 'Regex backreferences are rejected for ReDoS safety.'
      }
      const token = `\\${next}`
      i += 1
      if (!inCharClass) {
        if (next === 'x' && /^[0-9a-fA-F]{2}/.test(pattern.slice(i + 1, i + 3))) {
          i += 2
        } else if (next === 'u') {
          const braceMatch = pattern.slice(i + 1).match(/^\{[0-9a-fA-F]+\}/)
          if (braceMatch) {
            i += braceMatch[0].length
          } else if (/^[0-9a-fA-F]{4}/.test(pattern.slice(i + 1, i + 5))) {
            i += 4
          }
        } else if (next === 'p' || next === 'P') {
          const propMatch = pattern.slice(i + 1).match(/^\{[^}]+\}/)
          if (propMatch) i += propMatch[0].length
        } else if (next === 'c' && /^[A-Za-z]/.test(pattern[i + 1] || '')) {
          i += 1
        }
      }
      const q = !inCharClass ? readQuantifierAt(pattern, i + 1) : null
      if (q) {
        const err = applyQuantifier(q, token)
        if (err) return err
        i = q.endIndex - 1
      } else if (!inCharClass) {
        prevUnboundedToken = null
      }
      continue
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false
        const token = pattern.slice(charClassStart, i + 1)
        const q = readQuantifierAt(pattern, i + 1)
        if (q) {
          const err = applyQuantifier(q, token)
          if (err) return err
          i = q.endIndex - 1
        } else {
          prevUnboundedToken = null
        }
      }
      continue
    }

    if (ch === '[') {
      inCharClass = true
      charClassStart = i
      continue
    }

    if (ch === '(') {
      const prevBeforeGroup = prevUnboundedToken
      prevUnboundedToken = null
      for (const ancestor of stack) ancestor.hasNestedGroup = true
      let bodyStart = i + 1
      let nextCursor = i
      if (pattern[i + 1] === '?') {
        const mod = pattern[i + 2]
        if (mod === '=' || mod === '!') {
          return 'Regex lookahead assertions are rejected for ReDoS safety.'
        }
        if (mod === '<') {
          if (pattern[i + 3] === '=' || pattern[i + 3] === '!') {
            return 'Regex lookbehind assertions are rejected for ReDoS safety.'
          }
          const gtIdx = pattern.indexOf('>', i + 3)
          if (gtIdx > i + 2) {
            bodyStart = gtIdx + 1
            nextCursor = gtIdx
          }
        } else if (mod === ':') {
          bodyStart = i + 3
          nextCursor = i + 2
        } else {
          const modMatch = pattern.slice(i + 2).match(/^[ims-]+:/)
          if (modMatch) {
            bodyStart = i + 2 + modMatch[0].length
            nextCursor = bodyStart - 1
          }
        }
      }
      stack.push({
        startIdx: i,
        hasQuantifier: false,
        optionalCount: 0,
        hasAlternation: false,
        hasNestedGroup: false,
        branches: [],
        currentBranchStart: bodyStart,
        prevUnboundedBeforeGroup: prevBeforeGroup
      })
      i = nextCursor
      continue
    }

    if (ch === '|' && stack.length > 0) {
      const top = stack[stack.length - 1]
      top.hasAlternation = true
      top.branches.push(pattern.slice(top.currentBranchStart, i))
      top.currentBranchStart = i + 1
      prevUnboundedToken = null
      continue
    }

    if (ch === ')') {
      const frame = stack.pop()
      const q = readQuantifierAt(pattern, i + 1)
      if (q) {
        if (q.tooLarge) return `Regex quantifier bound exceeds safe limit of ${MAX_QUANTIFIER_BOUND}.`
        if (frame && q.isRepeatable) {
          if (frame.hasQuantifier || frame.optionalCount >= 1) {
            return 'Nested quantifiers (ReDoS risk) are rejected.'
          }
          if (frame.hasAlternation) {
            if (frame.hasNestedGroup) {
              return 'Quantified alternation with nested groups (ReDoS risk) is rejected.'
            }
            frame.branches.push(pattern.slice(frame.currentBranchStart, i))
            const nonEmpty = frame.branches.map((b) => b.trim())
            if (nonEmpty.some((b) => b === '' || b === '.')) {
              return 'Quantified wildcard/empty alternation (ReDoS risk) is rejected.'
            }
            if (frame.branches.some((b) => branchHasClassOrWildcard(b))) {
              return 'Quantified alternation with character classes or wildcards (ReDoS risk) is rejected.'
            }
            for (let a = 0; a < nonEmpty.length; a++) {
              for (let b = a + 1; b < nonEmpty.length; b++) {
                if (
                  nonEmpty[a] === nonEmpty[b] ||
                  nonEmpty[a].startsWith(nonEmpty[b]) ||
                  nonEmpty[b].startsWith(nonEmpty[a])
                ) {
                  return 'Overlapping quantified alternation (ReDoS risk) is rejected.'
                }
              }
            }
          }
        }
        const token = frame ? pattern.slice(frame.startIdx, i + 1) : '()'
        prevUnboundedToken = frame ? frame.prevUnboundedBeforeGroup : null
        const err = applyQuantifier(q, token)
        if (err) return err
        i = q.endIndex - 1
      } else {
        prevUnboundedToken = null
      }
      continue
    }

    // Regular atom (e.g. 'a', '.')
    const q = readQuantifierAt(pattern, i + 1)
    if (q) {
      const err = applyQuantifier(q, ch)
      if (err) return err
      i = q.endIndex - 1
    } else {
      prevUnboundedToken = null
    }
  }

  return null
}

function validateValueAgainstSchema(
  value: unknown,
  rawSchema: unknown,
  rootSpec: Record<string, unknown>,
  path: string,
  issues: SchemaValidationIssue[],
  depth: number,
  activeRefsOnNode: Set<string>
): void {
  if (issues.length >= MAX_VALIDATION_ISSUES || depth > MAX_SCHEMA_DEPTH) return
  if (rawSchema === undefined || rawSchema === null) return

  if (typeof rawSchema === 'boolean') {
    if (!rawSchema) {
      issues.push({
        path,
        keyword: 'false',
        message: 'Value is disallowed by false schema.'
      })
    }
    return
  }

  if (typeof rawSchema !== 'object' || Array.isArray(rawSchema)) return
  const schema = rawSchema as Record<string, unknown>

  // Resolve $ref with same-node cycle guard + depth cap 16
  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref
    if (activeRefsOnNode.has(ref)) {
      return
    }
    const target = resolveJsonPointer(rootSpec, ref)
    if (target !== undefined) {
      const nextActive = new Set(activeRefsOnNode)
      nextActive.add(ref)
      validateValueAgainstSchema(value, target, rootSpec, path, issues, depth + 1, nextActive)
    } else {
      issues.push({
        path,
        keyword: '$ref',
        message: `Unresolved schema $ref "${ref}".`,
        expected: ref,
        actual: 'unresolved'
      })
    }
    // Validate OpenAPI 3.1 sibling keywords if any exist alongside $ref
    const siblingKeys = Object.keys(schema).filter((k) => k !== '$ref')
    if (siblingKeys.length === 0) return
  }

  // Handle OA 3.0 `nullable: true` and OA 3.1 `type: [..., 'null']`
  const isNullable30 = schema.nullable === true
  const rawType = schema.type
  const allowedTypes: string[] = Array.isArray(rawType)
    ? rawType.filter((t): t is string => typeof t === 'string')
    : typeof rawType === 'string'
      ? [rawType]
      : []

  if (value === null) {
    const allowsNull =
      isNullable30 ||
      allowedTypes.length === 0 ||
      allowedTypes.includes('null')
    if (!allowsNull) {
      issues.push({
        path,
        keyword: 'type',
        message: `Expected ${allowedTypes.join(' | ')}, got null.`,
        expected: allowedTypes.join(' | '),
        actual: 'null'
      })
      return
    }
    if (Object.prototype.hasOwnProperty.call(schema, 'const') && schema.const !== null) {
      issues.push({
        path,
        keyword: 'const',
        message: `Expected constant ${JSON.stringify(schema.const)}, got null.`,
        expected: JSON.stringify(schema.const),
        actual: 'null'
      })
    }
    if (Array.isArray(schema.enum) && !isNullable30 && !schema.enum.some((e) => e === null)) {
      issues.push({
        path,
        keyword: 'enum',
        message: `Value null is not in allowed enum [${schema.enum.map((e) => JSON.stringify(e)).join(', ')}].`,
        expected: schema.enum.map((e) => JSON.stringify(e)).join(' | '),
        actual: 'null'
      })
    }
    // OA 3.0 `nullable: true` short-circuits composition/type constraints for null;
    // otherwise (OA 3.1 / JSON Schema), continue to evaluate allOf/anyOf/oneOf!
    if (isNullable30) return
  }

  // Type check (non-null value)
  if (value !== null && allowedTypes.length > 0) {
    const actualType = getJsonValueType(value)
    const typeMatches = allowedTypes.some(
      (t) => t === actualType || (t === 'number' && actualType === 'integer')
    )
    if (!typeMatches) {
      issues.push({
        path,
        keyword: 'type',
        message: `Expected type ${allowedTypes.join(' | ')}, got ${actualType}.`,
        expected: allowedTypes.join(' | '),
        actual: actualType
      })
      // Don't emit noisy follow-on keyword errors for wrong primitive kind
      return
    }
  }

  // const
  if (value !== null && Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (!deepEqualJson(value, schema.const)) {
      issues.push({
        path,
        keyword: 'const',
        message: `Expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}.`,
        expected: JSON.stringify(schema.const),
        actual: JSON.stringify(value)
      })
    }
  }

  // enum
  if (value !== null && Array.isArray(schema.enum)) {
    if (!schema.enum.some((item) => deepEqualJson(value, item))) {
      const expectedStr = schema.enum.map((e) => JSON.stringify(e)).join(' | ')
      issues.push({
        path,
        keyword: 'enum',
        message: `Value ${JSON.stringify(value)} is not in enum [${expectedStr}].`,
        expected: expectedStr,
        actual: JSON.stringify(value)
      })
    }
  }

  // String keywords
  if (typeof value === 'string') {
    const charLen = Array.from(value).length
    if (typeof schema.minLength === 'number' && charLen < schema.minLength) {
      issues.push({
        path,
        keyword: 'minLength',
        message: `String length ${charLen} is less than minLength ${schema.minLength}.`,
        expected: `>= ${schema.minLength}`,
        actual: String(charLen)
      })
    }
    if (typeof schema.maxLength === 'number' && charLen > schema.maxLength) {
      issues.push({
        path,
        keyword: 'maxLength',
        message: `String length ${charLen} exceeds maxLength ${schema.maxLength}.`,
        expected: `<= ${schema.maxLength}`,
        actual: String(charLen)
      })
    }
    if (typeof schema.format === 'string' && schema.format.trim()) {
      if (!validateStringFormat(schema.format.trim(), value)) {
        issues.push({
          path,
          keyword: 'format',
          message: `String "${value.slice(0, 60)}" does not match format "${schema.format}".`,
          expected: schema.format,
          actual: value.slice(0, 60)
        })
      }
    }
    if (typeof schema.pattern === 'string') {
      const unsafeReason = checkPatternSafety(schema.pattern)
      if (unsafeReason) {
        issues.push({
          path,
          keyword: 'pattern',
          message: `Unsafe schema pattern rejected: ${unsafeReason}`,
          expected: 'ReDoS-safe pattern (<= 200 chars, no nested quantifiers)',
          actual: schema.pattern.slice(0, 60)
        })
      } else if (value.length > MAX_PATTERN_INPUT_LENGTH) {
        issues.push({
          path,
          keyword: 'pattern',
          message: `String length (${value.length}) exceeds safe pattern validation limit (${MAX_PATTERN_INPUT_LENGTH} chars).`,
          expected: `<= ${MAX_PATTERN_INPUT_LENGTH} chars for pattern check`,
          actual: `${value.length} chars`
        })
      } else {
        try {
          const re = new RegExp(schema.pattern)
          if (!re.test(value)) {
            issues.push({
              path,
              keyword: 'pattern',
              message: `String does not match pattern /${schema.pattern}/.`,
              expected: schema.pattern,
              actual: value.slice(0, 60)
            })
          }
        } catch {
          issues.push({
            path,
            keyword: 'pattern',
            message: `Invalid regex pattern "${schema.pattern.slice(0, 60)}" in schema.`,
            expected: 'valid regex',
            actual: schema.pattern.slice(0, 60)
          })
        }
      }
    }
  }

  // Number / integer keywords
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number') {
      const exclusive = schema.exclusiveMinimum === true
      const ok = exclusive ? value > schema.minimum : value >= schema.minimum
      if (!ok) {
        issues.push({
          path,
          keyword: exclusive ? 'exclusiveMinimum' : 'minimum',
          message: `Number ${value} must be ${exclusive ? '>' : '>='} ${schema.minimum}.`,
          expected: `${exclusive ? '>' : '>='} ${schema.minimum}`,
          actual: String(value)
        })
      }
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      issues.push({
        path,
        keyword: 'exclusiveMinimum',
        message: `Number ${value} must be > ${schema.exclusiveMinimum}.`,
        expected: `> ${schema.exclusiveMinimum}`,
        actual: String(value)
      })
    }
    if (typeof schema.maximum === 'number') {
      const exclusive = schema.exclusiveMaximum === true
      const ok = exclusive ? value < schema.maximum : value <= schema.maximum
      if (!ok) {
        issues.push({
          path,
          keyword: exclusive ? 'exclusiveMaximum' : 'maximum',
          message: `Number ${value} must be ${exclusive ? '<' : '<='} ${schema.maximum}.`,
          expected: `${exclusive ? '<' : '<='} ${schema.maximum}`,
          actual: String(value)
        })
      }
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      issues.push({
        path,
        keyword: 'exclusiveMaximum',
        message: `Number ${value} must be < ${schema.exclusiveMaximum}.`,
        expected: `< ${schema.exclusiveMaximum}`,
        actual: String(value)
      })
    }
  }

  // Array keywords
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      issues.push({
        path,
        keyword: 'minItems',
        message: `Array length ${value.length} is less than minItems ${schema.minItems}.`,
        expected: `>= ${schema.minItems}`,
        actual: String(value.length)
      })
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      issues.push({
        path,
        keyword: 'maxItems',
        message: `Array length ${value.length} exceeds maxItems ${schema.maxItems}.`,
        expected: `<= ${schema.maxItems}`,
        actual: String(value.length)
      })
    }
    const itemLimit = Math.min(value.length, MAX_ARRAY_VALIDATE_ITEMS)
    const prefixItems = Array.isArray(schema.prefixItems) ? schema.prefixItems : null
    if (prefixItems) {
      for (let i = 0; i < Math.min(itemLimit, prefixItems.length); i++) {
        validateValueAgainstSchema(
          value[i],
          prefixItems[i],
          rootSpec,
          `${path}[${i}]`,
          issues,
          depth + 1,
          new Set()
        )
        if (issues.length >= MAX_VALIDATION_ISSUES) break
      }
    }
    if (schema.items !== undefined) {
      const startIdx = prefixItems ? prefixItems.length : 0
      for (let i = startIdx; i < itemLimit; i++) {
        validateValueAgainstSchema(
          value[i],
          schema.items,
          rootSpec,
          `${path}[${i}]`,
          issues,
          depth + 1,
          new Set()
        )
        if (issues.length >= MAX_VALIDATION_ISSUES) break
      }
    }
  }

  // Object keywords
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const objKeys = Object.keys(obj)

    if (typeof schema.minProperties === 'number' && objKeys.length < schema.minProperties) {
      issues.push({
        path,
        keyword: 'minProperties',
        message: `Object has ${objKeys.length} properties, expected at least ${schema.minProperties}.`,
        expected: `>= ${schema.minProperties}`,
        actual: String(objKeys.length)
      })
    }
    if (typeof schema.maxProperties === 'number' && objKeys.length > schema.maxProperties) {
      issues.push({
        path,
        keyword: 'maxProperties',
        message: `Object has ${objKeys.length} properties, expected at most ${schema.maxProperties}.`,
        expected: `<= ${schema.maxProperties}`,
        actual: String(objKeys.length)
      })
    }

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey !== 'string') continue
        if (!Object.prototype.hasOwnProperty.call(obj, reqKey)) {
          issues.push({
            path: joinJsonPath(path, reqKey),
            keyword: 'required',
            message: `Missing required property "${reqKey}".`,
            expected: 'present',
            actual: 'missing'
          })
          if (issues.length >= MAX_VALIDATION_ISSUES) break
        }
      }
    }

    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : null

    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) continue
        validateValueAgainstSchema(
          obj[k],
          propSchema,
          rootSpec,
          joinJsonPath(path, k),
          issues,
          depth + 1,
          new Set()
        )
        if (issues.length >= MAX_VALIDATION_ISSUES) break
      }
    }

    if (schema.additionalProperties !== undefined) {
      for (const k of objKeys) {
        if (props && Object.prototype.hasOwnProperty.call(props, k)) continue
        if (schema.additionalProperties === false) {
          issues.push({
            path: joinJsonPath(path, k),
            keyword: 'additionalProperties',
            message: `Unexpected additional property "${k}".`,
            expected: 'no additional properties',
            actual: k
          })
        } else if (typeof schema.additionalProperties === 'object' && schema.additionalProperties !== null) {
          validateValueAgainstSchema(
            obj[k],
            schema.additionalProperties,
            rootSpec,
            joinJsonPath(path, k),
            issues,
            depth + 1,
            new Set()
          )
        }
        if (issues.length >= MAX_VALIDATION_ISSUES) break
      }
    }
  }

  // Composition: allOf, anyOf, oneOf
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      validateValueAgainstSchema(value, sub, rootSpec, path, issues, depth + 1, activeRefsOnNode)
      if (issues.length >= MAX_VALIDATION_ISSUES) break
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    let matchedAny = false
    for (const sub of schema.anyOf) {
      const subIssues: SchemaValidationIssue[] = []
      validateValueAgainstSchema(
        value,
        sub,
        rootSpec,
        path,
        subIssues,
        depth + 1,
        activeRefsOnNode
      )
      if (subIssues.length === 0) {
        matchedAny = true
        break
      }
    }
    if (!matchedAny) {
      issues.push({
        path,
        keyword: 'anyOf',
        message: `Value did not match any of ${schema.anyOf.length} allowed anyOf schemas.`,
        expected: 'at least 1 matching schema',
        actual: '0 matches'
      })
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matchCount = 0
    for (const sub of schema.oneOf) {
      const subIssues: SchemaValidationIssue[] = []
      validateValueAgainstSchema(
        value,
        sub,
        rootSpec,
        path,
        subIssues,
        depth + 1,
        activeRefsOnNode
      )
      if (subIssues.length === 0) {
        matchCount += 1
      }
    }
    if (matchCount !== 1) {
      issues.push({
        path,
        keyword: 'oneOf',
        message:
          matchCount === 0
            ? `Value did not match any of ${schema.oneOf.length} oneOf schemas.`
            : `Value matched ${matchCount} of ${schema.oneOf.length} oneOf schemas (expected exactly 1).`,
        expected: 'exactly 1 matching schema',
        actual: `${matchCount} matches`
      })
    }
  }
}

function pickMediaTypeEntry(
  contentMap: Record<string, unknown>,
  rawContentType?: string
): { mime: string; entry: Record<string, unknown> } | null {
  const keys = Object.keys(contentMap)
  if (keys.length === 0) return null

  const cleanCt = (rawContentType || '').split(';')[0].trim().toLowerCase()
  if (cleanCt) {
    const exact = keys.find((k) => k.toLowerCase() === cleanCt)
    if (exact && contentMap[exact] && typeof contentMap[exact] === 'object') {
      return { mime: exact, entry: contentMap[exact] as Record<string, unknown> }
    }
    if (cleanCt === 'application/json' || /^application\/.+\+json$/.test(cleanCt)) {
      const jsonKey = keys.find((k) => {
        const lk = k.toLowerCase()
        return lk === 'application/json' || /^application\/.+\+json$/.test(lk)
      })
      if (jsonKey && contentMap[jsonKey] && typeof contentMap[jsonKey] === 'object') {
        return { mime: jsonKey, entry: contentMap[jsonKey] as Record<string, unknown> }
      }
    }
    const [typePart] = cleanCt.split('/')
    const typeWild = keys.find((k) => k.toLowerCase() === `${typePart}/*`)
    if (typeWild && contentMap[typeWild] && typeof contentMap[typeWild] === 'object') {
      return { mime: typeWild, entry: contentMap[typeWild] as Record<string, unknown> }
    }
    const anyWild = keys.find((k) => k.trim() === '*/*')
    if (anyWild && contentMap[anyWild] && typeof contentMap[anyWild] === 'object') {
      return { mime: anyWild, entry: contentMap[anyWild] as Record<string, unknown> }
    }
    return null
  }

  // No Content-Type passed: prefer application/json or *+json or */*
  const fallbackKey =
    keys.find((k) => k.toLowerCase() === 'application/json') ||
    keys.find((k) => /^application\/.+\+json$/i.test(k)) ||
    keys.find((k) => k.trim() === '*/*') ||
    keys[0]
  if (fallbackKey && contentMap[fallbackKey] && typeof contentMap[fallbackKey] === 'object') {
    return { mime: fallbackKey, entry: contentMap[fallbackKey] as Record<string, unknown> }
  }
  return null
}

function isJsonContentType(mime: string): boolean {
  const clean = mime.split(';')[0].trim().toLowerCase()
  return !clean || clean === 'application/json' || /^application\/.+\+json$/.test(clean) || clean === '*/*'
}

/**
 * Validates an HTTP response against an OpenAPI 3.0/3.1 or Swagger 2.0 specification
 * (JSON or YAML). Matches path templates, locates response schema for status (exact,
 * `2XX`, or `default`), and validates recursively with ReDoS & `$ref` cycle guards.
 */
export function validateResponseAgainstOpenApi(
  specText: string,
  method: string,
  requestUrl: string,
  status: number,
  bodyText: string,
  contentType?: string
): OpenApiValidationResult {
  const safeSpecText = typeof specText === 'string' ? specText : ''
  const safeMethod = typeof method === 'string' ? method : String(method ?? '')
  const safeRequestUrl = typeof requestUrl === 'string' ? requestUrl : String(requestUrl ?? '')
  const safeBodyText = typeof bodyText === 'string' ? bodyText : String(bodyText ?? '')
  const safeContentType = typeof contentType === 'string' ? contentType : undefined

  let spec: Record<string, unknown>
  try {
    const parsed = parseSimpleYaml(safeSpecText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Root must be an object')
    }
    spec = parsed as Record<string, unknown>
  } catch {
    return {
      matched: false,
      valid: false,
      issues: [
        {
          path: '$',
          keyword: 'spec',
          message: 'Could not parse OpenAPI / Swagger specification.'
        }
      ],
      summary: 'Invalid OpenAPI specification'
    }
  }

  const paths = spec.paths
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) {
    return {
      matched: false,
      valid: false,
      issues: [
        {
          path: '$',
          keyword: 'spec',
          message: 'OpenAPI specification is missing "paths".'
        }
      ],
      summary: 'Invalid OpenAPI specification (missing paths)'
    }
  }

  const methodLower = safeMethod.trim().toLowerCase()
  const methodUpper = methodLower.toUpperCase()
  if (!VALID_HTTP_METHODS.has(methodLower)) {
    return {
      matched: false,
      valid: false,
      issues: [],
      summary: `Unsupported HTTP method: ${methodUpper}`
    }
  }

  const { pathname: rawPathname } = extractUrlPrefixAndPathname(safeRequestUrl)
  const basePaths = collectSpecBasePaths(spec)
  const candidatePathnames: { pathname: string; bonus: number }[] = []
  for (const bp of basePaths) {
    const stripped = stripBasePathPrefix(rawPathname, bp)
    if (stripped !== rawPathname) {
      candidatePathnames.push({ pathname: stripped, bonus: 2 })
    }
  }
  candidatePathnames.push({ pathname: rawPathname, bonus: 0 })

  let matchedTemplate: string | null = null
  let matchedOp: Record<string, unknown> | null = null
  let bestScore = -1

  for (const [templatePath, rawPathItem] of Object.entries(paths as Record<string, unknown>)) {
    if (!rawPathItem || typeof rawPathItem !== 'object' || Array.isArray(rawPathItem)) continue
    let pathItem = rawPathItem as Record<string, unknown>
    if (typeof pathItem.$ref === 'string') {
      const resolvedItem = resolveJsonPointer(spec, pathItem.$ref)
      if (resolvedItem && typeof resolvedItem === 'object' && !Array.isArray(resolvedItem)) {
        pathItem = resolvedItem as Record<string, unknown>
      }
    }
    const opRaw = pathItem[methodLower]
    if (!opRaw || typeof opRaw !== 'object' || Array.isArray(opRaw)) continue

    for (const cand of candidatePathnames) {
      const score = matchOpenApiPath(templatePath, cand.pathname)
      if (score >= 0 && score + cand.bonus > bestScore) {
        bestScore = score + cand.bonus
        matchedTemplate = templatePath
        matchedOp = opRaw as Record<string, unknown>
      }
    }
  }

  if (!matchedTemplate || !matchedOp) {
    return {
      matched: false,
      valid: false,
      issues: [],
      summary: `No OpenAPI operation matched ${methodUpper} ${rawPathname}`
    }
  }

  const operationLabel = `${methodUpper} ${matchedTemplate}`
  const responsesRaw = matchedOp.responses
  if (!responsesRaw || typeof responsesRaw !== 'object' || Array.isArray(responsesRaw)) {
    return {
      matched: true,
      operationLabel,
      valid: true,
      issues: [],
      summary: `${operationLabel} (${status}): no responses declared in OpenAPI spec`
    }
  }

  const responses = responsesRaw as Record<string, unknown>
  const statusStr = String(status)
  const rangeUpper = `${Math.floor(status / 100)}XX`
  const rangeLower = `${Math.floor(status / 100)}xx`
  const matchedStatusKey = Object.prototype.hasOwnProperty.call(responses, statusStr)
    ? statusStr
    : Object.prototype.hasOwnProperty.call(responses, rangeUpper)
      ? rangeUpper
      : Object.prototype.hasOwnProperty.call(responses, rangeLower)
        ? rangeLower
        : Object.prototype.hasOwnProperty.call(responses, 'default')
          ? 'default'
          : null

  if (!matchedStatusKey) {
    const declared = Object.keys(responses)
    const issue: SchemaValidationIssue = {
      path: '$status',
      keyword: 'status',
      message: `Unexpected HTTP status ${status}; spec declares [${declared.join(', ')}].`,
      expected: declared.join(' | '),
      actual: statusStr
    }
    return {
      matched: true,
      operationLabel,
      valid: false,
      issues: [issue],
      summary: `${operationLabel} (${status}): 1 schema issue found`
    }
  }

  let respObj = responses[matchedStatusKey]
  if (respObj && typeof respObj === 'object' && !Array.isArray(respObj)) {
    const rec = respObj as Record<string, unknown>
    if (typeof rec.$ref === 'string') {
      const resolvedResp = resolveJsonPointer(spec, rec.$ref)
      if (resolvedResp && typeof resolvedResp === 'object' && !Array.isArray(resolvedResp)) {
        respObj = resolvedResp
      }
    }
  }

  if (!respObj || typeof respObj !== 'object' || Array.isArray(respObj)) {
    return {
      matched: true,
      operationLabel,
      valid: true,
      issues: [],
      summary: `${operationLabel} (${status}): response matches OpenAPI schema`
    }
  }

  const respRec = respObj as Record<string, unknown>
  const issues: SchemaValidationIssue[] = []
  let schema: unknown = undefined
  let matchedMime = safeContentType || 'application/json'

  if (respRec.content && typeof respRec.content === 'object' && !Array.isArray(respRec.content)) {
    const contentMap = respRec.content as Record<string, unknown>
    const mediaKeys = Object.keys(contentMap)
    if (mediaKeys.length > 0) {
      const picked = pickMediaTypeEntry(contentMap, safeContentType)
      if (!picked) {
        if (status !== 204 && status !== 304) {
          issues.push({
            path: '$contentType',
            keyword: 'contentType',
            message: `Response Content-Type "${safeContentType || ''}" does not match declared media types [${mediaKeys.join(', ')}].`,
            expected: mediaKeys.join(' | '),
            actual: safeContentType || '(none)'
          })
        }
      } else {
        matchedMime = picked.mime
        schema = picked.entry.schema
      }
    }
  } else if (respRec.schema !== undefined) {
    // Swagger 2.0 response schema
    schema = respRec.schema
  }

  if (schema !== undefined && issues.length === 0) {
    if (isJsonContentType(matchedMime) && (!safeContentType || isJsonContentType(safeContentType))) {
      const trimmedBody = safeBodyText.trim()
      if (!trimmedBody) {
        if (status !== 204 && status !== 304) {
          issues.push({
            path: '$',
            keyword: 'parse',
            message: 'Response body is empty; expected JSON matching schema.',
            expected: 'JSON payload',
            actual: '(empty)'
          })
        }
      } else {
        let parsedBody: unknown
        let parsedOk = false
        try {
          parsedBody = JSON.parse(trimmedBody)
          parsedOk = true
        } catch {
          issues.push({
            path: '$',
            keyword: 'parse',
            message: 'Response body is not valid JSON.',
            expected: 'valid JSON',
            actual: trimmedBody.slice(0, 80)
          })
        }
        if (parsedOk) {
          validateValueAgainstSchema(parsedBody, schema, spec, '$', issues, 0, new Set())
        }
      }
    } else {
      validateValueAgainstSchema(safeBodyText, schema, spec, '$', issues, 0, new Set())
    }
  }

  const valid = issues.length === 0
  return {
    matched: true,
    operationLabel,
    valid,
    issues,
    summary: valid
      ? `${operationLabel} (${status}): response matches OpenAPI schema`
      : `${operationLabel} (${status}): ${issues.length} schema ${issues.length === 1 ? 'issue' : 'issues'} found`
  }
}

// ---------------------------------------------------------------------------
// Workspace Route Source Matcher (powers 1-click "Fix Drift with Agent")
// ---------------------------------------------------------------------------

function matchRoutePatternSegments(routeSegs: string[], reqSegs: string[]): number {
  let score = 0
  let rIdx = 0
  let qIdx = 0

  while (rIdx < routeSegs.length && qIdx < reqSegs.length) {
    const rSeg = routeSegs[rIdx]
    const qSeg = reqSegs[qIdx]

    // Next.js optional catch-all [[...slug]] or wildcard *
    if (/^\[\[\.\.\.[^\]]+\]\]$/.test(rSeg) || rSeg === '*') {
      score += 1
      return score
    }
    // Next.js catch-all [...slug]
    if (/^\[\.\.\.[^\]]+\]$/.test(rSeg)) {
      score += 1
      return score
    }

    if (rSeg === qSeg) {
      score += 10
    } else if (PARAM_SEG_RE.test(rSeg)) {
      score += 2
    } else if (rSeg.toLowerCase() === qSeg.toLowerCase()) {
      score += 8
    } else if (/\{[^}]+\}|\[[^\]]+\]|:[A-Za-z_][A-Za-z0-9_-]*/.test(rSeg)) {
      // Partial inline param segment like `{id}.json` or `item-:id` (linear-time, ReDoS-safe)
      if (
        !matchInlineParamSegment(
          rSeg,
          qSeg,
          /(\{\{[^}]+\}\}|\{[^}]+\}|\[[^\]]+\]|:[A-Za-z_][A-Za-z0-9_-]*)/g,
          (part) => PARAM_SEG_RE.test(part)
        )
      ) {
        return -1
      }
      score += 5
    } else {
      return -1
    }

    rIdx += 1
    qIdx += 1
  }

  // Allow trailing optional catch-all segment [[...slug]] when request had 0 remaining segments
  if (qIdx === reqSegs.length && rIdx === routeSegs.length - 1) {
    if (/^\[\[\.\.\.[^\]]+\]\]$/.test(routeSegs[rIdx])) {
      return score + 1
    }
  }

  if (rIdx !== routeSegs.length || qIdx !== reqSegs.length) return -1
  return score
}

/**
 * Matches a live request `(method, url)` against workspace `routes.scan` output
 * (supporting `:param`, `{param}`, `{{param}}`, `[param]`, `[...param]`, `[[...param]]`)
 * to identify the handler source file for 1-click "Fix Drift with Agent".
 */
export function matchRouteSourceForRequest(
  routes: DiscoveredRoute[],
  method: string,
  url: string
): DiscoveredRoute | null {
  if (!Array.isArray(routes) || routes.length === 0) return null
  const safeMethod = typeof method === 'string' ? method : String(method ?? '')
  const safeUrl = typeof url === 'string' ? url : String(url ?? '')
  const targetMethod = safeMethod.trim().toUpperCase() as HttpMethod
  const { pathname } = extractUrlPrefixAndPathname(safeUrl)
  const reqSegs = splitPathSegments(pathname)

  let bestRoute: DiscoveredRoute | null = null
  let bestScore = -1

  for (const route of routes) {
    if (!route || typeof route.method !== 'string' || route.method.toUpperCase() !== targetMethod) continue
    const routePathClean = stripQueryAndHash(route.path || '/')
    const routeSegs = splitPathSegments(routePathClean)
    const segScore = matchRoutePatternSegments(routeSegs, reqSegs)
    if (segScore < 0) continue

    // Prefer source handler code over OpenAPI spec files when path scores tie
    const frameworkBonus = route.framework === 'OpenAPI' ? 0 : 1
    const totalScore = segScore * 10 + frameworkBonus
    if (totalScore > bestScore) {
      bestScore = totalScore
      bestRoute = route
    }
  }

  return bestRoute
}
