import { createEmptyStateGraphic } from '../../shared/graphics'
import { createIcon, type IconName } from '../../shared/icons'
import type { GraphqlFieldSummary, GraphqlSchemaSummary } from '../../shared/types'
import { copyWithFeedback, debounce, renderTruncationNotice } from '../../shared/ui-components'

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
  return String(typeStr ?? '').replace(/[[\]!]/g, '').trim()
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

function typeKindBadgeInfo(kind: string): {
  code: string
  className: string
  icon: IconName
  chipClass: string
} {
  switch (kind) {
    case 'OBJECT':
      return { code: 'OBJ', className: 'm-PUT', icon: 'braces', chipClass: 'var-chip-file' }
    case 'INPUT_OBJECT':
      return { code: 'IN', className: 'm-POST', icon: 'sliders', chipClass: 'var-chip-env' }
    case 'ENUM':
      return { code: 'ENUM', className: 'm-PATCH', icon: 'list', chipClass: 'var-chip-secret' }
    case 'INTERFACE':
      return { code: 'IFACE', className: 'st-3xx', icon: 'layers', chipClass: 'var-chip-file' }
    case 'UNION':
      return { code: 'UNION', className: 'st-4xx', icon: 'gitCompare', chipClass: 'var-chip-secret' }
    case 'SCALAR':
      return { code: 'SCALAR', className: 'm-HEAD', icon: 'hash', chipClass: 'var-chip-dyn' }
    default:
      return { code: kind, className: 'm-PUT', icon: 'braces', chipClass: 'var-chip-file' }
  }
}

function createKindBadge(code: string, className: string, icon: IconName, title?: string): HTMLSpanElement {
  const badge = document.createElement('span')
  badge.className = `badge ${className}`
  if (title) badge.title = title
  badge.append(createIcon(icon, 11))
  const txt = document.createElement('span')
  txt.textContent = code
  badge.append(txt)
  return badge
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
    const empty = createEmptyStateGraphic('schema', {
      title: 'Introspect your GraphQL schema',
      subtitle:
        'Fetch __schema to browse Queries, Mutations, Subscriptions, and Types with 1-click operation insertion.',
      ...(opts.onIntrospect
        ? {
            actions: [
              {
                label: 'Introspect Schema',
                icon: 'compass',
                primary: true,
                onClick: () => opts.onIntrospect?.()
              }
            ]
          }
        : {})
    })
    empty.classList.add('card')
    root.append(empty)
    return root
  }

  const queries = Array.isArray(schema.queries) ? schema.queries : []
  const mutations = Array.isArray(schema.mutations) ? schema.mutations : []
  const subscriptions = Array.isArray(schema.subscriptions) ? schema.subscriptions : []
  const types = Array.isArray(schema.types) ? schema.types : []
  const typeMap = new Map(types.map((t) => [t.name, t]))
  let activeSection: SchemaExplorerSection = opts.activeSection || 'all'
  let currentFilter = opts.filterText
  let highlightedTypeName: string | null = null
  const typeCardRefs = new Map<string, HTMLDivElement>()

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
    ['queries', `Q (${queries.length})`],
    ['mutations', `M (${mutations.length})`],
    ...(subscriptions.length > 0
      ? ([['subscriptions', `S (${subscriptions.length})`]] as [SchemaExplorerSection, string][])
      : []),
    ['types', `Types (${types.length})`]
  ]

  const secButtons: { id: SchemaExplorerSection; btn: HTMLButtonElement }[] = []
  const syncSectionButtons = () => {
    for (const item of secButtons) {
      item.btn.setAttribute('aria-pressed', String(item.id === activeSection))
    }
  }

  for (const [secId, label] of sections) {
    const b = document.createElement('button')
    b.type = 'button'
    b.setAttribute('aria-pressed', String(activeSection === secId))
    b.textContent = label
    b.addEventListener('click', () => {
      activeSection = secId
      highlightedTypeName = null
      syncSectionButtons()
      opts.onSectionChange?.(secId)
      renderResults()
    })
    secButtons.push({ id: secId, btn: b })
    secSeg.append(b)
  }

  const clearFilterBtn = document.createElement('button')
  clearFilterBtn.type = 'button'
  clearFilterBtn.className = 'sm ghost'
  clearFilterBtn.append(createIcon('close', 11))
  const clearFilterTxt = document.createElement('span')
  clearFilterTxt.textContent = 'Clear'
  clearFilterBtn.append(clearFilterTxt)
  clearFilterBtn.style.display = currentFilter.trim() ? '' : 'none'
  clearFilterBtn.addEventListener('click', () => {
    currentFilter = ''
    highlightedTypeName = null
    filterInp.value = ''
    opts.onFilterChange('')
    clearFilterBtn.style.display = 'none'
    renderResults()
  })

  secRow.append(secSeg, clearFilterBtn)

  const resultsBox = document.createElement('div')
  resultsBox.className = 'stack'

  const jumpToType = (typeName: string) => {
    highlightedTypeName = typeName
    activeSection = 'types'
    currentFilter = typeName
    filterInp.value = typeName
    clearFilterBtn.style.display = ''
    syncSectionButtons()
    opts.onSectionChange?.('types')
    opts.onFilterChange(typeName)
    renderResults()
    const targetCard = typeCardRefs.get(typeName)
    if (targetCard) {
      targetCard.scrollIntoView({ block: 'nearest' })
    }
  }

  const createTypeChipOrText = (displayType: string): HTMLElement => {
    const baseName = unwrapTypeName(displayType)
    const target = typeMap.get(baseName)
    if (!target) {
      const span = document.createElement('span')
      span.className = 'mono muted'
      span.style.fontSize = '0.72rem'
      span.textContent = displayType
      return span
    }
    const info = typeKindBadgeInfo(target.kind)
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = `var-chip ${info.chipClass}`
    chip.title = `Jump to ${target.kind} ${target.name}`
    chip.setAttribute('aria-label', `Jump to ${target.kind} type ${target.name}`)
    chip.append(createIcon(info.icon, 11))
    const txt = document.createElement('span')
    txt.textContent = displayType
    chip.append(txt)
    chip.addEventListener('click', (e) => {
      e.stopPropagation()
      jumpToType(target.name)
    })
    return chip
  }

  const renderResults = () => {
    resultsBox.textContent = ''
    typeCardRefs.clear()
    const q = currentFilter.trim().toLowerCase()
    clearFilterBtn.style.display = q ? '' : 'none'
    let renderedAny = false

    const addOpSection = (
      kind: GraphqlOpKind,
      secKey: SchemaExplorerSection,
      heading: string,
      badgeCode: string,
      badgeClass: string,
      badgeIcon: IconName,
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

      const hdrRow = document.createElement('div')
      hdrRow.className = 'row'
      hdrRow.style.gap = '5px'
      hdrRow.append(createIcon(badgeIcon, 12))
      const hdr = document.createElement('strong')
      hdr.style.fontSize = '0.75rem'
      hdr.textContent = `${heading} (${filtered.length})`
      hdrRow.append(hdr)
      resultsBox.append(hdrRow)

      const frag = document.createDocumentFragment()
      filtered.slice(0, 60).forEach((f, idx) => {
        const rowWrap = document.createElement('div')
        rowWrap.className = `stack-sm${idx >= 40 ? ' cv-row' : ''}`

        const opLine = document.createElement('div')
        opLine.className = 'row'
        opLine.style.gap = '4px'

        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'list-item sm grow'
        btn.disabled = Boolean(opts.locked)
        btn.title = f.description
          ? `${f.name}: ${f.returnType} — ${f.description}`
          : `Click to insert ${kind} ${f.name}`

        const badge = createKindBadge(badgeCode, badgeClass, badgeIcon, kind)

        const argsStr = (Array.isArray(f.args) ? f.args : [])
          .map((a) => `${a.name}: ${a.type}`)
          .join(', ')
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

        const returnBase = unwrapTypeName(f.returnType)
        const hasJumpTarget = typeMap.has(returnBase)
        if (!hasJumpTarget) {
          const retSpan = document.createElement('span')
          retSpan.className = 'mono muted'
          retSpan.textContent = f.returnType
          btn.append(retSpan)
        }

        btn.addEventListener('click', () => {
          if (opts.locked) return
          const { snippet, sampleVarsJson } = buildGraphqlOperationSnippet(schema, kind, f)
          opts.onInsertSnippet(snippet, sampleVarsJson, kind, f.name)
        })
        opLine.append(btn)

        if (hasJumpTarget) {
          opLine.append(createTypeChipOrText(f.returnType))
        }
        rowWrap.append(opLine)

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

    addOpSection('query', 'queries', 'Queries', 'Q', 'm-GET', 'search', queries)
    addOpSection('mutation', 'mutations', 'Mutations', 'M', 'm-POST', 'edit', mutations)
    addOpSection('subscription', 'subscriptions', 'Subscriptions', 'S', 'm-PATCH', 'zap', subscriptions)

    if (activeSection === 'all' || activeSection === 'types') {
      const matchingTypes = types
        .filter((t) => {
          const tFields = Array.isArray(t?.fields) ? t.fields : []
          return (
            !q ||
            String(t?.name ?? '').toLowerCase().includes(q) ||
            String(t?.kind ?? '').toLowerCase().includes(q) ||
            tFields.some((f) => String(f ?? '').toLowerCase().includes(q))
          )
        })
        .sort((a, b) => {
          if (highlightedTypeName) {
            if (a.name === highlightedTypeName && b.name !== highlightedTypeName) return -1
            if (b.name === highlightedTypeName && a.name !== highlightedTypeName) return 1
          }
          return 0
        })

      if (matchingTypes.length > 0) {
        renderedAny = true
        const tHdrRow = document.createElement('div')
        tHdrRow.className = 'row'
        tHdrRow.style.gap = '5px'
        tHdrRow.append(createIcon('braces', 12))
        const tHdr = document.createElement('strong')
        tHdr.style.fontSize = '0.75rem'
        tHdr.textContent = `Types (${matchingTypes.length})`
        tHdrRow.append(tHdr)
        resultsBox.append(tHdrRow)

        const frag = document.createDocumentFragment()
        matchingTypes.slice(0, 50).forEach((t, idx) => {
          const isHighlighted = highlightedTypeName === t.name
          const kInfo = typeKindBadgeInfo(t.kind)
          const card = document.createElement('div')
          card.className = `card stack-sm${idx >= 40 ? ' cv-row' : ''}`
          card.style.padding = '7px 9px'
          if (isHighlighted) {
            card.style.borderColor = 'var(--as-primary)'
            card.style.boxShadow = '0 0 0 1px var(--as-primary)'
          }
          typeCardRefs.set(t.name, card)

          const title = document.createElement('div')
          title.className = 'row wrap'
          const kBadge = createKindBadge(kInfo.code, kInfo.className, kInfo.icon, t.kind)
          const nEl = document.createElement('strong')
          nEl.className = 'mono grow'
          nEl.textContent = t.name
          const cpType = document.createElement('button')
          cpType.type = 'button'
          cpType.className = 'sm ghost'
          cpType.setAttribute('aria-label', `Copy type ${t.name}`)
          cpType.title = `Copy ${t.name} definition`
          cpType.append(createIcon('copy', 12))
          const typeFields = Array.isArray(t.fields) ? t.fields : []
          cpType.addEventListener('click', () => {
            void copyWithFeedback(
              cpType,
              `${t.kind} ${t.name} {\n  ${typeFields.join('\n  ')}\n}`,
              `Copied type ${t.name}`
            )
          })
          title.append(kBadge, nEl, cpType)
          card.append(title)

          if (typeFields.length > 0) {
            const fieldsList = document.createElement('div')
            fieldsList.className = 'row wrap'
            fieldsList.style.gap = '4px 8px'
            for (const rawField of typeFields) {
              const parsed = parseTypeFieldLine(rawField)
              if (parsed) {
                const fieldItem = document.createElement('span')
                fieldItem.className = 'row'
                fieldItem.style.gap = '4px'
                const fName = document.createElement('span')
                fName.className = 'mono'
                fName.style.fontSize = '0.73rem'
                fName.textContent = `${parsed.name}:`
                fieldItem.append(fName, createTypeChipOrText(parsed.returnType))
                fieldsList.append(fieldItem)
              } else {
                const cleanToken = rawField.trim()
                if (cleanToken && typeMap.has(unwrapTypeName(cleanToken))) {
                  fieldsList.append(createTypeChipOrText(cleanToken))
                } else if (cleanToken) {
                  const valChip = document.createElement('code')
                  valChip.className = 'kbd-chip'
                  valChip.textContent = cleanToken
                  fieldsList.append(valChip)
                }
              }
            }
            card.append(fieldsList)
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
    highlightedTypeName = null
    opts.onFilterChange(currentFilter)
    renderResults()
  }, 150)
  filterInp.addEventListener('input', debouncedFilter)

  renderResults()
  root.append(filterInp, secRow, resultsBox)
  return root
}
