import type { ContractChange, ContractReport, GoldenSnapshot, HttpResponseRecord } from './types'

type SchemaNode =
  | { kind: 'primitive'; type: 'string' | 'number' | 'boolean' | 'null' }
  | { kind: 'array'; item: SchemaNode | null }
  | { kind: 'object'; fields: Record<string, SchemaNode> }

function inferSchema(value: unknown, depth = 0): SchemaNode {
  if (depth > 8 || value === null || value === undefined) {
    return { kind: 'primitive', type: 'null' }
  }
  if (typeof value === 'string') return { kind: 'primitive', type: 'string' }
  if (typeof value === 'number') return { kind: 'primitive', type: 'number' }
  if (typeof value === 'boolean') return { kind: 'primitive', type: 'boolean' }
  if (Array.isArray(value)) {
    return {
      kind: 'array',
      item: value.length > 0 ? inferSchema(value[0], depth + 1) : null
    }
  }
  const fields: Record<string, SchemaNode> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    fields[k] = inferSchema(v, depth + 1)
  }
  return { kind: 'object', fields }
}

function describeNode(n: SchemaNode | null): string {
  if (!n) return 'empty'
  if (n.kind === 'primitive') return n.type
  if (n.kind === 'array') return `array<${describeNode(n.item)}>`
  return 'object'
}

function compareNodes(
  base: SchemaNode,
  cur: SchemaNode,
  path: string,
  changes: ContractChange[]
): void {
  if (base.kind !== cur.kind) {
    changes.push({
      severity: 'breaking',
      path,
      kind: 'type-changed',
      expected: describeNode(base),
      actual: describeNode(cur)
    })
    return
  }

  if (base.kind === 'primitive' && cur.kind === 'primitive') {
    if (base.type !== cur.type) {
      changes.push({
        severity: 'breaking',
        path,
        kind: 'type-changed',
        expected: base.type,
        actual: cur.type
      })
    }
    return
  }

  if (base.kind === 'array' && cur.kind === 'array') {
    if (base.item && cur.item) {
      compareNodes(base.item, cur.item, `${path}[]`, changes)
    }
    return
  }

  if (base.kind === 'object' && cur.kind === 'object') {
    for (const [k, bChild] of Object.entries(base.fields)) {
      const nextPath = `${path}.${k}`
      if (!(k in cur.fields)) {
        changes.push({
          severity: 'breaking',
          path: nextPath,
          kind: 'removed',
          expected: describeNode(bChild),
          actual: '(missing)'
        })
      } else {
        compareNodes(bChild, cur.fields[k], nextPath, changes)
      }
    }
    for (const [k, cChild] of Object.entries(cur.fields)) {
      if (!(k in base.fields)) {
        changes.push({
          severity: 'non-breaking',
          path: `${path}.${k}`,
          kind: 'added',
          expected: '(absent)',
          actual: describeNode(cChild)
        })
      }
    }
  }
}

export function compareAgainstGolden(
  golden: GoldenSnapshot,
  current: HttpResponseRecord
): ContractReport {
  const changes: ContractChange[] = []

  if (golden.status !== current.status) {
    changes.push({
      severity: 'breaking',
      path: '$status',
      kind: 'status-changed',
      expected: String(golden.status),
      actual: String(current.status)
    })
  }

  let baseJson: unknown
  let curJson: unknown
  let baseParsed = false
  let curParsed = false
  try {
    baseJson = JSON.parse(golden.body)
    baseParsed = true
  } catch {
    baseParsed = false
  }
  try {
    curJson = JSON.parse(current.body)
    curParsed = true
  } catch {
    curParsed = false
  }

  if (baseParsed && curParsed) {
    compareNodes(inferSchema(baseJson), inferSchema(curJson), '$', changes)
  } else if (baseParsed && !curParsed) {
    changes.push({
      severity: 'breaking',
      path: '$',
      kind: 'type-changed',
      expected: 'json',
      actual: 'non-json'
    })
  }

  const breakingCount = changes.filter((c) => c.severity === 'breaking').length
  const nonBreakingCount = changes.filter((c) => c.severity === 'non-breaking').length
  return {
    goldenKey: golden.key,
    breakingCount,
    nonBreakingCount,
    changes
  }
}

export function endpointContractKey(method: string, url: string): string {
  const cleanUrl = url.trim().split('?')[0].replace(/\/+$/, '')
  return `${method.toUpperCase()} ${cleanUrl}`
}
