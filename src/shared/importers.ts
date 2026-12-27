import {
  createEmptyRequest,
  decodeBase64Utf8,
  encodePreservingTemplates,
  serializeHttpDocument
} from './http-parser'
import { parseSimpleYaml } from './yaml-parser'
import type {
  AuthConfig,
  BodyKind,
  FormFieldRow,
  HttpDocument,
  HttpMethod,
  HttpRequestBlock,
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
  const cleaned = command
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

function parsePostmanAuth(rawAuth: unknown): AuthConfig | null {
  if (!rawAuth || typeof rawAuth !== 'object') return null
  const a = rawAuth as {
    type?: string
    bearer?: { key: string; value: string }[]
    basic?: { key: string; value: string }[]
    apikey?: { key: string; value: string }[]
  }
  if (a.type === 'noauth') return { type: 'none' }
  if (a.type === 'bearer' && Array.isArray(a.bearer)) {
    const tok = a.bearer.find((x) => x.key === 'token')?.value || ''
    return { type: 'bearer', token: tok }
  }
  if (a.type === 'basic' && Array.isArray(a.basic)) {
    return {
      type: 'basic',
      username: a.basic.find((x) => x.key === 'username')?.value || '',
      password: a.basic.find((x) => x.key === 'password')?.value || ''
    }
  }
  if (a.type === 'apikey' && Array.isArray(a.apikey)) {
    return {
      type: 'apikey',
      key: a.apikey.find((x) => x.key === 'key')?.value || 'X-API-Key',
      value: a.apikey.find((x) => x.key === 'value')?.value || '',
      in: a.apikey.find((x) => x.key === 'in')?.value === 'query' ? 'query' : 'header'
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

  const variables: KeyValueRow[] = (parsed.variable || [])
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
        if (u.raw) {
          url = u.raw
        } else {
          const hostStr = Array.isArray(u.host) ? u.host.join('.') : String(u.host || '')
          const pathStr = Array.isArray(u.path) ? u.path.join('/') : String(u.path || '')
          const portStr = u.port ? `:${u.port}` : ''
          url = `${u.protocol || 'https'}://${hostStr}${portStr}/${pathStr.replace(/^\/+/, '')}`
          if (Array.isArray(u.query)) {
            const qs = u.query
              .filter((q) => q?.key && !q.disabled)
              .map(
                (q) =>
                  `${encodePreservingTemplates(q.key!)}=${encodePreservingTemplates(q.value || '')}`
              )
              .join('&')
            if (qs) url += `?${qs}`
          }
        }
      }

      const headers: KeyValueRow[] = []
      if (Array.isArray(req.header)) {
        for (const h of req.header as { key?: string; value?: string; disabled?: boolean }[]) {
          if (!h?.key) continue
          headers.push({ key: h.key, value: String(h.value ?? ''), enabled: !h.disabled })
        }
      }

      const auth: AuthConfig = parsePostmanAuth(req.auth) || itemAuth

      let body = ''
      let bodyKind: BodyKind = 'raw'
      let formFields: FormFieldRow[] | undefined
      if (req.body && typeof req.body === 'object') {
        const b = req.body as {
          mode?: string
          raw?: string
          urlencoded?: { key?: string; value?: string; disabled?: boolean }[]
          formdata?: { key?: string; value?: string; src?: string; type?: string; disabled?: boolean }[]
          graphql?: { query?: string; variables?: string }
        }
        if (b.mode === 'raw' && typeof b.raw === 'string') {
          body = b.raw
        } else if (b.mode === 'urlencoded' && Array.isArray(b.urlencoded)) {
          bodyKind = 'form'
          formFields = b.urlencoded
            .filter((x) => x.key)
            .map((x) => ({
              key: x.key!,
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
            .filter((x) => x.key)
            .map((x) => ({
              key: x.key!,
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
    return sampleFromSchema(schemas[refName], rootSpec, schemas, depth + 1)
  }
  if (Array.isArray(schema.allOf)) {
    const merged: Record<string, unknown> = {}
    for (const sub of schema.allOf) {
      const part = sampleFromSchema(sub as Record<string, unknown>, rootSpec, schemas, depth + 1)
      if (part && typeof part === 'object' && !Array.isArray(part)) {
        Object.assign(merged, part)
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
      const def = schemes[schemeName]
      if (!def || typeof def !== 'object') continue
      const type = String(def.type || '').toLowerCase()
      const scheme = String(def.scheme || '').toLowerCase()
      if (type === 'http' && scheme === 'bearer') {
        return { type: 'bearer', token: '{{API_TOKEN}}' }
      }
      if (type === 'http' && scheme === 'basic') {
        return { type: 'basic', username: '{{API_USER}}', password: '{{API_PASSWORD}}' }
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
    const s0 = spec.servers[0] as { url?: string }
    if (s0?.url) baseUrl = s0.url.replace(/\/$/, '')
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
      } else {
        const swBodyParam = params.find((p) => p.in === 'body' && p.schema)
        if (swBodyParam?.schema) {
          headers.push({ key: 'Content-Type', value: 'application/json', enabled: true })
          body = JSON.stringify(sampleFromSchema(swBodyParam.schema, spec, schemas), null, 2)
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

export function importAnyToHttpText(
  kind: 'curl' | 'postman' | 'openapi',
  input: string
): { httpText: string; count: number } {
  if (kind === 'curl') {
    const req = importCurl(input)
    const doc: HttpDocument = { preamble: [], variables: [], requests: [req] }
    return { httpText: serializeHttpDocument(doc), count: 1 }
  }
  const doc = kind === 'postman' ? importPostmanCollection(input) : importOpenApiSpec(input)
  return { httpText: serializeHttpDocument(doc), count: doc.requests.length }
}
