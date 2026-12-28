import {
  applyPathParams,
  buildUrlWithParams,
  createEmptyRequest,
  decodeBase64Utf8,
  encodePreservingTemplates,
  parseExpectRule,
  parseQueryParams,
  resolveEffectiveAuth,
  resolveTemplate,
  serializeHttpDocument
} from './http-parser'
import {
  redactBody,
  redactHeaders,
  redactTextSecrets,
  redactUrl,
  SENSITIVE_HEADER_RE,
  SENSITIVE_JSON_KEY_RE,
  SENSITIVE_PARAM_RE
} from './redaction'
import { parseSimpleYaml } from './yaml-parser'
import type {
  AuthConfig,
  BodyKind,
  EffectiveAuthConfig,
  ExpectRule,
  FormFieldRow,
  HistoryEntry,
  HttpDocument,
  HttpMethod,
  HttpRequestBlock,
  ImportSourceKind,
  KeyValueRow,
  MockRouteRule
} from './types'

const VALID_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

function decodeKeyIterative(raw: string): string {
  let cur = raw
  for (let i = 0; i < 2; i++) {
    if (!cur.includes('%')) break
    try {
      const next = decodeURIComponent(cur)
      if (next === cur) break
      cur = next
    } catch {
      break
    }
  }
  return cur
}

const VALUE_SKIP_FLAGS = new Set([
  '-o',
  '--output',
  '--connect-timeout',
  '-m',
  '--max-time',
  '-x',
  '--proxy',
  '--proxy-user',
  '-U',
  '--resolve',
  '--cacert',
  '--cert',
  '--key',
  '-E',
  '-w',
  '--write-out',
  '-e',
  '--referer',
  '-c',
  '--cookie-jar',
  '-D',
  '--dump-header',
  '--interface',
  '--limit-rate',
  '--retry',
  '--retry-delay'
])

function tokenizeShell(command: string): string[] {
  const safeCmd = typeof command === 'string' ? command : String(command ?? '')
  const cleaned = safeCmd
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ')
    .trim()
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | "$'" | null = null
  let escaped = false
  let hasToken = false

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]
    if (escaped) {
      if (quote === "$'") {
        if (ch === 'n') current += '\n'
        else if (ch === 'r') current += '\r'
        else if (ch === 't') current += '\t'
        else current += ch
      } else {
        current += ch
      }
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      hasToken = true
      continue
    }
    if (quote) {
      const endChar = quote === "$'" ? "'" : quote
      if (ch === endChar) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '$' && cleaned[i + 1] === "'") {
      quote = "$'"
      hasToken = true
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

function splitAttachedFlag(token: string): [string, string | null] {
  if (token.startsWith('--') && token.includes('=')) {
    const eq = token.indexOf('=')
    return [token.slice(0, eq), token.slice(eq + 1)]
  }
  if (/^-[XHduFAbxmowecDU]/.test(token) && token.length > 2) {
    return [token.slice(0, 2), token.slice(2)]
  }
  return [token, null]
}

export function importCurl(input: string): HttpRequestBlock {
  const tokens = tokenizeShell(input)
  if (tokens.length === 0) {
    throw new Error('Paste a cURL command or URL to import.')
  }
  let i = 0
  if (tokens[0]?.toLowerCase() === 'curl') i = 1

  let method: HttpMethod | null = null
  let url = ''
  const headers: KeyValueRow[] = []
  const dataParts: string[] = []
  const formFields: FormFieldRow[] = []
  let isUrlEncoded = false
  let isMultipart = false
  let auth: AuthConfig = { type: 'none' }
  let forceGet = false

  for (; i < tokens.length; i++) {
    const [t, inlineVal] = splitAttachedFlag(tokens[i])
    const next = () => {
      if (inlineVal !== null) return inlineVal
      return i + 1 < tokens.length ? tokens[++i] : ''
    }

    if (t === '-X' || t === '--request') {
      const m = next().toUpperCase() as HttpMethod
      if (VALID_METHODS.has(m)) method = m
    } else if (t === '-H' || t === '--header') {
      const raw = next()
      const sep = raw.indexOf(':')
      if (sep > 0) {
        const key = raw.slice(0, sep).trim()
        const value = raw.slice(sep + 1).trim()
        if (key.toLowerCase() === 'authorization' && /^Bearer\s+/i.test(value)) {
          auth = { type: 'bearer', token: value.replace(/^Bearer\s+/i, '').trim() }
        } else if (key.toLowerCase() === 'authorization' && /^Basic\s+/i.test(value)) {
          const rawBasic = value.replace(/^Basic\s+/i, '').trim()
          try {
            const decoded = rawBasic.includes(':') ? rawBasic : decodeBase64Utf8(rawBasic)
            const cSep = decoded.indexOf(':')
            auth = {
              type: 'basic',
              username: cSep >= 0 ? decoded.slice(0, cSep) : decoded,
              password: cSep >= 0 ? decoded.slice(cSep + 1) : ''
            }
          } catch {
            headers.push({ key, value, enabled: true })
          }
        } else {
          headers.push({ key, value, enabled: true })
        }
      }
    } else if (t === '-F' || t === '--form' || t === '--form-string') {
      isMultipart = true
      const raw = next()
      const eq = raw.indexOf('=')
      if (eq > 0) {
        const k = raw.slice(0, eq).trim()
        let v = raw.slice(eq + 1)
        const isFile = t !== '--form-string' && (v.startsWith('@') || v.startsWith('<'))
        if (isFile) {
          v = v.slice(1).split(';')[0].trim()
        }
        formFields.push({ key: k, value: v, kind: isFile ? 'file' : 'text', enabled: true })
      }
    } else if (t === '--data-urlencode') {
      isUrlEncoded = true
      const raw = next()
      const eq = raw.indexOf('=')
      if (eq > 0) {
        const k = raw.slice(0, eq)
        const v = raw.slice(eq + 1)
        formFields.push({ key: k, value: v, kind: 'text', enabled: true })
        dataParts.push(`${encodePreservingTemplates(k)}=${encodePreservingTemplates(v)}`)
      } else if (raw) {
        dataParts.push(encodePreservingTemplates(raw))
      }
    } else if (
      t === '-d' ||
      t === '--data' ||
      t === '--data-raw' ||
      t === '--data-binary' ||
      t === '--data-ascii'
    ) {
      dataParts.push(next())
    } else if (t === '--json') {
      dataParts.push(next())
      if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'application/json', enabled: true })
      }
      if (!headers.some((h) => h.key.toLowerCase() === 'accept')) {
        headers.push({ key: 'Accept', value: 'application/json', enabled: true })
      }
    } else if (t === '-u' || t === '--user') {
      const cred = next()
      const sep = cred.indexOf(':')
      auth = {
        type: 'basic',
        username: sep >= 0 ? cred.slice(0, sep) : cred,
        password: sep >= 0 ? cred.slice(sep + 1) : ''
      }
    } else if (t === '-A' || t === '--user-agent') {
      headers.push({ key: 'User-Agent', value: next(), enabled: true })
    } else if (t === '-b' || t === '--cookie') {
      headers.push({ key: 'Cookie', value: next(), enabled: true })
    } else if (t === '-G' || t === '--get') {
      forceGet = true
    } else if (t === '--url') {
      url = next()
    } else if (VALUE_SKIP_FLAGS.has(t)) {
      next()
    } else if (t.startsWith('-')) {
      continue
    } else if (
      !url &&
      (/^https?:\/\//i.test(t) ||
        t.startsWith('localhost') ||
        t.startsWith('127.0.0.1') ||
        /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::\d+)?(?:\/|$)/.test(t))
    ) {
      url = /^https?:\/\//i.test(t) ? t : `http://${t}`
    }
  }

  if (!url) {
    throw new Error('Could not find a valid URL in the cURL command.')
  }

  let body = dataParts.join('&')
  if (forceGet && body) {
    const sep = url.includes('?') ? '&' : '?'
    url = `${url}${sep}${body}`
    body = ''
    method = 'GET'
    isUrlEncoded = false
  }

  let bodyKind: BodyKind = 'raw'
  let outFormFields: FormFieldRow[] | undefined
  if (isMultipart) {
    bodyKind = 'multipart'
    outFormFields = formFields
    body = ''
  } else if (isUrlEncoded && formFields.length > 0 && !forceGet) {
    bodyKind = 'form'
    outFormFields = formFields
  }

  const finalMethod: HttpMethod =
    method || (body || isMultipart || (isUrlEncoded && formFields.length > 0) ? 'POST' : 'GET')
  const name = `${finalMethod} ${url.replace(/^https?:\/\/[^/]+/i, '').slice(0, 40) || '/'}`

  return {
    ...createEmptyRequest(1),
    id: `curl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    name,
    method: finalMethod,
    url,
    headers,
    body,
    bodyKind,
    ...(outFormFields ? { formFields: outFormFields } : {}),
    auth
  }
}

function findPmParam(arr: unknown, key: string): string {
  if (!Array.isArray(arr)) return ''
  for (const item of arr) {
    if (item && typeof item === 'object' && (item as { key?: unknown }).key === key) {
      return String((item as { value?: unknown }).value ?? '')
    }
  }
  return ''
}

function parsePostmanAuth(rawAuth: unknown): AuthConfig | null {
  if (!rawAuth || typeof rawAuth !== 'object') return null
  const a = rawAuth as Record<string, unknown>
  if (a.type === 'noauth') return { type: 'none' }
  if (a.type === 'bearer' && Array.isArray(a.bearer)) {
    return { type: 'bearer', token: findPmParam(a.bearer, 'token') }
  }
  if (a.type === 'basic' && Array.isArray(a.basic)) {
    return {
      type: 'basic',
      username: findPmParam(a.basic, 'username'),
      password: findPmParam(a.basic, 'password')
    }
  }
  if (a.type === 'apikey' && Array.isArray(a.apikey)) {
    return {
      type: 'apikey',
      key: findPmParam(a.apikey, 'key') || 'X-API-Key',
      value: findPmParam(a.apikey, 'value'),
      in: findPmParam(a.apikey, 'in') === 'query' ? 'query' : 'header'
    }
  }
  if (a.type === 'awsv4' && Array.isArray(a.awsv4)) {
    const sess = findPmParam(a.awsv4, 'sessionToken')
    return {
      type: 'aws-sigv4',
      accessKeyId: findPmParam(a.awsv4, 'accessKey') || findPmParam(a.awsv4, 'accessKeyId'),
      secretAccessKey: findPmParam(a.awsv4, 'secretKey') || findPmParam(a.awsv4, 'secretAccessKey'),
      ...(sess ? { sessionToken: sess } : {}),
      region: findPmParam(a.awsv4, 'region') || 'us-east-1',
      service: findPmParam(a.awsv4, 'service') || 'execute-api'
    }
  }
  if (a.type === 'digest' && Array.isArray(a.digest)) {
    const algRaw = findPmParam(a.digest, 'algorithm').toUpperCase()
    const algorithm = algRaw === 'SHA-256' ? 'SHA-256' : algRaw === 'MD5' ? 'MD5' : undefined
    return {
      type: 'digest',
      username: findPmParam(a.digest, 'username'),
      password: findPmParam(a.digest, 'password'),
      ...(algorithm ? { algorithm } : {})
    }
  }
  if (a.type === 'oauth1' && Array.isArray(a.oauth1)) {
    const token = findPmParam(a.oauth1, 'token')
    const tokenSecret = findPmParam(a.oauth1, 'tokenSecret')
    const sigRaw = findPmParam(a.oauth1, 'signatureMethod').toUpperCase()
    const signatureMethod =
      sigRaw === 'HMAC-SHA256' ? 'HMAC-SHA256' : sigRaw === 'HMAC-SHA1' ? 'HMAC-SHA1' : undefined
    return {
      type: 'oauth1',
      consumerKey: findPmParam(a.oauth1, 'consumerKey'),
      consumerSecret: findPmParam(a.oauth1, 'consumerSecret'),
      ...(token ? { token } : {}),
      ...(tokenSecret ? { tokenSecret } : {}),
      ...(signatureMethod ? { signatureMethod } : {})
    }
  }
  if (a.type === 'oauth2' && Array.isArray(a.oauth2)) {
    const gtRaw = (findPmParam(a.oauth2, 'grant_type') || findPmParam(a.oauth2, 'grantType')).toLowerCase()
    const grantType =
      gtRaw === 'refresh_token'
        ? 'refresh_token'
        : gtRaw === 'authorization_code'
          ? 'authorization_code'
          : gtRaw === 'device_code'
            ? 'device_code'
            : 'client_credentials'
    const authUrl = findPmParam(a.oauth2, 'authUrl')
    const scope = findPmParam(a.oauth2, 'scope')
    const audience = findPmParam(a.oauth2, 'audience')
    const refreshToken = findPmParam(a.oauth2, 'refreshToken')
    return {
      type: 'oauth2',
      tokenUrl: findPmParam(a.oauth2, 'accessTokenUrl') || findPmParam(a.oauth2, 'tokenUrl'),
      ...(authUrl ? { authUrl } : {}),
      grantType,
      clientId: findPmParam(a.oauth2, 'clientId'),
      clientSecret: findPmParam(a.oauth2, 'clientSecret'),
      ...(refreshToken ? { refreshToken } : {}),
      ...(scope ? { scope } : {}),
      ...(audience ? { audience } : {})
    }
  }
  return null
}

export function importPostmanCollection(jsonText: string): HttpDocument {
  const parsed = JSON.parse(jsonText) as {
    info?: { name?: string }
    auth?: unknown
    variable?: { key?: string; value?: string; disabled?: boolean }[]
    item?: unknown[]
  }
  if (!parsed || !Array.isArray(parsed.item)) {
    throw new Error('Not a valid Postman Collection v2.x JSON (missing "item" array).')
  }

  const rawVars = Array.isArray(parsed.variable) ? parsed.variable : []
  const variables: KeyValueRow[] = rawVars
    .filter((v) => v && typeof v.key === 'string' && v.key.trim())
    .map((v) => ({
      key: v.key!.trim(),
      value: String(v.value ?? ''),
      enabled: !v.disabled
    }))

  const rootAuth: AuthConfig = parsePostmanAuth(parsed.auth) || { type: 'none' }
  const requests: HttpRequestBlock[] = []
  let idx = 0

  function walk(items: unknown[], prefix: string, inheritedAuth: AuthConfig) {
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== 'object') continue
      const item = rawItem as Record<string, unknown>
      const itemName = typeof item.name === 'string' ? item.name.trim() : 'Request'
      const fullName = prefix ? `${prefix} / ${itemName}` : itemName
      const itemAuth = parsePostmanAuth(item.auth) || inheritedAuth

      if (Array.isArray(item.item)) {
        walk(item.item, fullName, itemAuth)
        continue
      }

      if (!item.request || typeof item.request !== 'object') continue
      const req = item.request as Record<string, unknown>
      const methodRaw = String(req.method || 'GET').toUpperCase() as HttpMethod
      const method: HttpMethod = VALID_METHODS.has(methodRaw) ? methodRaw : 'GET'

      let url = ''
      if (typeof req.url === 'string') {
        url = req.url
      } else if (req.url && typeof req.url === 'object') {
        const u = req.url as {
          raw?: string
          protocol?: string
          host?: string | string[]
          port?: string
          path?: string | string[]
          query?: { key?: string; value?: string; disabled?: boolean }[]
        }
        if (typeof u.raw === 'string' && u.raw.trim()) {
          url = u.raw
        } else if (
          typeof u.raw !== 'string' &&
          u.raw !== undefined &&
          u.raw !== null &&
          typeof u.raw !== 'object'
        ) {
          url = sanitizeSingleLine(u.raw)
        } else {
          const hostStr = Array.isArray(u.host) ? u.host.join('.') : String(u.host || '')
          const pathStr = Array.isArray(u.path) ? u.path.join('/') : String(u.path || '')
          const portStr = u.port ? `:${u.port}` : ''
          url = `${u.protocol || 'https'}://${hostStr}${portStr}/${pathStr.replace(/^\/+/, '')}`
          if (Array.isArray(u.query)) {
            const qs = u.query
              .filter((q) => q && q.key !== undefined && q.key !== null && String(q.key).trim() && !q.disabled)
              .map(
                (q) =>
                  `${encodePreservingTemplates(sanitizeSingleLine(q.key))}=${encodePreservingTemplates(String(q.value ?? ''))}`
              )
              .join('&')
            if (qs) url += `?${qs}`
          }
        }
      }

      const headers: KeyValueRow[] = []
      if (Array.isArray(req.header)) {
        for (const h of req.header as { key?: unknown; value?: unknown; disabled?: boolean }[]) {
          const hk = h && h.key !== undefined && h.key !== null ? sanitizeSingleLine(h.key) : ''
          if (!hk) continue
          headers.push({ key: hk, value: String(h.value ?? ''), enabled: !h.disabled })
        }
      }

      const auth: AuthConfig = parsePostmanAuth(req.auth) || itemAuth

      let body = ''
      let bodyKind: BodyKind = 'raw'
      let binaryFilePath: string | undefined
      let formFields: FormFieldRow[] | undefined
      if (req.body && typeof req.body === 'object') {
        const b = req.body as {
          mode?: string
          raw?: string
          file?: { src?: string }
          urlencoded?: { key?: string; value?: string; disabled?: boolean }[]
          formdata?: { key?: string; value?: string; src?: string; type?: string; disabled?: boolean }[]
          graphql?: { query?: string; variables?: string }
        }
        if (b.mode === 'raw' && typeof b.raw === 'string') {
          body = b.raw
        } else if (b.mode === 'file' && b.file && typeof b.file === 'object') {
          const src = sanitizeSingleLine(b.file.src ?? '')
          if (src) {
            bodyKind = 'binary'
            binaryFilePath = src
          }
        } else if (b.mode === 'urlencoded' && Array.isArray(b.urlencoded)) {
          bodyKind = 'form'
          formFields = b.urlencoded
            .filter((x) => x && x.key !== undefined && x.key !== null && sanitizeSingleLine(x.key))
            .map((x) => ({
              key: sanitizeSingleLine(x.key),
              value: String(x.value ?? ''),
              kind: 'text' as const,
              enabled: !x.disabled
            }))
          body = formFields
            .filter((x) => x.enabled)
            .map(
              (x) =>
                `${encodePreservingTemplates(x.key)}=${encodePreservingTemplates(x.value)}`
            )
            .join('&')
          if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
            headers.push({
              key: 'Content-Type',
              value: 'application/x-www-form-urlencoded',
              enabled: true
            })
          }
        } else if (b.mode === 'formdata' && Array.isArray(b.formdata)) {
          bodyKind = 'multipart'
          formFields = b.formdata
            .filter((x) => x && x.key !== undefined && x.key !== null && sanitizeSingleLine(x.key))
            .map((x) => ({
              key: sanitizeSingleLine(x.key),
              value: x.type === 'file' ? String(x.src ?? x.value ?? '') : String(x.value ?? ''),
              kind: (x.type === 'file' ? 'file' : 'text') as 'text' | 'file',
              enabled: !x.disabled
            }))
        } else if (b.mode === 'graphql' && b.graphql) {
          bodyKind = 'graphql'
          let parsedVars: unknown = undefined
          if (typeof b.graphql.variables === 'string' && b.graphql.variables.trim()) {
            try {
              parsedVars = JSON.parse(b.graphql.variables)
            } catch {
              parsedVars = undefined
            }
          }
          body = JSON.stringify(
            parsedVars !== undefined
              ? { query: b.graphql.query || '', variables: parsedVars }
              : { query: b.graphql.query || '' },
            null,
            2
          )
          if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
            headers.push({ key: 'Content-Type', value: 'application/json', enabled: true })
          }
        }
      }

      idx += 1
      requests.push({
        id: `pm-${idx}`,
        name: fullName,
        method,
        url: url || '{{baseUrl}}/',
        headers,
        body,
        bodyKind,
        ...(binaryFilePath ? { binaryFilePath } : {}),
        ...(formFields ? { formFields } : {}),
        auth,
        expects: [],
        captures: [],
        comments: []
      })
    }
  }

  walk(parsed.item, '', rootAuth)
  const title = parsed.info?.name
    ? `# Imported from Postman: ${parsed.info.name}`
    : '# Imported from Postman'
  return { preamble: [title], variables, requests }
}

function resolvePointer(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cur: unknown = root
  for (const seg of parts) {
    if (!cur || typeof cur !== 'object') return undefined
    if (FORBIDDEN_KEYS.has(seg) || !Object.prototype.hasOwnProperty.call(cur, seg)) {
      return undefined
    }
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

function sampleFromSchema(
  schema: Record<string, unknown> | undefined,
  rootSpec: Record<string, unknown>,
  schemas: Record<string, Record<string, unknown>>,
  depth = 0
): unknown {
  if (!schema || depth > 5) return {}
  if (typeof schema.$ref === 'string') {
    const resolved = resolvePointer(rootSpec, schema.$ref)
    if (resolved && typeof resolved === 'object') {
      return sampleFromSchema(resolved as Record<string, unknown>, rootSpec, schemas, depth + 1)
    }
    const refName = schema.$ref.split('/').pop() || ''
    if (!refName || FORBIDDEN_KEYS.has(refName) || !Object.prototype.hasOwnProperty.call(schemas, refName)) {
      return {}
    }
    return sampleFromSchema(schemas[refName], rootSpec, schemas, depth + 1)
  }
  if (Array.isArray(schema.allOf)) {
    const merged: Record<string, unknown> = {}
    for (const sub of schema.allOf) {
      const part = sampleFromSchema(sub as Record<string, unknown>, rootSpec, schemas, depth + 1)
      if (part && typeof part === 'object' && !Array.isArray(part)) {
        for (const [pk, pv] of Object.entries(part as Record<string, unknown>)) {
          if (!FORBIDDEN_KEYS.has(pk)) merged[pk] = pv
        }
      }
    }
    return merged
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return sampleFromSchema(schema.oneOf[0] as Record<string, unknown>, rootSpec, schemas, depth + 1)
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return sampleFromSchema(schema.anyOf[0] as Record<string, unknown>, rootSpec, schemas, depth + 1)
  }
  if (schema.example !== undefined) return schema.example
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0]

  // Support OpenAPI 3.1 nullable type arrays like ["string", "null"]
  const rawType = Array.isArray(schema.type)
    ? schema.type.find((t) => typeof t === 'string' && t !== 'null')
    : schema.type

  if (rawType === 'string') {
    if (schema.format === 'email') return 'user@example.com'
    if (schema.format === 'date-time') return '{{$isoTimestamp}}'
    if (schema.format === 'uuid') return '{{$guid}}'
    return 'string'
  }
  if (rawType === 'integer' || rawType === 'number') return 0
  if (rawType === 'boolean') return true
  if (rawType === 'array') {
    return [sampleFromSchema(schema.items as Record<string, unknown>, rootSpec, schemas, depth + 1)]
  }
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (props && typeof props === 'object') {
    const obj: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(props)) {
      if (FORBIDDEN_KEYS.has(k)) continue
      obj[k] = sampleFromSchema(v, rootSpec, schemas, depth + 1)
    }
    return obj
  }
  return {}
}

function inferOpenApiAuth(
  opSecurity: unknown,
  rootSecurity: unknown,
  schemes: Record<string, Record<string, unknown>>
): AuthConfig {
  const secList = Array.isArray(opSecurity)
    ? opSecurity
    : Array.isArray(rootSecurity)
      ? rootSecurity
      : []
  for (const item of secList) {
    if (!item || typeof item !== 'object') continue
    for (const schemeName of Object.keys(item as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(schemeName) || !Object.prototype.hasOwnProperty.call(schemes, schemeName)) {
        continue
      }
      const def = schemes[schemeName]
      if (!def || typeof def !== 'object') continue
      const studioExt =
        def['x-api-studio-auth'] && typeof def['x-api-studio-auth'] === 'object'
          ? (def['x-api-studio-auth'] as Record<string, unknown>)
          : null
      if (studioExt?.type === 'aws-sigv4') {
        return {
          type: 'aws-sigv4',
          accessKeyId: '{{AWS_ACCESS_KEY_ID}}',
          secretAccessKey: '{{AWS_SECRET_ACCESS_KEY}}',
          region: String(studioExt.region || 'us-east-1'),
          service: String(studioExt.service || 'execute-api')
        }
      }
      if (studioExt?.type === 'oauth1') {
        const sigM = studioExt.signatureMethod === 'HMAC-SHA256' ? 'HMAC-SHA256' : 'HMAC-SHA1'
        return {
          type: 'oauth1',
          consumerKey: '{{OAUTH1_CONSUMER_KEY}}',
          consumerSecret: '{{OAUTH1_CONSUMER_SECRET}}',
          signatureMethod: sigM
        }
      }
      const type = String(def.type || '').toLowerCase()
      const scheme = String(def.scheme || '').toLowerCase()
      if (type === 'http' && scheme === 'bearer') {
        return { type: 'bearer', token: '{{API_TOKEN}}' }
      }
      if (type === 'http' && scheme === 'basic') {
        return { type: 'basic', username: '{{API_USER}}', password: '{{API_PASSWORD}}' }
      }
      if (type === 'http' && scheme === 'digest') {
        return { type: 'digest', username: '{{DIGEST_USER}}', password: '{{DIGEST_PASSWORD}}' }
      }
      if (type === 'apikey') {
        const keyName = typeof def.name === 'string' && def.name ? def.name : 'X-API-Key'
        const loc = def.in === 'query' ? 'query' : 'header'
        return { type: 'apikey', key: keyName, value: '{{API_KEY}}', in: loc }
      }
      if (type === 'oauth2') {
        return { type: 'bearer', token: '{{OAUTH_TOKEN}}' }
      }
    }
  }
  return { type: 'none' }
}

export function importOpenApiSpec(jsonOrYamlText: string): HttpDocument {
  let spec: Record<string, unknown>
  try {
    const parsed = parseSimpleYaml(jsonOrYamlText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Root must be an object')
    }
    spec = parsed as Record<string, unknown>
  } catch {
    throw new Error(
      'Could not parse OpenAPI / Swagger spec. Provide valid OpenAPI 3.x or Swagger 2.0 JSON or YAML.'
    )
  }

  const paths = spec.paths as Record<string, Record<string, unknown>> | undefined
  if (!paths || typeof paths !== 'object') {
    throw new Error('Not a valid OpenAPI / Swagger JSON (missing "paths").')
  }

  const info = (spec.info || {}) as { title?: string; version?: string }
  let baseUrl = 'http://localhost:3000'
  if (Array.isArray(spec.servers) && spec.servers.length > 0) {
    const s0 = spec.servers[0] as { url?: unknown } | null | undefined
    if (s0 && typeof s0.url === 'string' && s0.url.trim()) {
      baseUrl = s0.url.trim().replace(/\/$/, '')
    }
  } else if (typeof spec.host === 'string') {
    const scheme = Array.isArray(spec.schemes) && spec.schemes[0] ? String(spec.schemes[0]) : 'https'
    const basePath = typeof spec.basePath === 'string' ? spec.basePath : ''
    baseUrl = `${scheme}://${spec.host}${basePath}`.replace(/\/$/, '')
  }

  const components = (spec.components || {}) as {
    schemas?: Record<string, Record<string, unknown>>
    securitySchemes?: Record<string, Record<string, unknown>>
  }
  const definitions = (spec.definitions || {}) as Record<string, Record<string, unknown>>
  const schemas = components.schemas || definitions
  const securitySchemes =
    components.securitySchemes ||
    ((spec.securityDefinitions as Record<string, Record<string, unknown>>) || {})

  const variables: KeyValueRow[] = [{ key: 'baseUrl', value: baseUrl, enabled: true }]
  const requests: HttpRequestBlock[] = []
  let idx = 0

  type OaParam = {
    $ref?: string
    name?: string
    in?: string
    example?: unknown
    schema?: Record<string, unknown>
  }
  const resolveParams = (rawList: unknown): OaParam[] => {
    if (!Array.isArray(rawList)) return []
    return rawList
      .map((item) => {
        if (!item || typeof item !== 'object') return null
        const p = item as OaParam
        if (typeof p.$ref === 'string') {
          const r = resolvePointer(spec, p.$ref)
          return r && typeof r === 'object' ? (r as OaParam) : null
        }
        return p
      })
      .filter((x): x is OaParam => x !== null)
  }

  for (const [routePath, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue
    const pathParams = resolveParams((pathItem as Record<string, unknown>).parameters)
    for (const [mKey, opRaw] of Object.entries(pathItem)) {
      const mUpper = mKey.toUpperCase() as HttpMethod
      if (!VALID_METHODS.has(mUpper) || !opRaw || typeof opRaw !== 'object') continue
      const op = opRaw as Record<string, unknown>
      const params = [...pathParams, ...resolveParams(op.parameters)]

      let urlPath = routePath.replace(/\{([^}]+)\}/g, '{{$1}}')
      const queryPairs = params
        .filter((p) => p.in === 'query' && p.name)
        .map(
          (p) =>
            `${encodePreservingTemplates(p.name!)}=${
              p.example !== undefined
                ? encodePreservingTemplates(String(p.example))
                : `{{${p.name}}}`
            }`
        )
      if (queryPairs.length > 0) urlPath += `?${queryPairs.join('&')}`

      const headers: KeyValueRow[] = [{ key: 'Accept', value: 'application/json', enabled: true }]
      for (const p of params.filter((x) => x.in === 'header' && x.name)) {
        headers.push({
          key: p.name!,
          value: p.example !== undefined ? String(p.example) : `{{${p.name}}}`,
          enabled: true
        })
      }

      let body = ''
      let bodyKind: BodyKind = 'raw'
      let binaryFilePath: string | undefined
      let formFields: FormFieldRow[] | undefined
      let reqBody = op.requestBody as
        | {
            $ref?: string
            content?: Record<string, { schema?: Record<string, unknown>; example?: unknown }>
          }
        | undefined
      if (reqBody && typeof reqBody.$ref === 'string') {
        reqBody = resolvePointer(spec, reqBody.$ref) as typeof reqBody
      }
      const contentMap = reqBody?.content || {}
      const jsonMimeKey = Object.keys(contentMap).find(
        (k) => k === 'application/json' || /^application\/.+\+json$/i.test(k)
      )
      const jsonContent = jsonMimeKey ? contentMap[jsonMimeKey] : undefined
      const formContent = contentMap['application/x-www-form-urlencoded']
      const mpContent = contentMap['multipart/form-data']
      const binMimeKey = Object.keys(contentMap).find(
        (k) =>
          k === 'application/octet-stream' ||
          contentMap[k]?.schema?.contentMediaType === 'application/octet-stream' ||
          contentMap[k]?.schema?.format === 'binary'
      )

      if (jsonContent) {
        headers.push({ key: 'Content-Type', value: jsonMimeKey!, enabled: true })
        const sample =
          jsonContent.example !== undefined
            ? jsonContent.example
            : sampleFromSchema(jsonContent.schema, spec, schemas)
        body = JSON.stringify(sample, null, 2)
      } else if (formContent) {
        bodyKind = 'form'
        const sample = sampleFromSchema(formContent.schema, spec, schemas)
        if (sample && typeof sample === 'object' && !Array.isArray(sample)) {
          formFields = Object.entries(sample as Record<string, unknown>).map(([k, v]) => ({
            key: k,
            value: String(v ?? ''),
            kind: 'text' as const,
            enabled: true
          }))
        }
      } else if (mpContent) {
        bodyKind = 'multipart'
        const sample = sampleFromSchema(mpContent.schema, spec, schemas)
        const props = (mpContent.schema?.properties || {}) as Record<
          string,
          Record<string, unknown>
        >
        if (sample && typeof sample === 'object' && !Array.isArray(sample)) {
          formFields = Object.entries(sample as Record<string, unknown>).map(([k, v]) => {
            const isBin = props[k]?.format === 'binary'
            return {
              key: k,
              value: isBin ? './file.bin' : String(v ?? ''),
              kind: (isBin ? 'file' : 'text') as 'text' | 'file',
              enabled: true
            }
          })
        }
      } else if (binMimeKey) {
        bodyKind = 'binary'
        const exPath = contentMap[binMimeKey]?.example
        binaryFilePath = typeof exPath === 'string' && exPath.trim() ? exPath.trim() : './file.bin'
        headers.push({ key: 'Content-Type', value: binMimeKey, enabled: true })
      } else {
        const otherMimeKey = Object.keys(contentMap)[0]
        if (otherMimeKey && contentMap[otherMimeKey]) {
          headers.push({ key: 'Content-Type', value: otherMimeKey, enabled: true })
          const entry = contentMap[otherMimeKey]
          if (typeof entry.example === 'string') {
            body = entry.example
          } else if (entry.example !== undefined) {
            body = String(entry.example)
          }
        } else {
          const swBodyParam = params.find((p) => p.in === 'body' && p.schema)
          if (swBodyParam?.schema) {
            headers.push({ key: 'Content-Type', value: 'application/json', enabled: true })
            body = JSON.stringify(sampleFromSchema(swBodyParam.schema, spec, schemas), null, 2)
          }
        }
      }

      const auth = inferOpenApiAuth(op.security, spec.security, securitySchemes)
      const firstTag =
        Array.isArray(op.tags) && typeof op.tags[0] === 'string' ? op.tags[0].trim() : ''
      const rawSummary =
        (typeof op.summary === 'string' && op.summary.trim()) ||
        (typeof op.operationId === 'string' && op.operationId.trim()) ||
        `${mUpper} ${routePath}`
      const summary = firstTag ? `${firstTag} / ${rawSummary}` : rawSummary

      idx += 1
      requests.push({
        id: `oa-${idx}`,
        name: summary,
        method: mUpper,
        url: `{{baseUrl}}${urlPath}`,
        headers,
        body,
        bodyKind,
        ...(binaryFilePath ? { binaryFilePath } : {}),
        ...(formFields ? { formFields } : {}),
        auth,
        expects: [],
        captures: [],
        comments: []
      })
    }
  }

  const title = info.title
    ? `# Imported from OpenAPI: ${info.title}${info.version ? ` v${info.version}` : ''}`
    : '# Imported from OpenAPI'
  return { preamble: [title], variables, requests }
}

export function importOpenApiToMockRoutes(jsonOrYamlText: string): MockRouteRule[] {
  let spec: Record<string, unknown>
  try {
    const parsed = parseSimpleYaml(jsonOrYamlText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Root must be an object')
    }
    spec = parsed as Record<string, unknown>
  } catch {
    throw new Error('Provide valid OpenAPI 3.x or Swagger 2.0 YAML or JSON.')
  }

  const paths = spec.paths as Record<string, Record<string, unknown>> | undefined
  if (!paths || typeof paths !== 'object') {
    throw new Error('OpenAPI spec is missing "paths".')
  }

  const components = (spec.components || {}) as {
    schemas?: Record<string, Record<string, unknown>>
  }
  const definitions = (spec.definitions || {}) as Record<string, Record<string, unknown>>
  const schemas = components.schemas || definitions

  const routes: MockRouteRule[] = []
  let idx = 0

  for (const [rawPath, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue
    const paramNames: string[] = []
    const pattern = rawPath.replace(/\{([^}]+)\}/g, (_, p: string) => {
      paramNames.push(p)
      return `:${p}`
    })

    for (const [mKey, opRaw] of Object.entries(pathItem)) {
      const method = mKey.toUpperCase() as HttpMethod
      if (!VALID_METHODS.has(method) || !opRaw || typeof opRaw !== 'object') continue
      const op = opRaw as Record<string, unknown>
      const responses = (op.responses || {}) as Record<string, Record<string, unknown>>

      // Pick first 2xx status code (prefer 200/201), fallback to 200
      const codes = Object.keys(responses)
      const chosenCode =
        codes.find((c) => c === '200') ||
        codes.find((c) => c === '201') ||
        codes.find((c) => /^2\d\d$/.test(c)) ||
        codes[0] ||
        '200'
      const status = /^\d{3}$/.test(chosenCode) ? Number(chosenCode) : 200

      let respObj = responses[chosenCode]
      if (respObj && typeof respObj.$ref === 'string') {
        const resolved = resolvePointer(spec, respObj.$ref)
        if (resolved && typeof resolved === 'object') {
          respObj = resolved as Record<string, unknown>
        }
      }

      let sample: unknown = { ok: true, mocked: true }
      let contentType = 'application/json'
      const contentMap = (respObj?.content || {}) as Record<
        string,
        { schema?: Record<string, unknown>; example?: unknown }
      >
      const jsonMime = Object.keys(contentMap).find(
        (k) => k === 'application/json' || /^application\/.+\+json$/i.test(k)
      )
      if (jsonMime && contentMap[jsonMime]) {
        contentType = jsonMime
        const entry = contentMap[jsonMime]
        sample =
          entry.example !== undefined
            ? entry.example
            : sampleFromSchema(entry.schema, spec, schemas)
      } else if (respObj && typeof respObj.schema === 'object' && respObj.schema) {
        sample = sampleFromSchema(respObj.schema as Record<string, unknown>, spec, schemas)
      }

      // Inject {{params.id}} echo into matching top-level fields
      if (sample && typeof sample === 'object' && !Array.isArray(sample) && paramNames.length > 0) {
        const rec = sample as Record<string, unknown>
        for (const pn of paramNames) {
          if (Object.prototype.hasOwnProperty.call(rec, pn)) {
            rec[pn] = `{{params.${pn}}}`
          }
        }
      }

      idx += 1
      routes.push({
        id: `oa-mock-${Date.now().toString(36)}-${idx}`,
        enabled: true,
        method,
        pathPattern: pattern.startsWith('/') ? pattern : `/${pattern}`,
        status,
        delayMs: 0,
        contentType,
        body: status === 204 ? '' : JSON.stringify(sample, null, 2)
      })
    }
  }

  if (routes.length === 0) {
    throw new Error('No HTTP operations found in OpenAPI spec.')
  }
  return routes
}

const HAR_STATIC_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|otf|css|map|mp4|webm|mp3|wav)(?:\?|$)/i

const HAR_NOISE_HEADERS = new Set([
  'host',
  'content-length',
  'accept-encoding',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade-insecure-requests',
  'user-agent',
  'origin',
  'referer',
  'priority',
  'pragma',
  'cache-control',
  'cookie',
  'dnt',
  'sec-gpc',
  'te'
])

function isNoiseHarHeader(name: string): boolean {
  const low = name.trim().toLowerCase()
  if (!low || low.startsWith(':')) return true
  if (low.startsWith('sec-fetch-') || low.startsWith('sec-ch-ua')) return true
  return HAR_NOISE_HEADERS.has(low)
}

function isLikelyStaticHarEntry(
  entry: {
    _resourceType?: string
    request?: { method?: string; url?: string }
    response?: { content?: { mimeType?: string } }
  },
  keepOptions = false
): boolean {
  const rt = (typeof entry._resourceType === 'string' ? entry._resourceType : '').toLowerCase()
  if (['image', 'stylesheet', 'font', 'media', 'manifest', 'other'].includes(rt)) return true
  const m = (typeof entry.request?.method === 'string' ? entry.request.method : '').toUpperCase()
  if (m === 'OPTIONS' && !keepOptions) return true
  const url = typeof entry.request?.url === 'string' ? entry.request.url : ''
  if (HAR_STATIC_EXT_RE.test(url)) return true
  const mime = (
    typeof entry.response?.content?.mimeType === 'string' ? entry.response.content.mimeType : ''
  ).toLowerCase()
  if (
    mime.startsWith('image/') ||
    mime.startsWith('font/') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/') ||
    mime.includes('text/css') ||
    mime.includes('javascript')
  ) {
    return true
  }
  return false
}

const MAX_HAR_BODY_CHARS = 200_000
const MAX_INSOMNIA_REQUESTS = 150

function sanitizeSingleLine(val: unknown): string {
  return String(val ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
}

function sanitizeFileBasename(raw: unknown, fallback = 'file.bin'): string {
  const s = sanitizeSingleLine(raw)
  const base = s.split(/[\\/]/).pop()?.replace(/^\.+/, '') || ''
  return base || fallback
}

function toImportPlaceholder(prefix: string, name: string): string {
  const clean = name
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return `{{${prefix}${clean ? `_${clean}` : ''}}}`
}

function scrubHarQueryParams(url: string): string {
  const { baseUrl, params, hash } = parseQueryParams(url)
  let changed = false
  const next = params.map((p) => {
    const decodedKey = decodeKeyIterative(p.key.trim())
    if (SENSITIVE_PARAM_RE.test(decodedKey) && p.value && !isTemplateValue(p.value)) {
      changed = true
      return { ...p, value: toImportPlaceholder('PARAM', decodedKey) }
    }
    return p
  })
  let nextHash = hash
  if (hash && hash.length > 1 && hash.includes('=')) {
    const hashBody = hash.slice(1)
    const hqIdx = hashBody.indexOf('?')
    const prefix = hqIdx >= 0 ? hashBody.slice(0, hqIdx + 1) : ''
    const paramStr = hqIdx >= 0 ? hashBody.slice(hqIdx + 1) : hashBody
    let hashChanged = false
    const scrubbedParts = paramStr.split('&').map((part) => {
      const eq = part.indexOf('=')
      if (eq <= 0) return part
      const k = part.slice(0, eq)
      const v = part.slice(eq + 1)
      const decodedKey = decodeKeyIterative(k.trim())
      if (v && !isTemplateValue(v) && SENSITIVE_PARAM_RE.test(decodedKey)) {
        hashChanged = true
        return `${k}=${toImportPlaceholder('PARAM', decodedKey)}`
      }
      return part
    })
    if (hashChanged) {
      changed = true
      nextHash = `#${prefix}${scrubbedParts.join('&')}`
    }
  }
  return changed ? buildUrlWithParams(baseUrl, next, nextHash) : url
}

export function importHarArchive(
  jsonText: string,
  options?: { includeAssets?: boolean; maxEntries?: number }
): HttpDocument {
  let parsed: { log?: { creator?: { name?: string }; entries?: unknown[] } }
  try {
    parsed = JSON.parse(String(jsonText ?? '').replace(/^\uFEFF+/, '')) as {
      log?: { creator?: { name?: string }; entries?: unknown[] }
    }
  } catch {
    throw new Error('Invalid HAR JSON. Export a HAR archive from browser DevTools Network tab.')
  }
  const rawEntries = parsed?.log?.entries
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new Error('HAR archive contains no log.entries.')
  }
  const keepOptions = parsed?.log?.creator?.name === 'Orca API Studio'

  type HarEntry = {
    _resourceType?: string
    request?: {
      method?: string
      url?: string
      headers?: unknown
      postData?: {
        mimeType?: string
        text?: string
        params?: unknown
      }
    }
    response?: { content?: { mimeType?: string } }
  }

  const allEntries = rawEntries.filter((e): e is HarEntry => Boolean(e && typeof e === 'object'))
  const filtered = options?.includeAssets
    ? allEntries
    : allEntries.filter((e) => !isLikelyStaticHarEntry(e, keepOptions))
  const chosen = (filtered.length > 0 ? filtered : allEntries).slice(0, options?.maxEntries ?? 100)

  // Detect most common origin across imported entries for clean @baseUrl variable
  const originCounts = new Map<string, number>()
  for (const e of chosen) {
    const u = typeof e.request?.url === 'string' ? e.request.url.trim() : ''
    try {
      const origin = new URL(u).origin
      originCounts.set(origin, (originCounts.get(origin) || 0) + 1)
    } catch {
      // ignore template / invalid URL
    }
  }
  let topOrigin = ''
  let topCount = 0
  for (const [orig, cnt] of originCounts.entries()) {
    if (cnt > topCount) {
      topOrigin = orig
      topCount = cnt
    }
  }
  const useBaseUrl = topCount >= 2 && Boolean(topOrigin)
  const variables: KeyValueRow[] = useBaseUrl
    ? [{ key: 'baseUrl', value: topOrigin, enabled: true }]
    : []

  const requests: HttpRequestBlock[] = []
  let idx = 0
  for (const entry of chosen) {
    const r = entry.request
    if (!r || typeof r !== 'object' || typeof r.url !== 'string') continue
    const trimmedUrl = r.url.trim()
    const isHttpUrl = /^https?:\/\//i.test(trimmedUrl)
    const isTplUrl = /^\{\{[^{}\s]+\}\}/.test(trimmedUrl)
    if (!isHttpUrl && !isTplUrl) continue

    const rawMethod = String(r.method || 'GET').toUpperCase() as HttpMethod
    const method: HttpMethod = VALID_METHODS.has(rawMethod) ? rawMethod : 'GET'
    const fullUrl = sanitizeSingleLine(trimmedUrl)
    let parsedUrl: URL | null = null
    if (isHttpUrl) {
      try {
        parsedUrl = new URL(fullUrl)
      } catch {
        continue
      }
    }
    const scrubbedUrl = scrubHarQueryParams(fullUrl)
    const finalUrl =
      useBaseUrl && parsedUrl && parsedUrl.origin === topOrigin
        ? scrubbedUrl.replace(/^https?:\/\/[^/?#]+/i, '{{baseUrl}}')
        : scrubbedUrl

    const headers: KeyValueRow[] = []
    let auth: AuthConfig = { type: 'none' }
    const rawHeaders = Array.isArray(r.headers) ? r.headers : []
    for (const hRaw of rawHeaders) {
      if (!hRaw || typeof hRaw !== 'object') continue
      const h = hRaw as { name?: unknown; value?: unknown }
      const key = sanitizeSingleLine(h.name)
      const val = sanitizeSingleLine(h.value)
      if (!key || isNoiseHarHeader(key)) continue
      const lowKey = key.toLowerCase()
      if (lowKey === 'authorization' || lowKey === 'proxy-authorization') {
        if (lowKey === 'authorization' && /^Bearer\s+/i.test(val)) {
          auth = { type: 'bearer', token: '{{API_TOKEN}}' }
        } else if (lowKey === 'authorization' && /^Basic\s+/i.test(val)) {
          auth = { type: 'basic', username: '{{USERNAME}}', password: '{{PASSWORD}}' }
        } else {
          const scheme = val.split(/\s+/)[0]
          headers.push({
            key,
            value: scheme && val.includes(' ') ? `${scheme} {{API_TOKEN}}` : '{{API_TOKEN}}',
            enabled: true
          })
        }
        continue
      }
      if (SENSITIVE_HEADER_RE.test(key)) {
        headers.push({ key, value: toImportPlaceholder('HEADER', key), enabled: true })
        continue
      }
      headers.push({ key, value: val, enabled: true })
    }

    let body = ''
    let bodyKind: BodyKind = 'raw'
    let formFields: FormFieldRow[] | undefined
    const pd = r.postData && typeof r.postData === 'object' ? r.postData : undefined
    if (pd && !['GET', 'HEAD'].includes(method)) {
      const mime = String(pd.mimeType || '').toLowerCase()
      const pdParams = Array.isArray(pd.params)
        ? pd.params.filter((p): p is { name?: unknown; value?: unknown; fileName?: unknown } =>
            Boolean(p && typeof p === 'object')
          )
        : []
      if (mime.includes('application/x-www-form-urlencoded') && pdParams.length > 0) {
        bodyKind = 'form'
        formFields = pdParams
          .map((p) => ({
            key: sanitizeSingleLine(p.name),
            value: sanitizeSingleLine(p.value),
            kind: 'text' as const,
            enabled: true
          }))
          .filter((f) => f.key)
      } else if (mime.includes('multipart/form-data') && pdParams.length > 0) {
        bodyKind = 'multipart'
        formFields = pdParams
          .map((p) => {
            const hasFile = typeof p.fileName === 'string' && p.fileName.trim().length > 0
            return {
              key: sanitizeSingleLine(p.name),
              value: hasFile
                ? `./${sanitizeFileBasename(p.fileName)}`
                : sanitizeSingleLine(p.value),
              kind: (hasFile ? 'file' : 'text') as 'text' | 'file',
              enabled: true
            }
          })
          .filter((f) => f.key)
      } else if (typeof pd.text === 'string' && pd.text.trim()) {
        if (pd.text.length > MAX_HAR_BODY_CHARS) {
          body = `${pd.text.slice(0, MAX_HAR_BODY_CHARS)}\n/* [truncated ${pd.text.length - MAX_HAR_BODY_CHARS} chars during HAR import] */`
        } else {
          body = pd.text
          try {
            body = JSON.stringify(JSON.parse(pd.text), null, 2)
          } catch {
            // keep raw text
          }
        }
      }
    }

    const pathLabel = parsedUrl
      ? parsedUrl.pathname.slice(0, 48) || '/'
      : fullUrl.replace(/^\{\{[^{}\s]+\}\}/, '').split(/[?#]/, 1)[0].slice(0, 48) || '/'
    idx += 1
    requests.push({
      id: `har-${idx}`,
      name: `${method} ${pathLabel}`,
      method,
      url: finalUrl,
      headers,
      body,
      bodyKind,
      ...(formFields ? { formFields } : {}),
      auth,
      expects: [],
      captures: [],
      comments: []
    })
  }

  if (requests.length === 0) {
    throw new Error('No HTTP(S) requests found in HAR archive.')
  }
  return {
    preamble: [
      `# Imported from HAR (${requests.length} requests; browser cookies, credentials & noise headers scrubbed)`
    ],
    variables,
    requests
  }
}

export function importInsomniaExport(jsonOrYamlText: string): HttpDocument {
  let data: { _type?: string; resources?: unknown[] }
  try {
    const parsed = parseSimpleYaml(jsonOrYamlText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Root must be object')
    }
    data = parsed as { _type?: string; resources?: unknown[] }
  } catch {
    throw new Error('Invalid Insomnia v4 export. Provide valid Insomnia JSON or YAML.')
  }

  const resources = Array.isArray(data.resources)
    ? data.resources.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    : []
  if (resources.length === 0) {
    throw new Error('Insomnia export contains no resources array.')
  }

  const groupsById = new Map<string, { name: string; parentId?: string }>()
  for (const res of resources) {
    if (res._type === 'request_group' && typeof res._id === 'string') {
      groupsById.set(res._id, {
        name: sanitizeSingleLine(res.name) || 'Folder',
        parentId: typeof res.parentId === 'string' ? res.parentId : undefined
      })
    }
  }
  const folderPrefix = (parentId?: string): string => {
    const parts: string[] = []
    let cur = parentId
    const seen = new Set<string>()
    while (cur && groupsById.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      const g = groupsById.get(cur)!
      parts.unshift(g.name)
      cur = g.parentId
    }
    return parts.join(' / ')
  }

  const variables: KeyValueRow[] = []
  const seenVars = new Set<string>()
  for (const res of resources) {
    if (res._type === 'environment' && res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
      for (const [k, v] of Object.entries(res.data as Record<string, unknown>)) {
        const cleanKey = sanitizeSingleLine(k)
        if (!cleanKey || FORBIDDEN_KEYS.has(cleanKey) || seenVars.has(cleanKey)) continue
        seenVars.add(cleanKey)
        const rawVal = sanitizeSingleLine(typeof v === 'string' ? v : JSON.stringify(v ?? ''))
        const safeVal =
          SENSITIVE_JSON_KEY_RE.test(cleanKey) && rawVal && !isTemplateValue(rawVal)
            ? toImportPlaceholder('SECRET', cleanKey)
            : rawVal
        variables.push({
          key: cleanKey,
          value: safeVal,
          enabled: true
        })
      }
    }
  }

  const normalizeInsomniaTpl = (s: string): string =>
    s.replace(/\{\{\s*_\.([A-Za-z0-9_.-]+)\s*\}\}/g, '{{$1}}')

  const requests: HttpRequestBlock[] = []
  let idx = 0
  for (const res of resources) {
    if (res._type !== 'request') continue
    if (requests.length >= MAX_INSOMNIA_REQUESTS) break
    const rawMethod = String(res.method || 'GET').toUpperCase() as HttpMethod
    const method: HttpMethod = VALID_METHODS.has(rawMethod) ? rawMethod : 'GET'
    let url = sanitizeSingleLine(normalizeInsomniaTpl(String(res.url || '')))
    if (!url) continue

    const rawParams = Array.isArray(res.parameters) ? res.parameters : []
    const extraParams: KeyValueRow[] = []
    for (const pRaw of rawParams) {
      if (!pRaw || typeof pRaw !== 'object') continue
      const p = pRaw as { name?: unknown; value?: unknown; disabled?: unknown }
      const pName = sanitizeSingleLine(normalizeInsomniaTpl(String(p.name ?? '')))
      if (!pName || p.disabled) continue
      extraParams.push({
        key: pName,
        value: sanitizeSingleLine(normalizeInsomniaTpl(String(p.value ?? ''))),
        enabled: true
      })
    }
    if (extraParams.length > 0) {
      const parsedQ = parseQueryParams(url)
      url = buildUrlWithParams(parsedQ.baseUrl, [...parsedQ.params, ...extraParams], parsedQ.hash)
    }

    const headers: KeyValueRow[] = []
    if (Array.isArray(res.headers)) {
      for (const hRaw of res.headers) {
        if (!hRaw || typeof hRaw !== 'object') continue
        const h = hRaw as { name?: unknown; value?: unknown; disabled?: unknown }
        const hKey = sanitizeSingleLine(h.name)
        if (!hKey) continue
        headers.push({
          key: hKey,
          value: sanitizeSingleLine(normalizeInsomniaTpl(String(h.value ?? ''))),
          enabled: !h.disabled
        })
      }
    }

    let auth: AuthConfig = { type: 'none' }
    const insAuth =
      res.authentication && typeof res.authentication === 'object'
        ? (res.authentication as Record<string, unknown>)
        : undefined
    if (insAuth && !insAuth.disabled) {
      const aType = String(insAuth.type || '').toLowerCase()
      if (aType === 'bearer') {
        auth = {
          type: 'bearer',
          token: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.token ?? '')))
        }
      } else if (aType === 'basic') {
        auth = {
          type: 'basic',
          username: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.username ?? ''))),
          password: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.password ?? '')))
        }
      } else if (aType === 'apikey') {
        auth = {
          type: 'apikey',
          in: String(insAuth.addTo || '').toLowerCase() === 'queryparams' ? 'query' : 'header',
          key: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.key ?? 'X-API-Key'))) || 'X-API-Key',
          value: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.value ?? '')))
        }
      } else if (aType === 'oauth2') {
        const gtRaw = String(insAuth.grantType || '').toLowerCase()
        auth = {
          type: 'oauth2',
          tokenUrl: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.accessTokenUrl ?? ''))),
          ...(insAuth.authorizationUrl
            ? { authUrl: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.authorizationUrl))) }
            : {}),
          grantType:
            gtRaw === 'authorization_code'
              ? 'authorization_code'
              : gtRaw === 'refresh_token'
                ? 'refresh_token'
                : 'client_credentials',
          clientId: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.clientId ?? ''))),
          clientSecret: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.clientSecret ?? ''))),
          ...(insAuth.scope
            ? { scope: sanitizeSingleLine(normalizeInsomniaTpl(String(insAuth.scope))) }
            : {})
        }
      }
    }

    let body = ''
    let bodyKind: BodyKind = 'raw'
    let formFields: FormFieldRow[] | undefined
    const insBody =
      res.body && typeof res.body === 'object'
        ? (res.body as {
            mimeType?: unknown
            text?: unknown
            params?: unknown
          })
        : undefined
    if (insBody && !['GET', 'HEAD'].includes(method)) {
      const mimeStr = sanitizeSingleLine(insBody.mimeType)
      const mime = mimeStr.toLowerCase()
      const bParams = Array.isArray(insBody.params)
        ? insBody.params.filter(
            (p): p is { name?: unknown; value?: unknown; fileName?: unknown; type?: unknown; disabled?: unknown } =>
              Boolean(p && typeof p === 'object')
          )
        : []
      if (mime.includes('application/x-www-form-urlencoded') && bParams.length > 0) {
        bodyKind = 'form'
        formFields = bParams
          .map((p) => ({
            key: sanitizeSingleLine(normalizeInsomniaTpl(String(p.name ?? ''))),
            value: sanitizeSingleLine(normalizeInsomniaTpl(String(p.value ?? ''))),
            kind: 'text' as const,
            enabled: !p.disabled
          }))
          .filter((f) => f.key)
      } else if (mime.includes('multipart/form-data') && bParams.length > 0) {
        bodyKind = 'multipart'
        formFields = bParams
          .map((p) => {
            const isFile = p.type === 'file' || (typeof p.fileName === 'string' && p.fileName.trim().length > 0)
            return {
              key: sanitizeSingleLine(normalizeInsomniaTpl(String(p.name ?? ''))),
              value: isFile
                ? `./${sanitizeFileBasename(p.fileName)}`
                : sanitizeSingleLine(normalizeInsomniaTpl(String(p.value ?? ''))),
              kind: (isFile ? 'file' : 'text') as 'text' | 'file',
              enabled: !p.disabled
            }
          })
          .filter((f) => f.key)
      } else if (typeof insBody.text === 'string' && insBody.text.trim()) {
        body = normalizeInsomniaTpl(insBody.text)
        if (mimeStr && !headers.some((h) => h.key.toLowerCase() === 'content-type')) {
          headers.push({ key: 'Content-Type', value: mimeStr, enabled: true })
        }
      }
    }

    const prefix = folderPrefix(typeof res.parentId === 'string' ? res.parentId : undefined)
    const baseName = sanitizeSingleLine(res.name) || `${method} ${url}`
    idx += 1
    requests.push({
      id: `ins-${idx}`,
      name: prefix ? `${prefix} / ${baseName}` : baseName,
      method,
      url,
      headers,
      body,
      bodyKind,
      ...(formFields ? { formFields } : {}),
      auth,
      expects: [],
      captures: [],
      comments: []
    })
  }

  if (requests.length === 0) {
    throw new Error('No requests found in Insomnia export.')
  }
  return { preamble: ['# Imported from Insomnia v4'], variables, requests }
}

const MAX_BRUNO_REQUESTS = 200
const MAX_HOPPSCOTCH_REQUESTS = 200

const BRU_RAW_BLOCKS = new Set([
  'body:json',
  'body:text',
  'body:xml',
  'body:sparql',
  'body:graphql',
  'body:graphql:vars',
  'docs',
  'script:pre-request',
  'script:post-response',
  'tests'
])

function stripCommonIndent(lines: string[]): string {
  const nonEmpty = lines.filter((l) => l.trim().length > 0)
  if (nonEmpty.length === 0) return ''
  let minIndent = Infinity
  for (const l of nonEmpty) {
    const m = l.match(/^([ \t]*)/)
    if (m && m[1].length < minIndent) minIndent = m[1].length
  }
  const trimLen = Number.isFinite(minIndent) ? minIndent : 0
  return lines
    .map((l) => (l.length >= trimLen ? l.slice(trimLen) : l.trimStart()))
    .join('\n')
    .replace(/^\n+|\n+$/g, '')
}

function updateBraceDepth(line: string, startDepth: number): number {
  let depth = startDepth
  let inStr = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
    }
  }
  return depth
}

function parseBruKvEntries(lines: string[]): { key: string; value: string; enabled: boolean }[] {
  const out: { key: string; value: string; enabled: boolean }[] = []
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue
    let enabled = true
    let body = trimmed
    if (body.startsWith('~')) {
      enabled = false
      body = body.slice(1).trim()
    }
    const sep = body.indexOf(':')
    if (sep <= 0) continue
    const key = sanitizeSingleLine(body.slice(0, sep))
    const value = sanitizeSingleLine(body.slice(sep + 1))
    if (key) out.push({ key, value, enabled })
  }
  return out
}

function parseBruBlocks(text: string): Map<string, string[]> {
  const blocks = new Map<string, string[]>()
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const headerMatch = lines[i].match(/^([A-Za-z][A-Za-z0-9_:-]*)\s*\{\s*$/)
    if (!headerMatch) {
      i += 1
      continue
    }
    const blockName = headerMatch[1].toLowerCase()
    const isRaw = BRU_RAW_BLOCKS.has(blockName)
    let depth = 1
    const bodyLines: string[] = []
    i += 1
    while (i < lines.length) {
      const cur = lines[i]
      if (!isRaw) {
        if (cur.trim() === '}') {
          i += 1
          break
        }
        bodyLines.push(cur)
        i += 1
        continue
      }
      // For raw blocks (body:json, body:graphql, etc.), close on column-0 `}` or depth hitting 0
      if (cur === '}' && depth <= 1) {
        i += 1
        break
      }
      const nextDepth = updateBraceDepth(cur, depth)
      if (nextDepth <= 0 && cur.trim() === '}') {
        i += 1
        break
      }
      depth = Math.max(1, nextDepth)
      bodyLines.push(cur)
      i += 1
    }
    blocks.set(blockName, bodyLines)
  }
  return blocks
}

function translateBrunoAssert(key: string, value: string): ExpectRule | null {
  const k = key.trim()
  const v = value.trim()
  if (!k || !v) return null

  const parseOpVal = (expr: string): { op: string; rhs: string } => {
    const m = expr.match(/^(eq|neq|gt|gte|lt|lte|contains|isDefined|isTruthy|isNumber|isString|isBoolean|isNull)\b\s*(.*)$/i)
    if (!m) return { op: 'eq', rhs: expr }
    return { op: m[1].toLowerCase(), rhs: m[2].trim() }
  }
  const { op, rhs } = parseOpVal(v)
  const opSym: Record<string, string> = {
    eq: '==',
    neq: '!=',
    gt: '>',
    gte: '>=',
    lt: '<',
    lte: '<=',
    contains: 'contains'
  }

  if (k === 'res.status') {
    if (op === 'eq' && /^\d{3}$/.test(rhs)) return parseExpectRule(`status ${rhs}`)
    if (opSym[op] && rhs) return parseExpectRule(`status ${opSym[op]} ${rhs}`)
    return null
  }
  if (k === 'res.responseTime') {
    if ((op === 'lt' || op === 'lte') && /^\d+(?:\.\d+)?$/.test(rhs)) {
      return parseExpectRule(`time ${opSym[op]} ${rhs}`)
    }
    return null
  }
  if (k.startsWith('res.headers.')) {
    const hdr = k.slice('res.headers.'.length).replace(/^['"]|['"]$/g, '').trim()
    if (!hdr) return null
    if (op === 'isdefined') return parseExpectRule(`header ${hdr} exists`)
    if (opSym[op] && rhs) return parseExpectRule(`header ${hdr} ${opSym[op]} ${rhs}`)
    return null
  }
  if (k === 'res.body' && op === 'contains' && rhs) {
    return parseExpectRule(`contains ${rhs}`)
  }
  if (k.startsWith('res.body.')) {
    const jsonPath = `$.${k.slice('res.body.'.length)}`
    if (op === 'isdefined') return parseExpectRule(`json ${jsonPath} exists`)
    if (opSym[op] && rhs) return parseExpectRule(`json ${jsonPath} ${opSym[op]} ${rhs}`)
    return null
  }
  return null
}

function splitConcatenatedBruFiles(rawText: string): { prefix: string; text: string }[] {
  const cleaned = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const sepRe = /^(?:===+|---+)\s*(.+?\.bru)\s*(?:===+|---+)\s*$/gm
  const sepMatches = [...cleaned.matchAll(sepRe)]
  if (sepMatches.length > 0) {
    const parts: { prefix: string; text: string }[] = []
    for (let i = 0; i < sepMatches.length; i++) {
      const m = sepMatches[i]
      const start = (m.index ?? 0) + m[0].length
      const end = i + 1 < sepMatches.length ? (sepMatches[i + 1].index ?? cleaned.length) : cleaned.length
      const filePath = m[1].trim().replace(/\\/g, '/')
      const folder = filePath.includes('/')
        ? filePath.slice(0, filePath.lastIndexOf('/')).split('/').filter(Boolean).join(' / ')
        : ''
      const slice = cleaned.slice(start, end).trim()
      if (slice) parts.push({ prefix: folder, text: slice })
    }
    if (parts.length > 0) return parts
  }

  // Split multiple top-level `meta {` documents concatenated without delimiter banners
  const lines = cleaned.split('\n')
  const metaLineIndices: number[] = []
  let depth = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (depth === 0 && /^meta\s*\{\s*$/.test(line)) {
      metaLineIndices.push(i)
    }
    depth = Math.max(0, updateBraceDepth(line, depth))
  }
  if (metaLineIndices.length > 1) {
    const parts: { prefix: string; text: string }[] = []
    for (let i = 0; i < metaLineIndices.length; i++) {
      const start = metaLineIndices[i]
      const end = i + 1 < metaLineIndices.length ? metaLineIndices[i + 1] : lines.length
      const chunk = lines.slice(start, end).join('\n').trim()
      if (chunk) parts.push({ prefix: '', text: chunk })
    }
    return parts
  }

  return [{ prefix: '', text: cleaned }]
}

export function importBrunoCollection(input: string): HttpDocument {
  const trimmed = (input || '').replace(/^\uFEFF/, '').trim()
  if (!trimmed) {
    throw new Error('Paste a Bruno .bru file or JSON bundle of .bru files to import.')
  }

  const bruDocs: { prefix: string; fallbackName?: string; text: string }[] = []
  const variables: KeyValueRow[] = []
  const seenVars = new Set<string>()
  let collectionTitle = ''

  const addVar = (key: string, value: string, enabled = true) => {
    const k = sanitizeSingleLine(key)
    if (!k || seenVars.has(k)) return
    seenVars.add(k)
    variables.push({ key: k, value: sanitizeSingleLine(value), enabled })
  }

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown = null
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      parsed = null
    }
    if (parsed && typeof parsed === 'object') {
      const extractFileItem = (item: unknown) => {
        if (!item || typeof item !== 'object') return
        const rec = item as Record<string, unknown>
        const content =
          typeof rec.content === 'string'
            ? rec.content
            : typeof rec.bru === 'string'
              ? rec.bru
              : ''
        if (!content.trim()) return
        const rawPath = String(rec.path || rec.filePath || rec.name || '').replace(/\\/g, '/')
        const segs = rawPath.split('/').filter(Boolean)
        const fileName = segs.pop()?.replace(/\.bru$/i, '') || ''
        bruDocs.push({
          prefix: segs.join(' / '),
          fallbackName: fileName || undefined,
          text: content
        })
      }

      if (Array.isArray(parsed)) {
        for (const item of parsed) extractFileItem(item)
      } else {
        const obj = parsed as Record<string, unknown>
        if (typeof obj.name === 'string' && obj.name.trim()) {
          collectionTitle = sanitizeSingleLine(obj.name)
        }
        if (Array.isArray(obj.files)) {
          for (const item of obj.files) extractFileItem(item)
        } else {
          // Plain map: { "users/list.bru": "meta { ... }" }
          for (const [k, v] of Object.entries(obj)) {
            if (typeof v === 'string' && /\b(?:meta|get|post|put|patch|delete|head|options)\s*\{/i.test(v)) {
              const segs = k.replace(/\\/g, '/').split('/').filter(Boolean)
              const fileName = segs.pop()?.replace(/\.bru$/i, '') || ''
              bruDocs.push({
                prefix: segs.join(' / '),
                fallbackName: fileName || undefined,
                text: v
              })
            }
          }
        }
        const envSources = [obj.variables, obj.vars]
        for (const src of envSources) {
          if (src && typeof src === 'object' && !Array.isArray(src)) {
            for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
              addVar(k, typeof v === 'string' ? v : JSON.stringify(v ?? ''))
            }
          }
        }
      }
    }
  }

  if (bruDocs.length === 0) {
    for (const part of splitConcatenatedBruFiles(trimmed)) {
      bruDocs.push(part)
    }
  }

  const requests: HttpRequestBlock[] = []
  let idx = 0

  for (const item of bruDocs) {
    if (requests.length >= MAX_BRUNO_REQUESTS) break
    const blocks = parseBruBlocks(item.text)
    if (blocks.size === 0) continue

    const metaMap = new Map(
      parseBruKvEntries(blocks.get('meta') || []).map((e) => [e.key.toLowerCase(), e.value])
    )
    if (metaMap.get('type')?.toLowerCase() === 'graphql' && !blocks.has('post')) {
      // Allow graphql type even when method block is post
    }

    let method: HttpMethod | null = null
    let methodBlockEntries: { key: string; value: string; enabled: boolean }[] = []
    for (const m of VALID_METHODS) {
      const mLines = blocks.get(m.toLowerCase())
      if (mLines) {
        method = m
        methodBlockEntries = parseBruKvEntries(mLines)
        break
      }
    }
    if (!method) continue

    const methodMap = new Map(methodBlockEntries.map((e) => [e.key.toLowerCase(), e.value]))
    let url = sanitizeSingleLine(methodMap.get('url') || '')
    if (!url) continue

    const queryEntries = [
      ...parseBruKvEntries(blocks.get('query') || []),
      ...parseBruKvEntries(blocks.get('params:query') || [])
    ].filter((q) => q.enabled)
    if (queryEntries.length > 0) {
      const parsedQ = parseQueryParams(url)
      url = buildUrlWithParams(
        parsedQ.baseUrl,
        [...parsedQ.params, ...queryEntries.map((q) => ({ key: q.key, value: q.value, enabled: true }))],
        parsedQ.hash
      )
    }

    const pathParams = parseBruKvEntries(blocks.get('params:path') || []).map((p) => ({
      key: p.key,
      value: p.value,
      enabled: p.enabled
    }))

    const headers: KeyValueRow[] = parseBruKvEntries(blocks.get('headers') || []).map((h) => ({
      key: h.key,
      value: h.value,
      enabled: h.enabled
    }))

    const preVars = parseBruKvEntries(blocks.get('vars:pre-request') || [])
    for (const v of preVars) {
      addVar(v.key, v.value, v.enabled)
    }

    // Auth resolution
    const authHint = (methodMap.get('auth') || '').toLowerCase()
    let auth: AuthConfig = authHint === 'inherit' ? { type: 'inherit' } : { type: 'none' }
    if (blocks.has('auth:bearer') && (authHint === 'bearer' || !authHint)) {
      const m = new Map(parseBruKvEntries(blocks.get('auth:bearer')!).map((e) => [e.key.toLowerCase(), e.value]))
      auth = { type: 'bearer', token: m.get('token') || '' }
    } else if (blocks.has('auth:basic') && (authHint === 'basic' || !authHint)) {
      const m = new Map(parseBruKvEntries(blocks.get('auth:basic')!).map((e) => [e.key.toLowerCase(), e.value]))
      auth = { type: 'basic', username: m.get('username') || '', password: m.get('password') || '' }
    } else if (blocks.has('auth:apikey') && (authHint === 'apikey' || !authHint)) {
      const m = new Map(parseBruKvEntries(blocks.get('auth:apikey')!).map((e) => [e.key.toLowerCase(), e.value]))
      const loc = (m.get('placement') || m.get('in') || 'header').toLowerCase()
      auth = {
        type: 'apikey',
        key: m.get('key') || 'X-API-Key',
        value: m.get('value') || '',
        in: loc === 'query' || loc === 'queryparams' ? 'query' : 'header'
      }
    } else if (blocks.has('auth:awsv4') && (authHint === 'awsv4' || !authHint)) {
      const m = new Map(parseBruKvEntries(blocks.get('auth:awsv4')!).map((e) => [e.key.toLowerCase(), e.value]))
      const sess = m.get('sessiontoken') || m.get('session_token') || ''
      auth = {
        type: 'aws-sigv4',
        accessKeyId: m.get('accesskeyid') || m.get('access_key_id') || '',
        secretAccessKey: m.get('secretaccesskey') || m.get('secret_access_key') || '',
        ...(sess ? { sessionToken: sess } : {}),
        region: m.get('region') || 'us-east-1',
        service: m.get('service') || 'execute-api'
      }
    } else if (blocks.has('auth:digest') && (authHint === 'digest' || !authHint)) {
      const m = new Map(parseBruKvEntries(blocks.get('auth:digest')!).map((e) => [e.key.toLowerCase(), e.value]))
      auth = { type: 'digest', username: m.get('username') || '', password: m.get('password') || '' }
    }

    // Body resolution
    let body = ''
    let bodyKind: BodyKind = 'raw'
    let formFields: FormFieldRow[] | undefined
    const bodyHint = (methodMap.get('body') || '').toLowerCase()

    if (blocks.has('body:json') && (bodyHint === 'json' || !bodyHint)) {
      body = stripCommonIndent(blocks.get('body:json')!)
      if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'application/json', enabled: true })
      }
    } else if (blocks.has('body:graphql') && (bodyHint === 'graphql' || !bodyHint)) {
      bodyKind = 'graphql'
      const gqlQuery = stripCommonIndent(blocks.get('body:graphql')!)
      const rawVars = blocks.has('body:graphql:vars')
        ? stripCommonIndent(blocks.get('body:graphql:vars')!)
        : ''
      let parsedVars: unknown = undefined
      if (rawVars) {
        try {
          parsedVars = JSON.parse(rawVars)
        } catch {
          parsedVars = undefined
        }
      }
      body = JSON.stringify(
        parsedVars !== undefined ? { query: gqlQuery, variables: parsedVars } : { query: gqlQuery },
        null,
        2
      )
      if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'application/json', enabled: true })
      }
    } else if (blocks.has('body:form-urlencoded') && (bodyHint === 'formurlencoded' || !bodyHint)) {
      bodyKind = 'form'
      formFields = parseBruKvEntries(blocks.get('body:form-urlencoded')!).map((f) => ({
        key: f.key,
        value: f.value,
        kind: 'text' as const,
        enabled: f.enabled
      }))
    } else if (blocks.has('body:multipart-form') && (bodyHint === 'multipartform' || !bodyHint)) {
      bodyKind = 'multipart'
      formFields = parseBruKvEntries(blocks.get('body:multipart-form')!).map((f) => {
        const fileMatch = f.value.match(/^@file\((.+)\)$/i)
        if (fileMatch) {
          return {
            key: f.key,
            value: `./${sanitizeFileBasename(fileMatch[1])}`,
            kind: 'file' as const,
            enabled: f.enabled
          }
        }
        return { key: f.key, value: f.value, kind: 'text' as const, enabled: f.enabled }
      })
    } else if (blocks.has('body:xml') && (bodyHint === 'xml' || !bodyHint)) {
      body = stripCommonIndent(blocks.get('body:xml')!)
      if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'application/xml', enabled: true })
      }
    } else if (blocks.has('body:text') && (bodyHint === 'text' || !bodyHint)) {
      body = stripCommonIndent(blocks.get('body:text')!)
      if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'text/plain', enabled: true })
      }
    }

    const expects: ExpectRule[] = []
    for (const a of parseBruKvEntries(blocks.get('assert') || [])) {
      if (!a.enabled) continue
      const rule = translateBrunoAssert(a.key, a.value)
      if (rule) expects.push(rule)
    }

    const rawName = metaMap.get('name') || item.fallbackName || `${method} ${url}`
    const fullName = item.prefix ? `${item.prefix} / ${rawName}` : rawName
    idx += 1
    requests.push({
      id: `bru-${idx}`,
      name: sanitizeSingleLine(fullName),
      method,
      url,
      headers,
      ...(pathParams.length > 0 ? { pathParams } : {}),
      body,
      bodyKind,
      ...(formFields ? { formFields } : {}),
      auth,
      expects,
      captures: [],
      comments: []
    })
  }

  if (requests.length === 0) {
    throw new Error('No valid HTTP requests found in Bruno .bru input.')
  }
  const title = collectionTitle
    ? `# Imported from Bruno: ${collectionTitle}`
    : '# Imported from Bruno (.bru)'
  return { preamble: [title], variables, requests }
}

function normalizeHoppTpl(s: string): string {
  return s.replace(/<<\s*([A-Za-z0-9_.-]+)\s*>>/g, '{{$1}}')
}

function parseHoppAuth(rawAuth: unknown): AuthConfig | null {
  if (!rawAuth || typeof rawAuth !== 'object') return null
  const a = rawAuth as Record<string, unknown>
  if (a.authActive === false) return { type: 'none' }
  const t = String(a.authType || 'none').toLowerCase()
  if (t === 'none') return { type: 'none' }
  if (t === 'inherit') return { type: 'inherit' }
  if (t === 'bearer') {
    return { type: 'bearer', token: sanitizeSingleLine(normalizeHoppTpl(String(a.token ?? ''))) }
  }
  if (t === 'basic') {
    return {
      type: 'basic',
      username: sanitizeSingleLine(normalizeHoppTpl(String(a.username ?? ''))),
      password: sanitizeSingleLine(normalizeHoppTpl(String(a.password ?? '')))
    }
  }
  if (t === 'api-key') {
    const addTo = String(a.addTo || 'HEADERS').toUpperCase()
    return {
      type: 'apikey',
      key: sanitizeSingleLine(normalizeHoppTpl(String(a.key ?? 'X-API-Key'))) || 'X-API-Key',
      value: sanitizeSingleLine(normalizeHoppTpl(String(a.value ?? ''))),
      in: addTo === 'QUERY_PARAMS' ? 'query' : 'header'
    }
  }
  if (t === 'aws-signature') {
    const sess = sanitizeSingleLine(normalizeHoppTpl(String(a.serviceToken ?? a.sessionToken ?? '')))
    return {
      type: 'aws-sigv4',
      accessKeyId: sanitizeSingleLine(normalizeHoppTpl(String(a.accessKey ?? a.accessKeyId ?? ''))),
      secretAccessKey: sanitizeSingleLine(normalizeHoppTpl(String(a.secretKey ?? a.secretAccessKey ?? ''))),
      ...(sess ? { sessionToken: sess } : {}),
      region: sanitizeSingleLine(normalizeHoppTpl(String(a.region ?? 'us-east-1'))) || 'us-east-1',
      service: sanitizeSingleLine(normalizeHoppTpl(String(a.serviceName ?? a.service ?? 'execute-api'))) || 'execute-api'
    }
  }
  if (t === 'digest') {
    const algRaw = String(a.algorithm || '').toUpperCase()
    const algorithm = algRaw === 'SHA-256' ? 'SHA-256' : algRaw === 'MD5' ? 'MD5' : undefined
    return {
      type: 'digest',
      username: sanitizeSingleLine(normalizeHoppTpl(String(a.username ?? ''))),
      password: sanitizeSingleLine(normalizeHoppTpl(String(a.password ?? ''))),
      ...(algorithm ? { algorithm } : {})
    }
  }
  if (t === 'oauth-2') {
    const info =
      a.grantTypeInfo && typeof a.grantTypeInfo === 'object'
        ? (a.grantTypeInfo as Record<string, unknown>)
        : {}
    const gtRaw = String(info.grantType || a.grantType || 'CLIENT_CREDENTIALS').toLowerCase()
    const grantType = gtRaw.includes('auth')
      ? 'authorization_code'
      : gtRaw.includes('refresh')
        ? 'refresh_token'
        : 'client_credentials'
    const authUrl = sanitizeSingleLine(normalizeHoppTpl(String(info.authEndpoint ?? a.authUrl ?? '')))
    const scope = sanitizeSingleLine(normalizeHoppTpl(String(info.scopes ?? a.scopes ?? a.scope ?? '')))
    return {
      type: 'oauth2',
      tokenUrl: sanitizeSingleLine(normalizeHoppTpl(String(info.tokenEndpoint ?? a.accessTokenUrl ?? a.tokenUrl ?? ''))),
      ...(authUrl ? { authUrl } : {}),
      grantType,
      clientId: sanitizeSingleLine(normalizeHoppTpl(String(info.clientID ?? info.clientId ?? a.clientId ?? ''))),
      clientSecret: sanitizeSingleLine(normalizeHoppTpl(String(info.clientSecret ?? a.clientSecret ?? ''))),
      ...(scope ? { scope } : {})
    }
  }
  return null
}

function parseHoppHeaderList(raw: unknown): KeyValueRow[] {
  if (!Array.isArray(raw)) return []
  const out: KeyValueRow[] = []
  for (const hRaw of raw) {
    if (!hRaw || typeof hRaw !== 'object') continue
    const h = hRaw as { key?: unknown; value?: unknown; active?: unknown }
    const key = sanitizeSingleLine(normalizeHoppTpl(String(h.key ?? '')))
    if (!key) continue
    out.push({
      key,
      value: sanitizeSingleLine(normalizeHoppTpl(String(h.value ?? ''))),
      enabled: h.active !== false
    })
  }
  return out
}

export function importHoppscotchCollection(jsonText: string): HttpDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse((jsonText || '').replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('Invalid Hoppscotch JSON. Export a collection JSON from Hoppscotch.')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Hoppscotch export must be a JSON object or array of collections.')
  }

  const requests: HttpRequestBlock[] = []
  let idx = 0
  let title = ''

  const addRequest = (
    rawReq: Record<string, unknown>,
    prefix: string,
    inheritedAuth: AuthConfig,
    inheritedHeaders: KeyValueRow[]
  ) => {
    if (requests.length >= MAX_HOPPSCOTCH_REQUESTS) return
    const rawMethod = String(rawReq.method || 'GET').toUpperCase() as HttpMethod
    const method: HttpMethod = VALID_METHODS.has(rawMethod) ? rawMethod : 'GET'
    let url = sanitizeSingleLine(normalizeHoppTpl(String(rawReq.endpoint || rawReq.url || '')))
    if (!url) return

    if (Array.isArray(rawReq.params)) {
      const qRows: KeyValueRow[] = []
      for (const pRaw of rawReq.params) {
        if (!pRaw || typeof pRaw !== 'object') continue
        const p = pRaw as { key?: unknown; value?: unknown; active?: unknown }
        const pk = sanitizeSingleLine(normalizeHoppTpl(String(p.key ?? '')))
        if (!pk || p.active === false) continue
        qRows.push({
          key: pk,
          value: sanitizeSingleLine(normalizeHoppTpl(String(p.value ?? ''))),
          enabled: true
        })
      }
      if (qRows.length > 0) {
        const parsedQ = parseQueryParams(url)
        url = buildUrlWithParams(parsedQ.baseUrl, [...parsedQ.params, ...qRows], parsedQ.hash)
      }
    }

    const reqHeaders = parseHoppHeaderList(rawReq.headers)
    const mergedHeaders: KeyValueRow[] = []
    const seenHdr = new Set<string>()
    for (const h of [...reqHeaders, ...inheritedHeaders]) {
      const low = h.key.toLowerCase()
      if (seenHdr.has(low)) continue
      seenHdr.add(low)
      mergedHeaders.push(h)
    }

    const ownAuth = parseHoppAuth(rawReq.auth)
    const auth: AuthConfig =
      !ownAuth || ownAuth.type === 'inherit' ? inheritedAuth : ownAuth

    let body = ''
    let bodyKind: BodyKind = 'raw'
    let formFields: FormFieldRow[] | undefined
    const rawBody =
      rawReq.body && typeof rawReq.body === 'object'
        ? (rawReq.body as { contentType?: unknown; body?: unknown })
        : undefined
    if (rawBody && !['GET', 'HEAD'].includes(method)) {
      const ct = sanitizeSingleLine(rawBody.contentType)
      const ctLow = ct.toLowerCase()
      if (ctLow.includes('application/x-www-form-urlencoded')) {
        bodyKind = 'form'
        if (Array.isArray(rawBody.body)) {
          formFields = rawBody.body
            .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
            .map((x) => ({
              key: sanitizeSingleLine(normalizeHoppTpl(String(x.key ?? ''))),
              value: sanitizeSingleLine(normalizeHoppTpl(String(x.value ?? ''))),
              kind: 'text' as const,
              enabled: x.active !== false
            }))
            .filter((f) => f.key)
        } else if (typeof rawBody.body === 'string' && rawBody.body.trim()) {
          const textBody = normalizeHoppTpl(rawBody.body.trim())
          const pairs = textBody.includes('\n')
            ? textBody.split(/\r?\n/).map((line) => {
                const sep = line.indexOf(':')
                return sep > 0 ? [line.slice(0, sep), line.slice(sep + 1)] : line.split('=')
              })
            : textBody.split('&').map((part) => part.split('='))
          formFields = pairs
            .map(([k, v]) => ({
              key: sanitizeSingleLine(k || ''),
              value: sanitizeSingleLine(v || ''),
              kind: 'text' as const,
              enabled: true
            }))
            .filter((f) => f.key)
        }
      } else if (ctLow.includes('multipart/form-data') && Array.isArray(rawBody.body)) {
        bodyKind = 'multipart'
        formFields = rawBody.body
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
          .map((x) => {
            const isFile = Boolean(x.isFile)
            return {
              key: sanitizeSingleLine(normalizeHoppTpl(String(x.key ?? ''))),
              value: isFile
                ? `./${sanitizeFileBasename(x.value)}`
                : sanitizeSingleLine(normalizeHoppTpl(String(x.value ?? ''))),
              kind: (isFile ? 'file' : 'text') as 'text' | 'file',
              enabled: x.active !== false
            }
          })
          .filter((f) => f.key)
      } else if (typeof rawBody.body === 'string' && rawBody.body.trim()) {
        body = normalizeHoppTpl(rawBody.body)
        if (ct && !mergedHeaders.some((h) => h.key.toLowerCase() === 'content-type')) {
          mergedHeaders.push({ key: 'Content-Type', value: ct, enabled: true })
        }
      }
    }

    const reqName = sanitizeSingleLine(String(rawReq.name || '')) || `${method} ${url}`
    idx += 1
    requests.push({
      id: `hopp-${idx}`,
      name: prefix ? `${prefix} / ${reqName}` : reqName,
      method,
      url,
      headers: mergedHeaders,
      body,
      bodyKind,
      ...(formFields ? { formFields } : {}),
      auth,
      expects: [],
      captures: [],
      comments: []
    })
  }

  const walkCollection = (
    node: Record<string, unknown>,
    prefix: string,
    parentAuth: AuthConfig,
    parentHeaders: KeyValueRow[],
    depth: number
  ) => {
    if (depth > 12 || requests.length >= MAX_HOPPSCOTCH_REQUESTS) return
    const nodeAuth = parseHoppAuth(node.auth)
    const effectiveAuth: AuthConfig =
      !nodeAuth || nodeAuth.type === 'inherit' ? parentAuth : nodeAuth
    const ownHeaders = parseHoppHeaderList(node.headers)
    const effectiveHeaders = [...ownHeaders, ...parentHeaders]

    if (Array.isArray(node.requests)) {
      for (const r of node.requests) {
        if (r && typeof r === 'object') {
          addRequest(r as Record<string, unknown>, prefix, effectiveAuth, effectiveHeaders)
        }
      }
    }
    if (Array.isArray(node.folders)) {
      for (const f of node.folders) {
        if (!f || typeof f !== 'object') continue
        const fRec = f as Record<string, unknown>
        const fName = sanitizeSingleLine(String(fRec.name || 'Folder'))
        const nextPrefix = prefix ? `${prefix} / ${fName}` : fName
        walkCollection(fRec, nextPrefix, effectiveAuth, effectiveHeaders, depth + 1)
      }
    }
  }

  if (Array.isArray(parsed)) {
    for (const col of parsed) {
      if (!col || typeof col !== 'object') continue
      const cRec = col as Record<string, unknown>
      const cName = sanitizeSingleLine(String(cRec.name || ''))
      if (!title && cName) title = cName
      walkCollection(cRec, parsed.length > 1 ? cName : '', { type: 'none' }, [], 0)
    }
  } else {
    const rec = parsed as Record<string, unknown>
    if (typeof rec.endpoint === 'string' && !Array.isArray(rec.requests) && !Array.isArray(rec.folders)) {
      addRequest(rec, '', { type: 'none' }, [])
    } else {
      title = sanitizeSingleLine(String(rec.name || ''))
      walkCollection(rec, '', { type: 'none' }, [], 0)
    }
  }

  if (requests.length === 0) {
    throw new Error('No requests found in Hoppscotch collection JSON.')
  }
  const heading = title ? `# Imported from Hoppscotch: ${title}` : '# Imported from Hoppscotch'
  return { preamble: [heading], variables: [], requests }
}

// --- Secret-Scrubbing Helpers for Reverse Exporters ---

function isTemplateValue(val: string): boolean {
  const t = (val || '').trim()
  return /^\{\{[^{}\s]+\}\}$/.test(t)
}

function scrubSecretVal(val: string, placeholder: string): string {
  const t = (val || '').trim()
  if (!t) return ''
  if (isTemplateValue(t)) return t
  return placeholder
}

function scrubAuthForExport(
  auth: AuthConfig,
  defaultAuth?: EffectiveAuthConfig
): EffectiveAuthConfig {
  const eff = resolveEffectiveAuth(auth, defaultAuth)
  switch (eff.type) {
    case 'none':
      return { type: 'none' }
    case 'bearer':
      return { type: 'bearer', token: scrubSecretVal(eff.token, '{{API_TOKEN}}') }
    case 'basic': {
      const hasPass = Boolean(eff.password && eff.password.trim())
      return {
        type: 'basic',
        username: hasPass
          ? redactTextSecrets(scrubInlineUrlsForExport(eff.username))
          : scrubSecretVal(eff.username, '{{API_USERNAME}}'),
        password: scrubSecretVal(eff.password, '{{API_PASSWORD}}')
      }
    }
    case 'apikey':
      return {
        type: 'apikey',
        key: eff.key,
        value: scrubSecretVal(eff.value, toImportPlaceholder('API_KEY', eff.key || 'TOKEN')),
        in: eff.in
      }
    case 'oauth2':
      return {
        ...eff,
        tokenUrl: scrubUrlForExport(eff.tokenUrl),
        ...(eff.authUrl ? { authUrl: scrubUrlForExport(eff.authUrl) } : {}),
        ...(eff.deviceAuthUrl ? { deviceAuthUrl: scrubUrlForExport(eff.deviceAuthUrl) } : {}),
        ...(eff.redirectUri ? { redirectUri: scrubUrlForExport(eff.redirectUri) } : {}),
        clientSecret: scrubSecretVal(eff.clientSecret, '{{OAUTH_CLIENT_SECRET}}'),
        ...(eff.refreshToken
          ? { refreshToken: scrubSecretVal(eff.refreshToken, '{{OAUTH_REFRESH_TOKEN}}') }
          : {})
      }
    case 'aws-sigv4':
      return {
        ...eff,
        accessKeyId: scrubSecretVal(eff.accessKeyId, '{{AWS_ACCESS_KEY_ID}}'),
        secretAccessKey: scrubSecretVal(eff.secretAccessKey, '{{AWS_SECRET_ACCESS_KEY}}'),
        ...(eff.sessionToken
          ? { sessionToken: scrubSecretVal(eff.sessionToken, '{{AWS_SESSION_TOKEN}}') }
          : {})
      }
    case 'digest':
      return {
        ...eff,
        password: scrubSecretVal(eff.password, '{{DIGEST_PASSWORD}}')
      }
    case 'oauth1':
      return {
        ...eff,
        consumerSecret: scrubSecretVal(eff.consumerSecret, '{{OAUTH1_CONSUMER_SECRET}}'),
        ...(eff.token ? { token: scrubSecretVal(eff.token, '{{OAUTH1_TOKEN}}') } : {}),
        ...(eff.tokenSecret
          ? { tokenSecret: scrubSecretVal(eff.tokenSecret, '{{OAUTH1_TOKEN_SECRET}}') }
          : {})
      }
  }
}

function scrubInlineUrlsForExport(text: string): string {
  if (!text || !text.includes('://')) return text
  return text.replace(/(?:https?|wss?):\/\/[^\s`"')>]+/gi, (u) => scrubUrlForExport(u))
}

function scrubGraphqlQuerySecretsForExport(query: string): string {
  if (!query) return query
  return redactTextSecrets(scrubInlineUrlsForExport(query))
}

function scrubFormFieldValForPostman(key: string, value: string): string {
  const trimmedKey = key.trim()
  const trimmedVal = value.trim()
  if (!trimmedVal || isTemplateValue(trimmedVal)) return value
  if (
    trimmedKey &&
    (SENSITIVE_PARAM_RE.test(trimmedKey) || SENSITIVE_JSON_KEY_RE.test(trimmedKey))
  ) {
    return toImportPlaceholder('FORM', trimmedKey)
  }
  return redactTextSecrets(scrubInlineUrlsForExport(value))
}

function scrubHeadersForExport(headers: KeyValueRow[]): KeyValueRow[] {
  return headers.map((h) => {
    const key = h.key.trim()
    const val = h.value.trim()
    if (!key) return h
    if (!SENSITIVE_HEADER_RE.test(key)) {
      if (!val || isTemplateValue(val)) return h
      const scrubbed = redactTextSecrets(scrubInlineUrlsForExport(h.value))
      return scrubbed === h.value ? h : { ...h, value: scrubbed }
    }
    if (!val || isTemplateValue(val)) return h
    if (key.toLowerCase() === 'authorization') {
      const m = val.match(/^(Bearer|Basic|Digest|OAuth|AWS4-HMAC-SHA256)\s+(.+)$/i)
      if (m) {
        const rest = m[2].trim()
        return {
          ...h,
          value: isTemplateValue(rest) ? val : `${m[1]} {{API_TOKEN}}`
        }
      }
      return { ...h, value: '{{API_TOKEN}}' }
    }
    return { ...h, value: toImportPlaceholder('HEADER', key) }
  })
}

function scrubUrlForExport(rawUrl: string): string {
  const scrubbedQuery = scrubHarQueryParams(rawUrl)
  // Strip any literal user:pass@ or passwordless token@ userinfo while keeping pure {{templates}} intact
  return scrubbedQuery.replace(
    /((?:https?|wss?):\/\/)([^/?#@\s]+)(@)/i,
    (_m, proto: string, userinfo: string, at: string) => {
      if (isTemplateValue(userinfo)) return `${proto}${userinfo}${at}`
      const sep = userinfo.indexOf(':')
      if (sep >= 0) {
        const user = userinfo.slice(0, sep)
        const pass = userinfo.slice(sep + 1)
        if (pass) {
          return `${proto}${user}:${isTemplateValue(pass) ? pass : '{{PASSWORD}}'}${at}`
        }
        return `${proto}${isTemplateValue(user) ? user : '{{USER}}'}:${at}`
      }
      return `${proto}{{USER}}:{{PASSWORD}}${at}`
    }
  )
}

function scrubRequestNameForExport(rawName: string): string {
  if (!rawName) return rawName
  const withScrubbedUrls = scrubInlineUrlsForExport(rawName).replace(
    /(\/[^\s?#]*\?[^\s#]+)/g,
    (relUrl) => scrubHarQueryParams(relUrl)
  )
  return redactTextSecrets(withScrubbedUrls)
}

function scrubVarsForExport(vars: KeyValueRow[]): KeyValueRow[] {
  return vars.map((v) => {
    const k = v.key.trim()
    if (!k) return v
    if (SENSITIVE_JSON_KEY_RE.test(k) && v.value.trim() && !isTemplateValue(v.value)) {
      return { ...v, value: '' }
    }
    return { ...v, value: redactTextSecrets(scrubInlineUrlsForExport(v.value)) }
  })
}

function inferInlineJsonSchema(val: unknown, depth = 0): Record<string, unknown> {
  if (depth > 8 || val === null || val === undefined) return { type: 'null' }
  if (typeof val === 'string') return { type: 'string' }
  if (typeof val === 'number') return { type: Number.isInteger(val) ? 'integer' : 'number' }
  if (typeof val === 'boolean') return { type: 'boolean' }
  if (Array.isArray(val)) {
    return {
      type: 'array',
      items: val.length > 0 ? inferInlineJsonSchema(val[0], depth + 1) : {}
    }
  }
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    properties[k] = inferInlineJsonSchema(v, depth + 1)
    required.push(k)
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {})
  }
}

export function exportToOpenApi31(
  doc: HttpDocument,
  meta?: { title?: string; version?: string; serverUrl?: string }
): string {
  const safeVars = scrubVarsForExport(doc.variables || [])
  const baseUrlVar = safeVars.find((v) => v.enabled && v.key.trim().toLowerCase() === 'baseurl')?.value
  const explicitServerUrl =
    meta?.serverUrl && /^https?:\/\//i.test(meta.serverUrl.trim())
      ? scrubUrlForExport(meta.serverUrl.trim()).split(/[?#]/, 1)[0].replace(/\/$/, '')
      : ''
  let serverUrl =
    explicitServerUrl ||
    (baseUrlVar && /^https?:\/\//i.test(baseUrlVar)
      ? scrubUrlForExport(baseUrlVar).split(/[?#]/, 1)[0].replace(/\/$/, '')
      : '')
  if (!serverUrl) {
    for (const r of doc.requests) {
      const cleanReqUrl = scrubUrlForExport(r.url.trim())
      const m = cleanReqUrl.match(/^(https?:\/\/[^/?#]+)/i)
      if (m) {
        serverUrl = m[1]
        break
      }
    }
  }
  if (!serverUrl) serverUrl = 'http://localhost:3000'

  let serverBasePath = ''
  try {
    const parsedSrv = new URL(serverUrl)
    serverBasePath = parsedSrv.pathname.replace(/\/+$/, '')
  } catch {
    serverBasePath = ''
  }

  const securitySchemes: Record<string, Record<string, unknown>> = {}
  const paths: Record<string, Record<string, unknown>> = {}

  for (const req of doc.requests) {
    const cleanUrl = scrubUrlForExport(req.url.trim())
    const { baseUrl: rawPathBase, params: queryParams } = parseQueryParams(cleanUrl)
    const usedBaseUrlVar = /^\{\{baseUrl\}\}/i.test(rawPathBase)
    let routePath = rawPathBase
      .replace(/^\{\{baseUrl\}\}/i, '')
      .replace(/^https?:\/\/[^/]+/i, '')
    if (!routePath.startsWith('/')) routePath = `/${routePath}`
    if (
      !usedBaseUrlVar &&
      serverBasePath &&
      serverBasePath !== '/' &&
      (routePath === serverBasePath || routePath.startsWith(`${serverBasePath}/`))
    ) {
      routePath = routePath.slice(serverBasePath.length) || '/'
    }

    // Convert :param and {{param}} path segments to OpenAPI {param}
    const pathParamNames: string[] = []
    routePath = routePath
      .replace(/\/:([A-Za-z_][A-Za-z0-9_-]*)/g, (_m, name: string) => {
        if (!pathParamNames.includes(name)) pathParamNames.push(name)
        return `/{${name}}`
      })
      .replace(/\{\{([A-Za-z_][A-Za-z0-9_-]*)\}\}/g, (_m, name: string) => {
        if (!pathParamNames.includes(name)) pathParamNames.push(name)
        return `{${name}}`
      })
      .replace(/\{([A-Za-z_][A-Za-z0-9_-]*)\}/g, (_m, name: string) => {
        if (!pathParamNames.includes(name)) pathParamNames.push(name)
        return `{${name}}`
      })

    const parameters: Record<string, unknown>[] = []
    for (const pn of pathParamNames) {
      const explicitVal = (req.pathParams || []).find((p) => p.enabled && p.key === pn)?.value
      const safeExplicit =
        explicitVal && !isTemplateValue(explicitVal) && !SENSITIVE_PARAM_RE.test(pn)
          ? redactTextSecrets(scrubInlineUrlsForExport(explicitVal))
          : ''
      parameters.push({
        name: pn,
        in: 'path',
        required: true,
        schema: { type: 'string' },
        ...(safeExplicit ? { example: safeExplicit } : {})
      })
    }
    for (const q of queryParams) {
      if (!q.enabled || !q.key.trim()) continue
      const safeQVal =
        q.value && !isTemplateValue(q.value) && !SENSITIVE_PARAM_RE.test(decodeKeyIterative(q.key.trim()))
          ? redactTextSecrets(scrubInlineUrlsForExport(q.value))
          : ''
      parameters.push({
        name: q.key.trim(),
        in: 'query',
        required: false,
        schema: { type: 'string' },
        ...(safeQVal ? { example: safeQVal } : {})
      })
    }

    const safeHeaders = scrubHeadersForExport(req.headers || [])
    for (const h of safeHeaders) {
      if (!h.enabled || !h.key.trim()) continue
      const low = h.key.trim().toLowerCase()
      if (low === 'content-type' || low === 'accept' || low === 'authorization') continue
      parameters.push({
        name: h.key.trim(),
        in: 'header',
        required: false,
        schema: { type: 'string' }
      })
    }

    const effAuth = scrubAuthForExport(req.auth, doc.defaultAuth)
    const opSecurity: Record<string, string[]>[] = []
    if (effAuth.type === 'bearer') {
      securitySchemes.bearerAuth = { type: 'http', scheme: 'bearer' }
      opSecurity.push({ bearerAuth: [] })
    } else if (effAuth.type === 'basic') {
      securitySchemes.basicAuth = { type: 'http', scheme: 'basic' }
      opSecurity.push({ basicAuth: [] })
    } else if (effAuth.type === 'digest') {
      securitySchemes.digestAuth = { type: 'http', scheme: 'digest' }
      opSecurity.push({ digestAuth: [] })
    } else if (effAuth.type === 'aws-sigv4') {
      securitySchemes.awsSigV4Auth = {
        type: 'apiKey',
        name: 'Authorization',
        in: 'header',
        'x-amazon-apigateway-authtype': 'awsSigv4',
        'x-api-studio-auth': {
          type: 'aws-sigv4',
          region: effAuth.region,
          service: effAuth.service
        }
      }
      opSecurity.push({ awsSigV4Auth: [] })
    } else if (effAuth.type === 'oauth1') {
      securitySchemes.oauth1Auth = {
        type: 'http',
        scheme: 'oauth',
        'x-api-studio-auth': {
          type: 'oauth1',
          signatureMethod: effAuth.signatureMethod || 'HMAC-SHA1'
        }
      }
      opSecurity.push({ oauth1Auth: [] })
    } else if (effAuth.type === 'apikey') {
      const sName = `apiKey_${effAuth.key.replace(/[^A-Za-z0-9]/g, '_') || 'Header'}`
      securitySchemes[sName] = {
        type: 'apiKey',
        name: effAuth.key || 'X-API-Key',
        in: effAuth.in === 'query' ? 'query' : 'header'
      }
      opSecurity.push({ [sName]: [] })
    } else if (effAuth.type === 'oauth2') {
      securitySchemes.oauth2Auth = {
        type: 'oauth2',
        flows: {
          clientCredentials: {
            tokenUrl: effAuth.tokenUrl
              ? scrubUrlForExport(effAuth.tokenUrl)
              : 'https://auth.example.com/oauth/token',
            scopes: {}
          }
        }
      }
      opSecurity.push({ oauth2Auth: [] })
    }

    let requestBody: Record<string, unknown> | undefined
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (req.bodyKind === 'form' && (req.formFields || []).length > 0) {
        const props: Record<string, unknown> = {}
        for (const f of req.formFields || []) {
          if (f.enabled && f.key.trim()) props[f.key.trim()] = { type: 'string' }
        }
        requestBody = {
          content: {
            'application/x-www-form-urlencoded': {
              schema: { type: 'object', properties: props }
            }
          }
        }
      } else if (req.bodyKind === 'multipart' && (req.formFields || []).length > 0) {
        const props: Record<string, unknown> = {}
        for (const f of req.formFields || []) {
          if (!f.enabled || !f.key.trim()) continue
          props[f.key.trim()] =
            f.kind === 'file' ? { type: 'string', format: 'binary' } : { type: 'string' }
        }
        requestBody = {
          content: {
            'multipart/form-data': {
              schema: { type: 'object', properties: props }
            }
          }
        }
      } else if (req.bodyKind === 'binary') {
        requestBody = {
          content: {
            'application/octet-stream': {
              schema: { type: 'string', format: 'binary', contentMediaType: 'application/octet-stream' },
              ...(req.binaryFilePath ? { example: req.binaryFilePath } : {})
            }
          }
        }
      } else if (req.body && req.body.trim()) {
        const redactedText = redactBody(req.body, 64_000)
        try {
          const parsedBody = JSON.parse(redactedText)
          requestBody = {
            content: {
              'application/json': {
                schema: inferInlineJsonSchema(parsedBody),
                example: parsedBody
              }
            }
          }
        } catch {
          const ct =
            safeHeaders.find((h) => h.enabled && h.key.toLowerCase() === 'content-type')?.value ||
            'text/plain'
          requestBody = {
            content: {
              [ct.split(';')[0].trim() || 'text/plain']: {
                schema: { type: 'string' },
                example: redactedText
              }
            }
          }
        }
      }
    }

    const expectedStatus = req.expects.find(
      (e) => e.kind === 'status' && /^\d{3}$/.test(e.expected.trim())
    )?.expected.trim()
    const statusCode = expectedStatus || '200'

    const safeName = scrubRequestNameForExport(req.name)
    const tagParts = safeName.split(' / ')
    const tags = tagParts.length > 1 ? [tagParts[0].trim()] : undefined
    const summary = tagParts.length > 1 ? tagParts.slice(1).join(' / ').trim() : safeName

    const op: Record<string, unknown> = {
      summary,
      ...(tags ? { tags } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      ...(opSecurity.length > 0 ? { security: opSecurity } : {}),
      responses: {
        [statusCode]: { description: `HTTP ${statusCode} response` }
      }
    }

    if (!paths[routePath]) paths[routePath] = {}
    paths[routePath][req.method.toLowerCase()] = op
  }

  const spec: Record<string, unknown> = {
    openapi: '3.1.0',
    info: {
      title: meta?.title?.trim() || 'API Studio Export',
      version: meta?.version?.trim() || '1.0.0'
    },
    servers: [{ url: serverUrl }],
    paths,
    ...(Object.keys(securitySchemes).length > 0 ? { components: { securitySchemes } } : {})
  }
  return JSON.stringify(spec, null, 2)
}

function toPostmanAuth(auth: EffectiveAuthConfig): Record<string, unknown> | undefined {
  switch (auth.type) {
    case 'none':
      return undefined
    case 'bearer':
      return { type: 'bearer', bearer: [{ key: 'token', value: auth.token, type: 'string' }] }
    case 'basic':
      return {
        type: 'basic',
        basic: [
          { key: 'username', value: auth.username, type: 'string' },
          { key: 'password', value: auth.password, type: 'string' }
        ]
      }
    case 'apikey':
      return {
        type: 'apikey',
        apikey: [
          { key: 'key', value: auth.key, type: 'string' },
          { key: 'value', value: auth.value, type: 'string' },
          { key: 'in', value: auth.in, type: 'string' }
        ]
      }
    case 'aws-sigv4':
      return {
        type: 'awsv4',
        awsv4: [
          { key: 'accessKey', value: auth.accessKeyId, type: 'string' },
          { key: 'secretKey', value: auth.secretAccessKey, type: 'string' },
          { key: 'region', value: auth.region, type: 'string' },
          { key: 'service', value: auth.service, type: 'string' },
          ...(auth.sessionToken
            ? [{ key: 'sessionToken', value: auth.sessionToken, type: 'string' }]
            : [])
        ]
      }
    case 'digest':
      return {
        type: 'digest',
        digest: [
          { key: 'username', value: auth.username, type: 'string' },
          { key: 'password', value: auth.password, type: 'string' },
          ...(auth.algorithm ? [{ key: 'algorithm', value: auth.algorithm, type: 'string' }] : [])
        ]
      }
    case 'oauth1':
      return {
        type: 'oauth1',
        oauth1: [
          { key: 'consumerKey', value: auth.consumerKey, type: 'string' },
          { key: 'consumerSecret', value: auth.consumerSecret, type: 'string' },
          ...(auth.token ? [{ key: 'token', value: auth.token, type: 'string' }] : []),
          ...(auth.tokenSecret
            ? [{ key: 'tokenSecret', value: auth.tokenSecret, type: 'string' }]
            : []),
          ...(auth.signatureMethod
            ? [{ key: 'signatureMethod', value: auth.signatureMethod, type: 'string' }]
            : [])
        ]
      }
    case 'oauth2':
      return {
        type: 'oauth2',
        oauth2: [
          { key: 'accessTokenUrl', value: auth.tokenUrl, type: 'string' },
          { key: 'clientId', value: auth.clientId, type: 'string' },
          { key: 'clientSecret', value: auth.clientSecret, type: 'string' },
          { key: 'grant_type', value: auth.grantType, type: 'string' },
          ...(auth.scope ? [{ key: 'scope', value: auth.scope, type: 'string' }] : [])
        ]
      }
  }
}

export function exportToPostmanV21(doc: HttpDocument, meta?: { name?: string }): string {
  const safeVars = scrubVarsForExport(doc.variables || [])
  const rootItems: Record<string, unknown>[] = []

  const ensureFolder = (
    container: Record<string, unknown>[],
    folderName: string
  ): Record<string, unknown>[] => {
    const existing = container.find(
      (it) => it.name === folderName && Array.isArray(it.item)
    ) as { item: Record<string, unknown>[] } | undefined
    if (existing) return existing.item
    const created: { name: string; item: Record<string, unknown>[] } = {
      name: folderName,
      item: []
    }
    container.push(created)
    return created.item
  }

  for (const req of doc.requests) {
    const cleanUrl = scrubUrlForExport(req.url.trim())
    const { params: qParams } = parseQueryParams(cleanUrl)
    const safeHeaders = scrubHeadersForExport(req.headers || [])
    const effAuth = scrubAuthForExport(req.auth, doc.defaultAuth)
    const pmAuth = toPostmanAuth(effAuth)

    let pmBody: Record<string, unknown> | undefined
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (req.bodyKind === 'form' && (req.formFields || []).length > 0) {
        pmBody = {
          mode: 'urlencoded',
          urlencoded: (req.formFields || []).map((f) => ({
            key: f.key,
            value: scrubFormFieldValForPostman(f.key, f.value),
            type: 'text',
            disabled: !f.enabled
          }))
        }
      } else if (req.bodyKind === 'multipart' && (req.formFields || []).length > 0) {
        pmBody = {
          mode: 'formdata',
          formdata: (req.formFields || []).map((f) =>
            f.kind === 'file'
              ? { key: f.key, src: f.value, type: 'file', disabled: !f.enabled }
              : {
                  key: f.key,
                  value: scrubFormFieldValForPostman(f.key, f.value),
                  type: 'text',
                  disabled: !f.enabled
                }
          )
        }
      } else if (req.bodyKind === 'graphql' && req.body.trim()) {
        const redactedRaw = redactBody(req.body, 128_000)
        let query = scrubGraphqlQuerySecretsForExport(redactedRaw)
        let variablesStr = ''
        try {
          const parsedGql = JSON.parse(req.body) as { query?: string; variables?: unknown }
          if (typeof parsedGql.query === 'string') {
            query = scrubGraphqlQuerySecretsForExport(
              redactTextSecrets(scrubInlineUrlsForExport(parsedGql.query))
            )
          }
          if (parsedGql.variables !== undefined) {
            const rawVarsText =
              typeof parsedGql.variables === 'string'
                ? parsedGql.variables
                : JSON.stringify(parsedGql.variables, null, 2)
            variablesStr = redactBody(rawVarsText, 128_000)
          }
        } catch {
          // keep scrubbed raw query
        }
        pmBody = {
          mode: 'graphql',
          graphql: { query, ...(variablesStr ? { variables: variablesStr } : {}) }
        }
      } else if (req.bodyKind === 'binary' && req.binaryFilePath) {
        pmBody = { mode: 'file', file: { src: req.binaryFilePath } }
      } else if (req.body && req.body.trim()) {
        pmBody = { mode: 'raw', raw: redactBody(req.body, 128_000) }
      }
    }

    const testLines: string[] = []
    for (const ex of req.expects || []) {
      if (ex.kind === 'status' && /^\d{3}$/.test(ex.expected.trim())) {
        testLines.push(
          `pm.test("Status is ${ex.expected.trim()}", () => pm.response.to.have.status(${ex.expected.trim()}));`
        )
      } else if (ex.kind === 'contains' && ex.expected) {
        const safeExpected = redactTextSecrets(scrubInlineUrlsForExport(ex.expected))
        testLines.push(
          `pm.test("Body contains expected text", () => pm.expect(pm.response.text()).to.include(${JSON.stringify(safeExpected)}));`
        )
      } else if (ex.kind === 'time' && /^\d+$/.test(ex.expected.trim())) {
        testLines.push(
          `pm.test("Response time < ${ex.expected.trim()}ms", () => pm.expect(pm.response.responseTime).to.be.below(${ex.expected.trim()}));`
        )
      }
    }

    const safeName = scrubRequestNameForExport(req.name)
    const segments = safeName.split(' / ').map((s) => s.trim()).filter(Boolean)
    const leafName = segments.length > 0 ? segments[segments.length - 1] : safeName
    let targetList = rootItems
    for (let i = 0; i < segments.length - 1; i++) {
      targetList = ensureFolder(targetList, segments[i])
    }

    targetList.push({
      name: leafName,
      ...(testLines.length > 0
        ? {
            event: [
              {
                listen: 'test',
                script: { type: 'text/javascript', exec: testLines }
              }
            ]
          }
        : {}),
      request: {
        method: req.method,
        ...(pmAuth ? { auth: pmAuth } : {}),
        header: safeHeaders.map((h) => ({
          key: h.key,
          value: h.value,
          disabled: !h.enabled
        })),
        url: {
          raw: cleanUrl,
          ...(qParams.length > 0
            ? {
                query: qParams.map((q) => ({
                  key: q.key,
                  value: q.value,
                  disabled: !q.enabled
                }))
              }
            : {})
        },
        ...(pmBody ? { body: pmBody } : {})
      }
    })
  }

  const collection: Record<string, unknown> = {
    info: {
      name: meta?.name?.trim() || 'API Studio Collection',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
    },
    ...(safeVars.length > 0
      ? {
          variable: safeVars.map((v) => ({
            key: v.key,
            value: v.value,
            disabled: !v.enabled
          }))
        }
      : {}),
    item: rootItems
  }
  return JSON.stringify(collection, null, 2)
}

export function exportToHar12(
  doc: HttpDocument,
  historyByReqId?: Map<string, HistoryEntry> | Record<string, HistoryEntry>
): string {
  const safeVars: Record<string, string> = {}
  for (const v of scrubVarsForExport(doc.variables || [])) {
    if (v.enabled && v.key.trim() && v.value) {
      safeVars[v.key.trim()] = v.value
    }
  }

  const entries: Record<string, unknown>[] = []
  for (const req of doc.requests) {
    const hist =
      historyByReqId instanceof Map
        ? historyByReqId.get(req.id)
        : historyByReqId && Object.prototype.hasOwnProperty.call(historyByReqId, req.id)
          ? historyByReqId[req.id]
          : undefined
    const effAuth = scrubAuthForExport(req.auth, doc.defaultAuth)
    let rawResolved = hist?.resolvedUrl
      ? hist.resolvedUrl
      : resolveTemplate(applyPathParams(req.url.trim(), req.pathParams, safeVars), safeVars)
    if (!hist?.resolvedUrl && effAuth.type === 'apikey' && effAuth.in === 'query' && effAuth.key.trim()) {
      const parsedQ = parseQueryParams(rawResolved)
      if (!parsedQ.params.some((p) => p.enabled && p.key === effAuth.key.trim())) {
        rawResolved = buildUrlWithParams(
          parsedQ.baseUrl,
          [...parsedQ.params, { key: effAuth.key.trim(), value: effAuth.value, enabled: true }],
          parsedQ.hash
        )
      }
    }
    const finalUrl = hist?.resolvedUrl
      ? redactUrl(hist.resolvedUrl)
      : redactTextSecrets(scrubUrlForExport(rawResolved))

    const rawHdrObj: Record<string, string> = {}
    if (hist?.requestHeaders) {
      Object.assign(rawHdrObj, hist.requestHeaders)
    } else {
      for (const h of scrubHeadersForExport(req.headers || [])) {
        if (h.enabled && h.key.trim()) {
          rawHdrObj[h.key.trim()] = resolveTemplate(h.value, safeVars)
        }
      }
      const hasAuthHdr = Object.keys(rawHdrObj).some((k) => k.toLowerCase() === 'authorization')
      if (!hasAuthHdr) {
        if (effAuth.type === 'bearer' && effAuth.token) {
          rawHdrObj['Authorization'] = `Bearer ${effAuth.token}`
        } else if (effAuth.type === 'basic' && (effAuth.username || effAuth.password)) {
          rawHdrObj['Authorization'] = 'Basic [REDACTED]'
        } else if (effAuth.type === 'oauth2') {
          rawHdrObj['Authorization'] = 'Bearer {{OAUTH_ACCESS_TOKEN}}'
        } else if (effAuth.type === 'aws-sigv4') {
          rawHdrObj['Authorization'] = 'AWS4-HMAC-SHA256 [REDACTED]'
        } else if (effAuth.type === 'digest') {
          rawHdrObj['Authorization'] = 'Digest [REDACTED]'
        } else if (effAuth.type === 'oauth1') {
          rawHdrObj['Authorization'] = 'OAuth [REDACTED]'
        }
      }
      if (effAuth.type === 'apikey' && effAuth.in === 'header' && effAuth.key.trim()) {
        const hasKeyHdr = Object.keys(rawHdrObj).some(
          (k) => k.toLowerCase() === effAuth.key.trim().toLowerCase()
        )
        if (!hasKeyHdr) {
          rawHdrObj[effAuth.key.trim()] = effAuth.value || toImportPlaceholder('API_KEY', effAuth.key)
        }
      }
    }
    const safeReqHeaders = redactHeaders(rawHdrObj)
    const { params: qParams } = parseQueryParams(finalUrl)

    const reqMime =
      Object.entries(safeReqHeaders).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ||
      (req.bodyKind === 'form'
        ? 'application/x-www-form-urlencoded'
        : req.bodyKind === 'multipart'
          ? 'multipart/form-data'
          : 'application/json')

    let harPostData: Record<string, unknown> | undefined
    let reqBodySize = 0
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (hist?.requestBody !== undefined) {
        const safeText = redactBody(hist.requestBody, 128_000)
        if (safeText) {
          harPostData = { mimeType: reqMime, text: safeText }
          reqBodySize = safeText.length
        }
      } else if (
        (req.bodyKind === 'form' || req.bodyKind === 'multipart') &&
        (req.formFields || []).length > 0
      ) {
        const params = (req.formFields || [])
          .filter((f) => f.enabled && f.key.trim())
          .map((f) =>
            f.kind === 'file'
              ? { name: f.key, fileName: f.value }
              : { name: f.key, value: scrubFormFieldValForPostman(f.key, f.value) }
          )
        const formText =
          req.bodyKind === 'form'
            ? params
                .map((p) => `${encodeURIComponent(p.name)}=${encodeURIComponent('value' in p ? p.value || '' : '')}`)
                .join('&')
            : ''
        harPostData = {
          mimeType: reqMime,
          params,
          ...(formText ? { text: formText } : {})
        }
        reqBodySize = formText.length
      } else if (req.bodyKind !== 'binary' && req.body) {
        const safeText = redactBody(req.body, 128_000)
        if (safeText) {
          harPostData = { mimeType: reqMime, text: safeText }
          reqBodySize = safeText.length
        }
      }
    }

    const resp = hist?.response
    const safeRespHeaders = resp ? redactHeaders(resp.headers || {}) : {}
    const safeRespBody = resp ? redactBody(resp.body || '', 128_000) : ''

    entries.push({
      startedDateTime: new Date(resp?.timestamp || Date.now()).toISOString(),
      time: resp?.timing?.totalMs ?? 0,
      request: {
        method: req.method,
        url: finalUrl,
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: Object.entries(safeReqHeaders).map(([name, value]) => ({ name, value })),
        queryString: qParams.map((q) => ({ name: q.key, value: q.value })),
        headersSize: -1,
        bodySize: reqBodySize,
        ...(harPostData ? { postData: harPostData } : {})
      },
      response: resp
        ? {
            status: resp.status,
            statusText: resp.statusText || '',
            httpVersion: 'HTTP/1.1',
            cookies: [],
            headers: Object.entries(safeRespHeaders).map(([name, value]) => ({ name, value })),
            content: {
              size: resp.sizeBytes ?? safeRespBody.length,
              mimeType: resp.contentType || 'application/octet-stream',
              text: safeRespBody
            },
            redirectURL: '',
            headersSize: -1,
            bodySize: resp.sizeBytes ?? safeRespBody.length
          }
        : {
            status: 0,
            statusText: '',
            httpVersion: 'HTTP/1.1',
            cookies: [],
            headers: [],
            content: { size: 0, mimeType: '' },
            redirectURL: '',
            headersSize: -1,
            bodySize: 0
          },
      cache: {},
      timings: resp?.timing
        ? {
            dns: resp.timing.dnsMs,
            connect: resp.timing.tcpMs,
            ssl: resp.timing.tlsMs,
            send: 0,
            wait: resp.timing.ttfbMs,
            receive: resp.timing.downloadMs
          }
        : { send: 0, wait: 0, receive: 0 }
    })
  }

  return JSON.stringify(
    {
      log: {
        version: '1.2',
        creator: { name: 'Orca API Studio', version: '2.0.0' },
        entries
      }
    },
    null,
    2
  )
}

export function importAnyToHttpText(
  kind: ImportSourceKind,
  input: string
): { httpText: string; count: number } {
  if (kind === 'curl') {
    const req = importCurl(input)
    const doc: HttpDocument = { preamble: [], variables: [], requests: [req] }
    return { httpText: serializeHttpDocument(doc), count: 1 }
  }
  const doc =
    kind === 'postman'
      ? importPostmanCollection(input)
      : kind === 'har'
        ? importHarArchive(input)
        : kind === 'insomnia'
          ? importInsomniaExport(input)
          : kind === 'bruno'
            ? importBrunoCollection(input)
            : kind === 'hoppscotch'
              ? importHoppscotchCollection(input)
              : importOpenApiSpec(input)
  return { httpText: serializeHttpDocument(doc), count: doc.requests.length }
}
