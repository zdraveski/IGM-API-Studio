// Generated from src/shared/codegen.ts by scripts/build-pages-bundle.mjs (zero-dep browser ESM)
import {
  appendQueryParamSafe,
  applyPathParams,
  buildEffectiveHeaders,
                      
  resolveEffectiveAuth,
  resolveTemplate,
  toCurlCommand
} from './http-parser.js'
import {
  redactBody,
  redactHeaders,
  redactInlineUrlsAndSecrets,
  redactUrl,
  SENSITIVE_JSON_KEY_RE,
  SENSITIVE_PARAM_RE
} from './redaction.js'
                                                                                   

export const CODEGEN_TARGETS                                                  = [
  { id: 'curl', label: 'cURL' },
  { id: 'fetch', label: 'JavaScript (fetch)' },
  { id: 'node', label: 'Node.js (fetch)' },
  { id: 'axios', label: 'JavaScript (Axios)' },
  { id: 'python', label: 'Python (requests)' },
  { id: 'python-httpx', label: 'Python (httpx)' },
  { id: 'go', label: 'Go (net/http)' },
  { id: 'rust', label: 'Rust (reqwest)' },
  { id: 'php', label: 'PHP (cURL)' },
  { id: 'ruby', label: 'Ruby (Net::HTTP)' },
  { id: 'csharp', label: 'C# (HttpClient)' },
  { id: 'java', label: 'Java (HttpClient)' },
  { id: 'httpie', label: 'HTTPie' },
  { id: 'powershell', label: 'PowerShell' }
]

function escSingle(s        )         {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function escDouble(s        )         {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function escShellSingle(s        )         {
  return s.replace(/'/g, "'\\''")
}

function sanitizeLineComment(s        )         {
  return s.replace(/[\r\n\u2028\u2029]+/g, ' ')
}

function phpStringLiteral(s        )         {
  if (/[\r\n\t\u2028\u2029]/.test(s)) {
    const escaped = s
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\$/g, '\\$')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t')
      .replace(/\u2028/g, '\\u{2028}')
      .replace(/\u2029/g, '\\u{2029}')
    return `"${escaped}"`
  }
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function rubyDoubleQuoted(s        )         {
  let out = '"'
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    const code = s.charCodeAt(i)
    if (ch === '\\') out += '\\\\'
    else if (ch === '"') out += '\\"'
    else if (ch === '#' && (s[i + 1] === '{' || s[i + 1] === '$' || s[i + 1] === '@')) {
      out += '\\#'
    } else if (ch === '\r') out += '\\r'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\t') out += '\\t'
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u{${code.toString(16).padStart(4, '0')}}`
    } else {
      out += ch
    }
  }
  return out + '"'
}

function rubyStringLiteral(s        )         {
  if (/[\r\n\t\x00-\x1f\x7f]/.test(s)) {
    return rubyDoubleQuoted(s)
  }
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function rustStringLiteral(s        )         {
  let out = '"'
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    const code = s.charCodeAt(i)
    if (ch === '\\') out += '\\\\'
    else if (ch === '"') out += '\\"'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (code < 0x20 || code === 0x7f) {
      out += `\\u{${code.toString(16).padStart(4, '0')}}`
    } else {
      out += ch
    }
  }
  return out + '"'
}

function escPsSingle(s        )         {
  return s.replace(/['\u2018\u2019\u201A\u201B]/g, (q) => q + q)
}

function toPythonLiteral(val         , indent = 0)         {
  const pad = '  '.repeat(indent)
  const childPad = '  '.repeat(indent + 1)
  if (val === null || val === undefined) return 'None'
  if (typeof val === 'boolean') return val ? 'True' : 'False'
  if (typeof val === 'number') return String(val)
  if (typeof val === 'string') return JSON.stringify(val)
  if (Array.isArray(val)) {
    if (val.length === 0) return '[]'
    const items = val.map((item) => `${childPad}${toPythonLiteral(item, indent + 1)}`)
    return `[\n${items.join(',\n')}\n${pad}]`
  }
  const entries = Object.entries(val                           )
  if (entries.length === 0) return '{}'
  const pairs = entries.map(
    ([k, v]) => `${childPad}${JSON.stringify(k)}: ${toPythonLiteral(v, indent + 1)}`
  )
  return `{\n${pairs.join(',\n')}\n${pad}}`
}

function baseFileName(p        )         {
  return p.replace(/^@/, '').split(/[\\/]/).pop() || 'file.bin'
}

export function generateCodeSnippet(
  target               ,
  request                  ,
  variables                         = {},
  defaultAuth                      ,
  options                 
)         {
  if (target === 'curl') {
    return toCurlCommand(request, variables, defaultAuth, options)
  }

  const maskSecrets = Boolean(options?.maskSecrets)
  const effectiveAuth = resolveEffectiveAuth(request.auth, defaultAuth)
  let url = resolveTemplate(
    applyPathParams(request.url.trim(), request.pathParams, variables),
    variables
  )
  if (!/^https?:\/\//i.test(url) && !/^\{\{/.test(url)) url = `http://${url}`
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

  let headers = buildEffectiveHeaders(request, variables, undefined, defaultAuth)
  if (maskSecrets) {
    headers = redactHeaders(headers)
  }
  const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
  if (!hasAuthHeader) {
    if (effectiveAuth.type === 'oauth2') {
      headers['Authorization'] = 'Bearer <OAUTH2_ACCESS_TOKEN>'
    } else if (effectiveAuth.type === 'aws-sigv4') {
      headers['Authorization'] = 'AWS4-HMAC-SHA256 <SIGNED_AT_RUNTIME>'
    } else if (effectiveAuth.type === 'digest') {
      headers['Authorization'] = 'Digest <CHALLENGE_RESPONSE>'
    } else if (effectiveAuth.type === 'oauth1') {
      headers['Authorization'] = 'OAuth <SIGNED_AT_RUNTIME>'
    }
  }

  const canHaveBody = !['GET', 'HEAD'].includes(request.method)
  const activeFields = (request.formFields || [])
    .filter((f) => f.enabled && f.key.trim())
    .map((f) => {
      const key = resolveTemplate(f.key.trim(), variables)
      const rawVal = resolveTemplate(f.value, variables)
      let value = rawVal
      if (maskSecrets && f.kind !== 'file') {
        if (SENSITIVE_PARAM_RE.test(key) || SENSITIVE_JSON_KEY_RE.test(key)) {
          value = '[REDACTED]'
        } else {
          value = redactInlineUrlsAndSecrets(rawVal)
        }
      }
      return { key, value, kind: f.kind }
    })

  const isBinary =
    canHaveBody && request.bodyKind === 'binary' && Boolean(request.binaryFilePath?.trim())
  const binaryPath = isBinary ? resolveTemplate(request.binaryFilePath .trim(), variables) : ''
  const isForm = canHaveBody && request.bodyKind === 'form' && activeFields.length > 0
  const isMultipart = canHaveBody && request.bodyKind === 'multipart' && activeFields.length > 0

  if (isMultipart) {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'content-type') delete headers[k]
    }
  } else if (isForm) {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'content-type') delete headers[k]
    }
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
  }

  const rawResolvedBody = isForm
    ? activeFields
        .map((f) => `${encodeURIComponent(f.key)}=${encodeURIComponent(f.value)}`)
        .join('&')
    : isBinary
      ? ''
      : resolveTemplate(request.body || '', variables)
  const body =
    !isForm && !isMultipart && !isBinary && maskSecrets && rawResolvedBody.trim().length > 0
      ? redactBody(rawResolvedBody, 128_000)
      : rawResolvedBody
  const hasRawBody = !isForm && !isMultipart && !isBinary && body.trim().length > 0 && canHaveBody

  let parsedJsonBody          = undefined
  let isJsonBody = false
  if (hasRawBody) {
    try {
      parsedJsonBody = JSON.parse(body)
      isJsonBody = true
    } catch {
      isJsonBody = false
    }
  }

  const headerEntries = Object.entries(headers)
  const contentTypeVal =
    headerEntries.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ||
    (isBinary ? 'application/octet-stream' : isJsonBody ? 'application/json' : 'text/plain')

  // --- 1. Browser JavaScript (fetch) ---
  if (target === 'fetch') {
    const lines           = []
    if (isMultipart) {
      lines.push(`const form = new FormData()`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(`// Attach file: ${sanitizeLineComment(p)}`)
          lines.push(
            `form.append('${escSingle(f.key)}', new Blob([]), '${escSingle(baseFileName(p))}')`
          )
        } else {
          lines.push(`form.append('${escSingle(f.key)}', '${escSingle(f.value)}')`)
        }
      }
      lines.push('')
    } else if (isForm) {
      lines.push(`const form = new URLSearchParams()`)
      for (const f of activeFields) {
        lines.push(`form.append('${escSingle(f.key)}', '${escSingle(f.value)}')`)
      }
      lines.push('')
    } else if (isBinary) {
      lines.push(`// Load binary file: ${sanitizeLineComment(binaryPath)}`)
      lines.push(`const payload = new Blob([])`)
      lines.push('')
    }
    lines.push(
      `const response = await fetch('${escSingle(url)}', {`,
      `  method: '${request.method}',`
    )
    if (headerEntries.length > 0) {
      lines.push(`  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, '\n  ')},`)
    }
    if (isMultipart || isForm) {
      lines.push(`  body: form,`)
    } else if (isBinary) {
      lines.push(`  body: payload,`)
    } else if (hasRawBody) {
      lines.push(
        isJsonBody
          ? `  body: JSON.stringify(${body.trim().replace(/\n/g, '\n  ')}),`
          : `  body: ${JSON.stringify(body)},`
      )
    }
    lines.push(`})`, `const data = await response.text()`, `console.log(response.status, data)`)
    return lines.join('\n')
  }

  // --- 2. Node.js (native fetch + node:fs) ---
  if (target === 'node') {
    const needsFs = isBinary || (isMultipart && activeFields.some((f) => f.kind === 'file'))
    const lines           = []
    if (needsFs) {
      lines.push(`import { readFileSync } from '${'node'}:fs'`, ``)
    }
    if (isMultipart) {
      lines.push(`const form = new FormData()`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(
            `form.append('${escSingle(f.key)}', new Blob([readFileSync('${escSingle(p)}')]), '${escSingle(baseFileName(p))}')`
          )
        } else {
          lines.push(`form.append('${escSingle(f.key)}', '${escSingle(f.value)}')`)
        }
      }
      lines.push('')
    } else if (isForm) {
      lines.push(`const form = new URLSearchParams()`)
      for (const f of activeFields) {
        lines.push(`form.append('${escSingle(f.key)}', '${escSingle(f.value)}')`)
      }
      lines.push('')
    } else if (isBinary) {
      lines.push(`const body = readFileSync('${escSingle(binaryPath)}')`, ``)
    }
    lines.push(
      `const res = await fetch('${escSingle(url)}', {`,
      `  method: '${request.method}',`
    )
    if (headerEntries.length > 0) {
      lines.push(`  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, '\n  ')},`)
    }
    if (isMultipart || isForm) {
      lines.push(`  body: form,`)
    } else if (isBinary) {
      lines.push(`  body,`)
    } else if (hasRawBody) {
      lines.push(
        isJsonBody
          ? `  body: JSON.stringify(${body.trim().replace(/\n/g, '\n  ')}),`
          : `  body: ${JSON.stringify(body)},`
      )
    }
    lines.push(
      `})`,
      `const text = await res.text()`,
      `console.log(res.status, text)`
    )
    return lines.join('\n')
  }

  // --- 3. JavaScript (Axios) ---
  if (target === 'axios') {
    const lines = [`import axios from 'axios'`, ``]
    if (isMultipart) {
      lines.push(`const form = new FormData()`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(
            `form.append('${escSingle(f.key)}', new Blob([]), '${escSingle(baseFileName(p))}') // ${sanitizeLineComment(p)}`
          )
        } else {
          lines.push(`form.append('${escSingle(f.key)}', '${escSingle(f.value)}')`)
        }
      }
      lines.push('')
    } else if (isForm) {
      lines.push(`const form = new URLSearchParams()`)
      for (const f of activeFields) {
        lines.push(`form.append('${escSingle(f.key)}', '${escSingle(f.value)}')`)
      }
      lines.push('')
    }
    lines.push(
      `const { status, data } = await axios({`,
      `  method: '${request.method.toLowerCase()}',`,
      `  url: '${escSingle(url)}',`
    )
    if (headerEntries.length > 0) {
      lines.push(`  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, '\n  ')},`)
    }
    if (isMultipart || isForm) {
      lines.push(`  data: form,`)
    } else if (isBinary) {
      lines.push(`  data: new Uint8Array(), // read binary from ${sanitizeLineComment(binaryPath)}`)
    } else if (hasRawBody) {
      lines.push(
        isJsonBody
          ? `  data: ${JSON.stringify(parsedJsonBody, null, 2).replace(/\n/g, '\n  ')},`
          : `  data: ${JSON.stringify(body)},`
      )
    }
    lines.push(`})`, `console.log(status, data)`)
    return lines.join('\n')
  }

  // --- 4. Python (requests) & 5. Python (httpx) ---
  if (target === 'python' || target === 'python-httpx') {
    const lib = target === 'python-httpx' ? 'httpx' : 'requests'
    const lines = [`import ${lib}`, ``]
    if (headerEntries.length > 0) {
      lines.push(`headers = ${toPythonLiteral(headers)}`)
    }
    const args = [`"${escDouble(url)}"`]
    if (headerEntries.length > 0) args.push('headers=headers')

    let hasBodyKwarg = false
    if (isMultipart) {
      const textFields = activeFields.filter((f) => f.kind !== 'file')
      const fileFields = activeFields.filter((f) => f.kind === 'file')
      if (textFields.length > 0) {
        const pairs = textFields.map(
          (f) => `  (${JSON.stringify(f.key)}, ${JSON.stringify(f.value)})`
        )
        lines.push(`data = [\n${pairs.join(',\n')}\n]`)
        args.push('data=data')
        hasBodyKwarg = true
      }
      if (fileFields.length > 0) {
        const fPairs = fileFields.map(
          (f) =>
            `  (${JSON.stringify(f.key)}, open(${JSON.stringify(f.value.replace(/^@/, ''))}, "rb"))`
        )
        lines.push(`files = [\n${fPairs.join(',\n')}\n]`)
        args.push('files=files')
        hasBodyKwarg = true
      }
    } else if (isForm) {
      const pairs = activeFields.map(
        (f) => `  (${JSON.stringify(f.key)}, ${JSON.stringify(f.value)})`
      )
      lines.push(`data = [\n${pairs.join(',\n')}\n]`)
      args.push('data=data')
      hasBodyKwarg = true
    } else if (isBinary) {
      lines.push(`with open(${JSON.stringify(binaryPath)}, "rb") as f:`)
      lines.push(`  payload = f.read()`)
      args.push(lib === 'httpx' ? 'content=payload' : 'data=payload')
      hasBodyKwarg = true
    } else if (hasRawBody) {
      lines.push(
        isJsonBody
          ? `payload = ${toPythonLiteral(parsedJsonBody)}`
          : `payload = ${JSON.stringify(body)}`
      )
      args.push(isJsonBody ? 'json=payload' : lib === 'httpx' ? 'content=payload' : 'data=payload')
      hasBodyKwarg = true
    }
    const callExpr =
      lib === 'httpx' && request.method === 'DELETE' && hasBodyKwarg
        ? `httpx.request("DELETE", ${args.join(', ')}, timeout=30)`
        : `${lib}.${request.method.toLowerCase()}(${args.join(', ')}, timeout=30)`
    lines.push(`res = ${callExpr}`, `print(res.status_code, res.text)`)
    return lines.join('\n')
  }

  // --- 6. Go (net/http) ---
  if (target === 'go') {
    const hasMultipartFiles = isMultipart && activeFields.some((f) => f.kind === 'file')
    const imports = ['"fmt"', '"io"', '"net/http"']
    if (isMultipart) {
      imports.push('"bytes"', '"mime/multipart"')
      if (hasMultipartFiles) imports.push('"os"')
    } else if (isBinary) {
      imports.push('"bytes"', '"os"')
    } else if (isForm) {
      imports.push('"net/url"', '"strings"')
    } else if (hasRawBody) {
      imports.push('"strings"')
    }

    const lines = [
      `package main`,
      ``,
      `import (`,
      ...imports.sort().map((i) => `\t${i}`),
      `)`,
      ``,
      `func main() {`
    ]
    if (isMultipart) {
      lines.push(`\tvar buf bytes.Buffer`, `\tw := multipart.NewWriter(&buf)`)
      let fileIdx = 0
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          const fVar = `f${fileIdx}`
          const pwVar = `pw${fileIdx}`
          fileIdx += 1
          lines.push(
            `\t${fVar}, err := os.Open("${escDouble(p)}")`,
            `\tif err != nil { panic(err) }`,
            `\tdefer ${fVar}.Close()`,
            `\t${pwVar}, err := w.CreateFormFile("${escDouble(f.key)}", "${escDouble(baseFileName(p))}")`,
            `\tif err != nil { panic(err) }`,
            `\t_, _ = io.Copy(${pwVar}, ${fVar})`
          )
        } else {
          lines.push(`\t_ = w.WriteField("${escDouble(f.key)}", "${escDouble(f.value)}")`)
        }
      }
      lines.push(
        `\tw.Close()`,
        `\treq, err := http.NewRequest("${request.method}", "${escDouble(url)}", &buf)`
      )
    } else if (isBinary) {
      lines.push(
        `\traw, err := os.ReadFile("${escDouble(binaryPath)}")`,
        `\tif err != nil { panic(err) }`,
        `\treq, err := http.NewRequest("${request.method}", "${escDouble(url)}", bytes.NewReader(raw))`
      )
    } else if (isForm) {
      lines.push(`\tform := url.Values{}`)
      for (const f of activeFields) {
        lines.push(`\tform.Add("${escDouble(f.key)}", "${escDouble(f.value)}")`)
      }
      lines.push(
        `\treq, err := http.NewRequest("${request.method}", "${escDouble(url)}", strings.NewReader(form.Encode()))`
      )
    } else if (hasRawBody) {
      lines.push(`\tbody := strings.NewReader(${JSON.stringify(body)})`)
      lines.push(`\treq, err := http.NewRequest("${request.method}", "${escDouble(url)}", body)`)
    } else {
      lines.push(`\treq, err := http.NewRequest("${request.method}", "${escDouble(url)}", nil)`)
    }
    lines.push(`\tif err != nil { panic(err) }`)
    if (isMultipart) {
      lines.push(`\treq.Header.Set("Content-Type", w.FormDataContentType())`)
    }
    for (const [k, v] of headerEntries) {
      lines.push(`\treq.Header.Set("${escDouble(k)}", "${escDouble(v)}")`)
    }
    lines.push(
      `\tres, err := http.DefaultClient.Do(req)`,
      `\tif err != nil { panic(err) }`,
      `\tdefer res.Body.Close()`,
      `\tdata, _ := io.ReadAll(res.Body)`,
      `\tfmt.Println(res.StatusCode, string(data))`,
      `}`
    )
    return lines.join('\n')
  }

  // --- 7. Rust (reqwest) ---
  if (target === 'rust') {
    const lines = [
      `use reqwest::Client;`,
      `use std::error::Error;`,
      ``,
      `#[tokio::main]`,
      `async fn main() -> Result<(), Box<dyn Error>> {`,
      `    let client = Client::new();`
    ]
    if (isMultipart) {
      lines.push(`    let mut form = reqwest::multipart::Form::new();`)
      let fileIdx = 0
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          const bVar = `bytes_${fileIdx++}`
          lines.push(
            `    let ${bVar} = std::fs::read(${rustStringLiteral(p)})?;`,
            `    form = form.part(${rustStringLiteral(f.key)}, reqwest::multipart::Part::bytes(${bVar}).file_name(${rustStringLiteral(baseFileName(p))}));`
          )
        } else {
          lines.push(`    form = form.text(${rustStringLiteral(f.key)}, ${rustStringLiteral(f.value)});`)
        }
      }
    } else if (isForm) {
      const pairs = activeFields
        .map((f) => `(${rustStringLiteral(f.key)}, ${rustStringLiteral(f.value)})`)
        .join(', ')
      lines.push(`    let params = [${pairs}];`)
    } else if (isBinary) {
      lines.push(`    let body = std::fs::read(${rustStringLiteral(binaryPath)})?;`)
    }

    const methodFn = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(request.method)
      ? `.${request.method.toLowerCase()}(${rustStringLiteral(url)})`
      : `.request(reqwest::Method::from_bytes(b"${request.method}")?, ${rustStringLiteral(url)})`
    lines.push(`    let res = client${methodFn}`)
    for (const [k, v] of headerEntries) {
      lines.push(`        .header(${rustStringLiteral(k)}, ${rustStringLiteral(v)})`)
    }
    if (isMultipart) {
      lines.push(`        .multipart(form)`)
    } else if (isForm) {
      lines.push(`        .form(&params)`)
    } else if (isBinary) {
      lines.push(`        .body(body)`)
    } else if (hasRawBody) {
      lines.push(`        .body(${rustStringLiteral(body)})`)
    }
    lines.push(
      `        .send()`,
      `        .await?;`,
      `    println!("{} {}", res.status(), res.text().await?);`,
      `    Ok(())`,
      `}`
    )
    return lines.join('\n')
  }

  // --- 8. PHP (cURL) ---
  if (target === 'php') {
    const lines = [
      `<?php`,
      `$ch = curl_init(${phpStringLiteral(url)});`,
      `curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);`,
      `curl_setopt($ch, CURLOPT_CUSTOMREQUEST, '${request.method}');`
    ]
    if (headerEntries.length > 0) {
      lines.push(`curl_setopt($ch, CURLOPT_HTTPHEADER, [`)
      for (const [k, v] of headerEntries) {
        lines.push(`    ${phpStringLiteral(`${k}: ${v}`)},`)
      }
      lines.push(`]);`)
    }
    if (isMultipart) {
      lines.push(`curl_setopt($ch, CURLOPT_POSTFIELDS, [`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          lines.push(
            `    ${phpStringLiteral(f.key)} => new CURLFile(${phpStringLiteral(f.value.replace(/^@/, ''))}),`
          )
        } else {
          lines.push(`    ${phpStringLiteral(f.key)} => ${phpStringLiteral(f.value)},`)
        }
      }
      lines.push(`]);`)
    } else if (isForm) {
      lines.push(`curl_setopt($ch, CURLOPT_POSTFIELDS, http_build_query([`)
      for (const f of activeFields) {
        lines.push(`    ${phpStringLiteral(f.key)} => ${phpStringLiteral(f.value)},`)
      }
      lines.push(`]));`)
    } else if (isBinary) {
      lines.push(`curl_setopt($ch, CURLOPT_POSTFIELDS, file_get_contents(${phpStringLiteral(binaryPath)}));`)
    } else if (hasRawBody) {
      lines.push(`curl_setopt($ch, CURLOPT_POSTFIELDS, ${phpStringLiteral(body)});`)
    }
    lines.push(
      `$response = curl_exec($ch);`,
      `$status = curl_getinfo($ch, CURLINFO_HTTP_CODE);`,
      `curl_close($ch);`,
      `echo $status . "\\n" . $response . "\\n";`
    )
    return lines.join('\n')
  }

  // --- 9. Ruby (Net::HTTP) ---
  if (target === 'ruby') {
    const rubyClassMap                         = {
      GET: 'Get',
      POST: 'Post',
      PUT: 'Put',
      PATCH: 'Patch',
      DELETE: 'Delete',
      HEAD: 'Head',
      OPTIONS: 'Options'
    }
    const cls = rubyClassMap[request.method] || 'Get'
    const lines = [
      `require 'net/http'`,
      `require 'uri'`,
      ``,
      `uri = URI.parse(${rubyStringLiteral(url)})`,
      `req = Net::HTTP::${cls}.new(uri)`
    ]
    for (const [k, v] of headerEntries) {
      lines.push(`req[${rubyStringLiteral(k)}] = ${rubyStringLiteral(v)}`)
    }
    if (isMultipart) {
      lines.push(`req.set_form([`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          lines.push(
            `  [${rubyStringLiteral(f.key)}, File.open(${rubyStringLiteral(f.value.replace(/^@/, ''))}, 'rb')],`
          )
        } else {
          lines.push(`  [${rubyStringLiteral(f.key)}, ${rubyStringLiteral(f.value)}],`)
        }
      }
      lines.push(`], 'multipart/form-data')`)
    } else if (isForm) {
      lines.push(`req.set_form_data([`)
      for (const f of activeFields) {
        lines.push(`  [${rubyStringLiteral(f.key)}, ${rubyStringLiteral(f.value)}],`)
      }
      lines.push(`])`)
    } else if (isBinary) {
      lines.push(`req.body = File.binread(${rubyStringLiteral(binaryPath)})`)
    } else if (hasRawBody) {
      lines.push(`req.body = ${rubyDoubleQuoted(body)}`)
    }
    lines.push(
      `res = Net::HTTP.start(uri.hostname, uri.port, use_ssl: uri.scheme == 'https') { |http| http.request(req) }`,
      `puts "#{res.code} #{res.body}"`
    )
    return lines.join('\n')
  }

  // --- 10. C# (HttpClient) ---
  if (target === 'csharp') {
    const needsIo = isBinary || (isMultipart && activeFields.some((f) => f.kind === 'file'))
    const usings = ['using System;']
    if (isForm) usings.push('using System.Collections.Generic;')
    if (needsIo) usings.push('using System.IO;')
    usings.push('using System.Net.Http;', 'using System.Text;')

    const lines = [
      ...usings,
      ``,
      `using var client = new HttpClient();`,
      `using var request = new HttpRequestMessage(new HttpMethod("${request.method}"), "${escDouble(url)}");`
    ]
    for (const [k, v] of headerEntries) {
      if (k.toLowerCase() === 'content-type') continue
      lines.push(`request.Headers.TryAddWithoutValidation("${escDouble(k)}", "${escDouble(v)}");`)
    }
    if (isMultipart) {
      lines.push(`using var content = new MultipartFormDataContent();`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(
            `content.Add(new ByteArrayContent(File.ReadAllBytes("${escDouble(p)}")), "${escDouble(f.key)}", "${escDouble(baseFileName(p))}");`
          )
        } else {
          lines.push(
            `content.Add(new StringContent("${escDouble(f.value)}"), "${escDouble(f.key)}");`
          )
        }
      }
      lines.push(`request.Content = content;`)
    } else if (isForm) {
      lines.push(`request.Content = new FormUrlEncodedContent(new List<KeyValuePair<string, string>> {`)
      for (const f of activeFields) {
        lines.push(`    new KeyValuePair<string, string>("${escDouble(f.key)}", "${escDouble(f.value)}"),`)
      }
      lines.push(`});`)
    } else if (isBinary) {
      lines.push(
        `request.Content = new ByteArrayContent(File.ReadAllBytes("${escDouble(binaryPath)}"));`,
        `request.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("${escDouble(contentTypeVal.split(';')[0].trim())}");`
      )
    } else if (hasRawBody) {
      lines.push(
        `request.Content = new StringContent(${JSON.stringify(body)}, Encoding.UTF8, "${escDouble(contentTypeVal.split(';')[0].trim())}");`
      )
    }
    lines.push(
      `using var response = await client.SendAsync(request);`,
      `Console.WriteLine($"{(int)response.StatusCode} {await response.Content.ReadAsStringAsync()}");`
    )
    return lines.join('\n')
  }

  // --- 11. Java (java.net.http.HttpClient) ---
  if (target === 'java') {
    const hasMultipartFiles = isMultipart && activeFields.some((f) => f.kind === 'file')
    const imports = [
      `import java.net.URI;`,
      `import java.net.http.HttpClient;`,
      `import java.net.http.HttpRequest;`,
      `import java.net.http.HttpResponse;`
    ]
    if (isMultipart) {
      imports.push(`import java.io.ByteArrayOutputStream;`, `import java.nio.charset.StandardCharsets;`)
      if (hasMultipartFiles) {
        imports.push(`import java.nio.file.Files;`, `import java.nio.file.Path;`)
      }
    } else if (isBinary) {
      imports.push(`import java.nio.file.Path;`)
    }
    const lines = [...imports, ``, `HttpClient client = HttpClient.newHttpClient();`]
    let bodyPublisher = 'HttpRequest.BodyPublishers.noBody()'
    if (isBinary) {
      bodyPublisher = `HttpRequest.BodyPublishers.ofFile(Path.of("${escDouble(binaryPath)}"))`
    } else if (isForm) {
      bodyPublisher = `HttpRequest.BodyPublishers.ofString("${escDouble(body)}")`
    } else if (isMultipart) {
      lines.push(
        `String boundary = "----ApiStudioJavaBoundary";`,
        `ByteArrayOutputStream baos = new ByteArrayOutputStream();`
      )
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(
            `baos.write(("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"${escDouble(f.key)}\\"; filename=\\"${escDouble(baseFileName(p))}\\"\\r\\nContent-Type: application/octet-stream\\r\\n\\r\\n").getBytes(StandardCharsets.UTF_8));`,
            `baos.write(Files.readAllBytes(Path.of("${escDouble(p)}")));`,
            `baos.write("\\r\\n".getBytes(StandardCharsets.UTF_8));`
          )
        } else {
          lines.push(
            `baos.write(("--" + boundary + "\\r\\nContent-Disposition: form-data; name=\\"${escDouble(f.key)}\\"\\r\\n\\r\\n${escDouble(f.value)}\\r\\n").getBytes(StandardCharsets.UTF_8));`
          )
        }
      }
      lines.push(`baos.write(("--" + boundary + "--\\r\\n").getBytes(StandardCharsets.UTF_8));`)
      bodyPublisher = `HttpRequest.BodyPublishers.ofByteArray(baos.toByteArray())`
    } else if (hasRawBody) {
      bodyPublisher = `HttpRequest.BodyPublishers.ofString(${JSON.stringify(body)})`
    }
    lines.push(
      `HttpRequest request = HttpRequest.newBuilder()`,
      `    .uri(URI.create("${escDouble(url)}"))`,
      `    .method("${request.method}", ${bodyPublisher})`
    )
    if (isMultipart) {
      lines.push(`    .header("Content-Type", "multipart/form-data; boundary=" + boundary)`)
    }
    for (const [k, v] of headerEntries) {
      lines.push(`    .header("${escDouble(k)}", "${escDouble(v)}")`)
    }
    lines.push(
      `    .build();`,
      `HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());`,
      `System.out.println(response.statusCode() + " " + response.body());`
    )
    return lines.join('\n')
  }

  // --- 12. HTTPie ---
  if (target === 'httpie') {
    const parts           = ['http']
    if (isMultipart) parts.push('--multipart')
    else if (isForm) parts.push('--form')
    parts.push(request.method, `'${escShellSingle(url)}'`)
    for (const [k, v] of headerEntries) {
      if ((isForm || isMultipart) && k.toLowerCase() === 'content-type') continue
      parts.push(`'${escShellSingle(`${k}:${v}`)}'`)
    }
    if (isMultipart || isForm) {
      for (const f of activeFields) {
        const safeKey = f.key.replace(/([\\:=@])/g, '\\$1')
        if (f.kind === 'file') {
          parts.push(`'${escShellSingle(`${safeKey}@${f.value.replace(/^@/, '')}`)}'`)
        } else if (f.value.startsWith('@')) {
          parts.push(`'${escShellSingle(`${safeKey}=\\${f.value}`)}'`)
        } else {
          parts.push(`'${escShellSingle(`${safeKey}=${f.value}`)}'`)
        }
      }
      return parts.join(' \\\n  ')
    }
    if (isBinary) {
      return `${parts.join(' \\\n  ')} < '${escShellSingle(binaryPath)}'`
    }
    if (hasRawBody) {
      return `printf '%s' '${escShellSingle(body)}' | ${parts.join(' \\\n  ')}`
    }
    return parts.join(' \\\n  ')
  }

  // --- 13. PowerShell (Invoke-RestMethod) ---
  const psLines           = []
  const dedupedPsHeaders                     = []
  const psHeaderIdxByLower = new Map                ()
  for (const [k, v] of headerEntries) {
    const low = k.toLowerCase()
    const existing = psHeaderIdxByLower.get(low)
    if (existing !== undefined) {
      dedupedPsHeaders[existing][1] = `${dedupedPsHeaders[existing][1]}, ${v}`
    } else {
      psHeaderIdxByLower.set(low, dedupedPsHeaders.length)
      dedupedPsHeaders.push([k, v])
    }
  }
  if (dedupedPsHeaders.length > 0) {
    psLines.push('$headers = @{')
    for (const [k, v] of dedupedPsHeaders) {
      psLines.push(`  '${escPsSingle(k)}' = '${escPsSingle(v)}'`)
    }
    psLines.push('}')
  }
  const cmdParts = [
    `Invoke-RestMethod -Method ${request.method} -Uri '${escPsSingle(url)}'`
  ]
  if (dedupedPsHeaders.length > 0) cmdParts.push('-Headers $headers')
  if (isMultipart) {
    const grouped = new Map                                          ()
    for (const f of activeFields) {
      const valExpr =
        f.kind === 'file'
          ? `(Get-Item -Path '${escPsSingle(f.value.replace(/^@/, ''))}')`
          : `'${escPsSingle(f.value)}'`
      const low = f.key.toLowerCase()
      const existing = grouped.get(low)
      if (existing) existing.exprs.push(valExpr)
      else grouped.set(low, { key: f.key, exprs: [valExpr] })
    }
    psLines.push('$form = @{')
    for (const entry of grouped.values()) {
      const rhs =
        entry.exprs.length === 1 ? entry.exprs[0] : `@(${entry.exprs.join(', ')})`
      psLines.push(`  '${escPsSingle(entry.key)}' = ${rhs}`)
    }
    psLines.push('}')
    cmdParts.push('-Form $form')
  } else if (isForm) {
    const seenFormLower = new Set        ()
    let hasDupFormKey = false
    for (const f of activeFields) {
      const low = f.key.toLowerCase()
      if (seenFormLower.has(low)) {
        hasDupFormKey = true
        break
      }
      seenFormLower.add(low)
    }
    if (hasDupFormKey) {
      psLines.push(`$body = '${escPsSingle(body)}'`)
      cmdParts.push('-Body $body')
    } else {
      psLines.push('$body = @{')
      for (const f of activeFields) {
        psLines.push(`  '${escPsSingle(f.key)}' = '${escPsSingle(f.value)}'`)
      }
      psLines.push('}')
      cmdParts.push('-Body $body')
    }
  } else if (isBinary) {
    cmdParts.push(`-InFile '${escPsSingle(binaryPath)}'`)
  } else if (hasRawBody) {
    if (/^['\u2018\u2019\u201A\u201B]@/m.test(body)) {
      psLines.push(`$body = '${escPsSingle(body)}'`)
    } else {
      psLines.push(`$body = @'\n${body}\n'@`)
    }
    cmdParts.push('-Body $body')
  }
  psLines.push(cmdParts.join(' '))
  return psLines.join('\n')
}
