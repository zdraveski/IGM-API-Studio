import '../../protocol'
import { tryFormatJson } from '../../shared/diff'
import { createEmptyStateGraphic, createLatencySparkBar } from '../../shared/graphics'
import { createIcon } from '../../shared/icons'
import { renderHighlightedJson } from '../../shared/json-highlight'
import { formatBytes, showToast } from '../../shared/styles'
import type { ProxyRecordedEntry, RecordingProxyStatus } from '../../shared/types'
import {
  copyWithFeedback,
  debounce,
  methodBadgeClass,
  nextUid,
  plural,
  renderTruncationNotice
} from '../../shared/ui-components'

export type ProxyKindFilter = 'all' | 'http' | 'connect'

export interface ProxyViewState {
  status: RecordingProxyStatus
  preferredPort: string
  includeStaticAssets: boolean
  searchFilter: string
  kindFilter: ProxyKindFilter
  expandedIds: Set<string>
  busyAction: '' | 'start' | 'stop' | 'refresh' | 'clear' | 'export'
  lastExportInfo: string
}

export interface ProxyViewOptions {
  state: ProxyViewState
  onWorkspaceChanged?: () => void
  onRequestRerender: () => void
}

const MAX_DISPLAY_ENTRIES = 300

function formatCaptureTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function statusBadgeClass(status: number): string {
  if (status >= 200 && status < 300) return 'st-2xx'
  if (status >= 300 && status < 400) return 'st-3xx'
  if (status >= 400 && status < 500) return 'st-4xx'
  if (status >= 500) return 'st-5xx'
  return 'm-HEAD'
}

function formatHeadersText(headers: Record<string, string>): string {
  const rows = Object.entries(headers || {})
  return rows.length > 0 ? rows.map(([k, v]) => `${k}: ${v}`).join('\n') : '(no headers)'
}

export function createProxyViewState(): ProxyViewState {
  return {
    status: {
      running: false,
      port: null,
      url: null,
      totalCaptured: 0,
      entries: []
    },
    preferredPort: '8888',
    includeStaticAssets: false,
    searchFilter: '',
    kindFilter: 'all',
    expandedIds: new Set(),
    busyAction: '',
    lastExportInfo: ''
  }
}

/**
 * Replaces local proxy status snapshot with the latest worker state.
 */
export function applyProxyStatus(state: ProxyViewState, status: RecordingProxyStatus | null | undefined): void {
  if (!status || typeof status !== 'object') {
    state.status = { running: false, port: null, url: null, totalCaptured: 0, entries: [] }
    state.expandedIds.clear()
    return
  }
  const entries = Array.isArray(status.entries) ? status.entries.slice(0, MAX_DISPLAY_ENTRIES) : []
  state.status = {
    running: Boolean(status.running),
    port: status.port ?? null,
    url: status.url ?? null,
    totalCaptured: status.totalCaptured ?? entries.length,
    entries
  }
  const liveIds = new Set(entries.map((e) => e.id))
  for (const id of [...state.expandedIds]) {
    if (!liveIds.has(id)) state.expandedIds.delete(id)
  }
}

/**
 * Appends/prepends a live `proxy.hit` entry while maintaining deduplication and cap.
 */
export function applyProxyHit(state: ProxyViewState, entry: ProxyRecordedEntry): void {
  const existing = state.status.entries
  const hadEntry = existing.some((e) => e.id === entry.id)
  const nextEntries = [entry, ...existing.filter((e) => e.id !== entry.id)].slice(
    0,
    MAX_DISPLAY_ENTRIES
  )
  state.status = {
    ...state.status,
    totalCaptured: hadEntry
      ? Math.max(state.status.totalCaptured, nextEntries.length)
      : Math.max(state.status.totalCaptured + 1, nextEntries.length),
    entries: nextEntries
  }
}

function renderBodyPreview(label: string, body: string): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'stack-sm'

  const head = document.createElement('div')
  head.className = 'row'
  const title = document.createElement('span')
  title.className = 'field-label grow'
  title.style.margin = '0'
  title.textContent = label

  const cp = document.createElement('button')
  cp.type = 'button'
  cp.className = 'sm ghost'
  cp.append(createIcon('copy', 12))
  const cpTxt = document.createElement('span')
  cpTxt.textContent = 'Copy'
  cp.append(cpTxt)
  cp.addEventListener('click', () => {
    void copyWithFeedback(cp, body, `${label} copied`)
  })
  head.append(title, cp)

  const pre = document.createElement('pre')
  pre.className = 'code-view'
  pre.style.maxBlockSize = '150px'
  const formatted = tryFormatJson(body)
  if (formatted.isJson) {
    renderHighlightedJson(pre, formatted.formatted)
  } else {
    pre.textContent = body
  }

  wrap.append(head, pre)
  return wrap
}

let liveProxyRef: { root: HTMLElement; refresh: () => void } | null = null

export function refreshProxyTrafficInPlace(): boolean {
  if (!liveProxyRef || !liveProxyRef.root.isConnected) {
    liveProxyRef = null
    return false
  }
  liveProxyRef.refresh()
  return true
}

export function renderProxyView(opts: ProxyViewOptions): HTMLElement {
  const { state } = opts
  let st = state.status

  const root = document.createElement('div')
  root.className = 'stack'

  const getFilteredEntries = (): ProxyRecordedEntry[] => {
    const q = state.searchFilter.trim().toLowerCase()
    return st.entries.filter((e) => {
      if (state.kindFilter !== 'all' && e.kind !== state.kindFilter) return false
      if (!q) return true
      const hay = `${e.kind} ${e.method} ${e.status} ${e.host} ${e.url}`.toLowerCase()
      return hay.includes(q)
    })
  }

  const handleStart = async () => {
    const rawPort = state.preferredPort.trim()
    let port: number | undefined
    if (rawPort !== '') {
      const n = Number(rawPort)
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        showToast('Port must be 0 (auto) or an integer between 1 and 65535.', 'warn')
        return
      }
      port = n
    }
    state.busyAction = 'start'
    opts.onRequestRerender()
    try {
      const next = await orca.plugin.request('proxy.start', port !== undefined ? { port } : {})
      applyProxyStatus(state, next)
      if (next.port) state.preferredPort = String(next.port)
      showToast(
        next.port ? `Recording proxy listening on 127.0.0.1:${next.port}` : 'Recording proxy started',
        'ok'
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to start recording proxy', 'err')
    } finally {
      state.busyAction = ''
      opts.onRequestRerender()
    }
  }

  const handleStop = async () => {
    state.busyAction = 'stop'
    opts.onRequestRerender()
    try {
      const next = await orca.plugin.request('proxy.stop', undefined)
      applyProxyStatus(state, next)
      showToast('Recording proxy stopped', 'info')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to stop recording proxy', 'err')
    } finally {
      state.busyAction = ''
      opts.onRequestRerender()
    }
  }

  const handleRefresh = async () => {
    state.busyAction = 'refresh'
    opts.onRequestRerender()
    try {
      const next = await orca.plugin.request('proxy.status', undefined)
      applyProxyStatus(state, next)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to refresh proxy status', 'err')
    } finally {
      state.busyAction = ''
      opts.onRequestRerender()
    }
  }

  const handleClear = async () => {
    state.busyAction = 'clear'
    opts.onRequestRerender()
    try {
      const next = await orca.plugin.request('proxy.clear', undefined)
      applyProxyStatus(state, next)
      state.lastExportInfo = ''
      showToast('Captured proxy traffic cleared', 'info')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to clear captured traffic', 'err')
    } finally {
      state.busyAction = ''
      opts.onRequestRerender()
    }
  }

  const handleExport = async (entryIds?: string[]) => {
    state.busyAction = 'export'
    opts.onRequestRerender()
    try {
      const res = await orca.plugin.request('proxy.exportHttp', {
        ...(entryIds && entryIds.length > 0 ? { entryIds } : {}),
        excludeStatic: !state.includeStaticAssets
      })
      state.lastExportInfo = `Exported ${plural(res.count, 'request')} to ${res.relativePath}`
      showToast(state.lastExportInfo, 'ok')
      opts.onWorkspaceChanged?.()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to export .http file', 'err')
    } finally {
      state.busyAction = ''
      opts.onRequestRerender()
    }
  }

  // --- 1. Controls Card ---
  const ctrlCard = document.createElement('div')
  ctrlCard.className = 'card stack'

  const headerRow = document.createElement('div')
  headerRow.className = 'row wrap'
  const titleWrap = document.createElement('div')
  titleWrap.className = 'row grow'
  titleWrap.append(createIcon('proxy', 15))
  const titleEl = document.createElement('strong')
  titleEl.textContent = 'Local Recording Proxy'
  titleWrap.append(titleEl)

  const statusBadge = document.createElement('span')
  statusBadge.className = `badge ${st.running ? 'st-2xx' : 'm-HEAD'}`
  if (st.running && st.port) {
    const pulseDot = document.createElement('span')
    pulseDot.className = 'live-pulse-dot'
    pulseDot.setAttribute('aria-hidden', 'true')
    statusBadge.append(pulseDot)
    const stTxt = document.createElement('span')
    stTxt.textContent = `Listening :${st.port}`
    statusBadge.append(stTxt)
  } else {
    statusBadge.textContent = 'Stopped'
  }

  const countEl = document.createElement('span')
  countEl.className = 'mono muted'
  countEl.style.fontSize = '0.75rem'
  countEl.textContent = `${st.totalCaptured} captured`

  headerRow.append(titleWrap, statusBadge, countEl)

  const controlsRow = document.createElement('div')
  controlsRow.className = 'row wrap'

  const portId = nextUid('proxy-port')
  const portLbl = document.createElement('label')
  portLbl.htmlFor = portId
  portLbl.className = 'muted'
  portLbl.style.fontSize = '0.75rem'
  portLbl.textContent = 'Port'

  const portInp = document.createElement('input')
  portInp.id = portId
  portInp.type = 'number'
  portInp.min = '0'
  portInp.max = '65535'
  portInp.className = 'mono'
  portInp.style.inlineSize = '68px'
  portInp.placeholder = '0 = auto'
  portInp.value = state.preferredPort
  portInp.disabled = st.running || state.busyAction !== ''
  portInp.addEventListener('input', () => {
    state.preferredPort = portInp.value
  })
  portInp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !st.running && state.busyAction === '') {
      if (e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      void handleStart()
    }
  })

  const toggleBtn = document.createElement('button')
  toggleBtn.type = 'button'
  toggleBtn.className = st.running ? 'sm danger' : 'sm primary'
  toggleBtn.disabled = state.busyAction === 'start' || state.busyAction === 'stop'
  toggleBtn.append(
    createIcon(
      state.busyAction === 'start' || state.busyAction === 'stop'
        ? 'spinner'
        : st.running
          ? 'close'
          : 'play',
      13
    )
  )
  const toggleLbl = document.createElement('span')
  toggleLbl.textContent = st.running
    ? state.busyAction === 'stop'
      ? 'Stopping…'
      : 'Stop'
    : state.busyAction === 'start'
      ? 'Starting…'
      : 'Start'
  toggleBtn.title = st.running ? 'Stop Local Recording Proxy' : 'Start Local Recording Proxy'
  toggleBtn.append(toggleLbl)
  toggleBtn.addEventListener('click', () => {
    if (st.running) void handleStop()
    else void handleStart()
  })

  const refreshBtn = document.createElement('button')
  refreshBtn.type = 'button'
  refreshBtn.className = 'sm ghost'
  refreshBtn.disabled = state.busyAction !== ''
  refreshBtn.title = 'Refresh recording proxy status'
  refreshBtn.append(createIcon(state.busyAction === 'refresh' ? 'spinner' : 'refresh', 13))
  const refLbl = document.createElement('span')
  refLbl.textContent = 'Refresh'
  refreshBtn.append(refLbl)
  refreshBtn.addEventListener('click', () => void handleRefresh())

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = 'sm ghost'
  clearBtn.disabled = st.entries.length === 0 || state.busyAction !== ''
  clearBtn.textContent = 'Clear'
  clearBtn.addEventListener('click', () => void handleClear())

  controlsRow.append(portLbl, portInp, toggleBtn, refreshBtn, clearBtn)
  ctrlCard.append(headerRow, controlsRow)

  // Copyable HTTP_PROXY snippet when running
  if (st.running && st.port) {
    const proxyUrl = st.url || `http://127.0.0.1:${st.port}`
    const httpEnvSnippet = `HTTP_PROXY=${proxyUrl}`
    const fullEnvSnippet = `HTTP_PROXY=${proxyUrl} HTTPS_PROXY=${proxyUrl}`

    const envBox = document.createElement('div')
    envBox.className = 'inline-result'

    const envRow = document.createElement('div')
    envRow.className = 'row wrap'
    const code = document.createElement('code')
    code.className = 'mono truncate grow'
    code.style.fontSize = '0.75rem'
    code.textContent = httpEnvSnippet
    code.title = httpEnvSnippet

    const cpHttpBtn = document.createElement('button')
    cpHttpBtn.type = 'button'
    cpHttpBtn.className = 'sm'
    cpHttpBtn.append(createIcon('copy', 12))
    const cpHttpTxt = document.createElement('span')
    cpHttpTxt.textContent = 'Copy HTTP_PROXY'
    cpHttpBtn.append(cpHttpTxt)
    cpHttpBtn.addEventListener('click', () => {
      void copyWithFeedback(cpHttpBtn, httpEnvSnippet, `Copied ${httpEnvSnippet}`)
    })

    const cpBothBtn = document.createElement('button')
    cpBothBtn.type = 'button'
    cpBothBtn.className = 'sm ghost'
    cpBothBtn.textContent = 'HTTP + HTTPS'
    cpBothBtn.title = `Copy ${fullEnvSnippet}`
    cpBothBtn.addEventListener('click', () => {
      void copyWithFeedback(cpBothBtn, fullEnvSnippet, 'Copied HTTP_PROXY + HTTPS_PROXY snippet')
    })

    envRow.append(code, cpHttpBtn, cpBothBtn)

    const envHint = document.createElement('div')
    envHint.className = 'muted'
    envHint.style.fontSize = '0.75rem'
    envHint.textContent =
      'Loopback-only listener (127.0.0.1). Auth/Cookie headers are automatically redacted in logs and exports.'
    envBox.append(envRow, envHint)
    ctrlCard.append(envBox)
  }

  // Export .http bar
  const exportRow = document.createElement('div')
  exportRow.className = 'row wrap card-divider'

  const staticCb = document.createElement('input')
  staticCb.type = 'checkbox'
  staticCb.checked = state.includeStaticAssets
  staticCb.addEventListener('change', () => {
    state.includeStaticAssets = staticCb.checked
  })
  const staticLbl = document.createElement('label')
  staticLbl.className = 'row grow'
  staticLbl.style.cssText = 'min-block-size:24px;cursor:pointer;font-size:0.75rem;'
  const staticTxt = document.createElement('span')
  staticTxt.textContent = 'Include static assets'
  staticLbl.append(staticCb, staticTxt)

  const httpTotalCount = st.entries.filter((e) => e.kind === 'http').length
  const exportBtn = document.createElement('button')
  exportBtn.type = 'button'
  exportBtn.className = 'sm'
  exportBtn.disabled = httpTotalCount === 0 || state.busyAction !== ''
  exportBtn.append(createIcon(state.busyAction === 'export' ? 'spinner' : 'download', 13))
  const expLbl = document.createElement('span')
  expLbl.textContent = state.busyAction === 'export' ? 'Exporting…' : 'Export .http'
  exportBtn.append(expLbl)
  exportBtn.addEventListener('click', () => {
    const filtered = getFilteredEntries()
    const isFiltered = state.searchFilter.trim() !== '' || state.kindFilter !== 'all'
    const ids = isFiltered ? filtered.filter((e) => e.kind === 'http').map((e) => e.id) : undefined
    if (isFiltered && (!ids || ids.length === 0)) {
      showToast('No HTTP entries match the current filter to export.', 'warn')
      return
    }
    void handleExport(ids)
  })

  exportRow.append(staticLbl, exportBtn)
  ctrlCard.append(exportRow)

  if (state.lastExportInfo) {
    const expInfo = document.createElement('div')
    expInfo.className = 'row'
    expInfo.style.fontSize = '0.75rem'
    expInfo.style.color = 'var(--as-ok)'
    expInfo.append(createIcon('checkCircle', 13))
    const txt = document.createElement('span')
    txt.textContent = state.lastExportInfo
    expInfo.append(txt)
    ctrlCard.append(expInfo)
  }

  root.append(ctrlCard)

  // --- 2. Traffic Filter Bar ---
  const filterBar = document.createElement('div')
  filterBar.className = 'filter-bar'

  const searchInp = document.createElement('input')
  searchInp.type = 'search'
  searchInp.className = 'grow'
  searchInp.placeholder = 'Filter host, URL, method, or status…'
  searchInp.setAttribute('aria-label', 'Filter captured proxy traffic')
  searchInp.value = state.searchFilter

  const kindSeg = document.createElement('div')
  kindSeg.className = 'segmented'
  kindSeg.setAttribute('role', 'group')
  kindSeg.setAttribute('aria-label', 'Filter proxy entry kind')
  for (const [val, label] of [
    ['all', 'All'],
    ['http', 'HTTP'],
    ['connect', 'CONNECT']
  ] as [ProxyKindFilter, string][]) {
    const b = document.createElement('button')
    b.type = 'button'
    b.setAttribute('aria-pressed', String(state.kindFilter === val))
    b.textContent = label
    b.addEventListener('click', () => {
      if (state.kindFilter === val) return
      state.kindFilter = val
      for (const child of Array.from(kindSeg.querySelectorAll('button'))) {
        child.setAttribute('aria-pressed', String(child === b))
      }
      renderTrafficList()
    })
    kindSeg.append(b)
  }

  filterBar.append(searchInp, kindSeg)
  root.append(filterBar)

  // --- 3. Captured Traffic List ---
  const listWrap = document.createElement('div')
  listWrap.className = 'stack-sm'
  listWrap.setAttribute('role', 'region')
  listWrap.setAttribute('aria-label', 'Captured proxy traffic')

  const renderTrafficList = () => {
    listWrap.textContent = ''
    const filtered = getFilteredEntries()

    if (st.entries.length === 0) {
      const empty = createEmptyStateGraphic('proxy', {
        title: st.running ? 'Waiting for proxied traffic…' : 'Recording proxy is idle',
        subtitle:
          st.running && st.port
            ? `Run curl, Node, or your app with HTTP_PROXY=http://127.0.0.1:${st.port} to record HTTP requests and CONNECT tunnels.`
            : 'Start the proxy above to capture local HTTP traffic and export it straight to a .http collection.',
        ...(st.running && st.port
          ? { hint: `HTTP_PROXY=http://127.0.0.1:${st.port}` }
          : {
              actions: [
                {
                  label: 'Start Recording Proxy',
                  icon: 'play',
                  primary: true,
                  onClick: () => void handleStart()
                }
              ]
            })
      })
      empty.classList.add('card')
      listWrap.append(empty)
      return
    }

    if (filtered.length === 0) {
      const noMatch = document.createElement('div')
      noMatch.className = 'empty-state card'
      const msg = document.createElement('span')
      msg.textContent = `No captured entries matching "${state.searchFilter || state.kindFilter}".`
      const resetBtn = document.createElement('button')
      resetBtn.type = 'button'
      resetBtn.className = 'sm ghost'
      resetBtn.textContent = 'Reset Filters'
      resetBtn.addEventListener('click', () => {
        state.searchFilter = ''
        state.kindFilter = 'all'
        searchInp.value = ''
        for (const child of Array.from(kindSeg.querySelectorAll('button'))) {
          child.setAttribute('aria-pressed', String(child.textContent === 'All'))
        }
        renderTrafficList()
      })
      noMatch.append(msg, resetBtn)
      listWrap.append(noMatch)
      return
    }

    const shown = filtered.slice(0, MAX_DISPLAY_ENTRIES)
    const maxMs = Math.max(1, ...shown.map((e) => e.durationMs || 0))
    shown.forEach((entry, idx) => {
      const isExpanded = state.expandedIds.has(entry.id)
      const item = document.createElement('div')
      item.className = idx >= 40 ? 'inline-result cv-row' : 'inline-result'

      const toggleRow = document.createElement('button')
      toggleRow.type = 'button'
      toggleRow.className = 'list-item'
      toggleRow.style.padding = '2px 4px'
      toggleRow.setAttribute('aria-expanded', String(isExpanded))

      toggleRow.append(createIcon(isExpanded ? 'chevronDown' : 'chevronRight', 13))

      const primaryBadge = document.createElement('span')
      primaryBadge.className =
        entry.kind === 'connect' ? 'badge m-PUT' : `badge ${methodBadgeClass(entry.method)}`
      primaryBadge.textContent = entry.kind === 'connect' ? 'CONNECT' : entry.method

      const statusBadgeEl = document.createElement('span')
      statusBadgeEl.className = `badge ${statusBadgeClass(entry.status)}`
      statusBadgeEl.textContent = entry.status > 0 ? String(entry.status) : 'ERR'

      const urlEl = document.createElement('span')
      urlEl.className = 'mono truncate grow'
      urlEl.style.fontSize = '0.75rem'
      urlEl.textContent = entry.url || entry.host
      urlEl.title = entry.url || entry.host

      const spark = createLatencySparkBar(entry.durationMs, maxMs)

      const durEl = document.createElement('span')
      durEl.className = 'mono muted'
      durEl.style.fontSize = '0.75rem'
      durEl.style.flex = 'none'
      durEl.textContent = `${entry.durationMs} ms`

      toggleRow.append(primaryBadge, statusBadgeEl, urlEl, spark, durEl)
      toggleRow.addEventListener('click', () => {
        if (state.expandedIds.has(entry.id)) state.expandedIds.delete(entry.id)
        else state.expandedIds.add(entry.id)
        renderTrafficList()
      })
      item.append(toggleRow)

      if (isExpanded) {
        const detail = document.createElement('div')
        detail.className = 'stack-sm card-divider'

        const metaRow = document.createElement('div')
        metaRow.className = 'row wrap'
        const metaInfo = document.createElement('span')
        metaInfo.className = 'mono muted grow'
        metaInfo.style.fontSize = '0.75rem'
        metaInfo.textContent = `${formatCaptureTime(entry.timestamp)} · ${entry.host} · ${formatBytes(entry.sizeBytes)}`

        const shield = document.createElement('span')
        shield.className = 'row muted'
        shield.style.fontSize = '0.75rem'
        shield.append(createIcon('shieldCheck', 12))
        const shTxt = document.createElement('span')
        shTxt.textContent = 'Redacted'
        shield.append(shTxt)

        const cpUrlBtn = document.createElement('button')
        cpUrlBtn.type = 'button'
        cpUrlBtn.className = 'sm ghost'
        cpUrlBtn.textContent = 'Copy URL'
        cpUrlBtn.addEventListener('click', () => {
          void copyWithFeedback(cpUrlBtn, entry.url || entry.host, 'URL copied')
        })

        metaRow.append(metaInfo, shield, cpUrlBtn)

        if (entry.kind === 'http') {
          const expOneBtn = document.createElement('button')
          expOneBtn.type = 'button'
          expOneBtn.className = 'sm ghost'
          expOneBtn.textContent = 'Export .http'
          expOneBtn.disabled = state.busyAction !== ''
          expOneBtn.addEventListener('click', () => void handleExport([entry.id]))
          metaRow.append(expOneBtn)
        }
        detail.append(metaRow)

        if (entry.truncated) {
          const trWarn = document.createElement('div')
          trWarn.className = 'field-warn'
          trWarn.append(createIcon('alertTriangle', 13))
          const trTxt = document.createElement('span')
          trTxt.textContent = 'Captured payload exceeded buffer cap and was truncated.'
          trWarn.append(trTxt)
          detail.append(trWarn)
        }

        if (entry.kind === 'connect') {
          const note = document.createElement('div')
          note.className = 'muted'
          note.style.fontSize = '0.75rem'
          note.textContent = `TLS CONNECT tunnel to ${entry.host}. Encrypted payload is passed through unmodified (metadata recorded only).`
          detail.append(note)
        } else {
          const reqHdrLbl = document.createElement('div')
          reqHdrLbl.className = 'field-label'
          reqHdrLbl.style.margin = '0'
          reqHdrLbl.textContent = `Request Headers (${Object.keys(entry.requestHeaders || {}).length})`
          const reqHdrPre = document.createElement('pre')
          reqHdrPre.className = 'wire-dump'
          reqHdrPre.style.maxBlockSize = '120px'
          reqHdrPre.textContent = formatHeadersText(entry.requestHeaders)
          detail.append(reqHdrLbl, reqHdrPre)

          if (entry.requestBody && entry.requestBody.trim()) {
            detail.append(renderBodyPreview('Request Body', entry.requestBody))
          }

          const resHdrLbl = document.createElement('div')
          resHdrLbl.className = 'field-label'
          resHdrLbl.style.margin = '0'
          resHdrLbl.textContent = `Response Headers (${Object.keys(entry.responseHeaders || {}).length})`
          const resHdrPre = document.createElement('pre')
          resHdrPre.className = 'wire-dump'
          resHdrPre.style.maxBlockSize = '120px'
          resHdrPre.textContent = formatHeadersText(entry.responseHeaders)
          detail.append(resHdrLbl, resHdrPre)

          if (entry.responseBody && entry.responseBody.trim()) {
            detail.append(renderBodyPreview('Response Body', entry.responseBody))
          }
        }

        item.append(detail)
      }

      listWrap.append(item)
    })

    if (filtered.length > shown.length) {
      listWrap.append(renderTruncationNotice(shown.length, filtered.length, 'captured entries'))
    }
  }

  const debouncedSearch = debounce(() => {
    state.searchFilter = searchInp.value
    renderTrafficList()
  }, 150)
  searchInp.addEventListener('input', debouncedSearch)
  renderTrafficList()

  liveProxyRef = {
    root,
    refresh: () => {
      st = state.status
      countEl.textContent = `${st.totalCaptured} captured`
      clearBtn.disabled = st.entries.length === 0 || state.busyAction !== ''
      exportBtn.disabled = !st.entries.some((e) => e.kind === 'http') || state.busyAction !== ''
      renderTrafficList()
    }
  }

  root.append(listWrap)
  return root
}
