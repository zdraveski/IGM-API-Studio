import '../protocol'
import { tryFormatJson } from '../shared/diff'
import { enableTablistKeyboard, renderHighlightedJson } from '../shared/json-highlight'
import {
  copyText,
  formatBytes,
  mountStudioStyles,
  showToast,
  statusClass
} from '../shared/styles'
import type {
  AgentHandoffGoal,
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
  query: 'query {\n  __typename\n}'
}
let variablesText = '{\n  \n}'
let leftTab: 'query' | 'headers' | 'schema' = 'query'
let schemaFilter = ''
let workspace: WorkspaceSnapshot | null = null
let schema: GraphqlSchemaSummary | null = null
let introspecting = false
let sending = false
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

function commit(next: GraphqlDocument): void {
  gqlDoc = next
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
    showToast(`Schema loaded: ${schema.queries.length} queries, ${schema.mutations.length} mutations`)
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Introspection failed')
  } finally {
    introspecting = false
    renderTopBar()
    renderLeftPane()
  }
}

async function sendQuery(): Promise<void> {
  if (sending || !gqlDoc.endpoint.trim()) return
  sending = true
  renderTopBar()
  renderRightPane()
  try {
    let variables: unknown = undefined
    const trimmed = variablesText.trim()
    if (trimmed && trimmed !== '{}' && trimmed !== '{\n  \n}') {
      try {
        variables = JSON.parse(trimmed)
      } catch {
        showToast('Variables must be valid JSON.')
        sending = false
        renderTopBar()
        renderRightPane()
        return
      }
    }
    const headers = [
      { key: 'Content-Type', value: 'application/json', enabled: true },
      { key: 'Accept', value: 'application/json', enabled: true },
      ...gqlDoc.headers.filter((h) => h.key.toLowerCase() !== 'content-type')
    ]
    const payload = variables !== undefined ? { query: gqlDoc.query, variables } : { query: gqlDoc.query }
    const res = await orca.plugin.request('http.send', {
      request: {
        id: 'graphql-doc',
        name: 'GraphQL Query',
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
    })
    lastEntry = res.entry
    lastResponse = res.response
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Query failed')
  } finally {
    sending = false
    renderTopBar()
    renderRightPane()
  }
}

async function handoff(goal: AgentHandoffGoal): Promise<void> {
  if (!lastEntry) return
  const res = await orca.plugin.request('agent.handoff', { goal, entry: lastEntry })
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
  runBtn.className = 'primary'
  runBtn.textContent = sending ? 'Running…' : 'Run'
  runBtn.disabled = sending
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

    const vLbl = document.createElement('label')
    vLbl.className = 'muted'
    vLbl.style.fontSize = '11.5px'
    vLbl.textContent = 'Variables (JSON)'
    const vTa = document.createElement('textarea')
    vTa.className = 'code'
    vTa.rows = 5
    vTa.value = variablesText
    vTa.addEventListener('input', () => {
      variablesText = vTa.value
    })
    content.append(qTa, vLbl, vTa)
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
    }
  }

  leftPane.append(content)
}

function renderRightPane(): void {
  rightPane.innerHTML = ''
  if (sending) {
    const e = document.createElement('div')
    e.className = 'empty-state'
    e.textContent = 'Running GraphQL operation…'
    rightPane.append(e)
    return
  }
  if (!lastResponse) {
    const e = document.createElement('div')
    e.className = 'empty-state'
    e.innerHTML =
      '<strong>GraphQL Studio Ready</strong><span>Press <kbd>Run</kbd> or <kbd>Ctrl/Cmd + Enter</kbd> to execute, or <kbd>Introspect</kbd> to explore the schema.</span>'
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

  const bodyWrap = document.createElement('div')
  bodyWrap.className = 'scroll'
  bodyWrap.style.cssText = 'flex:1 1 auto;padding:10px;display:flex;flex-direction:column;'
  const pre = document.createElement('pre')
  pre.className = 'code-view'
  pre.style.flex = '1 1 auto'
  renderHighlightedJson(pre, tryFormatJson(r.body).formatted)
  bodyWrap.append(pre)

  rightPane.append(head, bodyWrap)
}

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault()
    void sendQuery()
  }
})

async function boot(): Promise<void> {
  session = await startGraphqlEditorSession()
  isReadOnly = session.readOnly
  gqlDoc = session.value
  session.onReplace((next) => {
    gqlDoc = next
    renderTopBar()
    renderLeftPane()
  })
  try {
    workspace = await orca.plugin.request('workspace.snapshot', {})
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
