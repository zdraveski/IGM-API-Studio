import '../../protocol'
import { tryFormatJson } from '../../shared/diff'
import { createEmptyStateGraphic, createLatencySparkBar } from '../../shared/graphics'
import { serializeHttpDocument } from '../../shared/http-parser'
import { createIcon } from '../../shared/icons'
import { renderHighlightedJson } from '../../shared/json-highlight'
import { redactBody, redactHeaders, redactTextSecrets, redactUrl } from '../../shared/redaction'
import { formatBytes, formatTimeAgo, showToast } from '../../shared/styles'
import type { AgentHandoffGoal, HistoryEntry, HttpMethod } from '../../shared/types'
import {
  confirmActionDialog,
  copyWithFeedback,
  createCheckboxHitbox,
  createIconButton,
  createPopupMenu,
  debounce,
  formatStatusBadge,
  methodBadgeClass,
  plural,
  renderDiffView,
  renderTruncationNotice
} from '../../shared/ui-components'

export type HistoryStatusFilter = 'all' | '2xx' | '3xx' | '4xx' | '5xx' | 'errors'
export type HistoryLatencyFilter = 'all' | 'slow200' | 'slow1000'

export interface HistoryViewState {
  searchText: string
  methodFilter: string
  statusFilter: HistoryStatusFilter
  latencyFilter: HistoryLatencyFilter
  pinnedOnly: boolean
  selectedId: string
  compareMode: boolean
  compareIds: string[]
  busyId: string
}

export interface HistoryViewOptions {
  state: HistoryViewState
  entries: HistoryEntry[]
  onEntriesChanged: (nextEntries: HistoryEntry[]) => void
  onReplayRequest?: (entry: HistoryEntry) => void | Promise<void>
  onAgentHandoff?: (goal: AgentHandoffGoal, entry: HistoryEntry) => void
  onWorkspaceChanged?: () => void
  onRequestRerender: () => void
}

const VALID_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

const HOP_BY_HOP = new Set([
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

export function createHistoryViewState(): HistoryViewState {
  return {
    searchText: '',
    methodFilter: 'ALL',
    statusFilter: 'all',
    latencyFilter: 'all',
    pinnedOnly: false,
    selectedId: '',
    compareMode: false,
    compareIds: [],
    busyId: ''
  }
}

/**
 * Pure filter + pin-first sort helper for History Pro.
 */
export function filterHistoryEntries(
  entries: HistoryEntry[],
  state: Pick<
    HistoryViewState,
    'searchText' | 'methodFilter' | 'statusFilter' | 'latencyFilter' | 'pinnedOnly'
  >
): HistoryEntry[] {
  const q = state.searchText.trim().toLowerCase()
  const method = state.methodFilter.toUpperCase()

  const filtered = (Array.isArray(entries) ? entries : []).filter((e) => {
    if (!e || typeof e !== 'object') return false
    if (state.pinnedOnly && !e.pinned) return false
    const eMethod = String(e.method || 'GET').toUpperCase()
    if (method !== 'ALL' && eMethod !== method) return false

    const resp = e.response
    const st = typeof resp?.status === 'number' ? resp.status : 0
    if (state.statusFilter === '2xx' && !(st >= 200 && st < 300)) return false
    if (state.statusFilter === '3xx' && !(st >= 300 && st < 400)) return false
    if (state.statusFilter === '4xx' && !(st >= 400 && st < 500)) return false
    if (state.statusFilter === '5xx' && !(st >= 500)) return false
    if (state.statusFilter === 'errors' && !(st === 0 || st >= 400 || Boolean(resp?.error))) {
      return false
    }

    const ms = resp?.timing?.totalMs ?? 0
    if (state.latencyFilter === 'slow200' && ms <= 200) return false
    if (state.latencyFilter === 'slow1000' && ms <= 1000) return false

    if (q) {
      const hay = `${eMethod} ${e.name || ''} ${e.url || ''} ${e.resolvedUrl || ''} ${st} ${e.envName || ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })

  // Pinned entries first, preserving relative chronological order inside each group
  return [...filtered].sort((a, b) => {
    const ap = a.pinned ? 1 : 0
    const bp = b.pinned ? 1 : 0
    if (ap !== bp) return bp - ap
    return (b.response?.timestamp || 0) - (a.response?.timestamp || 0)
  })
}

/**
 * Serializes a single HistoryEntry into a secret-redacted `.http` document string.
 */
export function buildHistoryEntryHttpText(entry: HistoryEntry): string {
  const rawMethod = entry.method.toUpperCase() as HttpMethod
  const method: HttpMethod = VALID_METHODS.has(rawMethod) ? rawMethod : 'GET'
  const safeUrl = redactUrl(entry.url || entry.resolvedUrl)
  const safeName = entry.name
    ? redactTextSecrets(redactUrl(entry.name)).replace(/[\r\n]+/g, ' ').trim()
    : `${method} ${safeUrl}`
  const safeHdrs = redactHeaders(entry.requestHeaders || {})
  const headers = Object.entries(safeHdrs)
    .filter(([k]) => k.trim() && !HOP_BY_HOP.has(k.trim().toLowerCase()))
    .map(([key, value]) => ({ key, value, enabled: true }))
  const safeBody = entry.requestBody ? redactBody(entry.requestBody, 32000) : ''
  const expectedStatus = entry.response.status >= 100 ? entry.response.status : 0

  return serializeHttpDocument({
    preamble: ['# Saved from API Studio History (sensitive values redacted)'],
    variables: [],
    requests: [
      {
        id: entry.id,
        name: safeName || `${method} ${safeUrl}`,
        method,
        url: safeUrl,
        headers,
        body: safeBody,
        auth: { type: 'none' },
        expects:
          expectedStatus > 0
            ? [
                {
                  raw: `status == ${expectedStatus}`,
                  kind: 'status',
                  operator: '==',
                  expected: String(expectedStatus)
                }
              ]
            : [],
        comments: []
      }
    ]
  })
}

let liveHistoryRef: { root: HTMLElement; refresh: (next: HistoryEntry[]) => void } | null = null

export function refreshHistoryViewInPlace(nextEntries: HistoryEntry[]): boolean {
  if (!liveHistoryRef || !liveHistoryRef.root.isConnected) {
    liveHistoryRef = null
    return false
  }
  liveHistoryRef.refresh(nextEntries)
  return true
}

export function renderHistoryView(opts: HistoryViewOptions): HTMLElement {
  const { state } = opts
  let entries = opts.entries
  const root = document.createElement('div')
  root.className = 'stack'

  const pinnedCount = entries.filter((e) => e.pinned).length

  // --- 1. Search & Multi-Facet Filter Bar ---
  const filterWrap = document.createElement('div')
  filterWrap.className = 'stack-sm'

  const row1 = document.createElement('div')
  row1.className = 'filter-bar'

  const searchInp = document.createElement('input')
  searchInp.type = 'search'
  searchInp.className = 'grow'
  searchInp.placeholder = 'Search URL, name, method, status…'
  searchInp.setAttribute('aria-label', 'Filter request history')
  searchInp.value = state.searchText

  const clearMenu = createPopupMenu({
    triggerLabel: 'Clear',
    triggerTrailingIcon: 'chevronDown',
    triggerAriaLabel: 'Clear history options',
    triggerClass: 'sm ghost',
    items: [
      {
        label: pinnedCount > 0 ? `Clear Unpinned (keep ${pinnedCount} pinned)` : 'Clear Unpinned',
        onSelect: async () => {
          try {
            await orca.plugin.request('history.clear', { keepPinned: true })
            let kept: HistoryEntry[]
            try {
              const reloaded = await orca.plugin.request('history.list', {})
              kept = reloaded.entries
            } catch {
              kept = entries.filter((e) => e.pinned)
            }
            state.compareIds = state.compareIds.filter((id) => kept.some((k) => k.id === id))
            opts.onEntriesChanged(kept)
            showToast('Cleared unpinned history entries', 'info')
            opts.onRequestRerender()
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to clear history', 'err')
          }
        }
      },
      { kind: 'separator' },
      {
        label: 'Clear All History',
        danger: true,
        onSelect: async () => {
          if (pinnedCount > 0) {
            const ok = await confirmActionDialog({
              title: 'Clear all history including pinned items?',
              message: `This will permanently delete all ${entries.length} entries, including ${plural(pinnedCount, 'pinned item')}.`,
              confirmLabel: 'Clear All',
              danger: true
            })
            if (!ok) return
          }
          try {
            await orca.plugin.request('history.clear', { keepPinned: false })
            state.selectedId = ''
            state.compareIds = []
            opts.onEntriesChanged([])
            showToast('Request history cleared', 'info')
            opts.onRequestRerender()
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to clear history', 'err')
          }
        }
      }
    ]
  })
  if (entries.length === 0) clearMenu.trigger.disabled = true

  row1.append(searchInp, clearMenu.wrap)

  const row2 = document.createElement('div')
  row2.className = 'filter-bar'

  const methSel = document.createElement('select')
  methSel.setAttribute('aria-label', 'Filter by HTTP method')
  for (const m of ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    const o = document.createElement('option')
    o.value = m
    o.textContent = m === 'ALL' ? 'Method: All' : m
    o.selected = state.methodFilter === m
    methSel.append(o)
  }
  methSel.addEventListener('change', () => {
    state.methodFilter = methSel.value
    renderContent()
  })

  const statusSel = document.createElement('select')
  statusSel.setAttribute('aria-label', 'Filter by HTTP status')
  for (const [val, lbl] of [
    ['all', 'Status: All'],
    ['2xx', '2xx OK'],
    ['3xx', '3xx Redirect'],
    ['4xx', '4xx Client'],
    ['5xx', '5xx Server'],
    ['errors', 'Errors']
  ] as [HistoryStatusFilter, string][]) {
    const o = document.createElement('option')
    o.value = val
    o.textContent = lbl
    o.selected = state.statusFilter === val
    statusSel.append(o)
  }
  statusSel.addEventListener('change', () => {
    state.statusFilter = statusSel.value as HistoryStatusFilter
    renderContent()
  })

  const latSel = document.createElement('select')
  latSel.setAttribute('aria-label', 'Filter by latency')
  for (const [val, lbl] of [
    ['all', 'Latency: All'],
    ['slow200', '> 200 ms'],
    ['slow1000', '> 1000 ms']
  ] as [HistoryLatencyFilter, string][]) {
    const o = document.createElement('option')
    o.value = val
    o.textContent = lbl
    o.selected = state.latencyFilter === val
    latSel.append(o)
  }
  latSel.addEventListener('change', () => {
    state.latencyFilter = latSel.value as HistoryLatencyFilter
    renderContent()
  })

  const pinFilterBtn = document.createElement('button')
  pinFilterBtn.type = 'button'
  pinFilterBtn.className = 'sm ghost pin-btn'
  pinFilterBtn.setAttribute('aria-pressed', String(state.pinnedOnly))
  pinFilterBtn.append(createIcon('pin', 12))
  const pfLbl = document.createElement('span')
  pfLbl.textContent = pinnedCount > 0 ? `Pinned (${pinnedCount})` : 'Pinned'
  pinFilterBtn.append(pfLbl)
  pinFilterBtn.addEventListener('click', () => {
    state.pinnedOnly = !state.pinnedOnly
    pinFilterBtn.setAttribute('aria-pressed', String(state.pinnedOnly))
    renderContent()
  })

  const cmpBtn = document.createElement('button')
  cmpBtn.type = 'button'
  cmpBtn.className = 'sm ghost'
  cmpBtn.setAttribute('aria-pressed', String(state.compareMode))
  cmpBtn.textContent = state.compareMode ? `Diff (${state.compareIds.length}/2)` : 'Compare 2 Runs'
  cmpBtn.title = 'Select any 2 history runs to diff their responses'
  cmpBtn.addEventListener('click', () => {
    state.compareMode = !state.compareMode
    if (!state.compareMode) state.compareIds = []
    cmpBtn.setAttribute('aria-pressed', String(state.compareMode))
    cmpBtn.textContent = state.compareMode ? `Diff (${state.compareIds.length}/2)` : 'Compare 2 Runs'
    renderContent()
  })

  row2.append(methSel, statusSel, latSel, pinFilterBtn, cmpBtn)

  const statusStrip = document.createElement('div')
  statusStrip.className = 'row wrap'
  statusStrip.setAttribute('aria-label', 'History status breakdown')
  const updateStatusStrip = (list: HistoryEntry[]) => {
    statusStrip.textContent = ''
    if (list.length === 0) {
      statusStrip.style.display = 'none'
      return
    }
    statusStrip.style.display = ''
    let c1xx = 0
    let c2xx = 0
    let c3xx = 0
    let c4xx = 0
    let c5xx = 0
    let cErr = 0
    for (const item of list) {
      const resp = item?.response
      const st = typeof resp?.status === 'number' ? resp.status : 0
      if (st === 0) cErr += 1
      else if (st >= 100 && st < 200) c1xx += 1
      else if (st >= 200 && st < 300) c2xx += 1
      else if (st >= 300 && st < 400) c3xx += 1
      else if (st >= 400 && st < 500) c4xx += 1
      else if (st >= 500) c5xx += 1
      else if (resp?.error) cErr += 1
      else cErr += 1
    }
    statusStrip.append(createIcon('activity', 12))
    const mkPill = (label: string, cls: string) => {
      const b = document.createElement('span')
      b.className = `badge ${cls}`
      b.textContent = label
      return b
    }
    if (c1xx > 0) statusStrip.append(mkPill(`1xx: ${c1xx}`, 'm-HEAD'))
    statusStrip.append(mkPill(`2xx: ${c2xx}`, 'st-2xx'))
    if (c3xx > 0) statusStrip.append(mkPill(`3xx: ${c3xx}`, 'st-3xx'))
    statusStrip.append(mkPill(`4xx: ${c4xx}`, 'st-4xx'))
    statusStrip.append(mkPill(`5xx: ${c5xx}`, 'st-5xx'))
    if (cErr > 0) statusStrip.append(mkPill(`Err: ${cErr}`, 'st-5xx'))
    const totalEl = document.createElement('span')
    totalEl.className = 'mono muted'
    totalEl.style.cssText = 'font-size:0.75rem;margin-inline-start:auto;'
    totalEl.textContent = plural(list.length, 'run')
    statusStrip.append(totalEl)
  }
  updateStatusStrip(entries)

  filterWrap.append(row1, row2, statusStrip)
  root.append(filterWrap)

  const contentHost = document.createElement('div')
  contentHost.className = 'stack'
  root.append(contentHost)

  const handleTogglePin = async (entry: HistoryEntry) => {
    if (state.busyId === entry.id) return
    state.busyId = entry.id
    renderContent()
    let succeeded = false
    try {
      const res = await orca.plugin.request('history.togglePin', {
        id: entry.id,
        pinned: !entry.pinned
      })
      succeeded = true
      opts.onEntriesChanged(res.entries)
      showToast(entry.pinned ? 'Unpinned history entry' : 'Pinned (protected from auto-prune)', 'ok')
      opts.onRequestRerender()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to toggle pin', 'err')
    } finally {
      state.busyId = ''
      if (!succeeded) renderContent()
    }
  }

  const handleSaveToHttp = async (entry: HistoryEntry) => {
    try {
      const safeLabel = redactTextSecrets(redactUrl(entry.name || entry.method || 'request'))
      const slug = safeLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36)
      const fileName = `requests/${slug || 'saved-request'}.http`
      const content = buildHistoryEntryHttpText(entry)
      const created = await orca.plugin.request('workspace.createHttpFile', {
        fileName,
        content,
        open: true,
        overwrite: false
      })
      showToast(`Saved redacted request to ${created.relativePath}`, 'ok')
      opts.onWorkspaceChanged?.()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save .http file', 'err')
    }
  }

  const handleDelete = async (entry: HistoryEntry) => {
    try {
      await orca.plugin.request('history.delete', { id: entry.id })
      const next = entries.filter((e) => e.id !== entry.id)
      state.compareIds = state.compareIds.filter((id) => id !== entry.id)
      if (state.selectedId === entry.id) state.selectedId = next[0]?.id || ''
      opts.onEntriesChanged(next)
      opts.onRequestRerender()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to delete entry', 'err')
    }
  }

  const renderContent = () => {
    const prevScroll = contentHost.querySelector<HTMLElement>('[data-history-list="true"]')?.scrollTop ?? 0
    contentHost.textContent = ''
    cmpBtn.textContent = state.compareMode ? `Diff (${state.compareIds.length}/2)` : 'Compare 2 Runs'

    if (entries.length === 0) {
      const empty = createEmptyStateGraphic('history', {
        title: 'No request history yet',
        subtitle: 'Every HTTP & GraphQL request is logged here with automatic secret redaction.'
      })
      empty.classList.add('card')
      contentHost.append(empty)
      return
    }

    const filtered = filterHistoryEntries(entries, state)
    if (filtered.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state card'
      const msg = document.createElement('span')
      msg.textContent = 'No history entries match the active filters.'
      const resetBtn = document.createElement('button')
      resetBtn.type = 'button'
      resetBtn.className = 'sm ghost'
      resetBtn.textContent = 'Reset Filters'
      resetBtn.addEventListener('click', () => {
        state.searchText = ''
        state.methodFilter = 'ALL'
        state.statusFilter = 'all'
        state.latencyFilter = 'all'
        state.pinnedOnly = false
        searchInp.value = ''
        methSel.value = 'ALL'
        statusSel.value = 'all'
        latSel.value = 'all'
        pinFilterBtn.setAttribute('aria-pressed', 'false')
        renderContent()
      })
      empty.append(msg, resetBtn)
      contentHost.append(empty)
      return
    }

    // Inline 2-Run Diff panel when compareMode is active
    let cmpCardHost: HTMLDivElement | null = null
    const renderCompareCard = () => {
      cmpBtn.textContent = state.compareMode ? `Diff (${state.compareIds.length}/2)` : 'Compare 2 Runs'
      if (!cmpCardHost) return
      cmpCardHost.textContent = ''
      const cHead = document.createElement('div')
      cHead.className = 'row wrap'
      const cTitle = document.createElement('strong')
      cTitle.className = 'grow'
      cTitle.textContent = `Compare Runs (${state.compareIds.length} / 2 selected)`
      const swapBtn = document.createElement('button')
      swapBtn.type = 'button'
      swapBtn.className = 'sm ghost'
      swapBtn.textContent = 'Swap'
      swapBtn.disabled = state.compareIds.length < 2
      swapBtn.addEventListener('click', () => {
        if (state.compareIds.length === 2) {
          state.compareIds = [state.compareIds[1], state.compareIds[0]]
          renderCompareCard()
        }
      })
      const exitBtn = document.createElement('button')
      exitBtn.type = 'button'
      exitBtn.className = 'sm ghost'
      exitBtn.textContent = 'Done'
      exitBtn.addEventListener('click', () => {
        state.compareMode = false
        state.compareIds = []
        cmpBtn.setAttribute('aria-pressed', 'false')
        renderContent()
      })
      cHead.append(cTitle, swapBtn, exitBtn)
      cmpCardHost.append(cHead)

      if (state.compareIds.length < 2) {
        const hint = document.createElement('div')
        hint.className = 'muted'
        hint.style.fontSize = '0.75rem'
        hint.textContent = 'Check any 2 entries below to compare their response bodies.'
        cmpCardHost.append(hint)
      } else {
        const leftEntry = entries.find((e) => e.id === state.compareIds[0])
        const rightEntry = entries.find((e) => e.id === state.compareIds[1])
        if (leftEntry && rightEntry) {
          const cap = document.createElement('div')
          cap.className = 'mono muted'
          cap.style.fontSize = '0.75rem'
          cap.textContent = `A: ${leftEntry.method || 'GET'} ${leftEntry.name || ''} (${leftEntry.response?.status || 'ERR'})  vs  B: ${rightEntry.method || 'GET'} ${rightEntry.name || ''} (${rightEntry.response?.status || 'ERR'})`
          cmpCardHost.append(
            cap,
            renderDiffView({
              leftBody: leftEntry.response?.body || '',
              rightBody: rightEntry.response?.body || '',
              maxLines: 500,
              maxBlockSize: '260px'
            })
          )
        }
      }
    }
    if (state.compareMode) {
      cmpCardHost = document.createElement('div')
      cmpCardHost.className = 'card stack-sm'
      renderCompareCard()
      contentHost.append(cmpCardHost)
    }

    const cur =
      filtered.find((e) => e.id === state.selectedId) ||
      filtered[0]
    if (cur && state.selectedId !== cur.id) state.selectedId = cur.id

    // History List
    const listBox = document.createElement('div')
    listBox.className = 'stack-sm'
    listBox.dataset.historyList = 'true'
    listBox.style.cssText = 'max-block-size:210px;overflow:auto;'

    const shown = filtered.slice(0, 120)
    const maxLatencyMs = Math.max(
      1,
      ...shown.map((e) => e.response?.timing?.totalMs ?? 0)
    )
    const compareCheckboxes: HTMLInputElement[] = []
    shown.forEach((h, idx) => {
      const isSelected = h.id === cur?.id
      const rowWrap = document.createElement('div')
      rowWrap.className = idx >= 40 ? 'row cv-row' : 'row'
      rowWrap.style.gap = '4px'

      if (state.compareMode) {
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.dataset.compareId = h.id
        cb.checked = state.compareIds.includes(h.id)
        cb.addEventListener('change', () => {
          if (cb.checked) {
            state.compareIds = [...state.compareIds.filter((x) => x !== h.id), h.id].slice(-2)
          } else {
            state.compareIds = state.compareIds.filter((x) => x !== h.id)
          }
          for (const other of compareCheckboxes) {
            const oid = other.dataset.compareId || ''
            other.checked = state.compareIds.includes(oid)
          }
          renderCompareCard()
        })
        compareCheckboxes.push(cb)
        rowWrap.append(createCheckboxHitbox(cb, `Select ${h.name} for diff comparison`))
      }

      const itemBtn = document.createElement('button')
      itemBtn.type = 'button'
      itemBtn.className = `list-item grow${isSelected ? ' active' : ''}`
      if (isSelected) itemBtn.setAttribute('aria-current', 'true')

      const mBadge = document.createElement('span')
      const safeMethod = h.method || 'GET'
      mBadge.className = `badge m-fixed ${methodBadgeClass(safeMethod)}`
      mBadge.textContent = safeMethod

      const safeResp = h.response || {
        ok: false,
        status: 0,
        statusText: 'Unknown',
        url: h.url || '',
        method: safeMethod,
        headers: {},
        body: '',
        bodyTruncated: false,
        contentType: '',
        sizeBytes: 0,
        timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
        redirects: [],
        assertions: [],
        timestamp: 0
      }
      const stInfo = formatStatusBadge(safeResp)
      const stB = document.createElement('span')
      stB.className = `badge ${stInfo.className}`
      stB.textContent = safeResp.status > 0 ? String(safeResp.status) : 'ERR'

      const nameEl = document.createElement('span')
      nameEl.className = 'truncate grow'
      nameEl.textContent = h.name || h.url || '(unnamed)'
      nameEl.title = `${safeMethod} ${h.resolvedUrl || h.url || ''}`

      const totalMs = safeResp.timing?.totalMs ?? 0
      const sparkBar = createLatencySparkBar(totalMs, maxLatencyMs)

      const latEl = document.createElement('span')
      latEl.className = 'mono muted'
      latEl.style.fontSize = '0.75rem'
      latEl.style.flex = 'none'
      latEl.textContent = `${totalMs}ms`

      itemBtn.append(mBadge, stB, nameEl, sparkBar, latEl)
      itemBtn.addEventListener('click', () => {
        state.selectedId = h.id
        renderContent()
      })

      const pinBtn = createIconButton({
        icon: 'pin',
        label: h.pinned ? `Unpin ${h.name}` : `Pin ${h.name}`,
        title: h.pinned ? 'Unpin entry' : 'Pin entry (protected from auto-prune)',
        disabled: state.busyId === h.id,
        onClick: () => void handleTogglePin(h)
      })
      pinBtn.classList.add('pin-btn')
      pinBtn.setAttribute('aria-pressed', String(Boolean(h.pinned)))

      rowWrap.append(itemBtn, pinBtn)
      listBox.append(rowWrap)
    })

    if (filtered.length > shown.length) {
      listBox.append(renderTruncationNotice(shown.length, filtered.length, 'history entries'))
    }
    contentHost.append(listBox)

    // Selected Entry Detail Card
    if (cur) {
      const detail = document.createElement('div')
      detail.className = 'card stack-sm'

      const dHead = document.createElement('div')
      dHead.className = 'row wrap'
      const curResp = cur.response || {
        ok: false,
        status: 0,
        statusText: 'Unknown',
        url: cur.url || '',
        method: cur.method || 'GET',
        headers: {},
        body: '',
        bodyTruncated: false,
        contentType: '',
        sizeBytes: 0,
        timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
        redirects: [],
        assertions: [],
        timestamp: 0
      }
      const stInfo = formatStatusBadge(curResp)
      const stB = document.createElement('span')
      stB.className = `badge ${stInfo.className}`
      stB.textContent = stInfo.label

      const meta = document.createElement('span')
      meta.className = 'mono muted grow'
      meta.style.fontSize = '0.75rem'
      meta.textContent = `${curResp.timing?.totalMs ?? 0} ms · ${formatBytes(curResp.sizeBytes || 0)} · ${formatTimeAgo(curResp.timestamp || 0)}`

      if (cur.pinned) {
        const pBadge = document.createElement('span')
        pBadge.className = 'badge m-GET'
        pBadge.textContent = 'Pinned'
        dHead.append(stB, pBadge, meta)
      } else {
        dHead.append(stB, meta)
      }

      const urlLine = document.createElement('div')
      urlLine.className = 'mono truncate'
      urlLine.style.fontSize = '0.75rem'
      urlLine.textContent = `${cur.method} ${cur.resolvedUrl || cur.url}`
      urlLine.title = urlLine.textContent

      const actRow = document.createElement('div')
      actRow.className = 'row wrap'

      if (opts.onReplayRequest) {
        const repBtn = document.createElement('button')
        repBtn.type = 'button'
        repBtn.className = 'sm primary'
        repBtn.append(createIcon('play', 12))
        const rTxt = document.createElement('span')
        rTxt.textContent = 'Replay'
        repBtn.append(rTxt)
        repBtn.addEventListener('click', () => void opts.onReplayRequest?.(cur))
        actRow.append(repBtn)
      }

      const saveBtn = document.createElement('button')
      saveBtn.type = 'button'
      saveBtn.className = 'sm'
      saveBtn.append(createIcon('file', 12))
      const sTxt = document.createElement('span')
      sTxt.textContent = 'Save .http'
      saveBtn.append(sTxt)
      saveBtn.title = 'Save a secret-redacted copy of this request to a .http file'
      saveBtn.addEventListener('click', () => void handleSaveToHttp(cur))

      const cpBtn = document.createElement('button')
      cpBtn.type = 'button'
      cpBtn.className = 'sm ghost'
      cpBtn.append(createIcon('copy', 12))
      const cpTxt = document.createElement('span')
      cpTxt.textContent = 'Copy Body'
      cpBtn.append(cpTxt)
      cpBtn.addEventListener('click', () => {
        void copyWithFeedback(cpBtn, curResp.body || '', 'Response body copied')
      })

      actRow.append(saveBtn, cpBtn)

      if (opts.onAgentHandoff) {
        const isErr = curResp.status === 0 || curResp.status >= 400
        const agentMenu = createPopupMenu({
          triggerIcon: 'sparkle',
          triggerLabel: isErr ? 'Debug' : 'Agent',
          triggerTrailingIcon: 'chevronDown',
          triggerAriaLabel: 'Coding agent handoff actions',
          triggerClass: 'sm ghost',
          items: [
            { label: 'Debug with Agent', icon: 'sparkle', onSelect: () => opts.onAgentHandoff?.('debug', cur) },
            { label: 'Generate Types', onSelect: () => opts.onAgentHandoff?.('types', cur) },
            { label: 'Write Tests', onSelect: () => opts.onAgentHandoff?.('tests', cur) },
            { label: 'Explain Response', onSelect: () => opts.onAgentHandoff?.('explain', cur) }
          ]
        })
        actRow.append(agentMenu.wrap)
      }

      const delBtn = createIconButton({
        icon: 'close',
        label: `Delete history entry ${cur.name}`,
        title: 'Delete entry',
        onClick: () => void handleDelete(cur)
      })
      actRow.append(delBtn)

      const pre = document.createElement('pre')
      pre.className = 'code-view'
      pre.style.maxBlockSize = '220px'
      renderHighlightedJson(pre, tryFormatJson(curResp.body || '').formatted)

      detail.append(dHead, urlLine, actRow, pre)
      contentHost.append(detail)
    }

    if (prevScroll > 0) listBox.scrollTop = prevScroll
  }

  const debouncedSearch = debounce(() => {
    state.searchText = searchInp.value
    renderContent()
  }, 120)
  searchInp.addEventListener('input', debouncedSearch)
  renderContent()

  liveHistoryRef = {
    root,
    refresh: (next) => {
      entries = next
      const nextPinned = entries.filter((e) => e.pinned).length
      pfLbl.textContent = nextPinned > 0 ? `Pinned (${nextPinned})` : 'Pinned'
      clearMenu.trigger.disabled = entries.length === 0
      updateStatusStrip(entries)
      renderContent()
    }
  }

  return root
}
