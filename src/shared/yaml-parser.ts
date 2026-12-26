/**
 * Zero-dependency YAML subset parser tailored for OpenAPI 3.x / Swagger 2.0 specs.
 * Supports nested mappings, block sequences, quoted/unquoted scalars, inline {} / [],
 * block literals (|, |-, |+, >, >-, >+), booleans, numbers, nulls, BOM, and # comments.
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
      const colon = findMappingColon(entry, true)
      if (colon > 0) {
        const k = String(parseScalar(entry.slice(0, colon)))
        obj[k] = parseScalar(entry.slice(colon + 1))
      }
    }
    return obj
  }
  return parseScalar(s)
}

function findMappingColon(text: string, allowCompactFlow = false): number {
  let quote: "'" | '"' | null = null
  let depth = 0
  let prevWasCloseQuote = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++
      } else if (ch === quote) {
        quote = null
        prevWasCloseQuote = true
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      prevWasCloseQuote = false
    } else if (ch === '[' || ch === '{') {
      depth++
      prevWasCloseQuote = false
    } else if (ch === ']' || ch === '}') {
      depth--
      prevWasCloseQuote = false
    } else if (ch === ':' && depth === 0) {
      const next = text[i + 1]
      if (
        next === undefined ||
        next === ' ' ||
        next === '\t' ||
        (allowCompactFlow && prevWasCloseQuote)
      ) {
        return i
      }
      prevWasCloseQuote = false
    } else {
      prevWasCloseQuote = false
    }
  }
  return -1
}

const BLOCK_SCALAR_RE = /^([|>])([+-]?)(\d*)$/

interface RawYamlLine {
  raw: string
  indent: number
  text: string
  isBlankOrComment: boolean
  isDocMarker: boolean
}

export function parseSimpleYaml(input: string): unknown {
  const noBom = input.replace(/^\uFEFF/, '')
  const trimmed = noBom.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed)
  }

  const rawLines = noBom.replace(/\r\n/g, '\n').split('\n')
  const lines: RawYamlLine[] = rawLines.map((raw) => {
    const isDocMarker = /^\s*---\s*$/.test(raw) || /^\s*\.\.\.\s*$/.test(raw)
    const cleaned = stripInlineComment(raw)
    const isBlankOrComment = isDocMarker || !cleaned.trim()
    const indent = isBlankOrComment
      ? raw.length - raw.trimStart().length
      : cleaned.length - cleaned.trimStart().length
    return {
      raw,
      indent,
      text: isBlankOrComment ? '' : cleaned.trimStart(),
      isBlankOrComment,
      isDocMarker
    }
  })

  let pos = 0

  function skipIgnored(): void {
    while (pos < lines.length && lines[pos].isBlankOrComment) pos++
  }

  function parseBlock(): unknown {
    skipIgnored()
    if (pos >= lines.length) return null
    if (lines[pos].text.startsWith('- ') || lines[pos].text === '-') {
      return parseSequence(lines[pos].indent)
    }
    return parseMapping(lines[pos].indent)
  }

  function parseMultilineScalar(parentIndent: number, indicator: string): string {
    const m = indicator.match(BLOCK_SCALAR_RE)
    const folded = m ? m[1] === '>' : false
    const chomp = m ? m[2] : ''
    const explicitIndent = m && m[3] ? Number(m[3]) : 0

    const collected: string[] = []
    let blockIndent = explicitIndent > 0 ? parentIndent + explicitIndent : -1

    while (pos < lines.length) {
      const cur = lines[pos]
      if (cur.isDocMarker) break
      if (cur.raw.trim() === '') {
        collected.push('')
        pos++
        continue
      }
      const rawIndent = cur.raw.length - cur.raw.trimStart().length
      if (rawIndent <= parentIndent) break
      if (blockIndent === -1) blockIndent = rawIndent
      collected.push(cur.raw.length >= blockIndent ? cur.raw.slice(blockIndent) : cur.raw.trimStart())
      pos++
    }

    // Trim trailing blank lines unless '+' keep chomping
    if (chomp !== '+') {
      while (collected.length > 0 && collected[collected.length - 1] === '') {
        collected.pop()
      }
    }

    if (folded) {
      let out = ''
      for (let i = 0; i < collected.length; i++) {
        if (i === 0) out = collected[i]
        else if (collected[i] === '' || collected[i - 1] === '') out += '\n' + collected[i]
        else out += ' ' + collected[i]
      }
      return chomp === '-' ? out.replace(/\n+$/, '') : out
    }
    const joined = collected.join('\n')
    return chomp === '-' ? joined.replace(/\n+$/, '') : joined
  }

  function collectWrappedPlainOrFlow(valPart: string, parentIndent: number): string {
    let acc = valPart
    const isFlow = acc.startsWith('{') || acc.startsWith('[')
    while (pos < lines.length) {
      const savePos = pos
      skipIgnored()
      if (pos >= lines.length || lines[pos].indent <= parentIndent) {
        pos = savePos
        break
      }
      const next = lines[pos]
      if (
        !isFlow &&
        (next.text.startsWith('- ') || next.text === '-' || findMappingColon(next.text) > 0)
      ) {
        pos = savePos
        break
      }
      acc += ' ' + next.text
      pos++
      if (isFlow && ((acc.startsWith('{') && acc.endsWith('}')) || (acc.startsWith('[') && acc.endsWith(']')))) {
        break
      }
    }
    return acc
  }

  function parseSequence(seqIndent: number): unknown[] {
    const arr: unknown[] = []
    while (true) {
      skipIgnored()
      if (pos >= lines.length || lines[pos].indent !== seqIndent) break
      const cur = lines[pos]
      if (!cur.text.startsWith('- ') && cur.text !== '-') break
      const rest = cur.text === '-' ? '' : cur.text.slice(2).trim()
      pos++
      if (!rest) {
        skipIgnored()
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          arr.push(parseBlock())
        } else {
          arr.push(null)
        }
        continue
      }
      const colon = findMappingColon(rest)
      if (colon > 0) {
        const obj: Record<string, unknown> = {}
        const key = String(parseScalar(rest.slice(0, colon)))
        const valPart = rest.slice(colon + 1).trim()
        if (BLOCK_SCALAR_RE.test(valPart)) {
          obj[key] = parseMultilineScalar(seqIndent, valPart)
        } else if (valPart) {
          obj[key] = parseScalar(collectWrappedPlainOrFlow(valPart, seqIndent + 2))
        } else {
          skipIgnored()
          if (pos < lines.length && lines[pos].indent >= seqIndent + 2) {
            if (lines[pos].text.startsWith('- ') || lines[pos].text === '-') {
              obj[key] = parseSequence(lines[pos].indent)
            } else if (lines[pos].indent > seqIndent + 2) {
              obj[key] = parseBlock()
            } else {
              obj[key] = null
            }
          } else {
            obj[key] = null
          }
        }
        skipIgnored()
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          const extra = parseMapping(lines[pos].indent)
          if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
            Object.assign(obj, extra)
          }
        }
        arr.push(obj)
      } else {
        arr.push(parseScalar(collectWrappedPlainOrFlow(rest, seqIndent)))
      }
    }
    return arr
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {}
    while (true) {
      skipIgnored()
      if (pos >= lines.length || lines[pos].indent !== mapIndent) break
      const cur = lines[pos]
      if (cur.text.startsWith('- ') || cur.text === '-') break
      const colon = findMappingColon(cur.text)
      if (colon <= 0) {
        pos++
        continue
      }
      const key = String(parseScalar(cur.text.slice(0, colon)))
      const valPart = cur.text.slice(colon + 1).trim()
      pos++

      if (BLOCK_SCALAR_RE.test(valPart)) {
        obj[key] = parseMultilineScalar(mapIndent, valPart)
      } else if (valPart) {
        obj[key] = parseScalar(collectWrappedPlainOrFlow(valPart, mapIndent))
      } else {
        skipIgnored()
        if (pos < lines.length && lines[pos].indent > mapIndent) {
          obj[key] = parseBlock()
        } else if (
          pos < lines.length &&
          lines[pos].indent === mapIndent &&
          (lines[pos].text.startsWith('- ') || lines[pos].text === '-')
        ) {
          obj[key] = parseSequence(mapIndent)
        } else {
          obj[key] = null
        }
      }
    }
    return obj
  }

  skipIgnored()
  if (pos >= lines.length) return {}
  return parseBlock()
}
