import { createIcon } from '../../shared/icons'
import { copyText, showToast } from '../../shared/styles'
import type { GraphqlFieldSummary, GraphqlSchemaSummary } from '../../shared/types'
import { debounce, renderTruncationNotice } from '../../shared/ui-components'

export type GraphqlOpKind = 'query' | 'mutation' | 'subscription'

export type SchemaExplorerSection = 'all' | 'queries' | 'mutations' | 'subscriptions' | 'types'

export interface GraphqlExtendedFieldSummary extends GraphqlFieldSummary {
  isDeprecated?: boolean
  deprecationReason?: string
}

export interface GraphqlExtendedSchemaSummary extends GraphqlSchemaSummary {
  subscriptions?: GraphqlExtendedFieldSummary[]
}

export interface SchemaExplorerOptions {
  schema: GraphqlExtendedSchemaSummary | null
  introspecting?: boolean
  locked?: boolean
  filterText: string
  activeSection?: SchemaExplorerSection
  onFilterChange: (next: string) => void
  onSectionChange?: (next: SchemaExplorerSection) => void
  onInsertSnippet: (
    snippet: string,
    sampleVarsJson: string,
    kind: GraphqlOpKind,
    fieldName: string
  ) => void
  onIntrospect?: () => void
}

const SCALAR_TYPES = new Set([
  'String',
  'Int',
  'Float',
  'Boolean',
  'ID',
  'JSON',
  'DateTime',
  'Date',
  'Time',
  'UUID',
  'BigInt',
  'Upload'
])

function unwrapTypeName(typeStr: string): string {
  return typeStr.replace(/[[\]!]/g, '').trim()
}

function parseTypeFieldLine(line: string): { name: string; returnType: string } | null {
  const colonIdx = line.lastIndexOf(':')
  if (colonIdx <= 0) return null
  const left = line.slice(0, colonIdx).trim()
  const parenIdx = left.indexOf('(')
  const name = (parenIdx >= 0 ? left.slice(0, parenIdx) : left).trim()
  const returnType = line.slice(colonIdx + 1).trim()
  if (!name) return null
  return { name, returnType }
}

function buildSelectionSetDepth(
  schema: GraphqlExtendedSchemaSummary,
  returnType: string,
  depth: number,
  visited: Set<string>,
  indentLevel: number
): string {
  const baseName = unwrapTypeName(returnType)
  if (!baseName || SCALAR_TYPES.has(baseName)) return ''
  const typeDef = schema.types.find((t) => t.name === baseName)
  if (typeDef?.kind === 'ENUM' || typeDef?.kind === 'SCALAR') return ''

  const pad = '  '.repeat(indentLevel)
  const innerPad = '  '.repeat(indentLevel + 1)

  if (!typeDef || typeDef.fields.length === 0 || visited.has(baseName)) {
    return ` {\n${innerPad}__typename\n${pad}}`
  }

  const nextVisited = new Set(visited)
  nextVisited.add(baseName)

  const scalarSelections: string[] = []
  const objectSelections: string[] = []

  for (const rawField of typeDef.fields) {
    const parsed = parseTypeFieldLine(rawField)
    if (!parsed) continue
    const childBase = unwrapTypeName(parsed.returnType)
    const childDef = schema.types.find((t) => t.name === childBase)
    const isLeaf =
      SCALAR_TYPES.has(childBase) ||
      childDef?.kind === 'ENUM' ||
      childDef?.kind === 'SCALAR'

    if (isLeaf) {
      if (scalarSelections.length < 6) scalarSelections.push(`${innerPad}${parsed.name}`)
    } else if (depth < 2 && objectSelections.length < 2 && !nextVisited.has(childBase)) {
      const sub = buildSelectionSetDepth(
        schema,
        parsed.returnType,
        depth + 1,
        nextVisited,
        indentLevel + 1
      )
      if (sub) objectSelections.push(`${innerPad}${parsed.name}${sub}`)
    }
  }

  const picked = [...scalarSelections, ...objectSelections]
  if (picked.length === 0) {
    return ` {\n${innerPad}__typename\n${pad}}`
  }
  return ` {\n${picked.join('\n')}\n${pad}}`
}

function sampleValueForGraphqlType(
  schema: GraphqlExtendedSchemaSummary,
  typeStr: string,
  depth = 0
): unknown {
  const clean = typeStr.replace(/!$/g, '').trim()
  if (clean.startsWith('[')) return []
  const base = unwrapTypeName(clean)
  if (base === 'Int' || base === 'Float') return 0
  if (base === 'Boolean') return false
  if (base === 'String' || base === 'ID') return ''

  const typeDef = schema.types.find((t) => t.name === base)
  if (typeDef?.kind === 'ENUM' && typeDef.fields.length > 0) {
    return typeDef.fields[0].split(':')[0].trim()
  }
  if (typeDef?.kind === 'INPUT_OBJECT' && depth < 2) {
    const obj: Record<string, unknown> = {}
    for (const rawField of typeDef.fields.slice(0, 6)) {
      const parsed = parseTypeFieldLine(rawField)
      if (parsed) {
        obj[parsed.name] = sampleValueForGraphqlType(schema, parsed.returnType, depth + 1)
      }
    }
    return obj
  }
  return null
}

function toOperationName(fieldName: string): string {
  const clean = fieldName.replace(/[^A-Za-z0-9_]/g, '')
  if (!clean) return 'Operation'
  return `${clean[0].toUpperCase()}${clean.slice(1)}`
}

/**
 * Pure builder turning any introspected Query, Mutation, or Subscription field into a
 * ready-to-run operation snippet (depth-2 field selection + typed `$arg` variables JSON).
 */
export function buildGraphqlOperationSnippet(
  schema: GraphqlExtendedSchemaSummary,
  kind: GraphqlOpKind,
  field: GraphqlFieldSummary
): { snippet: string; sampleVarsJson: string } {
  const opName = toOperationName(field.name)
  const opDef =
    field.args.length > 0
      ? `(${field.args.map((a) => `$${a.name}: ${a.type}`).join(', ')})`
      : ''
  const callArgs =
    field.args.length > 0
      ? `(${field.args.map((a) => `${a.name}: $${a.name}`).join(', ')})`
      : ''
  const selSet = buildSelectionSetDepth(schema, field.returnType, 1, new Set(), 1)
  const snippet = `${kind} ${opName}${opDef} {\n  ${field.name}${callArgs}${selSet}\n}`

  const varsObj: Record<string, unknown> = {}
  for (const a of field.args) {
    varsObj[a.name] = sampleValueForGraphqlType(schema, a.type, 0)
  }
  const sampleVarsJson = field.args.length > 0 ? JSON.stringify(varsObj, null, 2) : '{}'
  return { snippet, sampleVarsJson }
}

/**
 * Searchable interactive GraphQL Schema Explorer supporting Queries, Mutations,
 * Subscriptions, and Types with 1-click operation builder insertion.
 */
export function renderSchemaExplorer(opts: SchemaExplorerOptions): HTMLDivElement {
  const root = document.createElement('div')
  root.className = 'stack'

  if (opts.introspecting) {
    const loading = document.createElement('div')
    loading.className = 'empty-state card'
    loading.setAttribute('aria-live', 'polite')
    loading.append(createIcon('spinner', 18))
    const span = document.createElement('span')
    span.textContent = 'Introspecting GraphQL schema…'
    loading.append(span)
    root.append(loading)
    return root
  }

  const schema = opts.schema
  if (!schema) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    empty.append(createIcon('layers', 18))
    const strong = document.createElement('strong')
    strong.textContent = 'No schema loaded yet'
    const span = document.createElement('span')
    span.textContent =
      'Click Introspect to browse Queries, Mutations, Subscriptions, and Types with 1-click operation generation.'
    empty.append(strong, span)
    if (opts.onIntrospect) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'sm primary'
      btn.textContent = 'Introspect Schema'
      btn.addEventListener('click', () => opts.onIntrospect?.())
      empty.append(btn)
    }
    root.append(empty)
    return root
  }

  const subscriptions = schema.subscriptions || []
  let activeSection: SchemaExplorerSection = opts.activeSection || 'all'
  let currentFilter = opts.filterText

  // Filter input + section switcher
  const filterInp = document.createElement('input')
  filterInp.type = 'search'
  filterInp.placeholder = 'Filter queries, mutations, subscriptions, or types…'
  filterInp.setAttribute('aria-label', 'Filter GraphQL schema')
  filterInp.value = currentFilter

  const secRow = document.createElement('div')
  secRow.className = 'row wrap'
  const secSeg = document.createElement('div')
  secSeg.className = 'segmented'
  const sections: [SchemaExplorerSection, string][] = [
    ['all', 'All'],
    ['queries', `Q (${schema.queries.length})`],
    ['mutations', `M (${schema.mutations.length})`],
    ...(subscriptions.length > 0
      ? ([['subscriptions', `S (${subscriptions.length})`]] as [SchemaExplorerSection, string][])
      : []),
    ['types', `Types (${schema.types.length})`]
  ]

  const secButtons: { id: SchemaExplorerSection; btn: HTMLButtonElement }[] = []
  for (const [secId, label] of sections) {
    const b = document.createElement('button')
    b.type = 'button'
    b.setAttribute('aria-pressed', String(activeSection === secId))
    b.textContent = label
    b.addEventListener('click', () => {
      activeSection = secId
      for (const item of secButtons) {
        item.btn.setAttribute('aria-pressed', String(item.id === activeSection))
      }
      opts.onSectionChange?.(secId)
      renderResults()
    })
    secButtons.push({ id: secId, btn: b })
    secSeg.append(b)
  }
  secRow.append(secSeg)

  const resultsBox = document.createElement('div')
  resultsBox.className = 'stack'

  const renderResults = () => {
    resultsBox.textContent = ''
    const q = currentFilter.trim().toLowerCase()
    let renderedAny = false

    const addOpSection = (
      kind: GraphqlOpKind,
      secKey: SchemaExplorerSection,
      heading: string,
      badgeCode: string,
      badgeClass: string,
      list: GraphqlExtendedFieldSummary[]
    ) => {
      if (activeSection !== 'all' && activeSection !== secKey) return
      const filtered = list.filter(
        (f) =>
          !q ||
          f.name.toLowerCase().includes(q) ||
          (f.description || '').toLowerCase().includes(q) ||
          f.returnType.toLowerCase().includes(q) ||
          f.args.some((a) => a.name.toLowerCase().includes(q))
      )
      if (filtered.length === 0) return
      renderedAny = true

      const hdr = document.createElement('strong')
      hdr.style.fontSize = '0.75rem'
      hdr.textContent = `${heading} (${filtered.length})`
      resultsBox.append(hdr)

      const frag = document.createDocumentFragment()
      filtered.slice(0, 60).forEach((f, idx) => {
        const rowWrap = document.createElement('div')
        rowWrap.className = `stack-sm${idx >= 40 ? ' cv-row' : ''}`

        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'list-item sm'
        btn.disabled = Boolean(opts.locked)
        btn.title = f.description
          ? `${f.name}: ${f.returnType} — ${f.description}`
          : `Click to insert ${kind} ${f.name}`

        const badge = document.createElement('span')
        badge.className = `badge ${badgeClass}`
        badge.textContent = badgeCode

        const argsStr = f.args.map((a) => `${a.name}: ${a.type}`).join(', ')
        const nameSpan = document.createElement('span')
        nameSpan.className = 'mono truncate grow'
        nameSpan.textContent = argsStr ? `${f.name}(${argsStr})` : f.name

        btn.append(badge, nameSpan)

        if (f.isDeprecated) {
          const depB = document.createElement('span')
          depB.className = 'badge st-4xx'
          depB.textContent = 'Deprecated'
          if (f.deprecationReason) depB.title = f.deprecationReason
          btn.append(depB)
        }

        const retSpan = document.createElement('span')
        retSpan.className = 'mono muted'
        retSpan.textContent = f.returnType
        btn.append(retSpan)

        btn.addEventListener('click', () => {
          if (opts.locked) return
          const { snippet, sampleVarsJson } = buildGraphqlOperationSnippet(schema, kind, f)
          opts.onInsertSnippet(snippet, sampleVarsJson, kind, f.name)
        })
        rowWrap.append(btn)

        if (f.description) {
          const descEl = document.createElement('div')
          descEl.className = 'muted truncate'
          descEl.style.cssText = 'font-size:0.75rem;padding-inline-start:32px;'
          descEl.title = f.description
          descEl.textContent = f.description
          rowWrap.append(descEl)
        }

        frag.append(rowWrap)
      })
      resultsBox.append(frag)

      if (filtered.length > 60) {
        resultsBox.append(renderTruncationNotice(60, filtered.length, heading.toLowerCase()))
      }
    }

    addOpSection('query', 'queries', 'Queries', 'Q', 'm-GET', schema.queries)
    addOpSection('mutation', 'mutations', 'Mutations', 'M', 'm-POST', schema.mutations)
    addOpSection('subscription', 'subscriptions', 'Subscriptions', 'S', 'm-PATCH', subscriptions)

    if (activeSection === 'all' || activeSection === 'types') {
      const matchingTypes = schema.types.filter(
        (t) =>
          !q ||
          t.name.toLowerCase().includes(q) ||
          t.fields.some((f) => f.toLowerCase().includes(q))
      )
      if (matchingTypes.length > 0) {
        renderedAny = true
        const tHdr = document.createElement('strong')
        tHdr.style.fontSize = '0.75rem'
        tHdr.textContent = `Types (${matchingTypes.length})`
        resultsBox.append(tHdr)

        const frag = document.createDocumentFragment()
        matchingTypes.slice(0, 50).forEach((t, idx) => {
          const card = document.createElement('div')
          card.className = `card stack-sm${idx >= 40 ? ' cv-row' : ''}`
          card.style.padding = '7px 9px'

          const title = document.createElement('div')
          title.className = 'row wrap'
          const kBadge = document.createElement('span')
          kBadge.className = 'badge m-PUT'
          kBadge.textContent = t.kind
          const nEl = document.createElement('strong')
          nEl.className = 'mono grow'
          nEl.textContent = t.name
          const cpType = document.createElement('button')
          cpType.type = 'button'
          cpType.className = 'sm ghost'
          cpType.setAttribute('aria-label', `Copy type ${t.name}`)
          cpType.append(createIcon('copy', 12))
          cpType.addEventListener('click', async () => {
            await copyText(`${t.kind} ${t.name} {\n  ${t.fields.join('\n  ')}\n}`)
            showToast(`Copied type ${t.name}`, 'ok')
          })
          title.append(kBadge, nEl, cpType)
          card.append(title)

          if (t.fields.length > 0) {
            const fields = document.createElement('div')
            fields.className = 'mono muted'
            fields.style.fontSize = '0.75rem'
            fields.textContent = t.fields.join(', ')
            card.append(fields)
          }
          frag.append(card)
        })
        resultsBox.append(frag)

        if (matchingTypes.length > 50) {
          resultsBox.append(renderTruncationNotice(50, matchingTypes.length, 'types'))
        }
      }
    }

    if (!renderedAny) {
      const noMatch = document.createElement('div')
      noMatch.className = 'empty-state card'
      noMatch.textContent = currentFilter.trim()
        ? `No schema entries matching "${currentFilter}".`
        : 'No entries in this schema section.'
      resultsBox.append(noMatch)
    }
  }

  const debouncedFilter = debounce(() => {
    currentFilter = filterInp.value
    opts.onFilterChange(currentFilter)
    renderResults()
  }, 150)
  filterInp.addEventListener('input', debouncedFilter)

  renderResults()
  root.append(filterInp, secRow, resultsBox)
  return root
}
