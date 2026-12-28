// Generated from src/shared/http-parser.ts by scripts/build-pages-bundle.mjs (zero-dep browser ESM)
import {
  redactBody,
  redactHeaders,
  redactInlineUrlsAndSecrets,
  redactUrl,
  SENSITIVE_JSON_KEY_RE,
  SENSITIVE_PARAM_RE
} from './redaction.js'
             
             
           
              
                      
             
               
               
             
                   
             
                

                                 
                       
 

const HTTP_METHODS = new Set            ([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

const REQUEST_LINE_RE =
  /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)(?:\s+HTTP\/[\d.]+)?\s*$/i
const BARE_URL_LINE_RE = /^(?:https?:\/\/\S+|\{\{[^}]+\}\}\S*)$/i
const VAR_LINE_RE = /^@([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/
const DISABLED_VAR_LINE_RE = /^#\s*@var-disabled\s+([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/i
const EXPECT_RE = /^#\s*@expect\s+(.+)$/i
const SET_CAPTURE_RE = /^#\s*@set\s+([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.+?)\s*$/i
const SLEEP_RE = /^#\s*@sleep\s+(\d+)\s*(ms|s)?\s*$/i
const RETRY_RE = /^#\s*@retry\s+(\d+)(?:\s+(\d+)\s*(ms|s)?)?\s*$/i
const AUTH_DEFAULT_RE = /^#\s*@auth-default\s+(.+)$/i
const AUTH_NONE_RE = /^#\s*@auth\s+none\s*$/i
const AUTH_INHERIT_RE = /^#\s*@auth\s+inherit\s*$/i
const AUTH_BEARER_RE = /^#\s*@auth\s+bearer(?:\s+(.*))?$/i
const AUTH_BASIC_RE = /^#\s*@auth\s+basic(?:\s+(.*))?$/i
const AUTH_APIKEY_RE = /^#\s*@auth\s+apikey\s+(header|query)\s+(\S+)\s*$/i
const AUTH_OAUTH2_RE = /^#\s*@auth\s+oauth2\s+(\{.+\})\s*$/i
const AUTH_SIGV4_RE = /^#\s*@auth\s+aws-sigv4\s+(\{.+\})\s*$/i
const AUTH_DIGEST_RE = /^#\s*@auth\s+digest\s+(\{.+\})\s*$/i
const AUTH_OAUTH1_RE = /^#\s*@auth\s+oauth1\s+(\{.+\})\s*$/i
const AUTH_JSON_ANY_RE = /^#\s*@auth\s+(oauth2|aws-sigv4|digest|oauth1)\s+(.+)$/i
const PATH_PARAM_RE = /^#\s*@path\s+([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.*)$/i
const DISABLED_PATH_PARAM_RE = /^#\s*@path-disabled\s+([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(.*)$/i
const DISABLED_FORM_FIELD_RE = /^#\s*@form-disabled\s+(\{.+\})\s*$/i
const PRE_SCRIPT_START_RE = /^#\s*@pre-script(?:\s+<<<([A-Za-z0-9_-]+))?\s*$/i
const POST_SCRIPT_START_RE = /^#\s*@post-script(?:\s+<<<([A-Za-z0-9_-]+))?\s*$/i
const END_SCRIPT_RE = /^#\s*@end-script\s*$/i
const BINARY_BODY_RE = /^<\s+([^\s<>][^<>]*)$/
const MAX_SCRIPT_CHARS = 32_768
const NAME_TAG_RE = /^#\s*@name\s+(.+)$/i
const HEADER_RE = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s*(.*)$/
const DEFAULT_MULTIPART_BOUNDARY = '----ApiStudioFormBoundary'

const RANDOM_FIRST_NAMES = [
  'Ada', 'Alan', 'Grace', 'Linus', 'Margaret', 'Ken', 'Barbara', 'Donald',
  'Radia', 'Tim', 'Katherine', 'Edsger', 'Frances', 'John', 'Sophie', 'Niklaus',
  'Hedy', 'Vint', 'Adele', 'Leslie', 'Shafi', 'Bjarne', 'Evelyn', 'Guido'
]         

const RANDOM_LAST_NAMES = [
  'Lovelace', 'Turing', 'Hopper', 'Torvalds', 'Hamilton', 'Thompson', 'Liskov', 'Knuth',
  'Perlman', 'Berners', 'Johnson', 'Dijkstra', 'Allen', 'Backus', 'Wilson', 'Wirth',
  'Lamarr', 'Cerf', 'Goldberg', 'Lamport', 'Goldwasser', 'Stroustrup', 'Granville', 'Rossum'
]         

export function resolveEffectiveAuth(
  reqAuth             ,
  defaultAuth                      
)                      {
  if (!reqAuth) return { type: 'none' }
  if (reqAuth.type === 'inherit') {
    return defaultAuth && (defaultAuth              ).type !== 'inherit'
      ? defaultAuth
      : { type: 'none' }
  }
  return reqAuth
}

export function encodeBase64Utf8(str        )         {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

export function decodeBase64Utf8(b64        )         {
  const clean = b64.replace(/\s+/g, '')
  if (!clean) return ''
  const padded = clean.length % 4 ? clean + '='.repeat(4 - (clean.length % 4)) : clean
  const bin = atob(padded)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

function mapOutsideTemplates(val        , transform                           )         {
  if (!val) return ''
  if (!val.includes('{{') || !val.includes('}}')) return transform(val)
  let out = ''
  let i = 0
  while (i < val.length) {
    const open = val.indexOf('{{', i)
    if (open === -1) {
      out += transform(val.slice(i))
      break
    }
    const singleClose = val.indexOf('}', open + 2)
    if (singleClose === -1) {
      out += transform(val.slice(i))
      break
    }
    if (singleClose > open + 2 && val[singleClose + 1] === '}') {
      if (open > i) out += transform(val.slice(i, open))
      out += val.slice(open, singleClose + 2)
      i = singleClose + 2
    } else {
      out += transform(val.slice(i, singleClose + 1))
      i = singleClose + 1
    }
  }
  return out
}

export function encodePreservingTemplates(val        )         {
  return mapOutsideTemplates(val, (part) => encodeURIComponent(part))
}

export function appendQueryParamSafe(url        , key        , value        )         {
  const cleanKey = key.trim()
  if (!cleanKey) return url
  const { baseUrl, params, hash } = parseQueryParams(url)
  const exists = params.some((p) => p.enabled && p.key === cleanKey)
  if (exists) return url
  return buildUrlWithParams(
    baseUrl,
    [...params, { key: cleanKey, value, enabled: true }],
    hash
  )
}

function upsertQueryParamSafe(url        , key        , value        )         {
  const cleanKey = key.trim()
  if (!cleanKey) return url
  const { baseUrl, params, hash } = parseQueryParams(url)
  let replaced = false
  const nextParams = params.map((p) => {
    if (!replaced && p.enabled && p.key === cleanKey) {
      replaced = true
      return { ...p, value }
    }
    return p
  })
  if (!replaced) {
    nextParams.push({ key: cleanKey, value, enabled: true })
  }
  return buildUrlWithParams(baseUrl, nextParams, hash)
}

function makeStableId(name        , method        , url        , idx        )         {
  const base = (name || `${method}-${url}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return base ? `${base}-${idx}` : `req-${idx}`
}

export function createEmptyRequest(idx = 1)                   {
  const rand = Math.random().toString(36).slice(2, 6)
  return {
    id: `request-${idx}-${rand}`,
    name: `Request ${idx}`,
    method: 'GET',
    url: 'http://localhost:3000/',
    headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
    body: '',
    bodyKind: 'raw',
    auth: { type: 'none' },
    expects: [],
    captures: [],
    comments: []
  }
}

export function parseExpectRule(raw        )             {
  const trimmed = raw.trim()
  const statusMatch = trimmed.match(/^status\s*(==|!=|<=|>=|<|>)?\s*(\d{3})$/i)
  if (statusMatch) {
    return {
      raw: trimmed,
      kind: 'status',
      operator: (statusMatch[1]                          ) || '==',
      expected: statusMatch[2]
    }
  }
  const timeMatch = trimmed.match(/^time\s*(<=|>=|<|>)\s*(\d+)\s*(?:ms)?$/i)
  if (timeMatch) {
    return {
      raw: trimmed,
      kind: 'time',
      operator: timeMatch[1]                          ,
      expected: timeMatch[2]
    }
  }
  const headerMatch = trimmed.match(/^header\s+(\S+)\s+(==|!=|contains|exists)\s*(.*)$/i)
  if (headerMatch) {
    return {
      raw: trimmed,
      kind: 'header',
      target: headerMatch[1].toLowerCase(),
      operator: headerMatch[2].toLowerCase()                          ,
      expected: stripQuotes(headerMatch[3].trim())
    }
  }
  const jsonPrefix = trimmed.match(/^json\s+/i)
  if (jsonPrefix && !/[\r\n]/.test(trimmed)) {
    const rest = trimmed.slice(jsonPrefix[0].length)
    let pos = 0
    let validPath = true
    while (pos < rest.length) {
      const ch = rest[pos]
      if (/\s/.test(ch)) break
      if (ch === '[') {
        pos += 1
        let quote                   = null
        let closed = false
        while (pos < rest.length) {
          const bc = rest[pos]
          if (quote) {
            if (bc === '\\') {
              pos += 2
              continue
            }
            if (bc === quote) quote = null
            pos += 1
            continue
          }
          if (bc === '"' || bc === "'") {
            quote = bc
            pos += 1
            continue
          }
          if (bc === ']') {
            pos += 1
            closed = true
            break
          }
          pos += 1
        }
        if (!closed) {
          validPath = false
          break
        }
      } else if (ch === '"' || ch === "'" || ch === ']') {
        validPath = false
        break
      } else {
        pos += 1
      }
    }
    const targetPath = rest.slice(0, pos)
    if (validPath && targetPath.length > 0) {
      const tail = rest.slice(pos).trim()
      const opMatch = tail.match(/^(==|!=|<=|>=|<|>|(?:contains|exists)\b)\s*(.*)$/i)
      if (!tail) {
        return {
          raw: trimmed,
          kind: 'json',
          target: targetPath,
          operator: 'exists',
          expected: ''
        }
      }
      if (opMatch) {
        return {
          raw: trimmed,
          kind: 'json',
          target: targetPath,
          operator: opMatch[1].toLowerCase()                          ,
          expected: stripQuotes((opMatch[2] || '').trim())
        }
      }
      return {
        raw: trimmed,
        kind: 'json',
        target: targetPath,
        operator: 'exists',
        expected: stripQuotes(tail)
      }
    }
  }
  const containsMatch = trimmed.match(/^contains\s+(.+)$/i)
  if (containsMatch) {
    return {
      raw: trimmed,
      kind: 'contains',
      operator: 'contains',
      expected: stripQuotes(containsMatch[1].trim())
    }
  }
  return {
    raw: trimmed,
    kind: 'contains',
    operator: 'contains',
    expected: stripQuotes(trimmed)
  }
}

function stripQuotes(s        )         {
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1)
  }
  return s
}

function extractAuthFromHeaders(
  headers               ,
  url        ,
  apiKeyHint                                          
)   
                  
                        
             
  {
  if (apiKeyHint) {
    if (apiKeyHint.in === 'header') {
      const idx = headers.findIndex(
        (h) => h.enabled && h.key.toLowerCase() === apiKeyHint.key.toLowerCase()
      )
      if (idx >= 0) {
        const value = headers[idx].value
        const rest = headers.filter((_, i) => i !== idx)
        return {
          auth: { type: 'apikey', in: 'header', key: apiKeyHint.key, value },
          headers: rest,
          url
        }
      }
      return {
        auth: { type: 'apikey', in: 'header', key: apiKeyHint.key, value: '' },
        headers,
        url
      }
    }
    if (apiKeyHint.in === 'query') {
      const { baseUrl, params, hash } = parseQueryParams(url)
      const pIdx = params.findIndex((p) => p.key === apiKeyHint.key)
      if (pIdx >= 0) {
        const value = params[pIdx].value
        const remaining = params.filter((_, i) => i !== pIdx)
        return {
          auth: { type: 'apikey', in: 'query', key: apiKeyHint.key, value },
          headers,
          url: buildUrlWithParams(baseUrl, remaining, hash)
        }
      }
      return {
        auth: { type: 'apikey', in: 'query', key: apiKeyHint.key, value: '' },
        headers,
        url
      }
    }
  }

  const authIdx = headers.findIndex(
    (h) => h.enabled && h.key.toLowerCase() === 'authorization'
  )
  if (authIdx === -1) {
    return { auth: { type: 'none' }, headers, url }
  }
  const val = headers[authIdx].value.trim()
  if (/^Bearer\s+/i.test(val)) {
    const token = val.replace(/^Bearer\s+/i, '').trim()
    const rest = headers.filter((h) => !(h.enabled && h.key.toLowerCase() === 'authorization'))
    return { auth: { type: 'bearer', token }, headers: rest, url }
  }
  if (/^Basic\s+/i.test(val)) {
    const raw = val.replace(/^Basic\s+/i, '').trim()
    let username = ''
    let password = ''
    if (raw.includes(':')) {
      const sep = raw.indexOf(':')
      username = raw.slice(0, sep)
      password = raw.slice(sep + 1)
    } else {
      try {
        const decoded = decodeBase64Utf8(raw)
        const sep = decoded.indexOf(':')
        if (sep >= 0) {
          username = decoded.slice(0, sep)
          password = decoded.slice(sep + 1)
        } else {
          username = decoded
        }
      } catch {
        return { auth: { type: 'none' }, headers, url }
      }
    }
    const rest = headers.filter((h) => !(h.enabled && h.key.toLowerCase() === 'authorization'))
    return { auth: { type: 'basic', username, password }, headers: rest, url }
  }
  return { auth: { type: 'none' }, headers, url }
}

function parseFormUrlEncoded(body        )                 {
  const rows                 = []
  for (const part of body.trim().split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq === -1) {
      rows.push({ key: safeDecode(part), value: '', kind: 'text', enabled: true })
    } else {
      rows.push({
        key: safeDecode(part.slice(0, eq)),
        value: safeDecode(part.slice(eq + 1)),
        kind: 'text',
        enabled: true
      })
    }
  }
  return rows
}

function parseMultipartBodyText(body        , contentType        )                 {
  const bMatch = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i)
  const boundary = bMatch ? bMatch[1] || bMatch[2] : ''
  const delim = boundary ? `--${boundary}` : /^--[A-Za-z0-9._-]+/m.exec(body)?.[0] || ''
  if (!delim) return []

  const chunks = body.split(delim).slice(1)
  const fields                 = []
  for (const chunk of chunks) {
    const trimmed = chunk.trim()
    if (!trimmed || trimmed === '--' || trimmed.startsWith('--\n')) continue
    const sepIdx = chunk.search(/\r?\n\r?\n/)
    if (sepIdx === -1) continue
    const partHeaders = chunk.slice(0, sepIdx)
    const partBody = chunk
      .slice(sepIdx)
      .replace(/^\r?\n\r?\n/, '')
      .replace(/\r?\n$/, '')
    const nameMatch = partHeaders.match(/name="([^"]+)"/i)
    if (!nameMatch) continue
    const key = nameMatch[1]
    const hasFilename = /;\s*filename=/i.test(partHeaders)
    const fileDirective = hasFilename ? partBody.trim().match(/^<\s+(.+)$/) : null
    if (fileDirective) {
      fields.push({ key, value: fileDirective[1].trim(), kind: 'file', enabled: true })
    } else {
      fields.push({ key, value: partBody, kind: 'text', enabled: true })
    }
  }
  return fields
}

function looksLikeGraphqlQuery(str        )          {
  return /^\s*(?:(?:query|mutation|subscription|fragment)\b|\{)/i.test(str)
}

function isLikelyBinaryFileToken(token        , contentTypeLower        )          {
  const t = token.trim()
  if (!t) return false
  // Path-like token: relative/absolute path prefix, directory separator, template variable, or file extension
  if (
    t.startsWith('./') ||
    t.startsWith('../') ||
    t.startsWith('.\\') ||
    t.startsWith('..\\') ||
    t.startsWith('/') ||
    t.includes('/') ||
    t.includes('\\') ||
    /^\{\{[^{}\s]+\}\}$/.test(t) ||
    /\.[A-Za-z0-9]{1,10}$/.test(t)
  ) {
    return true
  }
  // Or explicit non-text Content-Type (e.g. application/octet-stream, image/*)
  if (
    contentTypeLower &&
    !contentTypeLower.startsWith('text/') &&
    !contentTypeLower.includes('xml') &&
    !contentTypeLower.includes('json') &&
    !contentTypeLower.includes('html')
  ) {
    return true
  }
  return false
}

function detectBodyKindAndFields(
  body        ,
  headers               
)                                                                               {
  const ctRaw =
    headers.find((h) => h.enabled && h.key.toLowerCase() === 'content-type')?.value || ''
  const ct = ctRaw.toLowerCase()
  if (ct.includes('multipart/form-data')) {
    const parsed = parseMultipartBodyText(body, ctRaw)
    return {
      bodyKind: 'multipart',
      formFields: parsed.length > 0 ? parsed : [{ key: '', value: '', kind: 'text', enabled: true }]
    }
  }
  if (ct.includes('application/x-www-form-urlencoded')) {
    const parsed = parseFormUrlEncoded(body)
    return {
      bodyKind: 'form',
      formFields: parsed.length > 0 ? parsed : [{ key: '', value: '', kind: 'text', enabled: true }]
    }
  }
  if (ct.includes('application/graphql')) {
    return { bodyKind: 'graphql' }
  }
  const trimmed = body.trim()
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed)                           
      if (
        obj &&
        typeof obj === 'object' &&
        typeof obj.query === 'string' &&
        looksLikeGraphqlQuery(obj.query) &&
        Object.keys(obj).every((k) => k === 'query' || k === 'variables' || k === 'operationName')
      ) {
        return { bodyKind: 'graphql' }
      }
    } catch {
      // normal raw body
    }
  }
  if (trimmed && !/[\r\n]/.test(trimmed)) {
    const binMatch = trimmed.match(BINARY_BODY_RE)
    if (binMatch && isLikelyBinaryFileToken(binMatch[1], ct)) {
      return { bodyKind: 'binary', binaryFilePath: binMatch[1].trim() }
    }
  }
  return { bodyKind: 'raw' }
}

function isRequestDirectiveLine(trimmed        )          {
  return (
    EXPECT_RE.test(trimmed) ||
    SET_CAPTURE_RE.test(trimmed) ||
    SLEEP_RE.test(trimmed) ||
    RETRY_RE.test(trimmed) ||
    AUTH_APIKEY_RE.test(trimmed) ||
    AUTH_BEARER_RE.test(trimmed) ||
    AUTH_BASIC_RE.test(trimmed) ||
    AUTH_OAUTH2_RE.test(trimmed) ||
    AUTH_SIGV4_RE.test(trimmed) ||
    AUTH_DIGEST_RE.test(trimmed) ||
    AUTH_OAUTH1_RE.test(trimmed) ||
    AUTH_JSON_ANY_RE.test(trimmed) ||
    AUTH_NONE_RE.test(trimmed) ||
    AUTH_INHERIT_RE.test(trimmed) ||
    PATH_PARAM_RE.test(trimmed) ||
    DISABLED_PATH_PARAM_RE.test(trimmed) ||
    DISABLED_FORM_FIELD_RE.test(trimmed) ||
    PRE_SCRIPT_START_RE.test(trimmed) ||
    POST_SCRIPT_START_RE.test(trimmed) ||
    NAME_TAG_RE.test(trimmed)
  )
}

function isScriptClosingLine(trimmed        , fence               )          {
  if (fence) {
    return trimmed === `# ${fence}` || trimmed === fence
  }
  return END_SCRIPT_RE.test(trimmed)
}

function isRequestStartLine(trimmed        )          {
  return REQUEST_LINE_RE.test(trimmed) || BARE_URL_LINE_RE.test(trimmed)
}

export function parseHttpDocument(text        )               {
  const safeText = typeof text === 'string' ? text : String(text ?? '')
  const cleanText = safeText.replace(/^\uFEFF+/, '')
  const lines = cleanText.replace(/\r\n|\r/g, '\n').split('\n')
  const variables                = []
  const preamble           = []
  const requests                     = []
  const parseWarnings           = []
  let defaultAuth                                 

                        
                 
                   
   
  const sections               = []
  let current             = { title: '', lines: [] }
  let seenRequestOrDivider = false
  let inScriptBlock = false
  let scriptEndFence                = null
  let sectionHasRequestLine = false
  let sectionInBody = false

  for (const line of lines) {
    const trimmed = line.trim()

    if (inScriptBlock) {
      if (isScriptClosingLine(trimmed, scriptEndFence)) {
        inScriptBlock = false
        scriptEndFence = null
      }
      current.lines.push(line)
      continue
    }

    if (line.startsWith('###')) {
      if (current.lines.length > 0 || current.title) {
        sections.push(current)
      }
      current = { title: line.replace(/^#+\s*/, '').trim(), lines: [] }
      seenRequestOrDivider = true
      sectionHasRequestLine = false
      sectionInBody = false
      continue
    }

    if (!seenRequestOrDivider) {
      const defAuthMatch = trimmed.match(AUTH_DEFAULT_RE)
      if (defAuthMatch) {
        const parsedDef = parseDefaultAuthDirective(defAuthMatch[1].trim())
        if (parsedDef) {
          defaultAuth = parsedDef.type === 'none' ? undefined : parsedDef
        } else {
          parseWarnings.push(
            `Malformed # @auth-default directive: ${defAuthMatch[1].trim().slice(0, 80)}`
          )
        }
        continue
      }
      const varMatch = line.match(VAR_LINE_RE)
      if (varMatch) {
        variables.push({ key: varMatch[1], value: varMatch[2].trim(), enabled: true })
        continue
      }
      const disVarMatch = trimmed.match(DISABLED_VAR_LINE_RE)
      if (disVarMatch) {
        variables.push({ key: disVarMatch[1], value: disVarMatch[2].trim(), enabled: false })
        continue
      }
      if (isRequestStartLine(trimmed)) {
        seenRequestOrDivider = true
        sectionHasRequestLine = true
        current.lines.push(line)
        continue
      }
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')) {
        if (isRequestDirectiveLine(trimmed)) {
          seenRequestOrDivider = true
          const preM = trimmed.match(PRE_SCRIPT_START_RE)
          const postM = trimmed.match(POST_SCRIPT_START_RE)
          if (preM || postM) {
            inScriptBlock = true
            scriptEndFence = (preM?.[1] || postM?.[1] || null)
          }
          current.lines.push(line)
        } else if (trimmed !== '') {
          preamble.push(line)
        }
        continue
      }
    }

    if (!sectionInBody) {
      const preM = trimmed.match(PRE_SCRIPT_START_RE)
      const postM = trimmed.match(POST_SCRIPT_START_RE)
      if (preM || postM) {
        inScriptBlock = true
        scriptEndFence = preM?.[1] || postM?.[1] || null
        current.lines.push(line)
        continue
      }
    }

    if (!sectionHasRequestLine) {
      const inlineVar = line.match(VAR_LINE_RE)
      if (inlineVar) {
        variables.push({ key: inlineVar[1], value: inlineVar[2].trim(), enabled: true })
        continue
      }
      const inlineDisVar = trimmed.match(DISABLED_VAR_LINE_RE)
      if (inlineDisVar) {
        variables.push({ key: inlineDisVar[1], value: inlineDisVar[2].trim(), enabled: false })
        continue
      }
      if (isRequestStartLine(trimmed)) {
        sectionHasRequestLine = true
      }
    } else if (!sectionInBody && trimmed === '') {
      sectionInBody = true
    }

    current.lines.push(line)
  }

  if (current.lines.length > 0 || current.title) {
    sections.push(current)
  }

  let reqIdx = 0
  for (const sec of sections) {
    let name = sec.title
    const expects               = []
    const captures                = []
    const pathParams                = []
    const disabledFormFields                 = []
    const comments           = []
    const preScriptParts           = []
    const postScriptParts           = []
    let sleepMs                    
    let retryCount                    
    let retryDelayMs                    
    let apiKeyHint                                                     
    let explicitAuth                        
    let method                    = null
    let url = ''
    const rawHeaders                = []
    const bodyLines           = []

    let phase                                = 'before'
    let activeScript                        = null
    let activeScriptFence                = null
    let scriptBuf           = []

    const flushScript = () => {
      if (!activeScript) return
      const joined = scriptBuf.join('\n')
      if (activeScript === 'pre') preScriptParts.push(joined)
      else postScriptParts.push(joined)
      activeScript = null
      activeScriptFence = null
      scriptBuf = []
    }

    const tryParseCommonDirective = (trimmedLine        )          => {
      const exp = trimmedLine.match(EXPECT_RE)
      if (exp) {
        expects.push(parseExpectRule(exp[1]))
        return true
      }
      const cap = trimmedLine.match(SET_CAPTURE_RE)
      if (cap) {
        captures.push({ raw: `${cap[1]} = ${cap[2]}`, varName: cap[1], jsonPath: cap[2] })
        return true
      }
      const pp = trimmedLine.match(PATH_PARAM_RE)
      if (pp) {
        pathParams.push({ key: pp[1], value: pp[2].trim(), enabled: true })
        return true
      }
      const dpp = trimmedLine.match(DISABLED_PATH_PARAM_RE)
      if (dpp) {
        pathParams.push({ key: dpp[1], value: dpp[2].trim(), enabled: false })
        return true
      }
      const dff = trimmedLine.match(DISABLED_FORM_FIELD_RE)
      if (dff) {
        try {
          const parsed = JSON.parse(dff[1])                         
          if (parsed && typeof parsed.key === 'string') {
            disabledFormFields.push({
              key: parsed.key,
              value: String(parsed.value ?? ''),
              kind: parsed.kind === 'file' ? 'file' : 'text',
              enabled: false
            })
          }
        } catch {
          parseWarnings.push(`Malformed # @form-disabled directive JSON: ${dff[1].slice(0, 80)}`)
        }
        return true
      }
      const preM = trimmedLine.match(PRE_SCRIPT_START_RE)
      if (preM) {
        activeScript = 'pre'
        activeScriptFence = preM[1] || null
        scriptBuf = []
        return true
      }
      const postM = trimmedLine.match(POST_SCRIPT_START_RE)
      if (postM) {
        activeScript = 'post'
        activeScriptFence = postM[1] || null
        scriptBuf = []
        return true
      }
      const slp = trimmedLine.match(SLEEP_RE)
      if (slp) {
        const val = Number(slp[1]) * ((slp[2] || '').toLowerCase() === 's' ? 1000 : 1)
        sleepMs = Math.min(60_000, Math.max(0, Math.round(val)))
        return true
      }
      const rty = trimmedLine.match(RETRY_RE)
      if (rty) {
        retryCount = Math.min(10, Math.max(0, Math.round(Number(rty[1]))))
        if (rty[2]) {
          const dVal = Number(rty[2]) * ((rty[3] || '').toLowerCase() === 's' ? 1000 : 1)
          retryDelayMs = Math.min(30_000, Math.max(50, Math.round(dVal)))
        }
        return true
      }
      const ak = trimmedLine.match(AUTH_APIKEY_RE)
      if (ak) {
        apiKeyHint = { in: ak[1].toLowerCase()                      , key: ak[2].trim() }
        return true
      }
      const brM = trimmedLine.match(AUTH_BEARER_RE)
      if (brM) {
        explicitAuth = { type: 'bearer', token: (brM[1] || '').trim() }
        return true
      }
      const baM = trimmedLine.match(AUTH_BASIC_RE)
      if (baM) {
        const raw = (baM[1] || '').trim()
        if (!raw) {
          explicitAuth = { type: 'basic', username: '', password: '' }
        } else if (raw.includes(':')) {
          const sep = raw.indexOf(':')
          explicitAuth = { type: 'basic', username: raw.slice(0, sep), password: raw.slice(sep + 1) }
        } else {
          try {
            const decoded = decodeBase64Utf8(raw)
            const sep = decoded.indexOf(':')
            explicitAuth = {
              type: 'basic',
              username: sep >= 0 ? decoded.slice(0, sep) : decoded,
              password: sep >= 0 ? decoded.slice(sep + 1) : ''
            }
          } catch {
            explicitAuth = { type: 'basic', username: raw, password: '' }
          }
        }
        return true
      }
      const oa = trimmedLine.match(AUTH_OAUTH2_RE)
      if (oa) {
        const parsedOauth = parseOAuth2Directive(oa[1])
        if (parsedOauth) explicitAuth = parsedOauth
        else parseWarnings.push(`Malformed # @auth oauth2 JSON in "${name || 'request'}": ${oa[1].slice(0, 80)}`)
        return true
      }
      const sv4 = trimmedLine.match(AUTH_SIGV4_RE)
      if (sv4) {
        const parsedSigV4 = parseAwsSigV4Directive(sv4[1])
        if (parsedSigV4) explicitAuth = parsedSigV4
        else parseWarnings.push(`Malformed # @auth aws-sigv4 JSON in "${name || 'request'}": ${sv4[1].slice(0, 80)}`)
        return true
      }
      const dig = trimmedLine.match(AUTH_DIGEST_RE)
      if (dig) {
        const parsedDigest = parseDigestDirective(dig[1])
        if (parsedDigest) explicitAuth = parsedDigest
        else parseWarnings.push(`Malformed # @auth digest JSON in "${name || 'request'}": ${dig[1].slice(0, 80)}`)
        return true
      }
      const oa1 = trimmedLine.match(AUTH_OAUTH1_RE)
      if (oa1) {
        const parsedOAuth1 = parseOAuth1Directive(oa1[1])
        if (parsedOAuth1) explicitAuth = parsedOAuth1
        else parseWarnings.push(`Malformed # @auth oauth1 JSON in "${name || 'request'}": ${oa1[1].slice(0, 80)}`)
        return true
      }
      const badJsonAuth = trimmedLine.match(AUTH_JSON_ANY_RE)
      if (badJsonAuth) {
        parseWarnings.push(
          `Malformed # @auth ${badJsonAuth[1].toLowerCase()} directive in "${name || 'request'}": ${badJsonAuth[2].slice(0, 80)}`
        )
        return true
      }
      if (AUTH_NONE_RE.test(trimmedLine)) {
        explicitAuth = { type: 'none' }
        return true
      }
      if (AUTH_INHERIT_RE.test(trimmedLine)) {
        explicitAuth = { type: 'inherit' }
        return true
      }
      return false
    }

    for (let i = 0; i < sec.lines.length; i++) {
      const line = sec.lines[i]
      const trimmed = line.trim()

      if (activeScript !== null) {
        if (isScriptClosingLine(trimmed, activeScriptFence)) {
          flushScript()
        } else {
          scriptBuf.push(line)
        }
        continue
      }

      if (phase === 'before') {
        if (!trimmed) continue
        if (tryParseCommonDirective(trimmed)) continue
        const nameTag = trimmed.match(NAME_TAG_RE)
        if (nameTag) {
          name = nameTag[1].trim()
          continue
        }
        if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
          comments.push(line)
          continue
        }
        const reqMatch = trimmed.match(REQUEST_LINE_RE)
        if (reqMatch) {
          const m = reqMatch[1].toUpperCase()              
          method = HTTP_METHODS.has(m) ? m : 'GET'
          url = reqMatch[2]
          phase = 'headers'
          continue
        }
        if (BARE_URL_LINE_RE.test(trimmed)) {
          method = 'GET'
          url = trimmed
          phase = 'headers'
          continue
        }
        comments.push(line)
        continue
      }

      if (phase === 'headers') {
        if (!trimmed) {
          phase = 'body'
          continue
        }
        if ((trimmed.startsWith('?') || trimmed.startsWith('&')) && rawHeaders.length === 0) {
          url += trimmed
          continue
        }
        if (trimmed.startsWith('//')) {
          comments.push(line)
          continue
        }
        if (trimmed.startsWith('#')) {
          if (tryParseCommonDirective(trimmed)) continue
          const disabledHdr = trimmed.slice(1).trim().match(HEADER_RE)
          if (disabledHdr && !trimmed.toLowerCase().startsWith('# @')) {
            rawHeaders.push({
              key: disabledHdr[1].trim(),
              value: disabledHdr[2].trim(),
              enabled: false
            })
            continue
          }
          comments.push(line)
          continue
        }
        const hdr = line.match(HEADER_RE)
        if (hdr) {
          rawHeaders.push({
            key: hdr[1].trim(),
            value: hdr[2].trim(),
            enabled: true
          })
          continue
        }
        phase = 'body'
        bodyLines.push(line)
        continue
      }

      bodyLines.push(line)
    }

    flushScript()

    if (!method && !url && !name) continue

    reqIdx += 1
    const resolvedMethod             = method || 'GET'
    const resolvedName = name || `${resolvedMethod} ${shortenUrlForName(url || '/')}`
    let extracted                                                           
    if (explicitAuth) {
      extracted = { auth: explicitAuth, headers: rawHeaders, url: url || '' }
    } else {
      extracted = extractAuthFromHeaders(rawHeaders, url || '', apiKeyHint)
      if (extracted.auth.type === 'none' && defaultAuth && defaultAuth.type !== 'none') {
        extracted = { ...extracted, auth: { type: 'inherit' } }
      }
    }
    const rawBody = bodyLines.join('\n').replace(/\n+$/, '')
    const detected = detectBodyKindAndFields(rawBody, extracted.headers)
    const bodyKind = detected.bodyKind
    let formFields = detected.formFields
    const binaryFilePath = detected.binaryFilePath
    if (disabledFormFields.length > 0 && (bodyKind === 'form' || bodyKind === 'multipart')) {
      const existingNonEmpty = (formFields || []).filter((f) => f.key.trim() !== '' || f.value !== '')
      formFields = [...existingNonEmpty, ...disabledFormFields]
    }
    const body = bodyKind === 'binary' ? '' : rawBody
    const preScript = preScriptParts.join('\n').slice(0, MAX_SCRIPT_CHARS)
    const postScript = postScriptParts.join('\n').slice(0, MAX_SCRIPT_CHARS)

    requests.push({
      id: makeStableId(resolvedName, resolvedMethod, extracted.url, reqIdx),
      name: resolvedName,
      method: resolvedMethod,
      url: extracted.url,
      headers: extracted.headers,
      ...(pathParams.length > 0 ? { pathParams } : {}),
      body,
      bodyKind,
      ...(binaryFilePath ? { binaryFilePath } : {}),
      ...(formFields ? { formFields } : {}),
      auth: extracted.auth,
      expects,
      captures,
      ...(preScript.trim() ? { preScript } : {}),
      ...(postScript.trim() ? { postScript } : {}),
      ...(sleepMs ? { sleepMs } : {}),
      ...(retryCount ? { retryCount } : {}),
      ...(retryDelayMs && retryCount ? { retryDelayMs } : {}),
      comments
    })
  }

  return {
    variables,
    requests,
    preamble,
    ...(defaultAuth ? { defaultAuth } : {}),
    ...(parseWarnings.length > 0 ? { parseWarnings } : {})
  }
}

function shortenUrlForName(url        )         {
  const cleaned = url.replace(/^https?:\/\/[^/]+/i, '').replace(/^\{\{[^}]+\}\}/, '')
  return cleaned.slice(0, 42) || url.slice(0, 42) || 'Untitled'
}

function pickMultipartBoundary(
  fields                ,
  headers               
)         {
  const existingCt = headers.find(
    (h) => h.enabled && h.key.trim().toLowerCase() === 'content-type'
  )?.value
  const existingMatch = existingCt?.match(/boundary=(?:"([^"]+)"|([^\s;]+))/i)
  const preferred = (existingMatch?.[1] || existingMatch?.[2] || '').trim()
  const collides = (b        ) =>
    fields.some((f) => f.enabled && f.kind !== 'file' && f.value.includes(`--${b}`))
  if (preferred && !/[\r\n"\s;,]/.test(preferred) && !collides(preferred)) {
    return preferred
  }
  if (!collides(DEFAULT_MULTIPART_BOUNDARY)) {
    return DEFAULT_MULTIPART_BOUNDARY
  }
  let suffix = 1
  while (collides(`${DEFAULT_MULTIPART_BOUNDARY}_${suffix}`)) {
    suffix += 1
  }
  return `${DEFAULT_MULTIPART_BOUNDARY}_${suffix}`
}

function serializeMultipartFields(
  fields                ,
  boundary = DEFAULT_MULTIPART_BOUNDARY
)         {
  const lines           = []
  for (const f of fields) {
    if (!f.enabled || !f.key.trim()) continue
    const cleanKey = f.key.trim().replace(/["\r\n]/g, '')
    lines.push(`--${boundary}`)
    if (f.kind === 'file') {
      const filePath = f.value.replace(/^@/, '').trim()
      const fileName = (filePath.split(/[\\/]/).pop() || 'upload').replace(/["\r\n]/g, '')
      lines.push(`Content-Disposition: form-data; name="${cleanKey}"; filename="${fileName}"`)
      lines.push('')
      lines.push(`< ${filePath}`)
    } else {
      lines.push(`Content-Disposition: form-data; name="${cleanKey}"`)
      lines.push('')
      lines.push(f.value)
    }
  }
  lines.push(`--${boundary}--`)
  return lines.join('\n')
}

function serializeOAuth2Payload(auth                                         )         {
  const cleanOauth                         = {
    tokenUrl: auth.tokenUrl,
    grantType: auth.grantType,
    clientId: auth.clientId,
    clientSecret: auth.clientSecret
  }
  if (auth.authUrl) cleanOauth.authUrl = auth.authUrl
  if (auth.deviceAuthUrl) cleanOauth.deviceAuthUrl = auth.deviceAuthUrl
  if (auth.redirectUri) cleanOauth.redirectUri = auth.redirectUri
  if (auth.refreshToken) cleanOauth.refreshToken = auth.refreshToken
  if (auth.scope) cleanOauth.scope = auth.scope
  if (auth.audience) cleanOauth.audience = auth.audience
  return JSON.stringify(cleanOauth)
}

function serializeAwsSigV4Payload(auth                                            )         {
  const clean                                   = {
    accessKeyId: auth.accessKeyId,
    secretAccessKey: auth.secretAccessKey,
    region: auth.region,
    service: auth.service
  }
  if (auth.sessionToken) clean.sessionToken = auth.sessionToken
  if (auth.unsignedPayload) clean.unsignedPayload = true
  return JSON.stringify(clean)
}

function serializeDigestPayload(auth                                         )         {
  const clean                         = {
    username: auth.username,
    password: auth.password
  }
  if (auth.algorithm) clean.algorithm = auth.algorithm
  return JSON.stringify(clean)
}

function serializeOAuth1Payload(auth                                         )         {
  const clean                         = {
    consumerKey: auth.consumerKey,
    consumerSecret: auth.consumerSecret
  }
  if (auth.token) clean.token = auth.token
  if (auth.tokenSecret) clean.tokenSecret = auth.tokenSecret
  if (auth.signatureMethod) clean.signatureMethod = auth.signatureMethod
  return JSON.stringify(clean)
}

function serializeDefaultAuthDirective(auth                      )         {
  if (!auth || auth.type === 'none') return ''
  if (auth.type === 'bearer' && auth.token.trim()) {
    return `# @auth-default bearer ${auth.token.trim()}`
  }
  if (auth.type === 'basic' && (auth.username || auth.password)) {
    if (auth.username.includes('{{') || auth.password.includes('{{')) {
      return `# @auth-default basic ${auth.username}:${auth.password}`
    }
    return `# @auth-default basic ${encodeBase64Utf8(`${auth.username}:${auth.password}`)}`
  }
  if (auth.type === 'apikey' && auth.key.trim()) {
    return `# @auth-default apikey ${auth.in} ${auth.key.trim()}${auth.value ? ` ${auth.value}` : ''}`
  }
  if (auth.type === 'oauth2') {
    return `# @auth-default oauth2 ${serializeOAuth2Payload(auth)}`
  }
  if (auth.type === 'aws-sigv4') {
    return `# @auth-default aws-sigv4 ${serializeAwsSigV4Payload(auth)}`
  }
  if (auth.type === 'digest') {
    return `# @auth-default digest ${serializeDigestPayload(auth)}`
  }
  if (auth.type === 'oauth1') {
    return `# @auth-default oauth1 ${serializeOAuth1Payload(auth)}`
  }
  return ''
}

function serializeScriptBlock(
  out          ,
  tag                              ,
  rawScript        
)       {
  const normalized = rawScript.replace(/\r\n|\r/g, '\n')
  if (!normalized.trim()) return
  if (/^\s*#\s*@end-script\s*$/im.test(normalized)) {
    let fence = 'END_SCRIPT_FENCE'
    let counter = 1
    while (normalized.includes(fence)) {
      fence = `END_SCRIPT_FENCE_${counter++}`
    }
    out.push(`# @${tag} <<<${fence}`)
    out.push(normalized)
    out.push(`# ${fence}`)
  } else {
    out.push(`# @${tag}`)
    out.push(normalized)
    out.push('# @end-script')
  }
}

export function serializeHttpDocument(doc              )         {
  const out           = []
  const hasDefaultAuth = Boolean(doc.defaultAuth && doc.defaultAuth.type !== 'none')

  if (doc.preamble.length > 0) {
    for (const line of doc.preamble) out.push(line)
    out.push('')
  }

  const nonEmptyVars = doc.variables.filter((v) => v.key.trim() !== '')
  if (nonEmptyVars.length > 0) {
    for (const v of nonEmptyVars) {
      if (v.enabled) out.push(`@${v.key.trim()} = ${v.value}`)
      else out.push(`# @var-disabled ${v.key.trim()} = ${v.value}`)
    }
    out.push('')
  }

  const defaultAuthLine = serializeDefaultAuthDirective(doc.defaultAuth)
  if (defaultAuthLine) {
    out.push(defaultAuthLine)
    out.push('')
  }

  for (let i = 0; i < doc.requests.length; i++) {
    const req = doc.requests[i]
    if (i > 0) out.push('')
    out.push(`### ${req.name || `Request ${i + 1}`}`)
    for (const c of req.comments) {
      if (c.trim()) out.push(c)
    }
    for (const pp of req.pathParams || []) {
      if (!pp.key.trim()) continue
      if (pp.enabled) out.push(`# @path ${pp.key.trim()} = ${pp.value}`)
      else out.push(`# @path-disabled ${pp.key.trim()} = ${pp.value}`)
    }
    for (const exp of req.expects) {
      if (exp.raw.trim()) out.push(`# @expect ${exp.raw.trim()}`)
    }
    for (const cap of req.captures || []) {
      if (cap.varName.trim() && cap.jsonPath.trim()) {
        out.push(`# @set ${cap.varName.trim()} = ${cap.jsonPath.trim()}`)
      }
    }
    if (req.sleepMs && req.sleepMs > 0) {
      out.push(`# @sleep ${Math.min(60_000, Math.round(req.sleepMs))}ms`)
    }
    if (req.retryCount && req.retryCount > 0) {
      const cnt = Math.min(10, Math.round(req.retryCount))
      const dly =
        req.retryDelayMs && req.retryDelayMs > 0
          ? ` ${Math.min(30_000, Math.max(50, Math.round(req.retryDelayMs)))}ms`
          : ''
      out.push(`# @retry ${cnt}${dly}`)
    }
    if (req.auth.type === 'apikey' && req.auth.key.trim()) {
      out.push(`# @auth apikey ${req.auth.in} ${req.auth.key.trim()}`)
    } else if (req.auth.type === 'bearer' && !req.auth.token.trim()) {
      out.push('# @auth bearer')
    } else if (req.auth.type === 'basic' && !req.auth.username && !req.auth.password) {
      out.push('# @auth basic')
    } else if (req.auth.type === 'oauth2') {
      out.push(`# @auth oauth2 ${serializeOAuth2Payload(req.auth)}`)
    } else if (req.auth.type === 'aws-sigv4') {
      out.push(`# @auth aws-sigv4 ${serializeAwsSigV4Payload(req.auth)}`)
    } else if (req.auth.type === 'digest') {
      out.push(`# @auth digest ${serializeDigestPayload(req.auth)}`)
    } else if (req.auth.type === 'oauth1') {
      out.push(`# @auth oauth1 ${serializeOAuth1Payload(req.auth)}`)
    } else if (req.auth.type === 'none' && hasDefaultAuth) {
      out.push('# @auth none')
    } else if (req.auth.type === 'inherit' && !hasDefaultAuth) {
      out.push('# @auth inherit')
    }
    if ((req.bodyKind === 'form' || req.bodyKind === 'multipart') && req.formFields) {
      for (const f of req.formFields) {
        if (!f.enabled && f.key.trim()) {
          out.push(
            `# @form-disabled ${JSON.stringify({ key: f.key, value: f.value, kind: f.kind })}`
          )
        }
      }
    }
    if (req.preScript && req.preScript.trim()) {
      serializeScriptBlock(out, 'pre-script', req.preScript)
    }
    if (req.postScript && req.postScript.trim()) {
      serializeScriptBlock(out, 'post-script', req.postScript)
    }

    let finalUrl = req.url.trim()
    if (req.auth.type === 'apikey' && req.auth.in === 'query' && req.auth.key.trim()) {
      finalUrl = upsertQueryParamSafe(finalUrl, req.auth.key.trim(), req.auth.value)
    }

    if (!finalUrl) {
      continue
    }

    out.push(`${req.method} ${finalUrl}`)

    const emitsAuthHeader =
      (req.auth.type === 'bearer' && Boolean(req.auth.token.trim())) ||
      (req.auth.type === 'basic' && Boolean(req.auth.username || req.auth.password))

    if (req.auth.type === 'bearer' && req.auth.token.trim()) {
      out.push(`Authorization: Bearer ${req.auth.token.trim()}`)
    } else if (req.auth.type === 'basic' && (req.auth.username || req.auth.password)) {
      if (req.auth.username.includes('{{') || req.auth.password.includes('{{')) {
        out.push(`Authorization: Basic ${req.auth.username}:${req.auth.password}`)
      } else {
        const pair = `${req.auth.username}:${req.auth.password}`
        out.push(`Authorization: Basic ${encodeBase64Utf8(pair)}`)
      }
    } else if (req.auth.type === 'apikey' && req.auth.in === 'header' && req.auth.key.trim()) {
      out.push(`${req.auth.key.trim()}: ${req.auth.value}`)
    }

    const apiKeyHeaderLower =
      req.auth.type === 'apikey' && req.auth.in === 'header' && req.auth.key.trim()
        ? req.auth.key.trim().toLowerCase()
        : null

    let bodyToWrite = req.body.replace(/\r\n|\r/g, '\n')
    let overrideContentType                = null
    if (req.bodyKind === 'binary' && req.binaryFilePath?.trim()) {
      bodyToWrite = `< ${req.binaryFilePath.trim()}`
    } else if (req.bodyKind === 'form' && req.formFields) {
      overrideContentType = 'application/x-www-form-urlencoded'
      bodyToWrite = req.formFields
        .filter((f) => f.enabled && f.key.trim())
        .map(
          (f) =>
            `${encodePreservingTemplates(f.key.trim())}=${encodePreservingTemplates(f.value)}`
        )
        .join('&')
    } else if (req.bodyKind === 'multipart' && req.formFields) {
      const activeFields = req.formFields.filter((f) => f.enabled && f.key.trim())
      const boundary = pickMultipartBoundary(activeFields, req.headers || [])
      overrideContentType = `multipart/form-data; boundary=${boundary}`
      bodyToWrite = activeFields.length > 0 ? serializeMultipartFields(activeFields, boundary) : ''
    }

    let wroteCt = false
    for (const h of req.headers) {
      if (!h.key.trim()) continue
      const lower = h.key.trim().toLowerCase()
      if (emitsAuthHeader && lower === 'authorization' && h.enabled) {
        continue
      }
      if (apiKeyHeaderLower && lower === apiKeyHeaderLower && h.enabled) {
        continue
      }
      if (overrideContentType && lower === 'content-type' && h.enabled) {
        out.push(`Content-Type: ${overrideContentType}`)
        wroteCt = true
        continue
      }
      if (h.enabled) out.push(`${h.key.trim()}: ${h.value}`)
      else out.push(`# ${h.key.trim()}: ${h.value}`)
    }
    if (overrideContentType && !wroteCt) {
      out.push(`Content-Type: ${overrideContentType}`)
    }

    if (bodyToWrite.trim().length > 0) {
      out.push('')
      out.push(bodyToWrite)
    }
  }

  return out.join('\n') + '\n'
}

function randomUuid()         {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

function parseOAuth2Directive(jsonStr        )                                                 {
  try {
    const p = JSON.parse(jsonStr)                                                    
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
  } catch {
    return null
  }
}

function parseAwsSigV4Directive(
  jsonStr        
)                                                    {
  try {
    const p = JSON.parse(jsonStr)                                                       
    return {
      type: 'aws-sigv4',
      accessKeyId: String(p.accessKeyId || ''),
      secretAccessKey: String(p.secretAccessKey || ''),
      ...(p.sessionToken ? { sessionToken: String(p.sessionToken) } : {}),
      region: String(p.region || ''),
      service: String(p.service || ''),
      ...(p.unsignedPayload === true ? { unsignedPayload: true } : {})
    }
  } catch {
    return null
  }
}

function parseDigestDirective(jsonStr        )                                                 {
  try {
    const p = JSON.parse(jsonStr)                                                    
    const alg = p.algorithm === 'SHA-256' ? 'SHA-256' : p.algorithm === 'MD5' ? 'MD5' : undefined
    return {
      type: 'digest',
      username: String(p.username || ''),
      password: String(p.password || ''),
      ...(alg ? { algorithm: alg } : {})
    }
  } catch {
    return null
  }
}

function parseOAuth1Directive(jsonStr        )                                                 {
  try {
    const p = JSON.parse(jsonStr)                                                    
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

function parseDefaultAuthDirective(rest        )                             {
  if (/^none$/i.test(rest)) return { type: 'none' }
  const bearerMatch = rest.match(/^bearer\s+(.+)$/i)
  if (bearerMatch) return { type: 'bearer', token: bearerMatch[1].trim() }
  const basicMatch = rest.match(/^basic\s+(.+)$/i)
  if (basicMatch) {
    const raw = basicMatch[1].trim()
    if (raw.includes(':')) {
      const sep = raw.indexOf(':')
      return { type: 'basic', username: raw.slice(0, sep), password: raw.slice(sep + 1) }
    }
    try {
      const decoded = decodeBase64Utf8(raw)
      const sep = decoded.indexOf(':')
      return {
        type: 'basic',
        username: sep >= 0 ? decoded.slice(0, sep) : decoded,
        password: sep >= 0 ? decoded.slice(sep + 1) : ''
      }
    } catch {
      return { type: 'basic', username: raw, password: '' }
    }
  }
  const apikeyMatch = rest.match(/^apikey\s+(header|query)\s+(\S+)(?:\s+(.*))?$/i)
  if (apikeyMatch) {
    return {
      type: 'apikey',
      in: apikeyMatch[1].toLowerCase() === 'query' ? 'query' : 'header',
      key: apikeyMatch[2].trim(),
      value: (apikeyMatch[3] || '').trim()
    }
  }
  const oauth2Match = rest.match(/^oauth2\s+(\{.+\})$/i)
  if (oauth2Match) return parseOAuth2Directive(oauth2Match[1])
  const sigv4Match = rest.match(/^aws-sigv4\s+(\{.+\})$/i)
  if (sigv4Match) return parseAwsSigV4Directive(sigv4Match[1])
  const digestMatch = rest.match(/^digest\s+(\{.+\})$/i)
  if (digestMatch) return parseDigestDirective(digestMatch[1])
  const oauth1Match = rest.match(/^oauth1\s+(\{.+\})$/i)
  if (oauth1Match) return parseOAuth1Directive(oauth1Match[1])
  return null
}

                                         
                                                              
                                   
                                                                    
 

function evalTemplateExpr(
  full        ,
  expr        ,
  variables                        ,
  options                         ,
  depth = 0
)         {
  const trimmed = expr.trim()
  if (trimmed === '$timestamp') return String(Math.floor(Date.now() / 1000))
  if (trimmed === '$isoTimestamp') return new Date().toISOString()
  if (trimmed === '$guid' || trimmed === '$uuid') return randomUuid()
  if (trimmed === '$randomEmail') {
    const first =
      RANDOM_FIRST_NAMES[Math.floor(Math.random() * RANDOM_FIRST_NAMES.length)].toLowerCase()
    const last =
      RANDOM_LAST_NAMES[Math.floor(Math.random() * RANDOM_LAST_NAMES.length)].toLowerCase()
    const num = Math.floor(Math.random() * 900) + 100
    return `${first}.${last}${num}@example.com`
  }
  if (trimmed === '$randomName') {
    const first = RANDOM_FIRST_NAMES[Math.floor(Math.random() * RANDOM_FIRST_NAMES.length)]
    const last = RANDOM_LAST_NAMES[Math.floor(Math.random() * RANDOM_LAST_NAMES.length)]
    return `${first} ${last}`
  }
  if (trimmed === '$randomFloat' || trimmed.startsWith('$randomFloat ')) {
    const parts = trimmed.split(/\s+/)
    const hasRange = parts.length >= 3
    const min = hasRange ? Number(parts[1]) : 0
    const max = hasRange ? Number(parts[2]) : 1
    const decRaw = parts.length >= 4 ? Number(parts[3]) : hasRange ? 2 : 4
    const decimals = Number.isFinite(decRaw) ? Math.min(10, Math.max(0, Math.round(decRaw))) : 4
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return (min + Math.random() * (max - min)).toFixed(decimals)
    }
    return Math.random().toFixed(4)
  }
  if (trimmed.startsWith('$randomInt')) {
    const parts = trimmed.split(/\s+/)
    const min = parts.length >= 3 ? Number(parts[1]) : 0
    const max = parts.length >= 3 ? Number(parts[2]) : 1000
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return String(Math.floor(Math.random() * (max - min + 1)) + min)
    }
    return String(Math.floor(Math.random() * 1000))
  }
  if (trimmed.startsWith('$base64 ')) {
    const payload = resolveTemplateDepth(trimmed.slice(8), variables, options, depth + 1)
    return encodeBase64Utf8(payload)
  }
  if (trimmed.startsWith('$sha256 ') && options?.sha256) {
    const payload = resolveTemplateDepth(trimmed.slice(8), variables, options, depth + 1)
    return options.sha256(payload)
  }
  if (trimmed.startsWith('$env ')) {
    const envKey = trimmed.slice(5).trim()
    if (Object.prototype.hasOwnProperty.call(variables, envKey)) {
      return variables[envKey]
    }
    return full
  }
  if (trimmed.startsWith('$hmac ') && options?.hmac) {
    const m = trimmed.match(/^\$hmac\s+(sha256|sha512|sha1)\s+(\S+)\s+([\s\S]+)$/i)
    if (m) {
      const alg = m[1].toLowerCase()
      const secretKey = m[2].trim()
      const secretVal = Object.prototype.hasOwnProperty.call(variables, secretKey)
        ? variables[secretKey]
        : secretKey
      const dataVal = resolveTemplateDepth(m[3].trim(), variables, options, depth + 1)
      return options.hmac(alg, secretVal, dataVal)
    }
  }
  if (trimmed.startsWith('$jwt ') && options?.jwt) {
    const m = trimmed.match(/^\$jwt\s+(HS256|HS384|HS512|RS256|ES256)\s+(\S+)\s+([\s\S]+)$/i)
    if (m) {
      const alg = m[1].toUpperCase()
      const secretKey = m[2].trim()
      const secretVal = Object.prototype.hasOwnProperty.call(variables, secretKey)
        ? variables[secretKey]
        : secretKey
      const payloadVal = resolveTemplateDepth(m[3].trim(), variables, options, depth + 1)
      try {
        return options.jwt(alg, secretVal, payloadVal)
      } catch (err) {
        throw new Error(
          `{{$jwt ${alg}}} signing failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err }
        )
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(variables, trimmed)) {
    return variables[trimmed]
  }
  return full
}

function resolveTemplateDepth(
  input        ,
  variables                        ,
  options                         ,
  depth = 0
)         {
  if (!input || !input.includes('{{') || depth > 5) return input
  let out = ''
  let i = 0
  while (i < input.length) {
    const open = input.indexOf('{{', i)
    if (open === -1) {
      out += input.slice(i)
      break
    }
    out += input.slice(i, open)
    let nest = 1
    let singleBraces = 0
    let inQuote = false
    let escaped = false
    let j = open + 2
    while (j < input.length && nest > 0) {
      const ch = input[j]
      if (ch === '{' && input[j + 1] === '{') {
        nest += 1
        j += 2
        continue
      }
      if (ch === '}' && input[j + 1] === '}') {
        if (nest === 1 && !inQuote && singleBraces > 0) {
          singleBraces -= 1
          j += 1
        } else {
          nest -= 1
          j += 2
        }
        continue
      }
      if (inQuote) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inQuote = false
        j += 1
        continue
      }
      if (ch === '"' && singleBraces > 0) {
        inQuote = true
        j += 1
        continue
      }
      if (ch === '{') singleBraces += 1
      else if (ch === '}' && singleBraces > 0) singleBraces -= 1
      j += 1
    }
    if (nest !== 0) {
      out += input.slice(open)
      break
    }
    const full = input.slice(open, j)
    const inner = input.slice(open + 2, j - 2)
    out += evalTemplateExpr(full, inner, variables, options, depth)
    i = j
  }
  return out
}

export function resolveTemplate(
  input        ,
  variables                        ,
  options                         
)         {
  return resolveTemplateDepth(input, variables, options, 0)
}

function splitUrlPathname(url        )                                                       {
  const qIdx = url.indexOf('?')
  const hIdx = url.indexOf('#')
  let suffixStart = url.length
  if (qIdx >= 0 && qIdx < suffixStart) suffixStart = qIdx
  if (hIdx >= 0 && hIdx < suffixStart) suffixStart = hIdx
  const before = url.slice(0, suffixStart)
  const suffix = url.slice(suffixStart)

  const schemeMatch = before.match(/^https?:\/\//i)
  if (schemeMatch) {
    const slashIdx = before.indexOf('/', schemeMatch[0].length)
    if (slashIdx === -1) return { prefix: before, pathname: '', suffix }
    return { prefix: before.slice(0, slashIdx), pathname: before.slice(slashIdx), suffix }
  }

  if (before.startsWith('{{')) {
    let nest = 1
    let idx = 2
    while (idx < before.length && nest > 0) {
      if (before[idx] === '{' && before[idx + 1] === '{') {
        nest += 1
        idx += 2
      } else if (before[idx] === '}' && before[idx + 1] === '}') {
        nest -= 1
        idx += 2
      } else {
        idx += 1
      }
    }
    const slashIdx = before.indexOf('/', idx)
    if (slashIdx === -1) return { prefix: before, pathname: '', suffix }
    return { prefix: before.slice(0, slashIdx), pathname: before.slice(slashIdx), suffix }
  }

  if (before.startsWith('/')) {
    return { prefix: '', pathname: before, suffix }
  }

  const slashIdx = before.indexOf('/')
  if (slashIdx === -1) return { prefix: before, pathname: '', suffix }
  return { prefix: before.slice(0, slashIdx), pathname: before.slice(slashIdx), suffix }
}

function scanPathnameParams(
  pathname        ,
  onParam                                            
)         {
  if (!pathname) return ''
  let out = ''
  let i = 0
  while (i < pathname.length) {
    if (pathname[i] === '{' && pathname[i + 1] === '{') {
      let nest = 1
      let j = i + 2
      while (j < pathname.length && nest > 0) {
        if (pathname[j] === '{' && pathname[j + 1] === '{') {
          nest += 1
          j += 2
        } else if (pathname[j] === '}' && pathname[j + 1] === '}') {
          nest -= 1
          j += 2
        } else {
          j += 1
        }
      }
      out += pathname.slice(i, j)
      i = j
      continue
    }
    if (pathname[i] === '{') {
      const m = pathname.slice(i).match(/^\{([A-Za-z_][A-Za-z0-9_-]*)\}/)
      if (m && pathname[i + m[0].length] !== '}') {
        out += onParam(m[1], m[0])
        i += m[0].length
        continue
      }
    }
    if (pathname[i] === ':' && (i === 0 || pathname[i - 1] === '/')) {
      const m = pathname.slice(i).match(/^:([A-Za-z_][A-Za-z0-9_-]*)(?=\/|\.[^/]*$|$)/)
      if (m) {
        out += onParam(m[1], m[0])
        i += m[0].length
        continue
      }
    }
    out += pathname[i]
    i += 1
  }
  return out
}

export function extractPathParams(url        )           {
  if (!url) return []
  const { pathname } = splitUrlPathname(url.trim())
  const seen = new Set        ()
  const names           = []
  scanPathnameParams(pathname, (name, raw) => {
    if (!seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
    return raw
  })
  return names
}

export const extractPathParamNames = extractPathParams

export function applyPathParams(
  url        ,
  pathParams                ,
  variables                         ,
  options                         
)         {
  if (!url || !pathParams || pathParams.length === 0) return url
  const active = new Map                ()
  for (const row of pathParams) {
    if (row.enabled && row.key.trim()) {
      active.set(row.key.trim(), row.value)
    }
  }
  if (active.size === 0) return url
  const { prefix, pathname, suffix } = splitUrlPathname(url)
  const replaced = scanPathnameParams(pathname, (name, raw) => {
    if (!active.has(name)) return raw
    const rawVal = active.get(name) || ''
    if (!rawVal) return raw
    const resolved = variables ? resolveTemplate(rawVal, variables, options) : rawVal
    return encodePreservingTemplates(resolved)
  })
  return `${prefix}${replaced}${suffix}`
}

export function parseQueryParams(url        )   
                 
                       
              
  {
  const hashIdx = url.indexOf('#')
  const beforeHash = hashIdx === -1 ? url : url.slice(0, hashIdx)
  const hash = hashIdx === -1 ? '' : url.slice(hashIdx)
  const qIdx = beforeHash.indexOf('?')
  if (qIdx === -1) return { baseUrl: beforeHash, params: [], hash }
  const baseUrl = beforeHash.slice(0, qIdx)
  const queryStr = beforeHash.slice(qIdx + 1)
  if (!queryStr) return { baseUrl, params: [], hash }
  const params                = []
  for (const part of queryStr.split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq === -1) {
      params.push({ key: safeDecode(part), value: '', enabled: true })
    } else {
      params.push({
        key: safeDecode(part.slice(0, eq)),
        value: safeDecode(part.slice(eq + 1)),
        enabled: true
      })
    }
  }
  return { baseUrl, params, hash }
}

export function buildUrlWithParams(
  baseUrl        ,
  params               ,
  hash = ''
)         {
  const hashIdx = baseUrl.indexOf('#')
  const cleanBase = hashIdx === -1 ? baseUrl : baseUrl.slice(0, hashIdx)
  const effectiveHash = hash || (hashIdx === -1 ? '' : baseUrl.slice(hashIdx))
  const active = params.filter((p) => p.enabled && p.key.trim() !== '')
  if (active.length === 0) return `${cleanBase}${effectiveHash}`
  const qs = active
    .map(
      (p) => `${encodePreservingTemplates(p.key)}=${encodePreservingTemplates(p.value)}`
    )
    .join('&')
  return `${cleanBase}?${qs}${effectiveHash}`
}

function safeDecode(v        )         {
  if (!v) return ''
  return mapOutsideTemplates(v, (part) => {
    try {
      return decodeURIComponent(part.replace(/\+/g, ' '))
    } catch {
      return part
    }
  })
}

export function buildEffectiveHeaders(
  req                  ,
  variables                        ,
  options                         ,
  defaultAuth                      
)                         {
  const result                         = {}
  for (const h of req.headers || []) {
    if (!h.enabled || !h.key.trim()) continue
    result[h.key.trim()] = resolveTemplate(h.value, variables, options)
  }
  const auth = resolveEffectiveAuth(req.auth, defaultAuth)
  if (auth.type === 'bearer' && auth.token.trim()) {
    result['Authorization'] = `Bearer ${resolveTemplate(auth.token.trim(), variables, options)}`
  } else if (auth.type === 'basic' && (auth.username || auth.password)) {
    const u = resolveTemplate(auth.username, variables, options)
    const p = resolveTemplate(auth.password, variables, options)
    result['Authorization'] = `Basic ${encodeBase64Utf8(`${u}:${p}`)}`
  } else if (auth.type === 'apikey' && auth.in === 'header' && auth.key.trim()) {
    result[auth.key.trim()] = resolveTemplate(auth.value, variables, options)
  }
  return result
}

function escShellSingle(s        )         {
  return s.replace(/'/g, "'\\''")
}

export function toCurlCommand(
  req                  ,
  variables                         = {},
  defaultAuth                      ,
  options                 
)         {
  const maskSecrets = Boolean(options?.maskSecrets)
  const effectiveAuth = resolveEffectiveAuth(req.auth, defaultAuth)
  let url = resolveTemplate(applyPathParams(req.url.trim(), req.pathParams, variables), variables)
  if (effectiveAuth.type === 'apikey' && effectiveAuth.in === 'query' && effectiveAuth.key.trim()) {
    url = appendQueryParamSafe(
      url,
      effectiveAuth.key.trim(),
      resolveTemplate(effectiveAuth.value, variables)
    )
  }
  if (maskSecrets) {
    url = redactUrl(url)
  }
  let headers = buildEffectiveHeaders(req, variables, undefined, defaultAuth)
  if (maskSecrets) {
    headers = redactHeaders(headers)
  }
  if (
    effectiveAuth.type === 'oauth2' &&
    !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
  ) {
    headers['Authorization'] = 'Bearer <OAUTH2_ACCESS_TOKEN>'
  } else if (
    effectiveAuth.type === 'aws-sigv4' &&
    !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
  ) {
    headers['Authorization'] = 'AWS4-HMAC-SHA256 <SIGNED_AT_RUNTIME>'
  } else if (
    effectiveAuth.type === 'oauth1' &&
    !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
  ) {
    headers['Authorization'] = 'OAuth <SIGNED_AT_RUNTIME>'
  }
  const globFlag = /[\[\]{}]/.test(url) ? ' -g' : ''
  const parts = [`curl -X ${req.method}${globFlag} '${escShellSingle(url)}'`]
  if (effectiveAuth.type === 'digest') {
    const du = resolveTemplate(effectiveAuth.username, variables)
    parts.push(`  --digest -u '${escShellSingle(`${du}:<DIGEST_PASSWORD>`)}'`)
  }
  for (const [k, v] of Object.entries(headers)) {
    if (req.bodyKind === 'multipart' && k.toLowerCase() === 'content-type') continue
    parts.push(`  -H '${escShellSingle(k)}: ${escShellSingle(v)}'`)
  }

  const canHaveBody = !['GET', 'HEAD'].includes(req.method)
  const maskFormFieldVal = (key        , val        )         => {
    if (!maskSecrets) return val
    if (SENSITIVE_PARAM_RE.test(key) || SENSITIVE_JSON_KEY_RE.test(key)) {
      return '[REDACTED]'
    }
    return redactInlineUrlsAndSecrets(val)
  }

  if (canHaveBody) {
    if (req.bodyKind === 'binary' && req.binaryFilePath?.trim()) {
      const binPath = resolveTemplate(req.binaryFilePath.trim(), variables).replace(/^@/, '')
      parts.push(`  --data-binary '@${escShellSingle(binPath)}'`)
    } else if (req.bodyKind === 'multipart' && req.formFields) {
      for (const f of req.formFields) {
        if (!f.enabled || !f.key.trim()) continue
        const rawKey = resolveTemplate(f.key.trim(), variables)
        const k = escShellSingle(rawKey)
        const val = resolveTemplate(f.value, variables)
        if (f.kind === 'file') {
          parts.push(`  -F '${k}=@${escShellSingle(val.replace(/^@/, ''))}'`)
        } else {
          parts.push(`  --form-string '${k}=${escShellSingle(maskFormFieldVal(rawKey, val))}'`)
        }
      }
    } else if (req.bodyKind === 'form' && req.formFields) {
      for (const f of req.formFields) {
        if (!f.enabled || !f.key.trim()) continue
        const rawKey = resolveTemplate(f.key.trim(), variables)
        const k = escShellSingle(rawKey)
        const val = resolveTemplate(f.value, variables)
        parts.push(`  --data-urlencode '${k}=${escShellSingle(maskFormFieldVal(rawKey, val))}'`)
      }
    } else {
      const resolvedBody = resolveTemplate(req.body, variables)
      if (resolvedBody.trim()) {
        const outBody = maskSecrets ? redactBody(resolvedBody, 128_000) : resolvedBody
        parts.push(`  --data-raw '${escShellSingle(outBody)}'`)
      }
    }
  }
  return parts.join(' \\\n')
}

function reqSignature(r                  )         {
  return `${r.method}|${r.url.trim()}|${r.name.trim()}`
}

function indexKeyedList   (list     , getKey                     )                                          {
  const counts = new Map                ()
  const keys           = []
  const map = new Map           ()
  for (const item of list) {
    const base = getKey(item)
    const occ = counts.get(base) || 0
    counts.set(base, occ + 1)
    const uniqueKey = `${base}\u0000${occ}`
    keys.push(uniqueKey)
    map.set(uniqueKey, item)
  }
  return { keys, map }
}

function mergeKeyedList   (
  baseList     ,
  outsideList     ,
  mineList     ,
  getKey                     
)      {
  const bStr = JSON.stringify(baseList)
  const mStr = JSON.stringify(mineList)
  const oStr = JSON.stringify(outsideList)
  if (mStr === bStr) return outsideList
  if (oStr === bStr) return mineList
  if (mStr === oStr) return mineList

  const baseIdx = indexKeyedList(baseList, getKey)
  const outIdx = indexKeyedList(outsideList, getKey)
  const mineIdx = indexKeyedList(mineList, getKey)

  const merged      = []
  const seen = new Set        ()

  for (let i = 0; i < outsideList.length; i++) {
    const uk = outIdx.keys[i]
    seen.add(uk)
    const oItem = outsideList[i]
    const bItem = baseIdx.map.get(uk)
    const mItem = mineIdx.map.get(uk)
    if (!mItem) {
      if (!bItem) merged.push(oItem)
      continue
    }
    if (!bItem) {
      merged.push(mItem)
      continue
    }
    const bItemStr = JSON.stringify(bItem)
    const mItemStr = JSON.stringify(mItem)
    const oItemStr = JSON.stringify(oItem)
    if (mItemStr !== bItemStr && oItemStr === bItemStr) {
      merged.push(mItem)
    } else if (oItemStr !== bItemStr && mItemStr === bItemStr) {
      merged.push(oItem)
    } else {
      merged.push(mItem)
    }
  }

  for (let i = 0; i < mineList.length; i++) {
    const uk = mineIdx.keys[i]
    if (seen.has(uk)) continue
    const mItem = mineList[i]
    const bItem = baseIdx.map.get(uk)
    if (!bItem) {
      merged.push(mItem)
    } else if (JSON.stringify(mItem) !== JSON.stringify(bItem)) {
      merged.push(mItem)
    }
  }

  return merged
}

function mergeRequestFields(
  base                  ,
  outside                  ,
  mine                  
)                   {
  const pick =                                   (field   )                      => {
    const bStr = JSON.stringify(base[field])
    const mStr = JSON.stringify(mine[field])
    const oStr = JSON.stringify(outside[field])
    if (mStr !== bStr && oStr === bStr) return mine[field]
    if (oStr !== bStr && mStr === bStr) return outside[field]
    return mine[field]
  }
  const mergedHeaders = mergeKeyedList(
    base.headers || [],
    outside.headers || [],
    mine.headers || [],
    (h) => h.key.trim().toLowerCase()
  )
  const hasAnyPathParams =
    (base.pathParams?.length || 0) > 0 ||
    (outside.pathParams?.length || 0) > 0 ||
    (mine.pathParams?.length || 0) > 0
  const mergedPathParams = hasAnyPathParams
    ? mergeKeyedList(
        base.pathParams || [],
        outside.pathParams || [],
        mine.pathParams || [],
        (p) => p.key.trim()
      )
    : undefined
  const mergedExpects = mergeKeyedList(
    base.expects || [],
    outside.expects || [],
    mine.expects || [],
    (e) => e.raw.trim()
  )
  const mergedCaptures = mergeKeyedList(
    base.captures || [],
    outside.captures || [],
    mine.captures || [],
    (c) => c.varName.trim()
  )
  const binaryFilePath = pick('binaryFilePath')
  const formFields = pick('formFields')
  const preScript = pick('preScript')
  const postScript = pick('postScript')
  const sleepMs = pick('sleepMs')
  const retryCount = pick('retryCount')
  const retryDelayMs = pick('retryDelayMs')
  return {
    id: outside.id,
    name: pick('name'),
    method: pick('method'),
    url: pick('url'),
    headers: mergedHeaders,
    ...(mergedPathParams && mergedPathParams.length > 0 ? { pathParams: mergedPathParams } : {}),
    body: pick('body'),
    bodyKind: pick('bodyKind'),
    ...(binaryFilePath !== undefined ? { binaryFilePath } : {}),
    ...(formFields !== undefined ? { formFields } : {}),
    auth: pick('auth'),
    expects: mergedExpects,
    captures: mergedCaptures,
    ...(preScript !== undefined ? { preScript } : {}),
    ...(postScript !== undefined ? { postScript } : {}),
    ...(sleepMs !== undefined ? { sleepMs } : {}),
    ...(retryCount !== undefined ? { retryCount } : {}),
    ...(retryDelayMs !== undefined ? { retryDelayMs } : {}),
    comments: pick('comments')
  }
}

function extractUrlPathForMatch(rawUrl        )         {
  const s = (rawUrl || '').trim()
  if (!s) return ''
  const noQuery = s.split(/[?#]/)[0]
  const schemeIdx = noQuery.indexOf('://')
  if (schemeIdx >= 0) {
    const slashIdx = noQuery.indexOf('/', schemeIdx + 3)
    return slashIdx >= 0 ? noQuery.slice(slashIdx) : '/'
  }
  const tplEnd = noQuery.startsWith('{{') ? noQuery.indexOf('}}') : -1
  if (tplEnd >= 0) {
    return noQuery.slice(tplEnd + 2)
  }
  return noQuery
}

function urlPathPrefixSimilarity(urlA        , urlB        )         {
  const a = extractUrlPathForMatch(urlA).replace(/^\/+/, '')
  const b = extractUrlPathForMatch(urlB).replace(/^\/+/, '')
  if (!a || !b) return 0
  const maxLen = Math.max(a.length, b.length)
  let shared = 0
  const minLen = Math.min(a.length, b.length)
  while (shared < minLen && a[shared] === b[shared]) shared += 1
  if (shared < 2) return 0
  return shared / maxLen
}

function matchRequestListsIndexed(
  sources                    ,
  targets                    ,
  preUsedTargets              
)                      {
  const matched = new Map                ()
  const usedTargets = new Set        (preUsedTargets || [])

  const bySig = new Map                  ()
  const byMethodUrlName = new Map                  ()
  const byMethodUrl = new Map                  ()

  const pushBucket = (map                       , key        , idx        ) => {
    const arr = map.get(key)
    if (arr) arr.push(idx)
    else map.set(key, [idx])
  }

  for (let i = 0; i < targets.length; i++) {
    if (usedTargets.has(i)) continue
    const t = targets[i]
    pushBucket(bySig, reqSignature(t), i)
    pushBucket(byMethodUrlName, `${t.method}|${t.url.trim()}|${t.name.trim()}`, i)
    pushBucket(byMethodUrl, `${t.method}|${t.url.trim()}`, i)
  }

  const runPass = (bucketMap                       , keyOf                                 ) => {
    const cursors = new Map                ()
    for (let sIdx = 0; sIdx < sources.length; sIdx++) {
      if (matched.has(sIdx)) continue
      const key = keyOf(sources[sIdx])
      const bucket = bucketMap.get(key)
      if (!bucket) continue
      let c = cursors.get(key) || 0
      while (c < bucket.length && usedTargets.has(bucket[c])) c += 1
      cursors.set(key, c)
      if (c < bucket.length) {
        const tIdx = bucket[c]
        cursors.set(key, c + 1)
        usedTargets.add(tIdx)
        matched.set(sIdx, tIdx)
      }
    }
  }

  // Pass 1 & 2: exact signature, then method+url+name, then method+url
  runPass(bySig, (r) => reqSignature(r))
  runPass(byMethodUrlName, (r) => `${r.method}|${r.url.trim()}|${r.name.trim()}`)
  runPass(byMethodUrl, (r) => `${r.method}|${r.url.trim()}`)

  // Pass 3: unique non-empty name among remaining unmatched items
  const remSourceByName = new Map                  ()
  const remTargetByName = new Map                  ()
  for (let sIdx = 0; sIdx < sources.length; sIdx++) {
    if (matched.has(sIdx)) continue
    const nm = sources[sIdx].name.trim()
    if (nm) pushBucket(remSourceByName, nm, sIdx)
  }
  for (let tIdx = 0; tIdx < targets.length; tIdx++) {
    if (usedTargets.has(tIdx)) continue
    const nm = targets[tIdx].name.trim()
    if (nm) pushBucket(remTargetByName, nm, tIdx)
  }
  for (const [nm, sIdxs] of remSourceByName.entries()) {
    const tIdxs = remTargetByName.get(nm)
    if (sIdxs.length === 1 && tIdxs && tIdxs.length === 1) {
      matched.set(sIdxs[0], tIdxs[0])
      usedTargets.add(tIdxs[0])
    }
  }

  // Pass 4: similarity + anchor-offset scoring for remaining unmatched items (handles duplicate names
  // and URL edits across top-inserts without positional byId misrouting).
  const remS           = []
  const remT           = []
  for (let sIdx = 0; sIdx < sources.length; sIdx++) {
    if (!matched.has(sIdx)) remS.push(sIdx)
  }
  for (let tIdx = 0; tIdx < targets.length; tIdx++) {
    if (!usedTargets.has(tIdx)) remT.push(tIdx)
  }

  if (remS.length > 0 && remT.length > 0) {
    if (remS.length * remT.length <= 2500) {
      const anchors = Array.from(matched.entries()).sort((a, b) => a[0] - b[0])
      const candidates                                                  = []

      for (const sIdx of remS) {
        const s = sources[sIdx]
        const sName = s.name.trim()
        const sBody = s.body.trim()
        const sAuth = s.auth.type !== 'none' ? JSON.stringify(s.auth) : ''
        for (const tIdx of remT) {
          const t = targets[tIdx]
          const tName = t.name.trim()
          const tBody = t.body.trim()
          const tAuth = t.auth.type !== 'none' ? JSON.stringify(t.auth) : ''

          const crossesAnchor = anchors.some(([aS, aT]) => (sIdx < aS) !== (tIdx < aT))
          let nearestDist = Infinity
          let expectedShift                = null
          for (const [aS, aT] of anchors) {
            const dist = Math.abs(sIdx - aS) + Math.abs(tIdx - aT)
            if (dist < nearestDist) {
              nearestDist = dist
              expectedShift = aS - aT
            }
          }
          const matchesAnchorShift = expectedShift !== null && sIdx - tIdx === expectedShift

          const pathSim = urlPathPrefixSimilarity(s.url, t.url)
          const sameBody = Boolean(sBody && sBody === tBody)
          const sameScript = Boolean(
            (s.preScript?.trim() && s.preScript === t.preScript) ||
              (s.postScript?.trim() && s.postScript === t.postScript)
          )
          const sameAuth = Boolean(sAuth && sAuth === tAuth)
          const sameName = Boolean(sName && sName === tName)
          const sameMethod = s.method === t.method
          const hasContentOrUrlOverlap =
            pathSim >= 0.35 || sameBody || sameScript || sameAuth

          const sameUnshiftedSlot =
            anchors.length === 0 &&
            sources.length === targets.length &&
            sIdx === tIdx &&
            s.id === t.id &&
            (sameName || sameMethod)

          if (
            !hasContentOrUrlOverlap &&
            !(sameName && matchesAnchorShift && !crossesAnchor) &&
            !sameUnshiftedSlot
          ) {
            continue
          }
          if (crossesAnchor && !sameBody && !sameScript && pathSim < 0.5) {
            continue
          }

          let score = 0
          if (sameBody) score += 50
          if (sameScript) score += 40
          if (sameAuth) score += 30
          score += Math.round(pathSim * 45)
          if (matchesAnchorShift && !crossesAnchor) score += 25
          if (sameUnshiftedSlot) score += 20
          if (sameName) score += 15
          if (sameMethod) score += 10
          if (crossesAnchor) score -= 35

          candidates.push({ sIdx, tIdx, score })
        }
      }

      candidates.sort((a, b) => b.score - a.score || a.sIdx - b.sIdx || a.tIdx - b.tIdx)
      for (const cand of candidates) {
        if (matched.has(cand.sIdx) || usedTargets.has(cand.tIdx)) continue
        matched.set(cand.sIdx, cand.tIdx)
        usedTargets.add(cand.tIdx)
      }
    } else if (sources.length === targets.length) {
      // Large-file linear fallback only when document lengths did not shift
      for (const sIdx of remS) {
        if (!usedTargets.has(sIdx) && sources[sIdx].id === targets[sIdx]?.id) {
          matched.set(sIdx, sIdx)
          usedTargets.add(sIdx)
        }
      }
    }
  }

  return matched
}

export function mergeHttpDocuments(
  base              ,
  outside              ,
  mine              
)               {
  const baseText = serializeHttpDocument(base)
  const outsideText = serializeHttpDocument(outside)
  const mineText = serializeHttpDocument(mine)
  const earlyWarnings = Array.from(
    new Set([...(outside.parseWarnings || []), ...(mine.parseWarnings || [])])
  )
  if (mineText === baseText) {
    return earlyWarnings.length > 0 ? { ...outside, parseWarnings: earlyWarnings } : outside
  }
  if (outsideText === baseText) {
    return earlyWarnings.length > 0 ? { ...mine, parseWarnings: earlyWarnings } : mine
  }

  // 3-way preamble merge (local-wins on concurrent conflict, matching defaultAuth/vars/requests)
  const basePre = base.preamble.join('\n')
  const outPre = outside.preamble.join('\n')
  const myPre = mine.preamble.join('\n')
  const preamble =
    myPre !== basePre && outPre === basePre
      ? mine.preamble
      : outPre !== basePre && myPre === basePre
        ? outside.preamble
        : mine.preamble

  // 3-way defaultAuth merge
  const baseDefAuth = serializeDefaultAuthDirective(base.defaultAuth)
  const outDefAuth = serializeDefaultAuthDirective(outside.defaultAuth)
  const myDefAuth = serializeDefaultAuthDirective(mine.defaultAuth)
  const mergedDefaultAuth =
    myDefAuth !== baseDefAuth && outDefAuth === baseDefAuth
      ? mine.defaultAuth
      : outDefAuth !== baseDefAuth && myDefAuth === baseDefAuth
        ? outside.defaultAuth
        : mine.defaultAuth

  // 3-way variables merge (occurrence-indexed: preserves duplicate keys & local edits on external delete)
  const mergedVars = mergeKeyedList(
    base.variables,
    outside.variables,
    mine.variables,
    (v) => v.key
  )

  // O(N) multi-pass indexed matching: signature -> method+url -> id -> name
  const outToBase = matchRequestListsIndexed(outside.requests, base.requests)
  const baseToMine = matchRequestListsIndexed(base.requests, mine.requests)
  const mineToBase = new Map                ()
  for (const [bIdx, mIdx] of baseToMine.entries()) {
    mineToBase.set(mIdx, bIdx)
  }
  const usedMine = new Set        ()
  for (const bIdx of outToBase.values()) {
    const mIdx = baseToMine.get(bIdx)
    if (mIdx !== undefined) usedMine.add(mIdx)
  }

  // Match newly added outside requests (no base match) against unmatched mine requests (both sides added same req)
  const unmatchedOutIndices           = []
  const unmatchedOutReqs                     = []
  for (let oIdx = 0; oIdx < outside.requests.length; oIdx++) {
    if (!outToBase.has(oIdx)) {
      unmatchedOutIndices.push(oIdx)
      unmatchedOutReqs.push(outside.requests[oIdx])
    }
  }
  const newOutToMineRaw = matchRequestListsIndexed(unmatchedOutReqs, mine.requests, usedMine)
  const outToMineNew = new Map                ()
  for (const [localIdx, mIdx] of newOutToMineRaw.entries()) {
    outToMineNew.set(unmatchedOutIndices[localIdx], mIdx)
    usedMine.add(mIdx)
  }

  const isStrictlyIncreasing = (seq          )          => {
    for (let k = 1; k < seq.length; k++) {
      if (seq[k] <= seq[k - 1]) return false
    }
    return true
  }
  const outMatchedBaseSeq           = []
  for (let oIdx = 0; oIdx < outside.requests.length; oIdx++) {
    const bIdx = outToBase.get(oIdx)
    if (bIdx !== undefined) outMatchedBaseSeq.push(bIdx)
  }
  const mineMatchedBaseSeq           = []
  for (let mIdx = 0; mIdx < mine.requests.length; mIdx++) {
    const bIdx = mineToBase.get(mIdx)
    if (bIdx !== undefined) mineMatchedBaseSeq.push(bIdx)
  }
  const preserveMineOrder =
    isStrictlyIncreasing(outMatchedBaseSeq) && !isStrictlyIncreasing(mineMatchedBaseSeq)

  const mergedByMineIdx = new Map                          ()
  const addedOutReqs                     = []
  const mergedReqs                     = []
  for (let oIdx = 0; oIdx < outside.requests.length; oIdx++) {
    const outReq = outside.requests[oIdx]
    const bIdx = outToBase.get(oIdx)
    const br = bIdx !== undefined ? base.requests[bIdx] : undefined
    const mIdx = bIdx !== undefined ? baseToMine.get(bIdx) : outToMineNew.get(oIdx)
    const mr = mIdx !== undefined ? mine.requests[mIdx] : undefined

    if (!mr) {
      // Only keep if genuinely added externally (not locally deleted from base)
      if (!br) {
        if (preserveMineOrder) addedOutReqs.push(outReq)
        else mergedReqs.push(outReq)
      }
      continue
    }
    const mergedItem = !br ? mr : mergeRequestFields(br, outReq, mr)
    if (preserveMineOrder && mIdx !== undefined) {
      mergedByMineIdx.set(mIdx, mergedItem)
    } else {
      mergedReqs.push(mergedItem)
    }
  }

  const sameRequestContent = (a                  , b                  )          => {
    const { id: _aId, ...aRest } = a
    const { id: _bId, ...bRest } = b
    return JSON.stringify(aRest) === JSON.stringify(bRest)
  }

  if (preserveMineOrder) {
    for (let mIdx = 0; mIdx < mine.requests.length; mIdx++) {
      const existing = mergedByMineIdx.get(mIdx)
      if (existing) {
        mergedReqs.push(existing)
        continue
      }
      const bIdx = mineToBase.get(mIdx)
      if (bIdx === undefined) {
        mergedReqs.push(mine.requests[mIdx])
      } else if (!sameRequestContent(mine.requests[mIdx], base.requests[bIdx])) {
        // Local edit survives external deletion
        mergedReqs.push(mine.requests[mIdx])
      }
    }
    for (const added of addedOutReqs) mergedReqs.push(added)
  } else {
    // Append requests newly added locally, plus locally modified requests that were externally deleted
    for (let i = 0; i < mine.requests.length; i++) {
      if (usedMine.has(i)) continue
      const bIdx = mineToBase.get(i)
      if (bIdx !== undefined) {
        if (!sameRequestContent(mine.requests[i], base.requests[bIdx])) {
          mergedReqs.push(mine.requests[i])
        }
        continue
      }
      mergedReqs.push(mine.requests[i])
    }
  }

  const parseWarnings = Array.from(
    new Set([...(outside.parseWarnings || []), ...(mine.parseWarnings || [])])
  )

  return {
    preamble,
    variables: mergedVars,
    requests: mergedReqs,
    ...(mergedDefaultAuth && mergedDefaultAuth.type !== 'none'
      ? { defaultAuth: mergedDefaultAuth }
      : {}),
    ...(parseWarnings.length > 0 ? { parseWarnings } : {})
  }
}

/**
 * Lightweight bounded Undo/Redo stack with optional time-based coalescing for rapid typing.
 * Stores compact JSON snapshots to avoid double-stringifying and deep object-graph cloning on every push.
 */
export function createUndoHistory   (initial   , maxDepth = 60) {
  let stack           = [JSON.stringify(initial)]
  let cursor = 0
  let lastPushAt = 0

  return {
    reset(next   )       {
      stack = [JSON.stringify(next)]
      cursor = 0
      lastPushAt = 0
    },
    push(next   , opts                          )       {
      const snap = JSON.stringify(next)
      if (snap === stack[cursor]) return
      const now = Date.now()
      const coalesceMs = opts?.coalesceMs ?? 0
      if (
        coalesceMs > 0 &&
        cursor > 0 &&
        cursor === stack.length - 1 &&
        now - lastPushAt <= coalesceMs
      ) {
        stack[cursor] = snap
        lastPushAt = now
        return
      }
      if (cursor < stack.length - 1) {
        stack.length = cursor + 1
      }
      stack.push(snap)
      if (stack.length > maxDepth) {
        stack.shift()
      } else {
        cursor += 1
      }
      lastPushAt = now
    },
    canUndo()          {
      return cursor > 0
    },
    canRedo()          {
      return cursor < stack.length - 1
    },
    undo()           {
      if (cursor <= 0) return null
      cursor -= 1
      lastPushAt = 0
      return JSON.parse(stack[cursor])     
    },
    redo()           {
      if (cursor >= stack.length - 1) return null
      cursor += 1
      lastPushAt = 0
      return JSON.parse(stack[cursor])     
    }
  }
}
