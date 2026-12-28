/**
 * Zero-dependency YAML subset parser tailored for OpenAPI 3.x / Swagger 2.0 specs.
 * Supports nested mappings, block sequences, quoted/unquoted scalars, inline {} / [],
 * block literals (|, |-, |+, >, >-, >+), booleans, numbers, nulls, BOM, and # comments.
 */

const MAX_YAML_DEPTH = 64
const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])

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

function parseScalar(raw: string, depth = 0): unknown {
  if (depth > MAX_YAML_DEPTH) {
    throw new Error(`YAML nesting depth exceeded maximum (${MAX_YAML_DEPTH}).`)
  }
  const s = raw.trim()
  if (s === '' || s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s)
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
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
    return parseFlow(s, depth + 1)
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

function parseFlow(text: string, depth = 0): unknown {
  if (depth > MAX_YAML_DEPTH) {
    throw new Error(`YAML nesting depth exceeded maximum (${MAX_YAML_DEPTH}).`)
  }
  const s = text.trim()
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    return splitFlowItems(inner).map((item) => parseScalar(item, depth + 1))
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim()
    if (!inner) return {}
    const obj: Record<string, unknown> = {}
    for (const entry of splitFlowItems(inner)) {
      const colon = findMappingColon(entry, true)
      if (colon > 0) {
        const k = String(parseScalar(entry.slice(0, colon), depth + 1))
        const val = parseScalar(entry.slice(colon + 1), depth + 1)
        if (!FORBIDDEN_KEYS.has(k)) {
          obj[k] = val
        }
      }
    }
    return obj
  }
  return parseScalar(s, depth + 1)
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

function sanitizeJsonValue(val: unknown, depth = 0): unknown {
  if (depth > MAX_YAML_DEPTH) {
    throw new Error(`YAML nesting depth exceeded maximum (${MAX_YAML_DEPTH}).`)
  }
  if (val === null || val === undefined || typeof val !== 'object') return val
  if (Array.isArray(val)) return val.map((item) => sanitizeJsonValue(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    out[k] = sanitizeJsonValue(v, depth + 1)
  }
  return out
}

function updateFlowDepth(
  text: string,
  state: { depth: number; quote: "'" | '"' | null }
): void {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (state.quote) {
      if (ch === '\\' && state.quote === '"') {
        i++
      } else if (ch === state.quote) {
        state.quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      state.quote = ch
    } else if (ch === '{' || ch === '[') {
      state.depth++
    } else if (ch === '}' || ch === ']') {
      state.depth--
    }
  }
}

export function parseSimpleYaml(input: string): unknown {
  const safeInput = typeof input === 'string' ? input : String(input ?? '')
  const noBom = safeInput.replace(/^\uFEFF+/, '')
  const trimmed = noBom.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return sanitizeJsonValue(JSON.parse(trimmed), 0)
    } catch {
      const collapsed = trimmed.replace(/\r\n|\r/g, '\n').split('\n').map((l) => stripInlineComment(l).trim()).join(' ').trim()
      if ((collapsed.startsWith('{') && collapsed.endsWith('}')) || (collapsed.startsWith('[') && collapsed.endsWith(']'))) {
        return parseFlow(collapsed, 0)
      }
      throw new Error('Invalid JSON/YAML flow document.')
    }
  }

  const rawLines = noBom.replace(/\r\n|\r/g, '\n').split('\n')
  const lines: RawYamlLine[] = rawLines.map((raw) => {
    const isDocMarker = /^---\s*$/.test(raw) || /^\.\.\.\s*$/.test(raw)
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

  function parseBlock(depth: number): unknown {
    if (depth > MAX_YAML_DEPTH) {
      throw new Error(`YAML nesting depth exceeded maximum (${MAX_YAML_DEPTH}).`)
    }
    skipIgnored()
    if (pos >= lines.length) return null
    if (lines[pos].text.startsWith('- ') || lines[pos].text === '-') {
      return parseSequence(lines[pos].indent, depth + 1)
    }
    return parseMapping(lines[pos].indent, depth + 1)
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
    const flowState: { depth: number; quote: "'" | '"' | null } = { depth: 0, quote: null }
    if (isFlow) {
      updateFlowDepth(acc, flowState)
      if (flowState.depth <= 0 && !flowState.quote) {
        return acc
      }
    }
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
      if (isFlow) {
        updateFlowDepth(next.text, flowState)
        if (flowState.depth <= 0 && !flowState.quote) {
          break
        }
      }
    }
    return acc
  }

  function parseSequence(seqIndent: number, depth: number): unknown[] {
    if (depth > MAX_YAML_DEPTH) {
      throw new Error(`YAML nesting depth exceeded maximum (${MAX_YAML_DEPTH}).`)
    }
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
          arr.push(parseBlock(depth + 1))
        } else {
          arr.push(null)
        }
        continue
      }
      const colon = findMappingColon(rest)
      if (colon > 0) {
        const obj: Record<string, unknown> = {}
        const key = String(parseScalar(rest.slice(0, colon), depth + 1))
        const valPart = rest.slice(colon + 1).trim()
        let val: unknown
        if (BLOCK_SCALAR_RE.test(valPart)) {
          val = parseMultilineScalar(seqIndent, valPart)
        } else if (valPart) {
          val = parseScalar(collectWrappedPlainOrFlow(valPart, seqIndent + 2), depth + 1)
        } else {
          skipIgnored()
          if (pos < lines.length && lines[pos].indent >= seqIndent + 2) {
            if (lines[pos].text.startsWith('- ') || lines[pos].text === '-') {
              val = parseSequence(lines[pos].indent, depth + 1)
            } else if (lines[pos].indent > seqIndent + 2) {
              val = parseBlock(depth + 1)
            } else {
              val = null
            }
          } else {
            val = null
          }
        }
        if (!FORBIDDEN_KEYS.has(key)) {
          obj[key] = val
        }
        skipIgnored()
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          const extra = parseMapping(lines[pos].indent, depth + 1)
          if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
            for (const [ek, ev] of Object.entries(extra)) {
              if (!FORBIDDEN_KEYS.has(ek)) obj[ek] = ev
            }
          }
        }
        arr.push(obj)
      } else {
        arr.push(parseScalar(collectWrappedPlainOrFlow(rest, seqIndent), depth + 1))
      }
    }
    return arr
  }

  function parseMapping(mapIndent: number, depth: number): Record<string, unknown> {
    if (depth > MAX_YAML_DEPTH) {
      throw new Error(`YAML nesting depth exceeded maximum (${MAX_YAML_DEPTH}).`)
    }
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
      const key = String(parseScalar(cur.text.slice(0, colon), depth + 1))
      const valPart = cur.text.slice(colon + 1).trim()
      pos++

      let val: unknown
      if (BLOCK_SCALAR_RE.test(valPart)) {
        val = parseMultilineScalar(mapIndent, valPart)
      } else if (valPart) {
        val = parseScalar(collectWrappedPlainOrFlow(valPart, mapIndent), depth + 1)
      } else {
        skipIgnored()
        if (pos < lines.length && lines[pos].indent > mapIndent) {
          val = parseBlock(depth + 1)
        } else if (
          pos < lines.length &&
          lines[pos].indent === mapIndent &&
          (lines[pos].text.startsWith('- ') || lines[pos].text === '-')
        ) {
          val = parseSequence(mapIndent, depth + 1)
        } else {
          val = null
        }
      }
      if (!FORBIDDEN_KEYS.has(key)) {
        obj[key] = val
      }
    }
    return obj
  }

  skipIgnored()
  if (pos >= lines.length) return {}
  return parseBlock(0)
}
