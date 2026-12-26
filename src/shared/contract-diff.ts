import type { ContractChange, ContractReport, GoldenSnapshot, HttpResponseRecord } from './types'

type SchemaNode =
  | { kind: 'primitive'; type: 'string' | 'number' | 'boolean' | 'null' }
  | { kind: 'array'; item: SchemaNode | null }
  | { kind: 'object'; fields: Record<string, SchemaNode> }

function mergeObjectNodes(a: SchemaNode, b: SchemaNode): SchemaNode {
  if (a.kind === 'primitive' && a.type === 'null') return b
  if (b.kind === 'primitive' && b.type === 'null') return a
  if (a.kind === 'object' && b.kind === 'object') {
    const merged: Record<string, SchemaNode> = Object.create(null)
    for (const [k, v] of Object.entries(a.fields)) merged[k] = v
    for (const [k, v] of Object.entries(b.fields)) {
      merged[k] = Object.prototype.hasOwnProperty.call(merged, k)
        ? mergeObjectNodes(merged[k], v)
        : v
    }
    return { kind: 'object', fields: merged }
  }
  return a
}

function inferSchema(value: unknown, depth = 0): SchemaNode {
  if (depth > 16 || value === null || value === undefined) {
    return { kind: 'primitive', type: 'null' }
  }
  if (typeof value === 'string') return { kind: 'primitive', type: 'string' }
  if (typeof value === 'number') return { kind: 'primitive', type: 'number' }
  if (typeof value === 'boolean') return { kind: 'primitive', type: 'boolean' }
  if (Array.isArray(value)) {
    const sampleCount = Math.min(value.length, 20)
    let mergedItem: SchemaNode | null = null
    for (let i = 0; i < sampleCount; i++) {
      const node = inferSchema(value[i], depth + 1)
      mergedItem = mergedItem ? mergeObjectNodes(mergedItem, node) : node
    }
    return {
      kind: 'array',
      item: mergedItem
    }
  }
  const fields: Record<string, SchemaNode> = Object.create(null)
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
      if (!Object.prototype.hasOwnProperty.call(cur.fields, k)) {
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
      if (!Object.prototype.hasOwnProperty.call(base.fields, k)) {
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
  } else if (!baseParsed && curParsed) {
    changes.push({
      severity: 'breaking',
      path: '$',
      kind: 'type-changed',
      expected: 'non-json',
      actual: 'json'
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
  const cleanUrl = url.trim().split(/[?#]/)[0].replace(/\/+$/, '')
  return `${method.toUpperCase()} ${cleanUrl}`
}
