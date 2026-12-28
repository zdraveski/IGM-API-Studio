import { createTimingMiniBar, createTlsTimelineBar } from '../../shared/graphics'
import { createIcon } from '../../shared/icons'
import { formatBytes, statusClass } from '../../shared/styles'
import type {
  AuthConfig,
  EffectiveAuthConfig,
  HttpResponseRecord,
  TlsCertInfo
} from '../../shared/types'
import {
  copyWithFeedback,
  nextUid,
  plural,
  renderTimingWaterfall,
  supportsInvokerCommands
} from '../../shared/ui-components'

function tlsSeverity(tls: TlsCertInfo): {
  className: string
  icon: 'checkCircle' | 'alertTriangle' | 'xCircle'
  label: string
} {
  if (tls.daysRemaining < 0) {
    return {
      className: 'st-5xx',
      icon: 'xCircle',
      label: `Expired (${Math.abs(tls.daysRemaining)}d ago)`
    }
  }
  if (tls.daysRemaining < 30) {
    return {
      className: 'st-4xx',
      icon: 'alertTriangle',
      label: `Expires in ${tls.daysRemaining}d`
    }
  }
  return {
    className: 'st-2xx',
    icon: 'checkCircle',
    label: `Valid · ${tls.daysRemaining}d left`
  }
}

function safeTiming(res: HttpResponseRecord): HttpResponseRecord['timing'] {
  const t = res?.timing
  return {
    dnsMs: typeof t?.dnsMs === 'number' && Number.isFinite(t.dnsMs) ? t.dnsMs : 0,
    tcpMs: typeof t?.tcpMs === 'number' && Number.isFinite(t.tcpMs) ? t.tcpMs : 0,
    tlsMs: typeof t?.tlsMs === 'number' && Number.isFinite(t.tlsMs) ? t.tlsMs : 0,
    ttfbMs: typeof t?.ttfbMs === 'number' && Number.isFinite(t.ttfbMs) ? t.ttfbMs : 0,
    downloadMs: typeof t?.downloadMs === 'number' && Number.isFinite(t.downloadMs) ? t.downloadMs : 0,
    totalMs: typeof t?.totalMs === 'number' && Number.isFinite(t.totalMs) ? t.totalMs : 0
  }
}

function renderCompactWaterfallGrid(res: HttpResponseRecord): HTMLDivElement {
  const wf = document.createElement('div')
  wf.className = 'waterfall'
  const timing = safeTiming(res)
  const total = Math.max(1, timing.totalMs)
  const phases: [string, number, string][] = [
    ['DNS', timing.dnsMs, 'var(--as-info)'],
    ['TCP', timing.tcpMs, 'var(--as-primary)'],
    ['TLS', timing.tlsMs, 'var(--as-violet)'],
    ['TTFB', timing.ttfbMs, 'var(--as-ok)'],
    ['Download', timing.downloadMs, 'var(--as-warn)']
  ]
  let offset = 0
  for (const [label, ms, color] of phases) {
    const lEl = document.createElement('span')
    lEl.textContent = label
    const track = document.createElement('div')
    track.className = 'wf-track'
    const bar = document.createElement('div')
    bar.className = 'wf-bar'
    bar.style.insetInlineStart = `${Math.min(98, (offset / total) * 100)}%`
    bar.style.inlineSize = `${Math.max(1.5, (ms / total) * 100)}%`
    bar.style.background = color
    track.append(bar)
    const val = document.createElement('span')
    val.className = 'mono muted'
    val.style.textAlign = 'end'
    val.textContent = `${ms} ms`
    wf.append(lEl, track, val)
    offset += ms
  }
  return wf
}

/**
 * Interactive latency pill invoking a native `[popover="auto"].timing-popover`
 * immediately following its trigger (Modern Web Guidance compliant: no role="menu",
 * CSS Anchor Positioning with safe centered fallback, synced aria-expanded).
 */
export function renderTimingPopoverTrigger(res: HttpResponseRecord): HTMLSpanElement {
  const wrap = document.createElement('span')
  wrap.style.display = 'inline-flex'
  wrap.style.alignItems = 'center'

  const timing = safeTiming(res)
  const redirects = Array.isArray(res.redirects) ? res.redirects : []

  const popId = nextUid('timing-pop')
  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = 'timing-trigger'
  trigger.setAttribute('aria-expanded', 'false')
  trigger.setAttribute(
    'aria-label',
    `Timing breakdown: ${timing.totalMs} ms${res.tlsInfo ? `, ${res.tlsInfo.protocol}` : ''}`
  )
  trigger.title = 'Inspect timing waterfall and TLS summary'

  if (res.tlsInfo) {
    const tlsWarn = res.tlsInfo.daysRemaining < 30 || res.tlsInfo.authorized === false
    trigger.append(createIcon(tlsWarn ? 'alertTriangle' : 'lock', 12))
  }
  trigger.append(createTimingMiniBar(timing))
  const msSpan = document.createElement('span')
  msSpan.textContent = `${timing.totalMs} ms`
  trigger.append(msSpan)

  const popover = document.createElement('div')
  popover.id = popId
  popover.className = 'timing-popover stack-sm'
  const supportsPopover = Object.hasOwn(HTMLElement.prototype, 'popover')
  if (supportsPopover) {
    popover.setAttribute('popover', 'auto')
  } else {
    popover.hidden = true
  }

  const head = document.createElement('div')
  head.className = 'row wrap'
  const title = document.createElement('strong')
  title.className = 'grow'
  title.style.fontSize = '0.78rem'
  title.textContent = 'Timing Breakdown'
  const totalBadge = document.createElement('span')
  totalBadge.className = 'badge m-HEAD'
  totalBadge.textContent = `${timing.totalMs} ms`
  head.append(title, totalBadge)
  popover.append(head, renderCompactWaterfallGrid(res))

  if (redirects.length > 0) {
    const redSum = redirects.reduce((acc, h) => acc + (h.latencyMs ?? 0), 0)
    const redRow = document.createElement('div')
    redRow.className = 'card-divider row wrap'
    const redLbl = document.createElement('span')
    redLbl.className = 'muted grow'
    redLbl.style.fontSize = '0.75rem'
    redLbl.textContent = plural(redirects.length, 'redirect hop')
    const redMs = document.createElement('span')
    redMs.className = 'mono muted'
    redMs.textContent = redSum > 0 ? `${redSum} ms` : 'recorded'
    redRow.append(redLbl, redMs)
    popover.append(redRow)
  }

  if (res.tlsInfo) {
    const tlsBox = document.createElement('div')
    tlsBox.className = 'card-divider stack-sm'

    const subj = document.createElement('div')
    subj.className = 'mono muted truncate'
    subj.style.fontSize = '0.75rem'
    subj.title = `Subject: ${res.tlsInfo.subject} · Issuer: ${res.tlsInfo.issuer}`
    subj.textContent = `${res.tlsInfo.subject || 'Certificate'}${res.tlsInfo.issuer ? ` · ${res.tlsInfo.issuer}` : ''}`
    tlsBox.append(createTlsTimelineBar(res.tlsInfo), subj)
    popover.append(tlsBox)
  }

  const useNativeInvoker = supportsPopover && supportsInvokerCommands()
  if (useNativeInvoker) {
    trigger.setAttribute('commandfor', popId)
    trigger.setAttribute('command', 'toggle-popover')
  }

  if (supportsPopover) {
    popover.addEventListener('toggle', (ev) => {
      const open = (ev as ToggleEvent).newState === 'open'
      trigger.setAttribute('aria-expanded', String(open))
    })
  }

  const isOpen = (): boolean => {
    if (supportsPopover) {
      try {
        return popover.matches(':popover-open')
      } catch {
        return !popover.hidden
      }
    }
    return !popover.hidden
  }

  if (!useNativeInvoker) {
    trigger.addEventListener('click', () => {
      if (supportsPopover) {
        if (isOpen()) {
          try {
            ;(popover as HTMLElement & { hidePopover: () => void }).hidePopover()
          } catch {
            // ignore
          }
        } else {
          try {
            ;(popover as HTMLElement & { showPopover: (o?: { source?: Element }) => void }).showPopover({
              source: trigger
            })
          } catch {
            ;(popover as HTMLElement & { showPopover: () => void }).showPopover()
          }
        }
      } else {
        popover.hidden = !popover.hidden
        trigger.setAttribute('aria-expanded', String(!popover.hidden))
      }
    })
  }

  wrap.append(trigger, popover)
  return wrap
}

/**
 * Full Timing tab renderer: Waterfall + per-hop Redirect Timeline + TLS Certificate Card.
 */
export function renderTimingTab(res: HttpResponseRecord): HTMLDivElement {
  const root = document.createElement('div')
  root.className = 'stack'

  const timing = safeTiming(res)
  const redirects = Array.isArray(res.redirects) ? res.redirects : []

  // Summary strip
  const sumRow = document.createElement('div')
  sumRow.className = 'row wrap'
  const totalChip = document.createElement('span')
  totalChip.className = 'badge m-HEAD'
  totalChip.textContent = `Total ${timing.totalMs} ms`
  const sizeChip = document.createElement('span')
  sizeChip.className = 'mono muted'
  sizeChip.textContent = formatBytes(res.sizeBytes || 0)
  sumRow.append(totalChip, sizeChip)
  if (res.attempts && res.attempts > 1) {
    const att = document.createElement('span')
    att.className = 'badge st-4xx'
    att.textContent = `${res.attempts} attempts`
    sumRow.append(att)
  }
  root.append(sumRow, renderTimingWaterfall(timing))

  // Per-hop Redirect Timeline
  if (redirects.length > 0) {
    const redCard = document.createElement('div')
    redCard.className = 'card stack-sm'
    const redHead = document.createElement('div')
    redHead.className = 'row wrap'
    const rTitle = document.createElement('strong')
    rTitle.className = 'grow'
    rTitle.style.fontSize = '0.78rem'
    rTitle.textContent = `Redirect Timeline (${redirects.length})`
    const totalHopMs = redirects.reduce((sum, h) => sum + (h.latencyMs ?? 0), 0)
    redHead.append(rTitle)
    if (totalHopMs > 0) {
      const hopSumBadge = document.createElement('span')
      hopSumBadge.className = 'badge m-HEAD'
      hopSumBadge.textContent = `${totalHopMs} ms`
      redHead.append(hopSumBadge)
    }
    redCard.append(redHead)

    const list = document.createElement('div')
    list.className = 'redirect-timeline'
    redirects.forEach((hop, idx) => {
      const row = document.createElement('div')
      row.className = `redirect-hop${idx >= 40 ? ' cv-row' : ''}`

      const stB = document.createElement('span')
      stB.className = `badge ${statusClass(hop.status)}`
      stB.textContent = String(hop.status)

      const pathEl = document.createElement('span')
      pathEl.className = 'mono truncate'
      pathEl.title = `${hop.from} → ${hop.to}`
      pathEl.textContent = `${hop.from} → ${hop.to}`

      const msEl = document.createElement('span')
      msEl.className = 'mono muted'
      msEl.style.textAlign = 'end'
      msEl.textContent = hop.latencyMs !== undefined ? `${hop.latencyMs} ms` : '—'

      row.append(stB, pathEl, msEl)
      list.append(row)
    })
    redCard.append(list)
    root.append(redCard)
  }

  // TLS Certificate Card
  if (res.tlsInfo) {
    const tls = res.tlsInfo
    const sev = tlsSeverity(tls)
    const tlsCard = document.createElement('div')
    tlsCard.className = 'tls-card'

    const tHead = document.createElement('div')
    tHead.className = 'row wrap'
    tHead.append(createIcon('certificate', 14))
    const tTitle = document.createElement('strong')
    tTitle.className = 'grow'
    tTitle.style.fontSize = '0.78rem'
    tTitle.textContent = 'TLS Certificate'

    const protoB = document.createElement('span')
    protoB.className = 'badge m-PUT'
    protoB.textContent = tls.protocol || 'TLS'

    const expB = document.createElement('span')
    expB.className = `badge ${sev.className}`
    expB.append(createIcon(sev.icon, 12))
    const expTxt = document.createElement('span')
    expTxt.textContent = sev.label
    expB.append(expTxt)
    tHead.append(tTitle, protoB, expB)

    if (tls.authorized === false) {
      const unauth = document.createElement('span')
      unauth.className = 'badge st-4xx'
      unauth.append(createIcon('unlock', 11))
      const uTxt = document.createElement('span')
      uTxt.textContent = 'Unverified / Self-signed'
      unauth.append(uTxt)
      tHead.append(unauth)
    }
    tlsCard.append(tHead, createTlsTimelineBar(tls))

    const dl = document.createElement('dl')
    dl.className = 'tls-grid'
    const entries: [string, string][] = [
      ['Subject', tls.subject || '—'],
      ['Issuer', tls.issuer || '—'],
      ['Protocol', tls.protocol || '—'],
      ['Cipher', tls.cipher || '—'],
      ...(tls.validFrom ? ([['Valid From', tls.validFrom]] as [string, string][]) : []),
      ['Valid To', tls.validTo || '—'],
      ['Days Remaining', String(tls.daysRemaining)]
    ]
    for (const [k, v] of entries) {
      const dt = document.createElement('dt')
      dt.textContent = k
      const dd = document.createElement('dd')
      dd.textContent = v
      dl.append(dt, dd)
    }
    tlsCard.append(dl)

    const sans = Array.isArray(tls.sans) ? tls.sans : []
    if (sans.length > 0) {
      const sanDetails = document.createElement('details')
      const sanSum = document.createElement('summary')
      sanSum.className = 'muted'
      sanSum.style.cursor = 'pointer'
      sanSum.style.fontSize = '0.75rem'
      sanSum.textContent = `Subject Alternative Names (${sans.length})`
      const sanList = document.createElement('div')
      sanList.className = 'inline-result mono'
      sanList.style.marginBlockStart = '6px'
      sanList.style.maxBlockSize = '140px'
      sanList.style.overflow = 'auto'
      const frag = document.createDocumentFragment()
      sans.forEach((san, idx) => {
        const line = document.createElement('div')
        line.className = idx >= 40 ? 'cv-row' : ''
        line.textContent = san
        frag.append(line)
      })
      sanList.append(frag)
      sanDetails.append(sanSum, sanList)
      tlsCard.append(sanDetails)
    }

    root.append(tlsCard)
  }

  return root
}

export const renderTimingAndTlsView = renderTimingTab

export interface SentWireRequestContext {
  headers?: ReadonlyArray<{ key: string; enabled?: boolean }>
  auth?: AuthConfig | EffectiveAuthConfig
}

function classifyWireHeaderOrigin(
  headerName: string,
  req?: SentWireRequestContext
): { label: 'Auth' | 'Cookie' | 'Body'; badgeClass: string } | null {
  const low = headerName.trim().toLowerCase()
  if (req) {
    const explicitlyAuthored = (req.headers || []).some(
      (h) => h.enabled !== false && h.key.trim().toLowerCase() === low
    )
    if (explicitlyAuthored) return null
    if (
      req.auth &&
      req.auth.type === 'apikey' &&
      req.auth.in === 'header' &&
      req.auth.key.trim().toLowerCase() === low
    ) {
      return { label: 'Auth', badgeClass: 'm-PUT' }
    }
  }
  if (low === 'authorization' || low === 'proxy-authorization' || low.startsWith('x-amz-')) {
    return { label: 'Auth', badgeClass: 'm-PUT' }
  }
  if (low === 'cookie') {
    return { label: 'Cookie', badgeClass: 'm-HEAD' }
  }
  if (
    low === 'content-type' ||
    low === 'content-length' ||
    low === 'transfer-encoding' ||
    low === 'accept-encoding'
  ) {
    return { label: 'Body', badgeClass: 'm-PATCH' }
  }
  return null
}

/**
 * Collapsible Sent Wire snapshot for the Headers tab showing exact redacted
 * outbound request line, headers (with origin badges for auto-injected headers),
 * and body preview.
 */
export function renderSentWireSection(
  res: HttpResponseRecord,
  req?: SentWireRequestContext
): HTMLElement | null {
  const wire = res.sentWire
  if (!wire) return null

  const details = document.createElement('details')
  details.className = 'section-disclosure'

  const summary = document.createElement('summary')
  const chev = createIcon('chevronRight', 13)
  const titleSpan = document.createElement('span')
  titleSpan.className = 'grow'
  titleSpan.textContent = 'Sent Wire (Redacted)'

  const methodBadge = document.createElement('span')
  methodBadge.className = `badge m-${wire.method}`
  methodBadge.textContent = wire.method

  const sizeBadge = document.createElement('span')
  sizeBadge.className = 'badge m-HEAD'
  sizeBadge.textContent = formatBytes(wire.bodyBytes)

  summary.append(chev, createIcon('globe', 13), titleSpan, methodBadge, sizeBadge)
  details.addEventListener('toggle', () => {
    const nextIcon = createIcon(details.open ? 'chevronDown' : 'chevronRight', 13)
    if (summary.firstElementChild) summary.replaceChild(nextIcon, summary.firstElementChild)
  })

  const headerEntries = Object.entries(wire.headers || {})
  const headerLines = headerEntries.map(([k, v]) => `${k}: ${v}`).join('\n')
  const wireText = [
    `${wire.method} ${wire.url}`,
    headerLines || '(no headers)',
    ...(wire.bodyPreview ? ['', wire.bodyPreview] : [])
  ].join('\n')

  const body = document.createElement('div')
  body.className = 'section-body'

  const bar = document.createElement('div')
  bar.className = 'row wrap'
  bar.append(createIcon('shieldCheck', 13))
  const note = document.createElement('span')
  note.className = 'muted grow'
  note.style.fontSize = '0.75rem'
  note.textContent = 'Exact outbound request snapshot with Authorization, cookies & keys redacted.'

  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'sm ghost'
  copyBtn.append(createIcon('copy', 12))
  const cpTxt = document.createElement('span')
  cpTxt.textContent = 'Copy Wire'
  copyBtn.append(cpTxt)
  copyBtn.addEventListener('click', () => {
    void copyWithFeedback(copyBtn, wireText, 'Redacted sent wire snapshot copied')
  })
  bar.append(note, copyBtn)

  const wireBox = document.createElement('div')
  wireBox.className = 'wire-dump stack-sm'
  wireBox.style.gap = '2px'

  const reqLine = document.createElement('div')
  reqLine.style.fontWeight = '600'
  reqLine.textContent = `${wire.method} ${wire.url}`
  wireBox.append(reqLine)

  if (headerEntries.length === 0) {
    const emptyHdr = document.createElement('div')
    emptyHdr.className = 'muted'
    emptyHdr.textContent = '(no headers)'
    wireBox.append(emptyHdr)
  } else {
    const frag = document.createDocumentFragment()
    for (const [k, v] of headerEntries) {
      const hRow = document.createElement('div')
      hRow.className = 'row wrap'
      hRow.style.gap = '6px'
      hRow.style.alignItems = 'baseline'

      const origin = classifyWireHeaderOrigin(k, req)
      if (origin) {
        const pill = document.createElement('span')
        pill.className = `badge ${origin.badgeClass}`
        pill.style.fontSize = '0.65rem'
        pill.style.padding = '0 5px'
        pill.title = `Auto-injected by ${origin.label}`
        pill.textContent = origin.label
        hRow.append(pill)
      }

      const lineSpan = document.createElement('span')
      lineSpan.style.wordBreak = 'break-all'
      const kSpan = document.createElement('strong')
      kSpan.textContent = `${k}: `
      lineSpan.append(kSpan, document.createTextNode(v))
      hRow.append(lineSpan)
      frag.append(hRow)
    }
    wireBox.append(frag)
  }

  if (wire.bodyPreview) {
    const bodyPre = document.createElement('pre')
    bodyPre.style.cssText =
      'margin:6px 0 0;padding-block-start:6px;border-block-start:1px solid var(--as-border);font:inherit;white-space:pre-wrap;word-break:break-word;'
    bodyPre.textContent = wire.bodyPreview
    wireBox.append(bodyPre)
  }

  body.append(bar, wireBox)

  if (wire.truncated) {
    const trunc = document.createElement('div')
    trunc.className = 'muted'
    trunc.style.fontSize = '0.75rem'
    trunc.textContent = `Body preview truncated (total sent body: ${formatBytes(wire.bodyBytes)}).`
    body.append(trunc)
  }

  details.append(summary, body)
  return details
}
