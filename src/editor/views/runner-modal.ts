import '../../protocol'
import {
  buildRequestDependencyGraph,
  generateHtmlRunReport,
  generateJunitXmlReport,
  generateMarkdownRunReport,
  getUpstreamChainIndices,
  type ParsedDataset,
  parseDatasetText,
  type RequestDependencyNode,
  type RunReportItem,
  type SuiteRunReport
} from '../../shared/dataset-runner'
import {
  createDependencyDagSvg,
  createLatencySparkBar,
  createPassRateDonut
} from '../../shared/graphics'
import { createIcon } from '../../shared/icons'
import { enableTablistKeyboard, syncTablistRoving } from '../../shared/json-highlight'
import { copyText, showToast, statusClass } from '../../shared/styles'
import type {
  HttpDocument,
  HttpRequestBlock,
  HttpResponseRecord,
  WorkspaceHttpFile
} from '../../shared/types'
import {
  createCheckboxHitbox,
  createIconButton,
  nextUid,
  plural,
  truncateCodePoints,
  wireDeclarativeDialogClose
} from '../../shared/ui-components'

export type RunnerModalTab = 'dataset' | 'chain' | 'workspace'

export interface RunnerModalOptions {
  doc: HttpDocument
  activeRequestIndex: number
  workspaceFiles: WorkspaceHttpFile[]
  envName: string
  initialTab?: RunnerModalTab
  runRequest: (
    req: HttpRequestBlock,
    extraVars: Record<string, string>,
    signal: AbortSignal
  ) => Promise<HttpResponseRecord>
  onChainCapturedVars?: (captured: Record<string, string>) => void
  onSelectRequest?: (index: number) => void
}

export interface RunSummaryStats {
  total: number
  passed: number
  failed: number
  p50Ms: number
  p95Ms: number
  avgMs: number
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err.trim()) return err
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error
    if (typeof rec.code === 'string' && rec.code.trim()) return rec.code
    try {
      const serialized = JSON.stringify(err)
      if (serialized && serialized !== '{}') return serialized
    } catch {
      // fall through
    }
  }
  return String(err || 'Request failed')
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx])
}

/**
 * Pure summary metrics helper (Total, Passed, Failed, P50/P95/Avg latency) for run tables.
 */
export function computeRunSummaryStats(items: RunReportItem[]): RunSummaryStats {
  const total = items.length
  let passed = 0
  let sum = 0
  const latencies: number[] = []
  for (const item of items) {
    if (item.passed) passed += 1
    const ms = Number.isFinite(item.latencyMs) && item.latencyMs >= 0 ? item.latencyMs : 0
    latencies.push(ms)
    sum += ms
  }
  latencies.sort((a, b) => a - b)
  return {
    total,
    passed,
    failed: total - passed,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    avgMs: total > 0 ? Math.round(sum / total) : 0
  }
}

function responseToReportItem(
  reqName: string,
  method: string,
  fallbackUrl: string,
  res: HttpResponseRecord,
  extra?: { rowIndex?: number; rowLabel?: string }
): RunReportItem {
  const assertions = (res.assertions || []).map((a) => ({
    raw: a.rule,
    passed: a.passed,
    message: a.actual
  }))
  const assertionsPassed = assertions.every((a) => a.passed)
  const passed = Boolean(res.ok) && !res.error && assertionsPassed
  return {
    ...(extra?.rowIndex !== undefined ? { rowIndex: extra.rowIndex } : {}),
    ...(extra?.rowLabel ? { rowLabel: extra.rowLabel } : {}),
    requestName: reqName,
    method: (res.method || method || 'GET').toUpperCase(),
    url: res.url || fallbackUrl,
    status: res.status || 0,
    latencyMs: Math.round(res.timing?.totalMs ?? 0),
    passed,
    ...(res.error ? { error: res.error } : {}),
    assertions
  }
}

function buildSampleCsvForDoc(doc: HttpDocument, activeIdx: number): string {
  const graph = buildRequestDependencyGraph(doc)
  const node = graph[activeIdx] || graph[0]
  const fileVarKeys = new Set(
    (doc.variables || []).filter((v) => v.enabled).map((v) => v.key.trim())
  )
  const candidateCols = (node?.consumes || []).filter(
    (v) => v && v !== 'baseUrl' && !fileVarKeys.has(v)
  )
  const cols = candidateCols.length > 0 ? candidateCols.slice(0, 4) : ['userId', 'email', 'role']
  const row1 = cols.map((c, i) => {
    const low = c.toLowerCase()
    if (low.includes('email')) return 'ada@example.com'
    if (low.includes('role')) return 'admin'
    if (low.includes('name')) return 'Ada Lovelace'
    return `${c}_${i + 1}`
  })
  const row2 = cols.map((c, i) => {
    const low = c.toLowerCase()
    if (low.includes('email')) return 'grace@example.com'
    if (low.includes('role')) return 'member'
    if (low.includes('name')) return 'Grace Hopper'
    return `${c}_${i + 2}`
  })
  return [cols.join(','), row1.join(','), row2.join(',')].join('\n')
}

function buildTimestampSlug(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

async function saveRunReportFile(
  format: 'junit' | 'markdown' | 'html',
  report: SuiteRunReport,
  prefix: string
): Promise<void> {
  const content =
    format === 'junit'
      ? generateJunitXmlReport(report)
      : format === 'markdown'
        ? generateMarkdownRunReport(report)
        : generateHtmlRunReport(report)
  const ext = format === 'junit' ? 'xml' : format === 'markdown' ? 'md' : 'html'
  const fileName = `reports/${prefix}-${buildTimestampSlug()}.${ext}`
  try {
    const res = await orca.plugin.request('workspace.createHttpFile', {
      fileName,
      content,
      open: true,
      overwrite: true
    })
    showToast(`Saved ${format.toUpperCase()} report to ${res.relativePath}`, 'ok')
  } catch (err) {
    const copied = await copyText(content)
    const msg = err instanceof Error ? err.message : 'Workspace unavailable'
    showToast(
      copied
        ? `Could not write file (${msg}) — copied ${format.toUpperCase()} report to clipboard`
        : `Failed to export report: ${msg}`,
      copied ? 'warn' : 'err'
    )
  }
}

function renderSummaryAndExportBar(opts: {
  report: SuiteRunReport
  prefix: string
  running: boolean
}): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'stack-sm'

  const stats = computeRunSummaryStats(opts.report.items)
  const metricsRow = document.createElement('div')
  metricsRow.className = 'row wrap'
  metricsRow.style.alignItems = 'center'

  const planned = Math.max(opts.report.total, opts.report.plannedTotal ?? opts.report.total)
  const skipped = opts.running ? 0 : Math.max(0, planned - stats.passed - stats.failed)
  metricsRow.append(createPassRateDonut(stats.passed, stats.failed, skipped))

  const addChip = (label: string, className: string) => {
    const b = document.createElement('span')
    b.className = `badge ${className}`
    b.textContent = label
    metricsRow.append(b)
  }

  addChip(`Total ${stats.total}`, 'm-HEAD')
  addChip(`Passed ${stats.passed}`, 'st-2xx')
  addChip(`Failed ${stats.failed}`, stats.failed > 0 ? 'st-5xx' : 'm-HEAD')
  if (skipped > 0) addChip(`Skipped ${skipped}`, 'st-4xx')
  addChip(`P50 ${stats.p50Ms} ms`, 'm-PUT')
  addChip(`P95 ${stats.p95Ms} ms`, 'm-PATCH')
  if (opts.report.durationMs > 0) {
    addChip(`Duration ${Math.round(opts.report.durationMs)} ms`, 'm-HEAD')
  }

  const spacer = document.createElement('span')
  spacer.className = 'spacer'
  metricsRow.append(spacer)

  const exportFormats: { id: 'junit' | 'markdown' | 'html'; label: string }[] = [
    { id: 'junit', label: 'JUnit XML' },
    { id: 'markdown', label: 'Markdown' },
    { id: 'html', label: 'HTML' }
  ]
  for (const fmt of exportFormats) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'sm'
    btn.disabled = opts.running || opts.report.items.length === 0
    btn.append(createIcon('download', 12))
    const span = document.createElement('span')
    span.textContent = fmt.label
    btn.append(span)
    btn.addEventListener('click', () => {
      btn.disabled = true
      void saveRunReportFile(fmt.id, opts.report, opts.prefix).finally(() => {
        btn.disabled = opts.running || opts.report.items.length === 0
      })
    })
    metricsRow.append(btn)
  }

  wrap.append(metricsRow)
  return wrap
}

function buildRunResultRow(
  item: RunReportItem,
  idx: number,
  hasRows: boolean,
  maxLatencyMs: number
): { tr: HTMLTableRowElement; fillEl: HTMLElement | null; latencyMs: number } {
  const tr = document.createElement('tr')
  if (idx >= 40) tr.className = 'cv-row'

  const tdIdx = document.createElement('td')
  tdIdx.className = 'mono muted'
  tdIdx.textContent = String(idx + 1)
  tr.append(tdIdx)

  if (hasRows) {
    const tdRow = document.createElement('td')
    tdRow.className = 'mono'
    const rowTxt =
      item.rowIndex !== undefined
        ? item.rowLabel
          ? `#${item.rowIndex + 1} ${truncateCodePoints(item.rowLabel, 24)}`
          : `#${item.rowIndex + 1}`
        : '—'
    tdRow.textContent = rowTxt
    if (item.rowLabel) tdRow.title = item.rowLabel
    tr.append(tdRow)
  }

  const tdRes = document.createElement('td')
  const badge = document.createElement('span')
  badge.className = `badge ${item.passed ? 'st-2xx' : 'st-5xx'}`
  badge.append(createIcon(item.passed ? 'checkCircle' : 'xCircle', 11))
  const bTxt = document.createElement('span')
  bTxt.textContent = item.passed ? 'PASS' : 'FAIL'
  badge.append(bTxt)
  tdRes.append(badge)
  tr.append(tdRes)

  const tdMethod = document.createElement('td')
  const mBadge = document.createElement('span')
  mBadge.className = `badge m-${item.method}`
  mBadge.textContent = item.method
  tdMethod.append(mBadge)
  tr.append(tdMethod)

  const tdName = document.createElement('td')
  tdName.textContent = truncateCodePoints(item.requestName || 'Request', 42)
  tdName.title = `${item.requestName} (${item.url})`
  tr.append(tdName)

  const tdHttp = document.createElement('td')
  const hBadge = document.createElement('span')
  hBadge.className = `badge ${item.status > 0 ? statusClass(item.status) : 'st-err'}`
  hBadge.textContent = item.status > 0 ? String(item.status) : 'ERR'
  tdHttp.append(hBadge)
  tr.append(tdHttp)

  const safeLat = Number.isFinite(item.latencyMs) && item.latencyMs > 0 ? item.latencyMs : 0
  const tdLat = document.createElement('td')
  tdLat.className = 'mono muted'
  const latWrap = document.createElement('span')
  latWrap.className = 'row'
  latWrap.style.gap = '6px'
  latWrap.style.alignItems = 'center'
  const latVal = document.createElement('span')
  latVal.textContent = `${Math.round(safeLat)} ms`
  const spark = createLatencySparkBar(safeLat, maxLatencyMs)
  const fillEl = spark.querySelector<HTMLElement>('.spark-bar-fill')
  latWrap.append(latVal, spark)
  tdLat.append(latWrap)
  tr.append(tdLat)

  const tdDet = document.createElement('td')
  const asserts = item.assertions || []
  if (item.error) {
    tdDet.style.color = 'var(--as-err)'
    tdDet.textContent = truncateCodePoints(item.error, 60)
    tdDet.title = item.error
  } else if (asserts.length > 0) {
    const okCount = asserts.filter((a) => a.passed).length
    const firstFail = asserts.find((a) => !a.passed)
    tdDet.textContent = firstFail
      ? `${okCount}/${asserts.length} · Failed: ${truncateCodePoints(firstFail.raw, 40)}`
      : `${okCount}/${asserts.length} assertions passed`
    if (firstFail) {
      tdDet.style.color = 'var(--as-err)'
      tdDet.title = `${firstFail.raw}${firstFail.message ? ` (${firstFail.message})` : ''}`
    } else {
      tdDet.className = 'muted'
    }
  } else {
    tdDet.className = 'muted'
    tdDet.textContent = item.passed ? 'OK' : `HTTP ${item.status}`
  }
  tr.append(tdDet)
  return { tr, fillEl, latencyMs: safeLat }
}

interface IncrementalResultsController {
  renderFull: (report: SuiteRunReport | null, running: boolean) => void
  appendRow: (item: RunReportItem, report: SuiteRunReport, running: boolean) => void
}

function createIncrementalResultsController(
  host: HTMLDivElement,
  caption: string,
  prefix: string
): IncrementalResultsController {
  let summarySlot: HTMLDivElement | null = null
  let capEl: HTMLTableCaptionElement | null = null
  let tbodyEl: HTMLTableSectionElement | null = null
  let mountedHasRows = false
  let renderedCount = 0
  let currentMaxLatency = 1
  let rowBars: Array<{ fillEl: HTMLElement | null; latencyMs: number }> = []

  const renderFull = (report: SuiteRunReport | null, running: boolean) => {
    host.textContent = ''
    summarySlot = null
    capEl = null
    tbodyEl = null
    renderedCount = 0
    currentMaxLatency = 1
    rowBars = []
    if (!report || report.items.length === 0) return

    currentMaxLatency = Math.max(
      1,
      ...report.items.map((it) => (Number.isFinite(it.latencyMs) && it.latencyMs > 0 ? it.latencyMs : 0))
    )

    summarySlot = document.createElement('div')
    summarySlot.append(renderSummaryAndExportBar({ report, prefix, running }))

    const wrapper = document.createElement('div')
    wrapper.className = 'table-wrapper'
    wrapper.tabIndex = 0
    wrapper.setAttribute('role', 'region')
    wrapper.setAttribute('aria-label', caption)

    const table = document.createElement('table')
    table.className = 'data-table'

    capEl = document.createElement('caption')
    capEl.textContent = `${caption} (${plural(report.items.length, 'result')})`
    table.append(capEl)

    mountedHasRows = report.items.some((it) => it.rowIndex !== undefined)
    const thead = document.createElement('thead')
    const headTr = document.createElement('tr')
    const headers = mountedHasRows
      ? ['#', 'Row', 'Result', 'Method', 'Request', 'HTTP', 'Latency', 'Details']
      : ['#', 'Result', 'Method', 'Request', 'HTTP', 'Latency', 'Details']
    for (const h of headers) {
      const th = document.createElement('th')
      th.scope = 'col'
      th.textContent = h
      headTr.append(th)
    }
    thead.append(headTr)
    table.append(thead)

    tbodyEl = document.createElement('tbody')
    const frag = document.createDocumentFragment()
    report.items.forEach((item, idx) => {
      const built = buildRunResultRow(item, idx, mountedHasRows, currentMaxLatency)
      rowBars.push({ fillEl: built.fillEl, latencyMs: built.latencyMs })
      frag.append(built.tr)
    })
    tbodyEl.append(frag)
    renderedCount = report.items.length

    table.append(tbodyEl)
    wrapper.append(table)
    host.append(summarySlot, wrapper)
  }

  const appendRow = (item: RunReportItem, report: SuiteRunReport, running: boolean) => {
    const itemHasRow = item.rowIndex !== undefined
    if (
      !summarySlot ||
      !tbodyEl ||
      !capEl ||
      !tbodyEl.isConnected ||
      (itemHasRow && !mountedHasRows) ||
      renderedCount !== report.items.length - 1
    ) {
      renderFull(report, running)
      return
    }
    const itemLat = Number.isFinite(item.latencyMs) && item.latencyMs > 0 ? item.latencyMs : 0
    if (itemLat > currentMaxLatency) {
      currentMaxLatency = itemLat
      for (const entry of rowBars) {
        if (!entry.fillEl) continue
        const pct = Math.min(100, Math.max(6, (entry.latencyMs / currentMaxLatency) * 100))
        entry.fillEl.style.inlineSize = `${pct.toFixed(1)}%`
      }
    }
    summarySlot.textContent = ''
    summarySlot.append(renderSummaryAndExportBar({ report, prefix, running }))
    capEl.textContent = `${caption} (${plural(report.items.length, 'result')})`
    const built = buildRunResultRow(item, renderedCount, mountedHasRows, currentMaxLatency)
    rowBars.push({ fillEl: built.fillEl, latencyMs: built.latencyMs })
    tbodyEl.append(built.tr)
    renderedCount += 1
  }

  return { renderFull, appendRow }
}

/**
 * Opens the native `<dialog class="wide-dialog" closedby="any">` Suite & Data Runner
 * with 3 accessible tabs: Data-Driven (CSV/JSON), Dependency Chain, and Workspace Suite.
 */
export function openRunnerModal(opts: RunnerModalOptions): void {
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null

  const safeWorkspaceFiles = Array.isArray(opts.workspaceFiles) ? opts.workspaceFiles : []
  const safeRequests = Array.isArray(opts.doc?.requests) ? opts.doc.requests : []
  const safeDoc = opts.doc ? { ...opts.doc, requests: safeRequests } : ({ preamble: [], variables: [], requests: [] } as RunnerModalOptions['doc'])
  opts = { ...opts, doc: safeDoc, workspaceFiles: safeWorkspaceFiles }

  const dlg = document.createElement('dialog')
  dlg.className = 'wide-dialog'
  dlg.setAttribute('closedby', 'closerequest')
  const titleId = nextUid('runner-title')
  dlg.setAttribute('aria-labelledby', titleId)

  let activeTab: RunnerModalTab = opts.initialTab || 'dataset'
  let activeAbort: AbortController | null = null
  let runningMode: RunnerModalTab | null = null
  let progressText = ''
  let closed = false

  // Tab 1 state: Data-Driven (CSV/JSON)
  let datasetRawText = ''
  let datasetParsed: ParsedDataset | null = null
  let datasetParseError = ''
  let datasetTarget: 'active' | 'all' = 'active'
  let datasetStopOnFail = false
  let datasetReport: SuiteRunReport | null = null

  // Tab 2 state: Dependency Chain
  const depGraph: RequestDependencyNode[] = buildRequestDependencyGraph(opts.doc)
  let chainRunningIdx: number | null = null
  let chainReport: SuiteRunReport | null = null
  const chainStatusByIdx = new Map<number, 'pass' | 'fail'>()

  // Tab 3 state: Workspace Suite
  const selectedFilePaths = new Set<string>(
    (opts.workspaceFiles || []).map((f) => f.relativePath)
  )
  let workspaceStopOnFail = false
  let workspaceReport: SuiteRunReport | null = null

  const setProgress = (text: string) => {
    progressText = text
    statusSpan.textContent = text || 'Ready'
    liveRegion.textContent = text
  }

  const cancelActiveRun = () => {
    if (activeAbort && !activeAbort.signal.aborted) {
      activeAbort.abort()
      setProgress('Cancelling run…')
    }
  }

  // Header
  const head = document.createElement('div')
  head.className = 'env-matrix-head'
  head.append(createIcon('layers', 16))
  const h1 = document.createElement('h1')
  h1.id = titleId
  h1.className = 'dialog-title grow'
  h1.textContent = 'Suite & Data Runner'

  const envBadge = document.createElement('span')
  envBadge.className = 'badge m-PUT'
  envBadge.textContent = `Env: ${opts.envName || 'default'}`

  const closeIconBtn = createIconButton({
    icon: 'close',
    label: 'Close runner dialog'
  })
  wireDeclarativeDialogClose(closeIconBtn, dlg)
  head.append(h1, envBadge, closeIconBtn)

  const panelHostId = nextUid('runner-tabpanel')

  // Accessible Tablist
  const tabDefs: { id: RunnerModalTab; label: string; tabId: string }[] = [
    {
      id: 'dataset',
      label: 'Data-Driven (CSV/JSON)',
      tabId: nextUid('runner-tab-ds')
    },
    {
      id: 'chain',
      label: `Dependency Chain (${depGraph.length})`,
      tabId: nextUid('runner-tab-chain')
    },
    {
      id: 'workspace',
      label: `Workspace Suite (${opts.workspaceFiles.length})`,
      tabId: nextUid('runner-tab-ws')
    }
  ]

  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'Runner modes')

  const tabButtons = new Map<RunnerModalTab, HTMLButtonElement>()
  for (const t of tabDefs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = t.tabId
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-controls', panelHostId)
    btn.setAttribute('aria-selected', String(t.id === activeTab))
    btn.textContent = t.label
    btn.addEventListener('click', () => {
      if (activeTab === t.id) return
      activeTab = t.id
      syncTabs()
      renderActivePanel()
    })
    tabButtons.set(t.id, btn)
    tablist.append(btn)
  }
  enableTablistKeyboard(tablist)

  const syncTabs = () => {
    for (const t of tabDefs) {
      const btn = tabButtons.get(t.id)
      if (btn) btn.setAttribute('aria-selected', String(t.id === activeTab))
    }
    syncTablistRoving(tablist)
  }

  // Body container
  const body = document.createElement('div')
  body.className = 'env-matrix-body'

  const panelHost = document.createElement('div')
  panelHost.id = panelHostId
  panelHost.className = 'scroll grow stack'
  panelHost.setAttribute('role', 'tabpanel')
  body.append(panelHost)

  // Live polite announcer
  const liveRegion = document.createElement('div')
  liveRegion.className = 'sr-only'
  liveRegion.setAttribute('aria-live', 'polite')
  liveRegion.setAttribute('aria-atomic', 'true')

  // Footer
  const foot = document.createElement('div')
  foot.className = 'env-matrix-foot'
  const statusSpan = document.createElement('span')
  statusSpan.className = 'muted grow mono truncate'
  statusSpan.style.fontSize = '0.75rem'
  statusSpan.textContent = 'Ready'

  const cancelFooterBtn = document.createElement('button')
  cancelFooterBtn.type = 'button'
  cancelFooterBtn.className = 'sm danger'
  cancelFooterBtn.hidden = true
  cancelFooterBtn.append(createIcon('close', 12))
  const cfTxt = document.createElement('span')
  cfTxt.textContent = 'Cancel Run'
  cancelFooterBtn.append(cfTxt)
  cancelFooterBtn.addEventListener('click', cancelActiveRun)

  const doneBtn = document.createElement('button')
  doneBtn.type = 'button'
  doneBtn.textContent = 'Close'
  wireDeclarativeDialogClose(doneBtn, dlg)

  foot.append(statusSpan, cancelFooterBtn, doneBtn)

  dlg.append(head, tablist, body, liveRegion, foot)

  const syncRunningFooter = () => {
    const isRunning = runningMode !== null
    cancelFooterBtn.hidden = !isRunning
    cancelFooterBtn.disabled = !isRunning || Boolean(activeAbort?.signal.aborted)
  }

  const reparseDataset = () => {
    datasetParseError = ''
    if (!datasetRawText.trim()) {
      datasetParsed = null
      return
    }
    try {
      datasetParsed = parseDatasetText(datasetRawText, 500)
    } catch (err) {
      datasetParsed = null
      datasetParseError = err instanceof Error ? err.message : 'Failed to parse dataset.'
    }
  }

  let datasetResultsCtrl: IncrementalResultsController | null = null
  let chainResultsCtrl: IncrementalResultsController | null = null
  let workspaceResultsCtrl: IncrementalResultsController | null = null

  // =========================================================================
  // Tab 1: Data-Driven (CSV/JSON)
  // =========================================================================
  const renderDatasetTab = () => {
    const activeReq = opts.doc.requests[opts.activeRequestIndex] || opts.doc.requests[0]
    const isRunning = runningMode !== null

    const intro = document.createElement('p')
    intro.className = 'dialog-hint'
    intro.textContent =
      'Paste or upload a CSV (RFC 4180) or JSON dataset (up to 500 rows). Each row injects its columns as {{variable}} overrides sequentially.'
    panelHost.append(intro)

    // Action strip: Upload, Sample CSV, Clear
    const topBar = document.createElement('div')
    topBar.className = 'row wrap'

    const fileInput = document.createElement('input')
    fileInput.type = 'file'
    fileInput.accept = '.csv,.json,text/csv,application/json'
    fileInput.className = 'sr-only'
    fileInput.setAttribute('aria-label', 'Upload CSV or JSON dataset file')
    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0]
      fileInput.value = ''
      if (!f) return
      if (f.size > MAX_UPLOAD_BYTES) {
        showToast('Dataset file exceeds 5 MB limit.', 'err')
        return
      }
      void f.text().then((txt) => {
        if (closed) return
        datasetRawText = txt
        reparseDataset()
        renderActivePanel()
        showToast(`Loaded dataset "${f.name}"`, 'ok')
      })
    })

    const uploadBtn = document.createElement('button')
    uploadBtn.type = 'button'
    uploadBtn.className = 'sm'
    uploadBtn.disabled = isRunning
    uploadBtn.append(createIcon('file', 13))
    const upSpan = document.createElement('span')
    upSpan.textContent = 'Upload CSV / JSON'
    uploadBtn.append(upSpan)
    uploadBtn.addEventListener('click', () => fileInput.click())

    const sampleBtn = document.createElement('button')
    sampleBtn.type = 'button'
    sampleBtn.className = 'sm ghost'
    sampleBtn.disabled = isRunning
    sampleBtn.append(createIcon('sparkle', 13))
    const smpSpan = document.createElement('span')
    smpSpan.textContent = 'Load Sample CSV'
    sampleBtn.append(smpSpan)
    sampleBtn.addEventListener('click', () => {
      datasetRawText = buildSampleCsvForDoc(opts.doc, opts.activeRequestIndex)
      reparseDataset()
      renderActivePanel()
    })

    const clearBtn = document.createElement('button')
    clearBtn.type = 'button'
    clearBtn.className = 'sm ghost'
    clearBtn.disabled = isRunning || (!datasetRawText && !datasetReport)
    clearBtn.textContent = 'Clear'
    clearBtn.addEventListener('click', () => {
      datasetRawText = ''
      datasetParsed = null
      datasetParseError = ''
      datasetReport = null
      renderActivePanel()
    })

    topBar.append(fileInput, uploadBtn, sampleBtn, clearBtn)
    panelHost.append(topBar)

    // Dataset Textarea
    const taId = nextUid('runner-dataset-ta')
    const taLbl = document.createElement('label')
    taLbl.htmlFor = taId
    taLbl.className = 'field-label'
    taLbl.textContent = 'Dataset (CSV or JSON array / { "rows": [...] })'

    const ta = document.createElement('textarea')
    ta.id = taId
    ta.className = 'code'
    ta.rows = 5
    ta.disabled = isRunning
    ta.value = datasetRawText
    ta.placeholder = 'email,role\nada@example.com,admin\ngrace@example.com,member'

    const parsePreviewHost = document.createElement('div')
    parsePreviewHost.className = 'stack-sm'

    const renderParsePreview = () => {
      parsePreviewHost.textContent = ''
      if (datasetParseError) {
        const errEl = document.createElement('div')
        errEl.className = 'field-error'
        errEl.setAttribute('role', 'alert')
        errEl.append(createIcon('xCircle', 14))
        const sp = document.createElement('span')
        sp.textContent = datasetParseError
        errEl.append(sp)
        parsePreviewHost.append(errEl)
        return
      }
      if (!datasetParsed) return

      const infoRow = document.createElement('div')
      infoRow.className = 'row wrap'
      const fmtBadge = document.createElement('span')
      fmtBadge.className = 'badge m-PUT'
      fmtBadge.textContent = datasetParsed.format.toUpperCase()
      const cntBadge = document.createElement('span')
      cntBadge.className = 'badge st-2xx'
      cntBadge.textContent = `${plural(datasetParsed.rows.length, 'row')} · ${plural(datasetParsed.columns.length, 'column')}`
      infoRow.append(fmtBadge, cntBadge)

      for (const col of datasetParsed.columns.slice(0, 8)) {
        const chip = document.createElement('code')
        chip.className = 'kbd-chip'
        chip.textContent = `{{${col}}}`
        infoRow.append(chip)
      }
      if (datasetParsed.columns.length > 8) {
        const more = document.createElement('span')
        more.className = 'muted'
        more.style.fontSize = '0.75rem'
        more.textContent = `+${datasetParsed.columns.length - 8} more`
        infoRow.append(more)
      }
      parsePreviewHost.append(infoRow)

      if (datasetParsed.truncated) {
        const warn = document.createElement('div')
        warn.className = 'field-warn'
        warn.setAttribute('role', 'status')
        warn.append(createIcon('alertTriangle', 14))
        const wTxt = document.createElement('span')
        wTxt.textContent = 'Dataset exceeded 500 rows and was capped to the first 500 rows.'
        warn.append(wTxt)
        parsePreviewHost.append(warn)
      }
    }

    const syncRunButtonState = () => {
      const hasRows = Boolean(datasetParsed && datasetParsed.rows.length > 0)
      const hasReqs = opts.doc.requests.length > 0
      runBtn.disabled = isRunning || !hasRows || !hasReqs
    }

    ta.addEventListener('input', () => {
      datasetRawText = ta.value
      reparseDataset()
      renderParsePreview()
      syncRunButtonState()
    })

    panelHost.append(taLbl, ta, parsePreviewHost)
    renderParsePreview()

    // Execution controls bar
    const execBar = document.createElement('div')
    execBar.className = 'row wrap'

    const targetSel = document.createElement('select')
    targetSel.setAttribute('aria-label', 'Target requests for dataset run')
    targetSel.disabled = isRunning || opts.doc.requests.length === 0

    const optActive = document.createElement('option')
    optActive.value = 'active'
    optActive.textContent = activeReq
      ? `Active: ${activeReq.method} ${truncateCodePoints(activeReq.name, 34)}`
      : 'Active request'
    optActive.selected = datasetTarget === 'active'

    const optAll = document.createElement('option')
    optAll.value = 'all'
    optAll.textContent = `All requests in file (${opts.doc.requests.length})`
    optAll.selected = datasetTarget === 'all'

    targetSel.append(optActive, optAll)
    targetSel.addEventListener('change', () => {
      datasetTarget = targetSel.value === 'all' ? 'all' : 'active'
    })

    const stopLabel = document.createElement('label')
    stopLabel.className = 'row'
    stopLabel.style.fontSize = '0.75rem'
    stopLabel.style.cursor = 'pointer'
    const stopCb = document.createElement('input')
    stopCb.type = 'checkbox'
    stopCb.checked = datasetStopOnFail
    stopCb.disabled = isRunning
    stopCb.addEventListener('change', () => {
      datasetStopOnFail = stopCb.checked
    })
    const stopSpan = document.createElement('span')
    stopSpan.className = 'muted'
    stopSpan.textContent = 'Stop on fail'
    stopLabel.append(stopCb, stopSpan)

    const runBtn = document.createElement('button')
    runBtn.type = 'button'
    runBtn.className = 'primary sm'
    runBtn.append(createIcon(runningMode === 'dataset' ? 'spinner' : 'play', 13))
    const runTxt = document.createElement('span')
    runTxt.textContent = runningMode === 'dataset' ? 'Running…' : 'Run Dataset'
    runBtn.append(runTxt)

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'sm danger'
    cancelBtn.hidden = runningMode !== 'dataset'
    cancelBtn.append(createIcon('close', 12))
    const cTxt = document.createElement('span')
    cTxt.textContent = 'Cancel'
    cancelBtn.append(cTxt)
    cancelBtn.addEventListener('click', cancelActiveRun)

    syncRunButtonState()

    runBtn.addEventListener('click', () => {
      if (!datasetParsed || datasetParsed.rows.length === 0 || runningMode !== null) return
      const targetReqs =
        datasetTarget === 'all'
          ? opts.doc.requests
          : activeReq
            ? [activeReq]
            : []
      if (targetReqs.length === 0) return

      const rows = datasetParsed.rows
      const firstCol = datasetParsed.columns[0]
      const startedIso = new Date().toISOString()
      const t0 = performance.now()
      const items: RunReportItem[] = []
      const title =
        datasetTarget === 'all'
          ? `Data-Driven Run (${opts.doc.requests.length} requests × ${rows.length} rows)`
          : `Data-Driven Run: ${activeReq?.name || 'Active Request'} (${rows.length} rows)`

      datasetReport = {
        title,
        startedAt: startedIso,
        durationMs: 0,
        total: 0,
        plannedTotal: rows.length * targetReqs.length,
        passed: 0,
        failed: 0,
        items
      }

      activeAbort = new AbortController()
      runningMode = 'dataset'
      syncRunningFooter()
      setProgress(`Starting dataset run (${rows.length} rows × ${targetReqs.length} reqs)…`)
      renderActivePanel()

      void (async () => {
        const signal = activeAbort!.signal
        let stoppedEarly = false
        let passedCnt = 0
        try {
          for (let rIdx = 0; rIdx < rows.length; rIdx++) {
            if (signal.aborted || closed) break
            const row = rows[rIdx]
            const rowLabel = firstCol && row[firstCol] ? row[firstCol] : `Row ${rIdx + 1}`
            const rowCaptured: Record<string, string> = {}

            for (let qIdx = 0; qIdx < targetReqs.length; qIdx++) {
              if (signal.aborted || closed) break
              const req = targetReqs[qIdx]
              setProgress(
                `Row ${rIdx + 1}/${rows.length} (${truncateCodePoints(rowLabel, 18)}) · ${req.method} ${truncateCodePoints(req.name, 24)}`
              )
              const extraVars: Record<string, string> = { ...row, ...rowCaptured }
              let item: RunReportItem
              try {
                const res = await opts.runRequest(req, extraVars, signal)
                if (res.capturedVars) {
                  Object.assign(rowCaptured, res.capturedVars)
                }
                item = responseToReportItem(req.name, req.method, req.url, res, {
                  rowIndex: rIdx,
                  rowLabel
                })
              } catch (err) {
                const msg = formatErrorMessage(err)
                item = {
                  rowIndex: rIdx,
                  rowLabel,
                  requestName: req.name,
                  method: req.method,
                  url: req.url,
                  status: 0,
                  latencyMs: 0,
                  passed: false,
                  error: signal.aborted ? 'Cancelled' : msg,
                  assertions: []
                }
              }
              items.push(item)
              if (item.passed) passedCnt += 1
              datasetReport!.durationMs = Math.round(performance.now() - t0)
              datasetReport!.total = items.length
              datasetReport!.passed = passedCnt
              datasetReport!.failed = items.length - passedCnt
              if (!closed && activeTab === 'dataset') {
                datasetResultsCtrl?.appendRow(item, datasetReport!, true)
              }
              if (datasetStopOnFail && !item.passed) {
                stoppedEarly = true
                break
              }
            }
            if (stoppedEarly) break
          }
        } finally {
          const aborted = signal.aborted
          activeAbort = null
          runningMode = null
          syncRunningFooter()
          if (!closed) {
            const finalStats = computeRunSummaryStats(items)
            setProgress(
              aborted
                ? `Dataset run cancelled (${finalStats.passed}/${finalStats.total} passed)`
                : stoppedEarly
                  ? `Stopped on failure (${finalStats.passed}/${finalStats.total} passed)`
                  : `Dataset run complete: ${finalStats.passed}/${finalStats.total} passed`
            )
            if (activeTab === 'dataset') renderActivePanel()
          }
        }
      })()
    })

    execBar.append(targetSel, stopLabel, runBtn, cancelBtn)
    panelHost.append(execBar)

    const resultsHost = document.createElement('div')
    resultsHost.className = 'stack-sm'
    panelHost.append(resultsHost)

    datasetResultsCtrl = createIncrementalResultsController(
      resultsHost,
      'Data-Driven Run Results',
      'dataset-run'
    )
    datasetResultsCtrl.renderFull(datasetReport, runningMode === 'dataset')
  }

  // =========================================================================
  // Tab 2: Dependency Chain
  // =========================================================================
  const renderChainTab = () => {
    const isRunning = runningMode !== null

    const intro = document.createElement('p')
    intro.className = 'dialog-hint'
    intro.textContent =
      'Automatically resolves # @set captures and env.set(...) producers against {{var}} consumers. Click Run Upstream Chain to execute prerequisites in topological order.'
    panelHost.append(intro)

    if (depGraph.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = 'No requests in this .http document.'
      panelHost.append(empty)
      return
    }

    // Visual Dependency Chain SVG DAG above the per-request cards (keyed by reqIdx)
    const dagNodes = depGraph.map((node) => {
      const st = chainStatusByIdx.get(node.index)
      return {
        id: node.id,
        index: node.index,
        name: node.name || `Request ${node.index + 1}`,
        method: node.method,
        ...(st ? { status: st } : {})
      }
    })
    const edgeVarMap = new Map<string, { from: number; to: number; vars: string[] }>()
    for (const node of depGraph) {
      for (const consumedVar of node.consumes) {
        let producerIdx = -1
        for (let j = node.index - 1; j >= 0; j--) {
          if (depGraph[j]?.produces.includes(consumedVar)) {
            producerIdx = depGraph[j].index
            break
          }
        }
        if (producerIdx < 0) {
          for (const upIdx of node.upstreamIndices) {
            if (depGraph[upIdx]?.produces.includes(consumedVar)) {
              producerIdx = depGraph[upIdx].index
              break
            }
          }
        }
        if (producerIdx >= 0 && producerIdx !== node.index) {
          const edgeKey = `${producerIdx}->${node.index}`
          const existing = edgeVarMap.get(edgeKey)
          if (existing) {
            if (!existing.vars.includes(consumedVar)) existing.vars.push(consumedVar)
          } else {
            edgeVarMap.set(edgeKey, { from: producerIdx, to: node.index, vars: [consumedVar] })
          }
        }
      }
    }
    panelHost.append(createDependencyDagSvg(dagNodes, Array.from(edgeVarMap.values())))

    const list = document.createElement('div')
    list.className = 'stack-sm'
    const frag = document.createDocumentFragment()

    const runChainForTarget = (targetIdx: number) => {
      if (runningMode !== null) return
      const chainIndices = getUpstreamChainIndices(opts.doc, targetIdx)
      if (chainIndices.length === 0) return

      const targetReq = opts.doc.requests[targetIdx]
      const title = `Upstream Chain: ${targetReq?.name || `Request ${targetIdx + 1}`}`
      const startedIso = new Date().toISOString()
      const t0 = performance.now()
      const items: RunReportItem[] = []

      chainStatusByIdx.clear()
      chainReport = {
        title,
        startedAt: startedIso,
        durationMs: 0,
        total: 0,
        plannedTotal: chainIndices.length,
        passed: 0,
        failed: 0,
        items
      }

      activeAbort = new AbortController()
      runningMode = 'chain'
      chainRunningIdx = targetIdx
      syncRunningFooter()
      setProgress(`Running upstream chain (${chainIndices.length} steps)…`)
      renderActivePanel()

      void (async () => {
        const signal = activeAbort!.signal
        const accumulatedVars: Record<string, string> = {}
        let passedCnt = 0
        try {
          for (let step = 0; step < chainIndices.length; step++) {
            if (signal.aborted || closed) break
            const reqIdx = chainIndices[step]
            const req = opts.doc.requests[reqIdx]
            if (!req) continue
            setProgress(
              `Step ${step + 1}/${chainIndices.length}: ${req.method} ${truncateCodePoints(req.name, 28)}`
            )
            let item: RunReportItem
            try {
              const res = await opts.runRequest(req, { ...accumulatedVars }, signal)
              if (res.capturedVars && Object.keys(res.capturedVars).length > 0) {
                Object.assign(accumulatedVars, res.capturedVars)
                opts.onChainCapturedVars?.({ ...accumulatedVars })
              }
              item = responseToReportItem(req.name, req.method, req.url, res)
            } catch (err) {
              const msg = formatErrorMessage(err)
              item = {
                requestName: req.name,
                method: req.method,
                url: req.url,
                status: 0,
                latencyMs: 0,
                passed: false,
                error: signal.aborted ? 'Cancelled' : msg,
                assertions: []
              }
            }
            items.push(item)
            chainStatusByIdx.set(reqIdx, item.passed ? 'pass' : 'fail')
            if (item.passed) passedCnt += 1
            chainReport!.durationMs = Math.round(performance.now() - t0)
            chainReport!.total = items.length
            chainReport!.passed = passedCnt
            chainReport!.failed = items.length - passedCnt
            if (!closed && activeTab === 'chain') {
              chainResultsCtrl?.appendRow(item, chainReport!, true)
            }
            if (!item.passed && step < chainIndices.length - 1) {
              // Stop chain if an upstream prerequisite fails
              break
            }
          }
        } finally {
          const aborted = signal.aborted
          activeAbort = null
          runningMode = null
          chainRunningIdx = null
          syncRunningFooter()
          if (!closed) {
            const finalStats = computeRunSummaryStats(items)
            setProgress(
              aborted
                ? `Chain run cancelled (${finalStats.passed}/${finalStats.total} passed)`
                : `Chain complete: ${finalStats.passed}/${finalStats.total} steps passed`
            )
            if (activeTab === 'chain') renderActivePanel()
          }
        }
      })()
    }

    depGraph.forEach((node, idx) => {
      const card = document.createElement('div')
      card.className = idx >= 40 ? 'card stack-sm cv-row' : 'card stack-sm'

      const top = document.createElement('div')
      top.className = 'row wrap'

      const idxSpan = document.createElement('span')
      idxSpan.className = 'mono muted'
      idxSpan.textContent = `#${node.index + 1}`

      const mBadge = document.createElement('span')
      mBadge.className = `badge m-${node.method}`
      mBadge.textContent = node.method

      const nameEl = document.createElement(opts.onSelectRequest ? 'button' : 'strong')
      if (opts.onSelectRequest) {
        ;(nameEl as HTMLButtonElement).type = 'button'
        nameEl.className = 'ghost sm truncate'
        nameEl.style.fontWeight = '600'
        nameEl.addEventListener('click', () => {
          opts.onSelectRequest?.(node.index)
        })
      } else {
        nameEl.className = 'truncate'
      }
      nameEl.textContent = node.name || `Request ${node.index + 1}`
      nameEl.title = node.name
      top.append(idxSpan, mBadge, nameEl)

      if (node.index === opts.activeRequestIndex) {
        const actB = document.createElement('span')
        actB.className = 'badge m-PUT'
        actB.textContent = 'Active'
        top.append(actB)
      }

      const sp = document.createElement('span')
      sp.className = 'spacer'
      top.append(sp)

      const chainLen = node.upstreamIndices.length + 1
      const isThisRunning = runningMode === 'chain' && chainRunningIdx === node.index
      const runChainBtn = document.createElement('button')
      runChainBtn.type = 'button'
      runChainBtn.className = node.upstreamIndices.length > 0 ? 'primary sm' : 'sm'
      runChainBtn.disabled = isRunning
      runChainBtn.append(createIcon(isThisRunning ? 'spinner' : 'play', 12))
      const btnTxt = document.createElement('span')
      btnTxt.textContent =
        node.upstreamIndices.length > 0
          ? `Run Upstream Chain (${chainLen})`
          : 'Run Request'
      runChainBtn.append(btnTxt)
      runChainBtn.addEventListener('click', () => runChainForTarget(node.index))
      top.append(runChainBtn)

      card.append(top)

      // Produces / Consumes badges
      if (node.produces.length > 0 || node.consumes.length > 0) {
        const varsRow = document.createElement('div')
        varsRow.className = 'row wrap'
        varsRow.style.fontSize = '0.75rem'

        if (node.produces.length > 0) {
          const pLbl = document.createElement('span')
          pLbl.className = 'muted'
          pLbl.textContent = 'Produces:'
          varsRow.append(pLbl)
          for (const v of node.produces) {
            const b = document.createElement('span')
            b.className = 'badge st-2xx'
            b.textContent = v
            varsRow.append(b)
          }
        }
        if (node.consumes.length > 0) {
          const cLbl = document.createElement('span')
          cLbl.className = 'muted'
          cLbl.textContent = 'Consumes:'
          varsRow.append(cLbl)
          for (const v of node.consumes) {
            const b = document.createElement('span')
            b.className = 'badge m-PUT'
            b.textContent = `{{${v}}}`
            varsRow.append(b)
          }
        }
        card.append(varsRow)
      }

      // Resolved chain visualization
      const chainRow = document.createElement('div')
      chainRow.className = 'row wrap'
      chainRow.style.fontSize = '0.75rem'
      if (node.upstreamIndices.length > 0) {
        const lbl = document.createElement('span')
        lbl.className = 'muted'
        lbl.textContent = 'Chain:'
        chainRow.append(lbl)
        const chainOrder = [...node.upstreamIndices, node.index]
        chainOrder.forEach((stepIdx, stepPos) => {
          const stepNode = depGraph[stepIdx]
          const chip = document.createElement('code')
          chip.className = 'kbd-chip'
          chip.textContent = truncateCodePoints(
            stepNode?.name || `Request ${stepIdx + 1}`,
            24
          )
          chainRow.append(chip)
          if (stepPos < chainOrder.length - 1) {
            const arrow = document.createElement('span')
            arrow.className = 'muted'
            arrow.setAttribute('aria-hidden', 'true')
            arrow.textContent = '→'
            chainRow.append(arrow)
          }
        })
      } else {
        const indep = document.createElement('span')
        indep.className = 'muted'
        indep.textContent = 'Independent (no upstream request dependencies)'
        chainRow.append(indep)
      }
      card.append(chainRow)

      frag.append(card)
    })

    list.append(frag)
    panelHost.append(list)

    const resultsHost = document.createElement('div')
    resultsHost.className = 'stack-sm'
    panelHost.append(resultsHost)

    chainResultsCtrl = createIncrementalResultsController(
      resultsHost,
      'Upstream Chain Run Results',
      'upstream-chain'
    )
    chainResultsCtrl.renderFull(chainReport, runningMode === 'chain')
  }

  // =========================================================================
  // Tab 3: Workspace Suite
  // =========================================================================
  const renderWorkspaceTab = () => {
    const isRunning = runningMode !== null
    const files = opts.workspaceFiles || []

    const intro = document.createElement('p')
    intro.className = 'dialog-hint'
    intro.textContent =
      'Select workspace .http files to execute sequentially via http.sendFromFile. Captured variables chain automatically within each file.'
    panelHost.append(intro)

    if (files.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state'
      empty.textContent = 'No .http files discovered in this workspace.'
      panelHost.append(empty)
      return
    }

    const computeSelectedReqs = () =>
      files
        .filter((f) => selectedFilePaths.has(f.relativePath))
        .reduce((acc, f) => acc + Math.max(0, f.requestCount), 0)

    const syncWorkspaceRunButton = () => {
      const count = computeSelectedReqs()
      runWsBtn.disabled = runningMode !== null || count === 0
      runWsTxt.textContent =
        runningMode === 'workspace' ? 'Running Suite…' : `Run Workspace Suite (${count})`
    }

    const totalSelectedReqs = computeSelectedReqs()

    const controls = document.createElement('div')
    controls.className = 'row wrap'

    const fileCheckboxes: HTMLInputElement[] = []

    const selectAllBtn = document.createElement('button')
    selectAllBtn.type = 'button'
    selectAllBtn.className = 'sm ghost'
    selectAllBtn.disabled = isRunning
    selectAllBtn.textContent = 'Select All'
    selectAllBtn.addEventListener('click', () => {
      for (const f of files) selectedFilePaths.add(f.relativePath)
      for (const box of fileCheckboxes) box.checked = true
      syncWorkspaceRunButton()
    })

    const selectNoneBtn = document.createElement('button')
    selectNoneBtn.type = 'button'
    selectNoneBtn.className = 'sm ghost'
    selectNoneBtn.disabled = isRunning
    selectNoneBtn.textContent = 'Select None'
    selectNoneBtn.addEventListener('click', () => {
      selectedFilePaths.clear()
      for (const box of fileCheckboxes) box.checked = false
      syncWorkspaceRunButton()
    })

    const stopLbl = document.createElement('label')
    stopLbl.className = 'row'
    stopLbl.style.fontSize = '0.75rem'
    stopLbl.style.cursor = 'pointer'
    const stopCb = document.createElement('input')
    stopCb.type = 'checkbox'
    stopCb.checked = workspaceStopOnFail
    stopCb.disabled = isRunning
    stopCb.addEventListener('change', () => {
      workspaceStopOnFail = stopCb.checked
    })
    const stopTxt = document.createElement('span')
    stopTxt.className = 'muted'
    stopTxt.textContent = 'Stop on fail'
    stopLbl.append(stopCb, stopTxt)

    const sp = document.createElement('span')
    sp.className = 'spacer'

    const runWsBtn = document.createElement('button')
    runWsBtn.type = 'button'
    runWsBtn.className = 'primary sm'
    runWsBtn.disabled = isRunning || totalSelectedReqs === 0
    runWsBtn.append(createIcon(runningMode === 'workspace' ? 'spinner' : 'play', 13))
    const runWsTxt = document.createElement('span')
    runWsTxt.textContent =
      runningMode === 'workspace'
        ? 'Running Suite…'
        : `Run Workspace Suite (${totalSelectedReqs})`
    runWsBtn.append(runWsTxt)

    const cancelWsBtn = document.createElement('button')
    cancelWsBtn.type = 'button'
    cancelWsBtn.className = 'sm danger'
    cancelWsBtn.hidden = runningMode !== 'workspace'
    cancelWsBtn.append(createIcon('close', 12))
    const cwTxt = document.createElement('span')
    cwTxt.textContent = 'Cancel'
    cancelWsBtn.append(cwTxt)
    cancelWsBtn.addEventListener('click', cancelActiveRun)

    controls.append(selectAllBtn, selectNoneBtn, stopLbl, sp, runWsBtn, cancelWsBtn)
    panelHost.append(controls)

    // File checkbox list
    const fileList = document.createElement('div')
    fileList.className = 'card stack-sm'
    fileList.style.maxBlockSize = '210px'
    fileList.style.overflow = 'auto'

    const frag = document.createDocumentFragment()
    files.forEach((f, idx) => {
      const row = document.createElement('div')
      row.className = idx >= 40 ? 'row cv-row' : 'row'

      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = selectedFilePaths.has(f.relativePath)
      cb.disabled = isRunning
      cb.addEventListener('change', () => {
        if (cb.checked) selectedFilePaths.add(f.relativePath)
        else selectedFilePaths.delete(f.relativePath)
        syncWorkspaceRunButton()
      })
      fileCheckboxes.push(cb)

      const hit = createCheckboxHitbox(cb, `Include ${f.relativePath}`)
      const icon = createIcon('file', 13)
      const pathSpan = document.createElement('span')
      pathSpan.className = 'mono truncate grow'
      pathSpan.textContent = f.relativePath
      pathSpan.title = f.relativePath

      const cntBadge = document.createElement('span')
      cntBadge.className = 'badge m-HEAD'
      cntBadge.textContent = plural(f.requestCount, 'req')

      row.append(hit, icon, pathSpan, cntBadge)
      frag.append(row)
    })
    fileList.append(frag)
    panelHost.append(fileList)

    const resultsHost = document.createElement('div')
    resultsHost.className = 'stack-sm'
    panelHost.append(resultsHost)

    workspaceResultsCtrl = createIncrementalResultsController(
      resultsHost,
      'Workspace Suite Results',
      'workspace-suite'
    )
    workspaceResultsCtrl.renderFull(workspaceReport, runningMode === 'workspace')

    runWsBtn.addEventListener('click', () => {
      if (runningMode !== null) return
      const chosenFiles = files.filter(
        (f) => selectedFilePaths.has(f.relativePath) && f.requestCount > 0
      )
      if (chosenFiles.length === 0) return

      const title = `Workspace Suite (${plural(chosenFiles.length, 'file')})`
      const startedIso = new Date().toISOString()
      const t0 = performance.now()
      const items: RunReportItem[] = []
      const plannedTotal = chosenFiles.reduce((acc, f) => acc + f.requestCount, 0)
      workspaceReport = {
        title,
        startedAt: startedIso,
        durationMs: 0,
        total: 0,
        plannedTotal,
        passed: 0,
        failed: 0,
        items
      }

      activeAbort = new AbortController()
      runningMode = 'workspace'
      syncRunningFooter()
      setProgress(`Starting Workspace Suite (${chosenFiles.length} files)…`)
      renderActivePanel()

      void (async () => {
        const signal = activeAbort!.signal
        let stoppedEarly = false
        let passedCnt = 0
        try {
          for (let fIdx = 0; fIdx < chosenFiles.length; fIdx++) {
            if (signal.aborted || closed) break
            const file = chosenFiles[fIdx]
            const runtimeVars: Record<string, string> = {}

            for (let reqIdx = 0; reqIdx < file.requestCount; reqIdx++) {
              if (signal.aborted || closed) break
              const meta = file.requests[reqIdx]
              const reqLabel = `${file.name} · ${meta?.name || `Request ${reqIdx + 1}`}`
              setProgress(
                `File ${fIdx + 1}/${chosenFiles.length} (${file.name}) · Req ${reqIdx + 1}/${file.requestCount}`
              )

              let item: RunReportItem
              try {
                const payload = await orca.plugin.request(
                  'http.sendFromFile',
                  {
                    relativePath: file.relativePath,
                    requestIndex: reqIdx,
                    envName: opts.envName,
                    ...(Object.keys(runtimeVars).length > 0
                      ? { runtimeVars: { ...runtimeVars } }
                      : {})
                  },
                  { signal, timeoutMs: 120_000 }
                )
                if (signal.aborted || closed) break
                const res = payload.response
                if (res.capturedVars) {
                  Object.assign(runtimeVars, res.capturedVars)
                }
                item = responseToReportItem(
                  `${file.name} · ${payload.entry?.name || meta?.name || `Request ${reqIdx + 1}`}`,
                  meta?.method || res.method || 'GET',
                  meta?.url || res.url || '',
                  res
                )
              } catch (err) {
                const msg = formatErrorMessage(err)
                item = {
                  requestName: reqLabel,
                  method: (meta?.method || 'GET').toUpperCase(),
                  url: meta?.url || '',
                  status: 0,
                  latencyMs: 0,
                  passed: false,
                  error: signal.aborted ? 'Cancelled' : msg,
                  assertions: []
                }
              }

              items.push(item)
              if (item.passed) passedCnt += 1
              workspaceReport!.durationMs = Math.round(performance.now() - t0)
              workspaceReport!.total = items.length
              workspaceReport!.passed = passedCnt
              workspaceReport!.failed = items.length - passedCnt
              if (!closed && activeTab === 'workspace') {
                workspaceResultsCtrl?.appendRow(item, workspaceReport!, true)
              }
              if (workspaceStopOnFail && !item.passed) {
                stoppedEarly = true
                break
              }
            }
            if (stoppedEarly) break
          }
        } finally {
          const aborted = signal.aborted
          activeAbort = null
          runningMode = null
          syncRunningFooter()
          if (!closed) {
            const finalStats = computeRunSummaryStats(items)
            setProgress(
              aborted
                ? `Workspace suite cancelled (${finalStats.passed}/${finalStats.total} passed)`
                : stoppedEarly
                  ? `Stopped on failure (${finalStats.passed}/${finalStats.total} passed)`
                  : `Workspace suite complete: ${finalStats.passed}/${finalStats.total} passed`
            )
            if (activeTab === 'workspace') renderActivePanel()
          }
        }
      })()
    })
  }

  const renderActivePanel = () => {
    const activeDef = tabDefs.find((t) => t.id === activeTab) || tabDefs[0]
    panelHost.setAttribute('aria-labelledby', activeDef.tabId)
    panelHost.textContent = ''
    if (activeTab === 'dataset') {
      renderDatasetTab()
    } else if (activeTab === 'chain') {
      renderChainTab()
    } else {
      renderWorkspaceTab()
    }
    if (progressText) statusSpan.textContent = progressText
  }

  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
    closed = true
    if (activeAbort && !activeAbort.signal.aborted) {
      activeAbort.abort()
    }
    activeAbort = null
    runningMode = null
    dlg.remove()
    if (previouslyFocused && previouslyFocused.isConnected) {
      try {
        previouslyFocused.focus()
      } catch {
        // ignore unfocusable element
      }
    }
  })

  document.body.append(dlg)
  syncTabs()
  renderActivePanel()
  dlg.showModal()
}
