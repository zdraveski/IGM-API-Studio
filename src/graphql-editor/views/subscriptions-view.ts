import '../../protocol'
import { tryFormatJson } from '../../shared/diff'
import { createEmptyStateGraphic } from '../../shared/graphics'
import { createIcon, type IconName } from '../../shared/icons'
import { renderHighlightedJson } from '../../shared/json-highlight'
import { showToast } from '../../shared/styles'
import type { AuthConfig, GraphqlSubEvent } from '../../shared/types'
import { copyWithFeedback, debounce, plural, renderTruncationNotice } from '../../shared/ui-components'

export type { GraphqlSubEvent }

export interface GraphqlSubscriptionState {
  activeSubId: string | null
  starting: boolean
  cancelledStart?: boolean
  pendingEvents: GraphqlSubEvent[]
  status: 'idle' | 'connecting' | 'connected' | 'complete' | 'error' | 'closed'
  endpointUrl: string
  events: GraphqlSubEvent[]
  filterText: string
  newestFirst: boolean
  paused: boolean
  bufferedWhilePaused: GraphqlSubEvent[]
  lastError: string
}

export interface GraphqlSubStartOptions {
  state: GraphqlSubscriptionState
  url: string
  query: string
  variablesText?: string
  operationName?: string
  headers?: Record<string, string>
  auth?: AuthConfig
  connectionParams?: Record<string, unknown>
  envName?: string
  onUpdate: () => void
}

export interface GraphqlSubscriptionsViewOptions {
  state: GraphqlSubscriptionState
  onStart?: () => void
  onStop?: () => void
  onUpdate: () => void
}

const MAX_SUB_EVENTS = 250

function notifyToast(message: string, kind: 'info' | 'ok' | 'warn' | 'err' = 'info'): void {
  if (typeof document !== 'undefined') showToast(message, kind)
}

export function createGraphqlSubscriptionState(): GraphqlSubscriptionState {
  return {
    activeSubId: null,
    starting: false,
    cancelledStart: false,
    pendingEvents: [],
    status: 'idle',
    endpointUrl: '',
    events: [],
    filterText: '',
    newestFirst: true,
    paused: false,
    bufferedWhilePaused: [],
    lastError: ''
  }
}

/**
 * Returns true if the GraphQL query text (or chosen operationName) is a `subscription`.
 */
export function isSubscriptionOperation(query: string, operationName?: string): boolean {
  const stripped = query.replace(/#[^\n]*/g, '')
  if (operationName) {
    const escaped = operationName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`\\bsubscription\\s+${escaped}\\b`).test(stripped)
  }
  return /^\s*subscription\b/.test(stripped)
}

/**
 * Applies an incoming `graphql.subEvent` panel event to local subscription state.
 * Returns true if the event matched the active subscription and changed state.
 */
export function applyGraphqlSubEvent(
  state: GraphqlSubscriptionState,
  event: GraphqlSubEvent
): boolean {
  if (!state.activeSubId) {
    if (state.starting) {
      state.pendingEvents.push(event)
      if (state.pendingEvents.length > MAX_SUB_EVENTS) {
        state.pendingEvents.shift()
      }
    }
    return false
  }
  if (event.subscriptionId !== state.activeSubId) return false

  if (event.kind === 'connecting') {
    state.status = 'connecting'
  } else if (event.kind === 'connected') {
    state.status = 'connected'
    state.lastError = ''
  } else if (event.kind === 'error') {
    state.status = 'error'
    state.lastError = event.error || 'Subscription error'
  } else if (event.kind === 'complete') {
    state.status = 'complete'
    state.activeSubId = null
  } else if (event.kind === 'closed') {
    state.status = 'closed'
    state.activeSubId = null
  }

  if (state.paused && event.kind === 'next') {
    state.bufferedWhilePaused = [event, ...state.bufferedWhilePaused].slice(0, MAX_SUB_EVENTS)
  } else {
    state.events = [event, ...state.events].slice(0, MAX_SUB_EVENTS)
  }
  return true
}

/**
 * Starts a live `graphql-transport-ws` subscription via `graphql.subStart`.
 */
export async function startGraphqlSubscription(opts: GraphqlSubStartOptions): Promise<void> {
  const { state } = opts
  if (state.starting) return
  const targetUrl = opts.url.trim()
  if (!targetUrl) {
    notifyToast('Enter a GraphQL endpoint URL first.', 'warn')
    return
  }

  let parsedVars: Record<string, unknown> | undefined
  const trimmedVars = (opts.variablesText || '').trim()
  if (trimmedVars && trimmedVars !== '{}') {
    try {
      const p: unknown = JSON.parse(trimmedVars)
      if (!p || typeof p !== 'object' || Array.isArray(p)) {
        throw new Error('Variables must be a JSON object.')
      }
      parsedVars = p as Record<string, unknown>
    } catch (err) {
      notifyToast(err instanceof Error ? err.message : 'Variables must be valid JSON.', 'err')
      return
    }
  }

  if (state.activeSubId) {
    await stopGraphqlSubscription(state, opts.onUpdate)
  }

  state.starting = true
  state.cancelledStart = false
  state.pendingEvents = []
  state.status = 'connecting'
  state.lastError = ''
  state.endpointUrl = targetUrl
  opts.onUpdate()

  try {
    const started = await orca.plugin.request('graphql.subStart', {
      url: targetUrl,
      query: opts.query,
      ...(parsedVars ? { variables: parsedVars } : {}),
      ...(opts.operationName ? { operationName: opts.operationName } : {}),
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.auth && opts.auth.type !== 'none' ? { auth: opts.auth } : {}),
      ...(opts.connectionParams ? { connectionParams: opts.connectionParams } : {}),
      ...(opts.envName ? { envName: opts.envName } : {})
    })
    state.starting = false
    if (state.cancelledStart) {
      state.cancelledStart = false
      state.pendingEvents = []
      state.activeSubId = null
      state.status = 'closed'
      void orca.plugin.request('graphql.subStop', { subscriptionId: started.subscriptionId }).catch(() => {})
      return
    }
    state.activeSubId = started.subscriptionId
    state.endpointUrl = started.url || targetUrl
    const buffered = state.pendingEvents
    state.pendingEvents = []
    for (const ev of buffered) {
      if (ev.subscriptionId === started.subscriptionId) {
        applyGraphqlSubEvent(state, ev)
      }
    }
    notifyToast(`Subscribing to ${state.endpointUrl}…`, 'info')
  } catch (err) {
    state.starting = false
    state.cancelledStart = false
    state.pendingEvents = []
    state.activeSubId = null
    state.status = 'error'
    state.lastError = err instanceof Error ? err.message : 'Could not start subscription'
    notifyToast(state.lastError, 'err')
  } finally {
    opts.onUpdate()
  }
}

/**
 * Stops the active `graphql-transport-ws` subscription via `graphql.subStop`.
 */
export async function stopGraphqlSubscription(
  state: GraphqlSubscriptionState,
  onUpdate: () => void
): Promise<void> {
  if (state.starting && !state.activeSubId) {
    state.cancelledStart = true
    state.pendingEvents = []
    state.status = 'closed'
    onUpdate()
    return
  }
  const subId = state.activeSubId
  if (!subId) return
  state.activeSubId = null
  state.status = 'closed'
  onUpdate()
  try {
    await orca.plugin.request('graphql.subStop', { subscriptionId: subId })
    notifyToast('GraphQL subscription stopped', 'info')
  } catch (err) {
    notifyToast(err instanceof Error ? err.message : 'Failed to stop subscription', 'err')
  } finally {
    onUpdate()
  }
}

function badgeForSubKind(kind: GraphqlSubEvent['kind']): {
  className: string
  label: string
  icon: IconName
} {
  switch (kind) {
    case 'next':
      return { className: 'st-2xx', label: 'NEXT', icon: 'arrowLeft' }
    case 'connected':
      return { className: 'st-3xx', label: 'CONNECTED', icon: 'zap' }
    case 'connecting':
      return { className: 'm-HEAD', label: 'CONNECTING', icon: 'radio' }
    case 'complete':
      return { className: 'm-PUT', label: 'COMPLETE', icon: 'checkCircle' }
    case 'error':
      return { className: 'st-5xx', label: 'ERROR', icon: 'alertTriangle' }
    case 'closed':
      return { className: 'm-HEAD', label: 'CLOSED', icon: 'xCircle' }
    default:
      return { className: 'm-HEAD', label: String(kind || 'EVENT').toUpperCase(), icon: 'radio' }
  }
}

let liveSubViewRef: { root: HTMLElement; refresh: () => void } | null = null

export function refreshGraphqlSubFeedInPlace(): boolean {
  if (!liveSubViewRef || !liveSubViewRef.root.isConnected) {
    liveSubViewRef = null
    return false
  }
  liveSubViewRef.refresh()
  return true
}

/**
 * Renders the live `graphql-transport-ws` Subscriptions feed with status header,
 * search filter, pause/resume, order toggle, JSON highlighting, and `.cv-row` deferral.
 */
export function renderGraphqlSubscriptionsView(
  opts: GraphqlSubscriptionsViewOptions
): HTMLDivElement {
  const { state } = opts
  const root = document.createElement('div')
  root.className = 'stack'

  const getIsStarting = () => Boolean(state.starting)
  const getIsLive = () =>
    Boolean(state.activeSubId && (state.status === 'connecting' || state.status === 'connected'))

  // Status & control header
  const headCard = document.createElement('div')
  headCard.className = 'card stack-sm'

  const statusRow = document.createElement('div')
  statusRow.className = 'row wrap'
  statusRow.setAttribute('aria-live', 'polite')

  const stBadge = document.createElement('span')
  const countSpan = document.createElement('span')
  countSpan.className = 'mono muted grow'

  let toggleBtn: HTMLButtonElement | null = null
  if (opts.onStart || opts.onStop) {
    toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.addEventListener('click', () => {
      if (getIsLive() || getIsStarting()) opts.onStop?.()
      else opts.onStart?.()
    })
  }

  statusRow.append(stBadge, countSpan)
  if (toggleBtn) statusRow.append(toggleBtn)
  headCard.append(statusRow)

  const errSlot = document.createElement('div')
  headCard.append(errSlot)

  // Filter & stream tools
  const tools = document.createElement('div')
  tools.className = 'filter-bar'

  const filterInp = document.createElement('input')
  filterInp.type = 'search'
  filterInp.className = 'grow'
  filterInp.style.flex = '1 1 130px'
  filterInp.value = state.filterText
  filterInp.placeholder = 'Filter subscription payloads…'
  filterInp.setAttribute('aria-label', 'Filter subscription events')

  const pauseBtn = document.createElement('button')
  pauseBtn.type = 'button'
  pauseBtn.className = 'sm ghost'
  pauseBtn.addEventListener('click', () => {
    state.paused = !state.paused
    if (!state.paused && state.bufferedWhilePaused.length > 0) {
      state.events = [...state.bufferedWhilePaused, ...state.events].slice(0, MAX_SUB_EVENTS)
      state.bufferedWhilePaused = []
    }
    opts.onUpdate()
  })

  const orderBtn = document.createElement('button')
  orderBtn.type = 'button'
  orderBtn.className = 'sm ghost'
  orderBtn.textContent = state.newestFirst ? 'Newest' : 'Oldest'
  orderBtn.title = 'Toggle event sort order'
  orderBtn.addEventListener('click', () => {
    state.newestFirst = !state.newestFirst
    renderEventsList()
    orderBtn.textContent = state.newestFirst ? 'Newest' : 'Oldest'
  })

  const copyAllBtn = document.createElement('button')
  copyAllBtn.type = 'button'
  copyAllBtn.className = 'sm ghost'
  copyAllBtn.append(createIcon('copy', 12))
  const cpTxt = document.createElement('span')
  cpTxt.textContent = 'Copy All'
  copyAllBtn.append(cpTxt)
  copyAllBtn.addEventListener('click', () => {
    const dump = state.events
      .map((e) => `[${new Date(e.timestamp).toISOString()}] ${e.kind.toUpperCase()} ${e.data || e.error || ''}`)
      .join('\n')
    void copyWithFeedback(copyAllBtn, dump, `Copied ${plural(state.events.length, 'subscription event')}`)
  })

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = 'sm ghost'
  clearBtn.textContent = 'Clear'
  clearBtn.addEventListener('click', () => {
    state.events = []
    state.bufferedWhilePaused = []
    opts.onUpdate()
  })

  const syncHeaderControls = () => {
    const isStarting = getIsStarting()
    const isLive = getIsLive()

    stBadge.textContent = ''
    if (state.status === 'connected') {
      stBadge.className = 'badge st-2xx'
      const pulse = document.createElement('span')
      pulse.className = 'live-pulse-dot'
      pulse.setAttribute('aria-hidden', 'true')
      stBadge.append(pulse)
      const t = document.createElement('span')
      t.textContent = 'Connected (graphql-transport-ws)'
      stBadge.append(t)
    } else if (state.status === 'connecting') {
      stBadge.className = 'badge st-3xx'
      stBadge.append(createIcon('spinner', 12))
      const t = document.createElement('span')
      t.textContent = 'Connecting…'
      stBadge.append(t)
    } else if (state.status === 'error') {
      stBadge.className = 'badge st-5xx'
      stBadge.append(createIcon('xCircle', 12))
      const t = document.createElement('span')
      t.textContent = 'Error'
      stBadge.append(t)
    } else if (state.status === 'complete') {
      stBadge.className = 'badge m-PUT'
      stBadge.append(createIcon('checkCircle', 12))
      const t = document.createElement('span')
      t.textContent = 'Completed'
      stBadge.append(t)
    } else {
      stBadge.className = 'badge m-HEAD'
      stBadge.append(createIcon('radio', 12))
      const t = document.createElement('span')
      t.textContent = state.status === 'closed' ? 'Disconnected' : 'Idle'
      stBadge.append(t)
    }

    countSpan.textContent = plural(state.events.length, 'event')

    if (toggleBtn) {
      toggleBtn.className = isLive || isStarting ? 'sm danger' : 'sm primary'
      toggleBtn.textContent = isStarting ? 'Cancel' : isLive ? 'Unsubscribe' : 'Subscribe'
      toggleBtn.disabled = false
    }

    errSlot.textContent = ''
    if (state.lastError) {
      const errEl = document.createElement('div')
      errEl.className = 'field-error'
      errEl.setAttribute('role', 'alert')
      errEl.append(createIcon('alertTriangle', 14))
      const errTxt = document.createElement('span')
      errTxt.textContent = state.lastError
      errEl.append(errTxt)
      errSlot.append(errEl)
    }

    pauseBtn.setAttribute('aria-pressed', String(state.paused))
    pauseBtn.textContent = state.paused
      ? `Resume${state.bufferedWhilePaused.length ? ` (+${state.bufferedWhilePaused.length})` : ''}`
      : 'Pause'
    pauseBtn.disabled = !isLive && !state.paused
    copyAllBtn.disabled = state.events.length === 0
    clearBtn.disabled = state.events.length === 0 && state.bufferedWhilePaused.length === 0
  }
  syncHeaderControls()

  tools.append(filterInp, pauseBtn, orderBtn, copyAllBtn, clearBtn)
  headCard.append(tools)
  root.append(headCard)

  const feedEl = document.createElement('div')
  feedEl.className = 'stack-sm'
  const feedTruncSlot = document.createElement('div')
  let lastRenderedHeadEvent: GraphqlSubEvent | null = null

  const matchesSubEventFilter = (ev: GraphqlSubEvent, q: string): boolean =>
    !q ||
    String(ev.kind || '').toLowerCase().includes(q) ||
    (ev.data || '').toLowerCase().includes(q) ||
    (ev.error || '').toLowerCase().includes(q)

  const buildSubEventNode = (ev: GraphqlSubEvent, deferred: boolean): HTMLDivElement => {
    const item = document.createElement('div')
    item.className = `card stack-sm${deferred ? ' cv-row' : ''}`

    const rowHead = document.createElement('div')
    rowHead.className = 'row wrap'
    const bInfo = badgeForSubKind(ev.kind)
    const b = document.createElement('span')
    b.className = `badge ${bInfo.className}`
    b.append(createIcon(bInfo.icon, 11))
    const bTxt = document.createElement('span')
    bTxt.textContent = bInfo.label
    b.append(bTxt)

    const timeEl = document.createElement('span')
    timeEl.className = 'mono muted grow'
    timeEl.style.fontSize = '0.75rem'
    timeEl.textContent = new Date(ev.timestamp).toLocaleTimeString()

    rowHead.append(b, timeEl)

    const payloadStr = ev.data || ev.error || ''
    if (payloadStr) {
      const cpBtn = document.createElement('button')
      cpBtn.type = 'button'
      cpBtn.className = 'sm ghost'
      cpBtn.setAttribute('aria-label', 'Copy event payload')
      cpBtn.title = 'Copy event payload'
      cpBtn.append(createIcon('copy', 12))
      cpBtn.addEventListener('click', () => {
        void copyWithFeedback(cpBtn, payloadStr, 'Event payload copied')
      })
      rowHead.append(cpBtn)
    }
    item.append(rowHead)

    if (ev.error) {
      const errLine = document.createElement('div')
      errLine.className = 'field-error mono'
      errLine.textContent = ev.error
      item.append(errLine)
    }
    if (ev.data) {
      const pre = document.createElement('pre')
      pre.className = 'code-view'
      pre.style.maxBlockSize = '220px'
      const fmt = tryFormatJson(ev.data)
      if (fmt.isJson) renderHighlightedJson(pre, fmt.formatted)
      else pre.textContent = ev.data
      item.append(pre)
    }
    return item
  }

  const renderEventsList = () => {
    feedEl.textContent = ''
    feedTruncSlot.textContent = ''
    lastRenderedHeadEvent = state.events[0] ?? null
    const isLive = getIsLive()
    const q = state.filterText.trim().toLowerCase()
    const baseList = state.newestFirst ? state.events : [...state.events].reverse()
    const filtered = baseList.filter((ev) => matchesSubEventFilter(ev, q))

    if (filtered.length === 0) {
      if (state.events.length === 0) {
        const empty = createEmptyStateGraphic('streams', {
          title: isLive ? 'Listening for subscription events…' : 'No subscription events yet',
          subtitle: isLive
            ? `Connected over graphql-transport-ws to ${state.endpointUrl}. Incoming next, error, and complete frames appear live here.`
            : 'Write a subscription { ... } operation and click Subscribe to stream real-time GraphQL events.',
          ...(!isLive && !getIsStarting() && opts.onStart
            ? {
                actions: [
                  {
                    label: 'Subscribe',
                    icon: 'zap',
                    primary: true,
                    onClick: () => opts.onStart?.()
                  }
                ]
              }
            : {})
        })
        empty.classList.add('card')
        empty.dataset.emptySubFeed = 'true'
        feedEl.append(empty)
      } else {
        const empty = document.createElement('div')
        empty.className = 'empty-state card'
        empty.dataset.emptySubFeed = 'true'
        empty.textContent = `No subscription events matching "${state.filterText}".`
        feedEl.append(empty)
      }
      return
    }

    const frag = document.createDocumentFragment()
    const visible = state.newestFirst ? filtered.slice(0, 150) : filtered.slice(-150)
    visible.forEach((ev, idx) => {
      frag.append(buildSubEventNode(ev, idx >= 40))
    })
    feedEl.append(frag)

    if (filtered.length > 150) {
      feedTruncSlot.append(renderTruncationNotice(150, filtered.length, 'events'))
    }
  }

  const refreshIncremental = () => {
    syncHeaderControls()
    if (state.events.length === 0 || !lastRenderedHeadEvent) {
      renderEventsList()
      return
    }
    const headIdx = state.events.indexOf(lastRenderedHeadEvent)
    if (headIdx === 0) return
    if (headIdx < 0 || headIdx > 50) {
      renderEventsList()
      return
    }
    const q = state.filterText.trim().toLowerCase()
    const newEvents = state.events.slice(0, headIdx)
    lastRenderedHeadEvent = state.events[0] ?? null
    let inserted = false
    for (let i = newEvents.length - 1; i >= 0; i--) {
      const ev = newEvents[i]
      if (!matchesSubEventFilter(ev, q)) continue
      if (!inserted) {
        const empty = feedEl.querySelector('[data-empty-sub-feed="true"]')
        if (empty) empty.remove()
        inserted = true
      }
      const node = buildSubEventNode(ev, feedEl.children.length >= 40)
      if (state.newestFirst) {
        feedEl.prepend(node)
        while (feedEl.children.length > 150) {
          feedEl.lastElementChild?.remove()
        }
      } else {
        feedEl.append(node)
        while (feedEl.children.length > 150) {
          feedEl.firstElementChild?.remove()
        }
      }
    }
    feedTruncSlot.textContent = ''
    const totalMatched = q
      ? state.events.reduce((n, ev) => n + (matchesSubEventFilter(ev, q) ? 1 : 0), 0)
      : state.events.length
    if (totalMatched > 150) {
      feedTruncSlot.append(renderTruncationNotice(150, totalMatched, 'events'))
    }
  }

  const debouncedFilter = debounce(() => {
    state.filterText = filterInp.value
    renderEventsList()
  }, 120)
  filterInp.addEventListener('input', debouncedFilter)

  renderEventsList()
  root.append(feedEl, feedTruncSlot)

  liveSubViewRef = {
    root,
    refresh: refreshIncremental
  }

  return root
}
