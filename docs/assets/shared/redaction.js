// Generated from src/shared/redaction.ts by scripts/build-pages-bundle.mjs (zero-dep browser ESM)
             
                   
               
                  
                  
                

export const SENSITIVE_HEADER_RE =
  /(auth|token|secret|api[-_]?key|access[-_]?key|jwt|hmac|sig(?:nature)?|csrf|xsrf|cookie|session|password|credential|private[-_]?key|subscription[-_]?key|functions[-_]?key)/i

export const SENSITIVE_PARAM_RE =
  /^(api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|secret|password|passwd|passphrase|private[_-]?key|jwt|bearer|credential|subscription[_-]?key|code|client[_-]?assertion|key|sig|signature|client[_-]?secret|session[_-]?id|x-amz-signature|x-amz-security-token|x-amz-credential|oauth_signature|oauth_token|device_code)$/i

export const SENSITIVE_JSON_KEY_RE =
  /(token|password|passwd|passphrase|secret|api[_-]?key|private[_-]?key|auth(?:orization)?|bearer|jwt|cookie|credential|session[_-]?id|sig(?:nature)?|device[_-]?code|x[-_]?amz[-_]?(?:signature|security[-_]?token|credential)|oauth[_-]?(?:signature|token)|client[_-]?assertion|subscription[_-]?key)/i

const FORBIDDEN_KEYS = new Set        (['__proto__', 'constructor', 'prototype'])

const PURE_TEMPLATE_RE = /^\{\{[^{}\s]+\}\}$/

const FORM_SECRET_RE =
  /(^|[?&\n])((?:client[_-]?secret|client[_-]?assertion|password|passwd|passphrase|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|private[_-]?key|subscription[_-]?key|jwt|bearer|credential|token|secret|auth|signature|sig|device[_-]?code|oauth[_-]?signature|oauth[_-]?token|x-amz-signature|x-amz-security-token|x-amz-credential)=)([^&#\r\n\s]+)/gi

const GQL_SECRET_NAME_PART =
  '\\w*(?:password|passwd|passphrase|secret|api_?key|token|private_?key|credential)'

const GRAPHQL_BLOCK_ARG_SECRET_RE = new RegExp(
  `(^|[^"'\\w])(${GQL_SECRET_NAME_PART}\\s*:\\s*)"""([\\s\\S]*?)"""`,
  'gi'
)

const GRAPHQL_ARG_SECRET_RE = new RegExp(
  `(^|[^"'\\w])(${GQL_SECRET_NAME_PART}\\s*:\\s*)"((?:\\\\.|[^"\\\\\\r\\n])*)"`,
  'gi'
)

const JSON_SENSITIVE_KEY_PART =
  '(?:token|password|passwd|passphrase|secret|api[_-]?key|private[_-]?key|auth(?:orization)?|bearer|jwt|cookie|credential|session[_-]?id|sig(?:nature)?|device[_-]?code|x[-_]?amz[-_]?(?:signature|security[-_]?token|credential)|oauth[_-]?(?:signature|token)|client[_-]?assertion|subscription[_-]?key)'

const JSON_ESCAPED_KV_SECRET_RE = new RegExp(
  `(\\\\"[^"\\\\\\r\\n]{0,64}${JSON_SENSITIVE_KEY_PART}[^"\\\\\\r\\n]{0,64}\\\\"\\s*:\\s*\\\\")((?:\\\\\\\\|\\\\[^"\\r\\n]|[^"\\\\\\r\\n])*)(\\\\"|$)`,
  'gi'
)

const JSON_KV_SECRET_RE = new RegExp(
  `((?<!\\\\)"[^"\\\\\\r\\n]{0,64}${JSON_SENSITIVE_KEY_PART}[^"\\\\\\r\\n]{0,64}"\\s*:\\s*")((?:\\\\.|[^"\\\\\\r\\n])*)("|$)`,
  'gi'
)

const PEM_BEGIN_PRIVATE_KEY_HEADER_RE = /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const PEM_END_PRIVATE_KEY_HEADER_RE = /^-----END [A-Z0-9 ]*PRIVATE KEY-----/
const PEM_MAX_BLOCK_CHARS = 16384

const URL_IN_TEXT_RE = /(?:https?|wss?):\/\/[^\s`"')>]+/gi

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

const REDACTED = '[REDACTED]'
const REDACTED_PRIVATE_KEY = '[REDACTED_PRIVATE_KEY]'

function isPemBodyCharCode(code        )          {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 43 || // +
    code === 47 || // /
    code === 61 || // =
    code === 45 || // -
    code === 32 || // space
    code === 9 || // \t
    code === 10 || // \n
    code === 13 // \r
  )
}

/**
 * Linear-time O(n) PEM private key scrubber (complete & truncated/JSON-escaped).
 * Avoids quadratic backtracking on inputs containing repeated unclosed BEGIN markers.
 */
function redactPemPrivateKeys(text        )         {
  if (!text.includes('-----BEGIN ') || !text.includes('PRIVATE KEY-----')) {
    return text
  }
  const len = text.length
  const parts           = []
  let pos = 0
  let cachedEndIdx = text.indexOf('-----END ')

  while (pos < len) {
    const beginIdx = text.indexOf('-----BEGIN ', pos)
    if (beginIdx === -1) {
      parts.push(text.slice(pos))
      break
    }
    let headerLen = 0
    if (text.startsWith('-----BEGIN PRIVATE KEY-----', beginIdx)) {
      headerLen = 27
    } else {
      const headerMatch = text
        .slice(beginIdx, Math.min(len, beginIdx + 80))
        .match(PEM_BEGIN_PRIVATE_KEY_HEADER_RE)
      if (headerMatch) headerLen = headerMatch[0].length
    }
    if (headerLen === 0) {
      parts.push(text.slice(pos, beginIdx + 11))
      pos = beginIdx + 11
      continue
    }

    if (beginIdx > pos) parts.push(text.slice(pos, beginIdx))
    const afterBegin = beginIdx + headerLen
    const nextBeginIdx = text.indexOf('-----BEGIN ', afterBegin)
    const capLimit = Math.min(len, afterBegin + PEM_MAX_BLOCK_CHARS)
    const searchLimit =
      nextBeginIdx !== -1 && nextBeginIdx < capLimit ? nextBeginIdx : capLimit

    let endMatchEnd = -1
    if (cachedEndIdx !== -1 && cachedEndIdx < afterBegin) {
      cachedEndIdx = text.indexOf('-----END ', afterBegin)
    }
    let scanEnd = cachedEndIdx
    while (scanEnd !== -1 && scanEnd < searchLimit) {
      if (text.startsWith('-----END PRIVATE KEY-----', scanEnd)) {
        endMatchEnd = scanEnd + 25
        break
      }
      const endMatch = text
        .slice(scanEnd, Math.min(len, scanEnd + 80))
        .match(PEM_END_PRIVATE_KEY_HEADER_RE)
      if (endMatch) {
        endMatchEnd = scanEnd + endMatch[0].length
        break
      }
      scanEnd = text.indexOf('-----END ', scanEnd + 9)
      if (scanEnd !== -1) cachedEndIdx = scanEnd
      else cachedEndIdx = -1
    }

    if (endMatchEnd !== -1) {
      parts.push(REDACTED_PRIVATE_KEY)
      pos = endMatchEnd
    } else {
      // Truncated / unclosed PEM private key (including JSON-escaped \r / \n)
      let k = afterBegin
      while (k < searchLimit) {
        const ch = text.charCodeAt(k)
        if (ch === 92 /* '\\' */ && k + 1 < searchLimit) {
          const nextCh = text.charCodeAt(k + 1)
          if (nextCh === 114 /* 'r' */ || nextCh === 110 /* 'n' */) {
            k += 2
            continue
          }
          break
        }
        if (isPemBodyCharCode(ch)) {
          k += 1
          continue
        }
        break
      }
      parts.push(REDACTED_PRIVATE_KEY)
      pos = k
    }
  }
  return parts.join('')
}

function encodeBase64Utf8Safe(str        )         {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i])
  }
  return btoa(bin)
}

function buildSecretVariants(secretValues           )           {
  if (!Array.isArray(secretValues) || secretValues.length === 0) return []
  const set = new Set        ()
  for (const raw of secretValues) {
    if (typeof raw !== 'string' || raw.length < 6) continue
    set.add(raw)
    try {
      const urlEnc = encodeURIComponent(raw)
      if (urlEnc.length >= 6) set.add(urlEnc)
      const plusEnc = urlEnc.replace(/%20/g, '+')
      if (plusEnc.length >= 6) set.add(plusEnc)
    } catch {
      // ignore unpaired surrogates
    }
    try {
      const b64 = encodeBase64Utf8Safe(raw)
      if (b64.length >= 6) set.add(b64)
    } catch {
      // ignore encoding error
    }
    try {
      const jsonEsc = JSON.stringify(raw).slice(1, -1)
      if (jsonEsc !== raw && jsonEsc.length >= 6) set.add(jsonEsc)
    } catch {
      // ignore
    }
  }
  return Array.from(set).sort((a, b) => b.length - a.length)
}

function scrubSecretVariants(text        , variants          )         {
  if (!text || variants.length === 0) return text
  let out = text
  for (const variant of variants) {
    if (out.includes(variant)) {
      out = out.split(variant).join(REDACTED)
    }
  }
  return out
}

function decodeKeyIterative(raw        )         {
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

function redactParamListString(raw        )                                      {
  if (!raw || !raw.includes('=')) return { value: raw, changed: false }
  let changed = false
  const parts = raw.split('&').map((part) => {
    const eq = part.indexOf('=')
    if (eq <= 0) return part
    const key = part.slice(0, eq)
    const val = part.slice(eq + 1)
    if (!val) return part
    if (SENSITIVE_PARAM_RE.test(decodeKeyIterative(key.trim()))) {
      changed = true
      return `${key}=${REDACTED}`
    }
    return part
  })
  return { value: changed ? parts.join('&') : raw, changed }
}

function redactHashFragment(hash        )                                      {
  if (!hash || hash.length <= 1 || !hash.includes('=')) {
    return { value: hash, changed: false }
  }
  const body = hash.slice(1)
  const qIdx = body.indexOf('?')
  if (qIdx >= 0) {
    const before = body.slice(0, qIdx + 1)
    const after = body.slice(qIdx + 1)
    const res = redactParamListString(after)
    return { value: res.changed ? `#${before}${res.value}` : hash, changed: res.changed }
  }
  const res = redactParamListString(body)
  return { value: res.changed ? `#${res.value}` : hash, changed: res.changed }
}

function redactTextSecretsWithVariants(text        , variants          )         {
  if (!text) return text
  let out = redactPemPrivateKeys(text)
  const hasWsOrEnc =
    out.includes(' ') || out.includes('\t') || out.includes('+') || out.includes('%20')
  if (hasWsOrEnc) {
    out = out
      .replace(/\b(Bearer[ \t]+)(\[REDACTED\]|[^\s"'`,;)\]]+)/gi, (full, prefix        , val        ) => {
        if (val === REDACTED || PURE_TEMPLATE_RE.test(val)) return full
        return `${prefix}${REDACTED}`
      })
      .replace(/\b((?:Bearer|Basic)(?:%20|\+))(\[REDACTED\]|[^\s"'`,;&)#\]]+)/gi, (full, prefix        , val        ) => {
        if (val === REDACTED || PURE_TEMPLATE_RE.test(val)) return full
        return `${prefix}${REDACTED}`
      })
      .replace(/\b(Basic[ \t]+)(\[REDACTED\]|[^\s"'`,;)\]]+)/gi, (full, prefix        , val        ) => {
        if (val === REDACTED || PURE_TEMPLATE_RE.test(val)) return full
        return `${prefix}${REDACTED}`
      })
  }
  const hasEq = out.includes('=')
  if (hasEq) {
    // Linear-time per-line redaction avoids O(n^2) lookahead rescanning on repeated keywords
    const lowerOut = out.toLowerCase()
    const checkAws4 = lowerOut.includes('credential=') && lowerOut.includes('aws4-hmac-sha256')
    const checkDigest =
      lowerOut.includes('digest') &&
      (lowerOut.includes('username=') ||
        lowerOut.includes('realm=') ||
        lowerOut.includes('nonce=') ||
        lowerOut.includes('response='))
    const checkOAuth = lowerOut.includes('oauth_') && lowerOut.includes('oauth')
    if (checkAws4 || checkDigest || checkOAuth) {
      out = out.replace(/[^\r\n]+/g, (line) => {
        let cur = line
        if (checkAws4 && /credential=/i.test(cur)) {
          const m = /\bAWS4-HMAC-SHA256\s+/i.exec(cur)
          if (m && /credential=/i.test(cur.slice(m.index + m[0].length))) {
            cur = `${cur.slice(0, m.index + m[0].length)}${REDACTED}`
          }
        }
        if (checkDigest && /(?:username|realm|nonce|response)=/i.test(cur)) {
          const m = /\bDigest\s+/i.exec(cur)
          if (m && /(?:username|realm|nonce|response)=/i.test(cur.slice(m.index + m[0].length))) {
            cur = `${cur.slice(0, m.index + m[0].length)}${REDACTED}`
          }
        }
        if (checkOAuth && /oauth_/i.test(cur)) {
          const m = /\bOAuth\s+/i.exec(cur)
          if (m && /oauth_/i.test(cur.slice(m.index + m[0].length))) {
            cur = `${cur.slice(0, m.index + m[0].length)}${REDACTED}`
          }
        }
        return cur
      })
    }
  }
  if (out.includes('eyJ')) {
    out = out.replace(JWT_RE, REDACTED)
  }
  if (hasEq) {
    out = out.replace(FORM_SECRET_RE, (full, lead        , keyEq        , val        ) => {
      if (val.trim() === REDACTED || PURE_TEMPLATE_RE.test(val.trim())) return full
      return `${lead}${keyEq}${REDACTED}`
    })
  }
  if (out.includes('"')) {
    if (out.includes('\\"')) {
      out = out.replace(JSON_ESCAPED_KV_SECRET_RE, (full, prefix        , val        , suffix        ) => {
        const trimmed = val.trim()
        if (!trimmed || trimmed === REDACTED || PURE_TEMPLATE_RE.test(trimmed)) return full
        return `${prefix}${REDACTED}${suffix}`
      })
    }
    if (out.includes(':')) {
      out = out.replace(JSON_KV_SECRET_RE, (full, prefix        , val        , suffix        ) => {
        const trimmed = val.trim()
        if (!trimmed || trimmed === REDACTED || PURE_TEMPLATE_RE.test(trimmed)) return full
        return `${prefix}${REDACTED}${suffix}`
      })
      if (out.includes('"""')) {
        out = out.replace(GRAPHQL_BLOCK_ARG_SECRET_RE, (full, lead        , keyColon        , val        ) => {
          const trimmed = val.trim()
          if (!trimmed || trimmed === REDACTED || PURE_TEMPLATE_RE.test(trimmed)) return full
          return `${lead}${keyColon}"""${REDACTED}"""`
        })
      }
      out = out.replace(GRAPHQL_ARG_SECRET_RE, (full, lead        , keyColon        , val        ) => {
        const trimmed = val.trim()
        if (!trimmed || trimmed === REDACTED || PURE_TEMPLATE_RE.test(trimmed)) return full
        return `${lead}${keyColon}"${REDACTED}"`
      })
    }
  }
  return scrubSecretVariants(out, variants)
}

export function redactTextSecrets(text        , secretValues           )         {
  if (!text) return text
  return redactTextSecretsWithVariants(text, buildSecretVariants(secretValues))
}

function redactHeadersWithVariants(
  headers                        ,
  variants          
)                         {
  const out                         = {}
  for (const [k, v] of Object.entries(headers || {})) {
    if (FORBIDDEN_KEYS.has(k)) continue
    const valStr = typeof v === 'string' ? v : String(v ?? '')
    if (SENSITIVE_HEADER_RE.test(k.trim())) {
      if (
        k.toLowerCase() === 'authorization' &&
        /^(Bearer|Basic|Digest|OAuth|AWS4-HMAC-SHA256)\s+/i.test(valStr)
      ) {
        const scheme = valStr.split(/\s+/)[0]
        out[k] = `${scheme} ${REDACTED}`
      } else {
        out[k] = REDACTED
      }
    } else {
      out[k] = redactInlineUrlsAndSecretsWithVariants(valStr, variants)
    }
  }
  return out
}

export function redactHeaders(
  headers                        ,
  secretValues           
)                         {
  return redactHeadersWithVariants(headers, buildSecretVariants(secretValues))
}

function redactUrlWithVariants(url        , variants          )         {
  if (!url) return url
  let result        
  try {
    const u = new URL(url)
    let changed = false
    const keys           = []
    u.searchParams.forEach((_val, key) => {
      keys.push(key)
    })
    for (const key of keys) {
      if (SENSITIVE_PARAM_RE.test(decodeKeyIterative(key.trim()))) {
        u.searchParams.set(key, REDACTED)
        changed = true
      }
    }
    if (u.hash) {
      const hashRes = redactHashFragment(u.hash)
      if (hashRes.changed) {
        u.hash = hashRes.value
        changed = true
      }
    }
    if (u.password) {
      u.password = REDACTED
      changed = true
    } else if (u.username) {
      // Redact passwordless userinfo tokens (e.g. https://sk_live_SECRET:@api.stripe.com or https://ghp_SECRET@github.com)
      u.username = REDACTED
      changed = true
    }
    result = changed ? u.toString() : url
  } catch {
    let working = url.replace(
      /(:\/\/)([^/@\s]+)(@)/g,
      (_m, p1        , userinfo        , p3        ) => {
        const sep = userinfo.indexOf(':')
        if (sep >= 0) {
          const user = userinfo.slice(0, sep)
          const pass = userinfo.slice(sep + 1)
          return pass ? `${p1}${user}:${REDACTED}${p3}` : `${p1}${REDACTED}:${p3}`
        }
        return `${p1}${REDACTED}${p3}`
      }
    )
    const hashIdx = working.indexOf('#')
    let hashPart = ''
    if (hashIdx >= 0) {
      hashPart = redactHashFragment(working.slice(hashIdx)).value
      working = working.slice(0, hashIdx)
    }
    const qIdx = working.indexOf('?')
    if (qIdx >= 0) {
      const before = working.slice(0, qIdx + 1)
      const qRes = redactParamListString(working.slice(qIdx + 1))
      working = `${before}${qRes.value}`
    }
    result = `${working}${hashPart}`
  }
  result = result
    .replace(JWT_RE, REDACTED)
    .replace(/\b((?:Bearer|Basic)(?:%20|\+))(\[REDACTED\]|[^\s"'`,;&)#\]]+)/gi, (full, prefix        , val        ) => {
      if (val === REDACTED || PURE_TEMPLATE_RE.test(val)) return full
      return `${prefix}${REDACTED}`
    })
    .replace(/\b((?:Bearer|Basic)[ \t]+)(\[REDACTED\]|[^\s"'`,;&)#\]]+)/gi, (full, prefix        , val        ) => {
      if (val === REDACTED || PURE_TEMPLATE_RE.test(val)) return full
      return `${prefix}${REDACTED}`
    })
  return scrubSecretVariants(result, variants)
}

export function redactUrl(url        , secretValues           )         {
  if (!url) return url
  return redactUrlWithVariants(url, buildSecretVariants(secretValues))
}

function redactJsonValue(
  value         ,
  variants          ,
  seen = new WeakSet        (),
  insideSensitiveKey = false
)          {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    return insideSensitiveKey
      ? REDACTED
      : redactInlineUrlsAndSecretsWithVariants(value, variants)
  }
  if (typeof value === 'number') {
    return insideSensitiveKey ? REDACTED : value
  }
  if (typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, variants, seen, insideSensitiveKey))
  }
  const out                          = {}
  for (const [k, v] of Object.entries(value                           )) {
    if (FORBIDDEN_KEYS.has(k)) continue
    const safeKey = scrubSecretVariants(k, variants)
    if (FORBIDDEN_KEYS.has(safeKey)) continue
    const keyIsSensitive = SENSITIVE_JSON_KEY_RE.test(k)
    out[safeKey] = redactJsonValue(v, variants, seen, keyIsSensitive)
  }
  return out
}

function redactBodyWithVariants(body        , maxChars        , variants          )         {
  if (!body) return ''
  let text = body
  try {
    const parsed = JSON.parse(body)
    text = JSON.stringify(redactJsonValue(parsed, variants), null, 2)
  } catch {
    text = redactInlineUrlsAndSecretsWithVariants(body, variants)
  }
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
  }
  return text
}

export function redactBody(body        , maxChars = 6000, secretValues           )         {
  if (!body) return ''
  return redactBodyWithVariants(body, maxChars, buildSecretVariants(secretValues))
}

function redactSentWireWithVariants(
  wire                  ,
  variants          
)                   {
  return {
    method: wire.method,
    url: redactUrlWithVariants(wire.url, variants),
    headers: redactHeadersWithVariants(wire.headers, variants),
    bodyPreview: redactBodyWithVariants(wire.bodyPreview, 8192, variants),
    bodyBytes: wire.bodyBytes,
    ...(wire.truncated ? { truncated: true } : {})
  }
}

export function redactSentWire(
  wire                  ,
  secretValues           
)                   {
  return redactSentWireWithVariants(wire, buildSecretVariants(secretValues))
}

function redactInlineUrlsAndSecretsWithVariants(text        , variants          )         {
  if (!text) return text
  const urlRedacted = text.includes('://')
    ? text.replace(URL_IN_TEXT_RE, (u) => redactUrlWithVariants(u, variants))
    : text
  return redactTextSecretsWithVariants(urlRedacted, variants)
}

export function redactInlineUrlsAndSecrets(text        , secretValues           )         {
  if (!text) return text
  return redactInlineUrlsAndSecretsWithVariants(text, buildSecretVariants(secretValues))
}

function redactScriptResultWithVariants(
  scriptResult                 ,
  variants          
)                  {
  return {
    ...(scriptResult.skipped !== undefined ? { skipped: scriptResult.skipped } : {}),
    ...(scriptResult.skippedReason ? { skippedReason: scriptResult.skippedReason } : {}),
    ...(scriptResult.preDurationMs !== undefined
      ? { preDurationMs: scriptResult.preDurationMs }
      : {}),
    ...(scriptResult.postDurationMs !== undefined
      ? { postDurationMs: scriptResult.postDurationMs }
      : {}),
    ...(scriptResult.preError
      ? { preError: redactInlineUrlsAndSecretsWithVariants(scriptResult.preError, variants) }
      : {}),
    ...(scriptResult.postError
      ? { postError: redactInlineUrlsAndSecretsWithVariants(scriptResult.postError, variants) }
      : {}),
    logs: (scriptResult.logs || []).map((entry) => ({
      level: entry.level,
      phase: entry.phase,
      message: redactInlineUrlsAndSecretsWithVariants(entry.message, variants),
      timestamp: entry.timestamp
    }))
  }
}

export function redactScriptResult(
  scriptResult                 ,
  secretValues           
)                  {
  return redactScriptResultWithVariants(scriptResult, buildSecretVariants(secretValues))
}

function redactHistoryEntryWithVariants(
  entry              ,
  variants          
)               {
  const rawResp                           =
    entry && entry.response && typeof entry.response === 'object'
      ? entry.response
      : {
          ok: false,
          status: 0,
          statusText: '',
          url: entry?.resolvedUrl || entry?.url || '',
          method: entry?.method || 'GET',
          headers: {},
          body: '',
          bodyTruncated: false,
          contentType: '',
          sizeBytes: 0,
          timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
          redirects: [],
          assertions: [],
          timestamp: Date.now()
        }

  const { bodyBase64: _stripBin, ...restResp } = rawResp
  const safeRedirects = (Array.isArray(rawResp.redirects) ? rawResp.redirects : []).map((hop) => ({
    status: hop.status,
    from: redactUrlWithVariants(hop.from, variants),
    to: redactUrlWithVariants(hop.to, variants),
    ...(hop.latencyMs !== undefined ? { latencyMs: hop.latencyMs } : {})
  }))
  const safeAssertions = (Array.isArray(rawResp.assertions) ? rawResp.assertions : []).map((a) => ({
    rule: redactInlineUrlsAndSecretsWithVariants(a.rule || '', variants),
    passed: a.passed,
    actual: redactInlineUrlsAndSecretsWithVariants(a.actual || '', variants)
  }))
  let safeCaptured                                    
  if (rawResp.capturedVars && typeof rawResp.capturedVars === 'object') {
    safeCaptured = {}
    for (const [k, v] of Object.entries(rawResp.capturedVars)) {
      if (FORBIDDEN_KEYS.has(k)) continue
      const safeKey = scrubSecretVariants(k, variants)
      if (FORBIDDEN_KEYS.has(safeKey)) continue
      safeCaptured[safeKey] = SENSITIVE_JSON_KEY_RE.test(k)
        ? REDACTED
        : redactInlineUrlsAndSecretsWithVariants(String(v ?? ''), variants)
    }
  }
  const safeSentWire = rawResp.sentWire
    ? redactSentWireWithVariants(rawResp.sentWire, variants)
    : undefined
  const safeScriptResult = rawResp.scriptResult
    ? redactScriptResultWithVariants(rawResp.scriptResult, variants)
    : undefined

  return {
    ...entry,
    name: redactInlineUrlsAndSecretsWithVariants(entry.name || '', variants),
    url: redactUrlWithVariants(entry.url || '', variants),
    resolvedUrl: redactUrlWithVariants(entry.resolvedUrl || '', variants),
    requestHeaders: redactHeadersWithVariants(entry.requestHeaders || {}, variants),
    requestBody: redactBodyWithVariants(entry.requestBody || '', 16000, variants),
    response: {
      ...restResp,
      statusText: redactInlineUrlsAndSecretsWithVariants(rawResp.statusText || '', variants),
      ...(rawResp.error
        ? { error: redactInlineUrlsAndSecretsWithVariants(rawResp.error, variants) }
        : {}),
      ...(rawResp.errorHint
        ? { errorHint: redactInlineUrlsAndSecretsWithVariants(rawResp.errorHint, variants) }
        : {}),
      url: redactUrlWithVariants(rawResp.url || '', variants),
      headers: redactHeadersWithVariants(rawResp.headers || {}, variants),
      body: redactBodyWithVariants(rawResp.body || '', 32000, variants),
      redirects: safeRedirects,
      assertions: safeAssertions,
      ...(safeSentWire ? { sentWire: safeSentWire } : {}),
      ...(safeScriptResult ? { scriptResult: safeScriptResult } : {}),
      ...(safeCaptured ? { capturedVars: safeCaptured } : {})
    }
  }
}

export function redactHistoryEntry(
  entry              ,
  secretValues           
)               {
  return redactHistoryEntryWithVariants(entry, buildSecretVariants(secretValues))
}

export function buildAgentBrief(
  goal                  ,
  entry              ,
  extraInstruction         ,
  secretValues           
)         {
  const variants = buildSecretVariants(secretValues)
  const safe = redactHistoryEntryWithVariants(entry, variants)
  const r = safe.response

  const goalPrompts                                   = {
    debug:
      'Diagnose why this API request failed or behaved unexpectedly. Locate the matching route/handler in this workspace, explain the root cause, and propose or implement a clean fix.',
    types:
      'Generate strict TypeScript interfaces and matching Zod validation schemas for this endpoint request and response payload. Match the conventions already used in this workspace.',
    tests:
      'Write clean automated API/integration tests (matching the test framework already in this workspace, e.g. Vitest/Jest/Pytest) covering the happy path and error cases for this endpoint.',
    explain:
      'Explain what this endpoint does in this codebase, trace its handler/validation/auth flow, and note any edge cases or performance issues.',
    contract:
      'A breaking API contract regression was detected compared to the pinned golden response. Inspect the handler/serializer in this workspace, explain why the response shape or status changed, and fix or migrate consumers cleanly.',
    perf:
      'This endpoint showed high latency (p95/p99) during benchmarking. Locate the route handler and downstream queries/calls in this workspace, identify bottlenecks, and propose concrete optimizations.'
  }

  const lines           = [
    `# API Studio Handoff (${goal.toUpperCase()})`,
    '',
    goalPrompts[goal]
  ]

  if (extraInstruction?.trim()) {
    const cleanNote = redactInlineUrlsAndSecretsWithVariants(extraInstruction.trim(), variants)
    const clipped =
      cleanNote.length > 2400
        ? `${cleanNote.slice(0, 2400)}\n... [truncated ${cleanNote.length - 2400} chars]`
        : cleanNote
    lines.push('', `Additional user note: ${clipped}`)
  }

  lines.push(
    '',
    '## Request (secrets redacted)',
    `- **Method:** \`${safe.method || 'GET'}\``,
    `- **URL:** \`${safe.resolvedUrl || safe.url || ''}\``,
    `- **Environment:** \`${safe.envName || 'default'}\``
  )

  const reqHdrEntries = Object.entries(safe.requestHeaders || {})
  if (reqHdrEntries.length > 0) {
    lines.push('- **Headers:**')
    for (const [k, v] of reqHdrEntries) {
      lines.push(`  - \`${k}: ${v}\``)
    }
  }

  if ((safe.requestBody || '').trim()) {
    lines.push('', '```json', redactBodyWithVariants(safe.requestBody, 3500, variants), '```')
  }

  const totalMs = r.timing?.totalMs ?? 0
  const dnsMs = r.timing?.dnsMs ?? 0
  const tcpMs = r.timing?.tcpMs ?? 0
  const tlsMs = r.timing?.tlsMs ?? 0
  const ttfbMs = r.timing?.ttfbMs ?? 0
  const downloadMs = r.timing?.downloadMs ?? 0

  lines.push(
    '',
    '## Response (secrets redacted)',
    `- **Status:** \`${r.status ?? 0} ${r.statusText || ''}\`${r.error ? ` (Error: ${r.error})` : ''}`,
    `- **Timing:** total \`${totalMs}ms\` (DNS ${dnsMs}ms, TCP ${tcpMs}ms, TLS ${tlsMs}ms, TTFB ${ttfbMs}ms, DL ${downloadMs}ms)`,
    `- **Size:** \`${r.sizeBytes ?? 0} bytes\` | **Content-Type:** \`${r.contentType || 'unknown'}\``
  )

  const assertions = r.assertions || []
  if (assertions.length > 0) {
    lines.push('- **Assertions:**')
    for (const a of assertions) {
      lines.push(`  - [${a.passed ? 'PASS' : 'FAIL'}] \`${a.rule}\` (actual: ${a.actual})`)
    }
  }

  const redirects = r.redirects || []
  if (redirects.length > 0) {
    lines.push('- **Redirects:**')
    for (const hop of redirects) {
      lines.push(`  - ${hop.status}: \`${hop.from}\` -> \`${hop.to}\``)
    }
  }

  if ((r.body || '').trim()) {
    lines.push('', '```json', redactBodyWithVariants(r.body, 5000, variants), '```')
  }

  return lines.join('\n')
}
