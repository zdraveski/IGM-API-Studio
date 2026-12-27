import '../protocol'
import { tryFormatJson } from '../shared/diff'
import { createIcon } from '../shared/icons'
import { importAnyToHttpText, importOpenApiToMockRoutes } from '../shared/importers'
import {
  enableTablistKeyboard,
  renderHighlightedJson,
  syncTablistRoving
} from '../shared/json-highlight'
import { extractLlmDelta } from '../shared/llm-stream'
import {
  buildSampleProtoPayload,
  parseProtoSchema,
  type ProtoSchema,
  SAMPLE_GRPC_PROTO
} from '../shared/proto-parser'
import {
  copyText,
  formatBytes,
  formatTimeAgo,
  mountStudioStyles,
  showToast
} from '../shared/styles'
import type {
  AgentHandoffGoal,
  CookieEntry,
  DiscoveredRoute,
  EnvNetworkOverride,
  GrpcCallResult,
  HistoryEntry,
  HttpMethod,
  MockRouteRule,
  StreamMessage,
  StreamStatus,
  WebhookHit,
  WebhookServerStatus,
  WorkspaceSnapshot
} from '../shared/types'
import {
  confirmActionDialog,
  createCheckboxHitbox,
  createIconButton,
  createPopupMenu,
  debounce,
  formatStatusBadge,
  humanizeAgent,
  humanizeGoal,
  nextUid,
  openAgentHandoffDialog,
  plural,
  renderBootErrorCard,
  renderDiffView,
  renderTruncationNotice,
  truncateCodePoints
} from '../shared/ui-components'

mountStudioStyles('API Studio')

type PanelTab = 'files' | 'history' | 'streams' | 'webhooks' | 'import'

let activeTab: PanelTab = 'files'
let workspace: WorkspaceSnapshot | null = null
let refreshingWorkspace = false
let discoveredRoutes: DiscoveredRoute[] = []
let scanningRoutes = false
let quickMethod: HttpMethod = 'GET'
let quickUrl = 'http://localhost:3000/health'
let quickSending = false
let quickAbort: AbortController | null = null
let lastQuickResult: HistoryEntry | null = null
const lastFileResultByPath = new Map<string, HistoryEntry>()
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
let streamKind: 'ws' | 'sse' | 'mcp' | 'grpc' = 'ws'
let streamUrl = 'ws://localhost:3000'
let streamHeadersRaw = ''
let streamConnections: StreamStatus[] = []
let activeStreamId = ''
let streamMessages: StreamMessage[] = []
let streamNewestFirst = true
let streamDraft = '{"type":"ping"}'

// Live AI / LLM SSE stream reassembly state
const MAX_LLM_ASSEMBLED_CHARS = 200_000
let llmProvider = ''
let llmAssembled = ''
let llmTruncated = false
let llmChunkCount = 0
let llmStreamStartMs = 0
let llmFirstTokenMs = 0
let llmLastTokenMs = 0
let llmBoxEl: HTMLDivElement | null = null
let llmBadgeEl: HTMLSpanElement | null = null
let llmMetaEl: HTMLSpanElement | null = null
let llmPreEl: HTMLPreElement | null = null
let llmRafId: number | null = null
let streamClearBtnEl: HTMLButtonElement | null = null

// MCP Server Inspector state
interface McpToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}
let mcpDiscoveredUrl = ''
let mcpSessionId = ''
let mcpServerInfo = ''
let mcpTools: McpToolDef[] = []
let mcpResources: { uri: string; name?: string }[] = []
let mcpSelectedTool = ''
let mcpArgsJson = '{}'
let mcpBusy = false
let mcpLastOutput = ''
let mcpLastLatencyMs = 0

// gRPC / Protobuf Unary Inspector state
let grpcProtoText = SAMPLE_GRPC_PROTO
let grpcLastParsedProto = SAMPLE_GRPC_PROTO
let grpcSchema: ProtoSchema = parseProtoSchema(SAMPLE_GRPC_PROTO)
let grpcSelectedKey = grpcSchema.services[0]?.methods[0]
  ? `${grpcSchema.services[0].fullName}/${grpcSchema.services[0].methods[0].name}`
  : ''
let grpcPayloadJson = grpcSchema.services[0]?.methods[0]
  ? JSON.stringify(
      buildSampleProtoPayload(grpcSchema, grpcSchema.services[0].methods[0].inputType),
      null,
      2
    )
  : '{}'
let grpcBusy = false
let grpcAbort: AbortController | null = null
let grpcResult: GrpcCallResult | null = null

let showAllMockRoutes = false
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

const DEMO_MOCK_ROUTES: MockRouteRule[] = [
  {
    id: 'demo-health',
    enabled: true,
    method: 'GET',
    pathPattern: '/health',
    status: 200,
    delayMs: 15,
    contentType: 'application/json',
    body: JSON.stringify(
      {
        status: 'healthy',
        service: 'api-studio-demo',
        version: '1.1.0',
        checks: { database: 'ok', cache: 'ok' }
      },
      null,
      2
    )
  },
  {
    id: 'demo-create-item',
    enabled: true,
    method: 'POST',
    pathPattern: '/api/items',
    status: 201,
    delayMs: 25,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, id: 'itm_42', status: 'created' }, null, 2)
  },
  {
    id: 'demo-get-user',
    enabled: true,
    method: 'GET',
    pathPattern: '/api/users/:id',
    status: 200,
    delayMs: 20,
    contentType: 'application/json',
    body: JSON.stringify({ id: '{{params.id}}', name: 'Ada Lovelace', role: 'owner' }, null, 2)
  }
]

async function startDemoMock(): Promise<void> {
  try {
    if (webhookStatus.mockRoutes.length === 0) {
      try {
        webhookStatus = await orca.plugin.request('webhook.status', undefined)
      } catch {
        // keep current status snapshot
      }
    }
    const mergedRoutes =
      webhookStatus.mockRoutes.length > 0 ? webhookStatus.mockRoutes : DEMO_MOCK_ROUTES
    webhookStatus = await orca.plugin.request('mock.setRoutes', { routes: mergedRoutes })
    if (!webhookStatus.running) {
      webhookStatus = await orca.plugin.request('webhook.start', {})
    }
    if (webhookStatus.url) {
      const existingDemoVars = workspace?.customEnvs?.demo || {}
      await orca.plugin.request('env.saveCustom', {
        name: 'demo',
        variables: { ...existingDemoVars, baseUrl: webhookStatus.url }
      })
      await orca.plugin.request('env.select', { name: 'demo' })
      quickUrl = `${webhookStatus.url}/health`
      await refreshWorkspace(true)
      showToast(`Demo Mock live at ${webhookStatus.url} — Env: demo selected`, 'ok')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Could not start Demo Mock', 'err')
  } finally {
    renderHeader()
    renderTabs()
    renderBody()
  }
}
let selectedWebhookId = ''
let importKind: 'curl' | 'postman' | 'openapi' | 'har' | 'insomnia' = 'curl'
let importInput = ''
let importFileName = 'requests/imported.http'
let importPreview = ''
const runningFileKeys = new Set<string>()
const fileExpandedByPath = new Map<string, boolean>()
const openEnvSections = new Set<string>(['import', 'secrets', 'active-env'])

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

const mainEl = document.createElement('main')
mainEl.className = 'pn-body scroll'
mainEl.setAttribute('aria-label', 'API Studio panel content')

const body = document.createElement('div')
body.id = 'pn-tabpanel'
body.className = 'pn-tabpanel'
body.setAttribute('role', 'tabpanel')
body.setAttribute('aria-labelledby', 'pn-tab-files')
mainEl.append(body)

shell.append(head, tabBar, mainEl)

function splitPathParts(relPath: string): { dir: string; base: string } {
  const norm = relPath.replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  if (idx < 0) return { dir: '', base: norm }
  return { dir: norm.slice(0, idx + 1), base: norm.slice(idx + 1) }
}

async function refreshWorkspace(force = false, showFeedback = false): Promise<void> {
  if (refreshingWorkspace) return
  refreshingWorkspace = true
  renderHeader()
  try {
    workspace = await orca.plugin.request('workspace.snapshot', { refresh: force })
    if (showFeedback) {
      showToast(
        `Refreshed: ${plural(workspace.files.length, '.http file')}, env ${workspace.activeEnv}`,
        'ok'
      )
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to load workspace', 'err')
  } finally {
    refreshingWorkspace = false
    renderHeader()
    renderTabs()
    if (activeTab === 'files' || activeTab === 'import') renderBody()
  }
}

async function refreshHistory(): Promise<void> {
  try {
    const res = await orca.plugin.request('history.list', { limit: 50 })
    history = res.entries
    if (!selectedHistoryId && history[0]) selectedHistoryId = history[0].id
    renderTabs()
    if (activeTab === 'history') renderBody()
  } catch {
    // ignore
  }
}

async function launchAgentDirect(goal: AgentHandoffGoal, entry: HistoryEntry): Promise<void> {
  try {
    const res = await orca.plugin.request('agent.handoff', { goal, entry })
    if (res.launched) {
      showToast(
        `Started ${humanizeAgent(res.agent)} (${humanizeGoal(goal)}) with secrets redacted.`,
        'ok'
      )
    } else {
      await copyText(res.prompt)
      showToast(res.error || 'Redacted Agent brief copied', 'warn')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Agent handoff failed', 'err')
  }
}

function stageAgentHandoff(goal: AgentHandoffGoal, entry: HistoryEntry): void {
  void openAgentHandoffDialog({
    initialGoal: goal,
    entry,
    buildBrief: async (g) => {
      const { prompt } = await orca.plugin.request('agent.buildBrief', { goal: g, entry })
      return prompt
    },
    launchAgent: async (g) => {
      await launchAgentDirect(g, entry)
    }
  })
}

function renderInlineResultStrip(entry: HistoryEntry, onDismiss: () => void): HTMLDivElement {
  const strip = document.createElement('div')
  strip.className = 'inline-result'
  strip.setAttribute('aria-live', 'polite')

  const top = document.createElement('div')
  top.className = 'row wrap'
  const stInfo = formatStatusBadge(entry.response)
  const stB = document.createElement('span')
  stB.className = `badge ${stInfo.className}`
  stB.textContent = stInfo.label

  const meta = document.createElement('span')
  meta.className = 'mono muted grow'
  meta.textContent = `${entry.response.timing.totalMs} ms · ${formatBytes(entry.response.sizeBytes)}`

  const viewBtn = document.createElement('button')
  viewBtn.type = 'button'
  viewBtn.className = 'sm ghost'
  viewBtn.textContent = 'View in History'
  viewBtn.addEventListener('click', () => {
    selectedHistoryId = entry.id
    activeTab = 'history'
    renderTabs()
    renderBody()
  })

  const closeBtn = createIconButton({
    icon: 'close',
    label: 'Dismiss inline response',
    onClick: onDismiss
  })
  top.append(stB, meta, viewBtn, closeBtn)
  strip.append(top)

  if (entry.response.error) {
    const errEl = document.createElement('div')
    errEl.className = 'field-error'
    errEl.textContent = entry.response.errorHint || entry.response.error
    strip.append(errEl)
  } else if (entry.response.body) {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '110px'
    const formatted = tryFormatJson(entry.response.body).formatted
    const snippet = formatted.length > 600 ? `${formatted.slice(0, 600)}\n…` : formatted
    renderHighlightedJson(pre, snippet)
    strip.append(pre)
  }

  return strip
}

function renderHeader(): void {
  head.textContent = ''
  const top = document.createElement('div')
  top.className = 'row'
  const wsTitle = document.createElement('h1')
  wsTitle.className = 'truncate grow'
  wsTitle.style.cssText = 'margin:0;font-size:0.84rem;font-weight:600;'
  wsTitle.textContent = workspace
    ? `${workspace.workspaceName}${workspace.branch ? ` (${workspace.branch})` : ''}`
    : 'API Studio'

  const refBtn = document.createElement('button')
  refBtn.type = 'button'
  refBtn.className = 'sm ghost'
  refBtn.disabled = refreshingWorkspace
  refBtn.setAttribute('aria-label', 'Refresh workspace files and environments')
  refBtn.append(createIcon(refreshingWorkspace ? 'spinner' : 'refresh', 13))
  const refTxt = document.createElement('span')
  refTxt.textContent = refreshingWorkspace ? 'Refreshing…' : 'Refresh'
  refBtn.append(refTxt)
  refBtn.addEventListener('click', () => void refreshWorkspace(true, true))

  top.append(wsTitle, refBtn)

  const envRow = document.createElement('div')
  envRow.className = 'row'
  const envSel = document.createElement('select')
  envSel.setAttribute('aria-label', 'Active environment')
  envSel.className = 'grow'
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
      showToast(`Switched environment to ${envSel.value}`, 'ok')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to select environment', 'err')
    }
  })

  const mockPill = document.createElement('button')
  mockPill.type = 'button'
  mockPill.className = `pill-status${webhookStatus.running ? ' ok' : ''}`
  mockPill.textContent = webhookStatus.running ? `Mock :${webhookStatus.port}` : 'Mock Off'
  mockPill.title = webhookStatus.running
    ? `Mock & Webhook Server running at ${webhookStatus.url}`
    : 'Open Mock & Webhook tab'
  mockPill.addEventListener('click', () => {
    activeTab = 'webhooks'
    renderTabs()
    renderBody()
  })

  envRow.append(envSel, mockPill)
  head.append(top, envRow)
}

function renderTabs(): void {
  tabBar.textContent = ''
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
    btn.id = `pn-tab-${t.id}`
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
  syncTablistRoving(tabBar)
  body.setAttribute('aria-labelledby', `pn-tab-${activeTab}`)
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
    switchToHistory?: boolean
  }
): Promise<void> {
  if (quickSending) {
    quickAbort?.abort()
    if (opts?.fromScratchpad) return
  }
  if (!url.trim()) {
    showToast('Enter a URL first.', 'warn')
    quickUrlInputEl?.focus()
    return
  }
  const bodyStr = opts?.body || ''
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
    if (!hasCt && bodyStr.trim()) {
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
          body: bodyStr,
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
    lastQuickResult = res.entry
    await refreshHistory()
    if (opts?.switchToHistory) {
      activeTab = 'history'
      renderTabs()
    }
    const stInfo = formatStatusBadge(res.response)
    showToast(
      `${stInfo.label} · ${res.response.timing.totalMs} ms`,
      res.response.ok ? 'ok' : 'err'
    )
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Request cancelled or failed', 'err')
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
  // Quick Request Scratchpad (wraps cleanly at <340px + inline result strip)
  const quickCard = document.createElement('div')
  quickCard.className = 'card stack-sm'

  const qRow = document.createElement('div')
  qRow.className = 'row wrap'

  const qMeth = document.createElement('select')
  qMeth.setAttribute('aria-label', 'Quick request method')
  qMeth.className = `method-sel m-${quickMethod}`
  for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as HttpMethod[]) {
    const o = document.createElement('option')
    o.value = m
    o.textContent = m
    o.selected = m === quickMethod
    qMeth.append(o)
  }
  qMeth.addEventListener('change', () => {
    quickMethod = qMeth.value as HttpMethod
    qMeth.className = `method-sel m-${quickMethod}`
  })

  const qUrl = document.createElement('input')
  qUrl.type = 'text'
  qUrl.className = 'mono'
  qUrl.style.flex = '1 1 150px'
  qUrl.value = quickUrl
  qUrl.placeholder = 'https://… or {{baseUrl}}/health'
  qUrl.setAttribute('aria-label', 'Quick request URL')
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

  if (lastQuickResult) {
    quickCard.append(
      renderInlineResultStrip(lastQuickResult, () => {
        lastQuickResult = null
        renderBody()
      })
    )
  }
  body.append(quickCard)

  const actions = document.createElement('div')
  actions.className = 'row wrap'

  const newBtn = document.createElement('button')
  newBtn.type = 'button'
  newBtn.className = 'sm'
  newBtn.append(createIcon('plus', 13))
  const newTxt = document.createElement('span')
  newTxt.textContent = 'New .http File'
  newBtn.append(newTxt)
  newBtn.addEventListener('click', async () => {
    newBtn.disabled = true
    try {
      const starter = `# API Studio\n@baseUrl = http://localhost:3000\n\n### Health Check\n# @expect status 200\nGET {{baseUrl}}/health\nAccept: application/json\n`
      const res = await orca.plugin.request('workspace.createHttpFile', {
        fileName: 'api-requests.http',
        content: starter,
        open: true,
        overwrite: false
      })
      showToast(`Created ${res.relativePath}`, 'ok')
      await refreshWorkspace(true)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not create file', 'err')
    } finally {
      newBtn.disabled = false
    }
  })

  const scanBtn = document.createElement('button')
  scanBtn.type = 'button'
  scanBtn.className = 'sm'
  if (scanningRoutes) {
    scanBtn.append(createIcon('spinner', 13))
    const st = document.createElement('span')
    st.textContent = 'Scanning…'
    scanBtn.append(st)
  } else {
    scanBtn.textContent = 'Scan Repo Routes'
  }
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
          ? `Discovered ${plural(discoveredRoutes.length, 'endpoint')}`
          : 'No framework routes or OpenAPI specs found in workspace',
        discoveredRoutes.length ? 'ok' : 'info'
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Route scan failed', 'err')
    } finally {
      scanningRoutes = false
      renderBody()
    }
  })

  const demoBtn = document.createElement('button')
  demoBtn.type = 'button'
  demoBtn.className = 'sm ghost'
  demoBtn.textContent = webhookStatus.running ? 'Demo Mock On' : 'Demo Mock'
  demoBtn.title = 'Start local mock server with 3 starter routes and select Env: demo'
  demoBtn.disabled = webhookStatus.running && webhookStatus.mockRoutes.length > 0
  demoBtn.addEventListener('click', () => {
    demoBtn.disabled = true
    void startDemoMock()
  })

  actions.append(newBtn, scanBtn, demoBtn)
  body.append(actions)

  if (discoveredRoutes.length > 0) {
    const rCard = document.createElement('div')
    rCard.className = 'card stack-sm'
    const rHead = document.createElement('div')
    rHead.className = 'row'
    const rTitle = document.createElement('h2')
    rTitle.className = 'grow'
    rTitle.style.cssText = 'margin:0;font-size:0.78rem;font-weight:600;'
    rTitle.textContent = `Discovered Routes (${discoveredRoutes.length})`
    const expBtn = document.createElement('button')
    expBtn.type = 'button'
    expBtn.className = 'sm'
    expBtn.textContent = 'Export .http'
    expBtn.addEventListener('click', async () => {
      expBtn.disabled = true
      try {
        const res = await orca.plugin.request('routes.exportHttp', {
          routes: discoveredRoutes,
          fileName: 'workspace-routes.http',
          overwrite: false
        })
        showToast(`Exported ${plural(res.count, 'route')} to ${res.relativePath}`, 'ok')
        await refreshWorkspace(true)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Export failed', 'err')
      } finally {
        expBtn.disabled = false
      }
    })
    rHead.append(rTitle, expBtn)
    rCard.append(rHead)

    const rList = document.createElement('div')
    rList.className = 'stack-sm'
    rList.style.cssText = 'max-block-size:170px;overflow:auto;'
    for (const rt of discoveredRoutes.slice(0, 40)) {
      const rRow = document.createElement('div')
      rRow.className = 'row'
      const mBadge = document.createElement('span')
      mBadge.className = `badge m-fixed m-${rt.method}`
      mBadge.textContent = rt.method
      const pathSpan = document.createElement('span')
      pathSpan.className = 'mono truncate grow'
      pathSpan.title = rt.path
      pathSpan.textContent = rt.path
      const fwBadge = document.createElement('span')
      fwBadge.className = 'badge m-HEAD'
      fwBadge.textContent = rt.framework
      const tryBtn = document.createElement('button')
      tryBtn.type = 'button'
      tryBtn.className = 'sm ghost'
      tryBtn.textContent = 'Try'
      tryBtn.setAttribute('aria-label', `Try ${rt.method} ${rt.path}`)
      tryBtn.addEventListener('click', () => {
        const baseUrl = resolveDefaultBaseUrl()
        if (rt.path.includes('{{')) {
          quickMethod = rt.method
          quickUrl = `${baseUrl}${rt.path}`
          renderBody()
          quickUrlInputEl?.focus()
          showToast('Replace {{param}} placeholders and press Send', 'info')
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
    if (discoveredRoutes.length > 40) {
      rCard.append(renderTruncationNotice(40, discoveredRoutes.length, 'routes'))
    }
    body.append(rCard)
  }

  const files = workspace?.files || []
  if (files.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    const strong = document.createElement('strong')
    strong.textContent = 'No .http or .rest files in this workspace'
    const span = document.createElement('span')
    span.textContent =
      'Click New .http File above, or open the Env/Import tab to convert cURL, Postman, or OpenAPI specs.'
    empty.append(strong, span)
    body.append(empty)
    return
  }

  for (const file of files) {
    const card = document.createElement('div')
    card.className = 'card stack-sm'

    const hasRequests = file.requests.length > 0
    const isExpanded = fileExpandedByPath.has(file.relativePath)
      ? Boolean(fileExpandedByPath.get(file.relativePath))
      : files.length <= 5
    const reqListId = nextUid('file-reqs')

    const fHead = document.createElement('div')
    fHead.className = 'row'
    const parts = splitPathParts(file.relativePath)

    if (hasRequests) {
      const expBtn = document.createElement('button')
      expBtn.type = 'button'
      expBtn.className = 'ghost icon-btn'
      expBtn.setAttribute('aria-expanded', String(isExpanded))
      expBtn.setAttribute('aria-controls', reqListId)
      expBtn.setAttribute(
        'aria-label',
        `${isExpanded ? 'Collapse' : 'Expand'} requests in ${parts.base}`
      )
      expBtn.title = `${isExpanded ? 'Collapse' : 'Expand'} ${plural(file.requests.length, 'request')}`
      expBtn.append(createIcon(isExpanded ? 'chevronDown' : 'chevronRight', 13))
      expBtn.addEventListener('click', () => {
        fileExpandedByPath.set(file.relativePath, !isExpanded)
        renderBody()
      })
      fHead.append(expBtn)
    }

    const fTitleWrap = document.createElement('div')
    fTitleWrap.className = 'grow'
    fTitleWrap.style.minInlineSize = '0'
    fTitleWrap.title = file.relativePath

    const fBase = document.createElement('strong')
    fBase.className = 'mono truncate'
    fBase.style.display = 'block'
    fBase.textContent = parts.base
    fTitleWrap.append(fBase)
    if (parts.dir) {
      const fDir = document.createElement('span')
      fDir.className = 'mono muted truncate'
      fDir.style.cssText = 'display:block;font-size:0.7rem;'
      fDir.textContent = parts.dir
      fTitleWrap.append(fDir)
    }

    if (hasRequests) {
      const cntBadge = document.createElement('span')
      cntBadge.className = 'badge m-HEAD'
      cntBadge.textContent = String(file.requests.length)
      fHead.append(fTitleWrap, cntBadge)
    } else {
      fHead.append(fTitleWrap)
    }

    const openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.className = 'sm'
    openBtn.textContent = 'Open'
    openBtn.setAttribute('aria-label', `Open ${parts.base}`)
    openBtn.addEventListener('click', async () => {
      openBtn.disabled = true
      try {
        const res = await orca.plugin.request('workspace.openFile', {
          relativePath: file.relativePath
        })
        if (!res.opened) showToast('Could not open file in editor.', 'warn')
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not open file', 'err')
      } finally {
        openBtn.disabled = false
      }
    })
    fHead.append(openBtn)
    card.append(fHead)

    if (hasRequests && isExpanded) {
      const reqList = document.createElement('div')
      reqList.id = reqListId
      reqList.className = 'stack-sm'

      file.requests.forEach((req, idx) => {
        const key = `${file.relativePath}#${idx}`
        const row = document.createElement('div')
        row.className = 'row'

        const jumpBtn = document.createElement('button')
        jumpBtn.type = 'button'
        jumpBtn.className = 'list-item grow'
        jumpBtn.title = `Open & focus ${req.method} ${req.url}`
        jumpBtn.setAttribute('aria-label', `Open ${req.method} ${req.name} in editor`)

        const badge = document.createElement('span')
        badge.className = `badge m-fixed m-${req.method}`
        badge.textContent = req.method
        const title = document.createElement('span')
        title.className = 'truncate grow'
        title.textContent = req.name
        jumpBtn.append(badge, title)
        jumpBtn.addEventListener('click', async () => {
          jumpBtn.disabled = true
          try {
            const res = await orca.plugin.request('workspace.openRequest', {
              relativePath: file.relativePath,
              requestIndex: idx
            })
            if (!res.opened) showToast('Could not open request in editor.', 'warn')
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Could not focus request', 'err')
          } finally {
            jumpBtn.disabled = false
          }
        })

        const isBusy = runningFileKeys.has(key)
        const sendBtn = document.createElement('button')
        sendBtn.type = 'button'
        sendBtn.className = 'sm ghost'
        sendBtn.setAttribute('aria-label', `Send ${req.name}`)
        sendBtn.disabled = isBusy
        if (isBusy) {
          sendBtn.append(createIcon('spinner', 13))
        } else {
          sendBtn.textContent = 'Send'
        }
        sendBtn.addEventListener('click', async () => {
          runningFileKeys.add(key)
          renderBody()
          try {
            const res = await orca.plugin.request('http.sendFromFile', {
              relativePath: file.relativePath,
              requestIndex: idx,
              ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
            })
            selectedHistoryId = res.entry.id
            lastFileResultByPath.set(file.relativePath, res.entry)
            await refreshHistory()
            const stInfo = formatStatusBadge(res.response)
            showToast(
              `${stInfo.label} · ${res.response.timing.totalMs} ms`,
              res.response.ok ? 'ok' : 'err'
            )
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Request failed', 'err')
          } finally {
            runningFileKeys.delete(key)
            renderBody()
          }
        })
        row.append(jumpBtn, sendBtn)
        reqList.append(row)
      })

      card.append(reqList)
    }

    const inlineFileRes = lastFileResultByPath.get(file.relativePath)
    if (inlineFileRes) {
      card.append(
        renderInlineResultStrip(inlineFileRes, () => {
          lastFileResultByPath.delete(file.relativePath)
          renderBody()
        })
      )
    }

    body.append(card)
  }
}

function renderHistoryTab(): void {
  const bar = document.createElement('div')
  bar.className = 'row'
  const count = document.createElement('span')
  count.className = 'muted grow'
  count.textContent = `${plural(history.length, 'saved run')} (secrets redacted)`
  const clr = document.createElement('button')
  clr.type = 'button'
  clr.className = 'sm danger'
  clr.textContent = 'Clear'
  clr.disabled = history.length === 0
  clr.addEventListener('click', async () => {
    const ok = await confirmActionDialog({
      title: `Clear all ${plural(history.length, 'history entry', 'history entries')}?`,
      message: 'This permanently removes your saved request history in this workspace.',
      confirmLabel: 'Clear History',
      danger: true
    })
    if (!ok) return
    clr.disabled = true
    try {
      await orca.plugin.request('history.clear', undefined)
      history = []
      selectedHistoryId = ''
      diffRightId = ''
      renderTabs()
      renderBody()
      showToast('Request history cleared', 'info')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to clear history', 'err')
      clr.disabled = false
    }
  })
  bar.append(count, clr)
  body.append(bar)

  if (history.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    empty.textContent = 'No requests recorded yet. Send any request from a .http file or Quick Request.'
    body.append(empty)
    return
  }

  const cur = history.find((h) => h.id === selectedHistoryId) || history[0]
  if (cur && selectedHistoryId !== cur.id) selectedHistoryId = cur.id

  const list = document.createElement('div')
  list.className = 'stack-sm'
  list.style.cssText = 'max-block-size:210px;overflow:auto;'
  for (const h of history) {
    const rowWrap = document.createElement('div')
    rowWrap.className = 'row'

    const isSelected = h.id === cur?.id
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `list-item grow${isSelected ? ' active' : ''}`
    if (isSelected) btn.setAttribute('aria-current', 'true')

    const m = document.createElement('span')
    m.className = `badge m-fixed m-${h.method}`
    m.textContent = h.method

    const stInfo = formatStatusBadge(h.response)
    const st = document.createElement('span')
    st.className = `badge ${stInfo.className}`
    st.textContent = h.response.status ? String(h.response.status) : stInfo.label === 'Cancelled' ? 'CXL' : 'ERR'

    const nm = document.createElement('span')
    nm.className = 'truncate grow'
    nm.textContent = h.name

    const tm = document.createElement('span')
    tm.className = 'mono muted'
    tm.style.fontSize = '0.72rem'
    tm.textContent = `${h.response.timing.totalMs} ms`

    btn.append(m, st, nm, tm)
    btn.addEventListener('click', () => {
      selectedHistoryId = h.id
      if (diffRightId === h.id) diffRightId = ''
      renderBody()
    })

    const delBtn = createIconButton({
      icon: 'close',
      label: `Delete history entry ${h.method} ${h.name}`,
      onClick: async () => {
        delBtn.disabled = true
        try {
          await orca.plugin.request('history.delete', { id: h.id })
          history = history.filter((x) => x.id !== h.id)
          if (selectedHistoryId === h.id) selectedHistoryId = history[0]?.id || ''
          if (diffRightId === h.id) diffRightId = ''
          renderTabs()
          renderBody()
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to delete entry', 'err')
          delBtn.disabled = false
        }
      }
    })

    rowWrap.append(btn, delBtn)
    list.append(rowWrap)
  }
  body.append(list)

  if (!cur) return

  const detail = document.createElement('div')
  detail.className = 'card stack'

  const dHead = document.createElement('div')
  dHead.className = 'row wrap'
  const dmBadge = document.createElement('span')
  dmBadge.className = `badge m-${cur.method}`
  dmBadge.textContent = cur.method

  const dsInfo = formatStatusBadge(cur.response)
  const dsBadge = document.createElement('span')
  dsBadge.className = `badge ${dsInfo.className}`
  dsBadge.textContent = dsInfo.label

  const dMeta = document.createElement('span')
  dMeta.className = 'mono muted'
  dMeta.textContent = `${cur.response.timing.totalMs} ms · ${formatBytes(cur.response.sizeBytes)} · ${formatTimeAgo(cur.response.timestamp)}`

  const replayBtn = document.createElement('button')
  replayBtn.type = 'button'
  replayBtn.className = 'sm primary'
  replayBtn.textContent = 'Replay'
  replayBtn.addEventListener('click', async () => {
    if (cur.sourceFile !== undefined && cur.requestIndex !== undefined) {
      replayBtn.disabled = true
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
        const info = formatStatusBadge(res.response)
        showToast(`${info.label} · ${res.response.timing.totalMs} ms`, res.response.ok ? 'ok' : 'err')
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Replay failed', 'err')
      } finally {
        replayBtn.disabled = false
      }
      return
    }

    const targetUrl = cur.resolvedUrl || cur.url
    const hasRedacted =
      targetUrl.includes('[REDACTED]') ||
      (cur.requestBody || '').includes('[REDACTED]') ||
      Object.values(cur.requestHeaders || {}).some((v) => v.includes('[REDACTED]'))
    const isTruncated = /\.\.\.\s*\[truncated \d+ chars\]$/.test(cur.requestBody || '')
    if (isTruncated) {
      showToast('Original body was truncated in history; re-run from the .http editor instead.', 'warn')
      return
    }
    if (hasRedacted) {
      const ok = await confirmActionDialog({
        title: 'Replay without redacted secrets?',
        message:
          'Sensitive headers or fields were redacted when this run was saved. Replaying from History will omit those redacted values. Re-run from the .http file if authentication is required.',
        confirmLabel: 'Replay Anyway'
      })
      if (!ok) return
    }
    const safeHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(cur.requestHeaders || {})) {
      if (!v.includes('[REDACTED]')) safeHeaders[k] = v
    }
    void runQuickRequest(cur.method as HttpMethod, targetUrl, {
      name: cur.name,
      body: cur.requestBody || '',
      headers: safeHeaders,
      envName: cur.envName,
      switchToHistory: true
    })
  })
  dHead.append(dmBadge, dsBadge, dMeta, replayBtn)

  const urlEl = document.createElement('div')
  urlEl.className = 'mono muted truncate'
  urlEl.title = cur.resolvedUrl
  urlEl.textContent = cur.resolvedUrl

  const errDiv = cur.response.error ? document.createElement('div') : null
  if (errDiv && cur.response.error) {
    errDiv.className = 'field-error'
    errDiv.setAttribute('role', 'alert')
    errDiv.textContent = `${cur.response.error}${cur.response.errorHint ? ` — ${cur.response.errorHint}` : ''}`
  }

  const isErr = cur.response.status === 0 || cur.response.status >= 400
  const agentRow = document.createElement('div')
  agentRow.className = 'row wrap'
  const agentMenu = createPopupMenu({
    triggerIcon: 'sparkle',
    triggerLabel: isErr ? 'Debug with Agent' : 'Agent',
    triggerTrailingIcon: 'chevronDown',
    triggerAriaLabel: 'Coding agent handoff actions',
    triggerClass: 'sm',
    items: [
      {
        label: 'Debug with Agent',
        icon: 'sparkle',
        onSelect: () => stageAgentHandoff('debug', cur)
      },
      {
        label: 'Generate Types',
        onSelect: () => stageAgentHandoff('types', cur)
      },
      {
        label: 'Write Tests',
        onSelect: () => stageAgentHandoff('tests', cur)
      },
      { kind: 'separator' },
      {
        label: 'Copy Redacted Brief',
        icon: 'shieldCheck',
        onSelect: async () => {
          try {
            const { prompt } = await orca.plugin.request('agent.buildBrief', {
              goal: isErr ? 'debug' : 'explain',
              entry: cur
            })
            await copyText(prompt)
            showToast('Secret-redacted Agent brief copied', 'ok')
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to build brief', 'err')
          }
        }
      }
    ]
  })
  agentRow.append(agentMenu.wrap)

  const others = history.filter((x) => x.id !== cur.id)
  const diffSel = document.createElement('select')
  diffSel.setAttribute('aria-label', 'Diff response against another run')
  diffSel.className = 'grow'
  const noneOpt = document.createElement('option')
  noneOpt.value = ''
  noneOpt.textContent = 'View response body (or pick run to diff)…'
  diffSel.append(noneOpt)
  for (const o of others) {
    const opt = document.createElement('option')
    opt.value = o.id
    opt.textContent = `Diff vs ${o.method} ${o.name} (${o.response.status || 'ERR'}) · ${formatTimeAgo(o.response.timestamp)}`
    opt.selected = o.id === diffRightId
    diffSel.append(opt)
  }
  diffSel.addEventListener('change', () => {
    diffRightId = diffSel.value
    renderBody()
  })
  agentRow.append(diffSel)

  detail.append(dHead, urlEl)
  if (errDiv) detail.append(errDiv)
  detail.append(agentRow)

  const cmp = diffRightId ? others.find((x) => x.id === diffRightId) : null
  if (cmp) {
    detail.append(
      renderDiffView({
        leftBody: cmp.response.body,
        rightBody: cur.response.body,
        maxLines: 500,
        maxBlockSize: '280px'
      })
    )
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
  t.style.fontSize = '0.72rem'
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
      c.connectionId === activeStreamId && (c.state === 'connecting' || c.state === 'open')
  )
}

function updateStreamStatusText(): void {
  if (!streamStatusLabelEl) return
  const activeConn = getActiveStreamConn()
  const latest = streamConnections.find((c) => c.connectionId === activeStreamId)
  if (activeConn) {
    streamStatusLabelEl.textContent = `${activeConn.kind.toUpperCase()} ${activeConn.state} · ${plural(streamMessages.length, 'frame')}`
  } else if (latest?.state === 'error' && latest.error) {
    streamStatusLabelEl.textContent = `${latest.kind.toUpperCase()} error: ${latest.error}`
  } else {
    streamStatusLabelEl.textContent = `Idle · ${plural(streamMessages.length, 'frame')}`
  }
}

function resetLlmMetrics(startNow = false): void {
  llmProvider = ''
  llmAssembled = ''
  llmTruncated = false
  llmChunkCount = 0
  llmStreamStartMs = startNow ? Date.now() : 0
  llmFirstTokenMs = 0
  llmLastTokenMs = 0
}

function resetMcpState(): void {
  mcpDiscoveredUrl = ''
  mcpSessionId = ''
  mcpServerInfo = ''
  mcpTools = []
  mcpResources = []
  mcpSelectedTool = ''
  mcpArgsJson = '{}'
  mcpLastOutput = ''
  mcpLastLatencyMs = 0
}

function updateLlmInspectorBox(): void {
  if (!llmBoxEl) return
  if (!llmAssembled && llmChunkCount === 0) {
    llmBoxEl.style.display = 'none'
    return
  }
  llmBoxEl.style.display = ''
  if (!llmPreEl || !llmBoxEl.contains(llmPreEl)) {
    llmBoxEl.textContent = ''
    const head = document.createElement('div')
    head.className = 'row wrap'
    const badge = document.createElement('span')
    badge.className = 'badge m-PATCH'
    llmBadgeEl = badge
    const meta = document.createElement('span')
    meta.className = 'mono muted grow'
    llmMetaEl = meta
    const cpBtn = document.createElement('button')
    cpBtn.type = 'button'
    cpBtn.className = 'sm ghost'
    cpBtn.textContent = 'Copy Text'
    cpBtn.addEventListener('click', async () => {
      await copyText(llmAssembled)
      showToast('Assembled AI stream text copied', 'ok')
    })
    head.append(badge, meta, cpBtn)

    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '160px'
    llmPreEl = pre
    llmBoxEl.append(head, pre)
  }

  if (llmBadgeEl) llmBadgeEl.textContent = `AI Stream · ${llmProvider || 'LLM'}`
  const ttft =
    llmFirstTokenMs && llmStreamStartMs ? Math.max(0, llmFirstTokenMs - llmStreamStartMs) : 0
  const spanSec =
    llmFirstTokenMs && llmLastTokenMs > llmFirstTokenMs
      ? (llmLastTokenMs - llmFirstTokenMs) / 1000
      : 0
  const rate =
    spanSec > 0.05 ? `${(llmChunkCount / spanSec).toFixed(1)} chunks/s` : `${llmChunkCount} chunks`
  if (llmMetaEl) {
    llmMetaEl.textContent = `TTFT ${ttft} ms · ${llmChunkCount} chunks · ${rate}${llmTruncated ? ' (capped 200 KB)' : ''}`
  }
  if (llmPreEl) {
    llmPreEl.textContent = llmAssembled
      ? llmTruncated
        ? `${llmAssembled}\n\n… [stream preview capped at 200 KB]`
        : llmAssembled
      : '(streaming…)'
  }
}

function scheduleLlmInspectorUpdate(): void {
  if (llmRafId !== null) return
  llmRafId = window.requestAnimationFrame(() => {
    llmRafId = null
    if (activeTab === 'streams') updateLlmInspectorBox()
  })
}

function parseRawHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    const sep = line.indexOf(':')
    if (sep > 0) {
      const k = line.slice(0, sep).trim()
      if (k) headers[k] = line.slice(sep + 1).trim()
    }
  }
  return headers
}

async function discoverMcpServer(): Promise<void> {
  const targetUrl = streamUrl.trim()
  if (mcpBusy || !targetUrl) return
  resetMcpState()
  mcpBusy = true
  if (activeTab === 'streams') renderBody()
  const hdrs = parseRawHeaders(streamHeadersRaw)
  const envName = workspace?.activeEnv
  try {
    const initRes = await orca.plugin.request('mcp.call', {
      url: targetUrl,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'orca-api-studio', version: '1.1.0' }
      },
      headers: hdrs,
      ...(envName ? { envName } : {})
    })
    if (!initRes.ok) {
      mcpLastOutput = initRes.error?.message || `HTTP ${initRes.status}: ${initRes.rawBody}`
      showToast(mcpLastOutput, 'err')
      return
    }
    mcpDiscoveredUrl = targetUrl
    mcpSessionId = initRes.sessionId || ''
    const srv = (initRes.result as { serverInfo?: { name?: string; version?: string } } | undefined)
      ?.serverInfo
    mcpServerInfo = srv?.name ? `${srv.name}${srv.version ? ` v${srv.version}` : ''}` : 'MCP Server'

    const [toolsRes, resRes] = await Promise.allSettled([
      orca.plugin.request('mcp.call', {
        url: targetUrl,
        method: 'tools/list',
        params: {},
        headers: hdrs,
        ...(mcpSessionId ? { sessionId: mcpSessionId } : {}),
        ...(envName ? { envName } : {})
      }),
      orca.plugin.request('mcp.call', {
        url: targetUrl,
        method: 'resources/list',
        params: {},
        headers: hdrs,
        ...(mcpSessionId ? { sessionId: mcpSessionId } : {}),
        ...(envName ? { envName } : {})
      })
    ])

    if (toolsRes.status === 'fulfilled' && toolsRes.value.ok) {
      const rawTools = (toolsRes.value.result as { tools?: McpToolDef[] } | undefined)?.tools
      mcpTools = Array.isArray(rawTools) ? rawTools : []
      if (mcpTools[0]) {
        mcpSelectedTool = mcpTools[0].name
        mcpArgsJson = buildMcpSampleArgs(mcpTools[0].inputSchema)
      }
    }
    if (resRes.status === 'fulfilled' && resRes.value.ok) {
      const rawR = (resRes.value.result as { resources?: { uri: string; name?: string }[] } | undefined)
        ?.resources
      mcpResources = Array.isArray(rawR) ? rawR : []
    }
    mcpLastLatencyMs = initRes.latencyMs
    mcpLastOutput = JSON.stringify(initRes.result ?? {}, null, 2)
    showToast(
      `Connected to ${mcpServerInfo}: ${plural(mcpTools.length, 'tool')}, ${plural(mcpResources.length, 'resource')}`,
      'ok'
    )
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'MCP connection failed', 'err')
  } finally {
    mcpBusy = false
    if (activeTab === 'streams' && streamKind === 'mcp') renderBody()
  }
}

function buildMcpSampleArgs(schema?: Record<string, unknown>): string {
  const props = schema?.properties as Record<string, { type?: string }> | undefined
  if (!props || typeof props !== 'object') return '{}'
  const out: Record<string, unknown> = {}
  for (const [k, def] of Object.entries(props)) {
    const t = def?.type
    if (t === 'number' || t === 'integer') out[k] = 0
    else if (t === 'boolean') out[k] = false
    else if (t === 'array') out[k] = []
    else if (t === 'object') out[k] = {}
    else out[k] = ''
  }
  return JSON.stringify(out, null, 2)
}

async function invokeMcpTool(): Promise<void> {
  const targetUrl = streamUrl.trim()
  if (mcpBusy || !mcpSelectedTool || !targetUrl) return
  let parsedArgs: Record<string, unknown> = {}
  try {
    const raw = mcpArgsJson.trim()
    parsedArgs = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
  } catch {
    showToast('MCP tool arguments must be valid JSON.', 'err')
    return
  }
  const sessionToSend = mcpDiscoveredUrl === targetUrl ? mcpSessionId : ''
  mcpBusy = true
  if (activeTab === 'streams') renderBody()
  try {
    const res = await orca.plugin.request('mcp.call', {
      url: targetUrl,
      method: 'tools/call',
      params: { name: mcpSelectedTool, arguments: parsedArgs },
      headers: parseRawHeaders(streamHeadersRaw),
      ...(sessionToSend ? { sessionId: sessionToSend } : {}),
      ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
    })
    mcpLastLatencyMs = res.latencyMs
    if (res.ok) {
      mcpLastOutput = JSON.stringify(res.result ?? {}, null, 2)
      showToast(`${mcpSelectedTool} completed in ${res.latencyMs} ms`, 'ok')
    } else {
      mcpLastOutput = JSON.stringify(res.error || { status: res.status, body: res.rawBody }, null, 2)
      showToast(res.error?.message || `MCP error (${res.status})`, 'err')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'MCP tool call failed', 'err')
  } finally {
    mcpBusy = false
    if (activeTab === 'streams' && streamKind === 'mcp') renderBody()
  }
}

function listUnaryGrpcMethods(schema: ProtoSchema) {
  const out: { key: string; serviceName: string; methodName: string; inputType: string; outputType: string; streaming: boolean }[] = []
  for (const s of schema.services) {
    for (const m of s.methods) {
      out.push({
        key: `${s.fullName}/${m.name}`,
        serviceName: s.fullName,
        methodName: m.name,
        inputType: m.inputType,
        outputType: m.outputType,
        streaming: m.clientStreaming || m.serverStreaming
      })
    }
  }
  return out
}

async function invokeGrpcCall(): Promise<void> {
  if (grpcBusy) {
    grpcAbort?.abort()
    return
  }
  const targetUrl = streamUrl.trim()
  if (!targetUrl) {
    showToast('Enter a gRPC server URL first (e.g. http://127.0.0.1:50051).', 'warn')
    return
  }
  if (grpcProtoText !== grpcLastParsedProto) {
    try {
      grpcSchema = parseProtoSchema(grpcProtoText)
      grpcLastParsedProto = grpcProtoText
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to parse .proto schema.', 'err')
      return
    }
  }
  const methods = listUnaryGrpcMethods(grpcSchema)
  const chosen = methods.find((m) => m.key === grpcSelectedKey) || methods[0]
  if (!chosen) {
    showToast('Paste a .proto schema with at least one service rpc and click Parse.', 'warn')
    return
  }
  grpcSelectedKey = chosen.key
  if (chosen.streaming) {
    showToast('Streaming RPCs are not supported yet — choose a unary RPC method.', 'warn')
    return
  }
  const trimmedPay = grpcPayloadJson.trim()
  if (trimmedPay) {
    try {
      const parsed = JSON.parse(trimmedPay)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        showToast('gRPC request payload must be a JSON object.', 'err')
        return
      }
    } catch {
      showToast('gRPC request payload must be valid JSON.', 'err')
      return
    }
  }
  grpcBusy = true
  grpcAbort = new AbortController()
  if (activeTab === 'streams' && streamKind === 'grpc') renderBody()
  try {
    const res = await orca.plugin.request(
      'grpc.call',
      {
        targetUrl,
        protoText: grpcProtoText,
        serviceName: chosen.serviceName,
        methodName: chosen.methodName,
        payloadJson: grpcPayloadJson,
        metadata: parseRawHeaders(streamHeadersRaw),
        ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
      },
      { signal: grpcAbort.signal }
    )
    grpcResult = res
    showToast(
      res.ok
        ? `gRPC ${res.grpcStatusName} in ${res.latencyMs} ms`
        : res.error || `gRPC ${res.grpcStatusName} (${res.grpcStatus})`,
      res.ok ? 'ok' : 'err'
    )
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'gRPC invocation failed', 'err')
  } finally {
    grpcBusy = false
    grpcAbort = null
    if (activeTab === 'streams' && streamKind === 'grpc') renderBody()
  }
}

function renderStreamsTab(): void {
  const activeConn = getActiveStreamConn()
  const form = document.createElement('div')
  form.className = 'card stack'

  const row1 = document.createElement('div')
  row1.className = 'row wrap'
  const kindSel = document.createElement('select')
  kindSel.setAttribute('aria-label', 'Stream, MCP, or gRPC protocol')
  kindSel.disabled = Boolean(activeConn || grpcBusy || mcpBusy)
  for (const [val, txt] of [
    ['ws', 'WebSocket'],
    ['sse', 'SSE / AI Stream'],
    ['mcp', 'MCP Server'],
    ['grpc', 'gRPC (Proto)']
  ]) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = txt
    opt.selected = streamKind === val
    kindSel.append(opt)
  }
  kindSel.addEventListener('change', () => {
    const next = kindSel.value
    streamKind =
      next === 'sse' ? 'sse' : next === 'mcp' ? 'mcp' : next === 'grpc' ? 'grpc' : 'ws'
    if (streamKind === 'grpc' && (streamUrl.startsWith('ws') || streamUrl.endsWith('/mcp') || streamUrl.endsWith('/events'))) {
      streamUrl = 'http://127.0.0.1:50051'
    } else if (streamKind === 'mcp' && (streamUrl.startsWith('ws') || streamUrl.endsWith('/events') || streamUrl.includes(':50051'))) {
      streamUrl = 'http://localhost:3000/mcp'
    } else if (streamKind === 'sse' && streamUrl.startsWith('ws')) {
      streamUrl = streamUrl.replace(/^ws/, 'http')
    } else if (streamKind === 'ws' && streamUrl.startsWith('http')) {
      streamUrl = streamUrl.replace(/^http/, 'ws')
    }
    renderBody()
  })

  const urlInp = document.createElement('input')
  urlInp.type = 'text'
  urlInp.className = 'mono'
  urlInp.style.flex = '1 1 150px'
  urlInp.value = streamUrl
  urlInp.placeholder =
    streamKind === 'ws'
      ? 'ws://localhost:3000/ws'
      : streamKind === 'mcp'
        ? 'http://localhost:3000/mcp'
        : streamKind === 'grpc'
          ? 'http://127.0.0.1:50051'
          : 'http://localhost:3000/events'
  urlInp.setAttribute(
    'aria-label',
    streamKind === 'mcp'
      ? 'MCP server URL'
      : streamKind === 'grpc'
        ? 'gRPC server URL'
        : 'Stream endpoint URL'
  )
  urlInp.addEventListener('input', () => {
    streamUrl = urlInp.value
    if (streamKind === 'mcp' && mcpDiscoveredUrl && streamUrl.trim() !== mcpDiscoveredUrl) {
      resetMcpState()
    }
  })

  if (streamKind === 'grpc') {
    const callBtn = document.createElement('button')
    callBtn.type = 'button'
    callBtn.className = grpcBusy ? 'sm danger' : 'sm primary'
    callBtn.textContent = grpcBusy ? 'Cancel' : 'Invoke RPC'
    callBtn.addEventListener('click', () => void invokeGrpcCall())
    urlInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !grpcBusy) {
        e.preventDefault()
        void invokeGrpcCall()
      }
    })
    row1.append(kindSel, urlInp, callBtn)
    form.append(row1)

    const protoHead = document.createElement('div')
    protoHead.className = 'row wrap'
    const protoLbl = document.createElement('span')
    protoLbl.className = 'field-label grow'
    protoLbl.style.margin = '0'
    protoLbl.textContent = '.proto Schema (Unary HTTP/2)'
    const sampleBtn = document.createElement('button')
    sampleBtn.type = 'button'
    sampleBtn.className = 'sm ghost'
    sampleBtn.textContent = 'Sample'
    sampleBtn.addEventListener('click', () => {
      grpcProtoText = SAMPLE_GRPC_PROTO
      grpcLastParsedProto = SAMPLE_GRPC_PROTO
      grpcSchema = parseProtoSchema(grpcProtoText)
      const methods = listUnaryGrpcMethods(grpcSchema)
      grpcSelectedKey = methods[0]?.key || ''
      grpcPayloadJson = methods[0]
        ? JSON.stringify(buildSampleProtoPayload(grpcSchema, methods[0].inputType), null, 2)
        : '{}'
      renderBody()
    })
    const parseBtn = document.createElement('button')
    parseBtn.type = 'button'
    parseBtn.className = 'sm'
    parseBtn.textContent = 'Parse .proto'
    parseBtn.addEventListener('click', () => {
      try {
        grpcSchema = parseProtoSchema(grpcProtoText)
        grpcLastParsedProto = grpcProtoText
        const methods = listUnaryGrpcMethods(grpcSchema)
        if (methods.length === 0) {
          showToast('No service RPC definitions found in .proto schema.', 'warn')
        } else {
          if (!methods.some((m) => m.key === grpcSelectedKey)) {
            grpcSelectedKey = methods[0].key
            grpcPayloadJson = JSON.stringify(
              buildSampleProtoPayload(grpcSchema, methods[0].inputType),
              null,
              2
            )
          }
          showToast(`Parsed ${plural(methods.length, 'RPC method')}`, 'ok')
        }
        renderBody()
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to parse .proto schema.', 'err')
      }
    })
    protoHead.append(protoLbl, sampleBtn, parseBtn)

    const protoTa = document.createElement('textarea')
    protoTa.className = 'code'
    protoTa.rows = 5
    protoTa.value = grpcProtoText
    protoTa.setAttribute('aria-label', 'Protobuf .proto schema definition')
    protoTa.addEventListener('input', () => {
      grpcProtoText = protoTa.value
    })
    form.append(protoHead, protoTa)

    const methods = listUnaryGrpcMethods(grpcSchema)
    if (methods.length > 0) {
      const mSel = document.createElement('select')
      mSel.className = 'mono'
      mSel.setAttribute('aria-label', 'gRPC RPC method')
      for (const m of methods) {
        const o = document.createElement('option')
        o.value = m.key
        o.textContent = `${m.serviceName}/${m.methodName}${m.streaming ? ' (stream)' : ''}`
        o.selected = m.key === grpcSelectedKey
        mSel.append(o)
      }
      mSel.addEventListener('change', () => {
        grpcSelectedKey = mSel.value
        const chosen = methods.find((x) => x.key === grpcSelectedKey)
        if (chosen) {
          grpcPayloadJson = JSON.stringify(
            buildSampleProtoPayload(grpcSchema, chosen.inputType),
            null,
            2
          )
        }
        renderBody()
      })
      form.append(mSel)
    }

    const payLbl = document.createElement('label')
    const payId = nextUid('grpc-payload')
    payLbl.htmlFor = payId
    payLbl.className = 'field-label'
    payLbl.textContent = 'Request Payload (JSON → Protobuf)'
    const payTa = document.createElement('textarea')
    payTa.id = payId
    payTa.className = 'code'
    payTa.rows = 4
    payTa.value = grpcPayloadJson
    payTa.addEventListener('input', () => {
      grpcPayloadJson = payTa.value
    })

    const mdTa = document.createElement('textarea')
    mdTa.className = 'code'
    mdTa.rows = 2
    mdTa.value = streamHeadersRaw
    mdTa.setAttribute('aria-label', 'Optional gRPC metadata headers')
    mdTa.placeholder = 'Optional metadata (one per line), e.g. authorization: Bearer {{API_TOKEN}}'
    mdTa.addEventListener('input', () => {
      streamHeadersRaw = mdTa.value
    })
    form.append(payLbl, payTa, mdTa)
    body.append(form)

    if (grpcResult) {
      const resCard = document.createElement('div')
      resCard.className = 'card stack-sm'
      const rHead = document.createElement('div')
      rHead.className = 'row wrap'
      const stB = document.createElement('span')
      stB.className = `badge ${grpcResult.ok ? 'st-2xx' : 'st-5xx'}`
      stB.textContent = `gRPC ${grpcResult.grpcStatus} ${grpcResult.grpcStatusName}`
      const lat = document.createElement('span')
      lat.className = 'mono muted grow'
      lat.textContent = `${grpcResult.latencyMs} ms`
      const cpRes = document.createElement('button')
      cpRes.type = 'button'
      cpRes.className = 'sm ghost'
      cpRes.textContent = 'Copy JSON'
      const resText =
        grpcResult.responseJson !== undefined
          ? JSON.stringify(grpcResult.responseJson, null, 2)
          : grpcResult.error || ''
      cpRes.addEventListener('click', async () => {
        await copyText(resText)
        showToast('gRPC response copied', 'ok')
      })
      rHead.append(stB, lat, cpRes)
      resCard.append(rHead)

      if (grpcResult.error) {
        const errEl = document.createElement('div')
        errEl.className = 'field-error'
        errEl.textContent = grpcResult.error
        resCard.append(errEl)
      }
      if (grpcResult.responseJson !== undefined) {
        const pre = document.createElement('pre')
        pre.className = 'code-view'
        pre.style.maxBlockSize = '220px'
        renderHighlightedJson(pre, resText)
        resCard.append(pre)
      }
      const trEntries = Object.entries(grpcResult.trailers || {})
      if (trEntries.length > 0) {
        const trPre = document.createElement('pre')
        trPre.className = 'code-view'
        trPre.style.maxBlockSize = '90px'
        trPre.textContent = trEntries.map(([k, v]) => `${k}: ${v}`).join('\n')
        resCard.append(trPre)
      }
      body.append(resCard)
    }
    return
  }

  if (streamKind === 'mcp') {
    const discBtn = document.createElement('button')
    discBtn.type = 'button'
    discBtn.className = 'sm primary'
    discBtn.disabled = mcpBusy
    discBtn.textContent = mcpBusy ? 'Connecting…' : 'Discover'
    discBtn.addEventListener('click', () => void discoverMcpServer())
    urlInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void discoverMcpServer()
      }
    })
    row1.append(kindSel, urlInp, discBtn)
    form.append(row1)

    const hdrTa = document.createElement('textarea')
    hdrTa.className = 'code'
    hdrTa.rows = 2
    hdrTa.setAttribute('aria-label', 'Optional MCP headers')
    hdrTa.placeholder = 'Optional headers (one per line), e.g. Authorization: Bearer {{MCP_TOKEN}}'
    hdrTa.value = streamHeadersRaw
    hdrTa.addEventListener('input', () => {
      streamHeadersRaw = hdrTa.value
    })
    form.append(hdrTa)
    body.append(form)

    if (mcpTools.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state card'
      const strong = document.createElement('strong')
      strong.textContent = 'MCP Streamable HTTP Inspector'
      const span = document.createElement('span')
      span.textContent =
        'Connect to any JSON-RPC 2.0 MCP HTTP endpoint to inspect tools/list, resources/list, and invoke tools live.'
      empty.append(strong, span)
      body.append(empty)
    } else {
      const toolCard = document.createElement('div')
      toolCard.className = 'card stack-sm'
      const tHead = document.createElement('div')
      tHead.className = 'row wrap'
      const srvBadge = document.createElement('span')
      srvBadge.className = 'badge st-2xx'
      srvBadge.textContent = mcpServerInfo || 'Connected'
      const cnt = document.createElement('span')
      cnt.className = 'muted mono grow'
      cnt.textContent = `${plural(mcpTools.length, 'tool')} · ${plural(mcpResources.length, 'resource')}`
      tHead.append(srvBadge, cnt)
      toolCard.append(tHead)

      const tSelId = nextUid('mcp-tool')
      const tLbl = document.createElement('label')
      tLbl.htmlFor = tSelId
      tLbl.className = 'field-label'
      tLbl.textContent = 'Tool'
      const tSel = document.createElement('select')
      tSel.id = tSelId
      tSel.className = 'mono'
      for (const tool of mcpTools) {
        const o = document.createElement('option')
        o.value = tool.name
        o.textContent = tool.name
        o.selected = tool.name === mcpSelectedTool
        tSel.append(o)
      }
      tSel.addEventListener('change', () => {
        mcpSelectedTool = tSel.value
        const def = mcpTools.find((x) => x.name === mcpSelectedTool)
        mcpArgsJson = buildMcpSampleArgs(def?.inputSchema)
        renderBody()
      })
      toolCard.append(tLbl, tSel)

      const activeDef = mcpTools.find((x) => x.name === mcpSelectedTool)
      if (activeDef?.description) {
        const desc = document.createElement('div')
        desc.className = 'muted'
        desc.style.fontSize = '0.75rem'
        desc.textContent = activeDef.description
        toolCard.append(desc)
      }

      const aId = nextUid('mcp-args')
      const aLbl = document.createElement('label')
      aLbl.htmlFor = aId
      aLbl.className = 'field-label'
      aLbl.textContent = 'Arguments (JSON)'
      const aTa = document.createElement('textarea')
      aTa.id = aId
      aTa.className = 'code'
      aTa.rows = 4
      aTa.value = mcpArgsJson
      aTa.addEventListener('input', () => {
        mcpArgsJson = aTa.value
      })

      const callBtn = document.createElement('button')
      callBtn.type = 'button'
      callBtn.className = 'sm primary'
      callBtn.style.alignSelf = 'flex-start'
      callBtn.disabled = mcpBusy
      callBtn.textContent = mcpBusy ? 'Calling…' : `Call ${mcpSelectedTool}`
      callBtn.addEventListener('click', () => void invokeMcpTool())

      toolCard.append(aLbl, aTa, callBtn)
      body.append(toolCard)
    }

    if (mcpLastOutput) {
      const outCard = document.createElement('div')
      outCard.className = 'card stack-sm'
      const oHead = document.createElement('div')
      oHead.className = 'row'
      const oTitle = document.createElement('strong')
      oTitle.className = 'grow'
      oTitle.textContent = `MCP Result (${mcpLastLatencyMs} ms)`
      const cpOut = document.createElement('button')
      cpOut.type = 'button'
      cpOut.className = 'sm ghost'
      cpOut.textContent = 'Copy'
      cpOut.addEventListener('click', async () => {
        await copyText(mcpLastOutput)
        showToast('MCP output copied', 'ok')
      })
      oHead.append(oTitle, cpOut)
      const pre = document.createElement('pre')
      pre.className = 'code-view'
      pre.style.maxBlockSize = '240px'
      renderHighlightedJson(pre, mcpLastOutput)
      outCard.append(oHead, pre)
      body.append(outCard)
    }
    return
  }

  const triggerConnect = async () => {
    connBtn.disabled = true
    try {
      if (activeConn) {
        await orca.plugin.request('stream.disconnect', { connectionId: activeConn.connectionId })
        return
      }
      const headers = parseRawHeaders(streamHeadersRaw)
      const status = await orca.plugin.request('stream.connect', {
        kind: streamKind === 'sse' ? 'sse' : 'ws',
        url: streamUrl,
        headers,
        ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
      })
      resetLlmMetrics(true)
      activeStreamId = status.connectionId
      streamConnections = [
        status,
        ...streamConnections.filter((c) => c.connectionId !== status.connectionId)
      ]
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Connection failed', 'err')
      connBtn.disabled = false
    }
  }

  urlInp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !activeConn) {
      e.preventDefault()
      void triggerConnect()
    }
  })

  const connBtn = document.createElement('button')
  connBtn.type = 'button'
  connBtn.className = activeConn ? 'sm danger' : 'sm primary'
  connBtn.textContent = activeConn ? 'Disconnect' : 'Connect'
  connBtn.addEventListener('click', () => void triggerConnect())

  row1.append(kindSel, urlInp, connBtn)
  form.append(row1)

  const hdrTa = document.createElement('textarea')
  hdrTa.className = 'code'
  hdrTa.rows = 2
  hdrTa.setAttribute('aria-label', 'Optional stream headers')
  hdrTa.placeholder = 'Optional headers (one per line), e.g. Authorization: Bearer {{API_TOKEN}}'
  hdrTa.value = streamHeadersRaw
  hdrTa.addEventListener('input', () => {
    streamHeadersRaw = hdrTa.value
  })
  form.append(hdrTa)

  if (activeConn && activeConn.kind === 'ws' && activeConn.state === 'open') {
    const sendRow = document.createElement('div')
    sendRow.className = 'row wrap'
    const draftInp = document.createElement('input')
    draftInp.type = 'text'
    draftInp.className = 'mono'
    draftInp.style.flex = '1 1 150px'
    draftInp.value = streamDraft
    draftInp.placeholder = 'Message to send…'
    draftInp.setAttribute('aria-label', 'WebSocket message payload')
    draftInp.addEventListener('input', () => {
      streamDraft = draftInp.value
    })
    const doSendFrame = async () => {
      sendBtn.disabled = true
      try {
        await orca.plugin.request('stream.send', {
          connectionId: activeConn.connectionId,
          data: streamDraft
        })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Send failed', 'err')
      } finally {
        sendBtn.disabled = false
      }
    }
    draftInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void doSendFrame()
      }
    })
    const sendBtn = document.createElement('button')
    sendBtn.type = 'button'
    sendBtn.className = 'sm primary'
    sendBtn.textContent = 'Send Frame'
    sendBtn.addEventListener('click', () => void doSendFrame())
    sendRow.append(draftInp, sendBtn)
    form.append(sendRow)
  }

  body.append(form)

  const logHead = document.createElement('div')
  logHead.className = 'row wrap'
  const statusLabel = document.createElement('span')
  statusLabel.className = 'muted grow'
  statusLabel.setAttribute('aria-live', 'polite')
  streamStatusLabelEl = statusLabel
  updateStreamStatusText()

  const orderBtn = document.createElement('button')
  orderBtn.type = 'button'
  orderBtn.className = 'sm ghost'
  orderBtn.textContent = streamNewestFirst ? 'Newest first' : 'Oldest first'
  orderBtn.title = 'Toggle message sort order'
  orderBtn.addEventListener('click', () => {
    streamNewestFirst = !streamNewestFirst
    renderBody()
  })

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = 'sm ghost'
  clearBtn.textContent = 'Clear'
  clearBtn.disabled = streamMessages.length === 0 && llmChunkCount === 0
  streamClearBtnEl = clearBtn
  clearBtn.addEventListener('click', () => {
    streamMessages = []
    resetLlmMetrics(false)
    renderBody()
  })
  logHead.append(statusLabel, orderBtn, clearBtn)
  body.append(logHead)

  // Live AI / LLM Stream Inspector card (auto-appears when OpenAI/Anthropic/Gemini chunks stream)
  const llmCard = document.createElement('div')
  llmCard.className = 'card stack-sm'
  llmBoxEl = llmCard
  updateLlmInspectorBox()
  body.append(llmCard)

  const logBox = document.createElement('div')
  logBox.className = 'card scroll stack-sm'
  logBox.style.cssText = 'flex:1 1 auto;min-block-size:180px;'
  streamLogBoxEl = logBox
  if (streamMessages.length === 0) {
    const e = document.createElement('div')
    e.className = 'empty-state'
    if (activeConn?.state === 'connecting') {
      e.append(createIcon('spinner', 16))
      const t = document.createElement('span')
      t.textContent = `Connecting to ${activeConn.url}…`
      e.append(t)
    } else if (activeConn?.state === 'open') {
      e.textContent = `Connected (${activeConn.kind.toUpperCase()}) — waiting for live messages…`
    } else {
      e.textContent = 'Connect to a WebSocket or SSE endpoint to stream live messages here.'
    }
    logBox.append(e)
  } else {
    const ordered = streamNewestFirst
      ? streamMessages.slice(0, 150)
      : [...streamMessages.slice(0, 150)].reverse()
    for (const m of ordered) {
      logBox.append(buildStreamMessageNode(m))
    }
    if (streamMessages.length > 150) {
      logBox.append(renderTruncationNotice(150, streamMessages.length, 'messages'))
    }
  }
  body.append(logBox)
}

function renderWebhooksTab(): void {
  const ctrl = document.createElement('div')
  ctrl.className = 'card stack'

  const top = document.createElement('div')
  top.className = 'row wrap'
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = webhookStatus.running ? 'sm danger' : 'sm primary'
  toggle.textContent = webhookStatus.running ? 'Stop Mock Server' : 'Start Mock Server'
  toggle.addEventListener('click', async () => {
    toggle.disabled = true
    try {
      webhookStatus = webhookStatus.running
        ? await orca.plugin.request('webhook.stop', undefined)
        : await orca.plugin.request('webhook.start', {})
      renderHeader()
      renderTabs()
      renderBody()
      if (webhookStatus.url) {
        showToast(`Mock & Webhook Server listening on ${webhookStatus.url}`, 'ok')
      } else {
        showToast('Mock & Webhook Server stopped', 'info')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Mock server error', 'err')
      toggle.disabled = false
    }
  })

  top.append(toggle)

  if (webhookStatus.running && webhookStatus.url) {
    const urlBadge = document.createElement('code')
    urlBadge.className = 'mono truncate grow'
    urlBadge.title = webhookStatus.url
    urlBadge.style.cssText =
      'padding:4px 7px;background:var(--as-surface-inset);border:1px solid var(--as-border);border-radius:var(--as-radius);'
    urlBadge.textContent = webhookStatus.url
    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'sm'
    copyBtn.textContent = 'Copy URL'
    copyBtn.addEventListener('click', async () => {
      await copyText(webhookStatus.url!)
      showToast('Mock Server URL copied', 'ok')
    })
    top.append(urlBadge, copyBtn)
  }

  // Default Reply Config with persistent accessible labels & numeric bounds
  if (!replyDraftDirty) {
    replyStatusDraft = String(webhookStatus.replyStatus)
    replyCtDraft = webhookStatus.replyContentType
    replyBodyDraft = webhookStatus.replyBody
  }
  const replyDetails = document.createElement('details')
  const sum = document.createElement('summary')
  sum.className = 'muted'
  sum.style.cursor = 'pointer'
  sum.textContent = `Default Reply (${webhookStatus.replyStatus} ${webhookStatus.replyContentType})`
  replyDetails.append(sum)

  const replyForm = document.createElement('div')
  replyForm.className = 'stack-sm'
  replyForm.style.marginBlockStart = '6px'

  const rRow = document.createElement('div')
  rRow.className = 'row wrap'

  const stId = nextUid('def-reply-status')
  const stGrp = document.createElement('div')
  stGrp.className = 'field-group'
  stGrp.style.inlineSize = '5.5rem'
  const stLbl = document.createElement('label')
  stLbl.htmlFor = stId
  stLbl.className = 'field-label'
  stLbl.textContent = 'Status'
  const stInp = document.createElement('input')
  stInp.id = stId
  stInp.type = 'number'
  stInp.min = '100'
  stInp.max = '599'
  stInp.step = '1'
  stInp.inputMode = 'numeric'
  stInp.value = replyStatusDraft
  stInp.addEventListener('input', () => {
    replyStatusDraft = stInp.value
    replyDraftDirty = true
  })
  stGrp.append(stLbl, stInp)

  const ctId = nextUid('def-reply-ct')
  const ctGrp = document.createElement('div')
  ctGrp.className = 'field-group grow'
  ctGrp.style.flex = '1 1 130px'
  const ctLbl = document.createElement('label')
  ctLbl.htmlFor = ctId
  ctLbl.className = 'field-label'
  ctLbl.textContent = 'Content-Type'
  const ctInp = document.createElement('input')
  ctInp.id = ctId
  ctInp.type = 'text'
  ctInp.value = replyCtDraft
  ctInp.placeholder = 'application/json'
  ctInp.addEventListener('input', () => {
    replyCtDraft = ctInp.value
    replyDraftDirty = true
  })
  ctGrp.append(ctLbl, ctInp)
  rRow.append(stGrp, ctGrp)

  const bId = nextUid('def-reply-body')
  const bGrp = document.createElement('div')
  bGrp.className = 'field-group'
  const bLbl = document.createElement('label')
  bLbl.htmlFor = bId
  bLbl.className = 'field-label'
  bLbl.textContent = 'Default Reply Body'
  const bodyInp = document.createElement('textarea')
  bodyInp.id = bId
  bodyInp.className = 'code'
  bodyInp.rows = 3
  bodyInp.value = replyBodyDraft
  bodyInp.addEventListener('input', () => {
    replyBodyDraft = bodyInp.value
    replyDraftDirty = true
  })
  bGrp.append(bLbl, bodyInp)

  const saveReply = document.createElement('button')
  saveReply.type = 'button'
  saveReply.className = 'sm'
  saveReply.style.alignSelf = 'flex-start'
  saveReply.textContent = 'Save Default Reply'
  saveReply.addEventListener('click', async () => {
    saveReply.disabled = true
    try {
      ignoreNextWebhookStatusRender = true
      webhookStatus = await orca.plugin.request('webhook.updateReply', {
        replyStatus: Number(stInp.value) || 200,
        replyContentType: ctInp.value,
        replyBody: bodyInp.value
      })
      replyDraftDirty = false
      sum.textContent = `Default Reply (${webhookStatus.replyStatus} ${webhookStatus.replyContentType})`
      showToast('Saved Default Reply', 'ok')
    } catch (err) {
      ignoreNextWebhookStatusRender = false
      showToast(err instanceof Error ? err.message : 'Failed to update reply', 'err')
    } finally {
      saveReply.disabled = false
    }
  })
  replyForm.append(rRow, bGrp, saveReply)
  replyDetails.append(replyForm)

  ctrl.append(top, replyDetails)
  body.append(ctrl)

  // Multi-Route Local Mock API Rules (2-row layout + divider separators — zero nested cards & zero 300px overflow!)
  const mockCard = document.createElement('div')
  mockCard.className = 'card stack'
  const mHead = document.createElement('div')
  mHead.className = 'row wrap'
  const mTitle = document.createElement('h2')
  mTitle.className = 'grow'
  mTitle.style.cssText = 'margin:0;font-size:0.78rem;font-weight:600;'
  mTitle.textContent = `Mock Routes (${webhookStatus.mockRoutes.length})`

  const oaMockBtn = document.createElement('button')
  oaMockBtn.type = 'button'
  oaMockBtn.className = 'sm ghost'
  oaMockBtn.textContent = 'From OpenAPI'
  oaMockBtn.title = 'Generate mock routes automatically from OpenAPI 3 / Swagger 2 YAML or JSON'
  oaMockBtn.addEventListener('click', () => openOpenApiMockDialog())

  const addMockBtn = document.createElement('button')
  addMockBtn.type = 'button'
  addMockBtn.className = 'sm'
  addMockBtn.append(createIcon('plus', 12))
  const addMTxt = document.createElement('span')
  addMTxt.textContent = 'Add Route'
  addMockBtn.append(addMTxt)
  addMockBtn.addEventListener('click', async () => {
    addMockBtn.disabled = true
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
      showToast(err instanceof Error ? err.message : 'Failed to add route', 'err')
      addMockBtn.disabled = false
    }
  })
  mHead.append(mTitle, oaMockBtn, addMockBtn)
  mockCard.append(mHead)

  if (webhookStatus.mockRoutes.length === 0) {
    const mHint = document.createElement('span')
    mHint.className = 'muted'
    mHint.textContent =
      'Add custom routes (e.g. GET /api/users/:id → 200 with {{params.id}} & optional latency ms) to mock backend APIs locally.'
    const demoBtn = document.createElement('button')
    demoBtn.type = 'button'
    demoBtn.className = 'sm primary'
    demoBtn.style.alignSelf = 'flex-start'
    demoBtn.textContent = 'Start Demo Mock (3 Starter Routes)'
    demoBtn.addEventListener('click', () => {
      demoBtn.disabled = true
      void startDemoMock()
    })
    mockCard.append(mHint, demoBtn)
  } else {
    const visibleMockRoutes = showAllMockRoutes
      ? webhookStatus.mockRoutes
      : webhookStatus.mockRoutes.slice(0, 30)
    visibleMockRoutes.forEach((rule, idx) => {
      const item = document.createElement('div')
      item.className = idx > 0 ? 'stack-sm card-divider' : 'stack-sm'

      // Row 1: Checkbox + Method + Path + Delete
      const r1 = document.createElement('div')
      r1.className = 'row'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = rule.enabled
      const cbWrap = createCheckboxHitbox(cb, `Enable mock route ${rule.pathPattern || idx + 1}`)

      const mSel = document.createElement('select')
      mSel.setAttribute('aria-label', `Mock route ${idx + 1} HTTP method`)
      mSel.className = 'mono'
      for (const m of [
        'ANY',
        'GET',
        'POST',
        'PUT',
        'PATCH',
        'DELETE',
        'HEAD',
        'OPTIONS'
      ] as ('ANY' | HttpMethod)[]) {
        const o = document.createElement('option')
        o.value = m
        o.textContent = m
        o.selected = m === rule.method
        mSel.append(o)
      }

      const pInp = document.createElement('input')
      pInp.type = 'text'
      pInp.className = 'mono grow'
      pInp.value = rule.pathPattern
      pInp.placeholder = '/api/users/:id'
      pInp.setAttribute('aria-label', `Mock route ${idx + 1} path pattern`)

      const del = createIconButton({
        icon: 'close',
        label: `Remove mock route ${rule.method} ${rule.pathPattern}`,
        onClick: async () => {
          del.disabled = true
          await saveRoutes(
            webhookStatus.mockRoutes.filter((_, j) => j !== idx),
            false
          )
          renderBody()
        }
      })
      r1.append(cbWrap, mSel, pInp, del)

      // Row 2: Visible Status + Delay ms + Saved indicator
      const r2 = document.createElement('div')
      r2.className = 'row wrap'

      const rStId = nextUid('mr-st')
      const rStGrp = document.createElement('div')
      rStGrp.className = 'row'
      const rStLbl = document.createElement('label')
      rStLbl.htmlFor = rStId
      rStLbl.className = 'muted'
      rStLbl.style.fontSize = '0.72rem'
      rStLbl.textContent = 'Status'
      const stInpRule = document.createElement('input')
      stInpRule.id = rStId
      stInpRule.type = 'number'
      stInpRule.min = '100'
      stInpRule.max = '599'
      stInpRule.step = '1'
      stInpRule.inputMode = 'numeric'
      stInpRule.style.inlineSize = '4.5rem'
      stInpRule.value = String(rule.status)
      rStGrp.append(rStLbl, stInpRule)

      const rDlId = nextUid('mr-dl')
      const rDlGrp = document.createElement('div')
      rDlGrp.className = 'row'
      const rDlLbl = document.createElement('label')
      rDlLbl.htmlFor = rDlId
      rDlLbl.className = 'muted'
      rDlLbl.style.fontSize = '0.72rem'
      rDlLbl.textContent = 'Delay (ms)'
      const dlInp = document.createElement('input')
      dlInp.id = rDlId
      dlInp.type = 'number'
      dlInp.min = '0'
      dlInp.max = '10000'
      dlInp.step = '50'
      dlInp.inputMode = 'numeric'
      dlInp.style.inlineSize = '4.75rem'
      dlInp.value = String(rule.delayMs)
      rDlGrp.append(rDlLbl, dlInp)

      const savedBadge = document.createElement('span')
      savedBadge.className = 'muted'
      savedBadge.style.cssText = 'font-size:0.7rem;margin-inline-start:auto;'
      r2.append(rStGrp, rDlGrp, savedBadge)

      const bTa = document.createElement('textarea')
      bTa.className = 'code'
      bTa.rows = 2
      bTa.value = rule.body
      bTa.setAttribute('aria-label', `Mock route ${rule.pathPattern || idx + 1} response body`)

      const saveRoutes = async (nextRoutes: MockRouteRule[], keepFocus = true) => {
        try {
          if (keepFocus) ignoreNextWebhookStatusRender = true
          webhookStatus = await orca.plugin.request('mock.setRoutes', { routes: nextRoutes })
          renderHeader()
          if (keepFocus) {
            savedBadge.textContent = 'Saved'
            window.setTimeout(() => {
              if (savedBadge.isConnected) savedBadge.textContent = ''
            }, 1600)
          }
        } catch (err) {
          ignoreNextWebhookStatusRender = false
          showToast(err instanceof Error ? err.message : 'Failed to save mock route', 'err')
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
                delayMs: Math.max(0, Number(dlInp.value) || 0),
                body: bTa.value
              }
            : x
        )
        void saveRoutes(next, true)
      }
      const debouncedUpdate = debounce(updateRule, 450)
      cb.addEventListener('change', updateRule)
      mSel.addEventListener('change', updateRule)
      pInp.addEventListener('input', debouncedUpdate)
      stInpRule.addEventListener('input', debouncedUpdate)
      dlInp.addEventListener('input', debouncedUpdate)
      bTa.addEventListener('input', debouncedUpdate)

      item.append(r1, r2, bTa)
      mockCard.append(item)
    })
    if (webhookStatus.mockRoutes.length > 30) {
      const toggleRow = document.createElement('div')
      toggleRow.className = 'row'
      toggleRow.style.justifyContent = 'center'
      const toggleBtn = document.createElement('button')
      toggleBtn.type = 'button'
      toggleBtn.className = 'sm ghost'
      toggleBtn.textContent = showAllMockRoutes
        ? 'Show first 30 routes'
        : `Show all ${webhookStatus.mockRoutes.length} routes`
      toggleBtn.addEventListener('click', () => {
        showAllMockRoutes = !showAllMockRoutes
        renderBody()
      })
      toggleRow.append(toggleBtn)
      mockCard.append(toggleRow)
    }
  }
  body.append(mockCard)

  const hitsSection = document.createElement('div')
  hitsSection.className = 'stack'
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
  hitsLbl.className = 'muted grow'
  hitsLbl.textContent = `Webhook Hits (${webhookStatus.hits.length})`
  const clrBtn = document.createElement('button')
  clrBtn.type = 'button'
  clrBtn.className = 'sm ghost'
  clrBtn.textContent = 'Clear'
  clrBtn.disabled = webhookStatus.hits.length === 0
  clrBtn.addEventListener('click', async () => {
    clrBtn.disabled = true
    try {
      ignoreNextWebhookStatusRender = true
      webhookStatus = await orca.plugin.request('webhook.clearHits', undefined)
      selectedWebhookId = ''
      renderTabs()
      renderWebhookHitsSection()
    } catch (err) {
      ignoreNextWebhookStatusRender = false
      showToast(err instanceof Error ? err.message : 'Failed to clear hits', 'err')
      clrBtn.disabled = false
    }
  })
  hitsBar.append(hitsLbl, clrBtn)
  container.append(hitsBar)

  if (webhookStatus.hits.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    empty.textContent = webhookStatus.running
      ? `Send any HTTP request to ${webhookStatus.url}/your-path to inspect it live.`
      : 'Start the Mock & Webhook Server to capture Stripe, GitHub, or local callback payloads on 127.0.0.1.'
    container.append(empty)
    return
  }

  const cur: WebhookHit | undefined =
    webhookStatus.hits.find((h) => h.id === selectedWebhookId) || webhookStatus.hits[0]
  if (cur && selectedWebhookId !== cur.id) selectedWebhookId = cur.id

  const list = document.createElement('div')
  list.className = 'stack-sm'
  list.style.cssText = 'max-block-size:160px;overflow:auto;'
  for (const hit of webhookStatus.hits) {
    const isSelected = hit.id === cur?.id
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `list-item${isSelected ? ' active' : ''}`
    if (isSelected) btn.setAttribute('aria-current', 'true')
    const mBadge = document.createElement('span')
    mBadge.className = `badge m-fixed m-${hit.method}`
    mBadge.textContent = hit.method
    const pSpan = document.createElement('span')
    pSpan.className = 'mono truncate grow'
    pSpan.textContent = hit.path
    const tSpan = document.createElement('span')
    tSpan.className = 'mono muted'
    tSpan.style.fontSize = '0.72rem'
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
    card.className = 'card stack-sm'
    const hTitle = document.createElement('div')
    hTitle.className = 'row'
    const hmBadge = document.createElement('span')
    hmBadge.className = `badge m-${cur.method}`
    hmBadge.textContent = cur.method
    const hPath = document.createElement('strong')
    hPath.className = 'mono truncate grow'
    hPath.textContent = cur.path
    const copyHit = document.createElement('button')
    copyHit.type = 'button'
    copyHit.className = 'sm ghost'
    copyHit.textContent = 'Copy Body'
    copyHit.addEventListener('click', async () => {
      await copyText(cur.body)
      showToast('Webhook payload copied', 'ok')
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

    const qsEntries = Object.entries(cur.query || {})
    const qsStr =
      qsEntries.length > 0
        ? `?${qsEntries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : ''
    const repRow = document.createElement('div')
    repRow.className = 'row wrap'
    const repUrl = document.createElement('input')
    repUrl.type = 'text'
    repUrl.className = 'mono'
    repUrl.style.flex = '1 1 150px'
    repUrl.value = `${replayTargetUrl.replace(/\/$/, '')}${cur.path}${qsStr}`
    repUrl.placeholder = 'http://localhost:3000/webhooks'
    repUrl.setAttribute('aria-label', 'Replay webhook target URL')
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
        headers: cur.headers,
        switchToHistory: true
      })
    })
    repRow.append(repUrl, repBtn)

    card.append(hTitle, hdrPre, bodyPre, repRow)
    container.append(card)
  }
}

function createDisclosureCard(
  key: string,
  title: string,
  badgeText?: string
): { details: HTMLDetailsElement; content: HTMLDivElement } {
  const details = document.createElement('details')
  details.className = 'section-disclosure'
  details.open = openEnvSections.has(key)

  const summary = document.createElement('summary')
  const chev = createIcon(details.open ? 'chevronDown' : 'chevronRight', 13)
  const titleSpan = document.createElement('span')
  titleSpan.className = 'grow'
  titleSpan.textContent = title
  summary.append(chev, titleSpan)
  if (badgeText) {
    const b = document.createElement('span')
    b.className = 'badge m-HEAD'
    b.textContent = badgeText
    summary.append(b)
  }

  details.addEventListener('toggle', () => {
    if (details.open) openEnvSections.add(key)
    else openEnvSections.delete(key)
    const nextIcon = createIcon(details.open ? 'chevronDown' : 'chevronRight', 13)
    summary.replaceChild(nextIcon, summary.firstElementChild!)
  })

  const content = document.createElement('div')
  content.className = 'section-body'
  details.append(summary, content)
  return { details, content }
}

function renderImportAndEnvTab(): void {
  // 1. Importer Section
  const impSec = createDisclosureCard('import', 'Import → .http')
  const impHead = document.createElement('div')
  impHead.className = 'row wrap'
  const fmtLbl = document.createElement('label')
  const fmtId = nextUid('imp-fmt')
  fmtLbl.htmlFor = fmtId
  fmtLbl.className = 'field-label grow'
  fmtLbl.style.margin = '0'
  fmtLbl.textContent = 'Source format'
  const sel = document.createElement('select')
  sel.id = fmtId
  for (const [val, txt] of [
    ['curl', 'cURL command'],
    ['postman', 'Postman v2.1 JSON'],
    ['openapi', 'OpenAPI 3 / Swagger (YAML or JSON)'],
    ['har', 'HAR 1.2 (DevTools Network JSON)'],
    ['insomnia', 'Insomnia v4 (JSON or YAML)']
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
  impHead.append(fmtLbl, sel)

  const ta = document.createElement('textarea')
  ta.className = 'code'
  ta.rows = 4
  ta.value = importInput
  ta.setAttribute('aria-label', 'Source specification or cURL command')
  ta.placeholder =
    importKind === 'curl'
      ? "Paste curl -X POST https://api.example.com/v1/items -H 'Content-Type: application/json' -d '{\"a\":1}'"
      : importKind === 'postman'
        ? 'Paste Postman Collection v2.1 JSON…'
        : importKind === 'har'
          ? 'Paste Chrome/Firefox DevTools HAR 1.2 JSON (static assets & cookies auto-stripped)…'
          : importKind === 'insomnia'
            ? 'Paste Insomnia v4 export JSON or YAML…'
            : 'Paste OpenAPI 3.x or Swagger 2.0 YAML or JSON…'
  ta.addEventListener('input', () => {
    importInput = ta.value
  })

  const fileRow = document.createElement('div')
  fileRow.className = 'row wrap'
  const fnInp = document.createElement('input')
  fnInp.type = 'text'
  fnInp.className = 'mono'
  fnInp.style.flex = '1 1 130px'
  fnInp.value = importFileName
  fnInp.placeholder = 'requests/imported.http'
  fnInp.setAttribute('aria-label', 'Output .http file path')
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
      showToast(`Converted ${plural(res.count, 'request')}`, 'ok')
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Import failed', 'err')
    }
  })

  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'sm primary'
  saveBtn.textContent = 'Save & Open'
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true
    try {
      const res = importAnyToHttpText(importKind, importInput)
      importPreview = res.httpText
      const created = await orca.plugin.request('workspace.createHttpFile', {
        fileName: importFileName,
        content: res.httpText,
        open: true,
        overwrite: false
      })
      showToast(`Saved ${plural(res.count, 'request')} to ${created.relativePath}`, 'ok')
      await refreshWorkspace(true)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save failed', 'err')
    } finally {
      saveBtn.disabled = false
    }
  })

  fileRow.append(fnInp, convertBtn, saveBtn)
  impSec.content.append(impHead, ta, fileRow)

  if (importPreview) {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '150px'
    pre.textContent = importPreview
    impSec.content.append(pre)
  }
  body.append(impSec.details)

  // 2. Encrypted Secrets Section
  const secretKeys = workspace?.secretKeys || []
  const secCard = createDisclosureCard(
    'secrets',
    'Encrypted Secrets',
    String(secretKeys.length)
  )

  const secRow = document.createElement('div')
  secRow.className = 'row wrap'
  const skInp = document.createElement('input')
  skInp.type = 'text'
  skInp.className = 'mono'
  skInp.style.flex = '1 1 100px'
  skInp.placeholder = 'API_TOKEN'
  skInp.setAttribute('aria-label', 'Secret variable name')
  skInp.value = secretKeyDraft
  skInp.addEventListener('input', () => {
    secretKeyDraft = skInp.value
  })

  const svInp = document.createElement('input')
  svInp.type = 'password'
  svInp.className = 'mono'
  svInp.style.flex = '1.3 1 110px'
  svInp.placeholder = 'Secret value'
  svInp.setAttribute('aria-label', 'Secret value')
  svInp.value = secretValDraft
  svInp.addEventListener('input', () => {
    secretValDraft = svInp.value
  })

  const addSec = document.createElement('button')
  addSec.type = 'button'
  addSec.className = 'sm'
  addSec.textContent = 'Save Secret'
  addSec.addEventListener('click', async () => {
    if (!skInp.value.trim()) {
      showToast('Enter a secret variable name first.', 'warn')
      skInp.focus()
      return
    }
    addSec.disabled = true
    try {
      const kName = skInp.value.trim()
      await orca.plugin.request('secret.set', { key: kName, value: svInp.value })
      secretKeyDraft = ''
      secretValDraft = ''
      skInp.value = ''
      svInp.value = ''
      await refreshWorkspace(true)
      showToast(`Saved secret {{${kName}}} in encrypted store`, 'ok')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not store secret', 'err')
    } finally {
      addSec.disabled = false
    }
  })
  secRow.append(skInp, svInp, addSec)
  secCard.content.append(secRow)

  if (secretKeys.length === 0) {
    const hint = document.createElement('span')
    hint.className = 'muted'
    hint.textContent =
      'Reference saved keys as {{KEY}}. Values are stored encrypted and redacted from History and Agent briefs.'
    secCard.content.append(hint)
  } else {
    for (const key of secretKeys) {
      const r = document.createElement('div')
      r.className = 'row'
      const k = document.createElement('code')
      k.className = 'mono grow'
      k.textContent = `{{${key}}}`
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'sm danger'
      del.textContent = 'Delete'
      del.setAttribute('aria-label', `Delete secret ${key}`)
      del.addEventListener('click', async () => {
        const ok = await confirmActionDialog({
          title: `Delete secret {{${key}}}?`,
          message:
            'Encrypted secret values cannot be recovered after deletion. Requests referencing this variable will fail until re-added.',
          confirmLabel: 'Delete Secret',
          danger: true
        })
        if (!ok) return
        del.disabled = true
        try {
          await orca.plugin.request('secret.delete', { key })
          await refreshWorkspace(true)
          showToast(`Deleted secret {{${key}}}`, 'info')
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to delete secret', 'err')
          del.disabled = false
        }
      })
      r.append(k, del)
      secCard.content.append(r)
    }
  }
  body.append(secCard.details)

  // 3. Active Environment Variables Preview + Per-Env Network Override (Proxy / CA / mTLS)
  const activeEnvName = workspace?.activeEnv || 'default'
  const activeProfile = workspace?.environments.find((e) => e.name === activeEnvName)
  const activeCount = activeProfile ? Object.keys(activeProfile.variables).length : 0
  const envSec = createDisclosureCard(
    'active-env',
    `Active Env: ${activeEnvName}`,
    `${activeCount}`
  )
  if (activeProfile && activeCount > 0) {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '150px'
    pre.textContent = Object.entries(activeProfile.variables)
      .map(([k, v]) => {
        const sensitive = /(secret|token|key|password|passwd|auth)/i.test(k)
        return `${k} = ${sensitive ? '••••••••' : v}`
      })
      .join('\n')
    envSec.content.append(pre)
  } else {
    const hint = document.createElement('span')
    hint.className = 'muted'
    hint.textContent =
      'Reads .env, .env.local, .env.<stage>, and http-client.env.json from the active Orca worktree automatically.'
    envSec.content.append(hint)
  }

  const renderEnvNetworkOverrideDisclosure = (targetEnvName: string): HTMLDetailsElement => {
    const curOverride: EnvNetworkOverride | undefined =
      workspace?.envNetworkOverrides?.[targetEnvName] ||
      workspace?.environments.find((e) => e.name === targetEnvName)?.network
    const hasCustom = Boolean(
      curOverride &&
        (curOverride.proxyUrl ||
          curOverride.bypassProxy ||
          curOverride.customCaPath ||
          curOverride.clientCertPath ||
          curOverride.clientKeyPath ||
          curOverride.allowInsecureLocalhost !== undefined)
    )

    const det = document.createElement('details')
    det.className = 'card-divider'
    const sum = document.createElement('summary')
    sum.className = 'row'
    sum.style.cursor = 'pointer'
    sum.style.fontSize = '0.75rem'
    sum.style.fontWeight = '600'
    sum.style.listStyle = 'none'
    const sumChev = createIcon('chevronRight', 13)
    const sumTxt = document.createElement('span')
    sumTxt.className = 'grow'
    sumTxt.textContent = `Network override (${targetEnvName}: Proxy / CA / mTLS)`
    sum.append(sumChev, createIcon('shield', 13), sumTxt)
    if (hasCustom) {
      const b = document.createElement('span')
      b.className = 'badge m-PUT'
      b.textContent = 'Custom'
      sum.append(b)
    }
    det.addEventListener('toggle', () => {
      const nextChev = createIcon(det.open ? 'chevronDown' : 'chevronRight', 13)
      if (sum.firstElementChild) sum.replaceChild(nextChev, sum.firstElementChild)
    })
    det.append(sum)

    const formBox = document.createElement('div')
    formBox.className = 'stack-sm'
    formBox.style.marginBlockStart = '8px'

    const makeField = (idPrefix: string, label: string, val: string, placeholder: string) => {
      const id = nextUid(idPrefix)
      const g = document.createElement('div')
      g.className = 'field-group'
      const l = document.createElement('label')
      l.htmlFor = id
      l.className = 'field-label'
      l.textContent = label
      const inp = document.createElement('input')
      inp.id = id
      inp.type = 'text'
      inp.className = 'mono'
      inp.value = val
      inp.placeholder = placeholder
      g.append(l, inp)
      return { g, inp }
    }

    const proxyF = makeField(
      'net-proxy',
      'Proxy URL',
      curOverride?.proxyUrl || '',
      'http://127.0.0.1:8888 (blank = inherit global)'
    )
    const caF = makeField(
      'net-ca',
      'Custom CA PEM path (workspace-relative)',
      curOverride?.customCaPath || '',
      './certs/ca.pem'
    )
    const certF = makeField(
      'net-cert',
      'Client mTLS Cert PEM path',
      curOverride?.clientCertPath || '',
      './certs/client.pem'
    )
    const keyF = makeField(
      'net-key',
      'Client mTLS Key PEM path',
      curOverride?.clientKeyPath || '',
      './certs/client.key'
    )

    const bypassRow = document.createElement('div')
    bypassRow.className = 'row'
    const bypassCb = document.createElement('input')
    bypassCb.type = 'checkbox'
    bypassCb.checked = Boolean(curOverride?.bypassProxy)
    const bypassWrap = createCheckboxHitbox(
      bypassCb,
      `Bypass global proxy for environment ${targetEnvName}`
    )
    const bypassTxt = document.createElement('span')
    bypassTxt.className = 'muted'
    bypassTxt.style.fontSize = '0.75rem'
    bypassTxt.textContent = 'Bypass global proxy for this environment'
    bypassRow.append(bypassWrap, bypassTxt)

    const insecRow = document.createElement('div')
    insecRow.className = 'row'
    const insecId = nextUid('net-insec')
    const insecLbl = document.createElement('label')
    insecLbl.htmlFor = insecId
    insecLbl.className = 'field-label grow'
    insecLbl.style.margin = '0'
    insecLbl.textContent = 'Localhost self-signed TLS'
    const insecSel = document.createElement('select')
    insecSel.id = insecId
    for (const [v, t] of [
      ['inherit', 'Inherit global'],
      ['true', 'Allow'],
      ['false', 'Strict verify']
    ]) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      o.selected =
        curOverride?.allowInsecureLocalhost === undefined
          ? v === 'inherit'
          : String(curOverride.allowInsecureLocalhost) === v
      insecSel.append(o)
    }
    insecRow.append(insecLbl, insecSel)

    const actRow = document.createElement('div')
    actRow.className = 'row wrap'
    const saveNetBtn = document.createElement('button')
    saveNetBtn.type = 'button'
    saveNetBtn.className = 'sm'
    saveNetBtn.textContent = 'Save Network Override'
    saveNetBtn.addEventListener('click', async () => {
      const override: EnvNetworkOverride = {}
      if (proxyF.inp.value.trim()) override.proxyUrl = proxyF.inp.value.trim()
      if (bypassCb.checked) override.bypassProxy = true
      if (caF.inp.value.trim()) override.customCaPath = caF.inp.value.trim()
      if (certF.inp.value.trim()) override.clientCertPath = certF.inp.value.trim()
      if (keyF.inp.value.trim()) override.clientKeyPath = keyF.inp.value.trim()
      if (insecSel.value === 'true') override.allowInsecureLocalhost = true
      else if (insecSel.value === 'false') override.allowInsecureLocalhost = false
      const payload = Object.keys(override).length > 0 ? override : null
      saveNetBtn.disabled = true
      try {
        await orca.plugin.request('env.saveNetworkOverride', {
          name: targetEnvName,
          override: payload
        })
        await refreshWorkspace(true)
        showToast(
          payload
            ? `Saved network override for "${targetEnvName}"`
            : `Cleared network override for "${targetEnvName}"`,
          'ok'
        )
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to save network override', 'err')
      } finally {
        saveNetBtn.disabled = false
      }
    })

    const clearNetBtn = document.createElement('button')
    clearNetBtn.type = 'button'
    clearNetBtn.className = 'sm ghost'
    clearNetBtn.textContent = 'Reset'
    clearNetBtn.disabled = !hasCustom
    clearNetBtn.addEventListener('click', async () => {
      clearNetBtn.disabled = true
      try {
        await orca.plugin.request('env.saveNetworkOverride', {
          name: targetEnvName,
          override: null
        })
        await refreshWorkspace(true)
        showToast(`Reset network override for "${targetEnvName}" to global settings`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to reset network override', 'err')
        clearNetBtn.disabled = false
      }
    })

    actRow.append(saveNetBtn, clearNetBtn)
    formBox.append(proxyF.g, bypassRow, caF.g, certF.g, keyF.g, insecRow, actRow)
    det.append(formBox)
    return det
  }

  envSec.content.append(renderEnvNetworkOverrideDisclosure(activeEnvName))
  body.append(envSec.details)

  // 4. Custom Environments Editor
  const rawCustomEntries = Object.entries(workspace?.customEnvs || {})
  const ceSec = createDisclosureCard(
    'custom-envs',
    'Custom Environments',
    String(rawCustomEntries.length)
  )

  for (const [envName, rawVars] of rawCustomEntries) {
    const envWrap = document.createElement('div')
    envWrap.className = 'stack-sm'

    const r = document.createElement('div')
    r.className = 'row'
    const lbl = document.createElement('span')
    lbl.className = 'mono truncate grow'
    lbl.textContent = `${envName} (${plural(Object.keys(rawVars).length, 'var')})`
    const loadBtn = document.createElement('button')
    loadBtn.type = 'button'
    loadBtn.className = 'sm ghost'
    loadBtn.textContent = 'Edit'
    loadBtn.addEventListener('click', () => {
      customEnvName = envName
      customEnvText = Object.entries(rawVars)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
      openEnvSections.add('custom-envs')
      renderBody()
    })
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'sm danger'
    delBtn.textContent = 'Delete'
    delBtn.setAttribute('aria-label', `Delete custom environment ${envName}`)
    delBtn.addEventListener('click', async () => {
      const ok = await confirmActionDialog({
        title: `Delete environment "${envName}"?`,
        message: `This permanently deletes custom environment "${envName}" and its ${plural(Object.keys(rawVars).length, 'variable')}.`,
        confirmLabel: 'Delete Environment',
        danger: true
      })
      if (!ok) return
      delBtn.disabled = true
      try {
        await orca.plugin.request('env.deleteCustom', { name: envName })
        await refreshWorkspace(true)
        showToast(`Deleted environment "${envName}"`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to delete environment', 'err')
        delBtn.disabled = false
      }
    })
    r.append(lbl, loadBtn, delBtn)
    envWrap.append(r)
    if (envName !== activeEnvName) {
      envWrap.append(renderEnvNetworkOverrideDisclosure(envName))
    }
    ceSec.content.append(envWrap)
  }

  const ceNameId = nextUid('ce-name')
  const ceNameLbl = document.createElement('label')
  ceNameLbl.htmlFor = ceNameId
  ceNameLbl.className = 'field-label'
  ceNameLbl.textContent = 'Environment name'
  const ceNameInp = document.createElement('input')
  ceNameInp.id = ceNameId
  ceNameInp.type = 'text'
  ceNameInp.className = 'mono'
  ceNameInp.value = customEnvName
  ceNameInp.placeholder = 'staging'
  ceNameInp.addEventListener('input', () => {
    customEnvName = ceNameInp.value
  })

  const ceVarsId = nextUid('ce-vars')
  const ceVarsLbl = document.createElement('label')
  ceVarsLbl.htmlFor = ceVarsId
  ceVarsLbl.className = 'field-label'
  ceVarsLbl.textContent = 'Variables (KEY=value per line)'
  const ceTa = document.createElement('textarea')
  ceTa.id = ceVarsId
  ceTa.className = 'code'
  ceTa.rows = 3
  ceTa.value = customEnvText
  ceTa.placeholder = 'baseUrl=https://staging.example.com\nAPI_VERSION=v2'
  ceTa.addEventListener('input', () => {
    customEnvText = ceTa.value
  })

  const ceSave = document.createElement('button')
  ceSave.type = 'button'
  ceSave.className = 'sm'
  ceSave.style.alignSelf = 'flex-start'
  ceSave.textContent = 'Save Custom Environment'
  ceSave.addEventListener('click', async () => {
    const name = customEnvName.trim()
    if (!name) {
      showToast('Enter an environment name first.', 'warn')
      ceNameInp.focus()
      return
    }
    const vars: Record<string, string> = {}
    let ignoredLines = 0
    for (const line of customEnvText.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq > 0) {
        const k = line.slice(0, eq).trim()
        if (k) vars[k] = line.slice(eq + 1).trim()
        else ignoredLines += 1
      } else {
        ignoredLines += 1
      }
    }
    if (workspace?.customEnvs && Object.prototype.hasOwnProperty.call(workspace.customEnvs, name)) {
      const ok = await confirmActionDialog({
        title: `Overwrite environment "${name}"?`,
        message: `A custom environment named "${name}" already exists. Replace its variables with the current editor contents?`,
        confirmLabel: 'Overwrite'
      })
      if (!ok) return
    }
    ceSave.disabled = true
    try {
      await orca.plugin.request('env.saveCustom', { name, variables: vars })
      await orca.plugin.request('env.select', { name })
      await refreshWorkspace(true)
      const extra = ignoredLines > 0 ? ` (${plural(ignoredLines, 'malformed line')} ignored)` : ''
      showToast(`Saved & selected environment "${name}"${extra}`, ignoredLines > 0 ? 'warn' : 'ok')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save custom environment', 'err')
    } finally {
      ceSave.disabled = false
    }
  })

  ceSec.content.append(ceNameLbl, ceNameInp, ceVarsLbl, ceTa, ceSave)
  body.append(ceSec.details)

  // 5. Automatic Domain Cookie Jar Manager (values masked by default for screen-share safety)
  const ckSec = createDisclosureCard('cookies', 'Cookie Jar', String(cookies.length))
  const cHead = document.createElement('div')
  cHead.className = 'row'
  const cDesc = document.createElement('span')
  cDesc.className = 'muted grow'
  cDesc.style.fontSize = '0.72rem'
  cDesc.textContent = 'Values masked for safety.'
  const cClear = document.createElement('button')
  cClear.type = 'button'
  cClear.className = 'sm danger'
  cClear.textContent = 'Clear All'
  cClear.disabled = cookies.length === 0
  cClear.addEventListener('click', async () => {
    const ok = await confirmActionDialog({
      title: `Clear all ${plural(cookies.length, 'cookie')}?`,
      message: 'This clears every stored Set-Cookie session across all domains in API Studio.',
      confirmLabel: 'Clear All Cookies',
      danger: true
    })
    if (!ok) return
    cClear.disabled = true
    try {
      const res = await orca.plugin.request('cookies.clear', undefined)
      cookies = res.cookies
      renderBody()
      showToast('Cookie jar cleared', 'info')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to clear cookies', 'err')
      cClear.disabled = false
    }
  })
  cHead.append(cDesc, cClear)
  ckSec.content.append(cHead)

  if (cookies.length === 0) {
    const cHint = document.createElement('span')
    cHint.className = 'muted'
    cHint.textContent =
      'Set-Cookie responses are captured per domain and sent on matching follow-up requests.'
    ckSec.content.append(cHint)
  } else {
    for (const c of cookies.slice(0, 40)) {
      const r = document.createElement('div')
      r.className = 'row'
      const lbl = document.createElement('code')
      lbl.className = 'mono truncate grow'
      const safeName = truncateCodePoints(c.name, 24)
      lbl.title = `${c.domain}${c.path} — ${c.name} (value hidden)`
      lbl.textContent = `${c.domain} · ${safeName}=••••••••`
      const del = createIconButton({
        icon: 'close',
        label: `Delete cookie ${c.name} for ${c.domain}`,
        onClick: async () => {
          del.disabled = true
          try {
            const res = await orca.plugin.request('cookies.delete', {
              domain: c.domain,
              name: c.name,
              path: c.path
            })
            cookies = res.cookies
            renderBody()
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to delete cookie', 'err')
            del.disabled = false
          }
        }
      })
      r.append(lbl, del)
      ckSec.content.append(r)
    }
    if (cookies.length > 40) {
      ckSec.content.append(renderTruncationNotice(40, cookies.length, 'cookies'))
    }
  }
  body.append(ckSec.details)
}

function openOpenApiMockDialog(): void {
  const dlg = document.createElement('dialog')
  const titleId = nextUid('oa-mock-title')
  dlg.setAttribute('aria-labelledby', titleId)

  const form = document.createElement('form')
  form.method = 'dialog'
  form.className = 'dialog-body'

  const h1 = document.createElement('h1')
  h1.id = titleId
  h1.className = 'dialog-title'
  h1.textContent = 'Generate Mock Routes from OpenAPI'

  const hint = document.createElement('p')
  hint.className = 'dialog-hint'
  hint.textContent =
    'Paste OpenAPI 3.x or Swagger 2.0 YAML/JSON. Path parameters ({id}) become :id routes with realistic sample JSON responses.'

  const taId = nextUid('oa-mock-ta')
  const lbl = document.createElement('label')
  lbl.htmlFor = taId
  lbl.className = 'field-label'
  lbl.textContent = 'OpenAPI YAML or JSON'
  const ta = document.createElement('textarea')
  ta.id = taId
  ta.className = 'code'
  ta.rows = 7
  ta.placeholder = 'openapi: 3.0.3\npaths:\n  /users/{id}:\n    get:\n      responses:\n        "200": ...'
  ta.autofocus = true

  const errEl = document.createElement('div')
  errEl.className = 'field-error'
  errEl.setAttribute('role', 'alert')
  errEl.style.display = 'none'

  const footer = document.createElement('div')
  footer.className = 'row wrap'
  footer.style.justifyContent = 'flex-end'

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'submit'
  cancelBtn.value = 'cancel'
  cancelBtn.textContent = 'Cancel'

  const applyBtn = document.createElement('button')
  applyBtn.type = 'button'
  applyBtn.className = 'primary'
  applyBtn.textContent = 'Add Mock Routes'
  applyBtn.addEventListener('click', async () => {
    try {
      const generated = importOpenApiToMockRoutes(ta.value)
      errEl.style.display = 'none'
      applyBtn.disabled = true
      const capped = generated.slice(0, 100)
      webhookStatus = await orca.plugin.request('mock.setRoutes', {
        routes: [...webhookStatus.mockRoutes, ...capped].slice(0, 200)
      })
      dlg.close('applied')
      renderHeader()
      renderBody()
      showToast(
        generated.length > capped.length
          ? `Added first ${capped.length} of ${generated.length} OpenAPI mock routes`
          : `Generated ${plural(capped.length, 'mock route')} from OpenAPI`,
        'ok'
      )
    } catch (err) {
      errEl.style.display = ''
      errEl.textContent = err instanceof Error ? err.message : 'Failed to parse OpenAPI spec'
      applyBtn.disabled = false
    }
  })

  footer.append(cancelBtn, applyBtn)
  form.append(h1, hint, lbl, ta, errEl, footer)
  dlg.append(form)
  document.body.append(dlg)
  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
    dlg.remove()
  })
  dlg.showModal()
}

function renderBody(): void {
  streamLogBoxEl = null
  streamStatusLabelEl = null
  streamClearBtnEl = null
  llmBoxEl = null
  llmBadgeEl = null
  llmMetaEl = null
  llmPreEl = null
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
  if (!el || !body.contains(el)) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
}

async function boot(): Promise<void> {
  try {
    renderHeader()
    renderTabs()
    renderBody()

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
      if (activeTab === 'history' && !isEditingPanelInput()) renderBody()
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
      if (activeTab === 'streams' && !isEditingPanelInput()) renderBody()
      else updateStreamStatusText()
    })

    orca.plugin.on('stream.message', (msg) => {
      if (activeStreamId && msg.connectionId !== activeStreamId) return
      streamMessages = [msg, ...streamMessages].slice(0, 200)
      if (streamClearBtnEl) streamClearBtnEl.disabled = false
      if (msg.direction === 'in') {
        const delta = extractLlmDelta(msg.data)
        if (delta) {
          if (!llmProvider) llmProvider = delta.provider
          if (delta.text) {
            const now = Date.now()
            if (!llmFirstTokenMs) llmFirstTokenMs = now
            llmLastTokenMs = now
            llmChunkCount += 1
            if (llmAssembled.length < MAX_LLM_ASSEMBLED_CHARS) {
              const rem = MAX_LLM_ASSEMBLED_CHARS - llmAssembled.length
              if (delta.text.length <= rem) {
                llmAssembled += delta.text
              } else {
                llmAssembled += delta.text.slice(0, rem)
                llmTruncated = true
              }
            } else {
              llmTruncated = true
            }
          }
          if (activeTab === 'streams') scheduleLlmInspectorUpdate()
        }
      }
      if (activeTab === 'streams' && streamLogBoxEl) {
        const empty = streamLogBoxEl.querySelector('.empty-state')
        if (empty) empty.remove()
        const node = buildStreamMessageNode(msg)
        if (streamNewestFirst) {
          streamLogBoxEl.prepend(node)
          while (streamLogBoxEl.children.length > 150) {
            streamLogBoxEl.lastElementChild?.remove()
          }
        } else {
          streamLogBoxEl.append(node)
          while (streamLogBoxEl.children.length > 150) {
            streamLogBoxEl.firstElementChild?.remove()
          }
          streamLogBoxEl.scrollTop = streamLogBoxEl.scrollHeight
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
      if ((activeTab === 'webhooks' || activeTab === 'files') && !isEditingPanelInput()) {
        renderBody()
      } else if (activeTab === 'webhooks') {
        renderWebhookHitsSection()
      }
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

    if ([snapRes, histRes, whRes, stRes, ckRes].some((r) => r.status === 'rejected')) {
      showToast('Some panel services failed to initialize. Click Refresh to retry.', 'warn')
    }

    renderHeader()
    renderTabs()
    renderBody()
  } catch (err) {
    renderBootErrorCard(
      body,
      err instanceof Error ? err.message : 'Failed to initialize API Studio panel.',
      () => void boot()
    )
  }
}

void boot()
