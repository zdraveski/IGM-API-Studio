// Generated from src/shared/dataset-runner.ts by scripts/build-pages-bundle.mjs (zero-dep browser ESM)
import { redactInlineUrlsAndSecrets, redactTextSecrets, redactUrl } from './redaction.js'
                                                                            

                                
                        
                   
                                
                    
 

                                        
               
            
              
                
                    
                    
                           
 

                                
                   
                   
                     
                
             
                
                   
                 
                
                                                                  
 

                                 
               
                   
                    
               
                       
                
                
                        
 

const HARD_MAX_ROWS = 500
const FORBIDDEN_KEYS = new Set        (['__proto__', 'constructor', 'prototype'])
const VALID_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const ENV_SET_RE = /\benv\s*\.\s*set\s*\(\s*(['"`])([A-Za-z_][A-Za-z0-9_.-]*)\1/g
const ENV_GET_RE = /\benv\s*\.\s*(?:get|has)\s*\(\s*(['"`])([A-Za-z_][A-Za-z0-9_.-]*)\1/g

function clampMaxRows(maxRows        )         {
  if (typeof maxRows !== 'number' || !Number.isFinite(maxRows)) return HARD_MAX_ROWS
  return Math.min(HARD_MAX_ROWS, Math.max(1, Math.floor(maxRows)))
}

function isSafeKey(key        )          {
  return Boolean(key) && !FORBIDDEN_KEYS.has(key)
}

function toCellString(val         )         {
  if (val === null || val === undefined) return ''
  if (typeof val === 'string') return val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  try {
    return JSON.stringify(val)
  } catch {
    return String(val)
  }
}

                           
                 
                    
 

function parseRfc4180Csv(input        )                    {
  const records                    = []
  let row           = []
  let field = ''
  let inQuotes = false
  let rowHadQuotes = false
  let cellTouched = false
  let i = 0
  const len = input.length

  while (i < len) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && input[i + 1] === '"') {
          field += '"'
          i += 2
        } else {
          inQuotes = false
          i += 1
        }
      } else {
        field += ch
        i += 1
      }
      continue
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true
      rowHadQuotes = true
      cellTouched = true
      i += 1
    } else if (ch === ',') {
      row.push(field)
      field = ''
      cellTouched = false
      i += 1
    } else if (ch === '\r') {
      row.push(field)
      field = ''
      records.push({ cells: row, hadQuotes: rowHadQuotes })
      row = []
      rowHadQuotes = false
      cellTouched = false
      i += i + 1 < len && input[i + 1] === '\n' ? 2 : 1
    } else if (ch === '\n') {
      row.push(field)
      field = ''
      records.push({ cells: row, hadQuotes: rowHadQuotes })
      row = []
      rowHadQuotes = false
      cellTouched = false
      i += 1
    } else {
      field += ch
      cellTouched = true
      i += 1
    }
  }

  if (field.length > 0 || row.length > 0 || cellTouched) {
    row.push(field)
    records.push({ cells: row, hadQuotes: rowHadQuotes })
  }

  // Trim unquoted empty trailing lines while preserving explicit quoted empty cells ("")
  while (records.length > 0) {
    const last = records[records.length - 1]
    if (!last.hadQuotes && last.cells.length === 1 && last.cells[0].trim() === '') {
      records.pop()
    } else {
      break
    }
  }

  return records
}

function buildCsvDataset(records                   , limit        )                {
  if (records.length === 0) {
    return { format: 'csv', columns: [], rows: [], truncated: false }
  }

  const headerRow = records[0].cells
  const colDefs                                  = []
  const seenCols = new Set        ()
  for (let c = 0; c < headerRow.length; c++) {
    const name = headerRow[c].trim()
    if (!isSafeKey(name) || seenCols.has(name)) continue
    seenCols.add(name)
    colDefs.push({ idx: c, name })
  }

  const dataRecords = records
    .slice(1)
    .filter((rec) => rec.hadQuotes || !(rec.cells.length === 1 && rec.cells[0].trim() === ''))

  const truncated = dataRecords.length > limit
  const sliced = dataRecords.slice(0, limit)
  const columns = colDefs.map((d) => d.name)
  const rows                           = sliced.map((rec) => {
    const out                         = {}
    for (const col of colDefs) {
      out[col.name] = rec.cells[col.idx] ?? ''
    }
    return out
  })

  return { format: 'csv', columns, rows, truncated }
}

function parseJsonDataset(trimmed        , limit        )                {
  let parsed         
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Invalid JSON dataset: ${msg}`, { cause: err })
  }

  let rawRows           
  if (Array.isArray(parsed)) {
    rawRows = parsed
  } else if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed                           ).rows)
  ) {
    rawRows = (parsed                           ).rows             
  } else {
    throw new Error('JSON dataset must be an array of objects or an object with a "rows" array.')
  }

  const truncated = rawRows.length > limit
  const sliced = rawRows.slice(0, limit)

  const columns           = []
  const seenCols = new Set        ()
  const normalizedItems                           = []

  for (const item of sliced) {
    const map                         = {}
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      for (const [rawKey, val] of Object.entries(item                           )) {
        const key = rawKey.trim()
        if (!isSafeKey(key)) continue
        if (!seenCols.has(key)) {
          seenCols.add(key)
          columns.push(key)
        }
        map[key] = toCellString(val)
      }
    } else if (item !== null && item !== undefined) {
      if (!seenCols.has('value')) {
        seenCols.add('value')
        columns.push('value')
      }
      map.value = toCellString(item)
    }
    normalizedItems.push(map)
  }

  // Ensure uniform columns across all rows using safe plain objects
  const rows                           = normalizedItems.map((item) => {
    const out                         = {}
    for (const col of columns) {
      out[col] = Object.prototype.hasOwnProperty.call(item, col) ? item[col] : ''
    }
    return out
  })

  return { format: 'json', columns, rows, truncated }
}

/**
 * Parses CSV (RFC 4180: UTF-8 BOM, quoted commas, `""` escapes, embedded newlines,
 * trailing blank lines) or JSON (`[...]` / `{ rows: [...] }`) datasets for data-driven runs.
 * Blocks prototype-polluting keys and enforces a hard `maxRows` cap of 500.
 */
export function parseDatasetText(text        , maxRows = HARD_MAX_ROWS)                {
  const limit = clampMaxRows(maxRows)
  const safeText = typeof text === 'string' ? text : String(text ?? '')
  const noBom = safeText.replace(/^\uFEFF+/, '')
  const trimmed = noBom.trim()
  if (!trimmed) {
    return { format: 'csv', columns: [], rows: [], truncated: false }
  }

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return parseJsonDataset(trimmed, limit)
    } catch (jsonErr) {
      const firstLine = noBom.replace(/\r\n|\r/g, '\n').split('\n')[0] || ''
      const firstTrim = firstLine.trim()
      const looksLikeBrokenJsonContainer = firstTrim === '[' || firstTrim === '{'
      if (!looksLikeBrokenJsonContainer) {
        const csvRecords = parseRfc4180Csv(noBom)
        if (csvRecords.length >= 2) {
          return buildCsvDataset(csvRecords, limit)
        }
      }
      throw jsonErr
    }
  }

  return buildCsvDataset(parseRfc4180Csv(noBom), limit)
}

// ---------------------------------------------------------------------------
// Request Dependency Graph & Upstream Chain Resolver
// ---------------------------------------------------------------------------

/**
 * Strips JavaScript `//` and `/* ... *\/` comments while keeping string literals intact
 * so commented-out `env.set(...)` / `env.get(...)` calls are not misidentified.
 */
function stripJsComments(source        )         {
  let out = ''
  let i = 0
  let quote                         = null
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < source.length) {
        out += source[i + 1]
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < source.length && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i += 2
      out += ' '
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function extractTemplateVarsFromString(
  text                    ,
  target             ,
  depth = 0
)       {
  if (!text || depth > 8 || !text.includes('{{')) return
  let i = 0
  while (i < text.length) {
    const open = text.indexOf('{{', i)
    if (open === -1) break
    let nest = 1
    let j = open + 2
    while (j < text.length && nest > 0) {
      if (text[j] === '{' && text[j + 1] === '{') {
        nest += 1
        j += 2
      } else if (text[j] === '}' && text[j + 1] === '}') {
        nest -= 1
        j += 2
      } else {
        j += 1
      }
    }
    if (nest !== 0) break
    const inner = text.slice(open + 2, j - 2).trim()
    if (inner) {
      if (inner.startsWith('$env ')) {
        const envKey = inner.slice(5).trim()
        if (VALID_VAR_NAME_RE.test(envKey) && isSafeKey(envKey)) {
          target.add(envKey)
        }
      } else if (inner.startsWith('$hmac ') || inner.startsWith('$jwt ')) {
        const parts = inner.split(/\s+/)
        if (parts.length >= 3 && VALID_VAR_NAME_RE.test(parts[2]) && isSafeKey(parts[2])) {
          target.add(parts[2])
        }
        extractTemplateVarsFromString(inner, target, depth + 1)
      } else if (inner.startsWith('$')) {
        // Recurse into nested {{var}} inside helpers like {{$base64 {{token}}}}
        if (inner.includes('{{')) {
          extractTemplateVarsFromString(inner, target, depth + 1)
        }
      } else if (VALID_VAR_NAME_RE.test(inner) && isSafeKey(inner)) {
        target.add(inner)
      }
    }
    i = j
  }
}

function collectAuthStrings(
  auth                                              ,
  target             
)       {
  if (!auth || auth.type === 'none' || auth.type === 'inherit') return
  switch (auth.type) {
    case 'bearer':
      extractTemplateVarsFromString(auth.token, target)
      break
    case 'basic':
      extractTemplateVarsFromString(auth.username, target)
      extractTemplateVarsFromString(auth.password, target)
      break
    case 'apikey':
      extractTemplateVarsFromString(auth.key, target)
      extractTemplateVarsFromString(auth.value, target)
      break
    case 'oauth2':
      extractTemplateVarsFromString(auth.tokenUrl, target)
      extractTemplateVarsFromString(auth.authUrl, target)
      extractTemplateVarsFromString(auth.deviceAuthUrl, target)
      extractTemplateVarsFromString(auth.redirectUri, target)
      extractTemplateVarsFromString(auth.clientId, target)
      extractTemplateVarsFromString(auth.clientSecret, target)
      extractTemplateVarsFromString(auth.refreshToken, target)
      extractTemplateVarsFromString(auth.scope, target)
      extractTemplateVarsFromString(auth.audience, target)
      break
    case 'aws-sigv4':
      extractTemplateVarsFromString(auth.accessKeyId, target)
      extractTemplateVarsFromString(auth.secretAccessKey, target)
      extractTemplateVarsFromString(auth.sessionToken, target)
      extractTemplateVarsFromString(auth.region, target)
      extractTemplateVarsFromString(auth.service, target)
      break
    case 'digest':
      extractTemplateVarsFromString(auth.username, target)
      extractTemplateVarsFromString(auth.password, target)
      break
    case 'oauth1':
      extractTemplateVarsFromString(auth.consumerKey, target)
      extractTemplateVarsFromString(auth.consumerSecret, target)
      extractTemplateVarsFromString(auth.token, target)
      extractTemplateVarsFromString(auth.tokenSecret, target)
      break
  }
}

function extractScriptEnvCalls(script                    , re        , target             )       {
  if (!script || !script.trim()) return
  const cleaned = stripJsComments(script)
  re.lastIndex = 0
  let m                        
  while ((m = re.exec(cleaned)) !== null) {
    const key = m[2]?.trim()
    if (key && isSafeKey(key)) target.add(key)
  }
}

/**
 * Analyzes an `HttpDocument` to build a variable-dependency DAG across all requests:
 * detects `produces` from `# @set` captures and `env.set(...)` calls (accounting for
 * file-level `@vars`), detects `consumes` from `{{var}}` templates and `env.get`/`env.has`
 * across URL/headers/body/form/pathParams/auth/scripts, and computes topologically ordered
 * transitive `upstreamIndices` with a cycle guard.
 */
export function buildRequestDependencyGraph(doc              )                          {
  const requests = doc.requests || []
  const fileVarValues = new Map                ()
  for (const v of doc.variables || []) {
    if (v.enabled && v.key.trim() && isSafeKey(v.key.trim())) {
      fileVarValues.set(v.key.trim(), v.value)
    }
  }

  const producesPerReq                = []
  const consumesPerReq                = []
  const producersByVar = new Map                  ()

  for (let i = 0; i < requests.length; i++) {
    const req = requests[i]
    const produces = new Set        ()
    const consumes = new Set        ()

    // 1. Produces: # @set captures + env.set(...) in preScript / postScript
    for (const cap of req.captures || []) {
      const varName = cap.varName.trim()
      if (varName && isSafeKey(varName)) produces.add(varName)
    }
    extractScriptEnvCalls(req.preScript, ENV_SET_RE, produces)
    extractScriptEnvCalls(req.postScript, ENV_SET_RE, produces)

    for (const vName of produces) {
      const list = producersByVar.get(vName)
      if (list) list.push(i)
      else producersByVar.set(vName, [i])
    }

    // 2. Consumes: {{var}} across URL, headers, body, binaryFilePath, formFields, pathParams, auth, expects, scripts
    extractTemplateVarsFromString(req.url, consumes)
    for (const h of req.headers || []) {
      if (!h.enabled) continue
      extractTemplateVarsFromString(h.key, consumes)
      extractTemplateVarsFromString(h.value, consumes)
    }
    extractTemplateVarsFromString(req.body, consumes)
    extractTemplateVarsFromString(req.binaryFilePath, consumes)
    for (const f of req.formFields || []) {
      if (!f.enabled) continue
      extractTemplateVarsFromString(f.key, consumes)
      extractTemplateVarsFromString(f.value, consumes)
    }
    for (const p of req.pathParams || []) {
      if (!p.enabled) continue
      extractTemplateVarsFromString(p.value, consumes)
    }
    if (req.auth.type === 'inherit') {
      collectAuthStrings(doc.defaultAuth, consumes)
    } else {
      collectAuthStrings(req.auth, consumes)
    }
    for (const exp of req.expects || []) {
      extractTemplateVarsFromString(exp.raw, consumes)
      extractTemplateVarsFromString(exp.expected, consumes)
    }
    extractTemplateVarsFromString(req.preScript, consumes)
    extractTemplateVarsFromString(req.postScript, consumes)
    extractScriptEnvCalls(req.preScript, ENV_GET_RE, consumes)
    extractScriptEnvCalls(req.postScript, ENV_GET_RE, consumes)

    // Transitively expand file @var definitions (e.g. `@apiBase = {{host}}/v1`) with cycle guard
    const queue = Array.from(consumes)
    const expandedFileVars = new Set        ()
    while (queue.length > 0) {
      const k = queue.shift() 
      if (expandedFileVars.has(k)) continue
      expandedFileVars.add(k)
      const val = fileVarValues.get(k)
      if (!val) continue
      const inner = new Set        ()
      extractTemplateVarsFromString(val, inner)
      for (const depVar of inner) {
        if (!consumes.has(depVar)) {
          consumes.add(depVar)
          queue.push(depVar)
        }
      }
    }

    producesPerReq.push(produces)
    consumesPerReq.push(consumes)
  }

  // Compute direct upstream indices per request
  const directUpstream             = requests.map((_, i) => {
    const deps = new Set        ()
    for (const vName of consumesPerReq[i]) {
      const producers = producersByVar.get(vName)
      if (!producers || producers.length === 0) continue
      // Prefer nearest preceding producer (< i); otherwise fallback to earliest other producer
      let chosen = -1
      for (const pIdx of producers) {
        if (pIdx < i) chosen = pIdx
      }
      if (chosen === -1) {
        const other = producers.find((pIdx) => pIdx !== i)
        if (other !== undefined) chosen = other
      }
      if (chosen !== -1 && chosen !== i) {
        deps.add(chosen)
      }
    }
    return Array.from(deps).sort((a, b) => a - b)
  })

  // Compute transitive upstreamIndices in topological execution order with cycle guard
  const nodes                          = requests.map((req, targetIdx) => {
    const visited = new Set        ()
    const inStack = new Set        ([targetIdx])
    const order           = []

    const visit = (idx        )       => {
      if (visited.has(idx) || inStack.has(idx)) return
      inStack.add(idx)
      for (const dep of directUpstream[idx]) {
        if (dep !== targetIdx) {
          visit(dep)
        }
      }
      inStack.delete(idx)
      visited.add(idx)
      order.push(idx)
    }

    for (const dep of directUpstream[targetIdx]) {
      visit(dep)
    }

    return {
      index: targetIdx,
      id: req.id,
      name: req.name,
      method: req.method,
      produces: Array.from(producesPerReq[targetIdx]),
      consumes: Array.from(consumesPerReq[targetIdx]),
      upstreamIndices: order
    }
  })

  return nodes
}

/**
 * Returns topologically ordered prerequisite request indices ending with `targetIdx`
 * for 1-click "Run Upstream Chain".
 */
export function getUpstreamChainIndices(doc              , targetIdx        )           {
  const requests = doc.requests || []
  if (
    typeof targetIdx !== 'number' ||
    !Number.isInteger(targetIdx) ||
    targetIdx < 0 ||
    targetIdx >= requests.length
  ) {
    return []
  }
  const graph = buildRequestDependencyGraph(doc)
  return [...graph[targetIdx].upstreamIndices, targetIdx]
}

// ---------------------------------------------------------------------------
// Suite Run Report Exporters (JUnit XML, Markdown, Self-Contained Safe HTML)
// ---------------------------------------------------------------------------

function scrubInline(text        )         {
  if (!text) return ''
  return redactInlineUrlsAndSecrets(text)
}

function scrubUrlSafe(url        )         {
  if (!url) return ''
  return redactTextSecrets(redactUrl(url))
}

function stripLoneSurrogates(s        )         {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1]
        i += 1
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // drop unpaired low surrogate
    } else {
      out += s[i]
    }
  }
  return out
}

function escapeXml(str        )         {
  return stripLoneSurrogates(str)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapeHtml(str        )         {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeMarkdownCell(str        )         {
  return str
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
}

function formatSeconds(ms        )         {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0
  return (safeMs / 1000).toFixed(3)
}

function formatMs(ms        )         {
  const safeMs = Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : 0
  return `${safeMs}ms`
}

function formatRowTag(item               )         {
  if (item.rowIndex === undefined) return ''
  const label = item.rowLabel ? ` (${scrubInline(item.rowLabel)})` : ''
  return `[Row ${item.rowIndex + 1}${label}] `
}

/**
 * Generates a strict, secret-redacted JUnit XML test report compatible with CI runners.
 */
export function generateJunitXmlReport(run                )         {
  const safeTitle = scrubInline(run.title || 'API Studio Suite Run')
  const items = run.items || []
  const total = Number.isFinite(run.total) ? run.total : items.length
  const failed = Number.isFinite(run.failed)
    ? run.failed
    : items.filter((it) => !it.passed).length
  const totalTimeSec = formatSeconds(run.durationMs)
  const startedAt = run.startedAt || new Date().toISOString()

  const lines           = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${escapeXml(safeTitle)}" tests="${total}" failures="${failed}" time="${totalTimeSec}">`,
    `  <testsuite name="${escapeXml(safeTitle)}" tests="${total}" failures="${failed}" errors="0" timestamp="${escapeXml(startedAt)}" time="${totalTimeSec}">`
  ]

  for (const item of items) {
    const safeMethod = (item.method || 'GET').toUpperCase()
    const safeUrl = scrubUrlSafe(item.url || '')
    const safeName = `${formatRowTag(item)}${scrubInline(item.requestName || 'Request')} (${safeMethod} ${safeUrl})`
    const timeSec = formatSeconds(item.latencyMs)

    if (item.passed) {
      lines.push(
        `    <testcase classname="${escapeXml(safeTitle)}" name="${escapeXml(safeName)}" time="${timeSec}" />`
      )
    } else {
      const failLines           = []
      if (item.error) {
        failLines.push(`Error: ${scrubInline(item.error)}`)
      }
      for (const a of item.assertions || []) {
        if (!a.passed) {
          const msg = a.message ? ` — ${scrubInline(a.message)}` : ''
          failLines.push(`Assertion failed: ${scrubInline(a.raw)}${msg}`)
        }
      }
      if (failLines.length === 0) {
        failLines.push(`HTTP ${item.status || 0} request failed`)
      }
      const summaryMsg = failLines[0]
      lines.push(
        `    <testcase classname="${escapeXml(safeTitle)}" name="${escapeXml(safeName)}" time="${timeSec}">`
      )
      lines.push(
        `      <failure message="${escapeXml(summaryMsg)}" type="${item.error ? 'RequestError' : 'AssertionError'}">${escapeXml(failLines.join('\n'))}</failure>`
      )
      lines.push('    </testcase>')
    }
  }

  lines.push('  </testsuite>')
  lines.push('</testsuites>')
  return lines.join('\n') + '\n'
}

/**
 * Generates a secret-redacted Markdown summary report suitable for PR comments or docs.
 */
export function generateMarkdownRunReport(run                )         {
  const safeTitle = scrubInline(run.title || 'API Studio Suite Run')
  const items = run.items || []
  const total = Number.isFinite(run.total) ? run.total : items.length
  const passed = Number.isFinite(run.passed)
    ? run.passed
    : items.filter((it) => it.passed).length
  const failed = Number.isFinite(run.failed) ? run.failed : total - passed
  const passRate = total > 0 ? Math.round((passed / total) * 100) : 100
  const hasRows = items.some((it) => it.rowIndex !== undefined)

  const lines           = [
    `# ${safeTitle}`,
    '',
    `- **Started:** \`${run.startedAt || new Date().toISOString()}\``,
    `- **Duration:** \`${formatMs(run.durationMs)}\``,
    `- **Result:** **${passed}/${total} passed** (${passRate}%)${failed > 0 ? ` — ${failed} failed` : ''}`,
    ''
  ]

  if (hasRows) {
    lines.push('| # | Row | Status | Method | Request | URL | HTTP | Latency | Assertions |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  } else {
    lines.push('| # | Status | Method | Request | URL | HTTP | Latency | Assertions |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
  }

  items.forEach((item, idx) => {
    const safeMethod = escapeMarkdownCell((item.method || 'GET').toUpperCase())
    const safeName = escapeMarkdownCell(scrubInline(item.requestName || 'Request'))
    const safeUrl = escapeMarkdownCell(scrubUrlSafe(item.url || ''))
    const statusBadge = item.passed ? 'PASS' : 'FAIL'
    const asserts = item.assertions || []
    const passedAsserts = asserts.filter((a) => a.passed).length
    const assertSummary =
      asserts.length > 0 ? `${passedAsserts}/${asserts.length}` : item.error ? 'Error' : '-'
    const httpCol = item.status ? String(item.status) : 'ERR'
    if (hasRows) {
      const rowCell =
        item.rowIndex !== undefined
          ? escapeMarkdownCell(
              item.rowLabel ? `#${item.rowIndex + 1} ${scrubInline(item.rowLabel)}` : `#${item.rowIndex + 1}`
            )
          : '-'
      lines.push(
        `| ${idx + 1} | ${rowCell} | ${statusBadge} | \`${safeMethod}\` | ${safeName} | \`${safeUrl}\` | ${httpCol} | ${formatMs(item.latencyMs)} | ${assertSummary} |`
      )
    } else {
      lines.push(
        `| ${idx + 1} | ${statusBadge} | \`${safeMethod}\` | ${safeName} | \`${safeUrl}\` | ${httpCol} | ${formatMs(item.latencyMs)} | ${assertSummary} |`
      )
    }
  })

  const failedItems = items.filter((it) => !it.passed)
  if (failedItems.length > 0) {
    lines.push('', '## Failures', '')
    for (const item of failedItems) {
      const safeName = `${formatRowTag(item)}${scrubInline(item.requestName || 'Request')}`
      const safeUrl = scrubUrlSafe(item.url || '')
      lines.push(`### ${safeName} (\`${(item.method || 'GET').toUpperCase()} ${safeUrl}\`)`)
      if (item.error) {
        lines.push(`- **Error:** ${scrubInline(item.error)}`)
      }
      for (const a of item.assertions || []) {
        if (!a.passed) {
          const detail = a.message ? ` — ${scrubInline(a.message)}` : ''
          lines.push(`- **FAIL:** \`${scrubInline(a.raw)}\`${detail}`)
        }
      }
      lines.push('')
    }
  }

  return lines.join('\n') + '\n'
}

/**
 * Generates a self-contained, zero-`<script>`, strictly HTML-escaped and secret-redacted
 * HTML report with a restrictive CSP meta tag.
 */
export function generateHtmlRunReport(run                )         {
  const safeTitle = escapeHtml(scrubInline(run.title || 'API Studio Suite Run'))
  const safeStarted = escapeHtml(run.startedAt || new Date().toISOString())
  const items = run.items || []
  const total = Number.isFinite(run.total) ? run.total : items.length
  const passed = Number.isFinite(run.passed)
    ? run.passed
    : items.filter((it) => it.passed).length
  const failed = Number.isFinite(run.failed) ? run.failed : total - passed
  const passRate = total > 0 ? Math.round((passed / total) * 100) : 100
  const hasRows = items.some((it) => it.rowIndex !== undefined)

  const rowsHtml = items
    .map((item, idx) => {
      const safeMethod = escapeHtml((item.method || 'GET').toUpperCase())
      const safeName = escapeHtml(scrubInline(item.requestName || 'Request'))
      const safeUrl = escapeHtml(scrubUrlSafe(item.url || ''))
      const statusClass = item.passed ? 'badge-pass' : 'badge-fail'
      const statusText = item.passed ? 'PASS' : 'FAIL'
      const httpText = item.status ? String(item.status) : 'ERR'
      const asserts = item.assertions || []
      const passedCount = asserts.filter((a) => a.passed).length

      const detailParts           = []
      if (item.error) {
        detailParts.push(
          `<div class="detail-err"><strong>Error:</strong> ${escapeHtml(scrubInline(item.error))}</div>`
        )
      }
      if (asserts.length > 0) {
        const listItems = asserts
          .map((a) => {
            const cls = a.passed ? 'assert-pass' : 'assert-fail'
            const label = a.passed ? 'PASS' : 'FAIL'
            const msg = a.message ? ` — ${escapeHtml(scrubInline(a.message))}` : ''
            return `<li class="${cls}"><strong>[${label}]</strong> <code>${escapeHtml(scrubInline(a.raw))}</code>${msg}</li>`
          })
          .join('')
        detailParts.push(`<ul class="assert-list">${listItems}</ul>`)
      }

      const assertCell =
        detailParts.length > 0
          ? `<details${item.passed ? '' : ' open'}><summary>${asserts.length > 0 ? `${passedCount}/${asserts.length}` : 'Error'}</summary>${detailParts.join('')}</details>`
          : '<span class="muted">-</span>'

      const rowColHtml = hasRows
        ? `<td>${
            item.rowIndex !== undefined
              ? escapeHtml(
                  item.rowLabel
                    ? `#${item.rowIndex + 1} ${scrubInline(item.rowLabel)}`
                    : `#${item.rowIndex + 1}`
                )
              : '-'
          }</td>`
        : ''

      return [
        `<tr class="${item.passed ? 'row-pass' : 'row-fail'}">`,
        `  <td class="num">${idx + 1}</td>`,
        rowColHtml ? `  ${rowColHtml}` : '',
        `  <td><span class="badge ${statusClass}">${statusText}</span></td>`,
        `  <td><code class="method">${safeMethod}</code></td>`,
        `  <td>${safeName}</td>`,
        `  <td class="url"><code>${safeUrl}</code></td>`,
        `  <td class="num">${escapeHtml(httpText)}</td>`,
        `  <td class="num">${escapeHtml(formatMs(item.latencyMs))}</td>`,
        `  <td>${assertCell}</td>`,
        '</tr>'
      ]
        .filter(Boolean)
        .join('\n')
    })
    .join('\n')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';">
<title>${safeTitle}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #0f1117;
    --surface: #171a23;
    --border: #2a2f3d;
    --text: #e6e9f2;
    --muted: #9aa3b8;
    --pass: #22c55e;
    --fail: #ef4444;
    --accent: #60a5fa;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --pass: #15803d;
      --fail: #b91c1c;
      --accent: #2563eb;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; font: 14px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); }
  header { margin-bottom: 20px; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  .meta { color: var(--muted); font-size: 13px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; margin: 16px 0 22px; }
  .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
  .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi-value { font-size: 22px; font-weight: 700; margin-top: 4px; }
  .kpi-pass { color: var(--pass); }
  .kpi-fail { color: var(--fail); }
  table { width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
  th, td { padding: 9px 11px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  tr:last-child td { border-bottom: none; }
  .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .url { max-width: 360px; overflow-wrap: anywhere; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  .method { font-weight: 700; color: var(--accent); }
  .badge { display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .badge-pass { background: rgba(34, 197, 94, 0.16); color: var(--pass); }
  .badge-fail { background: rgba(239, 68, 68, 0.16); color: var(--fail); }
  .muted { color: var(--muted); }
  .detail-err { color: var(--fail); margin-top: 6px; font-size: 12px; }
  .assert-list { margin: 6px 0 0; padding-left: 18px; font-size: 12px; }
  .assert-pass { color: var(--pass); }
  .assert-fail { color: var(--fail); }
  summary { cursor: pointer; font-size: 12px; }
</style>
</head>
<body>
  <header>
    <h1>${safeTitle}</h1>
    <div class="meta">Started: <code>${safeStarted}</code> &middot; Duration: <code>${escapeHtml(formatMs(run.durationMs))}</code></div>
  </header>
  <section class="kpis">
    <div class="kpi"><div class="kpi-label">Total</div><div class="kpi-value">${total}</div></div>
    <div class="kpi"><div class="kpi-label">Passed</div><div class="kpi-value kpi-pass">${passed}</div></div>
    <div class="kpi"><div class="kpi-label">Failed</div><div class="kpi-value ${failed > 0 ? 'kpi-fail' : ''}">${failed}</div></div>
    <div class="kpi"><div class="kpi-label">Pass Rate</div><div class="kpi-value">${passRate}%</div></div>
    <div class="kpi"><div class="kpi-label">Duration</div><div class="kpi-value">${escapeHtml(formatMs(run.durationMs))}</div></div>
  </section>
  <table>
    <thead>
      <tr>
        <th>#</th>
        ${hasRows ? '<th>Row</th>' : ''}
        <th>Status</th>
        <th>Method</th>
        <th>Request</th>
        <th>URL</th>
        <th>HTTP</th>
        <th>Latency</th>
        <th>Assertions</th>
      </tr>
    </thead>
    <tbody>
${rowsHtml}
    </tbody>
  </table>
</body>
</html>
`
}
