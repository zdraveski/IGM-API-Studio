import '../protocol'
import { compareAgainstGolden, endpointContractKey } from '../shared/contract-diff'
import { diffLines, tryFormatJson } from '../shared/diff'
import { createUndoHistory } from '../shared/http-parser'
import { enableTablistKeyboard, renderHighlightedJson } from '../shared/json-highlight'
import {
  copyText,
  formatBytes,
  formatTimeAgo,
  mountStudioStyles,
  showToast,
  statusClass
} from '../shared/styles'
import type {
  AgentHandoffGoal,
  GoldenSnapshot,
  GraphqlSchemaSummary,
  HistoryEntry,
  HttpResponseRecord,
  WorkspaceSnapshot
} from '../shared/types'
import { type GraphqlDocument, startGraphqlEditorSession } from './sync'

mountStudioStyles('GraphQL Studio — API Studio')

let gqlDoc: GraphqlDocument = {
  endpoint: 'http://localhost:4000/graphql',
  headers: [],
  variables: '{}',
  query: 'query {\n  __typename\n}'
}
let undoStack = createUndoHistory(gqlDoc)
let leftTab: 'query' | 'headers' | 'schema' = 'query'
let rightTab: 'body' | 'headers' | 'timing' | 'diff' | 'contract' = 'body'
let schemaFilter = ''
let workspace: WorkspaceSnapshot | null = null
let history: HistoryEntry[] = []
let goldens: GoldenSnapshot[] = []
let diffCompareId = ''
let schema: GraphqlSchemaSummary | null = null
let introspecting = false
let sending = false
let activeAbort: AbortController | null = null
let lastEntry: HistoryEntry | null = null
let lastResponse: HttpResponseRecord | null = null
let isReadOnly = false
let session: Awaited<ReturnType<typeof startGraphqlEditorSession>> | null = null

const main = document.createElement('div')
main.className = 'ed-main'
main.style.cssText = 'block-size:100%;inline-size:100%;container:ed-root / inline-size;'
document.body.append(main)

const topBar = document.createElement('header')
topBar.style.cssText =
  'padding:8px 10px;border-block-end:1px solid var(--as-border);display:flex;flex-direction:column;gap:6px;'
const split = document.createElement('div')
split.className = 'ed-split'
main.append(topBar, split)

const leftPane = document.createElement('section')
leftPane.className = 'ed-pane'
const rightPane = document.createElement('section')
rightPane.className = 'ed-pane'
split.append(leftPane, rightPane)

function commit(next: GraphqlDocument, recordUndo = true): void {
  gqlDoc = next
  if (recordUndo) undoStack.push(next)
  if (!isReadOnly && session) session.change(next)
}

function headersMap(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of gqlDoc.headers) {
    if (h.enabled && h.key.trim()) out[h.key.trim()] = h.value
  }
  return out
}

async function runIntrospect(): Promise<void> {
  if (introspecting || !gqlDoc.endpoint.trim()) return
  introspecting = true
  renderTopBar()
  try {
    schema = await orca.plugin.request('graphql.introspect', {
      url: gqlDoc.endpoint,
      headers: headersMap(),
      envName: workspace?.activeEnv
    })
    leftTab = 'schema'
    showToast(
      `Schema loaded: ${schema.queries.length} queries, ${schema.mutations.length} mutations, ${schema.types.length} types`
    )
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Introspection failed')
  } finally {
    introspecting = false
    renderTopBar()
    renderLeftPane()
  }
}

async function sendQuery(): Promise<void> {
  if (sending) {
    activeAbort?.abort()
    return
  }
  if (!gqlDoc.endpoint.trim()) return
  let variables: unknown = undefined
  const trimmed = (gqlDoc.variables || '').trim()
  if (trimmed && trimmed !== '{}') {
    try {
      variables = JSON.parse(trimmed)
    } catch {
      showToast('Variables must be valid JSON.')
      return
    }
  }

  sending = true
  activeAbort = new AbortController()
  renderTopBar()
  renderRightPane()
  try {
    const headers = [
      { key: 'Content-Type', value: 'application/json', enabled: true },
      { key: 'Accept', value: 'application/json', enabled: true },
      ...gqlDoc.headers.filter((h) => h.key.toLowerCase() !== 'content-type')
    ]
    const opNameMatch = gqlDoc.query.match(/\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/)
    const opName = opNameMatch ? `GQL ${opNameMatch[1]}` : 'GraphQL Query'
    const payload =
      variables !== undefined ? { query: gqlDoc.query, variables } : { query: gqlDoc.query }
    const res = await orca.plugin.request(
      'http.send',
      {
        request: {
          id: 'graphql-doc',
          name: opName,
          method: 'POST',
          url: gqlDoc.endpoint,
          headers,
          body: JSON.stringify(payload, null, 2),
          bodyKind: 'graphql',
          auth: { type: 'none' },
          expects: [],
          comments: []
        },
        envName: workspace?.activeEnv
      },
      { signal: activeAbort.signal }
    )
    lastEntry = res.entry
    lastResponse = res.response
    history = [res.entry, ...history.filter((h) => h.id !== res.entry.id)].slice(0, 50)
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Query cancelled or failed')
  } finally {
    sending = false
    activeAbort = null
    renderTopBar()
    renderRightPane()
  }
}

async function handoff(goal: AgentHandoffGoal, extraInstruction?: string): Promise<void> {
  if (!lastEntry) return
  const res = await orca.plugin.request('agent.handoff', {
    goal,
    entry: lastEntry,
    ...(extraInstruction ? { extraInstruction } : {})
  })
  if (res.launched) showToast(`Started ${res.agent || 'agent'} (${goal})`)
  else {
    await copyText(res.prompt)
    showToast(res.error || 'Agent brief copied')
  }
}

function renderTopBar(): void {
  topBar.innerHTML = ''
  const row = document.createElement('div')
  row.className = 'row'

  const badge = document.createElement('span')
  badge.className = 'badge m-PATCH'
  badge.textContent = 'GQL'

  const epInp = document.createElement('input')
  epInp.type = 'text'
  epInp.className = 'mono'
  epInp.style.flex = '1 1 auto'
  epInp.value = gqlDoc.endpoint
  epInp.placeholder = 'https://api.example.com/graphql or {{GRAPHQL_URL}}'
  epInp.disabled = isReadOnly
  epInp.addEventListener('input', () => commit({ ...gqlDoc, endpoint: epInp.value }))

  const envSel = document.createElement('select')
  envSel.setAttribute('aria-label', 'Active environment')
  const envNames = workspace?.environments.map((e) => e.name) || ['default']
  if (!envNames.includes(workspace?.activeEnv || 'default')) {
    envNames.unshift(workspace?.activeEnv || 'default')
  }
  for (const name of envNames) {
    const opt = document.createElement('option')
    opt.value = name
    opt.textContent = `Env: ${name}`
    opt.selected = name === (workspace?.activeEnv || 'default')
    envSel.append(opt)
  }
  envSel.addEventListener('change', async () => {
    await orca.plugin.request('env.select', { name: envSel.value })
    if (workspace) workspace = { ...workspace, activeEnv: envSel.value }
  })

  const introBtn = document.createElement('button')
  introBtn.type = 'button'
  introBtn.className = 'sm'
  introBtn.textContent = introspecting ? 'Loading…' : 'Introspect'
  introBtn.disabled = introspecting
  introBtn.addEventListener('click', () => void runIntrospect())

  const runBtn = document.createElement('button')
  runBtn.type = 'button'
  runBtn.className = sending ? 'danger' : 'primary'
  runBtn.textContent = sending ? 'Cancel' : 'Run'
  runBtn.addEventListener('click', () => void sendQuery())

  row.append(badge, epInp, envSel, introBtn, runBtn)
  topBar.append(row)
}

function renderLeftPane(): void {
  leftPane.innerHTML = ''
  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'GraphQL sections')
  const tabs: { id: typeof leftTab; label: string }[] = [
    { id: 'query', label: 'Query & Variables' },
    { id: 'headers', label: `Headers (${gqlDoc.headers.filter((h) => h.enabled).length})` },
    {
      id: 'schema',
      label: schema ? `Schema (${schema.queries.length + schema.mutations.length})` : 'Schema'
    }
  ]
  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === leftTab))
    btn.textContent = t.label
    btn.addEventListener('click', () => {
      leftTab = t.id
      renderLeftPane()
    })
    tablist.append(btn)
  }
  enableTablistKeyboard(tablist)
  leftPane.append(tablist)

  const content = document.createElement('div')
  content.className = 'scroll'
  content.setAttribute('role', 'tabpanel')
  content.style.cssText = 'flex:1 1 auto;padding:10px;display:flex;flex-direction:column;gap:8px;'

  if (leftTab === 'query') {
    const qTa = document.createElement('textarea')
    qTa.className = 'code'
    qTa.rows = 12
    qTa.style.flex = '1.5 1 auto'
    qTa.value = gqlDoc.query
    qTa.disabled = isReadOnly
    qTa.addEventListener('input', () => commit({ ...gqlDoc, query: qTa.value }))

    const vHead = document.createElement('div')
    vHead.className = 'row'
    const vLbl = document.createElement('label')
    vLbl.className = 'muted'
    vLbl.style.cssText = 'font-size:11.5px;flex:1 1 auto;'
    vLbl.textContent = 'Variables (JSON — saved in # @variables)'
    const fmtVars = document.createElement('button')
    fmtVars.type = 'button'
    fmtVars.className = 'sm ghost'
    fmtVars.textContent = 'Format'
    fmtVars.disabled = isReadOnly
    fmtVars.addEventListener('click', () => {
      const res = tryFormatJson(gqlDoc.variables)
      if (!res.isJson) {
        showToast('Variables is not valid JSON')
        return
      }
      commit({ ...gqlDoc, variables: res.formatted })
      renderLeftPane()
    })
    vHead.append(vLbl, fmtVars)

    const vTa = document.createElement('textarea')
    vTa.className = 'code'
    vTa.rows = 5
    vTa.value = gqlDoc.variables
    vTa.disabled = isReadOnly
    vTa.addEventListener('input', () => commit({ ...gqlDoc, variables: vTa.value }))
    content.append(qTa, vHead, vTa)
  } else if (leftTab === 'headers') {
    const grid = document.createElement('div')
    grid.className = 'kv-table'
    gqlDoc.headers.forEach((h, idx) => {
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = h.enabled
      cb.disabled = isReadOnly
      const k = document.createElement('input')
      k.type = 'text'
      k.value = h.key
      k.placeholder = 'Authorization'
      k.disabled = isReadOnly
      const v = document.createElement('input')
      v.type = 'text'
      v.value = h.value
      v.placeholder = 'Bearer {{API_TOKEN}}'
      v.disabled = isReadOnly
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'ghost sm'
      del.textContent = '×'
      del.disabled = isReadOnly
      const sync = () =>
        commit({
          ...gqlDoc,
          headers: gqlDoc.headers.map((x, j) =>
            j === idx ? { key: k.value, value: v.value, enabled: cb.checked } : x
          )
        })
      cb.addEventListener('change', sync)
      k.addEventListener('input', sync)
      v.addEventListener('input', sync)
      del.addEventListener('click', () => {
        commit({ ...gqlDoc, headers: gqlDoc.headers.filter((_, j) => j !== idx) })
        renderLeftPane()
      })
      grid.append(cb, k, v, del)
    })
    const add = document.createElement('button')
    add.type = 'button'
    add.className = 'sm'
    add.style.alignSelf = 'flex-start'
    add.textContent = '+ Add Header'
    add.disabled = isReadOnly
    add.addEventListener('click', () => {
      commit({
        ...gqlDoc,
        headers: [...gqlDoc.headers, { key: 'Authorization', value: 'Bearer {{API_TOKEN}}', enabled: true }]
      })
      renderLeftPane()
    })
    content.append(grid, add)
  } else if (leftTab === 'schema') {
    if (!schema) {
      const empty = document.createElement('div')
      empty.className = 'empty-state card'
      empty.innerHTML =
        '<strong>No schema loaded yet</strong><span>Click <code>Introspect</code> above to fetch Queries, Mutations, and Types from your endpoint.</span>'
      content.append(empty)
    } else {
      const filterInp = document.createElement('input')
      filterInp.type = 'search'
      filterInp.placeholder = 'Filter queries, mutations, or types…'
      filterInp.value = schemaFilter
      filterInp.addEventListener('input', () => {
        schemaFilter = filterInp.value
        renderLeftPane()
      })
      content.append(filterInp)

      const q = schemaFilter.trim().toLowerCase()
      const addSection = (kind: 'query' | 'mutation', list: typeof schema.queries) => {
        const filtered = list.filter((f) => !q || f.name.toLowerCase().includes(q))
        if (filtered.length === 0) return
        const hdr = document.createElement('strong')
        hdr.style.fontSize = '12px'
        hdr.textContent = `${kind === 'query' ? 'Queries' : 'Mutations'} (${filtered.length})`
        content.append(hdr)
        for (const f of filtered.slice(0, 40)) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'list-item sm'
          const args = f.args.map((a) => `${a.name}: ${a.type}`).join(', ')
          btn.innerHTML = `<span class="badge ${kind === 'query' ? 'm-GET' : 'm-POST'}">${kind === 'query' ? 'Q' : 'M'}</span><span class="mono truncate" style="flex:1 1 auto"></span><span class="mono muted">${f.returnType}</span>`
          btn.querySelector('.truncate')!.textContent = args ? `${f.name}(${args})` : f.name
          btn.addEventListener('click', () => {
            const opDef = f.args.length ? `(${f.args.map((a) => `$${a.name}: ${a.type}`).join(', ')})` : ''
            const callArgs = f.args.length ? `(${f.args.map((a) => `${a.name}: $${a.name}`).join(', ')})` : ''
            commit({ ...gqlDoc, query: `${kind} ${f.name}${opDef} {\n  ${f.name}${callArgs}\n}` })
            leftTab = 'query'
            renderLeftPane()
          })
          content.append(btn)
        }
      }
      addSection('query', schema.queries)
      addSection('mutation', schema.mutations)

      const matchingTypes = schema.types.filter(
        (t) =>
          !q ||
          t.name.toLowerCase().includes(q) ||
          t.fields.some((f) => f.toLowerCase().includes(q))
      )
      if (matchingTypes.length > 0) {
        const tHdr = document.createElement('strong')
        tHdr.style.fontSize = '12px'
        tHdr.textContent = `Types (${matchingTypes.length})`
        content.append(tHdr)
        for (const t of matchingTypes.slice(0, 30)) {
          const card = document.createElement('div')
          card.className = 'card'
          card.style.padding = '7px 9px'
          const title = document.createElement('div')
          title.className = 'row'
          title.innerHTML = `<span class="badge m-PUT">${t.kind}</span><strong class="mono">${t.name}</strong>`
          const fields = document.createElement('div')
          fields.className = 'mono muted'
          fields.style.cssText = 'font-size:11px;margin-block-start:4px;'
          fields.textContent = t.fields.join(', ')
          card.append(title, fields)
          content.append(card)
        }
      }
    }
  }

  leftPane.append(content)
}

function renderRightPane(): void {
  rightPane.innerHTML = ''
  if (sending) {
    const e = document.createElement('div')
    e.className = 'empty-state'
    e.textContent = 'Running GraphQL operation… (click Cancel to abort)'
    rightPane.append(e)
    return
  }
  if (!lastResponse) {
    const e = document.createElement('div')
    e.className = 'empty-state'
    e.innerHTML =
      '<strong>GraphQL Studio Ready</strong><span>Press <kbd>Run</kbd> or <kbd>Ctrl/Cmd + Enter</kbd> to execute, or <kbd>Introspect</kbd> to explore Queries, Mutations &amp; Types.</span>'
    rightPane.append(e)
    return
  }

  const r = lastResponse
  const head = document.createElement('div')
  head.style.cssText =
    'padding:8px 10px;border-block-end:1px solid var(--as-border);display:flex;flex-direction:column;gap:6px;'
  const line1 = document.createElement('div')
  line1.className = 'row wrap'
  line1.innerHTML = `<span class="badge ${statusClass(r.status)}">${r.status || 'ERR'} ${r.statusText}</span><span class="mono muted">${r.timing.totalMs} ms · ${formatBytes(r.sizeBytes)}</span>`
  const line2 = document.createElement('div')
  line2.className = 'row wrap'
  for (const [goal, label] of [
    ['debug', 'Debug with Agent'],
    ['types', 'Gen TS + Zod'],
    ['tests', 'Write Tests']
  ] as [AgentHandoffGoal, string][]) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'sm'
    b.textContent = label
    b.addEventListener('click', () => void handoff(goal))
    line2.append(b)
  }
  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'sm ghost'
  copyBtn.textContent = 'Copy'
  copyBtn.addEventListener('click', async () => {
    await copyText(r.body)
    showToast('Copied response')
  })
  line2.append(copyBtn)
  head.append(line1, line2)

  const key = endpointContractKey('POST', gqlDoc.endpoint)
  const pinnedGolden = goldens.find((g) => g.key === key)
  const contractReport = pinnedGolden ? compareAgainstGolden(pinnedGolden, r) : null

  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  const rTabs: { id: typeof rightTab; label: string }[] = [
    { id: 'body', label: 'Body' },
    { id: 'headers', label: `Headers (${Object.keys(r.headers).length})` },
    { id: 'timing', label: 'Timing' },
    { id: 'diff', label: 'Diff' },
    {
      id: 'contract',
      label: contractReport
        ? contractReport.breakingCount > 0
          ? `Contract (${contractReport.breakingCount}!)`
          : 'Contract ✓'
        : 'Contract'
    }
  ]
  for (const t of rTabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === rightTab))
    btn.textContent = t.label
    btn.addEventListener('click', () => {
      rightTab = t.id
      renderRightPane()
    })
    tablist.append(btn)
  }
  enableTablistKeyboard(tablist)

  const bodyWrap = document.createElement('div')
  bodyWrap.className = 'scroll'
  bodyWrap.setAttribute('role', 'tabpanel')
  bodyWrap.style.cssText = 'flex:1 1 auto;padding:10px;display:flex;flex-direction:column;gap:8px;'

  if (r.error) {
    const errBox = document.createElement('div')
    errBox.className = 'card'
    errBox.style.borderColor = 'var(--as-err)'
    const msg = document.createElement('div')
    msg.textContent = `Request error: ${r.error}`
    errBox.append(msg)
    if (r.errorHint) {
      const hint = document.createElement('div')
      hint.className = 'muted'
      hint.style.marginBlockStart = '4px'
      hint.textContent = r.errorHint
      errBox.append(hint)
    }
    bodyWrap.append(errBox)
  }

  if (rightTab === 'body') {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.flex = '1 1 auto'
    renderHighlightedJson(pre, tryFormatJson(r.body).formatted)
    bodyWrap.append(pre)
  } else if (rightTab === 'headers') {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.textContent =
      Object.entries(r.headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n') || '(no headers)'
    bodyWrap.append(pre)
  } else if (rightTab === 'timing') {
    const wf = document.createElement('div')
    wf.className = 'waterfall card'
    const total = Math.max(1, r.timing.totalMs)
    const phases: [string, number, string][] = [
      ['DNS', r.timing.dnsMs, 'var(--as-info)'],
      ['TCP', r.timing.tcpMs, 'var(--as-primary)'],
      ['TLS', r.timing.tlsMs, 'var(--as-violet)'],
      ['TTFB', r.timing.ttfbMs, 'var(--as-ok)'],
      ['Download', r.timing.downloadMs, 'var(--as-warn)']
    ]
    let offset = 0
    for (const [label, ms, color] of phases) {
      const lEl = document.createElement('span')
      lEl.textContent = label
      const track = document.createElement('div')
      track.className = 'wf-track'
      const bar = document.createElement('div')
      bar.className = 'wf-bar'
      bar.style.left = `${Math.min(98, (offset / total) * 100)}%`
      bar.style.width = `${Math.max(1.5, (ms / total) * 100)}%`
      bar.style.background = color
      track.append(bar)
      const val = document.createElement('span')
      val.className = 'mono muted'
      val.style.textAlign = 'end'
      val.textContent = `${ms} ms`
      wf.append(lEl, track, val)
      offset += ms
    }
    bodyWrap.append(wf)
  } else if (rightTab === 'diff') {
    const others = history.filter((h) => h.id !== lastEntry?.id)
    if (others.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = 'Run another query to diff responses.'
      bodyWrap.append(empty)
    } else {
      const sel = document.createElement('select')
      for (const h of others) {
        const opt = document.createElement('option')
        opt.value = h.id
        opt.textContent = `${h.name} (${h.response.status}) · ${formatTimeAgo(h.response.timestamp)}`
        opt.selected = h.id === diffCompareId
        sel.append(opt)
      }
      if (!others.some((o) => o.id === diffCompareId)) {
        diffCompareId = others[0].id
        sel.value = diffCompareId
      }
      sel.addEventListener('change', () => {
        diffCompareId = sel.value
        renderRightPane()
      })
      bodyWrap.append(sel)
      const base = others.find((o) => o.id === diffCompareId)
      if (base) {
        const lines = diffLines(
          tryFormatJson(base.response.body).formatted,
          tryFormatJson(r.body).formatted
        )
        const box = document.createElement('div')
        box.className = 'diff-box'
        for (const l of lines.slice(0, 600)) {
          const row = document.createElement('div')
          row.className = `diff-line diff-${l.type}`
          row.innerHTML = `<span class="ln">${l.leftLine ?? ''}</span><span class="ln">${l.rightLine ?? ''}</span><span>${l.type === 'add' ? '+' : l.type === 'remove' ? '-' : ' '}</span>`
          const code = document.createElement('span')
          code.textContent = l.text
          row.append(code)
          box.append(row)
        }
        bodyWrap.append(box)
      }
    }
  } else if (rightTab === 'contract') {
    const pinBtn = document.createElement('button')
    pinBtn.type = 'button'
    pinBtn.className = 'sm primary'
    pinBtn.style.alignSelf = 'flex-start'
    pinBtn.textContent = pinnedGolden ? 'Update Golden Snapshot' : 'Pin Golden Snapshot'
    pinBtn.addEventListener('click', async () => {
      const res = await orca.plugin.request('golden.save', {
        snapshot: {
          key,
          name: 'GraphQL Endpoint',
          method: 'POST',
          url: gqlDoc.endpoint,
          status: r.status,
          body: r.body,
          savedAt: Date.now()
        }
      })
      goldens = res.snapshots
      renderRightPane()
    })
    bodyWrap.append(pinBtn)
    if (contractReport) {
      const sum = document.createElement('div')
      sum.className = 'card row wrap'
      sum.innerHTML = `<span class="badge ${contractReport.breakingCount > 0 ? 'st-5xx' : 'st-2xx'}">${contractReport.breakingCount > 0 ? `${contractReport.breakingCount} BREAKING` : 'COMPATIBLE'}</span><span class="badge st-3xx">${contractReport.nonBreakingCount} non-breaking</span>`
      bodyWrap.append(sum)
      for (const c of contractReport.changes) {
        const row = document.createElement('div')
        row.className = 'card row wrap'
        row.innerHTML = `<span class="badge ${c.severity === 'breaking' ? 'st-5xx' : 'st-3xx'}">${c.kind}</span><code class="mono" style="flex:1 1 auto"></code><span class="mono muted">${c.expected} -> ${c.actual}</span>`
        row.querySelector('code')!.textContent = c.path
        bodyWrap.append(row)
      }
    }
  }

  rightPane.append(head, tablist, bodyWrap)
}

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault()
    void sendQuery()
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
    if (document.activeElement?.tagName === 'TEXTAREA' || document.activeElement?.tagName === 'INPUT') {
      return
    }
    const prev = undoStack.undo()
    if (prev) {
      e.preventDefault()
      commit(prev, false)
      renderTopBar()
      renderLeftPane()
    }
  } else if (
    (e.ctrlKey || e.metaKey) &&
    ((e.shiftKey && e.key.toLowerCase() === 'z') || e.key.toLowerCase() === 'y')
  ) {
    if (document.activeElement?.tagName === 'TEXTAREA' || document.activeElement?.tagName === 'INPUT') {
      return
    }
    const next = undoStack.redo()
    if (next) {
      e.preventDefault()
      commit(next, false)
      renderTopBar()
      renderLeftPane()
    }
  }
})

async function boot(): Promise<void> {
  session = await startGraphqlEditorSession()
  isReadOnly = session.readOnly
  gqlDoc = session.value
  undoStack.reset(gqlDoc)
  session.onReplace((next) => {
    gqlDoc = next
    undoStack.reset(next)
    renderTopBar()
    renderLeftPane()
  })
  try {
    const [snap, hist, gList] = await Promise.all([
      orca.plugin.request('workspace.snapshot', {}),
      orca.plugin.request('history.list', { limit: 30 }),
      orca.plugin.request('golden.list', undefined)
    ])
    workspace = snap
    history = hist.entries
    goldens = gList.snapshots
    const match = history.find((h) => h.method === 'POST' && h.url === gqlDoc.endpoint)
    if (match) {
      lastEntry = match
      lastResponse = match.response
    }
  } catch {
    // ignore
  }
  orca.plugin.on('workspace.updated', (snap) => {
    workspace = snap
    renderTopBar()
  })
  renderTopBar()
  renderLeftPane()
  renderRightPane()
}

void boot()
