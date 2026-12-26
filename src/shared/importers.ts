import { createEmptyRequest, serializeHttpDocument } from './http-parser'
import { parseSimpleYaml } from './yaml-parser'
import type { AuthConfig, HttpDocument, HttpMethod, HttpRequestBlock, KeyValueRow } from './types'

const VALID_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

function tokenizeShell(command: string): string[] {
  const cleaned = command
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ')
    .trim()
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) tokens.push(current)
  return tokens
}

export function importCurl(input: string): HttpRequestBlock {
  const tokens = tokenizeShell(input)
  let i = 0
  if (tokens[0]?.toLowerCase() === 'curl') i = 1

  let method: HttpMethod | null = null
  let url = ''
  const headers: KeyValueRow[] = []
  const dataParts: string[] = []
  let auth: AuthConfig = { type: 'none' }
  let forceGet = false

  for (; i < tokens.length; i++) {
    const t = tokens[i]
    const next = () => (i + 1 < tokens.length ? tokens[++i] : '')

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
        } else {
          headers.push({ key, value, enabled: true })
        }
      }
    } else if (
      t === '-d' ||
      t === '--data' ||
      t === '--data-raw' ||
      t === '--data-binary' ||
      t === '--data-ascii' ||
      t === '--data-urlencode'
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
    } else if (
      t === '-o' ||
      t === '--output' ||
      t === '--connect-timeout' ||
      t === '-m' ||
      t === '--max-time'
    ) {
      next()
    } else if (t.startsWith('-')) {
      continue
    } else if (!url && (/^https?:\/\//i.test(t) || t.includes('.') || t.startsWith('localhost'))) {
      url = /^https?:\/\//i.test(t) ? t : `http://${t}`
    }
  }

  let body = dataParts.join('&')
  if (forceGet && body) {
    const sep = url.includes('?') ? '&' : '?'
    url = `${url}${sep}${body}`
    body = ''
    method = 'GET'
  }
  const finalMethod: HttpMethod = method || (body ? 'POST' : 'GET')
  const name = url
    ? `${finalMethod} ${url.replace(/^https?:\/\/[^/]+/i, '').slice(0, 40) || '/'}`
    : 'Imported cURL'

  return {
    ...createEmptyRequest(1),
    id: `curl-${Date.now().toString(36)}`,
    name,
    method: finalMethod,
    url: url || 'http://localhost:3000/',
    headers,
    body,
    auth
  }
}

export function importPostmanCollection(jsonText: string): HttpDocument {
  const parsed = JSON.parse(jsonText) as {
    info?: { name?: string }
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

  const requests: HttpRequestBlock[] = []
  let idx = 0

  function walk(items: unknown[], prefix: string) {
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== 'object') continue
      const item = rawItem as Record<string, unknown>
      const itemName = typeof item.name === 'string' ? item.name.trim() : 'Request'
      const fullName = prefix ? `${prefix} / ${itemName}` : itemName

      if (Array.isArray(item.item)) {
        walk(item.item, fullName)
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
        const u = req.url as { raw?: string; protocol?: string; host?: string[]; path?: string[] }
        url =
          u.raw ||
          `${u.protocol || 'https'}://${(u.host || []).join('.')}/${(u.path || []).join('/')}`
      }

      const headers: KeyValueRow[] = []
      if (Array.isArray(req.header)) {
        for (const h of req.header as { key?: string; value?: string; disabled?: boolean }[]) {
          if (!h?.key) continue
          headers.push({ key: h.key, value: String(h.value ?? ''), enabled: !h.disabled })
        }
      }

      let auth: AuthConfig = { type: 'none' }
      if (req.auth && typeof req.auth === 'object') {
        const a = req.auth as {
          type?: string
          bearer?: { key: string; value: string }[]
          basic?: { key: string; value: string }[]
          apikey?: { key: string; value: string }[]
        }
        if (a.type === 'bearer' && Array.isArray(a.bearer)) {
          const tok = a.bearer.find((x) => x.key === 'token')?.value || ''
          auth = { type: 'bearer', token: tok }
        } else if (a.type === 'basic' && Array.isArray(a.basic)) {
          auth = {
            type: 'basic',
            username: a.basic.find((x) => x.key === 'username')?.value || '',
            password: a.basic.find((x) => x.key === 'password')?.value || ''
          }
        } else if (a.type === 'apikey' && Array.isArray(a.apikey)) {
          auth = {
            type: 'apikey',
            key: a.apikey.find((x) => x.key === 'key')?.value || 'X-API-Key',
            value: a.apikey.find((x) => x.key === 'value')?.value || '',
            in: a.apikey.find((x) => x.key === 'in')?.value === 'query' ? 'query' : 'header'
          }
        }
      }

      let body = ''
      if (req.body && typeof req.body === 'object') {
        const b = req.body as {
          mode?: string
          raw?: string
          urlencoded?: { key?: string; value?: string; disabled?: boolean }[]
        }
        if (b.mode === 'raw' && typeof b.raw === 'string') {
          body = b.raw
        } else if (b.mode === 'urlencoded' && Array.isArray(b.urlencoded)) {
          body = b.urlencoded
            .filter((x) => x.key && !x.disabled)
            .map((x) => `${encodeURIComponent(x.key!)}=${encodeURIComponent(x.value || '')}`)
            .join('&')
          if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
            headers.push({
              key: 'Content-Type',
              value: 'application/x-www-form-urlencoded',
              enabled: true
            })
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
        auth,
        expects: [],
        comments: []
      })
    }
  }

  walk(parsed.item, '')
  const title = parsed.info?.name ? `# Imported from Postman: ${parsed.info.name}` : '# Imported from Postman'
  return { preamble: [title], variables, requests }
}

function sampleFromSchema(
  schema: Record<string, unknown> | undefined,
  schemas: Record<string, Record<string, unknown>>,
  depth = 0
): unknown {
  if (!schema || depth > 4) return {}
  if (typeof schema.$ref === 'string') {
    const refName = schema.$ref.split('/').pop() || ''
    return sampleFromSchema(schemas[refName], schemas, depth + 1)
  }
  if (schema.example !== undefined) return schema.example
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0]
  if (schema.type === 'string') {
    if (schema.format === 'email') return 'user@example.com'
    if (schema.format === 'date-time') return '{{$isoTimestamp}}'
    if (schema.format === 'uuid') return '{{$guid}}'
    return 'string'
  }
  if (schema.type === 'integer' || schema.type === 'number') return 0
  if (schema.type === 'boolean') return true
  if (schema.type === 'array') {
    return [sampleFromSchema(schema.items as Record<string, unknown>, schemas, depth + 1)]
  }
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (props && typeof props === 'object') {
    const obj: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(props)) {
      obj[k] = sampleFromSchema(v, schemas, depth + 1)
    }
    return obj
  }
  return {}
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
  }
  const definitions = (spec.definitions || {}) as Record<string, Record<string, unknown>>
  const schemas = components.schemas || definitions

  const variables: KeyValueRow[] = [{ key: 'baseUrl', value: baseUrl, enabled: true }]
  const requests: HttpRequestBlock[] = []
  let idx = 0

  for (const [routePath, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue
    for (const [mKey, opRaw] of Object.entries(pathItem)) {
      const mUpper = mKey.toUpperCase() as HttpMethod
      if (!VALID_METHODS.has(mUpper) || !opRaw || typeof opRaw !== 'object') continue
      const op = opRaw as Record<string, unknown>
      const params = Array.isArray(op.parameters)
        ? (op.parameters as { name?: string; in?: string; example?: unknown }[])
        : []

      let urlPath = routePath.replace(/\{([^}]+)\}/g, '{{$1}}')
      const queryPairs = params
        .filter((p) => p.in === 'query' && p.name)
        .map((p) => `${p.name}=${p.example !== undefined ? String(p.example) : `{{${p.name}}}`}`)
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
      const reqBody = op.requestBody as
        | { content?: Record<string, { schema?: Record<string, unknown>; example?: unknown }> }
        | undefined
      const jsonContent = reqBody?.content?.['application/json']
      if (jsonContent) {
        headers.push({ key: 'Content-Type', value: 'application/json', enabled: true })
        const sample =
          jsonContent.example !== undefined
            ? jsonContent.example
            : sampleFromSchema(jsonContent.schema, schemas)
        body = JSON.stringify(sample, null, 2)
      }

      idx += 1
      const summary =
        (typeof op.summary === 'string' && op.summary.trim()) ||
        (typeof op.operationId === 'string' && op.operationId.trim()) ||
        `${mUpper} ${routePath}`

      requests.push({
        id: `oa-${idx}`,
        name: summary,
        method: mUpper,
        url: `{{baseUrl}}${urlPath}`,
        headers,
        body,
        auth: { type: 'none' },
        expects: [],
        comments: []
      })
    }
  }

  const title = info.title
    ? `# Imported from OpenAPI: ${info.title}${info.version ? ` v${info.version}` : ''}`
    : '# Imported from OpenAPI'
  return { preamble: [title], variables, requests }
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
  const doc =
    kind === 'postman' ? importPostmanCollection(input) : importOpenApiSpec(input)
  return { httpText: serializeHttpDocument(doc), count: doc.requests.length }
}
