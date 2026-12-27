import { endpointContractKey } from './contract-diff'
import { resolveEffectiveAuth } from './http-parser'
import { SENSITIVE_HEADER_RE, SENSITIVE_JSON_KEY_RE, SENSITIVE_PARAM_RE } from './redaction'
import type { AuthConfig, EffectiveAuthConfig, GoldenSnapshot, HttpDocument } from './types'

function toEnvPlaceholder(prefix: string, name: string): string {
  const clean = name
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return `{{${prefix}${clean ? `_${clean}` : ''}}}`
}

function scrubIfLiteralSecret(val: string, placeholder: string): string {
  const trimmed = (val || '').trim()
  if (!trimmed || trimmed.includes('{{')) return val
  return placeholder
}

function scrubAuthForCi(
  auth: AuthConfig,
  defaultAuth?: EffectiveAuthConfig
): EffectiveAuthConfig {
  const eff = resolveEffectiveAuth(auth, defaultAuth)
  if (eff.type === 'bearer') {
    return {
      type: 'bearer',
      token: scrubIfLiteralSecret(eff.token, '{{API_TOKEN}}')
    }
  }
  if (eff.type === 'basic') {
    return {
      type: 'basic',
      username: eff.username,
      password: scrubIfLiteralSecret(eff.password, '{{API_PASSWORD}}')
    }
  }
  if (eff.type === 'apikey') {
    return {
      type: 'apikey',
      in: eff.in,
      key: eff.key,
      value: scrubIfLiteralSecret(eff.value, toEnvPlaceholder('API_KEY', eff.key))
    }
  }
  if (eff.type === 'oauth2') {
    if (eff.grantType === 'authorization_code' || eff.grantType === 'device_code') {
      // Browser/device interactive OAuth flows cannot run in headless CI; expect token via env var
      return { type: 'bearer', token: '{{OAUTH_ACCESS_TOKEN}}' }
    }
    return {
      type: 'oauth2',
      tokenUrl: eff.tokenUrl,
      grantType: eff.grantType,
      clientId: eff.clientId,
      clientSecret: scrubIfLiteralSecret(eff.clientSecret, '{{OAUTH_CLIENT_SECRET}}'),
      ...(eff.refreshToken
        ? { refreshToken: scrubIfLiteralSecret(eff.refreshToken, '{{OAUTH_REFRESH_TOKEN}}') }
        : {}),
      ...(eff.scope ? { scope: eff.scope } : {}),
      ...(eff.audience ? { audience: eff.audience } : {})
    }
  }
  if (eff.type === 'aws-sigv4') {
    return {
      type: 'aws-sigv4',
      accessKeyId: scrubIfLiteralSecret(eff.accessKeyId, '{{AWS_ACCESS_KEY_ID}}'),
      secretAccessKey: scrubIfLiteralSecret(eff.secretAccessKey, '{{AWS_SECRET_ACCESS_KEY}}'),
      ...(eff.sessionToken
        ? { sessionToken: scrubIfLiteralSecret(eff.sessionToken, '{{AWS_SESSION_TOKEN}}') }
        : {}),
      region: eff.region,
      service: eff.service,
      ...(eff.unsignedPayload ? { unsignedPayload: true } : {})
    }
  }
  if (eff.type === 'digest') {
    return {
      type: 'digest',
      username: eff.username,
      password: scrubIfLiteralSecret(eff.password, '{{DIGEST_PASSWORD}}'),
      ...(eff.algorithm ? { algorithm: eff.algorithm } : {})
    }
  }
  if (eff.type === 'oauth1') {
    return {
      type: 'oauth1',
      consumerKey: eff.consumerKey,
      consumerSecret: scrubIfLiteralSecret(eff.consumerSecret, '{{OAUTH1_CONSUMER_SECRET}}'),
      ...(eff.token ? { token: scrubIfLiteralSecret(eff.token, '{{OAUTH1_TOKEN}}') } : {}),
      ...(eff.tokenSecret
        ? { tokenSecret: scrubIfLiteralSecret(eff.tokenSecret, '{{OAUTH1_TOKEN_SECRET}}') }
        : {}),
      ...(eff.signatureMethod ? { signatureMethod: eff.signatureMethod } : {})
    }
  }
  return eff
}

function scrubUrlForCi(rawUrl: string): string {
  if (!rawUrl) return rawUrl
  let out = rawUrl.replace(/(:\/\/)([^/@\s]+)(@)/g, (full, p1: string, userinfo: string, p3: string) => {
    if (userinfo.includes('{{')) return full
    const sep = userinfo.indexOf(':')
    if (sep >= 0) {
      const user = userinfo.slice(0, sep)
      const pass = userinfo.slice(sep + 1)
      return pass ? `${p1}${user}:{{URL_PASSWORD}}${p3}` : `${p1}{{URL_TOKEN}}:${p3}`
    }
    return `${p1}{{URL_TOKEN}}${p3}`
  })
  const qIdx = out.indexOf('?')
  if (qIdx >= 0) {
    const hashIdx = out.indexOf('#', qIdx)
    const before = out.slice(0, qIdx)
    const query = hashIdx >= 0 ? out.slice(qIdx + 1, hashIdx) : out.slice(qIdx + 1)
    const hash = hashIdx >= 0 ? out.slice(hashIdx) : ''
    const nextParts = query.split('&').map((part) => {
      const eq = part.indexOf('=')
      if (eq <= 0) return part
      const k = part.slice(0, eq)
      const v = part.slice(eq + 1)
      if (!v || v.includes('{{')) return part
      let decodedKey = k
      try {
        decodedKey = decodeURIComponent(k)
      } catch {
        // keep raw
      }
      if (SENSITIVE_PARAM_RE.test(decodedKey)) {
        return `${k}=${toEnvPlaceholder('PARAM', decodedKey)}`
      }
      return part
    })
    out = `${before}?${nextParts.join('&')}${hash}`
  }
  return out
}

/**
 * Generates a standalone, zero-dependency Node.js test suite (`node --test api-studio.test.mjs`)
 * from an API Studio .http document + optional pinned Golden Contract snapshots.
 * Literal credentials are scrubbed to `{{ENV_VAR}}` placeholders read from `process.env`.
 */
export function generateCiTestScript(
  doc: HttpDocument,
  goldens: GoldenSnapshot[] = [],
  initialEnvVars: Record<string, string> = {}
): string {
  const fileVars: Record<string, string> = {}
  for (const v of doc.variables) {
    if (v.enabled && v.key.trim()) fileVars[v.key.trim()] = v.value
  }

  // Strip sensitive default values so generated CI tests pull secrets from process.env
  const safeInitialVars: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...initialEnvVars, ...fileVars })) {
    if (SENSITIVE_JSON_KEY_RE.test(k) || SENSITIVE_HEADER_RE.test(k)) continue
    safeInitialVars[k] = v
  }

  const goldenMap: Record<string, { status: number; body: string }> = {}
  for (const g of goldens) {
    goldenMap[g.key] = { status: g.status, body: g.body }
  }

  const requestsSpec = doc.requests.map((r) => {
    const key = endpointContractKey(r.method, r.url)
    const safeHeaders = r.headers
      .filter((h) => h.enabled && h.key.trim())
      .map((h) => {
        if (!SENSITIVE_HEADER_RE.test(h.key.trim()) || h.value.includes('{{')) return h
        if (h.key.trim().toLowerCase() === 'authorization' && /^Bearer\s+/i.test(h.value.trim())) {
          return { ...h, value: 'Bearer {{API_TOKEN}}' }
        }
        return { ...h, value: toEnvPlaceholder('HEADER', h.key.trim()) }
      })
    return {
      name: r.name || `${r.method} ${r.url}`,
      method: r.method,
      url: scrubUrlForCi(r.url),
      headers: safeHeaders,
      ...(r.pathParams && r.pathParams.length > 0 ? { pathParams: r.pathParams } : {}),
      auth: scrubAuthForCi(r.auth, doc.defaultAuth),
      bodyKind: r.bodyKind || 'raw',
      ...(r.binaryFilePath ? { binaryFilePath: r.binaryFilePath } : {}),
      body: r.body,
      formFields: r.formFields || [],
      expects: r.expects,
      captures: r.captures || [],
      ...(r.sleepMs ? { sleepMs: r.sleepMs } : {}),
      ...(r.retryCount ? { retryCount: r.retryCount } : {}),
      ...(r.retryDelayMs ? { retryDelayMs: r.retryDelayMs } : {}),
      goldenKey: goldenMap[key] ? key : null
    }
  })

  return `// Generated by API Studio for Orca — Zero-dependency CI Contract Test Runner
// Run locally or in CI: node --test api-studio.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const BASE_VARS = ${JSON.stringify(safeInitialVars, null, 2)}
const GOLDENS = ${JSON.stringify(goldenMap, null, 2)}
const REQUESTS = ${JSON.stringify(requestsSpec, null, 2)}

const runtimeVars = { ...BASE_VARS }
for (const [k, v] of Object.entries(process.env)) {
  if (typeof v === 'string') runtimeVars[k] = v
}
const oauthCache = new Map()

function evalTemplateExpr(full, expr, depth) {
  const t = expr.trim()
  if (t === '$timestamp') return String(Math.floor(Date.now() / 1000))
  if (t === '$isoTimestamp') return new Date().toISOString()
  if (t === '$guid' || t === '$uuid') return crypto.randomUUID()
  if (t === '$randomEmail') return \`user.\${crypto.randomBytes(3).toString('hex')}@example.com\`
  if (t === '$randomName') return \`Ada Lovelace\`
  if (t === '$randomFloat' || t.startsWith('$randomFloat ')) {
    const p = t.split(/\\s+/)
    const hasRange = p.length >= 3
    const min = hasRange ? Number(p[1]) : 0
    const max = hasRange ? Number(p[2]) : 1
    const decRaw = p.length >= 4 ? Number(p[3]) : hasRange ? 2 : 4
    const dec = Number.isFinite(decRaw) ? Math.min(10, Math.max(0, Math.round(decRaw))) : 4
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return (min + Math.random() * (max - min)).toFixed(dec)
    }
    return Math.random().toFixed(4)
  }
  if (t.startsWith('$sha256 ')) {
    return crypto.createHash('sha256').update(resolveTemplate(t.slice(8), depth + 1), 'utf8').digest('hex')
  }
  if (t.startsWith('$randomInt')) {
    const p = t.split(/\\s+/)
    const min = p.length >= 3 ? Number(p[1]) : 0
    const max = p.length >= 3 ? Number(p[2]) : 1000
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return String(Math.floor(Math.random() * (max - min + 1)) + min)
    }
    return String(Math.floor(Math.random() * 1000))
  }
  if (t.startsWith('$base64 ')) {
    return Buffer.from(resolveTemplate(t.slice(8), depth + 1), 'utf8').toString('base64')
  }
  if (t.startsWith('$env ')) {
    const name = t.slice(5).trim()
    return Object.prototype.hasOwnProperty.call(runtimeVars, name) ? runtimeVars[name] : full
  }
  if (t.startsWith('$hmac ')) {
    const m = t.match(/^\\$hmac\\s+(sha256|sha512|sha1)\\s+(\\S+)\\s+([\\s\\S]+)$/i)
    if (m) {
      const alg = m[1].toLowerCase()
      const sk = m[2].trim()
      const secret = Object.prototype.hasOwnProperty.call(runtimeVars, sk) ? runtimeVars[sk] : sk
      const data = resolveTemplate(m[3].trim(), depth + 1)
      return crypto.createHmac(alg, secret).update(data, 'utf8').digest('hex')
    }
  }
  return Object.prototype.hasOwnProperty.call(runtimeVars, t) ? runtimeVars[t] : full
}

function resolveTemplate(input, depth = 0) {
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
    let j = open + 2
    while (j < input.length && nest > 0) {
      if (input[j] === '{' && input[j + 1] === '{') {
        nest += 1
        j += 2
      } else if (input[j] === '}' && input[j + 1] === '}') {
        nest -= 1
        j += 2
      } else {
        j += 1
      }
    }
    if (nest !== 0) {
      out += input.slice(open)
      break
    }
    out += evalTemplateExpr(input.slice(open, j), input.slice(open + 2, j - 2), depth)
    i = j
  }
  return out
}

function applyPathParams(url, pathParams) {
  if (!url || !Array.isArray(pathParams) || pathParams.length === 0) return url
  const active = new Map()
  for (const p of pathParams) {
    if (p && p.enabled && p.key) active.set(p.key.trim(), p.value || '')
  }
  if (active.size === 0) return url
  const qIdx = url.indexOf('?')
  const hIdx = url.indexOf('#')
  let end = url.length
  if (qIdx >= 0 && qIdx < end) end = qIdx
  if (hIdx >= 0 && hIdx < end) end = hIdx
  const before = url.slice(0, end)
  const suffix = url.slice(end)
  const schemeM = before.match(/^https?:\\/\\//i)
  const slashIdx = schemeM ? before.indexOf('/', schemeM[0].length) : before.indexOf('/')
  if (slashIdx === -1) return url
  const prefix = before.slice(0, slashIdx)
  let pathname = before.slice(slashIdx)
  pathname = pathname.replace(/(^|\\/)\\:([A-Za-z_][A-Za-z0-9_-]*)(?=\\/|\\.[^/]*$|$)/g, (full, sep, name) => {
    const val = active.get(name)
    return val ? \`\${sep}\${encodeURIComponent(resolveTemplate(val))}\` : full
  })
  pathname = pathname.replace(/(?<!\\{)\\{([A-Za-z_][A-Za-z0-9_-]*)\\}(?!\\})/g, (full, name) => {
    const val = active.get(name)
    return val ? encodeURIComponent(resolveTemplate(val)) : full
  })
  return \`\${prefix}\${pathname}\${suffix}\`
}

function unescapeBracketKey(raw, quote) {
  return raw.replace(new RegExp('\\\\\\\\([' + quote + '\\\\\\\\])', 'g'), '$1')
}

function resolveJsonPath(obj, pathExpr) {
  const norm = pathExpr.replace(/^\\$\\.?/, '')
  if (!norm) return { found: true, value: obj }
  const segs = []
  const re = /\\["((?:\\\\.|[^"\\\\])*)"\\]|\\['((?:\\\\.|[^'\\\\])*)'\\]|\\[(\\d+)\\]|([^.[\\]]+)/g
  let m
  while ((m = re.exec(norm)) !== null) {
    if (m[1] !== undefined) segs.push(unescapeBracketKey(m[1], '"'))
    else if (m[2] !== undefined) segs.push(unescapeBracketKey(m[2], "'"))
    else if (m[3] !== undefined) segs.push(Number(m[3]))
    else if (m[4] !== undefined) segs.push(m[4])
  }
  let cur = obj
  for (const s of segs) {
    if (cur === null || cur === undefined) return { found: false, value: undefined }
    if (typeof s === 'number') {
      if (!Array.isArray(cur) || s >= cur.length) return { found: false, value: undefined }
      cur = cur[s]
    } else {
      if (typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, s)) return { found: false, value: undefined }
      cur = cur[s]
    }
  }
  return { found: true, value: cur }
}

async function fetchOAuth2AccessToken(auth) {
  const tokenUrl = resolveTemplate(auth.tokenUrl || '').trim()
  const grantType = auth.grantType === 'refresh_token' ? 'refresh_token' : 'client_credentials'
  const clientId = resolveTemplate(auth.clientId || '').trim()
  const clientSecret = resolveTemplate(auth.clientSecret || '').trim()
  const refreshToken = resolveTemplate(auth.refreshToken || '').trim()
  const scope = resolveTemplate(auth.scope || '').trim()
  const audience = resolveTemplate(auth.audience || '').trim()
  const secretHash = crypto.createHash('sha256').update(clientSecret).digest('hex')
  const refreshHash = crypto.createHash('sha256').update(refreshToken).digest('hex')
  const cacheKey = JSON.stringify([tokenUrl, grantType, clientId, scope, audience, secretHash, refreshHash])
  const cached = oauthCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now() + 30_000) return cached.accessToken

  const form = new URLSearchParams()
  form.set('grant_type', grantType)
  if (clientId) form.set('client_id', clientId)
  if (clientSecret) form.set('client_secret', clientSecret)
  const effectiveRefresh = cached?.refreshToken || refreshToken
  if (grantType === 'refresh_token' && effectiveRefresh) form.set('refresh_token', effectiveRefresh)
  if (scope) form.set('scope', scope)
  if (audience) form.set('audience', audience)

  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form
  })
  assert.ok(res.status < 400, \`OAuth2 token request failed with HTTP \${res.status}\`)
  const data = await res.json()
  assert.ok(typeof data.access_token === 'string' && data.access_token, 'OAuth2 response missing access_token')
  const expiresIn = Number.isFinite(Number(data.expires_in)) && Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600
  oauthCache.set(cacheKey, {
    accessToken: data.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
    refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : effectiveRefresh
  })
  return data.access_token
}

function compareNum(actual, op, exp) {
  if (op === '==') return actual === exp
  if (op === '!=') return actual !== exp
  if (op === '<') return actual < exp
  if (op === '<=') return actual <= exp
  if (op === '>') return actual > exp
  if (op === '>=') return actual >= exp
  return actual === exp
}

function typeOfVal(v) {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  return typeof v
}

function assertContractCompatible(expectedJson, actualJson, path = '$') {
  const et = typeOfVal(expectedJson)
  const at = typeOfVal(actualJson)
  assert.equal(at, et, \`Contract type mismatch at \${path}: expected \${et}, got \${at}\`)
  if (et === 'object' && expectedJson && actualJson) {
    for (const [k, v] of Object.entries(expectedJson)) {
      assert.ok(Object.prototype.hasOwnProperty.call(actualJson, k), \`Breaking contract removal: missing \${path}.\${k}\`)
      assertContractCompatible(v, actualJson[k], \`\${path}.\${k}\`)
    }
  } else if (et === 'array' && expectedJson.length > 0 && actualJson.length > 0) {
    assertContractCompatible(expectedJson[0], actualJson[0], \`\${path}[0]\`)
  }
}

test('API Studio .http suite', async (t) => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  for (const req of REQUESTS) {
    await t.test(\`\${req.method} \${req.name}\`, async () => {
      if (req.sleepMs > 0) await sleep(Math.min(60_000, req.sleepMs))
      const maxAttempts = 1 + Math.min(10, Math.max(0, req.retryCount || 0))
      const baseBackoff = Math.min(30_000, Math.max(50, req.retryDelayMs || 500))
      let lastErr = null
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let retryAfterMs = 0
        try {
      let url = applyPathParams(resolveTemplate(req.url), req.pathParams)
      if (!/^https?:\\/\\//i.test(url)) url = \`http://\${url}\`
      const headers = {}
      for (const h of req.headers) headers[h.key] = resolveTemplate(h.value)

      if (req.auth?.type === 'bearer' && req.auth.token) {
        headers['Authorization'] = \`Bearer \${resolveTemplate(req.auth.token)}\`
      } else if (req.auth?.type === 'basic') {
        const pair = \`\${resolveTemplate(req.auth.username || '')}:\${resolveTemplate(req.auth.password || '')}\`
        headers['Authorization'] = \`Basic \${Buffer.from(pair, 'utf8').toString('base64')}\`
      } else if (req.auth?.type === 'apikey' && req.auth.key) {
        const val = resolveTemplate(req.auth.value || '')
        if (req.auth.in === 'query') {
          const u = new URL(url)
          u.searchParams.set(req.auth.key, val)
          url = u.toString()
        } else {
          headers[req.auth.key] = val
        }
      } else if (req.auth?.type === 'oauth2') {
        const accessToken = await fetchOAuth2AccessToken(req.auth)
        headers['Authorization'] = \`Bearer \${accessToken}\`
      }

      let body = undefined
      if (!['GET', 'HEAD'].includes(req.method)) {
        if (req.bodyKind === 'binary' && req.binaryFilePath) {
          const realRoot = fs.realpathSync(process.cwd())
          const relFile = resolveTemplate(req.binaryFilePath).replace(/^@/, '').trim()
          assert.ok(relFile && !path.isAbsolute(relFile), \`Binary body path must be relative to cwd: \${relFile}\`)
          const absFile = path.resolve(realRoot, relFile)
          const realFile = fs.realpathSync(absFile)
          const relCheck = path.relative(realRoot, realFile)
          assert.ok(
            relCheck !== '' && relCheck !== '..' && !relCheck.startsWith('..' + path.sep) && !path.isAbsolute(relCheck),
            \`Binary body path outside cwd: \${relFile}\`
          )
          assert.ok(fs.statSync(realFile).isFile(), \`Binary body path is not a regular file: \${relFile}\`)
          body = fs.readFileSync(realFile)
        } else if (req.bodyKind === 'multipart') {
          for (const k of Object.keys(headers)) {
            if (k.toLowerCase() === 'content-type') delete headers[k]
          }
          const form = new FormData()
          const realRoot = fs.realpathSync(process.cwd())
          for (const f of req.formFields || []) {
            if (!f.enabled || !f.key) continue
            const k = resolveTemplate(f.key)
            const v = resolveTemplate(f.value)
            if (f.kind === 'file') {
              const relFile = v.replace(/^@/, '').trim()
              assert.ok(relFile && !path.isAbsolute(relFile), \`Upload path must be relative to cwd: \${relFile}\`)
              const absFile = path.resolve(realRoot, relFile)
              const realFile = fs.realpathSync(absFile)
              const relCheck = path.relative(realRoot, realFile)
              assert.ok(
                relCheck !== '' && relCheck !== '..' && !relCheck.startsWith('..' + path.sep) && !path.isAbsolute(relCheck),
                \`Upload path outside cwd: \${relFile}\`
              )
              assert.ok(fs.statSync(realFile).isFile(), \`Upload path is not a regular file: \${relFile}\`)
              form.append(k, new Blob([fs.readFileSync(realFile)]), path.basename(realFile))
            } else {
              form.append(k, v)
            }
          }
          body = form
        } else if (req.bodyKind === 'form') {
          headers['Content-Type'] = 'application/x-www-form-urlencoded'
          body = req.formFields
            .filter((f) => f.enabled && f.key)
            .map((f) => \`\${encodeURIComponent(resolveTemplate(f.key))}=\${encodeURIComponent(resolveTemplate(f.value))}\`)
            .join('&')
        } else if (req.body) {
          body = resolveTemplate(req.body)
        }
      }

      const t0 = performance.now()
      const res = await fetch(url, { method: req.method, headers, body })
      const raRaw = res.headers.get('retry-after') || ''
      if (/^\\d+$/.test(raRaw.trim())) retryAfterMs = Math.min(10_000, Number(raRaw.trim()) * 1000)
      const elapsedMs = Math.round((performance.now() - t0) * 10) / 10
      const text = await res.text()
      let json = undefined
      try { json = JSON.parse(text) } catch {}

      // Variable captures (# @set)
      for (const cap of req.captures) {
        const expr = (cap.jsonPath || '').trim()
        if (expr.toLowerCase() === 'status') {
          runtimeVars[cap.varName] = String(res.status)
        } else if (expr.toLowerCase().startsWith('header.')) {
          const val = res.headers.get(expr.slice(7))
          if (val !== null) runtimeVars[cap.varName] = val
        } else if (expr.toLowerCase().startsWith('cookie.')) {
          const cName = expr.slice(7).trim()
          const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
          for (const sc of setCookies) {
            const first = sc.split(';')[0] || ''
            const eq = first.indexOf('=')
            if (eq > 0 && first.slice(0, eq).trim() === cName) {
              runtimeVars[cap.varName] = first.slice(eq + 1).trim()
            }
          }
        } else if (json !== undefined) {
          const { found, value } = resolveJsonPath(json, expr)
          if (found && value !== undefined && value !== null) {
            runtimeVars[cap.varName] = typeof value === 'string' ? value : JSON.stringify(value)
          }
        }
      }

      // Assertions (# @expect)
      for (const exp of req.expects) {
        if (exp.kind === 'status') {
          assert.ok(compareNum(res.status, exp.operator || '==', Number(exp.expected)), \`Expected \${exp.raw}, got \${res.status}\`)
        } else if (exp.kind === 'time') {
          assert.ok(compareNum(elapsedMs, exp.operator || '<', Number(exp.expected)), \`Expected \${exp.raw}, got \${elapsedMs}ms\`)
        } else if (exp.kind === 'header') {
          const val = res.headers.get(exp.target || '')
          if (exp.operator === 'exists') assert.notEqual(val, null, \`Missing header \${exp.target}\`)
          else if (exp.operator === '==') assert.equal((val || '').toLowerCase(), exp.expected.toLowerCase())
          else if (exp.operator === '!=') assert.notEqual((val || '').toLowerCase(), exp.expected.toLowerCase())
          else assert.ok((val || '').toLowerCase().includes(exp.expected.toLowerCase()), \`Expected \${exp.raw}, got \${val}\`)
        } else if (exp.kind === 'json') {
          assert.notEqual(json, undefined, \`Expected valid JSON for \${exp.raw}\`)
          const { found, value } = resolveJsonPath(json, exp.target || '$')
          if (exp.operator === 'exists') {
            assert.ok(found && value !== undefined, \`Missing JSONPath \${exp.target}\`)
          } else {
            assert.ok(found, \`Missing JSONPath \${exp.target}\`)
            const s = typeof value === 'string' ? value : JSON.stringify(value)
            if (exp.operator === 'contains') assert.ok(s.toLowerCase().includes(exp.expected.toLowerCase()))
            else if (typeof value === 'number' && exp.expected.trim() !== '' && Number.isFinite(Number(exp.expected))) {
              assert.ok(compareNum(value, exp.operator || '==', Number(exp.expected)), \`Expected \${exp.raw}, got \${value}\`)
            } else if (exp.operator === '!=') assert.notEqual(s, exp.expected)
            else assert.equal(s, exp.expected, \`Expected \${exp.raw}, got \${s}\`)
          }
        } else {
          assert.ok(text.includes(exp.expected), \`Expected response to contain "\${exp.expected}"\`)
        }
      }

      // Pinned Golden Contract check
      if (req.goldenKey && GOLDENS[req.goldenKey]) {
        const g = GOLDENS[req.goldenKey]
        assert.equal(res.status, g.status, \`Golden status regression: expected \${g.status}, got \${res.status}\`)
        try {
          const gJson = JSON.parse(g.body)
          assert.notEqual(json, undefined, 'Golden contract expects JSON response')
          assertContractCompatible(gJson, json)
        } catch (err) {
          if (err?.name === 'AssertionError') throw err
        }
      }
      if (attempt < maxAttempts && (res.status === 429 || res.status >= 500)) {
        await sleep(retryAfterMs > 0 ? retryAfterMs : Math.min(30_000, baseBackoff * attempt))
        continue
      }
      lastErr = null
      break
        } catch (err) {
          lastErr = err
          if (attempt < maxAttempts) {
            await sleep(retryAfterMs > 0 ? retryAfterMs : Math.min(30_000, baseBackoff * attempt))
            continue
          }
          throw err
        }
      }
      if (lastErr) throw lastErr
    })
  }
})
`
}

export function generateGithubActionsWorkflow(scriptPath = 'tests/api-studio.test.mjs'): string {
  const cleanPath = scriptPath.replace(/[\r\n]/g, '').trim() || 'tests/api-studio.test.mjs'
  const safeArg = `'${cleanPath.replace(/'/g, "'\\''")}'`
  return `name: API Studio Contract Tests

on:
  push:
    branches: [main]
  pull_request:

jobs:
  api-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Run API Studio .http contract suite
        env:
          baseUrl: \${{ secrets.API_BASE_URL || 'http://localhost:3000' }}
          API_TOKEN: \${{ secrets.API_TOKEN }}
        run: node --test ${safeArg}
`
}
