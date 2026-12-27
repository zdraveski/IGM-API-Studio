import {
  appendQueryParamSafe,
  applyPathParams,
  buildEffectiveHeaders,
  resolveEffectiveAuth,
  resolveTemplate,
  toCurlCommand
} from './http-parser'
import type { CodegenTarget, EffectiveAuthConfig, HttpRequestBlock } from './types'

export const CODEGEN_TARGETS: readonly { id: CodegenTarget; label: string }[] = [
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

function escSingle(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
}

function escDouble(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
}

function escShellSingle(s: string): string {
  return s.replace(/'/g, "'\\''")
}

function phpStringLiteral(s: string): string {
  if (/[\r\n\t]/.test(s)) {
    const escaped = s
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\$/g, '\\$')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t')
    return `"${escaped}"`
  }
  return `'${escSingle(s)}'`
}

function toPythonLiteral(val: unknown, indent = 0): string {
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
  const entries = Object.entries(val as Record<string, unknown>)
  if (entries.length === 0) return '{}'
  const pairs = entries.map(
    ([k, v]) => `${childPad}${JSON.stringify(k)}: ${toPythonLiteral(v, indent + 1)}`
  )
  return `{\n${pairs.join(',\n')}\n${pad}}`
}

function baseFileName(p: string): string {
  return p.replace(/^@/, '').split(/[\\/]/).pop() || 'file.bin'
}

export function generateCodeSnippet(
  target: CodegenTarget,
  request: HttpRequestBlock,
  variables: Record<string, string> = {},
  defaultAuth?: EffectiveAuthConfig
): string {
  if (target === 'curl') {
    return toCurlCommand(request, variables, defaultAuth)
  }

  const effectiveAuth = resolveEffectiveAuth(request.auth, defaultAuth)
  let url = resolveTemplate(
    applyPathParams(request.url.trim(), request.pathParams, variables),
    variables
  )
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`
  if (effectiveAuth.type === 'apikey' && effectiveAuth.in === 'query' && effectiveAuth.key.trim()) {
    url = appendQueryParamSafe(
      url,
      effectiveAuth.key.trim(),
      resolveTemplate(effectiveAuth.value, variables)
    )
  }

  const headers = buildEffectiveHeaders(request, variables, undefined, defaultAuth)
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
    .map((f) => ({
      key: resolveTemplate(f.key.trim(), variables),
      value: resolveTemplate(f.value, variables),
      kind: f.kind
    }))

  const isBinary =
    canHaveBody && request.bodyKind === 'binary' && Boolean(request.binaryFilePath?.trim())
  const binaryPath = isBinary ? resolveTemplate(request.binaryFilePath!.trim(), variables) : ''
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

  const body = isForm
    ? activeFields
        .map((f) => `${encodeURIComponent(f.key)}=${encodeURIComponent(f.value)}`)
        .join('&')
    : isBinary
      ? ''
      : resolveTemplate(request.body || '', variables)
  const hasRawBody = !isForm && !isMultipart && !isBinary && body.trim().length > 0 && canHaveBody

  let parsedJsonBody: unknown = undefined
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
    const lines: string[] = []
    if (isMultipart) {
      lines.push(`const form = new FormData()`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(`// Attach file: ${p}`)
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
      lines.push(`// Load binary file: ${binaryPath}`)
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
    lines.push(`})`, `const data = await response.json()`, `console.log(response.status, data)`)
    return lines.join('\n')
  }

  // --- 2. Node.js (native fetch + node:fs) ---
  if (target === 'node') {
    const needsFs = isBinary || (isMultipart && activeFields.some((f) => f.kind === 'file'))
    const lines: string[] = []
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
            `form.append('${escSingle(f.key)}', new Blob([]), '${escSingle(baseFileName(p))}') // ${p}`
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
      lines.push(`  data: new Uint8Array(), // read binary from ${binaryPath}`)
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

    if (isMultipart) {
      const textFields = activeFields.filter((f) => f.kind !== 'file')
      const fileFields = activeFields.filter((f) => f.kind === 'file')
      if (textFields.length > 0) {
        const obj: Record<string, string> = {}
        for (const f of textFields) obj[f.key] = f.value
        lines.push(`data = ${toPythonLiteral(obj)}`)
        args.push('data=data')
      }
      if (fileFields.length > 0) {
        const fPairs = fileFields.map(
          (f) =>
            `  ${JSON.stringify(f.key)}: open(${JSON.stringify(f.value.replace(/^@/, ''))}, "rb")`
        )
        lines.push(`files = {\n${fPairs.join(',\n')}\n}`)
        args.push('files=files')
      }
    } else if (isForm) {
      const obj: Record<string, string> = {}
      for (const f of activeFields) obj[f.key] = f.value
      lines.push(`data = ${toPythonLiteral(obj)}`)
      args.push('data=data')
    } else if (isBinary) {
      lines.push(`with open(${JSON.stringify(binaryPath)}, "rb") as f:`)
      lines.push(`  payload = f.read()`)
      args.push(lib === 'httpx' ? 'content=payload' : 'data=payload')
    } else if (hasRawBody) {
      lines.push(
        isJsonBody
          ? `payload = ${toPythonLiteral(parsedJsonBody)}`
          : `payload = ${JSON.stringify(body)}`
      )
      args.push(isJsonBody ? 'json=payload' : lib === 'httpx' ? 'content=payload' : 'data=payload')
    }
    lines.push(
      `res = ${lib}.${request.method.toLowerCase()}(${args.join(', ')}, timeout=30)`,
      `print(res.status_code, res.text)`
    )
    return lines.join('\n')
  }

  // --- 6. Go (net/http) ---
  if (target === 'go') {
    const imports = ['"fmt"', '"io"', '"net/http"']
    if (isMultipart) imports.push('"bytes"', '"mime/multipart"', '"os"')
    else if (isBinary) imports.push('"bytes"', '"os"')
    else if (isForm) imports.push('"net/url"', '"strings"')
    else if (hasRawBody) imports.push('"strings"')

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
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(
            `\tf, err := os.Open("${escDouble(p)}")`,
            `\tif err != nil { panic(err) }`,
            `\tdefer f.Close()`,
            `\tpw, _ := w.CreateFormFile("${escDouble(f.key)}", "${escDouble(baseFileName(p))}")`,
            `\tio.Copy(pw, f)`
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
        lines.push(`\tform.Set("${escDouble(f.key)}", "${escDouble(f.value)}")`)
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
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(
            `    let bytes = std::fs::read("${escDouble(p)}")?;`,
            `    form = form.part("${escDouble(f.key)}", reqwest::multipart::Part::bytes(bytes).file_name("${escDouble(baseFileName(p))}"));`
          )
        } else {
          lines.push(`    form = form.text("${escDouble(f.key)}", "${escDouble(f.value)}");`)
        }
      }
    } else if (isForm) {
      const pairs = activeFields
        .map((f) => `("${escDouble(f.key)}", "${escDouble(f.value)}")`)
        .join(', ')
      lines.push(`    let params = [${pairs}];`)
    } else if (isBinary) {
      lines.push(`    let body = std::fs::read("${escDouble(binaryPath)}")?;`)
    }

    const methodFn = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(request.method)
      ? `.${request.method.toLowerCase()}("${escDouble(url)}")`
      : `.request(reqwest::Method::from_bytes(b"${request.method}")?, "${escDouble(url)}")`
    lines.push(`    let res = client${methodFn}`)
    for (const [k, v] of headerEntries) {
      lines.push(`        .header("${escDouble(k)}", "${escDouble(v)}")`)
    }
    if (isMultipart) {
      lines.push(`        .multipart(form)`)
    } else if (isForm) {
      lines.push(`        .form(&params)`)
    } else if (isBinary) {
      lines.push(`        .body(body)`)
    } else if (hasRawBody) {
      lines.push(`        .body(${JSON.stringify(body)})`)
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
      `$ch = curl_init('${escSingle(url)}');`,
      `curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);`,
      `curl_setopt($ch, CURLOPT_CUSTOMREQUEST, '${request.method}');`
    ]
    if (headerEntries.length > 0) {
      lines.push(`curl_setopt($ch, CURLOPT_HTTPHEADER, [`)
      for (const [k, v] of headerEntries) {
        lines.push(`    '${escSingle(`${k}: ${v}`)}',`)
      }
      lines.push(`]);`)
    }
    if (isMultipart) {
      lines.push(`curl_setopt($ch, CURLOPT_POSTFIELDS, [`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          lines.push(
            `    '${escSingle(f.key)}' => new CURLFile('${escSingle(f.value.replace(/^@/, ''))}'),`
          )
        } else {
          lines.push(`    '${escSingle(f.key)}' => ${phpStringLiteral(f.value)},`)
        }
      }
      lines.push(`]);`)
    } else if (isForm) {
      lines.push(`curl_setopt($ch, CURLOPT_POSTFIELDS, http_build_query([`)
      for (const f of activeFields) {
        lines.push(`    '${escSingle(f.key)}' => ${phpStringLiteral(f.value)},`)
      }
      lines.push(`]));`)
    } else if (isBinary) {
      lines.push(`curl_setopt($ch, CURLOPT_POSTFIELDS, file_get_contents('${escSingle(binaryPath)}'));`)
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
    const rubyClassMap: Record<string, string> = {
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
      `uri = URI.parse('${escSingle(url)}')`,
      `req = Net::HTTP::${cls}.new(uri)`
    ]
    for (const [k, v] of headerEntries) {
      lines.push(`req['${escSingle(k)}'] = '${escSingle(v)}'`)
    }
    if (isMultipart) {
      lines.push(`req.set_form([`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          lines.push(
            `  ['${escSingle(f.key)}', File.open('${escSingle(f.value.replace(/^@/, ''))}', 'rb')],`
          )
        } else {
          lines.push(`  ['${escSingle(f.key)}', '${escSingle(f.value)}'],`)
        }
      }
      lines.push(`], 'multipart/form-data')`)
    } else if (isForm) {
      lines.push(`req.set_form_data({`)
      for (const f of activeFields) {
        lines.push(`  '${escSingle(f.key)}' => '${escSingle(f.value)}',`)
      }
      lines.push(`})`)
    } else if (isBinary) {
      lines.push(`req.body = File.binread('${escSingle(binaryPath)}')`)
    } else if (hasRawBody) {
      lines.push(`req.body = ${JSON.stringify(body)}`)
    }
    lines.push(
      `res = Net::HTTP.start(uri.hostname, uri.port, use_ssl: uri.scheme == 'https') { |http| http.request(req) }`,
      `puts "#{res.code} #{res.body}"`
    )
    return lines.join('\n')
  }

  // --- 10. C# (HttpClient) ---
  if (target === 'csharp') {
    const lines = [
      `using System.Net.Http;`,
      `using System.Text;`,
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
      lines.push(`request.Content = new FormUrlEncodedContent(new Dictionary<string, string> {`)
      for (const f of activeFields) {
        lines.push(`    ["${escDouble(f.key)}"] = "${escDouble(f.value)}",`)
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
    const lines = [
      `import java.net.URI;`,
      `import java.net.http.HttpClient;`,
      `import java.net.http.HttpRequest;`,
      `import java.net.http.HttpResponse;`,
      ...(isBinary ? [`import java.nio.file.Path;`] : []),
      ``,
      `HttpClient client = HttpClient.newHttpClient();`
    ]
    let bodyPublisher = 'HttpRequest.BodyPublishers.noBody()'
    if (isBinary) {
      bodyPublisher = `HttpRequest.BodyPublishers.ofFile(Path.of("${escDouble(binaryPath)}"))`
    } else if (isForm) {
      bodyPublisher = `HttpRequest.BodyPublishers.ofString("${escDouble(body)}")`
    } else if (isMultipart) {
      lines.push(`// Multipart fields: ${activeFields.map((f) => f.key).join(', ')}`)
      bodyPublisher = `HttpRequest.BodyPublishers.ofString("")`
    } else if (hasRawBody) {
      bodyPublisher = `HttpRequest.BodyPublishers.ofString(${JSON.stringify(body)})`
    }
    lines.push(
      `HttpRequest request = HttpRequest.newBuilder()`,
      `    .uri(URI.create("${escDouble(url)}"))`,
      `    .method("${request.method}", ${bodyPublisher})`
    )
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
    const parts: string[] = ['http']
    if (isForm || isMultipart) parts.push('--form')
    parts.push(request.method, `'${escShellSingle(url)}'`)
    for (const [k, v] of headerEntries) {
      if ((isForm || isMultipart) && k.toLowerCase() === 'content-type') continue
      parts.push(`'${escShellSingle(`${k}:${v}`)}'`)
    }
    if (isMultipart || isForm) {
      for (const f of activeFields) {
        if (f.kind === 'file') {
          parts.push(`'${escShellSingle(`${f.key}@${f.value.replace(/^@/, '')}`)}'`)
        } else {
          parts.push(`'${escShellSingle(`${f.key}=${f.value}`)}'`)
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
  const psLines: string[] = []
  if (headerEntries.length > 0) {
    psLines.push('$headers = @{')
    for (const [k, v] of headerEntries) {
      psLines.push(`  '${k.replace(/'/g, "''")}' = '${v.replace(/'/g, "''")}'`)
    }
    psLines.push('}')
  }
  const cmdParts = [
    `Invoke-RestMethod -Method ${request.method} -Uri '${url.replace(/'/g, "''")}'`
  ]
  if (headerEntries.length > 0) cmdParts.push('-Headers $headers')
  if (isMultipart) {
    psLines.push('$form = @{')
    for (const f of activeFields) {
      const valExpr =
        f.kind === 'file'
          ? `Get-Item -Path '${f.value.replace(/^@/, '').replace(/'/g, "''")}'`
          : `'${f.value.replace(/'/g, "''")}'`
      psLines.push(`  '${f.key.replace(/'/g, "''")}' = ${valExpr}`)
    }
    psLines.push('}')
    cmdParts.push('-Form $form')
  } else if (isForm) {
    psLines.push('$body = @{')
    for (const f of activeFields) {
      psLines.push(`  '${f.key.replace(/'/g, "''")}' = '${f.value.replace(/'/g, "''")}'`)
    }
    psLines.push('}')
    cmdParts.push('-Body $body')
  } else if (isBinary) {
    cmdParts.push(`-InFile '${binaryPath.replace(/'/g, "''")}'`)
  } else if (hasRawBody) {
    if (/^'@/m.test(body)) {
      psLines.push(`$body = '${body.replace(/'/g, "''")}'`)
    } else {
      psLines.push(`$body = @'\n${body}\n'@`)
    }
    cmdParts.push('-Body $body')
  }
  psLines.push(cmdParts.join(' '))
  return psLines.join('\n')
}
