/**
 * Zero-dependency generators converting any live JSON response into:
 * - TypeScript `export interface` declarations
 * - Zod validation schemas (`z.object(...)` + `z.infer`)
 * - JSON Schema Draft 2020-12 documents
 *
 * Strictly erasable TypeScript, zero `node:*` imports.
 */

const MAX_DEPTH = 16
const MAX_ARRAY_SAMPLE = 200
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const RESERVED_TS_TYPE_NAMES = new Set([
  'Record',
  'Array',
  'ReadonlyArray',
  'Partial',
  'Required',
  'Readonly',
  'Pick',
  'Omit',
  'Exclude',
  'Extract',
  'NonNullable',
  'Parameters',
  'ReturnType',
  'InstanceType',
  'Promise',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Date',
  'RegExp',
  'Object',
  'Function',
  'Error',
  'Symbol',
  'BigInt',
  'String',
  'Number',
  'Boolean',
  'Uint8Array',
  'ArrayBuffer'
])

const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
const URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i
const TS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/

type StringFormat = 'date-time' | 'uuid' | 'email' | 'uri'

interface FieldSchema {
  node: SchemaNode
  optional: boolean
}

type SchemaNode =
  | { kind: 'string'; format?: StringFormat }
  | { kind: 'number'; isInteger: boolean }
  | { kind: 'boolean' }
  | { kind: 'null' }
  | { kind: 'unknown' }
  | { kind: 'array'; element: SchemaNode }
  | { kind: 'object'; fields: Map<string, FieldSchema> }
  | { kind: 'union'; variants: SchemaNode[] }

function detectStringFormat(val: string): StringFormat | undefined {
  if (val.length < 5 || val.length > 256) return undefined
  if (ISO_DATETIME_RE.test(val)) return 'date-time'
  if (UUID_RE.test(val)) return 'uuid'
  if (URL_RE.test(val)) return 'uri'
  if (EMAIL_RE.test(val)) return 'email'
  return undefined
}

function parseJsonOrThrow(jsonText: string): unknown {
  const trimmed = (jsonText || '').replace(/^\uFEFF/, '').trim()
  if (!trimmed) {
    throw new Error('Response body is empty. Send a JSON request first.')
  }
  try {
    return JSON.parse(trimmed)
  } catch (err) {
    throw new Error(
      `Invalid JSON payload: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    )
  }
}

function sanitizePascalName(raw: string, fallback = 'Response'): string {
  const words = (raw || '')
    .replace(/[^A-Za-z0-9_$]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return fallback
  const pascal = words
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('')
  return /^[0-9]/.test(pascal) ? `T${pascal}` : pascal
}

function singularizeName(name: string): string {
  if (name.length > 4 && name.endsWith('ies')) return `${name.slice(0, -3)}y`
  if (name.length > 3 && name.endsWith('ses')) return name.slice(0, -2)
  if (name.length > 2 && name.endsWith('s') && !name.endsWith('ss')) return name.slice(0, -1)
  return `${name}Item`
}

function formatPropKey(key: string): string {
  return TS_IDENT_RE.test(key) ? key : JSON.stringify(key)
}

function flattenUnionVariants(nodes: SchemaNode[]): SchemaNode[] {
  const out: SchemaNode[] = []
  for (const n of nodes) {
    if (n.kind === 'union') {
      out.push(...flattenUnionVariants(n.variants))
    } else {
      out.push(n)
    }
  }
  return out
}

function mergeNodes(a: SchemaNode, b: SchemaNode, depth: number): SchemaNode {
  if (depth > MAX_DEPTH) return { kind: 'unknown' }
  if (a.kind === 'unknown') return b
  if (b.kind === 'unknown') return a

  if (a.kind === 'string' && b.kind === 'string') {
    return a.format && a.format === b.format
      ? { kind: 'string', format: a.format }
      : { kind: 'string' }
  }
  if (a.kind === 'number' && b.kind === 'number') {
    return { kind: 'number', isInteger: a.isInteger && b.isInteger }
  }
  if (a.kind === 'boolean' && b.kind === 'boolean') return { kind: 'boolean' }
  if (a.kind === 'null' && b.kind === 'null') return { kind: 'null' }

  if (a.kind === 'array' && b.kind === 'array') {
    return { kind: 'array', element: mergeNodes(a.element, b.element, depth + 1) }
  }

  if (a.kind === 'object' && b.kind === 'object') {
    const fields = new Map<string, FieldSchema>()
    for (const [k, fa] of a.fields.entries()) {
      const fb = b.fields.get(k)
      if (fb) {
        fields.set(k, {
          node: mergeNodes(fa.node, fb.node, depth + 1),
          optional: fa.optional || fb.optional
        })
      } else {
        fields.set(k, { node: fa.node, optional: true })
      }
    }
    for (const [k, fb] of b.fields.entries()) {
      if (!a.fields.has(k)) {
        fields.set(k, { node: fb.node, optional: true })
      }
    }
    return { kind: 'object', fields }
  }

  // Merge into deduplicated union
  const flat = flattenUnionVariants([a, b])
  const merged: SchemaNode[] = []
  for (const cand of flat) {
    const existingIdx = merged.findIndex((m) => m.kind === cand.kind)
    if (existingIdx >= 0) {
      merged[existingIdx] = mergeNodes(merged[existingIdx], cand, depth + 1)
    } else {
      merged.push(cand)
    }
  }
  if (merged.length === 1) return merged[0]
  return { kind: 'union', variants: merged }
}

function inferSchema(value: unknown, depth = 0): SchemaNode {
  if (depth > MAX_DEPTH) return { kind: 'unknown' }
  if (value === null) return { kind: 'null' }
  if (value === undefined) return { kind: 'unknown' }

  const t = typeof value
  if (t === 'string') {
    const fmt = detectStringFormat(value as string)
    return fmt ? { kind: 'string', format: fmt } : { kind: 'string' }
  }
  if (t === 'number') {
    return { kind: 'number', isInteger: Number.isInteger(value as number) }
  }
  if (t === 'boolean') return { kind: 'boolean' }

  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: 'array', element: { kind: 'unknown' } }
    const limit = Math.min(value.length, MAX_ARRAY_SAMPLE)
    let element: SchemaNode | null = null
    for (let i = 0; i < limit; i++) {
      const itemNode = inferSchema(value[i], depth + 1)
      element = element ? mergeNodes(element, itemNode, depth + 1) : itemNode
    }
    return { kind: 'array', element: element || { kind: 'unknown' } }
  }

  if (t === 'object') {
    const fields = new Map<string, FieldSchema>()
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(k)) continue
      fields.set(k, {
        node: inferSchema(v, depth + 1),
        optional: false
      })
    }
    return { kind: 'object', fields }
  }

  return { kind: 'unknown' }
}

function splitNullable(node: SchemaNode): { base: SchemaNode; nullable: boolean } {
  if (node.kind !== 'union') return { base: node, nullable: false }
  const nonNull = node.variants.filter((v) => v.kind !== 'null')
  const hasNull = nonNull.length < node.variants.length
  if (!hasNull) return { base: node, nullable: false }
  if (nonNull.length === 0) return { base: { kind: 'null' }, nullable: false }
  if (nonNull.length === 1) return { base: nonNull[0], nullable: true }
  return { base: { kind: 'union', variants: nonNull }, nullable: true }
}

function avoidReservedTsName(name: string): string {
  return RESERVED_TS_TYPE_NAMES.has(name) ? `${name}Obj` : name
}

// --- 1. TypeScript Interface Generator ---

export function generateTypeScriptInterface(jsonText: string, rootName = 'Response'): string {
  const parsed = parseJsonOrThrow(jsonText)
  const rootNode = inferSchema(parsed)
  const cleanRoot = avoidReservedTsName(sanitizePascalName(rootName, 'Response'))
  const usedNames = new Set<string>([...RESERVED_TS_TYPE_NAMES, cleanRoot])
  const declarations: string[] = []

  const allocName = (hint: string): string => {
    const base = avoidReservedTsName(sanitizePascalName(hint, 'RecordItem'))
    if (!usedNames.has(base)) {
      usedNames.add(base)
      return base
    }
    let idx = 2
    while (usedNames.has(`${base}${idx}`)) idx += 1
    const next = `${base}${idx}`
    usedNames.add(next)
    return next
  }

  const emitObjectInterface = (
    name: string,
    fields: Map<string, FieldSchema>,
    depth: number
  ): string => {
    const lines: string[] = [`export interface ${name} {`]
    if (fields.size === 0) {
      lines.push('  [key: string]: unknown')
    } else {
      for (const [key, field] of fields.entries()) {
        const typeStr = renderTsType(field.node, key, depth + 1)
        const opt = field.optional ? '?' : ''
        lines.push(`  ${formatPropKey(key)}${opt}: ${typeStr}`)
      }
    }
    lines.push('}')
    return lines.join('\n')
  }

  const renderTsType = (node: SchemaNode, nameHint: string, depth: number): string => {
    if (depth > MAX_DEPTH) return 'unknown'
    switch (node.kind) {
      case 'string':
        return 'string'
      case 'number':
        return 'number'
      case 'boolean':
        return 'boolean'
      case 'null':
        return 'null'
      case 'unknown':
        return 'unknown'
      case 'array': {
        const inner = renderTsType(node.element, singularizeName(nameHint), depth + 1)
        return inner.includes(' | ') ? `(${inner})[]` : `${inner}[]`
      }
      case 'object': {
        if (node.fields.size === 0) return 'Record<string, unknown>'
        const ifaceName = allocName(nameHint)
        declarations.push(emitObjectInterface(ifaceName, node.fields, depth))
        return ifaceName
      }
      case 'union': {
        const parts = node.variants.map((v) => renderTsType(v, nameHint, depth + 1))
        return Array.from(new Set(parts)).join(' | ')
      }
    }
  }

  if (rootNode.kind === 'object') {
    const rootDecl = emitObjectInterface(cleanRoot, rootNode.fields, 0)
    declarations.push(rootDecl)
    return declarations.join('\n\n')
  }

  const rootType = renderTsType(rootNode, singularizeName(cleanRoot), 0)
  declarations.push(`export type ${cleanRoot} = ${rootType}`)
  return declarations.join('\n\n')
}

// --- 2. Zod Schema Generator ---

export function generateZodSchema(jsonText: string, rootName = 'Response'): string {
  const parsed = parseJsonOrThrow(jsonText)
  const rootNode = inferSchema(parsed)
  const cleanRoot = avoidReservedTsName(sanitizePascalName(rootName, 'Response'))

  const renderZod = (node: SchemaNode, indent: number, depth: number): string => {
    if (depth > MAX_DEPTH) return 'z.unknown()'
    const { base, nullable } = splitNullable(node)
    const pad = '  '.repeat(indent)
    const childPad = '  '.repeat(indent + 1)

    let expr: string
    switch (base.kind) {
      case 'string':
        if (base.format === 'date-time') expr = 'z.string().datetime()'
        else if (base.format === 'uuid') expr = 'z.string().uuid()'
        else if (base.format === 'email') expr = 'z.string().email()'
        else if (base.format === 'uri') expr = 'z.string().url()'
        else expr = 'z.string()'
        break
      case 'number':
        expr = base.isInteger ? 'z.number().int()' : 'z.number()'
        break
      case 'boolean':
        expr = 'z.boolean()'
        break
      case 'null':
        expr = 'z.null()'
        break
      case 'unknown':
        expr = 'z.unknown()'
        break
      case 'array':
        expr = `z.array(${renderZod(base.element, indent, depth + 1)})`
        break
      case 'object': {
        if (base.fields.size === 0) {
          expr = 'z.record(z.string(), z.unknown())'
        } else {
          const lines: string[] = []
          for (const [k, field] of base.fields.entries()) {
            const valExpr = renderZod(field.node, indent + 1, depth + 1)
            const suffixed = field.optional ? `${valExpr}.optional()` : valExpr
            lines.push(`${childPad}${formatPropKey(k)}: ${suffixed},`)
          }
          expr = `z.object({\n${lines.join('\n')}\n${pad}})`
        }
        break
      }
      case 'union': {
        const items = base.variants.map((v) => renderZod(v, indent, depth + 1))
        expr = `z.union([${items.join(', ')}])`
        break
      }
    }

    return nullable ? `${expr}.nullable()` : expr
  }

  const schemaName = `${cleanRoot}Schema`
  return [
    `import { z } from 'zod'`,
    ``,
    `export const ${schemaName} = ${renderZod(rootNode, 0, 0)}`,
    ``,
    `export type ${cleanRoot} = z.infer<typeof ${schemaName}>`
  ].join('\n')
}

// --- 3. JSON Schema Draft 2020-12 Generator ---

export function generateJsonSchema(jsonText: string, title = 'Response'): string {
  const parsed = parseJsonOrThrow(jsonText)
  const rootNode = inferSchema(parsed)
  const cleanTitle = (title || 'Response').trim() || 'Response'

  const renderSchema = (node: SchemaNode, depth: number): Record<string, unknown> => {
    if (depth > MAX_DEPTH) return {}
    const { base, nullable } = splitNullable(node)

    const withNullable = (s: Record<string, unknown>): Record<string, unknown> => {
      if (!nullable) return s
      if (typeof s.type === 'string') {
        return { ...s, type: [s.type, 'null'] }
      }
      if (Array.isArray(s.anyOf)) {
        return { anyOf: [...s.anyOf, { type: 'null' }] }
      }
      return { anyOf: [s, { type: 'null' }] }
    }

    switch (base.kind) {
      case 'string':
        return withNullable({
          type: 'string',
          ...(base.format ? { format: base.format } : {})
        })
      case 'number':
        return withNullable({ type: base.isInteger ? 'integer' : 'number' })
      case 'boolean':
        return withNullable({ type: 'boolean' })
      case 'null':
        return { type: 'null' }
      case 'unknown':
        return {}
      case 'array':
        return withNullable({
          type: 'array',
          items: renderSchema(base.element, depth + 1)
        })
      case 'object': {
        const properties: Record<string, unknown> = {}
        const required: string[] = []
        for (const [k, field] of base.fields.entries()) {
          properties[k] = renderSchema(field.node, depth + 1)
          if (!field.optional) required.push(k)
        }
        return withNullable({
          type: 'object',
          properties,
          ...(required.length > 0 ? { required } : {})
        })
      }
      case 'union': {
        const subSchemas = base.variants.map((v) => renderSchema(v, depth + 1))
        if (nullable) subSchemas.push({ type: 'null' })
        return { anyOf: subSchemas }
      }
    }
  }

  const rootObj: Record<string, unknown> = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: cleanTitle,
    ...renderSchema(rootNode, 0)
  }
  return JSON.stringify(rootObj, null, 2)
}

export type ResponseSchemaFormat = 'typescript' | 'zod' | 'json-schema'

export function generateResponseSchema(
  format: ResponseSchemaFormat,
  jsonText: string,
  rootName = 'Response'
): string {
  if (format === 'zod') return generateZodSchema(jsonText, rootName)
  if (format === 'json-schema') return generateJsonSchema(jsonText, rootName)
  return generateTypeScriptInterface(jsonText, rootName)
}
