import '../protocol'
import { diffLines, tryFormatJson } from '../shared/diff'
import { importAnyToHttpText } from '../shared/importers'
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
  CookieEntry,
  DiscoveredRoute,
  HistoryEntry,
  HttpMethod,
  MockRouteRule,
  StreamMessage,
  StreamStatus,
  WebhookHit,
  WebhookServerStatus,
  WorkspaceSnapshot
} from '../shared/types'

mountStudioStyles('API Studio')

type PanelTab = 'files' | 'history' | 'streams' | 'webhooks' | 'import'

let activeTab: PanelTab = 'files'
let workspace: WorkspaceSnapshot | null = null
let discoveredRoutes: DiscoveredRoute[] = []
let scanningRoutes = false
let quickMethod: HttpMethod = 'GET'
let quickUrl = 'http://localhost:3000/health'
let quickSending = false
let quickAbort: AbortController | null = null
let replayTargetUrl = 'http://localhost:3000'
let customEnvName = ''
let customEnvText = 'baseUrl=http://localhost:3000\nAPI_VERSION=v1'
let secretKeyDraft = ''
let secretValDraft = ''
let replyStatusDraft = ''
let replyCtDraft = ''
let replyBodyDraft = ''
let replyDraftDirty = false
let ignoreNextWebhookStatusRender = false
let cookies: CookieEntry[] = []
let history: HistoryEntry[] = []
let selectedHistoryId = ''
let diffRightId = ''
let streamKind: 'ws' | 'sse' = 'ws'
let streamUrl = 'ws://localhost:3000'
let streamHeadersRaw = ''
let streamConnections: StreamStatus[] = []
let activeStreamId = ''
let streamMessages: StreamMessage[] = []
let streamDraft = '{"type":"ping"}'
let webhookStatus: WebhookServerStatus = {
  running: false,
  port: null,
  url: null,
  replyStatus: 200,
  replyContentType: 'application/json',
  replyBody: '{\n  "ok": true\n}',
  mockRoutes: [],
  hits: []
}
let selectedWebhookId = ''
let importKind: 'curl' | 'postman' | 'openapi' = 'curl'
let importInput = ''
let importFileName = 'requests/imported.http'
let importPreview = ''
const runningFileKeys = new Set<string>()

let streamLogBoxEl: HTMLDivElement | null = null
let streamStatusLabelEl: HTMLSpanElement | null = null
let webhookHitsContainerEl: HTMLDivElement | null = null
let quickUrlInputEl: HTMLInputElement | null = null

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'accept-encoding',
  'proxy-connection',
  'te',
  'trailer'
])

const shell = document.createElement('div')
shell.className = 'pn-shell'
document.body.append(shell)

const head = document.createElement('header')
head.className = 'pn-head'
const tabBar = document.createElement('div')
tabBar.className = 'tablist'
tabBar.setAttribute('role', 'tablist')
tabBar.setAttribute('aria-label', 'API Studio sections')
const body = document.createElement('main')
body.className = 'pn-body scroll'
body.setAttribute('role', 'tabpanel')
shell.append(head, tabBar, body)

async function refreshWorkspace(force = false): Promise<void> {
  try {
    workspace = await orca.plugin.request('workspace.snapshot', { refresh: force })
    renderHeader()
    if (activeTab === 'files' || activeTab === 'import') renderBody()
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to load workspace')
  }
}

async function refreshHistory(): Promise<void> {
  try {
    const res = await orca.plugin.request('history.list', { limit: 50 })
    history = res.entries
    if (!selectedHistoryId && history[0]) selectedHistoryId = history[0].id
    if (activeTab === 'history') renderBody()
  } catch {
    // ignore
  }
}

async function handoff(goal: AgentHandoffGoal, entry: HistoryEntry): Promise<void> {
  try {
    const res = await orca.plugin.request('agent.handoff', { goal, entry })
    if (res.launched) {
      showToast(`Started ${res.agent || 'agent'} (${goal})`)
    } else {
      await copyText(res.prompt)
      showToast(res.error || 'Agent brief copied (secrets redacted)')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Agent handoff failed')
  }
}

function renderHeader(): void {
  head.innerHTML = ''
  const top = document.createElement('div')
  top.className = 'row'
  const wsTitle = document.createElement('strong')
  wsTitle.className = 'truncate'
  wsTitle.textContent = workspace
    ? `${workspace.workspaceName}${workspace.branch ? ` (${workspace.branch})` : ''}`
    : 'API Studio'
  wsTitle.style.flex = '1 1 auto'

  const refBtn = document.createElement('button')
  refBtn.type = 'button'
  refBtn.className = 'sm ghost'
  refBtn.textContent = 'Refresh'
  refBtn.addEventListener('click', () => void refreshWorkspace(true))

  top.append(wsTitle, refBtn)

  const envRow = document.createElement('div')
  envRow.className = 'row'
  const envSel = document.createElement('select')
  envSel.setAttribute('aria-label', 'Active environment')
  envSel.style.flex = '1 1 auto'
  const envs = workspace?.environments || []
  const names = envs.map((e) => e.name)
  if (!names.includes(workspace?.activeEnv || 'default')) {
    names.unshift(workspace?.activeEnv || 'default')
  }
  for (const name of names) {
    const opt = document.createElement('option')
    opt.value = name
    const profile = envs.find((e) => e.name === name)
    const count = profile ? Object.keys(profile.variables).length : 0
    opt.textContent = `Env: ${name}${count ? ` (${count})` : ''}`
    opt.selected = name === (workspace?.activeEnv || 'default')
    envSel.append(opt)
  }
  envSel.addEventListener('change', async () => {
    try {
      await orca.plugin.request('env.select', { name: envSel.value })
      await refreshWorkspace(true)
      showToast(`Active env: ${envSel.value}`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to select environment')
    }
  })

  const whBadge = document.createElement('button')
  whBadge.type = 'button'
  whBadge.className = `sm${webhookStatus.running ? ' primary' : ''}`
  whBadge.textContent = webhookStatus.running ? `Hook :${webhookStatus.port}` : 'Hook Off'
  whBadge.title = webhookStatus.running
    ? `Webhook catcher running at ${webhookStatus.url}`
    : 'Open Webhooks tab'
  whBadge.addEventListener('click', () => {
    activeTab = 'webhooks'
    renderTabs()
    renderBody()
  })

  envRow.append(envSel, whBadge)
  head.append(top, envRow)
}

function renderTabs(): void {
  tabBar.innerHTML = ''
  const tabs: { id: PanelTab; label: string }[] = [
    { id: 'files', label: `Files (${workspace?.files.length ?? 0})` },
    { id: 'history', label: `History (${history.length})` },
    { id: 'streams', label: 'WS/SSE' },
    {
      id: 'webhooks',
      label: `Mock${webhookStatus.hits.length ? ` (${webhookStatus.hits.length})` : ''}`
    },
    { id: 'import', label: 'Env/Import' }
  ]
  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === activeTab))
    btn.textContent = t.label
    btn.addEventListener('click', () => {
      activeTab = t.id
      renderTabs()
      renderBody()
    })
    tabBar.append(btn)
  }
}
enableTablistKeyboard(tabBar)

async function runQuickRequest(
  method: HttpMethod,
  url: string,
  opts?: {
    name?: string
    body?: string
    headers?: Record<string, string>
    envName?: string
    fileVariables?: Record<string, string>
    fromScratchpad?: boolean
  }
): Promise<void> {
  if (quickSending) {
    quickAbort?.abort()
    if (opts?.fromScratchpad) return
  }
  if (!url.trim()) {
    showToast('Enter a URL first.')
    return
  }
  const body = opts?.body || ''
  quickSending = true
  quickAbort = new AbortController()
  const myAbort = quickAbort
  if (activeTab === 'files') renderBody()
  try {
    const hdrRows: { key: string; value: string; enabled: boolean }[] = []
    let hasAccept = false
    let hasCt = false
    for (const [k, v] of Object.entries(opts?.headers || {})) {
      const low = k.trim().toLowerCase()
      if (!low || HOP_BY_HOP_HEADERS.has(low)) continue
      if (low === 'accept') hasAccept = true
      if (low === 'content-type') hasCt = true
      hdrRows.push({ key: k.trim(), value: v, enabled: true })
    }
    if (!hasAccept) hdrRows.push({ key: 'Accept', value: 'application/json', enabled: true })
    if (!hasCt && body.trim()) {
      hdrRows.push({ key: 'Content-Type', value: 'application/json', enabled: true })
    }

    const effectiveEnv = opts?.envName || workspace?.activeEnv
    const res = await orca.plugin.request(
      'http.send',
      {
        request: {
          id: `quick-${Date.now().toString(36)}`,
          name:
            opts?.name ||
            `${method} ${url.replace(/^https?:\/\/[^/]+/i, '').slice(0, 36) || '/'}`,
          method,
          url: url.trim(),
          headers: hdrRows,
          body,
          bodyKind: 'raw',
          auth: { type: 'none' },
          expects: [],
          comments: []
        },
        ...(opts?.fileVariables ? { fileVariables: opts.fileVariables } : {}),
        ...(effectiveEnv ? { envName: effectiveEnv } : {})
      },
      { signal: myAbort.signal }
    )
    selectedHistoryId = res.entry.id
    await refreshHistory()
    activeTab = 'history'
    renderTabs()
    showToast(`${res.response.status || 'ERR'} · ${res.response.timing.totalMs}ms`)
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Request cancelled or failed')
  } finally {
    if (quickAbort === myAbort) {
      quickSending = false
      quickAbort = null
    }
    renderBody()
  }
}

function resolveDefaultBaseUrl(): string {
  const activeProfile = workspace?.environments.find((e) => e.name === workspace?.activeEnv)
  const fromEnv =
    activeProfile?.variables?.baseUrl ||
    activeProfile?.variables?.BASE_URL ||
    activeProfile?.variables?.API_URL
  if (fromEnv && /^https?:\/\//i.test(fromEnv)) return fromEnv.replace(/\/+$/, '')
  try {
    return new URL(quickUrl).origin
  } catch {
    return 'http://localhost:3000'
  }
}

function renderFilesTab(): void {
  // Quick Ad-Hoc Scratchpad Request Bar (zero-friction testing without creating a file)
  const quickCard = document.createElement('div')
  quickCard.className = 'card'
  quickCard.style.cssText = 'display:flex;flex-direction:column;gap:6px;'
  const qRow = document.createElement('div')
  qRow.className = 'row'
  const qMeth = document.createElement('select')
  qMeth.setAttribute('aria-label', 'Quick request method')
  qMeth.className = 'mono'
  for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as HttpMethod[]) {
    const o = document.createElement('option')
    o.value = m
    o.textContent = m
    o.selected = m === quickMethod
    qMeth.append(o)
  }
  qMeth.addEventListener('change', () => {
    quickMethod = qMeth.value as HttpMethod
  })
  const qUrl = document.createElement('input')
  qUrl.type = 'text'
  qUrl.className = 'mono'
  qUrl.style.flex = '1 1 auto'
  qUrl.value = quickUrl
  qUrl.placeholder = 'Quick request URL or {{baseUrl}}/health'
  quickUrlInputEl = qUrl
  qUrl.addEventListener('input', () => {
    quickUrl = qUrl.value
  })
  qUrl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void runQuickRequest(quickMethod, quickUrl, { fromScratchpad: true })
    }
  })
  const qSend = document.createElement('button')
  qSend.type = 'button'
  qSend.className = quickSending ? 'sm danger' : 'sm primary'
  qSend.textContent = quickSending ? 'Cancel' : 'Send'
  qSend.addEventListener('click', () =>
    void runQuickRequest(quickMethod, quickUrl, { fromScratchpad: true })
  )
  qRow.append(qMeth, qUrl, qSend)
  quickCard.append(qRow)
  body.append(quickCard)

  const actions = document.createElement('div')
  actions.className = 'row'
  const newBtn = document.createElement('button')
  newBtn.type = 'button'
  newBtn.className = 'sm primary'
  newBtn.textContent = '+ New .http File'
  newBtn.addEventListener('click', async () => {
    try {
      const starter = `# API Studio\n@baseUrl = http://localhost:3000\n\n### Health Check\n# @expect status 200\nGET {{baseUrl}}/health\nAccept: application/json\n`
      const res = await orca.plugin.request('workspace.createHttpFile', {
        fileName: 'api-requests.http',
        content: starter,
        open: true,
        overwrite: false
      })
      showToast(`Created ${res.relativePath}`)
      await refreshWorkspace(true)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not create file')
    }
  })

  const scanBtn = document.createElement('button')
  scanBtn.type = 'button'
  scanBtn.className = 'sm'
  scanBtn.textContent = scanningRoutes ? 'Scanning…' : 'Scan Repo Routes'
  scanBtn.title = 'Auto-discover Next.js, Express, FastAPI, Go, ASP.NET, and OpenAPI routes'
  scanBtn.disabled = scanningRoutes
  scanBtn.addEventListener('click', async () => {
    scanningRoutes = true
    renderBody()
    try {
      const res = await orca.plugin.request('routes.scan', undefined)
      discoveredRoutes = res.routes
      showToast(
        discoveredRoutes.length
          ? `Discovered ${discoveredRoutes.length} endpoints`
          : 'No framework routes or OpenAPI specs found in workspace'
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Route scan failed')
    } finally {
      scanningRoutes = false
      renderBody()
    }
  })

  const importShortcut = document.createElement('button')
  importShortcut.type = 'button'
  importShortcut.className = 'sm ghost'
  importShortcut.textContent = 'Import'
  importShortcut.addEventListener('click', () => {
    activeTab = 'import'
    renderTabs()
    renderBody()
  })

  actions.className = 'row wrap'
  actions.append(newBtn, scanBtn, importShortcut)
  body.append(actions)

  if (discoveredRoutes.length > 0) {
    const rCard = document.createElement('div')
    rCard.className = 'card'
    rCard.style.cssText = 'display:flex;flex-direction:column;gap:6px;'
    const rHead = document.createElement('div')
    rHead.className = 'row'
    const rTitle = document.createElement('strong')
    rTitle.style.flex = '1 1 auto'
    rTitle.textContent = `Discovered Routes (${discoveredRoutes.length})`
    const expBtn = document.createElement('button')
    expBtn.type = 'button'
    expBtn.className = 'sm primary'
    expBtn.textContent = 'Export .http'
    expBtn.addEventListener('click', async () => {
      try {
        const res = await orca.plugin.request('routes.exportHttp', {
          routes: discoveredRoutes,
          fileName: 'workspace-routes.http',
          overwrite: false
        })
        showToast(`Exported ${res.count} routes to ${res.relativePath}`)
        await refreshWorkspace(true)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Export failed')
      }
    })
    rHead.append(rTitle, expBtn)
    rCard.append(rHead)

    const rList = document.createElement('div')
    rList.style.cssText = 'display:flex;flex-direction:column;gap:4px;max-block-size:170px;overflow:auto;'
    for (const rt of discoveredRoutes.slice(0, 40)) {
      const rRow = document.createElement('div')
      rRow.className = 'row'
      const mBadge = document.createElement('span')
      mBadge.className = `badge m-${rt.method}`
      mBadge.textContent = rt.method
      const pathSpan = document.createElement('span')
      pathSpan.className = 'mono truncate'
      pathSpan.style.flex = '1 1 auto'
      pathSpan.textContent = rt.path
      const fwBadge = document.createElement('span')
      fwBadge.className = 'badge m-HEAD'
      fwBadge.textContent = rt.framework
      const tryBtn = document.createElement('button')
      tryBtn.type = 'button'
      tryBtn.className = 'sm ghost'
      tryBtn.textContent = 'Try'
      tryBtn.title = `Try ${rt.method} ${rt.path}`
      tryBtn.addEventListener('click', () => {
        const baseUrl = resolveDefaultBaseUrl()
        if (rt.path.includes('{{')) {
          quickMethod = rt.method
          quickUrl = `${baseUrl}${rt.path}`
          renderBody()
          quickUrlInputEl?.focus()
          showToast('Replace {{param}} placeholders and press Send')
          return
        }
        void runQuickRequest(rt.method, `{{baseUrl}}${rt.path}`, {
          name: rt.name,
          body: rt.sampleBody || '',
          fileVariables: { baseUrl }
        })
      })
      rRow.append(mBadge, pathSpan, fwBadge, tryBtn)
      rList.append(rRow)
    }
    rCard.append(rList)
    body.append(rCard)
  }

  const files = workspace?.files || []
  if (files.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    empty.innerHTML = `
      <strong>No .http or .rest files in this workspace</strong>
      <span>Click <b>+ New .http File</b> or import a cURL / Postman / OpenAPI spec to get started.</span>
    `
    body.append(empty)
    return
  }

  for (const file of files) {
    const card = document.createElement('div')
    card.className = 'card'
    card.style.cssText = 'display:flex;flex-direction:column;gap:6px;'

    const fHead = document.createElement('div')
    fHead.className = 'row'
    const fName = document.createElement('strong')
    fName.className = 'truncate mono'
    fName.style.flex = '1 1 auto'
    fName.title = file.relativePath
    fName.textContent = file.relativePath
    const openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.className = 'sm'
    openBtn.textContent = 'Open'
    openBtn.addEventListener('click', async () => {
      try {
        const res = await orca.plugin.request('workspace.openFile', {
          relativePath: file.relativePath
        })
        if (!res.opened) showToast('Could not open file in editor.')
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not open file')
      }
    })
    fHead.append(fName, openBtn)
    card.append(fHead)

    file.requests.forEach((req, idx) => {
      const key = `${file.relativePath}#${idx}`
      const row = document.createElement('div')
      row.className = 'row'
      const badge = document.createElement('span')
      badge.className = `badge m-${req.method}`
      badge.textContent = req.method
      const title = document.createElement('span')
      title.className = 'truncate'
      title.style.flex = '1 1 auto'
      title.title = req.url
      title.textContent = req.name
      const isBusy = runningFileKeys.has(key)
      const runBtn = document.createElement('button')
      runBtn.type = 'button'
      runBtn.className = 'sm ghost'
      runBtn.textContent = isBusy ? '…' : 'Run'
      runBtn.disabled = isBusy
      runBtn.addEventListener('click', async () => {
        runningFileKeys.add(key)
        renderBody()
        try {
          const res = await orca.plugin.request('http.sendFromFile', {
            relativePath: file.relativePath,
            requestIndex: idx,
            ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
          })
          selectedHistoryId = res.entry.id
          await refreshHistory()
          activeTab = 'history'
          renderTabs()
          showToast(`${res.response.status || 'ERR'} · ${res.response.timing.totalMs}ms`)
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Run failed')
        } finally {
          runningFileKeys.delete(key)
          renderBody()
        }
      })
      row.append(badge, title, runBtn)
      card.append(row)
    })

    body.append(card)
  }
}

function renderHistoryTab(): void {
  const bar = document.createElement('div')
  bar.className = 'row'
  const count = document.createElement('span')
  count.className = 'muted'
  count.style.flex = '1 1 auto'
  count.textContent = `${history.length} saved runs (secrets redacted)`
  const clr = document.createElement('button')
  clr.type = 'button'
  clr.className = 'sm danger'
  clr.textContent = 'Clear'
  clr.disabled = history.length === 0
  clr.addEventListener('click', async () => {
    try {
      await orca.plugin.request('history.clear', undefined)
      history = []
      selectedHistoryId = ''
      diffRightId = ''
      renderTabs()
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to clear history')
    }
  })
  bar.append(count, clr)
  body.append(bar)

  if (history.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    empty.textContent = 'No requests recorded yet. Run any request from a .http file.'
    body.append(empty)
    return
  }

  const cur = history.find((h) => h.id === selectedHistoryId) || history[0]
  if (cur && selectedHistoryId !== cur.id) selectedHistoryId = cur.id

  const list = document.createElement('div')
  list.style.cssText = 'display:flex;flex-direction:column;gap:3px;max-block-size:200px;overflow:auto;'
  for (const h of history) {
    const rowWrap = document.createElement('div')
    rowWrap.className = 'row'
    rowWrap.style.gap = '3px'

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `list-item${h.id === cur?.id ? ' active' : ''}`
    btn.style.flex = '1 1 auto'
    const m = document.createElement('span')
    m.className = `badge m-${h.method}`
    m.textContent = h.method
    const st = document.createElement('span')
    st.className = `badge ${statusClass(h.response.status)}`
    st.textContent = String(h.response.status || 'ERR')
    const nm = document.createElement('span')
    nm.className = 'truncate'
    nm.style.flex = '1 1 auto'
    nm.textContent = h.name
    const tm = document.createElement('span')
    tm.className = 'mono muted'
    tm.style.fontSize = '11px'
    tm.textContent = `${h.response.timing.totalMs}ms`
    btn.append(m, st, nm, tm)
    btn.addEventListener('click', () => {
      selectedHistoryId = h.id
      if (diffRightId === h.id) diffRightId = ''
      renderBody()
    })

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'ghost sm'
    delBtn.textContent = '×'
    delBtn.title = 'Delete entry'
    delBtn.addEventListener('click', async () => {
      try {
        await orca.plugin.request('history.delete', { id: h.id })
        history = history.filter((x) => x.id !== h.id)
        if (selectedHistoryId === h.id) selectedHistoryId = history[0]?.id || ''
        if (diffRightId === h.id) diffRightId = ''
        renderTabs()
        renderBody()
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to delete entry')
      }
    })

    rowWrap.append(btn, delBtn)
    list.append(rowWrap)
  }
  body.append(list)

  if (!cur) return

  const detail = document.createElement('div')
  detail.className = 'card'
  detail.style.cssText = 'display:flex;flex-direction:column;gap:8px;'

  const dHead = document.createElement('div')
  dHead.className = 'row wrap'
  const dmBadge = document.createElement('span')
  dmBadge.className = `badge m-${cur.method}`
  dmBadge.textContent = cur.method
  const dsBadge = document.createElement('span')
  dsBadge.className = `badge ${statusClass(cur.response.status)}`
  dsBadge.textContent = `${cur.response.status} ${cur.response.statusText}`.trim()
  const dMeta = document.createElement('span')
  dMeta.className = 'mono muted'
  dMeta.textContent = `${cur.response.timing.totalMs}ms · ${formatBytes(cur.response.sizeBytes)} · ${formatTimeAgo(cur.response.timestamp)}`
  const replayBtn = document.createElement('button')
  replayBtn.type = 'button'
  replayBtn.className = 'sm primary'
  replayBtn.textContent = 'Replay'
  replayBtn.addEventListener('click', async () => {
    if (cur.sourceFile !== undefined && cur.requestIndex !== undefined) {
      try {
        const res = await orca.plugin.request('http.sendFromFile', {
          relativePath: cur.sourceFile,
          requestIndex: cur.requestIndex,
          ...(cur.envName ? { envName: cur.envName } : {})
        })
        selectedHistoryId = res.entry.id
        await refreshHistory()
        renderTabs()
        renderBody()
        showToast(`${res.response.status || 'ERR'} · ${res.response.timing.totalMs}ms`)
        return
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Replay failed')
        return
      }
    }
    const targetUrl = cur.resolvedUrl || cur.url
    const hasRedacted =
      targetUrl.includes('[REDACTED]') ||
      (cur.requestBody || '').includes('[REDACTED]') ||
      Object.values(cur.requestHeaders || {}).some((v) => v.includes('[REDACTED]'))
    const isTruncated = /\.\.\.\s*\[truncated \d+ chars\]$/.test(cur.requestBody || '')
    if (isTruncated) {
      showToast('Original body was truncated in history; re-run from the .http editor instead.')
      return
    }
    if (hasRedacted) {
      showToast('Note: secrets were redacted in history; sending without redacted auth headers.')
    }
    const safeHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(cur.requestHeaders || {})) {
      if (!v.includes('[REDACTED]')) safeHeaders[k] = v
    }
    void runQuickRequest(cur.method as HttpMethod, targetUrl, {
      name: cur.name,
      body: cur.requestBody || '',
      headers: safeHeaders,
      envName: cur.envName
    })
  })
  dHead.append(dmBadge, dsBadge, dMeta, replayBtn)

  const urlEl = document.createElement('div')
  urlEl.className = 'mono muted truncate'
  urlEl.title = cur.resolvedUrl
  urlEl.textContent = cur.resolvedUrl

  const errDiv = cur.response.error ? document.createElement('div') : null
  if (errDiv && cur.response.error) {
    errDiv.style.cssText = 'color:var(--as-err);font-size:12px;'
    errDiv.textContent = `${cur.response.error}${cur.response.errorHint ? ` — ${cur.response.errorHint}` : ''}`
  }

  const agentBar = document.createElement('div')
  agentBar.className = 'row wrap'
  for (const [goal, label] of [
    ['debug', 'Debug with Agent'],
    ['types', 'Gen TS + Zod'],
    ['tests', 'Write Tests']
  ] as [AgentHandoffGoal, string][]) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'sm'
    b.textContent = label
    b.addEventListener('click', () => void handoff(goal, cur))
    agentBar.append(b)
  }

  // Optional diff picker
  const others = history.filter((x) => x.id !== cur.id)
  const diffRow = document.createElement('div')
  diffRow.className = 'row'
  const diffSel = document.createElement('select')
  diffSel.setAttribute('aria-label', 'Diff response against another run')
  diffSel.style.flex = '1 1 auto'
  const noneOpt = document.createElement('option')
  noneOpt.value = ''
  noneOpt.textContent = 'View response body (or pick run to diff)…'
  diffSel.append(noneOpt)
  for (const o of others) {
    const opt = document.createElement('option')
    opt.value = o.id
    opt.textContent = `Diff vs ${o.method} ${o.name} (${o.response.status}) · ${formatTimeAgo(o.response.timestamp)}`
    opt.selected = o.id === diffRightId
    diffSel.append(opt)
  }
  diffSel.addEventListener('change', () => {
    diffRightId = diffSel.value
    renderBody()
  })
  diffRow.append(diffSel)

  detail.append(dHead, urlEl)
  if (errDiv) detail.append(errDiv)
  detail.append(agentBar, diffRow)

  const cmp = diffRightId ? others.find((x) => x.id === diffRightId) : null
  if (cmp) {
    const lines = diffLines(
      tryFormatJson(cmp.response.body).formatted,
      tryFormatJson(cur.response.body).formatted
    )
    const box = document.createElement('div')
    box.className = 'diff-box'
    box.style.maxBlockSize = '280px'
    for (const l of lines.slice(0, 500)) {
      const r = document.createElement('div')
      r.className = `diff-line diff-${l.type}`
      r.innerHTML = `<span class="ln">${l.leftLine ?? ''}</span><span class="ln">${l.rightLine ?? ''}</span><span>${l.type === 'add' ? '+' : l.type === 'remove' ? '-' : ' '}</span>`
      const txt = document.createElement('span')
      txt.textContent = l.text
      r.append(txt)
      box.append(r)
    }
    detail.append(box)
  } else {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '280px'
    renderHighlightedJson(pre, tryFormatJson(cur.response.body).formatted)
    detail.append(pre)
  }

  body.append(detail)
}

function buildStreamMessageNode(m: StreamMessage): HTMLDivElement {
  const row = document.createElement('div')
  row.style.cssText = 'border-block-end:1px solid var(--as-border);padding-block-end:5px;'
  const meta = document.createElement('div')
  meta.className = 'row'
  const dir = document.createElement('span')
  dir.className = `badge ${m.direction === 'in' ? 'st-2xx' : m.direction === 'out' ? 'st-3xx' : 'm-HEAD'}`
  dir.textContent =
    m.direction === 'in'
      ? m.eventType
        ? `IN:${m.eventType}`
        : 'IN'
      : m.direction.toUpperCase()
  const t = document.createElement('span')
  t.className = 'mono muted'
  t.style.fontSize = '11px'
  t.textContent = new Date(m.timestamp).toLocaleTimeString()
  meta.append(dir, t)
  const data = document.createElement('pre')
  data.className = 'mono'
  data.style.cssText = 'margin:3px 0 0;white-space:pre-wrap;word-break:break-word;'
  data.textContent = m.data
  row.append(meta, data)
  return row
}

function getActiveStreamConn(): StreamStatus | undefined {
  return streamConnections.find(
    (c) =>
      c.connectionId === activeStreamId &&
      (c.state === 'connecting' || c.state === 'open')
  )
}

function updateStreamStatusText(): void {
  if (!streamStatusLabelEl) return
  const activeConn = getActiveStreamConn()
  const latest = streamConnections.find((c) => c.connectionId === activeStreamId)
  if (activeConn) {
    streamStatusLabelEl.textContent = `${activeConn.kind.toUpperCase()} ${activeConn.state} · ${streamMessages.length} frames`
  } else if (latest?.state === 'error' && latest.error) {
    streamStatusLabelEl.textContent = `${latest.kind.toUpperCase()} error: ${latest.error}`
  } else {
    streamStatusLabelEl.textContent = `Idle · ${streamMessages.length} frames`
  }
}

function renderStreamsTab(): void {
  const activeConn = getActiveStreamConn()
  const form = document.createElement('div')
  form.className = 'card'
  form.style.cssText = 'display:flex;flex-direction:column;gap:8px;'

  const row1 = document.createElement('div')
  row1.className = 'row'
  const kindSel = document.createElement('select')
  kindSel.setAttribute('aria-label', 'Stream protocol')
  kindSel.disabled = Boolean(activeConn)
  for (const [val, txt] of [
    ['ws', 'WebSocket'],
    ['sse', 'SSE']
  ]) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = txt
    opt.selected = streamKind === val
    kindSel.append(opt)
  }
  kindSel.addEventListener('change', () => {
    streamKind = kindSel.value === 'sse' ? 'sse' : 'ws'
    if (streamKind === 'sse' && streamUrl.startsWith('ws')) {
      streamUrl = streamUrl.replace(/^ws/, 'http')
    } else if (streamKind === 'ws' && streamUrl.startsWith('http')) {
      streamUrl = streamUrl.replace(/^http/, 'ws')
    }
    renderBody()
  })

  const urlInp = document.createElement('input')
  urlInp.type = 'text'
  urlInp.className = 'mono'
  urlInp.style.flex = '1 1 auto'
  urlInp.value = streamUrl
  urlInp.placeholder = streamKind === 'ws' ? 'ws://localhost:3000/ws' : 'http://localhost:3000/events'
  urlInp.addEventListener('input', () => {
    streamUrl = urlInp.value
  })

  const connBtn = document.createElement('button')
  connBtn.type = 'button'
  connBtn.className = activeConn ? 'danger' : 'primary'
  connBtn.textContent = activeConn ? 'Disconnect' : 'Connect'
  connBtn.addEventListener('click', async () => {
    if (activeConn) {
      try {
        await orca.plugin.request('stream.disconnect', { connectionId: activeConn.connectionId })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Disconnect failed')
      }
      return
    }
    const headers: Record<string, string> = {}
    for (const line of streamHeadersRaw.split('\n')) {
      const sep = line.indexOf(':')
      if (sep > 0) {
        const k = line.slice(0, sep).trim()
        if (k) headers[k] = line.slice(sep + 1).trim()
      }
    }
    try {
      const status = await orca.plugin.request('stream.connect', {
        kind: streamKind,
        url: streamUrl,
        headers,
        ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
      })
      activeStreamId = status.connectionId
      streamConnections = [
        status,
        ...streamConnections.filter((c) => c.connectionId !== status.connectionId)
      ]
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Connection failed')
    }
  })

  row1.append(kindSel, urlInp, connBtn)
  form.append(row1)

  const hdrTa = document.createElement('textarea')
  hdrTa.className = 'code'
  hdrTa.rows = 2
  hdrTa.placeholder = 'Optional headers (one per line), e.g. Authorization: Bearer {{API_TOKEN}}'
  hdrTa.value = streamHeadersRaw
  hdrTa.addEventListener('input', () => {
    streamHeadersRaw = hdrTa.value
  })
  form.append(hdrTa)

  if (activeConn && activeConn.kind === 'ws' && activeConn.state === 'open') {
    const sendRow = document.createElement('div')
    sendRow.className = 'row'
    const draftInp = document.createElement('input')
    draftInp.type = 'text'
    draftInp.className = 'mono'
    draftInp.style.flex = '1 1 auto'
    draftInp.value = streamDraft
    draftInp.placeholder = 'Message to send…'
    draftInp.addEventListener('input', () => {
      streamDraft = draftInp.value
    })
    const sendBtn = document.createElement('button')
    sendBtn.type = 'button'
    sendBtn.className = 'sm primary'
    sendBtn.textContent = 'Send Frame'
    sendBtn.addEventListener('click', async () => {
      try {
        await orca.plugin.request('stream.send', {
          connectionId: activeConn.connectionId,
          data: streamDraft
        })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Send failed')
      }
    })
    sendRow.append(draftInp, sendBtn)
    form.append(sendRow)
  }

  body.append(form)

  // Live frames log (updated incrementally so typing in draftInp never loses focus)
  const logHead = document.createElement('div')
  logHead.className = 'row'
  const statusLabel = document.createElement('span')
  statusLabel.className = 'muted'
  statusLabel.style.flex = '1 1 auto'
  streamStatusLabelEl = statusLabel
  updateStreamStatusText()

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = 'sm ghost'
  clearBtn.textContent = 'Clear'
  clearBtn.addEventListener('click', () => {
    streamMessages = []
    renderBody()
  })
  logHead.append(statusLabel, clearBtn)
  body.append(logHead)

  const logBox = document.createElement('div')
  logBox.className = 'card scroll'
  logBox.style.cssText = 'flex:1 1 auto;display:flex;flex-direction:column;gap:6px;min-block-size:180px;'
  streamLogBoxEl = logBox
  if (streamMessages.length === 0) {
    const e = document.createElement('div')
    e.className = 'empty-state'
    e.textContent = 'Connect to a WebSocket or SSE endpoint to stream live messages here.'
    logBox.append(e)
  } else {
    for (const m of streamMessages.slice(0, 150)) {
      logBox.append(buildStreamMessageNode(m))
    }
  }
  body.append(logBox)
}

function renderWebhooksTab(): void {
  const ctrl = document.createElement('div')
  ctrl.className = 'card'
  ctrl.style.cssText = 'display:flex;flex-direction:column;gap:8px;'

  const top = document.createElement('div')
  top.className = 'row wrap'
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = webhookStatus.running ? 'danger' : 'primary'
  toggle.textContent = webhookStatus.running ? 'Stop Catcher' : 'Start Local Webhook Catcher'
  toggle.addEventListener('click', async () => {
    try {
      webhookStatus = webhookStatus.running
        ? await orca.plugin.request('webhook.stop', undefined)
        : await orca.plugin.request('webhook.start', {})
      renderHeader()
      renderTabs()
      renderBody()
      if (webhookStatus.url) showToast(`Listening on ${webhookStatus.url}`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Webhook server error')
    }
  })

  top.append(toggle)

  if (webhookStatus.running && webhookStatus.url) {
    const urlBadge = document.createElement('code')
    urlBadge.className = 'mono'
    urlBadge.style.cssText =
      'padding:4px 7px;background:var(--as-bg);border:1px solid var(--as-border);border-radius:var(--as-radius);flex:1 1 auto;'
    urlBadge.textContent = webhookStatus.url
    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'sm'
    copyBtn.textContent = 'Copy URL'
    copyBtn.addEventListener('click', async () => {
      await copyText(webhookStatus.url!)
      showToast('Webhook URL copied')
    })
    top.append(urlBadge, copyBtn)
  }

  // Mock Reply Config (backed by module drafts so incoming hits never wipe unsaved edits)
  if (!replyDraftDirty) {
    replyStatusDraft = String(webhookStatus.replyStatus)
    replyCtDraft = webhookStatus.replyContentType
    replyBodyDraft = webhookStatus.replyBody
  }
  const replyDetails = document.createElement('details')
  const sum = document.createElement('summary')
  sum.className = 'muted'
  sum.style.cursor = 'pointer'
  sum.textContent = `Custom Mock Reply (${webhookStatus.replyStatus} ${webhookStatus.replyContentType})`
  replyDetails.append(sum)

  const replyForm = document.createElement('div')
  replyForm.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-block-start:6px;'
  const rRow = document.createElement('div')
  rRow.className = 'row'
  const stInp = document.createElement('input')
  stInp.type = 'number'
  stInp.value = replyStatusDraft
  stInp.style.inlineSize = '80px'
  stInp.addEventListener('input', () => {
    replyStatusDraft = stInp.value
    replyDraftDirty = true
  })
  const ctInp = document.createElement('input')
  ctInp.type = 'text'
  ctInp.value = replyCtDraft
  ctInp.style.flex = '1 1 auto'
  ctInp.addEventListener('input', () => {
    replyCtDraft = ctInp.value
    replyDraftDirty = true
  })
  rRow.append(stInp, ctInp)

  const bodyInp = document.createElement('textarea')
  bodyInp.className = 'code'
  bodyInp.rows = 3
  bodyInp.value = replyBodyDraft
  bodyInp.addEventListener('input', () => {
    replyBodyDraft = bodyInp.value
    replyDraftDirty = true
  })

  const saveReply = document.createElement('button')
  saveReply.type = 'button'
  saveReply.className = 'sm'
  saveReply.style.alignSelf = 'flex-start'
  saveReply.textContent = 'Update Mock Reply'
  saveReply.addEventListener('click', async () => {
    try {
      ignoreNextWebhookStatusRender = true
      webhookStatus = await orca.plugin.request('webhook.updateReply', {
        replyStatus: Number(stInp.value) || 200,
        replyContentType: ctInp.value,
        replyBody: bodyInp.value
      })
      replyDraftDirty = false
      sum.textContent = `Custom Mock Reply (${webhookStatus.replyStatus} ${webhookStatus.replyContentType})`
      showToast('Updated mock reply')
    } catch (err) {
      ignoreNextWebhookStatusRender = false
      showToast(err instanceof Error ? err.message : 'Failed to update reply')
    }
  })
  replyForm.append(rRow, bodyInp, saveReply)
  replyDetails.append(replyForm)

  ctrl.append(top, replyDetails)
  body.append(ctrl)

  // Multi-Route Local Mock API Rules Card
  const mockCard = document.createElement('div')
  mockCard.className = 'card'
  mockCard.style.cssText = 'display:flex;flex-direction:column;gap:8px;'
  const mHead = document.createElement('div')
  mHead.className = 'row'
  const mTitle = document.createElement('strong')
  mTitle.style.flex = '1 1 auto'
  mTitle.textContent = `Mock Routes (${webhookStatus.mockRoutes.length})`
  const addMockBtn = document.createElement('button')
  addMockBtn.type = 'button'
  addMockBtn.className = 'sm'
  addMockBtn.textContent = '+ Add Route'
  addMockBtn.addEventListener('click', async () => {
    try {
      const newRule: MockRouteRule = {
        id: `mock-${Date.now().toString(36)}`,
        enabled: true,
        method: 'GET',
        pathPattern: '/api/users/:id',
        status: 200,
        delayMs: 0,
        contentType: 'application/json',
        body: '{\n  "id": "{{params.id}}",\n  "mocked": true\n}'
      }
      webhookStatus = await orca.plugin.request('mock.setRoutes', {
        routes: [...webhookStatus.mockRoutes, newRule]
      })
      renderHeader()
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to add route')
    }
  })
  mHead.append(mTitle, addMockBtn)
  mockCard.append(mHead)

  if (webhookStatus.mockRoutes.length === 0) {
    const mHint = document.createElement('span')
    mHint.className = 'muted'
    mHint.textContent =
      'Add custom routes (e.g. GET /api/users/:id -> 200 with {{params.id}} & optional latency ms) to mock backend APIs locally.'
    mockCard.append(mHint)
  } else {
    webhookStatus.mockRoutes.forEach((rule, idx) => {
      const box = document.createElement('div')
      box.style.cssText =
        'border:1px solid var(--as-border);border-radius:var(--as-radius);padding:6px;display:flex;flex-direction:column;gap:5px;'
      const r1 = document.createElement('div')
      r1.className = 'row'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = rule.enabled
      const mSel = document.createElement('select')
      for (const m of ['ANY', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as ('ANY' | HttpMethod)[]) {
        const o = document.createElement('option')
        o.value = m
        o.textContent = m
        o.selected = m === rule.method
        mSel.append(o)
      }
      const pInp = document.createElement('input')
      pInp.type = 'text'
      pInp.className = 'mono'
      pInp.style.flex = '1 1 auto'
      pInp.value = rule.pathPattern
      pInp.placeholder = '/api/users/:id'
      const stInpRule = document.createElement('input')
      stInpRule.type = 'number'
      stInpRule.style.inlineSize = '60px'
      stInpRule.value = String(rule.status)
      stInpRule.title = 'HTTP status'
      const dlInp = document.createElement('input')
      dlInp.type = 'number'
      dlInp.style.inlineSize = '62px'
      dlInp.value = String(rule.delayMs)
      dlInp.title = 'Simulated delay (ms)'
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'ghost sm'
      del.textContent = '×'

      const bTa = document.createElement('textarea')
      bTa.className = 'code'
      bTa.rows = 2
      bTa.value = rule.body

      const saveRoutes = async (nextRoutes: MockRouteRule[], keepFocus = true) => {
        try {
          if (keepFocus) ignoreNextWebhookStatusRender = true
          webhookStatus = await orca.plugin.request('mock.setRoutes', { routes: nextRoutes })
          renderHeader()
        } catch (err) {
          ignoreNextWebhookStatusRender = false
          showToast(err instanceof Error ? err.message : 'Failed to save mock route')
        }
      }
      const updateRule = () => {
        const next = webhookStatus.mockRoutes.map((x, j) =>
          j === idx
            ? {
                ...x,
                enabled: cb.checked,
                method: mSel.value as 'ANY' | HttpMethod,
                pathPattern: pInp.value,
                status: Number(stInpRule.value) || 200,
                delayMs: Number(dlInp.value) || 0,
                body: bTa.value
              }
            : x
        )
        void saveRoutes(next, true)
      }
      cb.addEventListener('change', updateRule)
      mSel.addEventListener('change', updateRule)
      pInp.addEventListener('change', updateRule)
      stInpRule.addEventListener('change', updateRule)
      dlInp.addEventListener('change', updateRule)
      bTa.addEventListener('change', updateRule)
      del.addEventListener('click', async () => {
        await saveRoutes(
          webhookStatus.mockRoutes.filter((_, j) => j !== idx),
          false
        )
        renderBody()
      })
      r1.append(cb, mSel, pInp, stInpRule, dlInp, del)
      box.append(r1, bTa)
      mockCard.append(box)
    })
  }
  body.append(mockCard)

  // Dedicated Hits sub-container so incoming hits update live without tearing down config forms above
  const hitsSection = document.createElement('div')
  hitsSection.style.cssText = 'display:flex;flex-direction:column;gap:8px;'
  webhookHitsContainerEl = hitsSection
  renderWebhookHitsSection()
  body.append(hitsSection)
}

function renderWebhookHitsSection(): void {
  const container = webhookHitsContainerEl
  if (!container) return
  container.textContent = ''

  const hitsBar = document.createElement('div')
  hitsBar.className = 'row'
  const hitsLbl = document.createElement('span')
  hitsLbl.className = 'muted'
  hitsLbl.style.flex = '1 1 auto'
  hitsLbl.textContent = `Captured webhooks (${webhookStatus.hits.length})`
  const clrBtn = document.createElement('button')
  clrBtn.type = 'button'
  clrBtn.className = 'sm ghost'
  clrBtn.textContent = 'Clear'
  clrBtn.disabled = webhookStatus.hits.length === 0
  clrBtn.addEventListener('click', async () => {
    try {
      ignoreNextWebhookStatusRender = true
      webhookStatus = await orca.plugin.request('webhook.clearHits', undefined)
      selectedWebhookId = ''
      renderTabs()
      renderWebhookHitsSection()
    } catch (err) {
      ignoreNextWebhookStatusRender = false
      showToast(err instanceof Error ? err.message : 'Failed to clear hits')
    }
  })
  hitsBar.append(hitsLbl, clrBtn)
  container.append(hitsBar)

  if (webhookStatus.hits.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    empty.textContent = webhookStatus.running
      ? `Send any HTTP request to ${webhookStatus.url}/your-path to inspect it live.`
      : 'Start the local 127.0.0.1 webhook catcher to inspect Stripe, GitHub, or local callback payloads.'
    container.append(empty)
    return
  }

  const cur: WebhookHit | undefined =
    webhookStatus.hits.find((h) => h.id === selectedWebhookId) || webhookStatus.hits[0]
  if (cur && selectedWebhookId !== cur.id) selectedWebhookId = cur.id

  const list = document.createElement('div')
  list.style.cssText = 'display:flex;flex-direction:column;gap:3px;max-block-size:160px;overflow:auto;'
  for (const hit of webhookStatus.hits) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `list-item${hit.id === cur?.id ? ' active' : ''}`
    const mBadge = document.createElement('span')
    mBadge.className = `badge m-${hit.method}`
    mBadge.textContent = hit.method
    const pSpan = document.createElement('span')
    pSpan.className = 'mono truncate'
    pSpan.style.flex = '1 1 auto'
    pSpan.textContent = hit.path
    const tSpan = document.createElement('span')
    tSpan.className = 'mono muted'
    tSpan.style.fontSize = '11px'
    tSpan.textContent = new Date(hit.timestamp).toLocaleTimeString()
    btn.append(mBadge, pSpan, tSpan)
    btn.addEventListener('click', () => {
      selectedWebhookId = hit.id
      renderWebhookHitsSection()
    })
    list.append(btn)
  }
  container.append(list)

  if (cur) {
    const card = document.createElement('div')
    card.className = 'card'
    card.style.cssText = 'display:flex;flex-direction:column;gap:6px;'
    const hTitle = document.createElement('div')
    hTitle.className = 'row'
    const hmBadge = document.createElement('span')
    hmBadge.className = `badge m-${cur.method}`
    hmBadge.textContent = cur.method
    const hPath = document.createElement('strong')
    hPath.className = 'mono truncate'
    hPath.style.flex = '1 1 auto'
    hPath.textContent = cur.path
    const copyHit = document.createElement('button')
    copyHit.type = 'button'
    copyHit.className = 'sm ghost'
    copyHit.textContent = 'Copy Body'
    copyHit.addEventListener('click', async () => {
      await copyText(cur.body)
      showToast('Webhook payload copied')
    })
    hTitle.append(hmBadge, hPath, copyHit)

    const hdrPre = document.createElement('pre')
    hdrPre.className = 'code-view'
    hdrPre.style.maxBlockSize = '110px'
    hdrPre.textContent = Object.entries(cur.headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n')

    const bodyPre = document.createElement('pre')
    bodyPre.className = 'code-view'
    bodyPre.style.maxBlockSize = '180px'
    renderHighlightedJson(bodyPre, tryFormatJson(cur.body).formatted)

    // Replay captured webhook payload preserving query string & safe non-hop-by-hop headers
    const qsEntries = Object.entries(cur.query || {})
    const qsStr =
      qsEntries.length > 0
        ? `?${qsEntries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : ''
    const repRow = document.createElement('div')
    repRow.className = 'row'
    const repUrl = document.createElement('input')
    repUrl.type = 'text'
    repUrl.className = 'mono'
    repUrl.style.flex = '1 1 auto'
    repUrl.value = `${replayTargetUrl.replace(/\/$/, '')}${cur.path}${qsStr}`
    repUrl.placeholder = 'http://localhost:3000/webhooks'
    const repBtn = document.createElement('button')
    repBtn.type = 'button'
    repBtn.className = 'sm primary'
    repBtn.textContent = 'Replay Hit'
    repBtn.addEventListener('click', () => {
      try {
        replayTargetUrl = new URL(repUrl.value).origin
      } catch {
        // keep default
      }
      void runQuickRequest(cur.method as HttpMethod, repUrl.value, {
        name: `Replay ${cur.method} ${cur.path}`,
        body: cur.body,
        headers: cur.headers
      })
    })
    repRow.append(repUrl, repBtn)

    card.append(hTitle, hdrPre, bodyPre, repRow)
    container.append(card)
  }
}

function renderImportAndEnvTab(): void {
  // 1. Importer Card
  const imp = document.createElement('div')
  imp.className = 'card'
  imp.style.cssText = 'display:flex;flex-direction:column;gap:8px;'

  const impHead = document.createElement('div')
  impHead.className = 'row'
  const title = document.createElement('strong')
  title.textContent = 'Import -> .http'
  title.style.flex = '1 1 auto'
  const sel = document.createElement('select')
  sel.setAttribute('aria-label', 'Import format')
  for (const [val, txt] of [
    ['curl', 'cURL command'],
    ['postman', 'Postman v2.1 JSON'],
    ['openapi', 'OpenAPI 3 / Swagger (YAML or JSON)']
  ]) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = txt
    opt.selected = importKind === val
    sel.append(opt)
  }
  sel.addEventListener('change', () => {
    importKind = sel.value as typeof importKind
    renderBody()
  })
  impHead.append(title, sel)

  const ta = document.createElement('textarea')
  ta.className = 'code'
  ta.rows = 5
  ta.value = importInput
  ta.placeholder =
    importKind === 'curl'
      ? "Paste curl -X POST https://api.example.com/v1/items -H 'Content-Type: application/json' -d '{\"a\":1}'"
      : importKind === 'postman'
        ? 'Paste Postman Collection v2.1 JSON…'
        : 'Paste OpenAPI 3.x or Swagger 2.0 YAML or JSON…'
  ta.addEventListener('input', () => {
    importInput = ta.value
  })

  const fileRow = document.createElement('div')
  fileRow.className = 'row'
  const fnInp = document.createElement('input')
  fnInp.type = 'text'
  fnInp.className = 'mono'
  fnInp.style.flex = '1 1 auto'
  fnInp.value = importFileName
  fnInp.placeholder = 'requests/imported.http'
  fnInp.addEventListener('input', () => {
    importFileName = fnInp.value
  })

  const convertBtn = document.createElement('button')
  convertBtn.type = 'button'
  convertBtn.className = 'sm'
  convertBtn.textContent = 'Preview'
  convertBtn.addEventListener('click', () => {
    try {
      const res = importAnyToHttpText(importKind, importInput)
      importPreview = res.httpText
      showToast(`Converted ${res.count} request(s)`)
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Import failed')
    }
  })

  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'sm primary'
  saveBtn.textContent = 'Save & Open'
  saveBtn.addEventListener('click', async () => {
    try {
      const res = importAnyToHttpText(importKind, importInput)
      importPreview = res.httpText
      const created = await orca.plugin.request('workspace.createHttpFile', {
        fileName: importFileName,
        content: res.httpText,
        open: true,
        overwrite: false
      })
      showToast(`Saved ${res.count} request(s) to ${created.relativePath}`)
      await refreshWorkspace(true)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save failed')
    }
  })

  fileRow.append(fnInp, convertBtn, saveBtn)
  imp.append(impHead, ta, fileRow)

  if (importPreview) {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '150px'
    pre.textContent = importPreview
    imp.append(pre)
  }
  body.append(imp)

  // 2. Encrypted Secrets Card (secrets:own)
  const sec = document.createElement('div')
  sec.className = 'card'
  sec.style.cssText = 'display:flex;flex-direction:column;gap:8px;'
  const secTitle = document.createElement('strong')
  secTitle.textContent = 'Encrypted Secrets (use as {{KEY}})'
  sec.append(secTitle)

  const secRow = document.createElement('div')
  secRow.className = 'row'
  const skInp = document.createElement('input')
  skInp.type = 'text'
  skInp.className = 'mono'
  skInp.style.flex = '1 1 0'
  skInp.placeholder = 'API_TOKEN'
  skInp.value = secretKeyDraft
  skInp.addEventListener('input', () => {
    secretKeyDraft = skInp.value
  })
  const svInp = document.createElement('input')
  svInp.type = 'password'
  svInp.className = 'mono'
  svInp.style.flex = '1.3 1 0'
  svInp.placeholder = 'Secret value'
  svInp.value = secretValDraft
  svInp.addEventListener('input', () => {
    secretValDraft = svInp.value
  })
  const addSec = document.createElement('button')
  addSec.type = 'button'
  addSec.className = 'sm primary'
  addSec.textContent = 'Save'
  addSec.addEventListener('click', async () => {
    if (!skInp.value.trim()) return
    try {
      await orca.plugin.request('secret.set', { key: skInp.value.trim(), value: svInp.value })
      secretKeyDraft = ''
      secretValDraft = ''
      skInp.value = ''
      svInp.value = ''
      await refreshWorkspace(true)
      showToast('Secret saved in encrypted store')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not store secret')
    }
  })
  secRow.append(skInp, svInp, addSec)
  sec.append(secRow)

  const keys = workspace?.secretKeys || []
  if (keys.length === 0) {
    const hint = document.createElement('span')
    hint.className = 'muted'
    hint.textContent = 'No encrypted secrets saved yet. Values never appear in History or Agent briefs.'
    sec.append(hint)
  } else {
    for (const key of keys) {
      const r = document.createElement('div')
      r.className = 'row'
      const k = document.createElement('code')
      k.className = 'mono'
      k.style.flex = '1 1 auto'
      k.textContent = `{{${key}}}`
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'sm danger'
      del.textContent = 'Delete'
      del.addEventListener('click', async () => {
        try {
          await orca.plugin.request('secret.delete', { key })
          await refreshWorkspace(true)
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to delete secret')
        }
      })
      r.append(k, del)
      sec.append(r)
    }
  }
  body.append(sec)

  // 3. Active Environment Variables Preview
  const activeProfile = workspace?.environments.find((e) => e.name === workspace?.activeEnv)
  const envCard = document.createElement('div')
  envCard.className = 'card'
  envCard.style.cssText = 'display:flex;flex-direction:column;gap:6px;'
  const eTitle = document.createElement('strong')
  eTitle.textContent = `Active Environment: ${workspace?.activeEnv || 'default'}${activeProfile ? ` (${activeProfile.source})` : ''}`
  envCard.append(eTitle)

  if (activeProfile && Object.keys(activeProfile.variables).length > 0) {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '150px'
    pre.textContent = Object.entries(activeProfile.variables)
      .map(([k, v]) => {
        const sensitive = /(secret|token|key|password|passwd|auth)/i.test(k)
        return `${k} = ${sensitive ? '••••••••' : v}`
      })
      .join('\n')
    envCard.append(pre)
  } else {
    const hint = document.createElement('span')
    hint.className = 'muted'
    hint.textContent = 'Reads .env, .env.local, .env.<stage>, and http-client.env.json from the active Orca worktree automatically.'
    envCard.append(hint)
  }
  body.append(envCard)

  // 3b. Custom Environments Editor (reads raw customEnvs so disk .env secrets never leak into customEnvs.v1)
  const ceCard = document.createElement('div')
  ceCard.className = 'card'
  ceCard.style.cssText = 'display:flex;flex-direction:column;gap:6px;'
  const ceTitle = document.createElement('strong')
  ceTitle.textContent = 'Custom Environments (staging, prod, etc.)'
  ceCard.append(ceTitle)

  const rawCustomEntries = Object.entries(workspace?.customEnvs || {})
  for (const [envName, rawVars] of rawCustomEntries) {
    const r = document.createElement('div')
    r.className = 'row'
    const lbl = document.createElement('span')
    lbl.className = 'mono truncate'
    lbl.style.flex = '1 1 auto'
    lbl.textContent = `${envName} (${Object.keys(rawVars).length} vars)`
    const loadBtn = document.createElement('button')
    loadBtn.type = 'button'
    loadBtn.className = 'sm ghost'
    loadBtn.textContent = 'Edit'
    loadBtn.addEventListener('click', () => {
      customEnvName = envName
      customEnvText = Object.entries(rawVars)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
      renderBody()
    })
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'sm danger'
    delBtn.textContent = 'Delete'
    delBtn.addEventListener('click', async () => {
      try {
        await orca.plugin.request('env.deleteCustom', { name: envName })
        await refreshWorkspace(true)
        showToast(`Deleted environment ${envName}`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to delete environment')
      }
    })
    r.append(lbl, loadBtn, delBtn)
    ceCard.append(r)
  }

  const ceNameInp = document.createElement('input')
  ceNameInp.type = 'text'
  ceNameInp.className = 'mono'
  ceNameInp.value = customEnvName
  ceNameInp.placeholder = 'Environment name (e.g. staging)'
  ceNameInp.addEventListener('input', () => {
    customEnvName = ceNameInp.value
  })

  const ceTa = document.createElement('textarea')
  ceTa.className = 'code'
  ceTa.rows = 3
  ceTa.value = customEnvText
  ceTa.placeholder = 'baseUrl=https://staging.example.com\nAPI_VERSION=v2'
  ceTa.addEventListener('input', () => {
    customEnvText = ceTa.value
  })

  const ceSave = document.createElement('button')
  ceSave.type = 'button'
  ceSave.className = 'sm primary'
  ceSave.style.alignSelf = 'flex-start'
  ceSave.textContent = 'Save Custom Environment'
  ceSave.addEventListener('click', async () => {
    const name = customEnvName.trim()
    if (!name) {
      showToast('Enter an environment name first.')
      return
    }
    const vars: Record<string, string> = {}
    for (const line of customEnvText.split('\n')) {
      const eq = line.indexOf('=')
      if (eq > 0) {
        const k = line.slice(0, eq).trim()
        if (k && !k.startsWith('#')) vars[k] = line.slice(eq + 1).trim()
      }
    }
    try {
      await orca.plugin.request('env.saveCustom', { name, variables: vars })
      await orca.plugin.request('env.select', { name })
      await refreshWorkspace(true)
      showToast(`Saved & selected environment "${name}"`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save custom environment')
    }
  })

  ceCard.append(ceNameInp, ceTa, ceSave)
  body.append(ceCard)

  // 4. Automatic Domain Cookie Jar Manager
  const cCard = document.createElement('div')
  cCard.className = 'card'
  cCard.style.cssText = 'display:flex;flex-direction:column;gap:6px;'
  const cHead = document.createElement('div')
  cHead.className = 'row'
  const cTitle = document.createElement('strong')
  cTitle.style.flex = '1 1 auto'
  cTitle.textContent = `Cookie Jar (${cookies.length})`
  const cClear = document.createElement('button')
  cClear.type = 'button'
  cClear.className = 'sm danger'
  cClear.textContent = 'Clear All'
  cClear.disabled = cookies.length === 0
  cClear.addEventListener('click', async () => {
    try {
      const res = await orca.plugin.request('cookies.clear', undefined)
      cookies = res.cookies
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to clear cookies')
    }
  })
  cHead.append(cTitle, cClear)
  cCard.append(cHead)

  if (cookies.length === 0) {
    const cHint = document.createElement('span')
    cHint.className = 'muted'
    cHint.textContent =
      'Set-Cookie responses are automatically captured per domain and sent on follow-up requests.'
    cCard.append(cHint)
  } else {
    for (const c of cookies.slice(0, 40)) {
      const r = document.createElement('div')
      r.className = 'row'
      const lbl = document.createElement('code')
      lbl.className = 'mono truncate'
      lbl.style.flex = '1 1 auto'
      lbl.title = `${c.domain}${c.path} — ${c.name}=${c.value}`
      lbl.textContent = `${c.domain} · ${c.name}=${c.value.slice(0, 18)}${c.value.length > 18 ? '…' : ''}`
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'ghost sm'
      del.textContent = '×'
      del.addEventListener('click', async () => {
        try {
          const res = await orca.plugin.request('cookies.delete', {
            domain: c.domain,
            name: c.name,
            path: c.path
          })
          cookies = res.cookies
          renderBody()
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to delete cookie')
        }
      })
      r.append(lbl, del)
      cCard.append(r)
    }
  }
  body.append(cCard)
}

function renderBody(): void {
  streamLogBoxEl = null
  streamStatusLabelEl = null
  webhookHitsContainerEl = null
  quickUrlInputEl = null
  body.textContent = ''
  if (activeTab === 'files') renderFilesTab()
  else if (activeTab === 'history') renderHistoryTab()
  else if (activeTab === 'streams') renderStreamsTab()
  else if (activeTab === 'webhooks') renderWebhooksTab()
  else renderImportAndEnvTab()
}

function isEditingPanelInput(): boolean {
  const el = document.activeElement
  return Boolean(
    el && body.contains(el) && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')
  )
}

async function boot(): Promise<void> {
  renderHeader()
  renderTabs()
  renderBody()

  // Attach listeners BEFORE initial fetches so no startup events are missed
  orca.plugin.on('cookies.updated', ({ cookies: next }) => {
    cookies = next
    if (activeTab === 'import' && !isEditingPanelInput()) renderBody()
  })

  orca.plugin.on('workspace.updated', (snap) => {
    workspace = snap
    renderHeader()
    renderTabs()
    if ((activeTab === 'files' || activeTab === 'import') && !isEditingPanelInput()) {
      renderBody()
    }
  })

  orca.plugin.on('history.updated', ({ latest }) => {
    history = [latest, ...history.filter((h) => h.id !== latest.id)].slice(0, 200)
    if (!selectedHistoryId) selectedHistoryId = latest.id
    renderTabs()
    if (activeTab === 'history') renderBody()
  })

  orca.plugin.on('history.cleared', () => {
    history = []
    selectedHistoryId = ''
    diffRightId = ''
    renderTabs()
    if (activeTab === 'history') renderBody()
  })

  orca.plugin.on('stream.status', (status) => {
    streamConnections = [
      status,
      ...streamConnections.filter((c) => c.connectionId !== status.connectionId)
    ]
    if (status.state === 'open') activeStreamId = status.connectionId
    if (activeTab === 'streams') renderBody()
  })

  orca.plugin.on('stream.message', (msg) => {
    streamMessages = [msg, ...streamMessages].slice(0, 200)
    if (activeTab === 'streams' && streamLogBoxEl) {
      const empty = streamLogBoxEl.querySelector('.empty-state')
      if (empty) empty.remove()
      streamLogBoxEl.prepend(buildStreamMessageNode(msg))
      while (streamLogBoxEl.children.length > 150) {
        streamLogBoxEl.lastElementChild?.remove()
      }
      updateStreamStatusText()
    }
  })

  orca.plugin.on('webhook.status', (status) => {
    webhookStatus = status
    if (!selectedWebhookId && webhookStatus.hits[0]) {
      selectedWebhookId = webhookStatus.hits[0].id
    }
    renderHeader()
    renderTabs()
    if (ignoreNextWebhookStatusRender) {
      ignoreNextWebhookStatusRender = false
      if (activeTab === 'webhooks') renderWebhookHitsSection()
      return
    }
    if (activeTab === 'webhooks') renderBody()
  })

  orca.plugin.on('webhook.hit', (hit) => {
    webhookStatus = {
      ...webhookStatus,
      hits: [hit, ...webhookStatus.hits].slice(0, 50)
    }
    if (!selectedWebhookId) selectedWebhookId = hit.id
    renderHeader()
    renderTabs()
    if (activeTab === 'webhooks') renderWebhookHitsSection()
  })

  const [snapRes, histRes, whRes, stRes, ckRes] = await Promise.allSettled([
    orca.plugin.request('workspace.snapshot', {}),
    orca.plugin.request('history.list', { limit: 50 }),
    orca.plugin.request('webhook.status', undefined),
    orca.plugin.request('stream.status', undefined),
    orca.plugin.request('cookies.list', undefined)
  ])
  if (snapRes.status === 'fulfilled') workspace = snapRes.value
  if (histRes.status === 'fulfilled') {
    history = histRes.value.entries
    if (!selectedHistoryId && history[0]) selectedHistoryId = history[0].id
  }
  if (whRes.status === 'fulfilled') {
    webhookStatus = whRes.value
    if (!selectedWebhookId && webhookStatus.hits[0]) {
      selectedWebhookId = webhookStatus.hits[0].id
    }
  }
  if (stRes.status === 'fulfilled') {
    streamConnections = stRes.value.connections
    if (!activeStreamId && streamConnections[0]) {
      activeStreamId = streamConnections[0].connectionId
    }
  }
  if (ckRes.status === 'fulfilled') cookies = ckRes.value.cookies

  renderHeader()
  renderTabs()
  renderBody()
}

void boot()
