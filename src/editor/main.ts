import '../protocol'
import { generateCodeSnippet } from '../shared/codegen'
import { compareAgainstGolden, endpointContractKey } from '../shared/contract-diff'
import { diffLines, tryFormatJson } from '../shared/diff'
import {
  buildEffectiveHeaders,
  buildUrlWithParams,
  createEmptyRequest,
  createUndoHistory,
  parseExpectRule,
  parseQueryParams,
  resolveTemplate
} from '../shared/http-parser'
import { importCurl } from '../shared/importers'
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
  BenchmarkResult,
  BodyKind,
  CodegenTarget,
  GoldenSnapshot,
  GraphqlSchemaSummary,
  HistoryEntry,
  HttpDocument,
  HttpMethod,
  HttpRequestBlock,
  HttpResponseRecord,
  WorkspaceSnapshot
} from '../shared/types'
import { startHttpEditorSession } from './sync'

mountStudioStyles('API Studio — HTTP Editor')

const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

type ReqTab = 'params' | 'headers' | 'auth' | 'body' | 'tests'
type ResTab = 'body' | 'headers' | 'timing' | 'tests' | 'diff' | 'contract' | 'benchmark'

let httpDoc: HttpDocument = { preamble: [], variables: [], requests: [createEmptyRequest(1)] }
let undoStack = createUndoHistory(httpDoc)
let selectedReqIdx = 0
let reqTab: ReqTab = 'headers'
let resTab: ResTab = 'body'
let prettyJson = true
let responseSearch = ''
let sendingReqId: string | null = null
let runningAll = false
let benchmarkingReqId: string | null = null
let activeSendAbort: AbortController | null = null
let activeBenchAbort: AbortController | null = null
let benchCount = 20
let benchConcurrency = 4
let benchmarkByReqId = new Map<string, BenchmarkResult>()
let responseByReqId = new Map<string, { entry: HistoryEntry; response: HttpResponseRecord }>()
let goldens: GoldenSnapshot[] = []
let codegenLang: CodegenTarget = 'fetch'
let showVars = false
let workspace: WorkspaceSnapshot | null = null
let history: HistoryEntry[] = []
let runResults = new Map<string, { status: number; totalMs: number; ok: boolean }>()
let chainedVars: Record<string, string> = {}
let gqlSchemaByReqId = new Map<string, GraphqlSchemaSummary>()
let gqlVarsDraftByReqId = new Map<string, string>()
let introspectingReqId: string | null = null
let introspectAbort: AbortController | null = null
let introspectGen = 0
let diffCompareId = ''
let isReadOnly = false

let envSelEl: HTMLSelectElement | null = null
let undoBtnEl: HTMLButtonElement | null = null
let redoBtnEl: HTMLButtonElement | null = null
let sendBtnEl: HTMLButtonElement | null = null
let urlPreviewEl: HTMLDivElement | null = null
let introspectBtnEl: HTMLButtonElement | null = null

// Build root DOM once
const shell = document.createElement('div')
shell.className = 'ed-shell'
document.body.append(shell)

const rail = document.createElement('aside')
rail.className = 'ed-rail'
const main = document.createElement('main')
main.className = 'ed-main'
shell.append(rail, main)

const topBar = document.createElement('header')
topBar.style.cssText =
  'padding:8px 10px;border-block-end:1px solid var(--as-border);display:flex;flex-direction:column;gap:6px;'
const split = document.createElement('div')
split.className = 'ed-split'
main.append(topBar, split)

const reqPane = document.createElement('section')
reqPane.className = 'ed-pane'
const resPane = document.createElement('section')
resPane.className = 'ed-pane'
split.append(reqPane, resPane)

// Import cURL modal dialog
const curlDialog = document.createElement('dialog')
curlDialog.setAttribute('aria-labelledby', 'curl-dlg-title')
curlDialog.innerHTML = `
  <form method="dialog" class="dialog-body">
    <h1 id="curl-dlg-title" class="dialog-title">Import cURL into this .http file</h1>
    <textarea id="curl-input" class="code" rows="6" placeholder="curl -X POST https://api.example.com/items -H 'Authorization: Bearer {{TOKEN}}' -d '{&quot;name&quot;:&quot;test&quot;}'" autofocus></textarea>
    <div class="row" style="justify-content:flex-end">
      <button type="submit" value="cancel">Cancel</button>
      <button type="submit" value="import" class="primary">Import Request</button>
    </div>
  </form>
`
document.body.append(curlDialog)

// Codegen modal dialog (6 languages)
const codeDialog = document.createElement('dialog')
codeDialog.setAttribute('aria-labelledby', 'code-dlg-title')
codeDialog.innerHTML = `
  <form method="dialog" class="dialog-body">
    <div class="row">
      <h1 id="code-dlg-title" class="dialog-title" style="flex:1 1 auto">Generate Client Code</h1>
      <select id="code-lang" aria-label="Target language">
        <option value="fetch">JavaScript / TS (fetch)</option>
        <option value="axios">Axios</option>
        <option value="curl">cURL</option>
        <option value="python">Python (requests)</option>
        <option value="go">Go (net/http)</option>
        <option value="powershell">PowerShell (Invoke-RestMethod)</option>
      </select>
    </div>
    <pre id="code-out" class="code-view" style="max-block-size:320px"></pre>
    <div class="row" style="justify-content:flex-end">
      <button type="button" id="code-copy" class="primary">Copy Code</button>
      <button type="submit" value="close">Close</button>
    </div>
  </form>
`
document.body.append(codeDialog)

function openCodegenDialog(): void {
  const sel = codeDialog.querySelector('#code-lang') as HTMLSelectElement
  const out = codeDialog.querySelector('#code-out') as HTMLPreElement
  sel.value = codegenLang
  const envProfile = workspace?.environments.find((e) => e.name === workspace?.activeEnv)
  const vars = { ...(envProfile?.variables || {}), ...fileVarsMap() }
  const update = () => {
    codegenLang = sel.value as CodegenTarget
    out.textContent = generateCodeSnippet(codegenLang, activeRequest(), vars)
  }
  sel.onchange = update
  const copyBtn = codeDialog.querySelector('#code-copy') as HTMLButtonElement
  copyBtn.onclick = async () => {
    await copyText(out.textContent || '')
    showToast(`Copied ${codegenLang} snippet`)
  }
  update()
  codeDialog.showModal()
}

let session: Awaited<ReturnType<typeof startHttpEditorSession>> | null = null

function activeRequest(): HttpRequestBlock {
  if (httpDoc.requests.length === 0) {
    httpDoc = { ...httpDoc, requests: [createEmptyRequest(1)] }
    selectedReqIdx = 0
  }
  if (selectedReqIdx >= httpDoc.requests.length) {
    selectedReqIdx = httpDoc.requests.length - 1
  }
  return httpDoc.requests[selectedReqIdx]
}

function isTextInputFocused(): boolean {
  const el = document.activeElement
  if (!el) return false
  if (el.tagName === 'TEXTAREA') return true
  if (el.tagName === 'INPUT') {
    const t = (el as HTMLInputElement).type.toLowerCase()
    return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(t)
  }
  return false
}

function syncHistoryButtons(): void {
  if (undoBtnEl) undoBtnEl.disabled = isReadOnly || !undoStack.canUndo()
  if (redoBtnEl) redoBtnEl.disabled = isReadOnly || !undoStack.canRedo()
}

function updateUrlPreview(): void {
  if (!urlPreviewEl) return
  const req = activeRequest()
  if (!req.url.includes('{{')) {
    urlPreviewEl.style.display = 'none'
    urlPreviewEl.textContent = ''
    return
  }
  const envProfile = workspace?.environments.find((e) => e.name === workspace?.activeEnv)
  const previewVars = { ...(envProfile?.variables || {}), ...fileVarsMap() }
  const resolvedPreview = resolveTemplate(req.url, previewVars)
  urlPreviewEl.style.display = ''
  urlPreviewEl.title = resolvedPreview
  urlPreviewEl.textContent = `Resolved -> ${resolvedPreview}`
}

function syncEnvDropdown(): void {
  if (!envSelEl) return
  const envNames = workspace?.environments.map((e) => e.name) || ['default']
  const active = workspace?.activeEnv || 'default'
  if (!envNames.includes(active)) envNames.unshift(active)
  envSelEl.textContent = ''
  for (const name of envNames) {
    const opt = document.createElement('option')
    opt.value = name
    opt.textContent = `Env: ${name}`
    opt.selected = name === active
    envSelEl.append(opt)
  }
  updateUrlPreview()
}

function syncSendButton(): void {
  if (!sendBtnEl) return
  const isSendingActive = sendingReqId !== null && sendingReqId === activeRequest().id
  sendBtnEl.className = isSendingActive ? 'danger' : 'primary'
  sendBtnEl.textContent = isSendingActive ? 'Cancel' : 'Send'
  sendBtnEl.title = isSendingActive
    ? 'Cancel in-flight request'
    : 'Run request (Ctrl/Cmd + Enter)'
  sendBtnEl.disabled = runningAll || (sendingReqId !== null && !isSendingActive)
}

function normalizeDocAndSelection(prevReqId?: string): void {
  if (httpDoc.requests.length === 0) {
    httpDoc = { ...httpDoc, requests: [createEmptyRequest(1)] }
    selectedReqIdx = 0
  } else if (prevReqId) {
    const idx = httpDoc.requests.findIndex((r) => r.id === prevReqId)
    if (idx >= 0) selectedReqIdx = idx
    else selectedReqIdx = Math.min(selectedReqIdx, httpDoc.requests.length - 1)
  } else if (selectedReqIdx >= httpDoc.requests.length) {
    selectedReqIdx = httpDoc.requests.length - 1
  }
  if (selectedReqIdx < 0) selectedReqIdx = 0
  restoreMatchingResponse()
}

function commitDoc(next: HttpDocument, recordUndo = true, coalesceMs = 0): void {
  if (isReadOnly) return
  httpDoc = next
  if (recordUndo) undoStack.push(next, coalesceMs ? { coalesceMs } : undefined)
  syncHistoryButtons()
  if (session) {
    session.change(next)
  }
}

function activeRun(): { entry: HistoryEntry; response: HttpResponseRecord } | null {
  return responseByReqId.get(activeRequest().id) || null
}

function updateActiveRequest(
  mutator: (req: HttpRequestBlock) => HttpRequestBlock,
  rerenderAll = false,
  coalesceMs = 0
): void {
  if (isReadOnly) return
  const req = activeRequest()
  const updated = mutator(structuredClone(req))
  const nextReqs = httpDoc.requests.map((r, i) => (i === selectedReqIdx ? updated : r))
  commitDoc({ ...httpDoc, requests: nextReqs }, true, coalesceMs)
  if (rerenderAll) render()
}

function fileVarsMap(): Record<string, string> {
  const out: Record<string, string> = { ...chainedVars }
  for (const v of httpDoc.variables) {
    if (v.enabled && v.key.trim()) out[v.key.trim()] = v.value
  }
  return { ...out, ...chainedVars }
}

function parseGraphqlBody(raw: string): {
  query: string
  variables: string
  operationName?: string
} {
  try {
    const p = JSON.parse(raw) as {
      query?: unknown
      variables?: unknown
      operationName?: unknown
    }
    if (typeof p?.query === 'string') {
      return {
        query: p.query,
        variables:
          p.variables && typeof p.variables === 'object'
            ? JSON.stringify(p.variables, null, 2)
            : '{}',
        ...(typeof p.operationName === 'string' ? { operationName: p.operationName } : {})
      }
    }
  } catch {
    // plain GraphQL or non-JSON
  }
  return { query: raw, variables: '{}' }
}

function serializeGraphqlBody(
  query: string,
  variablesText: string,
  operationName?: string
): string {
  let variables: unknown = undefined
  const trimmed = variablesText.trim()
  if (trimmed && trimmed !== '{}') {
    try {
      variables = JSON.parse(trimmed)
    } catch {
      variables = undefined
    }
  }
  const obj: Record<string, unknown> = { query }
  if (operationName) obj.operationName = operationName
  if (variables !== undefined) obj.variables = variables
  return JSON.stringify(obj, null, 2)
}

async function runSingleRequest(req: HttpRequestBlock, signal?: AbortSignal): Promise<void> {
  const res = await orca.plugin.request(
    'http.send',
    {
      request: req,
      fileVariables: fileVarsMap(),
      ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
    },
    signal ? { signal } : undefined
  )
  responseByReqId.set(req.id, { entry: res.entry, response: res.response })
  const assertionsOk = res.response.assertions.every((a) => a.passed)
  runResults.set(req.id, {
    status: res.response.status,
    totalMs: res.response.timing.totalMs,
    ok: res.response.ok && assertionsOk
  })
  if (res.response.capturedVars) {
    chainedVars = { ...chainedVars, ...res.response.capturedVars }
    updateUrlPreview()
  }
  history = [res.entry, ...history.filter((h) => h.id !== res.entry.id)].slice(0, 50)
  if (!diffCompareId && history.length > 1) {
    diffCompareId = history[1].id
  }
}

async function sendCurrentRequest(): Promise<void> {
  const req = activeRequest()
  if (sendingReqId !== null) {
    if (sendingReqId === req.id) activeSendAbort?.abort()
    return
  }
  if (runningAll) return
  if (!req.url.trim()) {
    showToast('Enter a URL first.')
    return
  }
  sendingReqId = req.id
  activeSendAbort = new AbortController()
  syncSendButton()
  renderResponsePane()
  try {
    await runSingleRequest(req, activeSendAbort.signal)
    const cur = responseByReqId.get(req.id)
    if (activeRequest().id === req.id && cur?.response.assertions.some((a) => !a.passed)) {
      resTab = 'tests'
    }
    if (cur?.response.capturedVars) {
      const keys = Object.keys(cur.response.capturedVars)
      showToast(`Captured ${keys.map((k) => `{{${k}}}`).join(', ')}`)
      if (reqTab === 'tests') renderRequestPane()
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Request cancelled or failed')
  } finally {
    sendingReqId = null
    activeSendAbort = null
    renderRail()
    syncSendButton()
    renderResponsePane()
  }
}

async function runAllRequests(): Promise<void> {
  if (runningAll) {
    activeSendAbort?.abort()
    return
  }
  if (sendingReqId !== null || httpDoc.requests.length === 0) return
  runningAll = true
  activeSendAbort = new AbortController()
  chainedVars = {}
  runResults.clear()
  // Snapshot requests so structural edits or syncs mid-run cannot skip/double-run items
  const snapshotReqs = structuredClone(httpDoc.requests)
  renderRail()
  syncSendButton()
  let passed = 0
  let ran = 0
  try {
    for (let i = 0; i < snapshotReqs.length; i++) {
      if (activeSendAbort.signal.aborted) break
      const req = snapshotReqs[i]
      if (!req.url.trim()) continue
      const liveIdx = httpDoc.requests.findIndex((r) => r.id === req.id)
      if (liveIdx >= 0) selectedReqIdx = liveIdx
      renderRail()
      renderTopBar()
      renderRequestPane()
      await runSingleRequest(req, activeSendAbort.signal)
      ran += 1
      const outcome = runResults.get(req.id)
      if (outcome?.ok) passed += 1
      renderRail()
      if (reqTab === 'tests') renderRequestPane()
      renderResponsePane()
    }
    showToast(`Ran ${ran} requests: ${passed}/${ran} passed`)
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Collection run stopped')
  } finally {
    runningAll = false
    activeSendAbort = null
    renderRail()
    renderTopBar()
    renderRequestPane()
    renderResponsePane()
  }
}

async function handoffToAgent(goal: AgentHandoffGoal, extraInstruction?: string): Promise<void> {
  const cur = activeRun()
  if (!cur) {
    showToast('Run the request first.')
    return
  }
  try {
    const res = await orca.plugin.request('agent.handoff', {
      goal,
      entry: cur.entry,
      ...(extraInstruction ? { extraInstruction } : {})
    })
    if (res.launched) {
      showToast(`Started ${res.agent || 'agent'} (${goal}) with secrets redacted.`)
    } else {
      await copyText(res.prompt)
      showToast(res.error || 'Brief copied to clipboard (secrets redacted).')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Agent handoff failed')
  }
}

function renderRail(): void {
  rail.innerHTML = ''

  const head = document.createElement('div')
  head.style.cssText =
    'padding:8px 10px;border-block-end:1px solid var(--as-border);display:flex;flex-direction:column;gap:6px;'

  const headTop = document.createElement('div')
  headTop.className = 'row'
  const title = document.createElement('strong')
  title.textContent = `Requests (${httpDoc.requests.length})`
  title.style.cssText = 'font-size:12px;white-space:nowrap;'
  const spacer = document.createElement('span')
  spacer.className = 'spacer'

  const addBtn = document.createElement('button')
  addBtn.type = 'button'
  addBtn.className = 'sm primary'
  addBtn.textContent = '+ New'
  addBtn.title = 'Add new request'
  addBtn.disabled = isReadOnly
  addBtn.addEventListener('click', () => {
    const next = createEmptyRequest(httpDoc.requests.length + 1)
    commitDoc({ ...httpDoc, requests: [...httpDoc.requests, next] })
    selectedReqIdx = httpDoc.requests.length - 1
    render()
  })
  headTop.append(title, spacer, addBtn)

  const headActions = document.createElement('div')
  headActions.className = 'row'
  const runAllBtn = document.createElement('button')
  runAllBtn.type = 'button'
  runAllBtn.className = runningAll ? 'sm danger' : 'sm'
  runAllBtn.style.flex = '1 1 0'
  runAllBtn.textContent = runningAll ? 'Stop Run' : 'Run All'
  runAllBtn.title = 'Run all requests in order (supports # @set variable chaining)'
  runAllBtn.disabled = sendingReqId !== null || httpDoc.requests.length === 0
  runAllBtn.addEventListener('click', () => void runAllRequests())

  const curlBtn = document.createElement('button')
  curlBtn.type = 'button'
  curlBtn.className = 'sm'
  curlBtn.style.flex = '1 1 0'
  curlBtn.textContent = 'Import cURL'
  curlBtn.title = 'Import from cURL command'
  curlBtn.disabled = isReadOnly
  curlBtn.addEventListener('click', () => {
    const ta = curlDialog.querySelector('#curl-input') as HTMLTextAreaElement
    ta.value = ''
    curlDialog.showModal()
  })
  headActions.append(runAllBtn, curlBtn)

  head.append(headTop, headActions)
  rail.append(head)

  const list = document.createElement('div')
  list.className = 'scroll'
  list.style.cssText = 'flex:1 1 auto;padding:6px;display:flex;flex-direction:column;gap:3px;'

  httpDoc.requests.forEach((req, idx) => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = `list-item${idx === selectedReqIdx ? ' active' : ''}`
    const m = document.createElement('span')
    m.className = `badge m-${req.method}`
    m.textContent = req.method
    const label = document.createElement('span')
    label.className = 'truncate'
    label.style.flex = '1 1 auto'
    label.textContent = req.name || req.url || `Request ${idx + 1}`
    item.append(m, label)
    const outcome = runResults.get(req.id)
    if (outcome) {
      const dot = document.createElement('span')
      dot.className = `rail-dot ${outcome.ok ? 'ok' : 'err'}`
      dot.title = `${outcome.status || 'ERR'} (${outcome.totalMs}ms)`
      item.append(dot)
    }
    item.addEventListener('click', () => {
      if (runningAll) return
      selectedReqIdx = idx
      restoreMatchingResponse()
      render()
    })
    list.append(item)
  })
  rail.append(list)

  // File @Variables section
  const varBar = document.createElement('div')
  varBar.style.cssText = 'border-block-start:1px solid var(--as-border);padding:6px 8px;'
  const toggleBtn = document.createElement('button')
  toggleBtn.type = 'button'
  toggleBtn.className = 'ghost sm'
  toggleBtn.style.cssText = 'inline-size:100%;justify-content:space-between;'
  toggleBtn.textContent = `${showVars ? '▾' : '▸'} File @vars (${httpDoc.variables.length})`
  toggleBtn.addEventListener('click', () => {
    showVars = !showVars
    renderRail()
  })
  varBar.append(toggleBtn)

  if (showVars) {
    const box = document.createElement('div')
    box.style.cssText = 'display:flex;flex-direction:column;gap:4px;margin-block-start:6px;max-block-size:150px;overflow:auto;'
    httpDoc.variables.forEach((v, i) => {
      const r = document.createElement('div')
      r.className = 'row'
      const k = document.createElement('input')
      k.type = 'text'
      k.value = v.key
      k.placeholder = 'varName'
      k.disabled = isReadOnly
      k.style.flex = '1 1 0'
      k.addEventListener('input', () => {
        const nextVars = httpDoc.variables.map((item, j) =>
          j === i ? { ...item, key: k.value } : item
        )
        commitDoc({ ...httpDoc, variables: nextVars }, true, 450)
        updateUrlPreview()
      })
      const val = document.createElement('input')
      val.type = 'text'
      val.value = v.value
      val.placeholder = 'value'
      val.disabled = isReadOnly
      val.style.flex = '1.3 1 0'
      val.addEventListener('input', () => {
        const nextVars = httpDoc.variables.map((item, j) =>
          j === i ? { ...item, value: val.value } : item
        )
        commitDoc({ ...httpDoc, variables: nextVars }, true, 450)
        updateUrlPreview()
      })
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'ghost sm'
      del.textContent = '×'
      del.disabled = isReadOnly
      del.addEventListener('click', () => {
        commitDoc({ ...httpDoc, variables: httpDoc.variables.filter((_, j) => j !== i) })
        renderRail()
        updateUrlPreview()
      })
      r.append(k, val, del)
      box.append(r)
    })
    const addVar = document.createElement('button')
    addVar.type = 'button'
    addVar.className = 'sm'
    addVar.textContent = '+ @var'
    addVar.disabled = isReadOnly
    addVar.addEventListener('click', () => {
      commitDoc({
        ...httpDoc,
        variables: [...httpDoc.variables, { key: 'baseUrl', value: 'http://localhost:3000', enabled: true }]
      })
      renderRail()
    })
    box.append(addVar)
    varBar.append(box)
  }
  rail.append(varBar)
}

function renderTopBar(): void {
  topBar.textContent = ''
  const req = activeRequest()

  // Row 1: Request Name, Env selector, Undo/Redo, Code, Duplicate, Delete
  const row1 = document.createElement('div')
  row1.className = 'row wrap'

  const nameInput = document.createElement('input')
  nameInput.type = 'text'
  nameInput.value = req.name
  nameInput.placeholder = 'Request title'
  nameInput.disabled = isReadOnly || runningAll
  nameInput.style.cssText = 'flex:1 1 160px;font-weight:600;border-color:transparent;padding-inline:4px;'
  nameInput.addEventListener('input', () => {
    updateActiveRequest((r) => ({ ...r, name: nameInput.value }), false, 450)
    renderRail()
  })

  const envSel = document.createElement('select')
  envSel.setAttribute('aria-label', 'Active environment')
  envSel.title = 'Worktree environment (.env / http-client.env.json / custom)'
  envSelEl = envSel
  envSel.addEventListener('change', async () => {
    try {
      await orca.plugin.request('env.select', { name: envSel.value })
      if (workspace) workspace = { ...workspace, activeEnv: envSel.value }
      updateUrlPreview()
      showToast(`Environment switched to ${envSel.value}`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to switch environment')
    }
  })

  const copyCurlBtn = document.createElement('button')
  copyCurlBtn.type = 'button'
  copyCurlBtn.className = 'sm'
  copyCurlBtn.textContent = 'Code'
  copyCurlBtn.title = 'Generate cURL, fetch, Axios, Python, Go, or PowerShell snippet'
  copyCurlBtn.addEventListener('click', () => openCodegenDialog())

  const dupBtn = document.createElement('button')
  dupBtn.type = 'button'
  dupBtn.className = 'sm ghost'
  dupBtn.textContent = 'Duplicate'
  dupBtn.disabled = isReadOnly || runningAll
  dupBtn.addEventListener('click', () => {
    const liveReq = activeRequest()
    const copy: HttpRequestBlock = {
      ...structuredClone(liveReq),
      id: `${liveReq.id}-copy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      name: `${liveReq.name} (copy)`
    }
    const next = [...httpDoc.requests]
    next.splice(selectedReqIdx + 1, 0, copy)
    commitDoc({ ...httpDoc, requests: next })
    selectedReqIdx += 1
    render()
  })

  const delBtn = document.createElement('button')
  delBtn.type = 'button'
  delBtn.className = 'sm danger'
  delBtn.textContent = 'Delete'
  delBtn.disabled = isReadOnly || runningAll || httpDoc.requests.length <= 1
  delBtn.addEventListener('click', () => {
    if (httpDoc.requests.length <= 1) return
    const removed = activeRequest()
    responseByReqId.delete(removed.id)
    benchmarkByReqId.delete(removed.id)
    runResults.delete(removed.id)
    gqlSchemaByReqId.delete(removed.id)
    gqlVarsDraftByReqId.delete(removed.id)
    const next = httpDoc.requests.filter((_, i) => i !== selectedReqIdx)
    selectedReqIdx = Math.max(0, selectedReqIdx - 1)
    commitDoc({ ...httpDoc, requests: next })
    restoreMatchingResponse()
    render()
  })

  const undoBtn = document.createElement('button')
  undoBtn.type = 'button'
  undoBtn.className = 'sm ghost'
  undoBtn.textContent = '↶'
  undoBtn.title = 'Undo (Ctrl/Cmd + Z)'
  undoBtnEl = undoBtn
  undoBtn.addEventListener('click', () => {
    if (isReadOnly) return
    const prevId = activeRequest().id
    const prev = undoStack.undo()
    if (prev) {
      commitDoc(prev, false)
      normalizeDocAndSelection(prevId)
      render()
    }
  })

  const redoBtn = document.createElement('button')
  redoBtn.type = 'button'
  redoBtn.className = 'sm ghost'
  redoBtn.textContent = '↷'
  redoBtn.title = 'Redo (Ctrl/Cmd + Shift + Z)'
  redoBtnEl = redoBtn
  redoBtn.addEventListener('click', () => {
    if (isReadOnly) return
    const prevId = activeRequest().id
    const next = undoStack.redo()
    if (next) {
      commitDoc(next, false)
      normalizeDocAndSelection(prevId)
      render()
    }
  })

  row1.append(nameInput, envSel, undoBtn, redoBtn, copyCurlBtn, dupBtn, delBtn)

  // Row 2: Method + URL + Send button
  const row2 = document.createElement('div')
  row2.className = 'row'

  const methodSel = document.createElement('select')
  methodSel.setAttribute('aria-label', 'HTTP Method')
  methodSel.className = 'mono'
  methodSel.style.fontWeight = '700'
  methodSel.disabled = isReadOnly || runningAll
  for (const m of METHODS) {
    const opt = document.createElement('option')
    opt.value = m
    opt.textContent = m
    opt.selected = m === req.method
    methodSel.append(opt)
  }
  methodSel.addEventListener('change', () => {
    updateActiveRequest((r) => ({ ...r, method: methodSel.value as HttpMethod }))
    renderRail()
  })

  const urlInput = document.createElement('input')
  urlInput.type = 'text'
  urlInput.className = 'mono'
  urlInput.value = req.url
  urlInput.placeholder = 'https://api.example.com/v1/items or {{baseUrl}}/health'
  urlInput.disabled = isReadOnly || runningAll
  urlInput.style.flex = '1 1 auto'
  urlInput.addEventListener('input', () => {
    updateActiveRequest((r) => ({ ...r, url: urlInput.value }), false, 450)
    updateUrlPreview()
    if (introspectBtnEl) {
      introspectBtnEl.disabled =
        (introspectingReqId !== null && introspectingReqId !== activeRequest().id) ||
        (!urlInput.value.trim() && introspectingReqId === null)
    }
    if (!activeRequest().name.trim()) renderRail()
    if (reqTab === 'params') renderRequestPane()
  })

  const sendBtn = document.createElement('button')
  sendBtn.type = 'button'
  sendBtnEl = sendBtn
  sendBtn.addEventListener('click', () => void sendCurrentRequest())

  row2.append(methodSel, urlInput, sendBtn)

  const previewEl = document.createElement('div')
  previewEl.className = 'url-preview'
  urlPreviewEl = previewEl

  topBar.append(row1, row2, previewEl)
  syncEnvDropdown()
  syncHistoryButtons()
  syncSendButton()
  updateUrlPreview()
}

function renderRequestPane(): void {
  reqPane.innerHTML = ''
  const req = activeRequest()
  const parsedQuery = parseQueryParams(req.url)

  const hasBodyContent =
    Boolean(req.body.trim()) ||
    Boolean(
      (req.bodyKind === 'form' || req.bodyKind === 'multipart') &&
        req.formFields?.some((f) => f.enabled && f.key.trim())
    )
  const tabs: { id: ReqTab; label: string }[] = [
    { id: 'params', label: `Params (${parsedQuery.params.length})` },
    { id: 'headers', label: `Headers (${req.headers.filter((h) => h.enabled).length})` },
    { id: 'auth', label: `Auth${req.auth.type !== 'none' ? ` · ${req.auth.type}` : ''}` },
    { id: 'body', label: `Body${hasBodyContent ? ' •' : ''}` },
    {
      id: 'tests',
      label: `Tests (${req.expects.length + (req.captures?.length || 0)})`
    }
  ]

  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'Request sections')
  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === reqTab))
    btn.textContent = t.label
    btn.addEventListener('click', () => {
      reqTab = t.id
      renderRequestPane()
    })
    tablist.append(btn)
  }
  enableTablistKeyboard(tablist)
  reqPane.append(tablist)

  const content = document.createElement('div')
  content.className = 'scroll'
  content.setAttribute('role', 'tabpanel')
  content.style.cssText = 'flex:1 1 auto;padding:10px;display:flex;flex-direction:column;gap:8px;'

  if (reqTab === 'params') {
    const { baseUrl, params, hash } = parsedQuery
    const grid = document.createElement('div')
    grid.className = 'kv-table'
    params.forEach((p, idx) => {
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = p.enabled
      cb.disabled = isReadOnly
      const k = document.createElement('input')
      k.type = 'text'
      k.value = p.key
      k.placeholder = 'key'
      k.disabled = isReadOnly
      const v = document.createElement('input')
      v.type = 'text'
      v.value = p.value
      v.placeholder = 'value'
      v.disabled = isReadOnly
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'ghost sm'
      del.textContent = '×'
      del.disabled = isReadOnly

      const syncParams = (nextParams = params, coalesce = 450) => {
        const nextUrl = buildUrlWithParams(baseUrl, nextParams, hash)
        updateActiveRequest((r) => ({ ...r, url: nextUrl }), false, coalesce)
        renderTopBar()
      }
      cb.addEventListener('change', () => {
        p.enabled = cb.checked
        syncParams(params, 0)
      })
      k.addEventListener('input', () => {
        p.key = k.value
        syncParams(params, 450)
      })
      v.addEventListener('input', () => {
        p.value = v.value
        syncParams(params, 450)
      })
      del.addEventListener('click', () => {
        syncParams(
          params.filter((_, j) => j !== idx),
          0
        )
        renderRequestPane()
      })
      grid.append(cb, k, v, del)
    })
    content.append(grid)

    const add = document.createElement('button')
    add.type = 'button'
    add.className = 'sm'
    add.style.alignSelf = 'flex-start'
    add.textContent = '+ Add Param'
    add.disabled = isReadOnly
    add.addEventListener('click', () => {
      const nextUrl = buildUrlWithParams(
        baseUrl,
        [...params, { key: 'param', value: '', enabled: true }],
        hash
      )
      updateActiveRequest((r) => ({ ...r, url: nextUrl }), true)
    })
    content.append(add)
  } else if (reqTab === 'headers') {
    const grid = document.createElement('div')
    grid.className = 'kv-table'
    req.headers.forEach((h, idx) => {
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = h.enabled
      cb.disabled = isReadOnly
      const k = document.createElement('input')
      k.type = 'text'
      k.value = h.key
      k.placeholder = 'Header-Name'
      k.disabled = isReadOnly
      const v = document.createElement('input')
      v.type = 'text'
      v.value = h.value
      v.placeholder = 'value or {{ENV_VAR}}'
      v.disabled = isReadOnly
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'ghost sm'
      del.textContent = '×'
      del.disabled = isReadOnly

      cb.addEventListener('change', () =>
        updateActiveRequest((r) => ({
          ...r,
          headers: r.headers.map((x, j) => (j === idx ? { ...x, enabled: cb.checked } : x))
        }))
      )
      k.addEventListener('input', () =>
        updateActiveRequest((r) => ({
          ...r,
          headers: r.headers.map((x, j) => (j === idx ? { ...x, key: k.value } : x))
        }))
      )
      v.addEventListener('input', () =>
        updateActiveRequest((r) => ({
          ...r,
          headers: r.headers.map((x, j) => (j === idx ? { ...x, value: v.value } : x))
        }))
      )
      del.addEventListener('click', () => {
        updateActiveRequest((r) => ({
          ...r,
          headers: r.headers.filter((_, j) => j !== idx)
        }))
        renderRequestPane()
      })
      grid.append(cb, k, v, del)
    })
    content.append(grid)

    const actions = document.createElement('div')
    actions.className = 'row wrap'
    const add = document.createElement('button')
    add.type = 'button'
    add.className = 'sm'
    add.textContent = '+ Add Header'
    add.disabled = isReadOnly
    add.addEventListener('click', () => {
      updateActiveRequest((r) => ({
        ...r,
        headers: [...r.headers, { key: '', value: '', enabled: true }]
      }))
      renderRequestPane()
    })
    const jsonPreset = document.createElement('button')
    jsonPreset.type = 'button'
    jsonPreset.className = 'sm ghost'
    jsonPreset.textContent = '+ JSON Content-Type'
    jsonPreset.disabled = isReadOnly
    jsonPreset.addEventListener('click', () => {
      updateActiveRequest((r) => ({
        ...r,
        headers: [
          ...r.headers.filter((x) => x.key.toLowerCase() !== 'content-type'),
          { key: 'Content-Type', value: 'application/json', enabled: true }
        ]
      }))
      renderRequestPane()
    })
    actions.append(add, jsonPreset)
    content.append(actions)
  } else if (reqTab === 'auth') {
    const typeRow = document.createElement('div')
    typeRow.className = 'row'
    const lbl = document.createElement('label')
    lbl.textContent = 'Auth Type:'
    const sel = document.createElement('select')
    sel.disabled = isReadOnly
    for (const [val, text] of [
      ['none', 'No Auth'],
      ['bearer', 'Bearer Token'],
      ['basic', 'Basic Auth'],
      ['apikey', 'API Key']
    ]) {
      const opt = document.createElement('option')
      opt.value = val
      opt.textContent = text
      opt.selected = req.auth.type === val
      sel.append(opt)
    }
    sel.addEventListener('change', () => {
      const t = sel.value
      const nextAuth =
        t === 'bearer'
          ? { type: 'bearer' as const, token: '{{API_TOKEN}}' }
          : t === 'basic'
            ? { type: 'basic' as const, username: '', password: '' }
            : t === 'apikey'
              ? { type: 'apikey' as const, key: 'X-API-Key', value: '{{API_KEY}}', in: 'header' as const }
              : { type: 'none' as const }
      updateActiveRequest((r) => ({ ...r, auth: nextAuth }))
      renderRequestPane()
    })
    typeRow.append(lbl, sel)
    content.append(typeRow)

    if (req.auth.type === 'bearer') {
      const inp = document.createElement('input')
      inp.type = 'text'
      inp.className = 'mono'
      inp.value = req.auth.token
      inp.placeholder = '{{API_TOKEN}} (stored in encrypted Secrets or .env)'
      inp.disabled = isReadOnly
      inp.addEventListener('input', () =>
        updateActiveRequest((r) => ({ ...r, auth: { type: 'bearer', token: inp.value } }))
      )
      content.append(inp)
    } else if (req.auth.type === 'basic') {
      const u = document.createElement('input')
      u.type = 'text'
      u.value = req.auth.username
      u.placeholder = 'Username'
      u.disabled = isReadOnly
      const p = document.createElement('input')
      p.type = 'text'
      p.value = req.auth.password
      p.placeholder = 'Password or {{PASSWORD}}'
      p.disabled = isReadOnly
      const sync = () =>
        updateActiveRequest((r) => ({
          ...r,
          auth: { type: 'basic', username: u.value, password: p.value }
        }))
      u.addEventListener('input', sync)
      p.addEventListener('input', sync)
      content.append(u, p)
    } else if (req.auth.type === 'apikey') {
      const k = document.createElement('input')
      k.type = 'text'
      k.value = req.auth.key
      k.placeholder = 'X-API-Key'
      k.disabled = isReadOnly
      const v = document.createElement('input')
      v.type = 'text'
      v.value = req.auth.value
      v.placeholder = '{{API_KEY}}'
      v.disabled = isReadOnly
      const loc = document.createElement('select')
      loc.disabled = isReadOnly
      for (const [val, txt] of [
        ['header', 'Send in Header'],
        ['query', 'Send in Query Param']
      ]) {
        const opt = document.createElement('option')
        opt.value = val
        opt.textContent = txt
        opt.selected = req.auth.in === val
        loc.append(opt)
      }
      const sync = () =>
        updateActiveRequest((r) => ({
          ...r,
          auth: {
            type: 'apikey',
            key: k.value,
            value: v.value,
            in: loc.value === 'query' ? 'query' : 'header'
          }
        }))
      k.addEventListener('input', sync)
      v.addEventListener('input', sync)
      loc.addEventListener('change', sync)
      content.append(k, v, loc)
    }
    const hint = document.createElement('p')
    hint.className = 'muted'
    hint.style.margin = '4px 0 0'
    hint.textContent =
      'Tip: Store real tokens as {{SECRET_KEY}} in API Studio sidebar -> Env & Secrets. Authorization and API keys are automatically redacted from History and Agent handoffs.'
    content.append(hint)
  } else if (reqTab === 'body') {
    const activeKind: BodyKind = req.bodyKind || 'raw'
    introspectBtnEl = null
    const tools = document.createElement('div')
    tools.className = 'row wrap'

    for (const [mode, label] of [
      ['raw', 'Raw / JSON'],
      ['form', 'Form'],
      ['multipart', 'Multipart'],
      ['graphql', 'GraphQL']
    ] as [BodyKind, string][]) {
      const mBtn = document.createElement('button')
      mBtn.type = 'button'
      mBtn.className = `sm${activeKind === mode ? ' primary' : ''}`
      mBtn.textContent = label
      mBtn.disabled = isReadOnly
      mBtn.addEventListener('click', () => {
        if (isReadOnly) return
        updateActiveRequest((r) => {
          const prevKind = r.bodyKind || 'raw'
          let nextHeaders = [...r.headers]
          let nextBody = r.body
          let nextFields = r.formFields

          if (mode === 'raw') {
            // Strip stale form/multipart Content-Type so reloading never forces back to Form/Multipart
            nextHeaders = nextHeaders.filter((h) => {
              if (h.key.trim().toLowerCase() !== 'content-type') return true
              const low = h.value.toLowerCase()
              return (
                !low.includes('application/x-www-form-urlencoded') &&
                !low.includes('multipart/form-data')
              )
            })
            if (prevKind === 'form' && !nextBody.trim() && nextFields?.length) {
              nextBody = nextFields
                .filter((f) => f.enabled && f.key.trim())
                .map((f) => `${encodeURIComponent(f.key.trim())}=${encodeURIComponent(f.value)}`)
                .join('&')
            }
          } else if (mode === 'form') {
            nextHeaders = [
              ...nextHeaders.filter((h) => h.key.trim().toLowerCase() !== 'content-type'),
              { key: 'Content-Type', value: 'application/x-www-form-urlencoded', enabled: true }
            ]
            if (!nextFields || nextFields.length === 0) {
              nextFields = [{ key: '', value: '', kind: 'text' as const, enabled: true }]
            }
          } else if (mode === 'multipart') {
            nextHeaders = nextHeaders.filter(
              (h) => h.key.trim().toLowerCase() !== 'content-type'
            )
            if (!nextFields || nextFields.length === 0) {
              nextFields = [{ key: '', value: '', kind: 'text' as const, enabled: true }]
            }
          } else if (mode === 'graphql') {
            nextHeaders = [
              ...nextHeaders.filter((h) => h.key.trim().toLowerCase() !== 'content-type'),
              { key: 'Content-Type', value: 'application/json', enabled: true }
            ]
          }

          return {
            ...r,
            bodyKind: mode,
            headers: nextHeaders,
            body: nextBody,
            ...(nextFields ? { formFields: nextFields } : {}),
            ...(mode === 'graphql' && r.method === 'GET' ? { method: 'POST' as HttpMethod } : {})
          }
        })
        renderTopBar()
        renderRail()
        renderRequestPane()
      })
      tools.append(mBtn)
    }

    if (activeKind === 'raw') {
      const ta = document.createElement('textarea')
      ta.className = 'code'
      ta.rows = 12
      ta.style.flex = '1 1 auto'
      ta.value = req.body
      ta.disabled = isReadOnly
      ta.placeholder = '{\n  "example": "{{$isoTimestamp}}"\n}'
      ta.addEventListener('input', () => {
        updateActiveRequest((r) => ({ ...r, body: ta.value }), false, 450)
      })

      const fmtBtn = document.createElement('button')
      fmtBtn.type = 'button'
      fmtBtn.className = 'sm'
      fmtBtn.textContent = 'Format JSON'
      fmtBtn.disabled = isReadOnly
      fmtBtn.addEventListener('click', () => {
        const res = tryFormatJson(ta.value)
        if (!res.isJson) {
          showToast('Body is not valid JSON.')
          return
        }
        ta.value = res.formatted
        updateActiveRequest((r) => ({ ...r, body: res.formatted }))
      })
      tools.append(fmtBtn)
      content.append(tools, ta)
    } else if (activeKind === 'form' || activeKind === 'multipart') {
      content.append(tools)
      const initialFields =
        req.formFields && req.formFields.length > 0
          ? req.formFields
          : [{ key: '', value: '', kind: 'text' as const, enabled: true }]
      const note = document.createElement('p')
      note.className = 'muted'
      note.style.margin = '0'
      note.textContent =
        activeKind === 'multipart'
          ? 'Multipart form-data: choose File and enter a workspace-relative path (e.g. ./sample.png) to upload.'
          : 'Encoded as application/x-www-form-urlencoded automatically.'
      content.append(note)

      initialFields.forEach((f, idx) => {
        const r = document.createElement('div')
        r.className = 'row'
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = f.enabled
        cb.disabled = isReadOnly
        const k = document.createElement('input')
        k.type = 'text'
        k.className = 'mono'
        k.style.flex = '1 1 0'
        k.value = f.key
        k.placeholder = 'field'
        k.disabled = isReadOnly

        let kindSel: HTMLSelectElement | null = null
        if (activeKind === 'multipart') {
          kindSel = document.createElement('select')
          kindSel.disabled = isReadOnly
          for (const [val, txt] of [
            ['text', 'Text'],
            ['file', 'File']
          ]) {
            const opt = document.createElement('option')
            opt.value = val
            opt.textContent = txt
            opt.selected = f.kind === val
            kindSel.append(opt)
          }
        }

        const v = document.createElement('input')
        v.type = 'text'
        v.className = 'mono'
        v.style.flex = '1.4 1 0'
        v.value = f.value
        v.placeholder = f.kind === 'file' ? './path/to/file.png' : 'value or {{VAR}}'
        v.disabled = isReadOnly

        const del = document.createElement('button')
        del.type = 'button'
        del.className = 'ghost sm'
        del.textContent = '×'
        del.disabled = isReadOnly

        const sync = (coalesce = 450) => {
          updateActiveRequest(
            (reqItem) => {
              const liveFields =
                reqItem.formFields && reqItem.formFields.length > 0
                  ? reqItem.formFields
                  : [{ key: '', value: '', kind: 'text' as const, enabled: true }]
              const next = liveFields.map((item, j) =>
                j === idx
                  ? {
                      key: k.value,
                      value: v.value,
                      kind: (kindSel ? (kindSel.value === 'file' ? 'file' : 'text') : item.kind) as
                        | 'text'
                        | 'file',
                      enabled: cb.checked
                    }
                  : item
              )
              return { ...reqItem, formFields: next }
            },
            false,
            coalesce
          )
        }
        cb.addEventListener('change', () => sync(0))
        k.addEventListener('input', () => sync(450))
        v.addEventListener('input', () => sync(450))
        kindSel?.addEventListener('change', () => {
          sync(0)
          renderRequestPane()
        })
        del.addEventListener('click', () => {
          updateActiveRequest((reqItem) => {
            const liveFields = reqItem.formFields || []
            return {
              ...reqItem,
              formFields: liveFields.filter((_, j) => j !== idx)
            }
          })
          renderRequestPane()
        })

        r.append(cb, k)
        if (kindSel) r.append(kindSel)
        r.append(v, del)
        content.append(r)
      })

      const addField = document.createElement('button')
      addField.type = 'button'
      addField.className = 'sm'
      addField.style.alignSelf = 'flex-start'
      addField.textContent = '+ Add Field'
      addField.disabled = isReadOnly
      addField.addEventListener('click', () => {
        updateActiveRequest((reqItem) => {
          const liveFields =
            reqItem.formFields && reqItem.formFields.length > 0
              ? reqItem.formFields
              : [{ key: '', value: '', kind: 'text' as const, enabled: true }]
          return {
            ...reqItem,
            formFields: [...liveFields, { key: '', value: '', kind: 'text', enabled: true }]
          }
        })
        renderRequestPane()
      })
      content.append(addField)
    } else {
      const isIntroHere = introspectingReqId === req.id
      const introspectBtn = document.createElement('button')
      introspectBtn.type = 'button'
      introspectBtn.className = isIntroHere ? 'sm danger' : 'sm'
      introspectBtn.textContent = isIntroHere ? 'Cancel Introspect' : 'Introspect Schema'
      introspectBtn.disabled =
        (introspectingReqId !== null && !isIntroHere) || (!req.url.trim() && !isIntroHere)
      introspectBtnEl = introspectBtn
      introspectBtn.addEventListener('click', async () => {
        const liveReq = activeRequest()
        if (introspectingReqId === liveReq.id) {
          introspectAbort?.abort()
          return
        }
        if (introspectingReqId !== null || !liveReq.url.trim()) return
        const myGen = ++introspectGen
        const targetReqId = liveReq.id
        introspectingReqId = targetReqId
        introspectAbort = new AbortController()
        renderRequestPane()
        try {
          const rawHdrs: Record<string, string> = {}
          for (const h of liveReq.headers) {
            if (h.enabled && h.key.trim()) rawHdrs[h.key.trim()] = h.value
          }
          const loaded = await orca.plugin.request(
            'graphql.introspect',
            {
              url: liveReq.url,
              headers: rawHdrs,
              auth: liveReq.auth,
              ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {}),
              fileVariables: fileVarsMap()
            },
            { signal: introspectAbort.signal }
          )
          if (myGen !== introspectGen) return
          gqlSchemaByReqId.set(targetReqId, loaded)
          showToast(
            `Loaded schema: ${loaded.queries.length} queries, ${loaded.mutations.length} mutations`
          )
        } catch (err) {
          if (myGen !== introspectGen) return
          showToast(err instanceof Error ? err.message : 'Introspection failed')
        } finally {
          if (myGen === introspectGen) {
            introspectingReqId = null
            introspectAbort = null
            if (activeRequest().id === targetReqId && reqTab === 'body') {
              renderRequestPane()
            }
          }
        }
      })
      tools.append(introspectBtn)
      content.append(tools)

      const parsedGql = parseGraphqlBody(req.body)
      const qTa = document.createElement('textarea')
      qTa.className = 'code'
      qTa.rows = 8
      qTa.style.flex = '1 1 auto'
      qTa.value = parsedGql.query
      qTa.disabled = isReadOnly
      qTa.placeholder = 'query {\n  viewer {\n    id\n    name\n  }\n}'

      const vLbl = document.createElement('label')
      vLbl.className = 'muted'
      vLbl.style.fontSize = '11.5px'
      vLbl.textContent = 'GraphQL Variables (JSON)'
      const vTa = document.createElement('textarea')
      vTa.className = 'code'
      vTa.rows = 3
      vTa.value = gqlVarsDraftByReqId.get(req.id) ?? parsedGql.variables
      vTa.disabled = isReadOnly
      vTa.placeholder = '{\n  "id": "1"\n}'

      const syncGql = (coalesce = 450) => {
        const reqId = activeRequest().id
        gqlVarsDraftByReqId.set(reqId, vTa.value)
        updateActiveRequest(
          (r) => {
            const hasEnabledJsonCt = r.headers.some(
              (h) =>
                h.enabled &&
                h.key.trim().toLowerCase() === 'content-type' &&
                h.value.toLowerCase().includes('json')
            )
            return {
              ...r,
              headers: hasEnabledJsonCt
                ? r.headers
                : [
                    ...r.headers.filter((h) => h.key.trim().toLowerCase() !== 'content-type'),
                    { key: 'Content-Type', value: 'application/json', enabled: true }
                  ],
              body: serializeGraphqlBody(qTa.value, vTa.value, parsedGql.operationName)
            }
          },
          false,
          coalesce
        )
      }
      qTa.addEventListener('input', () => syncGql(450))
      vTa.addEventListener('input', () => syncGql(450))
      content.append(qTa, vLbl, vTa)

      const gqlSchema = gqlSchemaByReqId.get(req.id)
      if (gqlSchema) {
        const sCard = document.createElement('div')
        sCard.className = 'card'
        sCard.style.cssText =
          'display:flex;flex-direction:column;gap:5px;max-block-size:170px;overflow:auto;'
        const sHead = document.createElement('strong')
        sHead.style.fontSize = '12px'
        sHead.textContent = `Schema Explorer (${gqlSchema.queries.length} queries, ${gqlSchema.mutations.length} mutations)`
        sCard.append(sHead)

        const SCALAR_SET = new Set(['String', 'Int', 'Float', 'Boolean', 'ID'])
        const renderOps = (kind: 'query' | 'mutation', ops: typeof gqlSchema.queries) => {
          for (const f of ops.slice(0, 25)) {
            const b = document.createElement('button')
            b.type = 'button'
            b.className = 'list-item sm'
            b.disabled = isReadOnly
            const argsStr = f.args.map((a) => `${a.name}: ${a.type}`).join(', ')
            const kindBadge = document.createElement('span')
            kindBadge.className = `badge ${kind === 'query' ? 'm-GET' : 'm-POST'}`
            kindBadge.textContent = kind === 'query' ? 'Q' : 'M'
            const nameSpan = document.createElement('span')
            nameSpan.className = 'mono truncate'
            nameSpan.style.flex = '1 1 auto'
            nameSpan.textContent = argsStr ? `${f.name}(${argsStr})` : f.name
            const retSpan = document.createElement('span')
            retSpan.className = 'mono muted'
            retSpan.textContent = f.returnType
            b.append(kindBadge, nameSpan, retSpan)

            b.addEventListener('click', () => {
              if (isReadOnly) return
              const callArgs = f.args.length
                ? `(${f.args.map((a) => `${a.name}: $${a.name}`).join(', ')})`
                : ''
              const opDef = f.args.length
                ? `(${f.args.map((a) => `$${a.name}: ${a.type}`).join(', ')})`
                : ''
              const baseRet = f.returnType.replace(/[[\]!]/g, '').trim()
              const retTypeDef = gqlSchema.types.find((t) => t.name === baseRet)
              const needsSel =
                baseRet &&
                !SCALAR_SET.has(baseRet) &&
                retTypeDef?.kind !== 'ENUM' &&
                retTypeDef?.kind !== 'SCALAR'
              const sel = needsSel
                ? ` {\n    ${
                    retTypeDef && retTypeDef.fields.length > 0
                      ? retTypeDef.fields
                          .slice(0, 4)
                          .map((x) => x.split(':')[0].trim())
                          .join('\n    ')
                      : '__typename'
                  }\n  }`
                : ''
              qTa.value = `${kind} ${f.name}${opDef} {\n  ${f.name}${callArgs}${sel}\n}`
              syncGql(0)
            })
            sCard.append(b)
          }
        }
        renderOps('query', gqlSchema.queries)
        renderOps('mutation', gqlSchema.mutations)
        content.append(sCard)
      }
    }
  } else if (reqTab === 'tests') {
    const note = document.createElement('p')
    note.className = 'muted'
    note.style.margin = '0'
    note.textContent =
      'Inline # @expect assertions saved inside the .http file. Examples: "status 200", "time < 500", "json $.ok == true", "header content-type contains json".'
    content.append(note)

    req.expects.forEach((exp, idx) => {
      const r = document.createElement('div')
      r.className = 'row'
      const inp = document.createElement('input')
      inp.type = 'text'
      inp.className = 'mono'
      inp.style.flex = '1 1 auto'
      inp.value = exp.raw
      inp.disabled = isReadOnly
      inp.addEventListener('input', () => {
        updateActiveRequest((item) => ({
          ...item,
          expects: item.expects.map((x, j) => (j === idx ? parseExpectRule(inp.value) : x))
        }))
      })
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'ghost sm'
      del.textContent = '×'
      del.disabled = isReadOnly
      del.addEventListener('click', () => {
        updateActiveRequest((item) => ({
          ...item,
          expects: item.expects.filter((_, j) => j !== idx)
        }))
        renderRequestPane()
      })
      r.append(inp, del)
      content.append(r)
    })

    const presets = document.createElement('div')
    presets.className = 'row wrap'
    for (const sample of ['status 200', 'time < 500', 'header content-type contains json', 'json $.ok == true']) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'sm'
      b.textContent = `+ ${sample}`
      b.disabled = isReadOnly
      b.addEventListener('click', () => {
        updateActiveRequest((item) => ({
          ...item,
          expects: [...item.expects, parseExpectRule(sample)]
        }))
        renderRequestPane()
      })
      presets.append(b)
    }
    content.append(presets)

    // Variable Captures (# @set varName = $.path) for chaining requests!
    const capTitle = document.createElement('strong')
    capTitle.style.cssText = 'font-size:12px;margin-block-start:10px;'
    capTitle.textContent = `Variable Captures (# @set — piped to next requests)`
    content.append(capTitle)

    const captures = req.captures || []
    captures.forEach((cap, idx) => {
      const r = document.createElement('div')
      r.className = 'row'
      const vInp = document.createElement('input')
      vInp.type = 'text'
      vInp.className = 'mono'
      vInp.style.flex = '1 1 0'
      vInp.value = cap.varName
      vInp.placeholder = 'authToken'
      vInp.disabled = isReadOnly
      const pInp = document.createElement('input')
      pInp.type = 'text'
      pInp.className = 'mono'
      pInp.style.flex = '1.4 1 0'
      pInp.value = cap.jsonPath
      pInp.placeholder = '$.access_token'
      pInp.disabled = isReadOnly
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'ghost sm'
      del.textContent = '×'
      del.disabled = isReadOnly
      const syncCap = () =>
        updateActiveRequest((item) => ({
          ...item,
          captures: (item.captures || []).map((c, j) =>
            j === idx
              ? {
                  raw: `${vInp.value.trim()} = ${pInp.value.trim()}`,
                  varName: vInp.value.trim(),
                  jsonPath: pInp.value.trim()
                }
              : c
          )
        }))
      vInp.addEventListener('input', syncCap)
      pInp.addEventListener('input', syncCap)
      del.addEventListener('click', () => {
        updateActiveRequest((item) => ({
          ...item,
          captures: (item.captures || []).filter((_, j) => j !== idx)
        }))
        renderRequestPane()
      })
      r.append(vInp, pInp, del)
      content.append(r)
    })

    const addCap = document.createElement('button')
    addCap.type = 'button'
    addCap.className = 'sm'
    addCap.style.alignSelf = 'flex-start'
    addCap.textContent = '+ Add # @set Capture'
    addCap.disabled = isReadOnly
    addCap.addEventListener('click', () => {
      updateActiveRequest((item) => ({
        ...item,
        captures: [
          ...(item.captures || []),
          { raw: 'token = $.token', varName: 'token', jsonPath: '$.token' }
        ]
      }))
      renderRequestPane()
    })
    content.append(addCap)

    const liveEntries = Object.entries(chainedVars)
    if (liveEntries.length > 0) {
      const liveCard = document.createElement('div')
      liveCard.className = 'card'
      liveCard.style.cssText = 'display:flex;flex-direction:column;gap:5px;'
      const lHead = document.createElement('div')
      lHead.className = 'row'
      const lTitle = document.createElement('strong')
      lTitle.style.cssText = 'font-size:11.5px;flex:1 1 auto;'
      lTitle.textContent = `Captured Runtime Vars (${liveEntries.length})`
      const clrVars = document.createElement('button')
      clrVars.type = 'button'
      clrVars.className = 'sm ghost'
      clrVars.textContent = 'Clear'
      clrVars.addEventListener('click', () => {
        chainedVars = {}
        updateUrlPreview()
        renderRequestPane()
      })
      lHead.append(lTitle, clrVars)
      const pre = document.createElement('pre')
      pre.className = 'code-view'
      pre.style.maxBlockSize = '90px'
      pre.textContent = liveEntries
        .map(([k, v]) => `{{${k}}} = ${/(token|secret|key|pass)/i.test(k) ? '••••••••' : v}`)
        .join('\n')
      liveCard.append(lHead, pre)
      content.append(liveCard)
    }
  }

  reqPane.append(content)
}

function renderResponsePane(): void {
  resPane.textContent = ''

  if (sendingReqId !== null && sendingReqId === activeRequest().id) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.textContent = 'Sending HTTP request… (click Cancel to abort)'
    resPane.append(empty)
    return
  }

  const curRun = activeRun()
  if (!curRun) {
    const empty = document.createElement('div')
    empty.className = 'empty-state'
    empty.innerHTML = `
      <strong>Ready to send</strong>
      <span>Press <kbd>Send</kbd> or <kbd>Ctrl/Cmd + Enter</kbd> to execute via Node (zero CORS limits).</span>
      <span>Switch Body to <code>GraphQL</code> for live schema introspection, or click <code>Run All</code> to chain <code># @set</code> variables.</span>
    `
    resPane.append(empty)
    return
  }

  const lastEntry = curRun.entry
  const r = curRun.response

  // Status + Timing + Agent Handoff header
  const metaBar = document.createElement('div')
  metaBar.style.cssText =
    'padding:8px 10px;border-block-end:1px solid var(--as-border);display:flex;flex-direction:column;gap:6px;'

  const line1 = document.createElement('div')
  line1.className = 'row wrap'
  const st = document.createElement('span')
  st.className = `badge ${statusClass(r.status)}`
  st.textContent = r.status ? `${r.status} ${r.statusText}` : 'ERROR'
  const tm = document.createElement('span')
  tm.className = 'mono muted'
  tm.textContent = `${r.timing.totalMs} ms`
  const sz = document.createElement('span')
  sz.className = 'mono muted'
  sz.textContent = formatBytes(r.sizeBytes)
  line1.append(st, tm, sz)

  if (r.assertions.length > 0) {
    const passed = r.assertions.filter((a) => a.passed).length
    const ab = document.createElement('span')
    ab.className = `badge ${passed === r.assertions.length ? 'st-2xx' : 'st-5xx'}`
    ab.textContent = `Tests ${passed}/${r.assertions.length}`
    line1.append(ab)
  }

  // Agent Handoff bar
  const line2 = document.createElement('div')
  line2.className = 'row wrap'
  const agentActions: { goal: AgentHandoffGoal; label: string }[] = [
    { goal: 'debug', label: 'Debug with Agent' },
    { goal: 'types', label: 'Gen TS + Zod' },
    { goal: 'tests', label: 'Write Tests' }
  ]
  for (const act of agentActions) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'sm'
    b.textContent = act.label
    b.title = 'Launch coding agent with secrets redacted'
    b.addEventListener('click', () => void handoffToAgent(act.goal))
    line2.append(b)
  }
  const copyBriefBtn = document.createElement('button')
  copyBriefBtn.type = 'button'
  copyBriefBtn.className = 'sm ghost'
  copyBriefBtn.textContent = 'Copy Brief'
  copyBriefBtn.addEventListener('click', async () => {
    if (!lastEntry) return
    const { prompt } = await orca.plugin.request('agent.buildBrief', {
      goal: r.status >= 400 || r.status === 0 ? 'debug' : 'explain',
      entry: lastEntry
    })
    await copyText(prompt)
    showToast('Secret-redacted Agent brief copied')
  })
  line2.append(copyBriefBtn)

  metaBar.append(line1, line2)
  resPane.append(metaBar)

  // Response tabs
  const reqKey = endpointContractKey(activeRequest().method, activeRequest().url)
  const pinnedGolden = goldens.find((g) => g.key === reqKey)
  const contractReport = pinnedGolden ? compareAgainstGolden(pinnedGolden, r) : null

  const tabs: { id: ResTab; label: string }[] = [
    { id: 'body', label: 'Body' },
    { id: 'headers', label: `Headers (${Object.keys(r.headers).length})` },
    { id: 'timing', label: 'Timing' },
    { id: 'tests', label: `Tests (${r.assertions.length})` },
    { id: 'diff', label: 'Diff' },
    {
      id: 'contract',
      label: contractReport
        ? contractReport.breakingCount > 0
          ? `Contract (${contractReport.breakingCount}!)`
          : 'Contract ✓'
        : 'Contract'
    },
    { id: 'benchmark', label: 'Benchmark' }
  ]
  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'Response views')
  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === resTab))
    btn.textContent = t.label
    btn.addEventListener('click', () => {
      resTab = t.id
      renderResponsePane()
    })
    tablist.append(btn)
  }
  enableTablistKeyboard(tablist)
  resPane.append(tablist)

  const content = document.createElement('div')
  content.className = 'scroll'
  content.setAttribute('role', 'tabpanel')
  content.style.cssText = 'flex:1 1 auto;padding:10px;display:flex;flex-direction:column;gap:8px;'

  if (r.error) {
    const errBox = document.createElement('div')
    errBox.className = 'card'
    errBox.style.borderColor = 'var(--as-err)'
    const errMsg = document.createElement('div')
    errMsg.style.fontWeight = '600'
    errMsg.textContent = `Request error: ${r.error}`
    errBox.append(errMsg)
    if (r.errorHint) {
      const hint = document.createElement('div')
      hint.className = 'muted'
      hint.style.marginBlockStart = '4px'
      hint.textContent = r.errorHint
      errBox.append(hint)
    }
    content.append(errBox)
  }

  if (resTab === 'body') {
    if (r.isBinary) {
      const binCard = document.createElement('div')
      binCard.className = 'card'
      binCard.style.cssText = 'display:flex;flex-direction:column;gap:8px;align-items:flex-start;'
      const bMeta = document.createElement('div')
      bMeta.className = 'row wrap'
      const binBadge = document.createElement('span')
      binBadge.className = 'badge m-PUT'
      binBadge.textContent = 'BINARY'
      const ctEl = document.createElement('strong')
      ctEl.className = 'mono'
      const cleanMime = (r.contentType || 'application/octet-stream').split(';')[0].trim().toLowerCase()
      ctEl.textContent = cleanMime || 'application/octet-stream'
      const szEl = document.createElement('span')
      szEl.className = 'mono muted'
      szEl.textContent = formatBytes(r.sizeBytes)
      bMeta.append(binBadge, ctEl, szEl)
      binCard.append(bMeta)

      const isRasterImg = /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/i.test(
        cleanMime
      )
      if (r.bodyBase64 && isRasterImg) {
        const img = document.createElement('img')
        img.alt = 'Response image preview'
        img.src = `data:${cleanMime};base64,${r.bodyBase64}`
        img.style.cssText =
          'max-inline-size:100%;max-block-size:360px;border-radius:var(--as-radius);border:1px solid var(--as-border);display:block;'
        binCard.append(img)
      }
      if (r.bodyBase64 && orca.files?.saveAs) {
        const dlBtn = document.createElement('button')
        dlBtn.type = 'button'
        dlBtn.className = 'sm primary'
        dlBtn.textContent = 'Save Binary File…'
        dlBtn.addEventListener('click', async () => {
          try {
            const raw = atob(r.bodyBase64!)
            const arr = new Uint8Array(raw.length)
            for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i)
            await orca.files!.saveAs({
              suggestedName: 'response.bin',
              mimeType: cleanMime || 'application/octet-stream',
              data: arr
            })
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to save binary file')
          }
        })
        binCard.append(dlBtn)
      } else if (!r.bodyBase64) {
        const capNote = document.createElement('div')
        capNote.className = 'muted'
        capNote.textContent =
          'Binary response exceeds 256 KB inline preview cap (or was restored from compact history).'
        binCard.append(capNote)
      }
      content.append(binCard)
    } else {
      const tools = document.createElement('div')
      tools.className = 'row'
      const togglePretty = document.createElement('button')
      togglePretty.type = 'button'
      togglePretty.className = 'sm'
      togglePretty.textContent = prettyJson ? 'Pretty' : 'Raw'
      togglePretty.addEventListener('click', () => {
        prettyJson = !prettyJson
        renderResponsePane()
      })
      const copyBtn = document.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = 'sm ghost'
      copyBtn.textContent = 'Copy'
      copyBtn.addEventListener('click', async () => {
        await copyText(r.body)
        showToast('Response body copied')
      })
      const saveBtn = document.createElement('button')
      saveBtn.type = 'button'
      saveBtn.className = 'sm ghost'
      saveBtn.textContent = 'Save…'
      saveBtn.addEventListener('click', async () => {
        if (!orca.files?.saveAs) {
          showToast('Save dialog is available in Orca desktop.')
          return
        }
        try {
          const isJson = r.contentType.toLowerCase().includes('json')
          await orca.files.saveAs({
            suggestedName: isJson ? 'response.json' : 'response.txt',
            mimeType: isJson ? 'application/json' : 'text/plain',
            data: prettyJson ? tryFormatJson(r.body).formatted : r.body
          })
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to save response')
        }
      })
      const searchInp = document.createElement('input')
      searchInp.type = 'search'
      searchInp.placeholder = 'Filter response lines…'
      searchInp.value = responseSearch
      searchInp.style.cssText = 'flex:1 1 120px;padding:3px 7px;font-size:12px;'
      searchInp.addEventListener('input', () => {
        responseSearch = searchInp.value
        renderBodyPre()
      })
      tools.append(togglePretty, copyBtn, saveBtn, searchInp)
      content.append(tools)

      const pre = document.createElement('pre')
      pre.className = 'code-view'
      pre.style.flex = '1 1 auto'
      const fullText = prettyJson ? tryFormatJson(r.body).formatted : r.body
      const renderBodyPre = () => {
        const q = responseSearch.trim().toLowerCase()
        if (!q) {
          renderHighlightedJson(pre, fullText)
          return
        }
        const matching = fullText
          .split('\n')
          .filter((line) => line.toLowerCase().includes(q))
          .join('\n')
        pre.textContent = matching || `(no lines matching "${responseSearch}")`
      }
      renderBodyPre()
      content.append(pre)
    }
  } else if (resTab === 'headers') {
    if (r.redirects.length > 0) {
      const redBox = document.createElement('div')
      redBox.className = 'card'
      redBox.innerHTML = `<strong>Redirects (${r.redirects.length})</strong>`
      for (const hop of r.redirects) {
        const p = document.createElement('div')
        p.className = 'mono muted'
        p.textContent = `${hop.status}: ${hop.from} -> ${hop.to}`
        redBox.append(p)
      }
      content.append(redBox)
    }
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.textContent = Object.entries(r.headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n') || '(no headers)'
    content.append(pre)
  } else if (resTab === 'timing') {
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
    content.append(wf)
  } else if (resTab === 'tests') {
    if (r.assertions.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = 'No # @expect rules on this request. Add some in the Tests tab.'
      content.append(empty)
    } else {
      for (const a of r.assertions) {
        const card = document.createElement('div')
        card.className = 'card row'
        const b = document.createElement('span')
        b.className = `badge ${a.passed ? 'st-2xx' : 'st-5xx'}`
        b.textContent = a.passed ? 'PASS' : 'FAIL'
        const txt = document.createElement('span')
        txt.className = 'mono'
        txt.style.flex = '1 1 auto'
        txt.textContent = a.rule
        const act = document.createElement('span')
        act.className = 'mono muted'
        act.textContent = `actual: ${a.actual}`
        card.append(b, txt, act)
        content.append(card)
      }
    }
  } else if (resTab === 'diff') {
    const others = history.filter((h) => h.id !== lastEntry?.id)
    if (others.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = 'Run another request (or re-run this one) to diff two responses.'
      content.append(empty)
    } else {
      const sel = document.createElement('select')
      sel.setAttribute('aria-label', 'Baseline response to diff against')
      for (const h of others) {
        const opt = document.createElement('option')
        opt.value = h.id
        opt.textContent = `${h.method} ${h.name} (${h.response.status}) · ${formatTimeAgo(h.response.timestamp)}`
        opt.selected = h.id === diffCompareId
        sel.append(opt)
      }
      if (!others.some((o) => o.id === diffCompareId)) {
        diffCompareId = others[0].id
        sel.value = diffCompareId
      }
      sel.addEventListener('change', () => {
        diffCompareId = sel.value
        renderResponsePane()
      })
      content.append(sel)

      const base = others.find((o) => o.id === diffCompareId)
      if (base) {
        const leftText = tryFormatJson(base.response.body).formatted
        const rightText = tryFormatJson(r.body).formatted
        const lines = diffLines(leftText, rightText)
        const adds = lines.filter((l) => l.type === 'add').length
        const rems = lines.filter((l) => l.type === 'remove').length
        const stats = document.createElement('div')
        stats.className = 'row'
        stats.innerHTML = `<span class="badge st-2xx">+${adds}</span><span class="badge st-5xx">-${rems}</span><span class="muted">Comparing baseline -> current</span>`
        content.append(stats)

        const box = document.createElement('div')
        box.className = 'diff-box'
        for (const l of lines.slice(0, 800)) {
          const row = document.createElement('div')
          row.className = `diff-line diff-${l.type}`
          const ln1 = document.createElement('span')
          ln1.className = 'ln'
          ln1.textContent = l.leftLine ? String(l.leftLine) : ''
          const ln2 = document.createElement('span')
          ln2.className = 'ln'
          ln2.textContent = l.rightLine ? String(l.rightLine) : ''
          const sign = document.createElement('span')
          sign.textContent = l.type === 'add' ? '+' : l.type === 'remove' ? '-' : ' '
          const code = document.createElement('span')
          code.textContent = l.text
          row.append(ln1, ln2, sign, code)
          box.append(row)
        }
        content.append(box)
      }
    }
  } else if (resTab === 'contract') {
    const req = activeRequest()
    const key = endpointContractKey(req.method, req.url)
    const bar = document.createElement('div')
    bar.className = 'row wrap'
    const pinBtn = document.createElement('button')
    pinBtn.type = 'button'
    pinBtn.className = 'sm primary'
    pinBtn.textContent = pinnedGolden ? 'Update Golden Snapshot' : 'Pin Response as Golden Snapshot'
    pinBtn.addEventListener('click', async () => {
      const snap: GoldenSnapshot = {
        key,
        name: req.name,
        method: req.method,
        url: req.url,
        status: r.status,
        body: r.body,
        savedAt: Date.now()
      }
      const res = await orca.plugin.request('golden.save', { snapshot: snap })
      goldens = res.snapshots
      showToast('Golden contract snapshot pinned')
      renderResponsePane()
    })
    bar.append(pinBtn)
    if (pinnedGolden) {
      const unpinBtn = document.createElement('button')
      unpinBtn.type = 'button'
      unpinBtn.className = 'sm danger'
      unpinBtn.textContent = 'Remove Golden'
      unpinBtn.addEventListener('click', async () => {
        const res = await orca.plugin.request('golden.delete', { key })
        goldens = res.snapshots
        renderResponsePane()
      })
      bar.append(unpinBtn)
    }
    content.append(bar)

    if (!contractReport) {
      const empty = document.createElement('div')
      empty.className = 'empty-state card'
      empty.textContent =
        'Pin a known-good JSON response as a Golden Snapshot to automatically detect breaking field removals, type changes, or status regressions.'
      content.append(empty)
    } else {
      const sum = document.createElement('div')
      sum.className = 'card row wrap'
      sum.innerHTML = `<span class="badge ${contractReport.breakingCount > 0 ? 'st-5xx' : 'st-2xx'}">${contractReport.breakingCount > 0 ? `${contractReport.breakingCount} BREAKING` : 'COMPATIBLE'}</span><span class="badge st-3xx">${contractReport.nonBreakingCount} non-breaking</span><span class="muted">vs golden pinned ${formatTimeAgo(pinnedGolden!.savedAt)}</span>`
      if (contractReport.breakingCount > 0) {
        const fixBtn = document.createElement('button')
        fixBtn.type = 'button'
        fixBtn.className = 'sm'
        fixBtn.textContent = 'Fix Contract with Agent'
        fixBtn.addEventListener('click', () => {
          const summary = contractReport.changes
            .map((c) => `[${c.severity}] ${c.path} (${c.kind}): expected ${c.expected}, got ${c.actual}`)
            .join('\n')
          void handoffToAgent('contract', `Detected contract changes:\n${summary}`)
        })
        sum.append(fixBtn)
      }
      content.append(sum)

      for (const c of contractReport.changes) {
        const row = document.createElement('div')
        row.className = 'card row wrap'
        const kb = document.createElement('span')
        kb.className = `badge ${c.severity === 'breaking' ? 'st-5xx' : 'st-3xx'}`
        kb.textContent = c.kind
        const code = document.createElement('code')
        code.className = 'mono'
        code.style.flex = '1 1 auto'
        code.textContent = c.path
        const diffSpan = document.createElement('span')
        diffSpan.className = 'mono muted'
        diffSpan.textContent = `${c.expected} -> ${c.actual}`
        row.append(kb, code, diffSpan)
        content.append(row)
      }
    }
  } else if (resTab === 'benchmark') {
    const ctrl = document.createElement('div')
    ctrl.className = 'card row wrap'
    const cLbl = document.createElement('label')
    cLbl.textContent = 'Requests:'
    const cInp = document.createElement('select')
    for (const n of [10, 20, 50, 100]) {
      const o = document.createElement('option')
      o.value = String(n)
      o.textContent = String(n)
      o.selected = n === benchCount
      cInp.append(o)
    }
    cInp.addEventListener('change', () => {
      benchCount = Number(cInp.value)
    })

    const wLbl = document.createElement('label')
    wLbl.textContent = 'Concurrency:'
    const wInp = document.createElement('select')
    for (const n of [1, 2, 4, 8, 10]) {
      const o = document.createElement('option')
      o.value = String(n)
      o.textContent = String(n)
      o.selected = n === benchConcurrency
      wInp.append(o)
    }
    wInp.addEventListener('change', () => {
      benchConcurrency = Number(wInp.value)
    })

    const activeReqNow = activeRequest()
    const isBenchHere = benchmarkingReqId === activeReqNow.id
    const runBench = document.createElement('button')
    runBench.type = 'button'
    runBench.className = isBenchHere ? 'sm danger' : 'sm primary'
    runBench.textContent = isBenchHere ? 'Cancel' : 'Run Benchmark'
    runBench.disabled = benchmarkingReqId !== null && !isBenchHere
    runBench.addEventListener('click', async () => {
      const reqNow = activeRequest()
      if (benchmarkingReqId === reqNow.id) {
        activeBenchAbort?.abort()
        return
      }
      if (benchmarkingReqId !== null) return
      if (!reqNow.url.trim()) {
        showToast('Enter a URL first.')
        return
      }
      benchmarkingReqId = reqNow.id
      activeBenchAbort = new AbortController()
      renderResponsePane()
      try {
        const bRes = await orca.plugin.request(
          'http.benchmark',
          {
            request: reqNow,
            fileVariables: fileVarsMap(),
            ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {}),
            count: benchCount,
            concurrency: benchConcurrency
          },
          { signal: activeBenchAbort.signal, timeoutMs: 120_000 }
        )
        benchmarkByReqId.set(reqNow.id, bRes)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Benchmark cancelled or failed')
      } finally {
        benchmarkingReqId = null
        activeBenchAbort = null
        renderResponsePane()
      }
    })
    ctrl.append(cLbl, cInp, wLbl, wInp, runBench)
    content.append(ctrl)

    const lastBenchmark = benchmarkByReqId.get(activeRequest().id)
    if (lastBenchmark) {
      const b = lastBenchmark
      const grid = document.createElement('div')
      grid.className = 'card'
      grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:10px;'
      const stats: [string, string][] = [
        ['Throughput', `${b.rps} req/s`],
        ['Avg', `${b.avgMs} ms`],
        ['p50', `${b.p50Ms} ms`],
        ['p95', `${b.p95Ms} ms`],
        ['p99', `${b.p99Ms} ms`],
        ['Min / Max', `${b.minMs} / ${b.maxMs} ms`],
        ['OK / Err', `${b.okCount} / ${b.errorCount}`],
        ['Total', `${b.durationMs} ms`]
      ]
      for (const [k, v] of stats) {
        const cell = document.createElement('div')
        cell.innerHTML = `<div class="muted" style="font-size:11px">${k}</div><div class="mono" style="font-weight:700">${v}</div>`
        grid.append(cell)
      }
      content.append(grid)

      const optBtn = document.createElement('button')
      optBtn.type = 'button'
      optBtn.className = 'sm'
      optBtn.style.alignSelf = 'flex-start'
      optBtn.textContent = 'Ask Agent to Optimize Latency'
      optBtn.addEventListener('click', () =>
        void handoffToAgent(
          'perf',
          `Benchmark (${b.totalRequests} reqs, c=${b.concurrency}): ${b.rps} req/s, avg=${b.avgMs}ms, p50=${b.p50Ms}ms, p95=${b.p95Ms}ms, p99=${b.p99Ms}ms, errors=${b.errorCount}.`
        )
      )
      content.append(optBtn)
    }
  }

  resPane.append(content)
}

function render(): void {
  renderRail()
  renderTopBar()
  renderRequestPane()
  renderResponsePane()
}

curlDialog.addEventListener('close', () => {
  const rv = curlDialog.returnValue
  curlDialog.returnValue = ''
  if (rv !== 'import') return
  const ta = curlDialog.querySelector('#curl-input') as HTMLTextAreaElement
  const raw = ta.value.trim()
  if (!raw) return
  try {
    const req = importCurl(raw)
    commitDoc({ ...httpDoc, requests: [...httpDoc.requests, req] })
    selectedReqIdx = httpDoc.requests.length - 1
    render()
    showToast(`Imported cURL: ${req.method} ${req.url}`)
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to parse cURL')
  }
})

// Keyboard shortcuts: Ctrl/Cmd + Enter sends, Ctrl/Cmd + Z undo, Ctrl/Cmd + Shift + Z redo
window.addEventListener('keydown', (e) => {
  if (curlDialog.open || codeDialog.open) return
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault()
    void sendCurrentRequest()
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
    if (isReadOnly || isTextInputFocused()) return
    const prevId = activeRequest().id
    const prev = undoStack.undo()
    if (prev) {
      e.preventDefault()
      commitDoc(prev, false)
      normalizeDocAndSelection(prevId)
      render()
    }
  } else if (
    (e.ctrlKey || e.metaKey) &&
    ((e.shiftKey && e.key.toLowerCase() === 'z') || e.key.toLowerCase() === 'y')
  ) {
    if (isReadOnly || isTextInputFocused()) return
    const prevId = activeRequest().id
    const next = undoStack.redo()
    if (next) {
      e.preventDefault()
      commitDoc(next, false)
      normalizeDocAndSelection(prevId)
      render()
    }
  }
})

function restoreMatchingResponse(): void {
  const req = activeRequest()
  if (responseByReqId.has(req.id)) return
  const match =
    history.find((h) => h.method === req.method && h.url === req.url && h.name === req.name) ||
    history.find(
      (h) => h.method === req.method && (h.url === req.url || h.resolvedUrl === req.url)
    )
  if (match) {
    responseByReqId.set(req.id, { entry: match, response: match.response })
  }
}

async function boot(): Promise<void> {
  session = await startHttpEditorSession()
  isReadOnly = session.readOnly
  httpDoc = session.value
  normalizeDocAndSelection()
  undoStack.reset(httpDoc)
  session.onReplace((next) => {
    const prevId = httpDoc.requests[selectedReqIdx]?.id
    httpDoc = next
    normalizeDocAndSelection(prevId)
    undoStack.reset(httpDoc)
    render()
  })

  render()

  orca.plugin.on('workspace.updated', (snap) => {
    workspace = snap
    syncEnvDropdown()
  })
  orca.plugin.on('history.updated', ({ latest }) => {
    history = [latest, ...history.filter((h) => h.id !== latest.id)].slice(0, 50)
  })
  orca.plugin.on('history.cleared', () => {
    history = []
  })

  const [snapRes, histRes, goldRes] = await Promise.allSettled([
    orca.plugin.request('workspace.snapshot', {}),
    orca.plugin.request('history.list', { limit: 30 }),
    orca.plugin.request('golden.list', undefined)
  ])
  if (snapRes.status === 'fulfilled') workspace = snapRes.value
  if (histRes.status === 'fulfilled') history = histRes.value.entries
  if (goldRes.status === 'fulfilled') goldens = goldRes.value.snapshots

  restoreMatchingResponse()
  syncEnvDropdown()
  renderResponsePane()
}

void boot()
