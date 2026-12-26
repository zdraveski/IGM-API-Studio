/**
 * Zero-dependency YAML subset parser tailored for OpenAPI 3.x / Swagger 2.0 specs.
 * Supports nested mappings, block sequences, quoted/unquoted scalars, inline {} / [],
 * block literals (| and >), booleans, numbers, nulls, and # comments.
 */

function stripInlineComment(line: string): string {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

function parseScalar(raw: string): unknown {
  const s = raw.trim()
  if (s === '' || s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s)
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s)
      } catch {
        return s.slice(1, -1)
      }
    }
    return s.slice(1, -1).replace(/''/g, "'")
  }
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
    return parseFlow(s)
  }
  return s
}

function splitFlowItems(inner: string): string[] {
  const parts: string[] = []
  let cur = ''
  let depth = 0
  let quote: "'" | '"' | null = null
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && quote === '"') {
        if (i + 1 < inner.length) cur += inner[++i]
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
    } else if (ch === '[' || ch === '{') {
      depth++
      cur += ch
    } else if (ch === ']' || ch === '}') {
      depth--
      cur += ch
    } else if (ch === ',' && depth === 0) {
      parts.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

function parseFlow(text: string): unknown {
  const s = text.trim()
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    return splitFlowItems(inner).map((item) => parseScalar(item))
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return {}
    const obj: Record<string, unknown> = {}
    for (const entry of splitFlowItems(inner)) {
      const colon = findMappingColon(entry)
      if (colon > 0) {
        const k = String(parseScalar(entry.slice(0, colon)))
        obj[k] = parseScalar(entry.slice(colon + 1))
      }
    }
    return obj
  }
  return parseScalar(s)
}

function findMappingColon(text: string): number {
  let quote: "'" | '"' | null = null
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\' && quote === '"') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    else if (ch === ':' && depth === 0) {
      const next = text[i + 1]
      if (next === undefined || next === ' ' || next === '\t') return i
    }
  }
  return -1
}

interface YamlLine {
  indent: number
  text: string
  raw: string
}

export function parseSimpleYaml(input: string): unknown {
  const trimmed = input.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed)
  }

  const rawLines = input.replace(/\r\n/g, '\n').split('\n')
  const lines: YamlLine[] = []
  for (const raw of rawLines) {
    if (/^\s*---\s*$/.test(raw) || /^\s*\.\.\.\s*$/.test(raw)) continue
    const cleaned = stripInlineComment(raw)
    if (!cleaned.trim()) continue
    const indent = cleaned.length - cleaned.trimStart().length
    lines.push({ indent, text: cleaned.trimStart(), raw })
  }
  if (lines.length === 0) return {}

  let pos = 0

  function parseBlock(minIndent: number): unknown {
    if (pos >= lines.length) return null
    if (lines[pos].text.startsWith('- ') || lines[pos].text === '-') {
      return parseSequence(lines[pos].indent)
    }
    return parseMapping(lines[pos].indent)
  }

  function parseMultilineScalar(parentIndent: number, folded: boolean): string {
    const collected: string[] = []
    let blockIndent = -1
    while (pos < lines.length && lines[pos].indent > parentIndent) {
      if (blockIndent === -1) blockIndent = lines[pos].indent
      collected.push(lines[pos].raw.slice(blockIndent))
      pos++
    }
    return folded ? collected.join(' ') : collected.join('\n')
  }

  function parseSequence(seqIndent: number): unknown[] {
    const arr: unknown[] = []
    while (pos < lines.length && lines[pos].indent === seqIndent) {
      const cur = lines[pos]
      if (!cur.text.startsWith('- ') && cur.text !== '-') break
      const rest = cur.text === '-' ? '' : cur.text.slice(2).trim()
      pos++
      if (!rest) {
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          arr.push(parseBlock(lines[pos].indent))
        } else {
          arr.push(null)
        }
        continue
      }
      const colon = findMappingColon(rest)
      if (colon > 0) {
        // Inline start of object inside list item: `- name: id`
        const obj: Record<string, unknown> = {}
        const key = String(parseScalar(rest.slice(0, colon)))
        const valPart = rest.slice(colon + 1).trim()
        if (valPart === '|' || valPart === '>') {
          obj[key] = parseMultilineScalar(seqIndent, valPart === '>')
        } else if (valPart) {
          obj[key] = parseScalar(valPart)
        } else if (pos < lines.length && lines[pos].indent > seqIndent + 2) {
          obj[key] = parseBlock(lines[pos].indent)
        } else {
          obj[key] = null
        }
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          const extra = parseMapping(lines[pos].indent)
          if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
            Object.assign(obj, extra)
          }
        }
        arr.push(obj)
      } else {
        arr.push(parseScalar(rest))
      }
    }
    return arr
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {}
    while (pos < lines.length && lines[pos].indent === mapIndent) {
      const cur = lines[pos]
      if (cur.text.startsWith('- ')) break
      const colon = findMappingColon(cur.text)
      if (colon <= 0) {
        pos++
        continue
      }
      const key = String(parseScalar(cur.text.slice(0, colon)))
      const valPart = cur.text.slice(colon + 1).trim()
      pos++

      if (valPart === '|' || valPart === '>') {
        obj[key] = parseMultilineScalar(mapIndent, valPart === '>')
      } else if (valPart) {
        obj[key] = parseScalar(valPart)
      } else if (pos < lines.length && lines[pos].indent > mapIndent) {
        obj[key] = parseBlock(lines[pos].indent)
      } else if (
        pos < lines.length &&
        lines[pos].indent === mapIndent &&
        (lines[pos].text.startsWith('- ') || lines[pos].text === '-')
      ) {
        // Sequence indented at same column as its parent key (common in OpenAPI YAML)
        obj[key] = parseSequence(mapIndent)
      } else {
        obj[key] = null
      }
    }
    return obj
  }

  return parseBlock(lines[0].indent)
}
