import '../protocol'
import {
  renderSentWireSection,
  renderTimingPopoverTrigger,
  renderTimingTab
} from '../editor/views/telemetry-view'
import {
  authSchemeLabel,
  cancelAllTokenFetches,
  cancelPendingAuthFlows,
  renderAuthPanel
} from '../shared/auth-panel'
import { CODEGEN_TARGETS, generateCodeSnippet } from '../shared/codegen'
import { createCommandPalette, type CommandPaletteItem } from '../shared/command-palette'
import { compareAgainstGolden, endpointContractKey } from '../shared/contract-diff'
import { tryFormatJson } from '../shared/diff'
import {
  classifyEnvTone,
  createEmptyStateGraphic,
  createEnvDot,
  createJwtAnatomyCard
} from '../shared/graphics'
import { openStudioGuideModal } from '../shared/guide-modal'
import { createUndoHistory, resolveTemplate } from '../shared/http-parser'
import { createIcon, createTabLabel, formatShortcut, type IconName } from '../shared/icons'
import {
  enableTablistKeyboard,
  type JsonPathLeaf,
  renderHighlightedJson,
  syncTablistRoving
} from '../shared/json-highlight'
import {
  detectJwtInResponse,
  downloadResponseBody,
  renderInteractiveJsonTree
} from '../shared/response-preview'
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
  copyWithFeedback,
  createCheckboxHitbox,
  createIconButton,
  createPopupMenu,
  createSplitResizer,
  debounce,
  detectGraphqlErrors,
  humanizeAgent,
  humanizeGoal,
  nextUid,
  openAgentHandoffDialog,
  plural,
  renderBootErrorCard,
  renderContractView,
  renderDiffView,
  renderHttpStatusBadgeWithExplainer,
  wireDialogLightDismissFallback
} from '../shared/ui-components'
import { type GraphqlDocument, listGraphqlOperations, startGraphqlEditorSession } from './sync'
import {
  type GraphqlOpKind,
  renderSchemaExplorer,
  type SchemaExplorerSection
} from './views/schema-explorer'
import {
  applyGraphqlSubEvent,
  createGraphqlSubscriptionState,
  isSubscriptionOperation,
  refreshGraphqlSubFeedInPlace,
  renderGraphqlSubscriptionsView,
  startGraphqlSubscription,
  stopGraphqlSubscription
} from './views/subscriptions-view'

mountStudioStyles('GraphQL Studio — API Studio')

const STARTER_QUERY_NORM = 'query{__typename}'
const SPLIT_LAYOUT_KEY = 'api-studio.gqlSplitLayout'
type SplitLayoutMode = 'horizontal' | 'vertical' | 'focus-res'

function loadSplitLayout(): SplitLayoutMode {
  try {
    const saved = localStorage.getItem(SPLIT_LAYOUT_KEY)
    if (saved === 'vertical' || saved === 'focus-res' || saved === 'horizontal') {
      return saved
    }
  } catch {
    // ignore storage restriction
  }
  return 'horizontal'
}

let gqlDoc: GraphqlDocument = {
  endpoint: 'http://localhost:4000/graphql',
  headers: [],
  auth: { type: 'none' },
  variables: '{}',
  query: 'query {\n  __typename\n}'
}
let undoStack = createUndoHistory(gqlDoc)
let leftTab: 'query' | 'headers' | 'auth' | 'schema' = 'query'
let rightTab: 'body' | 'headers' | 'timing' | 'diff' | 'contract' | 'subscriptions' = 'body'
let narrowPane: 'request' | 'response' = 'request'
let splitLayout: SplitLayoutMode = loadSplitLayout()
let responseViewMode: 'pretty' | 'tree' | 'raw' = 'pretty'
let jwtInspectResponseTs: number | null = null
let responseSearch = ''
let schemaFilter = ''
let schemaSection: SchemaExplorerSection = 'all'
let selectedOperationName = ''
let codegenLang: CodegenTarget = 'fetch'
let codegenMaskSecrets = true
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
let confirmingProd = false
let pendingRightPaneRerender = false
let activeAbort: AbortController | null = null
let lastEntry: HistoryEntry | null = null
let lastResponse: HttpResponseRecord | null = null
let isReadOnly = false
let session: Awaited<ReturnType<typeof startGraphqlEditorSession>> | null = null
const subState = createGraphqlSubscriptionState()
let subFeedRafId: number | null = null

let epInpEl: HTMLInputElement | null = null
let opSelEl: HTMLSelectElement | null = null
let envDotSlotEl: HTMLSpanElement | null = null
let envSelEl: HTMLSelectElement | null = null
let prodPillEl: HTMLSpanElement | null = null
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
const srH1 = document.createElement('h1')
srH1.className = 'sr-only'
srH1.textContent = 'API Studio GraphQL Studio'
main.append(srH1)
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

function applySplitLayout(mode: SplitLayoutMode, persist = false): void {
  splitLayout = mode
  split.classList.toggle('layout-vertical', mode === 'vertical')
  split.classList.toggle('layout-focus-res', mode === 'focus-res')
  if (mode === 'focus-res') {
    narrowPane = 'response'
    split.dataset.narrowPane = narrowPane
  }
  if (persist) {
    try {
      localStorage.setItem(SPLIT_LAYOUT_KEY, mode)
    } catch {
      // ignore storage restriction
    }
  }
}

applySplitLayout(splitLayout, false)

function resolveSelectedOperationName(): string | undefined {
  const ops = listGraphqlOperations(gqlDoc.query)
  if (ops.length === 0) {
    selectedOperationName = ''
    return undefined
  }
  if (selectedOperationName && ops.some((o) => o.name === selectedOperationName)) {
    return selectedOperationName
  }
  selectedOperationName = ops[0].name
  return selectedOperationName
}

function isActiveOperationSubscription(): boolean {
  const ops = listGraphqlOperations(gqlDoc.query)
  const opName = resolveSelectedOperationName()
  if (opName) {
    const found = ops.find((o) => o.name === opName)
    if (found) return found.kind === 'subscription'
  }
  return isSubscriptionOperation(gqlDoc.query, opName)
}

function isActiveOperationMutation(): boolean {
  const ops = listGraphqlOperations(gqlDoc.query)
  const opName = resolveSelectedOperationName()
  if (opName) {
    const found = ops.find((o) => o.name === opName)
    if (found) return found.kind === 'mutation'
  }
  const stripped = gqlDoc.query.replace(/#[^\n]*/g, '')
  return /^\s*mutation\b/.test(stripped)
}

function openGraphqlGuide(initialTab: 'protocols' | 'shortcuts' = 'protocols'): void {
  openStudioGuideModal({
    context: 'graphql-editor',
    version: '2.0.2',
    initialTab
  })
}

function mergeSampleVariables(existingText: string, sampleVarsJson: string): string {
  const trimmedSample = (sampleVarsJson || '').trim()
  if (!trimmedSample || trimmedSample === '{}') return existingText
  let sampleObj: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(trimmedSample)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return existingText
    sampleObj = parsed as Record<string, unknown>
  } catch {
    return existingText
  }
  if (Object.keys(sampleObj).length === 0) return existingText

  let existingObj: Record<string, unknown> = {}
  const trimmedExisting = (existingText || '').trim()
  if (trimmedExisting && trimmedExisting !== '{}') {
    try {
      const parsed: unknown = JSON.parse(trimmedExisting)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existingObj = parsed as Record<string, unknown>
      }
    } catch {
      existingObj = {}
    }
  }

  const merged: Record<string, unknown> = { ...existingObj }
  for (const [k, v] of Object.entries(sampleObj)) {
    if (!(k in merged) || merged[k] === null || merged[k] === undefined) {
      merged[k] = v
    }
  }
  return JSON.stringify(merged, null, 2)
}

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
  const chosenOp = resolveSelectedOperationName()
  const opName = chosenOp || extractOperationName(gqlDoc.query)
  const displayName = opName !== 'anonymous' ? `GQL ${opName}` : 'GraphQL Query'
  const payload: Record<string, unknown> = { query: gqlDoc.query }
  if (chosenOp) payload.operationName = chosenOp
  if (variables !== undefined) payload.variables = variables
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
  dlg.setAttribute('closedby', 'any')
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
  h1.textContent = 'Generate GraphQL Client Code (14 Languages)'

  const sel = document.createElement('select')
  sel.setAttribute('aria-label', 'Target language')
  for (const target of CODEGEN_TARGETS) {
    const opt = document.createElement('option')
    opt.value = target.id
    opt.textContent = target.label
    opt.selected = target.id === codegenLang
    sel.append(opt)
  }
  head.append(h1, sel)

  const maskRow = document.createElement('label')
  maskRow.className = 'row'
  maskRow.style.cssText = 'font-size:0.75rem;min-block-size:24px;cursor:pointer;'
  const maskCb = document.createElement('input')
  maskCb.type = 'checkbox'
  maskCb.checked = codegenMaskSecrets
  maskCb.setAttribute('aria-label', 'Mask secrets in generated code')
  const maskTxt = document.createElement('span')
  maskTxt.className = 'muted'
  maskTxt.textContent = 'Mask secrets (redact API keys, tokens, cookies & credentials)'
  maskRow.append(maskCb, maskTxt)

  const out = document.createElement('pre')
  out.className = 'code-view'
  out.style.maxBlockSize = '320px'

  const envProfile = (Array.isArray(workspace?.environments) ? workspace.environments : []).find((e) => e.name === workspace?.activeEnv)
  const vars = envProfile?.variables || {}
  const reqBlock = buildGraphqlRequestBlock()
  const update = () => {
    codegenLang = sel.value as CodegenTarget
    codegenMaskSecrets = maskCb.checked
    out.textContent = generateCodeSnippet(codegenLang, reqBlock, vars, undefined, {
      maskSecrets: codegenMaskSecrets
    })
  }
  sel.addEventListener('change', update)
  maskCb.addEventListener('change', update)
  update()

  const footer = document.createElement('div')
  footer.className = 'row'
  footer.style.justifyContent = 'flex-end'
  const cp = document.createElement('button')
  cp.type = 'button'
  cp.className = 'primary'
  cp.append(createIcon('copy', 13))
  const cpLabel = document.createElement('span')
  cpLabel.textContent = 'Copy Code'
  cp.append(cpLabel)
  cp.addEventListener('click', () => {
    void copyWithFeedback(cp, out.textContent || '', `Copied ${codegenLang} snippet`)
  })
  const closeBtn = document.createElement('button')
  closeBtn.type = 'submit'
  closeBtn.value = 'close'
  closeBtn.textContent = 'Close'
  footer.append(cp, closeBtn)

  form.append(head, maskRow, out, footer)
  dlg.append(form)
  document.body.append(dlg)
  wireDialogLightDismissFallback(dlg)
  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
    dlg.remove()
  })
  dlg.showModal()
}

function buildGqlCommandItems(): CommandPaletteItem[] {
  const isSub = isActiveOperationSubscription()
  const items: CommandPaletteItem[] = [
    {
      id: 'gql-exec',
      group: 'Actions',
      label: subState.starting
        ? 'Cancel Starting Subscription'
        : subState.activeSubId
          ? 'Stop Active Subscription'
          : isSub
            ? 'Start GraphQL Subscription'
            : 'Send GraphQL Operation',
      shortcut: 'Mod+Enter',
      icon: isSub ? 'radio' : 'play',
      run: () => void executePrimaryAction()
    },
    {
      id: 'gql-introspect',
      group: 'Actions',
      label: introspecting ? 'Cancel Schema Introspection' : 'Introspect GraphQL Schema',
      icon: 'compass',
      keywords: ['schema', 'queries', 'mutations', 'subscriptions'],
      run: () => void runIntrospect()
    },
    {
      id: 'gql-codegen',
      group: 'Actions',
      label: 'Generate Client Code (14 Languages)',
      icon: 'code',
      keywords: ['curl', 'fetch', 'python', 'go', 'rust'],
      run: () => openGqlCodegenDialog()
    },
    {
      id: 'gql-guide',
      group: 'Actions',
      label: 'Open API Studio Guide',
      icon: 'bookOpen',
      keywords: ['help', 'docs', 'guide', 'protocols', 'quickstart', 'shortcuts'],
      run: () => openGraphqlGuide('protocols')
    },
    {
      id: 'gql-help',
      group: 'Actions',
      label: 'Shortcuts & Directive Reference',
      icon: 'help',
      keywords: ['keyboard', 'keys', 'security'],
      run: () => openGraphqlGuide('shortcuts')
    },
    {
      id: 'gql-tab-schema',
      group: 'Navigation',
      label: 'Open Schema Explorer Tab',
      icon: 'bookOpen',
      run: () => {
        leftTab = 'schema'
        renderLeftPane()
      }
    },
    {
      id: 'gql-tab-auth',
      group: 'Navigation',
      label: 'Open Auth Settings Tab',
      icon: 'shield',
      run: () => {
        leftTab = 'auth'
        renderLeftPane()
      }
    },
    {
      id: 'gql-tab-subs',
      group: 'Navigation',
      label: 'Open Live Subscriptions Feed',
      icon: 'zap',
      run: () => {
        rightTab = 'subscriptions'
        narrowPane = 'response'
        split.dataset.narrowPane = narrowPane
        renderTopBar()
        renderRightPane()
      }
    },
    {
      id: 'gql-layout-h',
      group: 'Layout',
      label: 'Layout: Horizontal Split',
      icon: 'splitHorizontal',
      run: () => {
        applySplitLayout('horizontal', true)
        renderTopBar()
      }
    },
    {
      id: 'gql-layout-v',
      group: 'Layout',
      label: 'Layout: Vertical Stack',
      icon: 'splitVertical',
      run: () => {
        applySplitLayout('vertical', true)
        renderTopBar()
      }
    },
    {
      id: 'gql-layout-res',
      group: 'Layout',
      label: 'Layout: Focus Response Pane',
      icon: 'maximize',
      run: () => {
        applySplitLayout('focus-res', true)
        renderTopBar()
      }
    }
  ]

  if (lastEntry) {
    items.push({
      id: 'gql-agent',
      group: 'Actions',
      label: 'Hand Off Active Response to Coding Agent',
      icon: 'sparkle',
      run: () => stageAgentHandoff('debug')
    })
  }

  for (const op of listGraphqlOperations(gqlDoc.query)) {
    const tag = op.kind === 'mutation' ? 'M' : op.kind === 'subscription' ? 'S' : 'Q'
    const cls = op.kind === 'mutation' ? 'm-POST' : op.kind === 'subscription' ? 'm-PATCH' : 'm-GET'
    items.push({
      id: `gql-op:${op.kind}:${op.name}`,
      group: 'Operations in File',
      label: op.name,
      badge: tag,
      badgeClass: cls,
      keywords: [op.kind],
      run: () => {
        selectedOperationName = op.name
        updateTopBarControls()
        if (op.kind === 'subscription') {
          rightTab = 'subscriptions'
          renderRightPane()
        }
      }
    })
  }

  for (const env of workspace?.environments || []) {
    const isActive = env.name === workspace?.activeEnv
    items.push({
      id: `gql-env:${env.name}`,
      group: 'Environments',
      label: `Switch Environment: ${env.name}`,
      badge: isActive ? 'Active' : env.source,
      badgeClass: isActive ? 'st-2xx' : 'm-HEAD',
      tone: classifyEnvTone(env.name),
      run: async () => {
        await orca.plugin.request('env.select', { name: env.name })
        if (workspace) workspace = { ...workspace, activeEnv: env.name }
        updateTopBarControls()
        showToast(`Switched environment to ${env.name}`, 'ok')
      }
    })
  }

  return items
}

const gqlCommandPalette = createCommandPalette(() => buildGqlCommandItems(), {
  placeholder: 'Run query, introspect, switch operation or env…',
  ariaLabel: 'GraphQL Studio command palette'
})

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

async function insertSchemaSnippet(
  snippet: string,
  sampleVarsJson: string,
  kind: GraphqlOpKind,
  fieldName: string
): Promise<void> {
  if (isReadOnly) return
  const currentNorm = gqlDoc.query.replace(/\s+/g, '')
  if (currentNorm && currentNorm !== STARTER_QUERY_NORM) {
    const ok = await confirmActionDialog({
      title: `Replace query with ${fieldName}?`,
      message: `Your current GraphQL operation will be replaced. You can undo with ${formatShortcut('Mod+Z')} if needed.`,
      confirmLabel: 'Replace Operation'
    })
    if (!ok) return
  }
  const nextVars = mergeSampleVariables(gqlDoc.variables, sampleVarsJson)
  selectedOperationName = fieldName
  commit({
    ...gqlDoc,
    query: snippet,
    variables: nextVars
  })
  leftTab = 'query'
  if (kind === 'subscription') {
    rightTab = 'subscriptions'
  }
  renderTopBar()
  renderLeftPane()
  renderRightPane()
}

function updateUrlPreview(): void {
  if (!urlPreviewEl) return
  urlPreviewEl.textContent = ''
  if (!gqlDoc.endpoint.includes('{{')) {
    urlPreviewEl.style.display = 'none'
    urlPreviewEl.classList.remove('has-unresolved')
    return
  }
  const envProfile = (Array.isArray(workspace?.environments) ? workspace.environments : []).find((e) => e.name === workspace?.activeEnv)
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
  const activeEnv = workspace?.activeEnv || 'default'
  const isProd = classifyEnvTone(activeEnv) === 'prod'
  const isMutation = isActiveOperationMutation()
  const modEnterLabel = formatShortcut('Mod+Enter')

  if (opSelEl) {
    const ops = listGraphqlOperations(gqlDoc.query)
    const activeOp = resolveSelectedOperationName()
    if (ops.length >= 2) {
      opSelEl.style.display = ''
      opSelEl.textContent = ''
      for (const op of ops) {
        const opt = document.createElement('option')
        opt.value = op.name
        const tag = op.kind === 'mutation' ? 'M' : op.kind === 'subscription' ? 'S' : 'Q'
        opt.textContent = `${tag}: ${op.name}`
        opt.selected = op.name === activeOp
        opSelEl.append(opt)
      }
    } else {
      opSelEl.style.display = 'none'
    }
  }
  if (envDotSlotEl) {
    envDotSlotEl.textContent = ''
    envDotSlotEl.append(createEnvDot(activeEnv))
  }
  if (envSelEl) {
    const envList = Array.isArray(workspace?.environments) ? workspace.environments : []
    const envNames = envList.map((e) => e.name)
    if (envNames.length === 0) envNames.push('default')
    if (!envNames.includes(activeEnv)) envNames.unshift(activeEnv)
    envSelEl.textContent = ''
    for (const name of envNames) {
      const opt = document.createElement('option')
      opt.value = name
      opt.textContent = `Env: ${name}`
      opt.selected = name === activeEnv
      envSelEl.append(opt)
    }
    envSelEl.classList.toggle('env-prod-guard', isProd)
  }
  if (epInpEl) {
    epInpEl.classList.toggle('env-prod-guard', isProd && isMutation)
  }
  if (prodPillEl) {
    prodPillEl.style.display = isProd && isMutation ? '' : 'none'
  }
  if (introBtnEl) {
    introBtnEl.textContent = introspecting ? 'Cancel Introspect' : 'Introspect'
    introBtnEl.className = introspecting ? 'sm danger' : 'sm'
    introBtnEl.disabled = !gqlDoc.endpoint.trim() && !introspecting
  }
  if (sendBtnEl) {
    const subActive = Boolean(subState.activeSubId)
    const subStarting = Boolean(subState.starting)
    const isSubOp = isActiveOperationSubscription()
    sendBtnEl.disabled = false
    if (sending) {
      sendBtnEl.className = 'danger'
      sendBtnEl.textContent = 'Cancel'
      sendBtnEl.title = 'Cancel in-flight operation'
    } else if (subStarting) {
      sendBtnEl.className = 'danger'
      sendBtnEl.textContent = 'Cancel'
      sendBtnEl.title = 'Cancel starting GraphQL subscription'
    } else if (subActive) {
      sendBtnEl.className = 'danger'
      sendBtnEl.textContent = 'Stop'
      sendBtnEl.title = 'Stop active GraphQL subscription'
    } else if (isSubOp) {
      sendBtnEl.className = 'primary'
      sendBtnEl.textContent = 'Subscribe'
      sendBtnEl.title = `Start GraphQL subscription (${modEnterLabel})`
    } else {
      sendBtnEl.className = isProd && isMutation ? 'danger-solid' : 'primary'
      sendBtnEl.textContent = 'Send'
      sendBtnEl.title =
        isProd && isMutation
          ? `Send GraphQL mutation to PROD (${modEnterLabel})`
          : `Send GraphQL operation (${modEnterLabel})`
    }
  }
  syncUndoButtons()
  updateUrlPreview()
}

async function runSubscribe(): Promise<void> {
  if (subState.starting || subState.activeSubId) {
    await stopGraphqlSubscription(subState, () => {
      updateTopBarControls()
      renderRightPane()
    })
    return
  }
  const opName = resolveSelectedOperationName()
  rightTab = 'subscriptions'
  narrowPane = 'response'
  split.dataset.narrowPane = narrowPane
  renderTopBar()
  renderRightPane()
  await startGraphqlSubscription({
    state: subState,
    url: gqlDoc.endpoint,
    query: gqlDoc.query,
    variablesText: gqlDoc.variables,
    ...(opName ? { operationName: opName } : {}),
    headers: headersMap(),
    ...(gqlDoc.auth && gqlDoc.auth.type !== 'none' ? { auth: gqlDoc.auth } : {}),
    ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {}),
    onUpdate: () => {
      updateTopBarControls()
      renderRightPane()
    }
  })
}

async function executePrimaryAction(): Promise<void> {
  if (sending) {
    await sendQuery()
    return
  }
  if (subState.starting || subState.activeSubId || isActiveOperationSubscription()) {
    await runSubscribe()
    return
  }
  await sendQuery()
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
      { signal: introspectAbort.signal, timeoutMs: 120_000 }
    )
    if (myGen !== introspectGen) return
    schema = res
    leftTab = 'schema'
    const qCount = Array.isArray(schema?.queries) ? schema.queries.length : 0
    const mCount = Array.isArray(schema?.mutations) ? schema.mutations.length : 0
    const subCount = Array.isArray(schema?.subscriptions) ? schema.subscriptions.length : 0
    const tCount = Array.isArray(schema?.types) ? schema.types.length : 0
    const subSuffix = subCount > 0 ? `, ${plural(subCount, 'subscription')}` : ''
    showToast(
      `Schema loaded: ${plural(qCount, 'query', 'queries')}, ${plural(mCount, 'mutation')}${subSuffix}, ${plural(tCount, 'type')}`,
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
  if (confirmingProd) return
  if (!gqlDoc.endpoint.trim()) {
    showToast('Enter a GraphQL endpoint URL first.', 'warn')
    epInpEl?.focus()
    return
  }
  const trimmed = (gqlDoc.variables || '').trim()
  if (trimmed && trimmed !== '{}') {
    try {
      JSON.parse(trimmed)
    } catch {
      showToast('Variables must be valid JSON before sending.', 'err')
      return
    }
  }

  const snapRequest = buildGraphqlRequestBlock()
  const activeEnvName = workspace?.activeEnv || 'default'
  let targetEnvName = workspace?.activeEnv
  const opSig = `${gqlDoc.endpoint}\0${gqlDoc.query}\0${gqlDoc.variables}\0${selectedOperationName}`
  if (classifyEnvTone(activeEnvName) === 'prod' && isActiveOperationMutation()) {
    const opLabel = resolveSelectedOperationName() || extractOperationName(gqlDoc.query) || 'anonymous'
    confirmingProd = true
    let confirmed = false
    try {
      confirmed = await confirmActionDialog({
        title: 'Run GraphQL mutation in PROD?',
        message: `Mutation "${opLabel}" will execute against live environment "${activeEnvName}".`,
        confirmLabel: 'Run Mutation in PROD',
        danger: true
      })
    } finally {
      confirmingProd = false
    }
    if (!confirmed || sending) return
    const nextOpSig = `${gqlDoc.endpoint}\0${gqlDoc.query}\0${gqlDoc.variables}\0${selectedOperationName}`
    if ((workspace?.activeEnv || 'default') !== activeEnvName || nextOpSig !== opSig) {
      showToast('Operation or environment changed while confirming — cancelled.', 'warn')
      return
    }
    targetEnvName = workspace?.activeEnv
  }

  pickedGqlLeaf = null
  jwtInspectResponseTs = null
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
        request: snapRequest,
        ...(targetEnvName ? { envName: targetEnvName } : {})
      },
      { signal: activeAbort.signal, timeoutMs: 120_000 }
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
  badge.append(createIcon('graphql', 12))
  const badgeTxt = document.createElement('span')
  badgeTxt.textContent = 'GQL'
  badge.append(badgeTxt)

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
      if (e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      void executePrimaryAction()
    }
  })

  const opSel = document.createElement('select')
  opSel.setAttribute('aria-label', 'Active GraphQL operation')
  opSel.title = 'Select named GraphQL operation to execute'
  opSel.style.display = 'none'
  opSelEl = opSel
  opSel.addEventListener('change', () => {
    selectedOperationName = opSel.value
    updateTopBarControls()
    if (!lastResponse && isActiveOperationSubscription()) {
      rightTab = 'subscriptions'
      renderRightPane()
    }
  })

  const envWrap = document.createElement('span')
  envWrap.className = 'row'
  envWrap.style.gap = '5px'
  envWrap.style.flex = 'none'

  const envDotSlot = document.createElement('span')
  envDotSlot.style.display = 'inline-flex'
  envDotSlot.style.alignItems = 'center'
  envDotSlotEl = envDotSlot

  const envSel = document.createElement('select')
  envSel.setAttribute('aria-label', 'Active environment')
  envSelEl = envSel
  envSel.addEventListener('change', async () => {
    const targetEnv = envSel.value
    try {
      await orca.plugin.request('env.select', { name: targetEnv })
      if (workspace) workspace = { ...workspace, activeEnv: targetEnv }
      updateTopBarControls()
      showToast(`Switched environment to ${targetEnv}`, 'ok')
    } catch (err) {
      envSel.value = workspace?.activeEnv || 'default'
      updateTopBarControls()
      showToast(err instanceof Error ? err.message : 'Failed to switch environment', 'err')
    }
  })
  envWrap.append(envDotSlot, envSel)

  const prodPill = document.createElement('span')
  prodPill.className = 'prod-danger-pill'
  prodPill.title = 'Production environment — executing a GraphQL mutation'
  prodPill.style.display = 'none'
  prodPill.append(createIcon('alertTriangle', 11))
  const prodPillTxt = document.createElement('span')
  prodPillTxt.textContent = 'PROD'
  prodPill.append(prodPillTxt)
  prodPillEl = prodPill

  const layoutSeg = document.createElement('div')
  layoutSeg.className = 'segmented'
  layoutSeg.setAttribute('role', 'group')
  layoutSeg.setAttribute('aria-label', 'Split pane layout')
  const layoutChoices: { id: SplitLayoutMode; icon: IconName; label: string; title: string }[] = [
    {
      id: 'horizontal',
      icon: 'splitHorizontal',
      label: 'Horizontal split layout',
      title: 'Side-by-side split'
    },
    {
      id: 'vertical',
      icon: 'splitVertical',
      label: 'Vertical split layout',
      title: 'Stacked vertical split'
    },
    {
      id: 'focus-res',
      icon: 'maximize',
      label: 'Focus response pane',
      title: 'Focus response pane'
    }
  ]
  const layoutBtns: { id: SplitLayoutMode; btn: HTMLButtonElement }[] = []
  for (const choice of layoutChoices) {
    const lb = document.createElement('button')
    lb.type = 'button'
    lb.setAttribute('aria-label', choice.label)
    lb.setAttribute('aria-pressed', String(splitLayout === choice.id))
    lb.title = choice.title
    lb.append(createIcon(choice.icon, 13))
    lb.addEventListener('click', () => {
      applySplitLayout(choice.id, true)
      for (const item of layoutBtns) {
        item.btn.setAttribute('aria-pressed', String(item.id === splitLayout))
      }
    })
    layoutBtns.push({ id: choice.id, btn: lb })
    layoutSeg.append(lb)
  }

  const undoBtn = createIconButton({
    icon: 'undo',
    label: 'Undo',
    title: `Undo (${formatShortcut('Mod+Z')})`,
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
    title: `Redo (${formatShortcut('Mod+Shift+Z')})`,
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

  const modKLabel = formatShortcut('Mod+K')
  const cmdBtn = document.createElement('button')
  cmdBtn.type = 'button'
  cmdBtn.className = 'sm cmd-trigger'
  cmdBtn.setAttribute('aria-label', `Open Command Palette (${modKLabel})`)
  cmdBtn.title = `Command Palette (${modKLabel})`
  cmdBtn.append(createIcon('command', 13))
  const cmdKbd = document.createElement('kbd')
  cmdKbd.textContent = modKLabel
  cmdBtn.append(cmdKbd)
  cmdBtn.addEventListener('click', () => gqlCommandPalette.open())

  const codeBtn = document.createElement('button')
  codeBtn.type = 'button'
  codeBtn.className = 'sm ghost'
  codeBtn.append(createIcon('code', 13))
  const codeTxt = document.createElement('span')
  codeTxt.textContent = 'Code'
  codeBtn.append(codeTxt)
  codeBtn.title = 'Generate 14-language GraphQL client snippet'
  codeBtn.addEventListener('click', () => openGqlCodegenDialog())

  const helpBtn = createIconButton({
    icon: 'help',
    label: 'Open API Studio Guide',
    title: 'API Studio Guide & Shortcuts',
    onClick: () => openGraphqlGuide('protocols')
  })

  const introBtn = document.createElement('button')
  introBtn.type = 'button'
  introBtnEl = introBtn
  introBtn.addEventListener('click', () => void runIntrospect())

  const sendBtn = document.createElement('button')
  sendBtn.type = 'button'
  sendBtnEl = sendBtn
  sendBtn.addEventListener('click', () => void executePrimaryAction())

  row.append(
    epInp,
    opSel,
    cmdBtn,
    envWrap,
    prodPill,
    layoutSeg,
    undoBtn,
    redoBtn,
    codeBtn,
    helpBtn,
    introBtn,
    sendBtn
  )

  const previewEl = document.createElement('div')
  previewEl.className = 'url-preview'
  urlPreviewEl = previewEl

  // Narrow-viewport (<780px) Query / Response switcher
  const narrowSwitch = document.createElement('div')
  narrowSwitch.className = 'narrow-only row'
  const seg = document.createElement('div')
  seg.className = 'segmented grow'
  const responseTabLabel = subState.activeSubId
    ? 'Subscription (Live)'
    : lastResponse
      ? `Response (${lastResponse.status || 'ERR'})`
      : 'Response'
  for (const [id, label] of [
    ['request', 'Query'],
    ['response', responseTabLabel]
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
  const schemaOpCount = schema
    ? (Array.isArray(schema.queries) ? schema.queries.length : 0) +
      (Array.isArray(schema.mutations) ? schema.mutations.length : 0) +
      (Array.isArray(schema.subscriptions) ? schema.subscriptions.length : 0)
    : 0
  const tabs: { id: typeof leftTab; icon: IconName; label: string; count?: string | number }[] = [
    { id: 'query', icon: 'graphql', label: 'Query & Variables' },
    { id: 'headers', icon: 'list', label: 'Headers', count: gqlDoc.headers.filter((h) => h.enabled).length },
    {
      id: 'auth',
      icon: 'shield',
      label: 'Auth',
      count: authCfg.type !== 'none' ? authSchemeLabel(authCfg) : undefined
    },
    {
      id: 'schema',
      icon: 'bookOpen',
      label: 'Schema',
      count: schema ? schemaOpCount : undefined
    }
  ]
  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = `gql-left-${t.id}`
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === leftTab))
    btn.append(createTabLabel(t.icon, t.label, t.count))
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
    qTa.addEventListener('input', () => {
      commit({ ...gqlDoc, query: qTa.value }, true, 450)
      updateTopBarControls()
    })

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
          headersTabBtnRef.el.textContent = ''
          headersTabBtnRef.el.append(
            createTabLabel('list', 'Headers', nextHeaders.filter((x) => x.enabled).length)
          )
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
    content.append(
      renderAuthPanel({
        scopeId: 'graphql-doc',
        auth: gqlDoc.auth || { type: 'none' },
        locked: isReadOnly,
        allowInherit: false,
        allowOAuth2: true,
        activeEnv: () => workspace?.activeEnv,
        onChange: (nextAuth, opts) => {
          commit({ ...gqlDoc, auth: nextAuth }, true, opts?.coalesceMs ?? 0)
          if (opts?.rerender !== false) renderLeftPane()
        },
        onRequestRerender: () => renderLeftPane(),
        tipText:
          'Saved via # @auth directives in this .graphql file and used for Send, Introspect, and Subscriptions.'
      })
    )
  } else if (leftTab === 'schema') {
    content.append(
      renderSchemaExplorer({
        schema,
        introspecting,
        locked: isReadOnly,
        filterText: schemaFilter,
        activeSection: schemaSection,
        onFilterChange: (next) => {
          schemaFilter = next
        },
        onSectionChange: (next) => {
          schemaSection = next
        },
        onIntrospect: () => void runIntrospect(),
        onInsertSnippet: (snippet, sampleVarsJson, kind, fieldName) => {
          void insertSchemaSnippet(snippet, sampleVarsJson, kind, fieldName)
        }
      })
    )
  }

  leftPane.append(content)
  syncTablistRoving(tablist)
}

function populateSubscriptionsTabButton(btn: HTMLButtonElement): void {
  btn.textContent = ''
  const count = subState.events.length > 0 ? subState.events.length : undefined
  btn.append(createTabLabel('zap', 'Subscriptions', count))
  if (subState.activeSubId) {
    const dot = document.createElement('span')
    dot.className = 'live-pulse-dot'
    dot.setAttribute('aria-hidden', 'true')
    dot.title = 'Live subscription active'
    btn.append(dot)
  }
}

function renderRightPane(): void {
  pendingRightPaneRerender = false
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
    if (
      rightTab === 'subscriptions' ||
      subState.activeSubId ||
      subState.events.length > 0 ||
      isActiveOperationSubscription()
    ) {
      const subWrap = document.createElement('div')
      subWrap.className = 'scroll pane-body'
      subWrap.append(
        renderGraphqlSubscriptionsView({
          state: subState,
          onStart: () => void runSubscribe(),
          onStop: () =>
            void stopGraphqlSubscription(subState, () => {
              updateTopBarControls()
              renderRightPane()
            }),
          onUpdate: () => {
            updateTopBarControls()
            renderRightPane()
          }
        })
      )
      rightPane.append(subWrap)
      return
    }
    const emptyGraphic = createEmptyStateGraphic('response', {
      title: 'Ready to execute GraphQL',
      subtitle:
        'Send a query or mutation, introspect __schema for 1-click operation generation, or stream live graphql-transport-ws subscriptions.',
      hint: formatShortcut('Mod+Enter'),
      actions: [
        {
          label: 'Send Operation',
          icon: 'send',
          primary: true,
          onClick: () => void executePrimaryAction()
        },
        {
          label: 'Introspect Schema',
          icon: 'compass',
          onClick: () => void runIntrospect()
        },
        {
          label: 'Open Guide',
          icon: 'bookOpen',
          onClick: () => openGraphqlGuide('protocols')
        }
      ]
    })
    rightPane.append(emptyGraphic)
    return
  }

  const r = lastResponse
  const gqlErrors = detectGraphqlErrors(r.body)
  const isErrorOutcome = r.status === 0 || r.status >= 400 || gqlErrors.length > 0

  const head = document.createElement('div')
  head.className = 'pane-head'
  const line1 = document.createElement('div')
  line1.className = 'row wrap'

  const statusExplainer = renderHttpStatusBadgeWithExplainer(r.status, r.statusText, {
    onDebugWithAgent: () => stageAgentHandoff('debug')
  })

  const timingTrigger = renderTimingPopoverTrigger(r)
  const sizeSpan = document.createElement('span')
  sizeSpan.className = 'mono muted'
  sizeSpan.textContent = formatBytes(r.sizeBytes)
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
  line1.append(statusExplainer)
  if (gqlErrors.length > 0) {
    const gqlErrPill = document.createElement('span')
    gqlErrPill.className = 'badge st-5xx'
    gqlErrPill.append(createIcon('alertTriangle', 11))
    const gqlErrTxt = document.createElement('span')
    gqlErrTxt.textContent = plural(gqlErrors.length, 'GraphQL error')
    gqlErrPill.append(gqlErrTxt)
    line1.append(gqlErrPill)
  }
  line1.append(timingTrigger, sizeSpan, spacer, agentMenu.wrap)
  head.append(line1)

  const opName = resolveSelectedOperationName() || extractOperationName(gqlDoc.query)
  const targetUrlForKey = lastEntry?.resolvedUrl || gqlDoc.endpoint
  const key = `${endpointContractKey('POST', targetUrlForKey)}#${opName}`
  const pinnedGolden = goldens.find((g) => g.key === key)
  const contractReport = pinnedGolden ? compareAgainstGolden(pinnedGolden, r) : null

  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'GraphQL response views')
  const rTabs: {
    id: typeof rightTab
    icon: IconName
    label: string
    count?: string | number
    statusIcon?: 'check' | 'alert'
  }[] = [
    { id: 'body', icon: 'code', label: 'Body' },
    { id: 'headers', icon: 'list', label: 'Headers', count: Object.keys(r.headers || {}).length },
    { id: 'timing', icon: 'clock', label: 'Timing' },
    { id: 'diff', icon: 'gitCompare', label: 'Diff' },
    {
      id: 'contract',
      icon: 'fileCheck',
      label: 'Contract',
      count:
        contractReport && contractReport.breakingCount > 0
          ? contractReport.breakingCount
          : undefined,
      statusIcon: contractReport
        ? contractReport.breakingCount > 0
          ? 'alert'
          : 'check'
        : undefined
    },
    { id: 'subscriptions', icon: 'zap', label: 'Subscriptions' }
  ]
  for (const t of rTabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = `gql-right-${t.id}`
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === rightTab))
    if (t.id === 'subscriptions') {
      populateSubscriptionsTabButton(btn)
    } else {
      btn.append(createTabLabel(t.icon, t.label, t.count))
      if (t.statusIcon) btn.append(createIcon(t.statusIcon, 12))
    }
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

    const detectedJwt = detectJwtInResponse(r.body || '', r.headers || {})
    if (detectedJwt) {
      const jwtBanner = document.createElement('div')
      jwtBanner.className = 'inline-result'

      const jwtRow = document.createElement('div')
      jwtRow.className = 'row wrap'
      jwtRow.append(createIcon('key', 13))

      const jwtTag = document.createElement('span')
      jwtTag.className = 'badge m-PATCH'
      jwtTag.textContent = 'JWT'

      const jwtMsg = document.createElement('span')
      jwtMsg.className = 'mono truncate grow'
      jwtMsg.style.fontSize = '0.75rem'
      jwtMsg.textContent = `JWT detected in ${detectedJwt.source}`
      jwtMsg.title = `JWT detected in ${detectedJwt.source}`

      const inspectBtn = document.createElement('button')
      inspectBtn.type = 'button'
      inspectBtn.className = 'sm'

      const jwtCardSlot = document.createElement('div')
      let expanded = jwtInspectResponseTs === r.timestamp

      const syncJwtCard = () => {
        inspectBtn.setAttribute('aria-expanded', String(expanded))
        inspectBtn.textContent = ''
        inspectBtn.append(createIcon(expanded ? 'chevronUp' : 'eye', 12))
        const lbl = document.createElement('span')
        lbl.textContent = expanded ? 'Hide JWT' : 'Inspect JWT'
        inspectBtn.append(lbl)
        jwtCardSlot.textContent = ''
        if (expanded) {
          jwtCardSlot.append(createJwtAnatomyCard(detectedJwt.decoded, detectedJwt.token))
        }
      }
      inspectBtn.addEventListener('click', () => {
        expanded = !expanded
        jwtInspectResponseTs = expanded ? r.timestamp : null
        syncJwtCard()
      })
      syncJwtCard()

      jwtRow.append(jwtTag, jwtMsg, inspectBtn)
      jwtBanner.append(jwtRow, jwtCardSlot)
      bodyWrap.append(jwtBanner)
    }

    const jsonFmt = tryFormatJson(r.body)
    const activeViewMode: 'pretty' | 'tree' | 'raw' =
      responseViewMode === 'tree' && !jsonFmt.isJson ? 'pretty' : responseViewMode
    const displayBody = activeViewMode === 'raw' ? r.body : jsonFmt.formatted

    const tools = document.createElement('div')
    tools.className = 'row wrap'
    const fmtSeg = document.createElement('div')
    fmtSeg.className = 'segmented'

    const prettyBtn = document.createElement('button')
    prettyBtn.type = 'button'
    prettyBtn.setAttribute('aria-pressed', String(activeViewMode === 'pretty'))
    prettyBtn.textContent = 'Pretty'
    prettyBtn.addEventListener('click', () => {
      if (responseViewMode === 'pretty') return
      responseViewMode = 'pretty'
      renderRightPane()
    })

    const treeBtn = document.createElement('button')
    treeBtn.type = 'button'
    treeBtn.setAttribute('aria-pressed', String(activeViewMode === 'tree'))
    treeBtn.disabled = !jsonFmt.isJson
    treeBtn.title = jsonFmt.isJson
      ? 'Interactive collapsible JSON tree'
      : 'Response body is not valid JSON'
    treeBtn.append(createIcon('tree', 12))
    const treeLbl = document.createElement('span')
    treeLbl.textContent = 'Tree'
    treeBtn.append(treeLbl)
    treeBtn.addEventListener('click', () => {
      if (!jsonFmt.isJson || responseViewMode === 'tree') return
      responseViewMode = 'tree'
      renderRightPane()
    })

    const rawBtn = document.createElement('button')
    rawBtn.type = 'button'
    rawBtn.setAttribute('aria-pressed', String(activeViewMode === 'raw'))
    rawBtn.textContent = 'Raw'
    rawBtn.addEventListener('click', () => {
      if (responseViewMode === 'raw') return
      responseViewMode = 'raw'
      renderRightPane()
    })
    fmtSeg.append(prettyBtn, treeBtn, rawBtn)

    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'sm ghost'
    copyBtn.append(createIcon('copy', 12))
    const cpBodyTxt = document.createElement('span')
    cpBodyTxt.textContent = 'Copy'
    copyBtn.append(cpBodyTxt)
    copyBtn.addEventListener('click', () => {
      void copyWithFeedback(copyBtn, displayBody, 'Response body copied')
    })

    const dlBtn = document.createElement('button')
    dlBtn.type = 'button'
    dlBtn.className = 'sm ghost'
    dlBtn.append(createIcon('download', 12))
    const dlTxt = document.createElement('span')
    dlTxt.textContent = 'Download'
    dlBtn.append(dlTxt)
    dlBtn.addEventListener('click', () => {
      void downloadResponseBody(
        displayBody,
        r.contentType || 'application/json',
        'graphql-response.json',
        false
      )
    })

    tools.append(fmtSeg, copyBtn, dlBtn)

    if (activeViewMode === 'tree' && jsonFmt.isJson) {
      bodyWrap.append(tools)
      const treeEl = renderInteractiveJsonTree(displayBody, {
        onCopyPath: () => {
          pickedGqlLeaf = null
        }
      })
      const treeSearch = treeEl.querySelector<HTMLInputElement>('input[type="search"]')
      if (treeSearch) resSearchInputEl = treeSearch
      bodyWrap.append(treeEl)
    } else {
      const searchInp = document.createElement('input')
      searchInp.type = 'search'
      searchInp.placeholder = 'Filter response lines…'
      searchInp.setAttribute('aria-label', 'Filter response lines')
      searchInp.value = responseSearch
      searchInp.style.flex = '1 1 120px'
      resSearchInputEl = searchInp
      tools.append(searchInp)
      bodyWrap.append(tools)

      const cachedLines = displayBody.split('\n')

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
        cpPath.addEventListener('click', () => {
          void copyWithFeedback(cpPath, leaf.path, `Copied ${leaf.path}`)
        })
        const cpVal = document.createElement('button')
        cpVal.type = 'button'
        cpVal.className = 'sm ghost'
        cpVal.textContent = 'Copy Value'
        cpVal.addEventListener('click', () => {
          void copyWithFeedback(cpVal, leaf.displayValue, 'Copied field value')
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
            displayBody,
            activeViewMode === 'pretty'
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
    }
  } else if (rightTab === 'headers') {
    const redirects = Array.isArray(r.redirects) ? r.redirects : []
    if (redirects.length > 0) {
      const redBox = document.createElement('div')
      redBox.className = 'card stack-sm'
      const rTitle = document.createElement('strong')
      rTitle.textContent = `Redirects (${redirects.length})`
      redBox.append(rTitle)
      for (const hop of redirects) {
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
      Object.entries(r.headers || {})
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n') || '(no headers)'
    bodyWrap.append(pre)
    const sentWireEl = renderSentWireSection(r, {
      headers: gqlDoc.headers,
      auth: gqlDoc.auth
    })
    if (sentWireEl) bodyWrap.append(sentWireEl)
  } else if (rightTab === 'timing') {
    bodyWrap.append(renderTimingTab(r))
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
  } else if (rightTab === 'subscriptions') {
    bodyWrap.append(
      renderGraphqlSubscriptionsView({
        state: subState,
        onStart: () => void runSubscribe(),
        onStop: () =>
          void stopGraphqlSubscription(subState, () => {
            updateTopBarControls()
            renderRightPane()
          }),
        onUpdate: () => {
          updateTopBarControls()
          renderRightPane()
        }
      })
    )
  }

  rightPane.append(head, tablist, bodyWrap)
  syncTablistRoving(tablist)
}

window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey
  if (mod && e.key.toLowerCase() === 'k') {
    if (!gqlCommandPalette.isOpen() && document.querySelector('dialog[open]')) return
    e.preventDefault()
    if (gqlCommandPalette.isOpen()) gqlCommandPalette.close()
    else gqlCommandPalette.open()
    return
  }
  if (mod && !e.altKey && (e.key === '?' || (e.shiftKey && e.key === '/'))) {
    const openGuide = document.querySelector<HTMLDialogElement>('dialog.guide-dialog[open]')
    if (openGuide) {
      e.preventDefault()
      openGuide.close('toggle')
      return
    }
    if (document.querySelector('dialog[open]')) return
    e.preventDefault()
    openGraphqlGuide('shortcuts')
    return
  }
  if (document.querySelector('dialog[open]')) return
  if (mod && e.key === 'Enter') {
    e.preventDefault()
    void executePrimaryAction()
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
    cancelPendingAuthFlows('graphql-doc')
    cancelAllTokenFetches()
    gqlDoc = next
    undoStack.push(next)
    renderTopBar()
    renderLeftPane()
    renderRightPane()
  })

  renderTopBar()
  renderLeftPane()
  renderRightPane()

  let pointerDownActive = false
  const isEditingRightPane = (): boolean => {
    const el = document.activeElement
    if (!el || !rightPane.contains(el)) return false
    return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
  }
  const flushDeferredRightPane = (): void => {
    if (pointerDownActive || document.querySelector('dialog[open]')) return
    if (pendingRightPaneRerender && !isEditingRightPane()) {
      pendingRightPaneRerender = false
      if (rightTab === 'diff') renderRightPane()
    }
  }
  const scheduleDeferredFlush = (): void => {
    window.setTimeout(flushDeferredRightPane, 0)
  }
  window.addEventListener(
    'pointerdown',
    () => {
      pointerDownActive = true
    },
    true
  )
  const releasePointer = (): void => {
    if (!pointerDownActive) return
    window.setTimeout(() => {
      pointerDownActive = false
      flushDeferredRightPane()
    }, 0)
  }
  window.addEventListener('pointerup', releasePointer, true)
  window.addEventListener('pointercancel', releasePointer, true)
  window.addEventListener('focusin', scheduleDeferredFlush, true)
  rightPane.addEventListener('focusout', scheduleDeferredFlush)

  orca.plugin.on('workspace.updated', (snap) => {
    workspace = snap
    updateTopBarControls()
  })
  orca.plugin.on('history.updated', (payload) => {
    if (Array.isArray(payload.entries)) {
      history = payload.entries.slice(0, 50)
    } else if (payload.removedId) {
      history = history.filter((h) => h.id !== payload.removedId)
    } else if (payload.latest) {
      const latest = payload.latest
      const existsIdx = history.findIndex((h) => h.id === latest.id)
      if (existsIdx >= 0) {
        history = history.map((h) => (h.id === latest.id ? latest : h))
      } else {
        history = [latest, ...history].slice(0, 50)
      }
    }
    if (diffCompareId && !history.some((h) => h.id === diffCompareId)) {
      diffCompareId = ''
    }
    if (rightTab === 'diff') {
      if (isEditingRightPane()) pendingRightPaneRerender = true
      else renderRightPane()
    }
  })
  orca.plugin.on('history.cleared', () => {
    history = []
    diffCompareId = ''
    if (rightTab === 'diff') renderRightPane()
  })
  orca.plugin.on('graphql.subEvent', (ev) => {
    if (applyGraphqlSubEvent(subState, ev)) {
      if (subFeedRafId === null) {
        subFeedRafId = window.requestAnimationFrame(() => {
          subFeedRafId = null
          updateTopBarControls()
          const subTabBtn = rightPane.querySelector<HTMLButtonElement>(
            '#gql-right-subscriptions'
          )
          if (subTabBtn) {
            populateSubscriptionsTabButton(subTabBtn)
          }
          if (rightTab === 'subscriptions' || !lastResponse) {
            if (!refreshGraphqlSubFeedInPlace()) {
              renderRightPane()
            }
          }
        })
      }
    }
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

window.addEventListener('pagehide', () => {
  cancelPendingAuthFlows('graphql-doc')
  cancelAllTokenFetches()
  activeAbort?.abort()
  introspectAbort?.abort()
  if (subFeedRafId !== null) {
    window.cancelAnimationFrame(subFeedRafId)
    subFeedRafId = null
  }
  if (subState.starting) {
    subState.cancelledStart = true
  }
  if (subState.activeSubId) {
    const subId = subState.activeSubId
    subState.activeSubId = null
    void orca.plugin.request('graphql.subStop', { subscriptionId: subId }).catch(() => {})
  }
})

void boot()
