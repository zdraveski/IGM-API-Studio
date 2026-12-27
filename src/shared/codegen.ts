import {
  appendQueryParamSafe,
  buildEffectiveHeaders,
  resolveTemplate,
  toCurlCommand
} from './http-parser'
import type { CodegenTarget, HttpRequestBlock } from './types'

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

export function generateCodeSnippet(
  target: CodegenTarget,
  request: HttpRequestBlock,
  variables: Record<string, string> = {}
): string {
  if (target === 'curl') {
    return toCurlCommand(request, variables)
  }

  let url = resolveTemplate(request.url.trim(), variables)
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`
  if (request.auth.type === 'apikey' && request.auth.in === 'query' && request.auth.key.trim()) {
    url = appendQueryParamSafe(
      url,
      request.auth.key.trim(),
      resolveTemplate(request.auth.value, variables)
    )
  }

  const headers = buildEffectiveHeaders(request, variables)
  if (
    request.auth.type === 'oauth2' &&
    !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')
  ) {
    headers['Authorization'] = 'Bearer <OAUTH2_ACCESS_TOKEN>'
  }
  const canHaveBody = !['GET', 'HEAD'].includes(request.method)
  const activeFields = (request.formFields || [])
    .filter((f) => f.enabled && f.key.trim())
    .map((f) => ({
      key: resolveTemplate(f.key.trim(), variables),
      value: resolveTemplate(f.value, variables),
      kind: f.kind
    }))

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
    ? activeFields.map((f) => `${encodeURIComponent(f.key)}=${encodeURIComponent(f.value)}`).join('&')
    : resolveTemplate(request.body || '', variables)
  const hasRawBody = !isForm && !isMultipart && body.trim().length > 0 && canHaveBody

  if (target === 'fetch') {
    const lines: string[] = []
    if (isMultipart) {
      lines.push(`const form = new FormData()`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(`// Attach file: ${p}`)
          lines.push(`form.append('${escSingle(f.key)}', new Blob([]), '${escSingle(p.split(/[\\/]/).pop() || 'file')}')`)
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
    lines.push(`const response = await fetch('${escSingle(url)}', {`, `  method: '${request.method}',`)
    if (Object.keys(headers).length > 0) {
      lines.push(`  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, '\n  ')},`)
    }
    if (isMultipart || isForm) {
      lines.push(`  body: form,`)
    } else if (hasRawBody) {
      let jsonOk = false
      try {
        JSON.parse(body)
        jsonOk = true
      } catch {
        jsonOk = false
      }
      lines.push(
        jsonOk
          ? `  body: JSON.stringify(${body.trim().replace(/\n/g, '\n  ')}),`
          : `  body: ${JSON.stringify(body)},`
      )
    }
    lines.push(`})`, `const data = await response.json()`, `console.log(response.status, data)`)
    return lines.join('\n')
  }

  if (target === 'axios') {
    const lines = [`import axios from 'axios'`, ``]
    if (isMultipart) {
      lines.push(`const form = new FormData()`)
      for (const f of activeFields) {
        if (f.kind === 'file') {
          const p = f.value.replace(/^@/, '')
          lines.push(`form.append('${escSingle(f.key)}', new Blob([]), '${escSingle(p.split(/[\\/]/).pop() || 'file')}') // ${p}`)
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
    if (Object.keys(headers).length > 0) {
      lines.push(`  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, '\n  ')},`)
    }
    if (isMultipart || isForm) {
      lines.push(`  data: form,`)
    } else if (hasRawBody) {
      let parsed: unknown = null
      try {
        parsed = JSON.parse(body)
      } catch {
        parsed = null
      }
      lines.push(
        parsed !== null
          ? `  data: ${JSON.stringify(parsed, null, 2).replace(/\n/g, '\n  ')},`
          : `  data: ${JSON.stringify(body)},`
      )
    }
    lines.push(`})`, `console.log(status, data)`)
    return lines.join('\n')
  }

  if (target === 'python') {
    const lines = [`import requests`, ``]
    if (Object.keys(headers).length > 0) {
      lines.push(`headers = ${toPythonLiteral(headers)}`)
    }
    const args = [`"${escDouble(url)}"`]
    if (Object.keys(headers).length > 0) args.push('headers=headers')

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
          (f) => `  ${JSON.stringify(f.key)}: open(${JSON.stringify(f.value.replace(/^@/, ''))}, "rb")`
        )
        lines.push(`files = {\n${fPairs.join(',\n')}\n}`)
        args.push('files=files')
      }
    } else if (isForm) {
      const obj: Record<string, string> = {}
      for (const f of activeFields) obj[f.key] = f.value
      lines.push(`data = ${toPythonLiteral(obj)}`)
      args.push('data=data')
    } else if (hasRawBody) {
      let parsed: unknown = undefined
      let isJson = false
      try {
        parsed = JSON.parse(body)
        isJson = true
      } catch {
        isJson = false
      }
      lines.push(
        isJson ? `payload = ${toPythonLiteral(parsed)}` : `payload = ${JSON.stringify(body)}`
      )
      args.push(isJson ? 'json=payload' : 'data=payload')
    }
    lines.push(
      `res = requests.${request.method.toLowerCase()}(${args.join(', ')}, timeout=30)`,
      `print(res.status_code, res.text)`
    )
    return lines.join('\n')
  }

  if (target === 'go') {
    const imports = ['"fmt"', '"io"', '"net/http"']
    if (isMultipart) imports.push('"bytes"', '"mime/multipart"', '"os"')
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
            `\tpw, _ := w.CreateFormFile("${escDouble(f.key)}", "${escDouble(p.split(/[\\/]/).pop() || 'upload')}")`,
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
    for (const [k, v] of Object.entries(headers)) {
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

  // PowerShell Invoke-RestMethod
  const psLines: string[] = []
  if (Object.keys(headers).length > 0) {
    psLines.push('$headers = @{')
    for (const [k, v] of Object.entries(headers)) {
      psLines.push(`  '${k.replace(/'/g, "''")}' = '${v.replace(/'/g, "''")}'`)
    }
    psLines.push('}')
  }
  const cmdParts = [
    `Invoke-RestMethod -Method ${request.method} -Uri '${url.replace(/'/g, "''")}'`
  ]
  if (Object.keys(headers).length > 0) cmdParts.push('-Headers $headers')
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
