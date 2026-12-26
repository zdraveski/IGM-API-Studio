import { buildEffectiveHeaders, resolveTemplate, toCurlCommand } from './http-parser'
import type { CodegenTarget, HttpRequestBlock } from './types'

function escSingle(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

function escDouble(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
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
    const sep = url.includes('?') ? '&' : '?'
    url += `${sep}${encodeURIComponent(request.auth.key.trim())}=${encodeURIComponent(resolveTemplate(request.auth.value, variables))}`
  }

  const headers = buildEffectiveHeaders(request, variables)
  const body = resolveTemplate(request.body || '', variables)
  const hasBody = body.trim().length > 0 && !['GET', 'HEAD'].includes(request.method)

  if (target === 'fetch') {
    const lines = [`const response = await fetch('${escSingle(url)}', {`, `  method: '${request.method}',`]
    if (Object.keys(headers).length > 0) {
      lines.push(`  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, '\n  ')},`)
    }
    if (hasBody) {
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
    const lines = [
      `import axios from 'axios'`,
      ``,
      `const { status, data } = await axios({`,
      `  method: '${request.method.toLowerCase()}',`,
      `  url: '${escSingle(url)}',`
    ]
    if (Object.keys(headers).length > 0) {
      lines.push(`  headers: ${JSON.stringify(headers, null, 2).replace(/\n/g, '\n  ')},`)
    }
    if (hasBody) {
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
      lines.push(`headers = ${JSON.stringify(headers, null, 2)}`)
    }
    let isJson = false
    if (hasBody) {
      try {
        JSON.parse(body)
        isJson = true
      } catch {
        isJson = false
      }
      lines.push(
        isJson
          ? `payload = ${body.trim().replace(/\btrue\b/g, 'True').replace(/\bfalse\b/g, 'False').replace(/\bnull\b/g, 'None')}`
          : `payload = ${JSON.stringify(body)}`
      )
    }
    const args = [`"${escDouble(url)}"`]
    if (Object.keys(headers).length > 0) args.push('headers=headers')
    if (hasBody) args.push(isJson ? 'json=payload' : 'data=payload')
    lines.push(
      `res = requests.${request.method.toLowerCase()}(${args.join(', ')}, timeout=30)`,
      `print(res.status_code, res.text)`
    )
    return lines.join('\n')
  }

  if (target === 'go') {
    const imports = ['"fmt"', '"io"', '"net/http"']
    if (hasBody) imports.push('"strings"')
    const lines = [
      `package main`,
      ``,
      `import (`,
      ...imports.sort().map((i) => `\t${i}`),
      `)`,
      ``,
      `func main() {`
    ]
    if (hasBody) {
      lines.push(`\tbody := strings.NewReader(${JSON.stringify(body)})`)
      lines.push(`\treq, err := http.NewRequest("${request.method}", "${escDouble(url)}", body)`)
    } else {
      lines.push(`\treq, err := http.NewRequest("${request.method}", "${escDouble(url)}", nil)`)
    }
    lines.push(`\tif err != nil { panic(err) }`)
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
  if (hasBody) {
    psLines.push(`$body = @'\n${body}\n'@`)
    cmdParts.push('-Body $body')
  }
  psLines.push(cmdParts.join(' '))
  return psLines.join('\n')
}
