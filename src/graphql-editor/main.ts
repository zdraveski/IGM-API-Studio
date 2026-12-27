import '../protocol'
import { generateCodeSnippet } from '../shared/codegen'
import { compareAgainstGolden, endpointContractKey } from '../shared/contract-diff'
import { tryFormatJson } from '../shared/diff'
import { createUndoHistory, resolveTemplate } from '../shared/http-parser'
import { createIcon } from '../shared/icons'
import {
  enableTablistKeyboard,
  type JsonPathLeaf,
  renderHighlightedJson,
  syncTablistRoving
} from '../shared/json-highlight'
import {
  copyText,
  formatBytes,
  formatTimeAgo,
  mountStudioStyles,
  showToast
} from '../shared/styles'
import type {
  AgentHandoffGoal,
  AuthConfig,
  CodegenTarget,
  GoldenSnapshot,
  GraphqlSchemaSummary,
  HistoryEntry,
  HttpRequestBlock,
  HttpResponseRecord,
  WorkspaceSnapshot
} from '../shared/types'
import {
  confirmActionDialog,
  createCheckboxHitbox,
  createIconButton,
  createPasswordInput,
  createPopupMenu,
  createSplitResizer,
  debounce,
  detectGraphqlErrors,
  formatStatusBadge,
  humanizeAgent,
  humanizeGoal,
  nextUid,
  openAgentHandoffDialog,
  openShortcutsHelpDialog,
  plural,
  renderBootErrorCard,
  renderContractView,
  renderDiffView,
  renderTimingWaterfall,
  renderTruncationNotice
} from '../shared/ui-components'
import { type GraphqlDocument, startGraphqlEditorSession } from './sync'

mountStudioStyles('GraphQL Studio — API Studio')

const SCALAR_TYPES = new Set(['String', 'Int', 'Float', 'Boolean', 'ID'])
const STARTER_QUERY_NORM = 'query{__typename}'

let gqlDoc: GraphqlDocument = {
  endpoint: 'http://localhost:4000/graphql',
  headers: [],
  auth: { type: 'none' },
  variables: '{}',
  query: 'query {\n  __typename\n}'
}
let undoStack = createUndoHistory(gqlDoc)
let leftTab: 'query' | 'headers' | 'auth' | 'schema' = 'query'
let rightTab: 'body' | 'headers' | 'timing' | 'diff' | 'contract' = 'body'
let narrowPane: 'request' | 'response' = 'request'
let prettyJson = true
let responseSearch = ''
let schemaFilter = ''
let codegenLang: CodegenTarget = 'fetch'
let pickedGqlLeaf: JsonPathLeaf | null = null
let workspace: WorkspaceSnapshot | null = null
let history: HistoryEntry[] = []
let goldens: GoldenSnapshot[] = []
let diffCompareId = ''
let schema: GraphqlSchemaSummary | null = null
let introspecting = false
let introspectAbort: AbortController | null = null
let introspectGen = 0
let sending = false
let activeAbort: AbortController | null = null
let lastEntry: HistoryEntry | null = null
let lastResponse: HttpResponseRecord | null = null
let isReadOnly = false
let session: Awaited<ReturnType<typeof startGraphqlEditorSession>> | null = null

let epInpEl: HTMLInputElement | null = null
let envSelEl: HTMLSelectElement | null = null
let undoBtnEl: HTMLButtonElement | null = null
let redoBtnEl: HTMLButtonElement | null = null
let introBtnEl: HTMLButtonElement | null = null
let sendBtnEl: HTMLButtonElement | null = null
let urlPreviewEl: HTMLDivElement | null = null
let resSearchInputEl: HTMLInputElement | null = null

const main = document.createElement('main')
main.className = 'ed-main'
main.style.cssText = 'block-size:100%;inline-size:100%;'
main.setAttribute('aria-label', 'GraphQL Studio')
document.body.append(main)

const topBar = document.createElement('header')
topBar.className = 'pane-head'

const split = document.createElement('div')
split.className = 'ed-split'
split.dataset.narrowPane = narrowPane
main.append(topBar, split)

const leftPane = document.createElement('section')
leftPane.className = 'ed-pane ed-pane-req'
leftPane.setAttribute('aria-label', 'GraphQL query and schema')

const gqlSplitter = createSplitResizer({
  container: split,
  cssVar: '--as-split-left',
  storageKey: 'api-studio.gqlSplitPct',
  unit: '%',
  min: 25,
  max: 75,
  defaultValue: 50,
  ariaLabel: 'Resize GraphQL query and response panes'
})

const rightPane = document.createElement('section')
rightPane.className = 'ed-pane ed-pane-res'
rightPane.setAttribute('aria-label', 'GraphQL response inspector')
split.append(leftPane, gqlSplitter, rightPane)

function buildGraphqlRequestBlock(): HttpRequestBlock {
  let variables: unknown = undefined
  const trimmed = (gqlDoc.variables || '').trim()
  if (trimmed && trimmed !== '{}') {
    try {
      variables = JSON.parse(trimmed)
    } catch {
      variables = undefined
    }
  }
  const userHeaders = gqlDoc.headers.filter((h) => h.enabled && h.key.trim())
  const hasCt = userHeaders.some((h) => h.key.trim().toLowerCase() === 'content-type')
  const hasAccept = userHeaders.some((h) => h.key.trim().toLowerCase() === 'accept')
  const headers = [
    ...(hasCt ? [] : [{ key: 'Content-Type', value: 'application/json', enabled: true }]),
    ...(hasAccept ? [] : [{ key: 'Accept', value: 'application/json', enabled: true }]),
    ...userHeaders
  ]
  const opName = extractOperationName(gqlDoc.query)
  const displayName = opName !== 'anonymous' ? `GQL ${opName}` : 'GraphQL Query'
  const payload =
    variables !== undefined ? { query: gqlDoc.query, variables } : { query: gqlDoc.query }
  return {
    id: 'graphql-doc',
    name: displayName,
    method: 'POST',
    url: gqlDoc.endpoint,
    headers,
    body: JSON.stringify(payload, null, 2),
    bodyKind: 'graphql',
    auth: gqlDoc.auth || { type: 'none' },
    expects: [],
    comments: []
  }
}

function openGqlCodegenDialog(): void {
  const dlg = document.createElement('dialog')
  const titleId = nextUid('gql-code-title')
  dlg.setAttribute('aria-labelledby', titleId)

  const form = document.createElement('form')
  form.method = 'dialog'
  form.className = 'dialog-body'

  const head = document.createElement('div')
  head.className = 'row wrap'
  const h1 = document.createElement('h1')
  h1.id = titleId
  h1.className = 'dialog-title grow'
  h1.textContent = 'Generate GraphQL Client Code'

  const sel = document.createElement('select')
  sel.setAttribute('aria-label', 'Target language')
  for (const [v, t] of [
    ['fetch', 'JavaScript / TS (fetch)'],
    ['axios', 'Axios'],
    ['curl', 'cURL'],
    ['python', 'Python (requests)'],
    ['go', 'Go (net/http)'],
    ['powershell', 'PowerShell (Invoke-RestMethod)']
  ]) {
    const opt = document.createElement('option')
    opt.value = v
    opt.textContent = t
    opt.selected = v === codegenLang
    sel.append(opt)
  }
  head.append(h1, sel)

  const out = document.createElement('pre')
  out.className = 'code-view'
  out.style.maxBlockSize = '320px'

  const envProfile = workspace?.environments.find((e) => e.name === workspace?.activeEnv)
  const vars = envProfile?.variables || {}
  const reqBlock = buildGraphqlRequestBlock()
  const update = () => {
    codegenLang = sel.value as CodegenTarget
    out.textContent = generateCodeSnippet(codegenLang, reqBlock, vars)
  }
  sel.addEventListener('change', update)
  update()

  const footer = document.createElement('div')
  footer.className = 'row'
  footer.style.justifyContent = 'flex-end'
  const cp = document.createElement('button')
  cp.type = 'button'
  cp.className = 'primary'
  cp.textContent = 'Copy Code'
  cp.addEventListener('click', async () => {
    await copyText(out.textContent || '')
    showToast(`Copied ${codegenLang} snippet`, 'ok')
  })
  const closeBtn = document.createElement('button')
  closeBtn.type = 'submit'
  closeBtn.value = 'close'
  closeBtn.textContent = 'Close'
  footer.append(cp, closeBtn)

  form.append(head, out, footer)
  dlg.append(form)
  document.body.append(dlg)
  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
    dlg.remove()
  })
  dlg.showModal()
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

function syncUndoButtons(): void {
  if (undoBtnEl) undoBtnEl.disabled = isReadOnly || !undoStack.canUndo()
  if (redoBtnEl) redoBtnEl.disabled = isReadOnly || !undoStack.canRedo()
}

function commit(next: GraphqlDocument, recordUndo = true, coalesceMs = 0): void {
  if (isReadOnly) return
  gqlDoc = next
  if (recordUndo) undoStack.push(next, coalesceMs ? { coalesceMs } : undefined)
  syncUndoButtons()
  if (session) session.change(next)
}

function headersMap(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const h of gqlDoc.headers) {
    if (h.enabled && h.key.trim()) out[h.key.trim()] = h.value
  }
  return out
}

function extractOperationName(query: string): string {
  const m = query.match(/\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/)
  return m ? m[1] : 'anonymous'
}

function buildSelectionSet(returnType: string): string {
  const baseName = returnType.replace(/[[\]!]/g, '').trim()
  if (!baseName || SCALAR_TYPES.has(baseName)) return ''
  const typeDef = schema?.types.find((t) => t.name === baseName)
  if (typeDef?.kind === 'ENUM' || typeDef?.kind === 'SCALAR') return ''
  if (typeDef && typeDef.fields.length > 0) {
    const sampleFields = typeDef.fields
      .slice(0, 5)
      .map((f) => f.split(':')[0].trim())
      .filter(Boolean)
    if (sampleFields.length > 0) {
      return ` {\n    ${sampleFields.join('\n    ')}\n  }`
    }
  }
  return ' {\n    __typename\n  }'
}

function updateUrlPreview(): void {
  if (!urlPreviewEl) return
  urlPreviewEl.textContent = ''
  if (!gqlDoc.endpoint.includes('{{')) {
    urlPreviewEl.style.display = 'none'
    urlPreviewEl.classList.remove('has-unresolved')
    return
  }
  const envProfile = workspace?.environments.find((e) => e.name === workspace?.activeEnv)
  const resolved = resolveTemplate(gqlDoc.endpoint, envProfile?.variables || {})
  const secretSet = new Set(workspace?.secretKeys || [])
  const remaining = [...resolved.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)].map((m) => m[1].trim())
  const unresolved = remaining.filter((k) => !k.startsWith('$') && !secretSet.has(k))
  const hasSecret = remaining.some((k) => secretSet.has(k))

  urlPreviewEl.style.display = ''
  urlPreviewEl.classList.toggle('has-unresolved', unresolved.length > 0)
  if (hasSecret) urlPreviewEl.append(createIcon('lock', 12))

  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = 'url-preview-btn'
  btn.title = `Click to copy resolved endpoint: ${resolved}`
  btn.textContent =
    unresolved.length > 0
      ? `Resolved → ${resolved} (unresolved: ${unresolved.join(', ')})`
      : `Resolved → ${resolved}`
  btn.addEventListener('click', async () => {
    await copyText(resolved)
    showToast('Resolved endpoint URL copied', 'ok')
  })
  urlPreviewEl.append(btn)
}

function updateTopBarControls(): void {
  if (envSelEl) {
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
  }
  if (introBtnEl) {
    introBtnEl.textContent = introspecting ? 'Cancel Introspect' : 'Introspect'
    introBtnEl.className = introspecting ? 'sm danger' : 'sm'
    introBtnEl.disabled = !gqlDoc.endpoint.trim() && !introspecting
  }
  if (sendBtnEl) {
    sendBtnEl.className = sending ? 'danger' : 'primary'
    sendBtnEl.textContent = sending ? 'Cancel' : 'Send'
    sendBtnEl.title = sending ? 'Cancel in-flight operation' : 'Send GraphQL operation (Ctrl/Cmd + Enter)'
  }
  syncUndoButtons()
  updateUrlPreview()
}

async function runIntrospect(): Promise<void> {
  if (introspecting) {
    introspectAbort?.abort()
    return
  }
  const ep = gqlDoc.endpoint.trim()
  if (!ep) {
    showToast('Enter a GraphQL endpoint URL first.', 'warn')
    return
  }
  const myGen = ++introspectGen
  introspecting = true
  introspectAbort = new AbortController()
  updateTopBarControls()
  if (leftTab === 'schema') renderLeftPane()
  try {
    const res = await orca.plugin.request(
      'graphql.introspect',
      {
        url: ep,
        headers: headersMap(),
        ...(gqlDoc.auth && gqlDoc.auth.type !== 'none' ? { auth: gqlDoc.auth } : {}),
        ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
      },
      { signal: introspectAbort.signal }
    )
    if (myGen !== introspectGen) return
    schema = res
    leftTab = 'schema'
    showToast(
      `Schema loaded: ${plural(schema.queries.length, 'query', 'queries')}, ${plural(schema.mutations.length, 'mutation')}, ${plural(schema.types.length, 'type')}`,
      'ok'
    )
  } catch (err) {
    if (myGen !== introspectGen) return
    showToast(err instanceof Error ? err.message : 'Introspection failed', 'err')
  } finally {
    if (myGen === introspectGen) {
      introspecting = false
      introspectAbort = null
      updateTopBarControls()
      renderLeftPane()
    }
  }
}

async function sendQuery(): Promise<void> {
  if (sending) {
    activeAbort?.abort()
    return
  }
  if (!gqlDoc.endpoint.trim()) {
    showToast('Enter a GraphQL endpoint URL first.', 'warn')
    epInpEl?.focus()
    return
  }
  let variables: unknown = undefined
  const trimmed = (gqlDoc.variables || '').trim()
  if (trimmed && trimmed !== '{}') {
    try {
      variables = JSON.parse(trimmed)
    } catch {
      showToast('Variables must be valid JSON before sending.', 'err')
      return
    }
  }

  sending = true
  activeAbort = new AbortController()
  narrowPane = 'response'
  split.dataset.narrowPane = narrowPane
  renderTopBar()
  renderRightPane()
  try {
    const res = await orca.plugin.request(
      'http.send',
      {
        request: buildGraphqlRequestBlock(),
        ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
      },
      { signal: activeAbort.signal }
    )
    lastEntry = res.entry
    lastResponse = res.response
    history = [res.entry, ...history.filter((h) => h.id !== res.entry.id)].slice(0, 50)
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Operation cancelled or failed', 'err')
  } finally {
    sending = false
    activeAbort = null
    renderTopBar()
    renderRightPane()
  }
}

async function launchAgentDirect(goal: AgentHandoffGoal, extraInstruction?: string): Promise<void> {
  if (!lastEntry) return
  try {
    const res = await orca.plugin.request('agent.handoff', {
      goal,
      entry: lastEntry,
      ...(extraInstruction ? { extraInstruction } : {})
    })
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

function stageAgentHandoff(goal: AgentHandoffGoal, extraInstruction?: string): void {
  if (!lastEntry) return
  const entry = lastEntry
  void openAgentHandoffDialog({
    initialGoal: goal,
    entry,
    extraInstruction,
    buildBrief: async (g, extra) => {
      const { prompt } = await orca.plugin.request('agent.buildBrief', {
        goal: g,
        entry,
        ...(extra ? { extraInstruction: extra } : {})
      })
      return prompt
    },
    launchAgent: async (g, extra) => {
      await launchAgentDirect(g, extra)
    }
  })
}

function renderTopBar(): void {
  topBar.textContent = ''

  const row = document.createElement('div')
  row.className = 'row wrap'

  const badge = document.createElement('span')
  badge.className = 'badge m-PATCH'
  badge.textContent = 'GQL'

  if (isReadOnly) {
    const ro = document.createElement('span')
    ro.className = 'badge m-HEAD'
    ro.textContent = 'Read-only'
    row.append(badge, ro)
  } else {
    row.append(badge)
  }

  const epInp = document.createElement('input')
  epInp.type = 'text'
  epInp.className = 'mono'
  epInp.style.flex = '1 1 200px'
  epInp.value = gqlDoc.endpoint
  epInp.placeholder = 'https://api.example.com/graphql or {{GRAPHQL_URL}}'
  epInp.setAttribute('aria-label', 'GraphQL endpoint URL')
  epInp.disabled = isReadOnly
  epInpEl = epInp
  epInp.addEventListener('input', () => {
    commit({ ...gqlDoc, endpoint: epInp.value }, true, 450)
    updateTopBarControls()
  })
  epInp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void sendQuery()
    }
  })

  const envSel = document.createElement('select')
  envSel.setAttribute('aria-label', 'Active environment')
  envSelEl = envSel
  envSel.addEventListener('change', async () => {
    try {
      await orca.plugin.request('env.select', { name: envSel.value })
      if (workspace) workspace = { ...workspace, activeEnv: envSel.value }
      updateUrlPreview()
      showToast(`Switched environment to ${envSel.value}`, 'ok')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to switch environment', 'err')
    }
  })

  const undoBtn = createIconButton({
    icon: 'undo',
    label: 'Undo',
    title: 'Undo (Ctrl/Cmd + Z)',
    onClick: () => {
      if (isReadOnly) return
      const prev = undoStack.undo()
      if (prev) {
        commit(prev, false)
        renderTopBar()
        renderLeftPane()
      }
    }
  })
  undoBtnEl = undoBtn

  const redoBtn = createIconButton({
    icon: 'redo',
    label: 'Redo',
    title: 'Redo (Ctrl/Cmd + Shift + Z)',
    onClick: () => {
      if (isReadOnly) return
      const next = undoStack.redo()
      if (next) {
        commit(next, false)
        renderTopBar()
        renderLeftPane()
      }
    }
  })
  redoBtnEl = redoBtn

  const codeBtn = document.createElement('button')
  codeBtn.type = 'button'
  codeBtn.className = 'sm ghost'
  codeBtn.textContent = 'Code'
  codeBtn.title = 'Generate 6-language GraphQL client snippet'
  codeBtn.addEventListener('click', () => openGqlCodegenDialog())

  const helpBtn = createIconButton({
    icon: 'help',
    label: 'Keyboard shortcuts and help',
    onClick: () => openShortcutsHelpDialog()
  })

  const introBtn = document.createElement('button')
  introBtn.type = 'button'
  introBtnEl = introBtn
  introBtn.addEventListener('click', () => void runIntrospect())

  const sendBtn = document.createElement('button')
  sendBtn.type = 'button'
  sendBtnEl = sendBtn
  sendBtn.addEventListener('click', () => void sendQuery())

  row.append(epInp, envSel, undoBtn, redoBtn, codeBtn, helpBtn, introBtn, sendBtn)

  const previewEl = document.createElement('div')
  previewEl.className = 'url-preview'
  urlPreviewEl = previewEl

  // Narrow-viewport (<780px) Query / Response switcher
  const narrowSwitch = document.createElement('div')
  narrowSwitch.className = 'narrow-only row'
  const seg = document.createElement('div')
  seg.className = 'segmented grow'
  for (const [id, label] of [
    ['request', 'Query'],
    ['response', lastResponse ? `Response (${lastResponse.status || 'ERR'})` : 'Response']
  ] as ['request' | 'response', string][]) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'grow'
    b.setAttribute('aria-pressed', String(narrowPane === id))
    b.textContent = label
    b.addEventListener('click', () => {
      narrowPane = id
      split.dataset.narrowPane = narrowPane
      renderTopBar()
    })
    seg.append(b)
  }
  narrowSwitch.append(seg)

  topBar.append(row, previewEl, narrowSwitch)
  updateTopBarControls()
}

function renderLeftPane(): void {
  leftPane.textContent = ''
  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'GraphQL sections')
  const headersTabBtnRef: { el: HTMLButtonElement | null } = { el: null }

  const authCfg: AuthConfig = gqlDoc.auth || { type: 'none' }
  const tabs: { id: typeof leftTab; label: string }[] = [
    { id: 'query', label: 'Query & Variables' },
    { id: 'headers', label: `Headers (${gqlDoc.headers.filter((h) => h.enabled).length})` },
    { id: 'auth', label: `Auth${authCfg.type !== 'none' ? ` · ${authCfg.type}` : ''}` },
    {
      id: 'schema',
      label: schema ? `Schema (${schema.queries.length + schema.mutations.length})` : 'Schema'
    }
  ]
  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = `gql-left-${t.id}`
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === leftTab))
    btn.textContent = t.label
    if (t.id === 'headers') headersTabBtnRef.el = btn
    btn.addEventListener('click', () => {
      leftTab = t.id
      renderLeftPane()
    })
    tablist.append(btn)
  }
  enableTablistKeyboard(tablist)
  leftPane.append(tablist)

  const content = document.createElement('div')
  content.className = 'scroll pane-body'
  content.setAttribute('role', 'tabpanel')
  content.setAttribute('aria-labelledby', `gql-left-${leftTab}`)

  if (leftTab === 'query') {
    const qId = nextUid('gql-query')
    const qLbl = document.createElement('label')
    qLbl.htmlFor = qId
    qLbl.className = 'field-label'
    qLbl.textContent = 'Operation'

    const qTa = document.createElement('textarea')
    qTa.id = qId
    qTa.className = 'code'
    qTa.rows = 11
    qTa.style.flex = '1.5 1 auto'
    qTa.value = gqlDoc.query
    qTa.disabled = isReadOnly
    qTa.addEventListener('input', () => commit({ ...gqlDoc, query: qTa.value }, true, 450))

    const vId = nextUid('gql-vars')
    const vHead = document.createElement('div')
    vHead.className = 'row'
    const vLbl = document.createElement('label')
    vLbl.htmlFor = vId
    vLbl.className = 'field-label grow'
    vLbl.style.margin = '0'
    vLbl.textContent = 'Variables (JSON)'
    const fmtVars = document.createElement('button')
    fmtVars.type = 'button'
    fmtVars.className = 'sm ghost'
    fmtVars.textContent = 'Format JSON'
    fmtVars.disabled = isReadOnly
    fmtVars.addEventListener('click', () => {
      const res = tryFormatJson(vTa.value)
      if (!res.isJson) {
        showToast('Variables is not valid JSON.', 'warn')
        return
      }
      commit({ ...gqlDoc, variables: res.formatted })
      vTa.value = res.formatted
      vErr.style.display = 'none'
    })
    vHead.append(vLbl, fmtVars)

    const vTa = document.createElement('textarea')
    vTa.id = vId
    vTa.className = 'code'
    vTa.rows = 5
    vTa.value = gqlDoc.variables
    vTa.disabled = isReadOnly

    const vErr = document.createElement('div')
    vErr.className = 'field-error'
    vErr.setAttribute('role', 'alert')
    vErr.style.display = 'none'

    const checkVarsJson = () => {
      const t = vTa.value.trim()
      if (!t || t === '{}') {
        vErr.style.display = 'none'
        return
      }
      try {
        JSON.parse(t)
        vErr.style.display = 'none'
      } catch (err) {
        vErr.style.display = ''
        vErr.textContent = `Invalid JSON: ${err instanceof Error ? err.message : 'syntax error'}`
      }
    }
    checkVarsJson()
    vTa.addEventListener('input', () => {
      checkVarsJson()
      commit({ ...gqlDoc, variables: vTa.value }, true, 450)
    })
    content.append(qLbl, qTa, vHead, vTa, vErr)
  } else if (leftTab === 'headers') {
    const grid = document.createElement('div')
    grid.className = 'kv-table'
    gqlDoc.headers.forEach((h, idx) => {
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = h.enabled
      cb.disabled = isReadOnly
      const cbWrap = createCheckboxHitbox(cb, `Enable header ${h.key || idx + 1}`)

      const k = document.createElement('input')
      k.type = 'text'
      k.value = h.key
      k.placeholder = 'Authorization'
      k.setAttribute('aria-label', `Header ${idx + 1} name`)
      k.disabled = isReadOnly

      const v = document.createElement('input')
      v.type = 'text'
      v.value = h.value
      v.placeholder = 'Bearer {{API_TOKEN}}'
      v.setAttribute('aria-label', `Header ${h.key || idx + 1} value`)
      v.disabled = isReadOnly

      const del = createIconButton({
        icon: 'close',
        label: `Remove header ${h.key || idx + 1}`,
        disabled: isReadOnly,
        onClick: () => {
          commit({ ...gqlDoc, headers: gqlDoc.headers.filter((_, j) => j !== idx) })
          renderLeftPane()
          leftPane.querySelector<HTMLElement>('.add-row-btn')?.focus()
        }
      })

      const sync = (coalesce = 450) => {
        const nextHeaders = gqlDoc.headers.map((x, j) =>
          j === idx ? { key: k.value, value: v.value, enabled: cb.checked } : x
        )
        commit({ ...gqlDoc, headers: nextHeaders }, true, coalesce)
        if (headersTabBtnRef.el) {
          headersTabBtnRef.el.textContent = `Headers (${nextHeaders.filter((x) => x.enabled).length})`
        }
      }
      cb.addEventListener('change', () => sync(0))
      k.addEventListener('input', () => sync(450))
      v.addEventListener('input', () => sync(450))
      grid.append(cbWrap, k, v, del)
    })
    const add = document.createElement('button')
    add.type = 'button'
    add.className = 'sm add-row-btn'
    add.style.alignSelf = 'flex-start'
    add.textContent = '+ Add Header'
    add.disabled = isReadOnly
    add.addEventListener('click', () => {
      commit({
        ...gqlDoc,
        headers: [
          ...gqlDoc.headers,
          { key: 'Authorization', value: 'Bearer {{API_TOKEN}}', enabled: true }
        ]
      })
      renderLeftPane()
    })
    content.append(grid, add)
  } else if (leftTab === 'auth') {
    const auth = gqlDoc.auth || { type: 'none' }
    const authTypeId = nextUid('gql-auth-type')
    const grp = document.createElement('div')
    grp.className = 'field-group'
    const lbl = document.createElement('label')
    lbl.htmlFor = authTypeId
    lbl.className = 'field-label'
    lbl.textContent = 'Auth Type'
    const sel = document.createElement('select')
    sel.id = authTypeId
    sel.disabled = isReadOnly
    for (const [val, txt] of [
      ['none', 'No Auth'],
      ['bearer', 'Bearer Token'],
      ['basic', 'Basic Auth'],
      ['apikey', 'API Key']
    ]) {
      const o = document.createElement('option')
      o.value = val
      o.textContent = txt
      o.selected = auth.type === val
      sel.append(o)
    }
    sel.addEventListener('change', () => {
      const t = sel.value
      const nextAuth: AuthConfig =
        t === 'bearer'
          ? { type: 'bearer', token: '{{API_TOKEN}}' }
          : t === 'basic'
            ? { type: 'basic', username: '', password: '' }
            : t === 'apikey'
              ? { type: 'apikey', key: 'X-API-Key', value: '{{API_KEY}}', in: 'header' }
              : { type: 'none' }
      commit({ ...gqlDoc, auth: nextAuth })
      renderLeftPane()
    })
    grp.append(lbl, sel)
    content.append(grp)

    const rawWarn = document.createElement('div')
    rawWarn.className = 'field-warn'
    rawWarn.append(createIcon('alert', 14))
    const rwTxt = document.createElement('span')
    rwTxt.textContent =
      'Literal secret detected. Store tokens as {{SECRET_KEY}} in API Studio sidebar → Env/Import.'
    rawWarn.append(rwTxt)
    const checkRaw = (v: string) => {
      const t = v.trim()
      rawWarn.style.display = t.length >= 6 && !t.includes('{{') ? '' : 'none'
    }

    if (auth.type === 'bearer') {
      const id = nextUid('gql-bearer')
      const g = document.createElement('div')
      g.className = 'field-group'
      const l = document.createElement('label')
      l.htmlFor = id
      l.className = 'field-label'
      l.textContent = 'Bearer Token'
      const pw = createPasswordInput({
        id,
        value: auth.token,
        placeholder: '{{API_TOKEN}}',
        ariaLabel: 'Bearer token',
        disabled: isReadOnly,
        onInput: (val) => {
          commit({ ...gqlDoc, auth: { type: 'bearer', token: val } }, true, 450)
          checkRaw(val)
        }
      })
      checkRaw(auth.token)
      g.append(l, pw.root)
      content.append(g, rawWarn)
    } else if (auth.type === 'basic') {
      const uid = nextUid('gql-basic-u')
      const pid = nextUid('gql-basic-p')
      const ug = document.createElement('div')
      ug.className = 'field-group'
      const ul = document.createElement('label')
      ul.htmlFor = uid
      ul.className = 'field-label'
      ul.textContent = 'Username'
      const u = document.createElement('input')
      u.id = uid
      u.type = 'text'
      u.value = auth.username
      u.disabled = isReadOnly
      ug.append(ul, u)

      const pg = document.createElement('div')
      pg.className = 'field-group'
      const pl = document.createElement('label')
      pl.htmlFor = pid
      pl.className = 'field-label'
      pl.textContent = 'Password'
      const pw = createPasswordInput({
        id: pid,
        value: auth.password,
        placeholder: '{{PASSWORD}}',
        ariaLabel: 'Basic auth password',
        disabled: isReadOnly,
        onInput: (val) => {
          commit(
            { ...gqlDoc, auth: { type: 'basic', username: u.value, password: val } },
            true,
            450
          )
          checkRaw(val)
        }
      })
      u.addEventListener('input', () =>
        commit(
          { ...gqlDoc, auth: { type: 'basic', username: u.value, password: pw.input.value } },
          true,
          450
        )
      )
      checkRaw(auth.password)
      pg.append(pl, pw.root)
      content.append(ug, pg, rawWarn)
    } else if (auth.type === 'apikey') {
      const kid = nextUid('gql-ak-k')
      const vid = nextUid('gql-ak-v')
      const lid = nextUid('gql-ak-l')
      const kg = document.createElement('div')
      kg.className = 'field-group'
      const kl = document.createElement('label')
      kl.htmlFor = kid
      kl.className = 'field-label'
      kl.textContent = 'Key Name'
      const k = document.createElement('input')
      k.id = kid
      k.type = 'text'
      k.value = auth.key
      k.disabled = isReadOnly
      kg.append(kl, k)

      const vg = document.createElement('div')
      vg.className = 'field-group'
      const vl = document.createElement('label')
      vl.htmlFor = vid
      vl.className = 'field-label'
      vl.textContent = 'Key Value'
      const pw = createPasswordInput({
        id: vid,
        value: auth.value,
        placeholder: '{{API_KEY}}',
        ariaLabel: 'API key value',
        disabled: isReadOnly,
        onInput: (val) => {
          syncKey(val)
          checkRaw(val)
        }
      })
      vg.append(vl, pw.root)

      const lg = document.createElement('div')
      lg.className = 'field-group'
      const ll = document.createElement('label')
      ll.htmlFor = lid
      ll.className = 'field-label'
      ll.textContent = 'Add To'
      const loc = document.createElement('select')
      loc.id = lid
      loc.disabled = isReadOnly
      for (const [val, txt] of [
        ['header', 'Header'],
        ['query', 'Query Parameter']
      ]) {
        const o = document.createElement('option')
        o.value = val
        o.textContent = txt
        o.selected = auth.in === val
        loc.append(o)
      }
      lg.append(ll, loc)

      const syncKey = (valOverride?: string) =>
        commit(
          {
            ...gqlDoc,
            auth: {
              type: 'apikey',
              key: k.value,
              value: valOverride ?? pw.input.value,
              in: loc.value === 'query' ? 'query' : 'header'
            }
          },
          true,
          450
        )
      k.addEventListener('input', () => syncKey())
      loc.addEventListener('change', () => syncKey())
      checkRaw(auth.value)
      content.append(kg, vg, lg, rawWarn)
    }
    const tip = document.createElement('p')
    tip.className = 'muted'
    tip.style.margin = '4px 0 0'
    tip.textContent =
      'Saved via # @auth directives in this .graphql file and used for both Send and Introspect.'
    content.append(tip)
  } else if (leftTab === 'schema') {
    if (introspecting) {
      const loading = document.createElement('div')
      loading.className = 'empty-state card'
      loading.setAttribute('aria-live', 'polite')
      loading.append(createIcon('spinner', 18))
      const span = document.createElement('span')
      span.textContent = 'Introspecting GraphQL schema…'
      loading.append(span)
      content.append(loading)
    } else if (!schema) {
      const empty = document.createElement('div')
      empty.className = 'empty-state card'
      const strong = document.createElement('strong')
      strong.textContent = 'No schema loaded yet'
      const span = document.createElement('span')
      span.textContent =
        'Click Introspect above to fetch Queries, Mutations, and Types from your endpoint.'
      empty.append(strong, span)
      content.append(empty)
    } else {
      const filterInp = document.createElement('input')
      filterInp.type = 'search'
      filterInp.placeholder = 'Filter queries, mutations, or types…'
      filterInp.setAttribute('aria-label', 'Filter GraphQL schema')
      filterInp.value = schemaFilter

      const resultsBox = document.createElement('div')
      resultsBox.className = 'stack'

      const renderSchemaResults = () => {
        resultsBox.textContent = ''
        if (!schema) return
        const q = schemaFilter.trim().toLowerCase()
        let renderedAny = false

        const addSection = (kind: 'query' | 'mutation', list: typeof schema.queries) => {
          const filtered = list.filter((f) => !q || f.name.toLowerCase().includes(q))
          if (filtered.length === 0) return
          renderedAny = true
          const hdr = document.createElement('strong')
          hdr.style.fontSize = '0.75rem'
          hdr.textContent = `${kind === 'query' ? 'Queries' : 'Mutations'} (${filtered.length})`
          resultsBox.append(hdr)
          for (const f of filtered.slice(0, 40)) {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'list-item sm'
            btn.disabled = isReadOnly
            const badge = document.createElement('span')
            badge.className = `badge ${kind === 'query' ? 'm-GET' : 'm-POST'}`
            badge.textContent = kind === 'query' ? 'Q' : 'M'
            const nameSpan = document.createElement('span')
            nameSpan.className = 'mono truncate grow'
            const args = f.args.map((a) => `${a.name}: ${a.type}`).join(', ')
            nameSpan.textContent = args ? `${f.name}(${args})` : f.name
            const retSpan = document.createElement('span')
            retSpan.className = 'mono muted'
            retSpan.textContent = f.returnType
            btn.append(badge, nameSpan, retSpan)

            btn.addEventListener('click', async () => {
              if (isReadOnly) return
              const currentNorm = gqlDoc.query.replace(/\s+/g, '')
              if (currentNorm && currentNorm !== STARTER_QUERY_NORM) {
                const ok = await confirmActionDialog({
                  title: `Replace query with ${f.name}?`,
                  message:
                    'Your current GraphQL operation will be replaced. You can undo with Ctrl+Z if needed.',
                  confirmLabel: 'Replace Query'
                })
                if (!ok) return
              }
              const opDef = f.args.length
                ? `(${f.args.map((a) => `$${a.name}: ${a.type}`).join(', ')})`
                : ''
              const callArgs = f.args.length
                ? `(${f.args.map((a) => `${a.name}: $${a.name}`).join(', ')})`
                : ''
              const selSet = buildSelectionSet(f.returnType)
              let nextVars = gqlDoc.variables
              if (f.args.length > 0) {
                const stub: Record<string, null> = {}
                for (const a of f.args) stub[a.name] = null
                nextVars = JSON.stringify(stub, null, 2)
              }
              commit({
                ...gqlDoc,
                query: `${kind} ${f.name}${opDef} {\n  ${f.name}${callArgs}${selSet}\n}`,
                variables: nextVars
              })
              leftTab = 'query'
              renderLeftPane()
            })
            resultsBox.append(btn)
          }
          if (filtered.length > 40) {
            resultsBox.append(
              renderTruncationNotice(40, filtered.length, kind === 'query' ? 'queries' : 'mutations')
            )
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
          renderedAny = true
          const tHdr = document.createElement('strong')
          tHdr.style.fontSize = '0.75rem'
          tHdr.textContent = `Types (${matchingTypes.length})`
          resultsBox.append(tHdr)
          for (const t of matchingTypes.slice(0, 30)) {
            const card = document.createElement('div')
            card.className = 'card'
            card.style.padding = '7px 9px'
            const title = document.createElement('div')
            title.className = 'row'
            const kBadge = document.createElement('span')
            kBadge.className = 'badge m-PUT'
            kBadge.textContent = t.kind
            const nEl = document.createElement('strong')
            nEl.className = 'mono'
            nEl.textContent = t.name
            title.append(kBadge, nEl)
            const fields = document.createElement('div')
            fields.className = 'mono muted'
            fields.style.cssText = 'font-size:0.72rem;margin-block-start:4px;'
            fields.textContent = t.fields.join(', ')
            card.append(title, fields)
            resultsBox.append(card)
          }
          if (matchingTypes.length > 30) {
            resultsBox.append(renderTruncationNotice(30, matchingTypes.length, 'types'))
          }
        }

        if (!renderedAny) {
          const noMatch = document.createElement('div')
          noMatch.className = 'empty-state card'
          noMatch.textContent = `No queries, mutations, or types matching "${schemaFilter}".`
          resultsBox.append(noMatch)
        }
      }

      const debouncedSchemaFilter = debounce(() => {
        schemaFilter = filterInp.value
        renderSchemaResults()
      }, 150)
      filterInp.addEventListener('input', debouncedSchemaFilter)
      renderSchemaResults()
      content.append(filterInp, resultsBox)
    }
  }

  leftPane.append(content)
  syncTablistRoving(tablist)
}

function renderRightPane(): void {
  rightPane.textContent = ''
  resSearchInputEl = null

  if (sending) {
    const e = document.createElement('div')
    e.className = 'empty-state'
    e.setAttribute('aria-live', 'polite')
    e.append(createIcon('spinner', 18))
    const msg = document.createElement('span')
    msg.textContent = 'Sending GraphQL operation… click Cancel to abort.'
    e.append(msg)
    rightPane.append(e)
    return
  }
  if (!lastResponse) {
    const e = document.createElement('div')
    e.className = 'empty-state'
    const strong = document.createElement('strong')
    strong.textContent = 'GraphQL Studio Ready'
    const span = document.createElement('span')
    span.append(document.createTextNode('Press Send or '))
    const kbd = document.createElement('kbd')
    kbd.textContent = 'Ctrl / Cmd + Enter'
    span.append(
      kbd,
      document.createTextNode(' to execute, or click Introspect to browse Queries, Mutations & Types.')
    )
    e.append(strong, span)
    rightPane.append(e)
    return
  }

  const r = lastResponse
  const gqlErrors = detectGraphqlErrors(r.body)
  const isErrorOutcome = r.status === 0 || r.status >= 400 || gqlErrors.length > 0

  const head = document.createElement('div')
  head.className = 'pane-head'
  const line1 = document.createElement('div')
  line1.className = 'row wrap'

  const stInfo = formatStatusBadge(r)
  const stBadge = document.createElement('span')
  stBadge.className = `badge ${gqlErrors.length > 0 ? 'st-5xx' : stInfo.className}`
  stBadge.textContent =
    gqlErrors.length > 0
      ? `${r.status} · ${plural(gqlErrors.length, 'GraphQL error')}`
      : stInfo.label

  const metaSpan = document.createElement('span')
  metaSpan.className = 'mono muted'
  metaSpan.textContent = `${r.timing.totalMs} ms · ${formatBytes(r.sizeBytes)}`
  const spacer = document.createElement('span')
  spacer.className = 'spacer'

  const agentMenu = createPopupMenu({
    triggerIcon: 'sparkle',
    triggerLabel: isErrorOutcome ? 'Debug with Agent' : 'Agent',
    triggerTrailingIcon: 'chevronDown',
    triggerAriaLabel: 'Coding agent handoff actions',
    triggerTitle: 'Preview redacted brief and hand off to coding agent',
    triggerClass: 'sm',
    items: [
      {
        label: 'Debug with Agent',
        icon: 'sparkle',
        onSelect: () => stageAgentHandoff('debug')
      },
      {
        label: 'Generate Types',
        onSelect: () => stageAgentHandoff('types')
      },
      {
        label: 'Write Tests',
        onSelect: () => stageAgentHandoff('tests')
      },
      { kind: 'separator' },
      {
        label: 'Copy Redacted Brief',
        icon: 'shieldCheck',
        onSelect: async () => {
          if (!lastEntry) return
          try {
            const { prompt } = await orca.plugin.request('agent.buildBrief', {
              goal: isErrorOutcome ? 'debug' : 'explain',
              entry: lastEntry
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
  line1.append(stBadge, metaSpan, spacer, agentMenu.wrap)
  head.append(line1)

  const opName = extractOperationName(gqlDoc.query)
  const targetUrlForKey = lastEntry?.resolvedUrl || gqlDoc.endpoint
  const key = `${endpointContractKey('POST', targetUrlForKey)}#${opName}`
  const pinnedGolden = goldens.find((g) => g.key === key)
  const contractReport = pinnedGolden ? compareAgainstGolden(pinnedGolden, r) : null

  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'GraphQL response views')
  const rTabs: { id: typeof rightTab; label: string; icon?: 'check' | 'alert' }[] = [
    { id: 'body', label: 'Body' },
    { id: 'headers', label: `Headers (${Object.keys(r.headers).length})` },
    { id: 'timing', label: 'Timing' },
    { id: 'diff', label: 'Diff' },
    {
      id: 'contract',
      label: contractReport
        ? contractReport.breakingCount > 0
          ? `Contract (${contractReport.breakingCount})`
          : 'Contract'
        : 'Contract',
      icon: contractReport
        ? contractReport.breakingCount > 0
          ? 'alert'
          : 'check'
        : undefined
    }
  ]
  for (const t of rTabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = `gql-right-${t.id}`
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === rightTab))
    const txt = document.createElement('span')
    txt.textContent = t.label
    btn.append(txt)
    if (t.icon) btn.append(createIcon(t.icon, 12))
    btn.addEventListener('click', () => {
      rightTab = t.id
      renderRightPane()
    })
    tablist.append(btn)
  }
  enableTablistKeyboard(tablist)

  const bodyWrap = document.createElement('div')
  bodyWrap.className = 'scroll pane-body'
  bodyWrap.setAttribute('role', 'tabpanel')
  bodyWrap.setAttribute('aria-labelledby', `gql-right-${rightTab}`)

  if (r.error) {
    const errBox = document.createElement('div')
    errBox.className = 'card'
    errBox.style.borderColor = 'var(--as-err)'
    errBox.setAttribute('role', 'alert')
    const msg = document.createElement('div')
    msg.style.fontWeight = '600'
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

  if (gqlErrors.length > 0 && rightTab === 'body') {
    const gErrCard = document.createElement('div')
    gErrCard.className = 'card stack-sm'
    gErrCard.style.borderColor = 'var(--as-err)'
    gErrCard.setAttribute('role', 'alert')
    const gTitle = document.createElement('strong')
    gTitle.style.color = 'var(--as-err)'
    gTitle.textContent = `${plural(gqlErrors.length, 'GraphQL error')} returned in response`
    gErrCard.append(gTitle)
    for (const errMsg of gqlErrors.slice(0, 5)) {
      const item = document.createElement('div')
      item.className = 'mono'
      item.textContent = `• ${errMsg}`
      gErrCard.append(item)
    }
    bodyWrap.append(gErrCard)
  }

  if (rightTab === 'body') {
    if (r.bodyTruncated) {
      const trunc = document.createElement('div')
      trunc.className = 'field-warn'
      trunc.append(createIcon('alert', 14))
      const tt = document.createElement('span')
      tt.textContent = `Response body exceeded 512 KB capture cap (${formatBytes(r.sizeBytes)}); preview is truncated.`
      trunc.append(tt)
      bodyWrap.append(trunc)
    }

    const tools = document.createElement('div')
    tools.className = 'row wrap'
    const fmtSeg = document.createElement('div')
    fmtSeg.className = 'segmented'
    const prettyBtn = document.createElement('button')
    prettyBtn.type = 'button'
    prettyBtn.setAttribute('aria-pressed', String(prettyJson))
    prettyBtn.textContent = 'Pretty'
    prettyBtn.addEventListener('click', () => {
      if (prettyJson) return
      prettyJson = true
      renderRightPane()
    })
    const rawBtn = document.createElement('button')
    rawBtn.type = 'button'
    rawBtn.setAttribute('aria-pressed', String(!prettyJson))
    rawBtn.textContent = 'Raw'
    rawBtn.addEventListener('click', () => {
      if (!prettyJson) return
      prettyJson = false
      renderRightPane()
    })
    fmtSeg.append(prettyBtn, rawBtn)

    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'sm ghost'
    copyBtn.textContent = 'Copy Body'
    copyBtn.addEventListener('click', async () => {
      await copyText(r.body)
      showToast('Response body copied', 'ok')
    })

    const saveBtn = document.createElement('button')
    saveBtn.type = 'button'
    saveBtn.className = 'sm ghost'
    saveBtn.textContent = 'Save…'
    saveBtn.addEventListener('click', async () => {
      if (!orca.files?.saveAs) {
        showToast('Save dialog is available in Orca desktop.', 'info')
        return
      }
      try {
        await orca.files.saveAs({
          suggestedName: 'graphql-response.json',
          mimeType: 'application/json',
          data: prettyJson ? tryFormatJson(r.body).formatted : r.body
        })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to save response', 'err')
      }
    })

    const searchInp = document.createElement('input')
    searchInp.type = 'search'
    searchInp.placeholder = 'Filter response lines…'
    searchInp.setAttribute('aria-label', 'Filter response lines')
    searchInp.value = responseSearch
    searchInp.style.flex = '1 1 120px'
    resSearchInputEl = searchInp
    tools.append(fmtSeg, copyBtn, saveBtn, searchInp)
    bodyWrap.append(tools)

    const fullText = prettyJson ? tryFormatJson(r.body).formatted : r.body
    const cachedLines = fullText.split('\n')

    const pickSlot = document.createElement('div')
    const renderPickBar = () => {
      pickSlot.textContent = ''
      if (!pickedGqlLeaf) return
      const leaf = pickedGqlLeaf
      const bar = document.createElement('div')
      bar.className = 'json-action-bar'
      const code = document.createElement('code')
      code.className = 'mono truncate grow'
      code.textContent = `${leaf.path} = ${leaf.displayValue.slice(0, 32)}`
      const cpPath = document.createElement('button')
      cpPath.type = 'button'
      cpPath.className = 'sm'
      cpPath.textContent = 'Copy Path'
      cpPath.addEventListener('click', async () => {
        await copyText(leaf.path)
        showToast(`Copied ${leaf.path}`, 'ok')
      })
      const cpVal = document.createElement('button')
      cpVal.type = 'button'
      cpVal.className = 'sm ghost'
      cpVal.textContent = 'Copy Value'
      cpVal.addEventListener('click', async () => {
        await copyText(leaf.displayValue)
        showToast('Copied field value', 'ok')
      })
      const closeBtn = createIconButton({
        icon: 'close',
        label: 'Close selected JSON field',
        onClick: () => {
          pickedGqlLeaf = null
          renderPickBar()
        }
      })
      bar.append(code, cpPath, cpVal, closeBtn)
      pickSlot.append(bar)
    }
    renderPickBar()
    bodyWrap.append(pickSlot)

    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.flex = '1 1 auto'

    const renderBodyPre = () => {
      const q = responseSearch.trim().toLowerCase()
      if (!q) {
        renderHighlightedJson(
          pre,
          fullText,
          prettyJson
            ? (leaf) => {
                pickedGqlLeaf = leaf
                renderPickBar()
              }
            : undefined
        )
        return
      }
      const matching = cachedLines.filter((line) => line.toLowerCase().includes(q)).join('\n')
      pre.textContent = matching || `No lines matching "${responseSearch}".`
    }
    const debouncedBodyFilter = debounce(() => {
      responseSearch = searchInp.value
      renderBodyPre()
    }, 160)
    searchInp.addEventListener('input', debouncedBodyFilter)
    renderBodyPre()
    bodyWrap.append(pre)
  } else if (rightTab === 'headers') {
    if (r.redirects.length > 0) {
      const redBox = document.createElement('div')
      redBox.className = 'card stack-sm'
      const rTitle = document.createElement('strong')
      rTitle.textContent = `Redirects (${r.redirects.length})`
      redBox.append(rTitle)
      for (const hop of r.redirects) {
        const p = document.createElement('div')
        p.className = 'mono muted'
        p.textContent = `${hop.status}: ${hop.from} → ${hop.to}`
        redBox.append(p)
      }
      bodyWrap.append(redBox)
    }
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.textContent =
      Object.entries(r.headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n') || '(no headers)'
    bodyWrap.append(pre)
  } else if (rightTab === 'timing') {
    bodyWrap.append(renderTimingWaterfall(r.timing))
  } else if (rightTab === 'diff') {
    const others = history.filter((h) => h.id !== lastEntry?.id)
    if (others.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = 'Run another query to diff responses.'
      bodyWrap.append(empty)
    } else {
      const sel = document.createElement('select')
      sel.setAttribute('aria-label', 'Baseline response to diff against')
      for (const h of others) {
        const opt = document.createElement('option')
        opt.value = h.id
        opt.textContent = `${h.name} (${h.response.status || 'ERR'}) · ${formatTimeAgo(h.response.timestamp)}`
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
        const rightBody = lastEntry ? lastEntry.response.body : r.body
        bodyWrap.append(
          renderDiffView({
            leftBody: base.response.body,
            rightBody,
            maxLines: 600
          })
        )
      }
    }
  } else if (rightTab === 'contract') {
    bodyWrap.append(
      renderContractView({
        pinnedGolden,
        contractReport,
        onPin: async () => {
          try {
            const res = await orca.plugin.request('golden.save', {
              snapshot: {
                key,
                name: `GraphQL ${opName}`,
                method: 'POST',
                url: targetUrlForKey,
                status: r.status,
                body: r.body,
                savedAt: Date.now()
              }
            })
            goldens = res.snapshots
            showToast('Golden contract snapshot pinned', 'ok')
            renderRightPane()
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to save golden snapshot', 'err')
          }
        },
        onRemove: async () => {
          try {
            const res = await orca.plugin.request('golden.delete', { key })
            goldens = res.snapshots
            showToast('Golden snapshot removed', 'info')
            renderRightPane()
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to remove snapshot', 'err')
          }
        },
        onFixWithAgent: (summary) => stageAgentHandoff('contract', summary)
      })
    )
  }

  rightPane.append(head, tablist, bodyWrap)
  syncTablistRoving(tablist)
}

window.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return
  const mod = e.ctrlKey || e.metaKey
  if (mod && e.key === 'Enter') {
    e.preventDefault()
    void sendQuery()
  } else if (mod && e.key.toLowerCase() === 'l') {
    e.preventDefault()
    epInpEl?.focus()
    epInpEl?.select()
  } else if (mod && e.key.toLowerCase() === 'f' && resSearchInputEl) {
    e.preventDefault()
    resSearchInputEl.focus()
    resSearchInputEl.select()
  } else if (mod && !e.shiftKey && e.key.toLowerCase() === 'z') {
    if (isReadOnly || isTextInputFocused()) return
    const prev = undoStack.undo()
    if (prev) {
      e.preventDefault()
      commit(prev, false)
      renderTopBar()
      renderLeftPane()
    }
  } else if (mod && ((e.shiftKey && e.key.toLowerCase() === 'z') || e.key.toLowerCase() === 'y')) {
    if (isReadOnly || isTextInputFocused()) return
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
  try {
    session = await startGraphqlEditorSession()
  } catch (err) {
    renderBootErrorCard(
      main,
      err instanceof Error ? err.message : 'Failed to connect to Orca editor host.',
      () => void boot()
    )
    return
  }

  isReadOnly = session.readOnly
  gqlDoc = session.value
  undoStack.reset(gqlDoc)
  session.onReplace((next) => {
    gqlDoc = next
    undoStack.reset(next)
    renderTopBar()
    renderLeftPane()
    renderRightPane()
  })

  renderTopBar()
  renderLeftPane()
  renderRightPane()

  orca.plugin.on('workspace.updated', (snap) => {
    workspace = snap
    updateTopBarControls()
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

  if (
    snapRes.status === 'rejected' ||
    histRes.status === 'rejected' ||
    goldRes.status === 'rejected'
  ) {
    showToast('Some workspace data could not be loaded. Operations still work.', 'warn')
  }

  const match = history.find(
    (h) => h.method === 'POST' && (h.url === gqlDoc.endpoint || h.resolvedUrl === gqlDoc.endpoint)
  )
  if (match && !lastResponse) {
    lastEntry = match
    lastResponse = match.response
  }
  updateTopBarControls()
  renderRightPane()
}

void boot()
