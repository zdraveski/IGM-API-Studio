import { createProtocolFlowDiagram } from './graphics'
import {
  createBrandMark,
  createIcon,
  createTabLabel,
  formatShortcut,
  type IconName
} from './icons'
import { enableTablistKeyboard, syncTablistRoving } from './json-highlight'
import { showToast } from './styles'
import { copyWithFeedback, nextUid, wireDialogLightDismissFallback } from './ui-components'

export type StudioGuideTab =
  | 'quickstart'
  | 'directives'
  | 'protocols'
  | 'shortcuts'
  | 'whats-new'

export interface StudioGuideOptions {
  context?: 'panel' | 'http-editor' | 'graphql-editor'
  version?: string
  onLaunchSandbox?: () => void | Promise<void>
  onInsertSnippet?: (snippet: string, label: string) => void
  onJumpToView?: (target: 'http' | 'graphql' | 'grpc' | 'mcp' | 'proxy' | 'matrix') => void
  initialTab?: StudioGuideTab
}

const SVG_NS = 'http://www.w3.org/2000/svg'

// Pure zero-dep synchronous SHA-256 & HMAC-SHA256 for live helper previews in the Guide Hub
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(data)
  buf[data.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, h0, false)
  outView.setUint32(4, h1, false)
  outView.setUint32(8, h2, false)
  outView.setUint32(12, h3, false)
  outView.setUint32(16, h4, false)
  outView.setUint32(20, h5, false)
  outView.setUint32(24, h6, false)
  outView.setUint32(28, h7, false)
  return out
}

function hmacSha256Bytes(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const block = new Uint8Array(64)
  block.set(key.length > 64 ? sha256Bytes(key) : key)
  const oPad = new Uint8Array(64 + 32)
  const iPad = new Uint8Array(64 + msg.length)
  for (let i = 0; i < 64; i++) {
    oPad[i] = block[i] ^ 0x5c
    iPad[i] = block[i] ^ 0x36
  }
  iPad.set(msg, 64)
  oPad.set(sha256Bytes(iPad), 64)
  return sha256Bytes(oPad)
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function generatePreviewUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16)
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function createQuickstartFlowSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 540 78')
  svg.setAttribute('class', 'protocol-flow-svg')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', 'Three-step quickstart: open API file, pick environment and auth, send and chain responses')

  const steps = [
    { num: '1', title: 'Open or Create File', sub: '.http · .graphql · .proto', color: 'var(--as-primary)' },
    { num: '2', title: 'Select Env & Auth', sub: 'Keyring vars · 9 schemes', color: 'var(--as-violet)' },
    { num: '3', title: 'Send, Inspect & Chain', sub: 'Tree · JWT · @expect / @set', color: 'var(--as-ok)' }
  ]

  const boxW = 164
  const boxH = 54
  const gap = 16
  const startX = 8
  const startY = 12

  steps.forEach((st, idx) => {
    const x = startX + idx * (boxW + gap)
    if (idx > 0) {
      const line = document.createElementNS(SVG_NS, 'path')
      line.setAttribute('d', `M ${x - gap + 2} ${startY + boxH / 2} H ${x - 3} M ${x - 7} ${startY + boxH / 2 - 4} L ${x - 3} ${startY + boxH / 2} L ${x - 7} ${startY + boxH / 2 + 4}`)
      line.setAttribute('fill', 'none')
      line.setAttribute('stroke', 'var(--as-muted-fg)')
      line.setAttribute('stroke-width', '1.5')
      line.setAttribute('stroke-linecap', 'round')
      line.setAttribute('stroke-linejoin', 'round')
      svg.append(line)
    }

    const rect = document.createElementNS(SVG_NS, 'rect')
    rect.setAttribute('x', String(x))
    rect.setAttribute('y', String(startY))
    rect.setAttribute('width', String(boxW))
    rect.setAttribute('height', String(boxH))
    rect.setAttribute('rx', '8')
    rect.setAttribute('fill', 'var(--as-surface-inset)')
    rect.setAttribute('stroke', 'var(--as-border)')
    rect.setAttribute('stroke-width', '1.25')
    svg.append(rect)

    const badge = document.createElementNS(SVG_NS, 'circle')
    badge.setAttribute('cx', String(x + 17))
    badge.setAttribute('cy', String(startY + 19))
    badge.setAttribute('r', '9')
    badge.setAttribute('fill', st.color)
    badge.setAttribute('fill-opacity', '0.18')
    badge.setAttribute('stroke', st.color)
    badge.setAttribute('stroke-width', '1.25')
    svg.append(badge)

    const numTxt = document.createElementNS(SVG_NS, 'text')
    numTxt.setAttribute('x', String(x + 17))
    numTxt.setAttribute('y', String(startY + 22.5))
    numTxt.setAttribute('text-anchor', 'middle')
    numTxt.setAttribute('fill', st.color)
    numTxt.setAttribute('font-family', 'var(--as-mono)')
    numTxt.setAttribute('font-size', '10')
    numTxt.setAttribute('font-weight', '700')
    numTxt.textContent = st.num
    svg.append(numTxt)

    const title = document.createElementNS(SVG_NS, 'text')
    title.setAttribute('x', String(x + 31))
    title.setAttribute('y', String(startY + 22.5))
    title.setAttribute('fill', 'var(--as-fg)')
    title.setAttribute('font-family', 'var(--as-sans)')
    title.setAttribute('font-size', '10.5')
    title.setAttribute('font-weight', '600')
    title.textContent = st.title
    svg.append(title)

    const sub = document.createElementNS(SVG_NS, 'text')
    sub.setAttribute('x', String(x + 11))
    sub.setAttribute('y', String(startY + 42))
    sub.setAttribute('fill', 'var(--as-muted-fg)')
    sub.setAttribute('font-family', 'var(--as-mono)')
    sub.setAttribute('font-size', '9.2')
    sub.textContent = st.sub
    svg.append(sub)
  })

  return svg
}

interface DirectiveCardDef {
  title: string
  category: 'directive' | 'helper'
  snippet: string
  description: string
  livePreview: () => string
}

function buildDirectiveCatalog(): DirectiveCardDef[] {
  const enc = new TextEncoder()
  return [
    {
      title: 'File Default Auth',
      category: 'directive',
      snippet: '# @auth-default bearer {{API_TOKEN}}',
      description: 'Apply one auth scheme to every request in a .http file (override per request with # @auth none).',
      livePreview: () => 'Authorization: Bearer [REDACTED] (inherited across all requests)'
    },
    {
      title: 'Path Parameters',
      category: 'directive',
      snippet: '# @path orderId = ord_1042',
      description: 'Bind :orderId or {orderId} path segments cleanly without editing the base URL.',
      livePreview: () => '/api/orders/:orderId  →  /api/orders/ord_1042'
    },
    {
      title: 'Response Assertions',
      category: 'directive',
      snippet: '# @expect status 200\n# @expect json $.status == "confirmed"\n# @expect time < 500',
      description: 'Validate status codes, headers, JSONPath fields, and latency budgets automatically on every run.',
      livePreview: () => '3/3 passed · status 200 · $.status == "confirmed" · 42 ms < 500 ms'
    },
    {
      title: 'Variable Chaining',
      category: 'directive',
      snippet: '# @set orderId = $.data.order.id',
      description: 'Capture JSON response fields into {{orderId}} for downstream requests and Chain Runner DAGs.',
      livePreview: () => 'Captured {{orderId}} = "ord_9821"'
    },
    {
      title: 'Delay & Retry Backoff',
      category: 'directive',
      snippet: '# @sleep 250ms\n# @retry 3 500ms',
      description: 'Pause before polling async jobs and retry transient 5xx or network failures automatically.',
      livePreview: () => 'Wait 250 ms → up to 3 attempts (500 ms backoff)'
    },
    {
      title: 'Sandboxed Pre-Request Script',
      category: 'directive',
      snippet: "# @pre-script\nreq.headers['X-Trace-Id'] = crypto.randomUUID()\n# @end-script",
      description: 'Run isolated JS hooks with req/res/env/crypto helpers (opt-in via allowScripts setting).',
      livePreview: () => `X-Trace-Id: ${generatePreviewUuid()}`
    },
    {
      title: 'Binary File Stream Body',
      category: 'directive',
      snippet: '< ./fixtures/payload.bin',
      description: 'Stream a workspace-relative binary file directly as the raw request body.',
      livePreview: () => 'Content-Length: 4096 · streamed from workspace safely'
    },
    {
      title: 'Random UUID v4',
      category: 'helper',
      snippet: '{{$uuid}}',
      description: 'Generates a fresh RFC 4122 v4 UUID at send time (great for idempotency keys).',
      livePreview: () => generatePreviewUuid()
    },
    {
      title: 'Unix Timestamp',
      category: 'helper',
      snippet: '{{$timestamp}}',
      description: 'Resolves to the current Unix epoch time in seconds.',
      livePreview: () => String(Math.floor(Date.now() / 1000))
    },
    {
      title: 'ISO-8601 Timestamp',
      category: 'helper',
      snippet: '{{$isoTimestamp}}',
      description: 'Resolves to the current UTC ISO-8601 timestamp string.',
      livePreview: () => new Date().toISOString()
    },
    {
      title: 'Random Integer',
      category: 'helper',
      snippet: '{{$randomInt 1 999}}',
      description: 'Picks a random integer within the inclusive [min, max] range.',
      livePreview: () => String(1 + Math.floor(Math.random() * 999))
    },
    {
      title: 'Base64 Encode',
      category: 'helper',
      snippet: '{{$base64 hello}}',
      description: 'Encodes UTF-8 text or variable values into Base64 inline.',
      livePreview: () => btoa('hello')
    },
    {
      title: 'SHA-256 Digest',
      category: 'helper',
      snippet: '{{$sha256 payload}}',
      description: 'Computes a lowercase hex SHA-256 hash of the supplied input string.',
      livePreview: () => bytesToHex(sha256Bytes(enc.encode('payload')))
    },
    {
      title: 'HMAC-SHA256 Signature',
      category: 'helper',
      snippet: '{{$hmac sha256 KEY data}}',
      description: 'Signs webhook or API request payloads with HMAC-SHA256 using an env or Keyring secret.',
      livePreview: () => bytesToHex(hmacSha256Bytes(enc.encode('KEY'), enc.encode('data')))
    },
    {
      title: 'Inline HS256 JWT',
      category: 'helper',
      snippet: '{{$jwt HS256 SECRET {"sub":"dev","role":"admin"}}}',
      description: 'Mints a signed HS256 JWT dynamically per request without storing static tokens in Git.',
      livePreview: () => {
        const hdr = bytesToBase64Url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
        const iat = Math.floor(Date.now() / 1000)
        const pay = bytesToBase64Url(
          enc.encode(JSON.stringify({ sub: 'dev', role: 'admin', iat, exp: iat + 3600 }))
        )
        const sig = bytesToBase64Url(hmacSha256Bytes(enc.encode('SECRET'), enc.encode(`${hdr}.${pay}`)))
        return `${hdr}.${pay}.${sig}`
      }
    }
  ]
}

/**
 * Opens the interactive, accessible 5-tab API Studio Guide Hub (`<dialog closedby="any">`).
 */
export function openStudioGuideModal(opts?: StudioGuideOptions): void {
  const version = opts?.version || 'v2.0.1'
  const initialTab: StudioGuideTab = opts?.initialTab || 'quickstart'
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null

  const dlg = document.createElement('dialog')
  dlg.className = 'guide-dialog wide-dialog'
  dlg.setAttribute('closedby', 'any')
  const titleId = nextUid('guide-title')
  dlg.setAttribute('aria-labelledby', titleId)

  const closeModal = () => {
    if (dlg.open) dlg.close('close')
  }

  // Header
  const head = document.createElement('div')
  head.className = 'guide-head row wrap'
  head.append(createBrandMark(24))

  const titleEl = document.createElement('h1')
  titleEl.id = titleId
  titleEl.className = 'dialog-title'
  titleEl.textContent = 'API Studio Guide'

  const verPill = document.createElement('span')
  verPill.className = 'badge m-PUT'
  verPill.textContent = version.startsWith('v') ? version : `v${version}`

  const headSpacer = document.createElement('span')
  headSpacer.className = 'spacer'

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'ghost icon-btn'
  closeBtn.setAttribute('aria-label', 'Close API Studio Guide')
  closeBtn.title = 'Close (Esc)'
  closeBtn.autofocus = true
  closeBtn.append(createIcon('close', 15))
  closeBtn.addEventListener('click', closeModal)

  head.append(titleEl, verPill, headSpacer, closeBtn)

  // Tabs
  const tabs: Array<{ id: StudioGuideTab; label: string; icon: IconName }> = [
    { id: 'quickstart', label: 'Quickstart', icon: 'rocket' },
    { id: 'directives', label: 'Directives & Helpers', icon: 'code' },
    { id: 'protocols', label: 'Protocols', icon: 'layers' },
    { id: 'shortcuts', label: 'Shortcuts & Security', icon: 'shieldCheck' },
    { id: 'whats-new', label: "What's New", icon: 'sparkles' }
  ]

  const tablist = document.createElement('div')
  tablist.className = 'tablist guide-tabs'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'API Studio Guide sections')

  const body = document.createElement('div')
  body.className = 'guide-body scroll'

  let activeTab: StudioGuideTab = initialTab
  const tabIdPrefix = nextUid('guide-tab')
  const panelIdPrefix = nextUid('guide-panel')
  const tabBtns = new Map<StudioGuideTab, HTMLButtonElement>()
  const panels = new Map<StudioGuideTab, HTMLDivElement>()

  const buildQuickstartPanel = (): HTMLDivElement => {
    const p = document.createElement('div')
    p.className = 'stack'

    const flowCard = document.createElement('div')
    flowCard.className = 'guide-card stack-sm'
    const flowTitle = document.createElement('strong')
    flowTitle.textContent = 'Git-Native API Workbench in 3 Steps'
    const flowSub = document.createElement('p')
    flowSub.className = 'guide-prose muted'
    flowSub.textContent =
      'Every request, GraphQL operation, and assertion lives in plain workspace files you can review in Git while secrets stay safely inside Orca OS Keyring.'
    flowCard.append(flowTitle, flowSub, createQuickstartFlowSvg())
    p.append(flowCard)

    if (opts?.onLaunchSandbox) {
      const hero = document.createElement('div')
      hero.className = 'onboard-card stack-sm'

      const heroHead = document.createElement('div')
      heroHead.className = 'row wrap'
      heroHead.append(createIcon('sparkles', 16))
      const heroTitle = document.createElement('strong')
      heroTitle.className = 'grow'
      heroTitle.textContent = 'Try Everything Live in One Click'
      const heroPill = document.createElement('span')
      heroPill.className = 'badge st-2xx'
      heroPill.textContent = 'Local Mock · Zero Setup'
      heroHead.append(heroTitle, heroPill)

      const heroDesc = document.createElement('p')
      heroDesc.className = 'guide-prose muted'
      heroDesc.textContent =
        'Spins up the built-in local Demo Mock server, selects the demo environment, and creates ready-to-run starter files: orders.http, orders.graphql, orders.proto, and openapi.yaml.'

      const filePills = document.createElement('div')
      filePills.className = 'row wrap'
      for (const f of ['orders.http', 'orders.graphql', 'orders.proto', 'openapi.yaml']) {
        const chip = document.createElement('code')
        chip.className = 'kbd-chip'
        chip.textContent = f
        filePills.append(chip)
      }

      const ctaRow = document.createElement('div')
      ctaRow.className = 'row wrap'
      const launchBtn = document.createElement('button')
      launchBtn.type = 'button'
      launchBtn.className = 'primary'
      launchBtn.append(createIcon('rocket', 14))
      const launchTxt = document.createElement('span')
      launchTxt.textContent = 'Launch Full Interactive Sandbox'
      launchBtn.append(launchTxt)
      launchBtn.addEventListener('click', async () => {
        launchBtn.disabled = true
        launchBtn.textContent = ''
        launchBtn.append(createIcon('spinner', 14))
        const busyTxt = document.createElement('span')
        busyTxt.textContent = 'Preparing Sandbox…'
        launchBtn.append(busyTxt)
        try {
          await opts.onLaunchSandbox?.()
          closeModal()
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to launch sandbox', 'err')
          if (launchBtn.isConnected) {
            launchBtn.disabled = false
            launchBtn.textContent = ''
            launchBtn.append(createIcon('rocket', 14))
            const resetTxt = document.createElement('span')
            resetTxt.textContent = 'Launch Full Interactive Sandbox'
            launchBtn.append(resetTxt)
          }
        }
      })
      ctaRow.append(launchBtn)

      hero.append(heroHead, heroDesc, filePills, ctaRow)
      p.append(hero)
    }

    const grid = document.createElement('div')
    grid.className = 'guide-grid'

    const starters: Array<{
      icon: IconName
      title: string
      body: string
      jumpTarget?: 'http' | 'graphql' | 'matrix'
      jumpLabel?: string
    }> = [
      {
        icon: 'http',
        title: 'Chained .http Workflows',
        body: 'Capture tokens with # @set, assert status & JSONPath with # @expect, and run full chains or CSV datasets with visual DAG graphs.',
        jumpTarget: 'http',
        jumpLabel: 'Open HTTP Studio'
      },
      {
        icon: 'graphql',
        title: 'GraphQL Schema & Live Subs',
        body: 'Introspect queries, mutations, and subscriptions into a clickable schema tree, and stream live graphql-transport-ws events.',
        jumpTarget: 'graphql',
        jumpLabel: 'Open GraphQL'
      },
      {
        icon: 'key',
        title: 'Env Matrix & PROD Safety',
        body: 'Compare variables across dev/staging/prod side-by-side, lock secrets in Orca Keyring, and guard destructive calls in production.',
        jumpTarget: 'matrix',
        jumpLabel: 'Open Env Matrix'
      }
    ]

    for (const s of starters) {
      const card = document.createElement('div')
      card.className = 'onboard-step stack-sm'
      const h = document.createElement('div')
      h.className = 'row'
      h.append(createIcon(s.icon, 15))
      const st = document.createElement('strong')
      st.textContent = s.title
      h.append(st)
      const desc = document.createElement('p')
      desc.className = 'guide-prose muted grow'
      desc.textContent = s.body
      card.append(h, desc)
      if (s.jumpTarget && opts?.onJumpToView) {
        const target = s.jumpTarget
        const jBtn = document.createElement('button')
        jBtn.type = 'button'
        jBtn.className = 'sm'
        jBtn.style.alignSelf = 'flex-start'
        jBtn.append(createIcon('arrowRight', 12))
        const jt = document.createElement('span')
        jt.textContent = s.jumpLabel || 'Jump'
        jBtn.append(jt)
        jBtn.addEventListener('click', () => {
          closeModal()
          opts.onJumpToView?.(target)
        })
        card.append(jBtn)
      }
      grid.append(card)
    }

    p.append(grid)
    return p
  }

  const buildDirectivesPanel = (): HTMLDivElement => {
    const p = document.createElement('div')
    p.className = 'stack'

    const catalog = buildDirectiveCatalog()
    const previewEls: Array<{ el: HTMLElement; gen: () => string }> = []

    const bar = document.createElement('div')
    bar.className = 'row wrap'
    const intro = document.createElement('span')
    intro.className = 'muted grow'
    intro.textContent =
      'Click Copy on any directive or dynamic template helper — or Insert directly into the active request.'
    const refreshBtn = document.createElement('button')
    refreshBtn.type = 'button'
    refreshBtn.className = 'sm'
    refreshBtn.append(createIcon('refresh', 12))
    const refTxt = document.createElement('span')
    refTxt.textContent = 'Refresh Live Samples'
    refreshBtn.append(refTxt)
    refreshBtn.addEventListener('click', () => {
      for (const item of previewEls) {
        item.el.textContent = item.gen()
      }
      showToast('Live helper samples refreshed', 'info')
    })
    bar.append(intro, refreshBtn)
    p.append(bar)

    const grid = document.createElement('div')
    grid.className = 'guide-grid'

    for (const def of catalog) {
      const card = document.createElement('div')
      card.className = 'guide-card stack-sm'

      const headRow = document.createElement('div')
      headRow.className = 'row wrap'
      const t = document.createElement('strong')
      t.className = 'grow'
      t.textContent = def.title
      const cat = document.createElement('span')
      cat.className = `badge ${def.category === 'directive' ? 'm-PUT' : 'm-PATCH'}`
      cat.textContent = def.category === 'directive' ? 'Directive' : 'Helper'
      headRow.append(t, cat)

      const desc = document.createElement('p')
      desc.className = 'guide-prose muted'
      desc.textContent = def.description

      const code = document.createElement('pre')
      code.className = 'code-view'
      code.style.padding = '6px 8px'
      code.textContent = def.snippet

      const previewBox = document.createElement('div')
      previewBox.className = 'inline-result'
      const previewRow = document.createElement('div')
      previewRow.className = 'row'
      const pLbl = document.createElement('span')
      pLbl.className = 'muted'
      pLbl.style.fontSize = '0.7rem'
      pLbl.textContent = 'Live:'
      const pVal = document.createElement('code')
      pVal.className = 'mono truncate grow'
      pVal.style.fontSize = '0.72rem'
      const sample = def.livePreview()
      pVal.textContent = sample
      pVal.title = sample
      previewEls.push({
        el: pVal,
        gen: () => {
          const next = def.livePreview()
          pVal.title = next
          return next
        }
      })
      previewRow.append(pLbl, pVal)
      previewBox.append(previewRow)

      const actRow = document.createElement('div')
      actRow.className = 'row wrap'
      const cpBtn = document.createElement('button')
      cpBtn.type = 'button'
      cpBtn.className = 'sm ghost'
      cpBtn.append(createIcon('copy', 12))
      const cpTxt = document.createElement('span')
      cpTxt.textContent = 'Copy'
      cpBtn.append(cpTxt)
      cpBtn.addEventListener('click', () => {
        void copyWithFeedback(cpBtn, def.snippet, `Copied ${def.title}`)
      })
      actRow.append(cpBtn)

      if (opts?.onInsertSnippet) {
        const insBtn = document.createElement('button')
        insBtn.type = 'button'
        insBtn.className = 'sm primary'
        insBtn.append(createIcon('plus', 12))
        const insTxt = document.createElement('span')
        insTxt.textContent = 'Insert'
        insBtn.append(insTxt)
        insBtn.addEventListener('click', () => {
          opts.onInsertSnippet?.(def.snippet, def.title)
          closeModal()
        })
        actRow.append(insBtn)
      }

      card.append(headRow, desc, code, previewBox, actRow)
      grid.append(card)
    }

    p.append(grid)
    return p
  }

  const buildProtocolsPanel = (): HTMLDivElement => {
    const p = document.createElement('div')
    p.className = 'stack'

    const playbooks: Array<{
      icon: IconName
      title: string
      badge: string
      diagram: 'http-auth' | 'graphql' | 'grpc' | 'mcp' | 'proxy'
      summary: string
      jumpTarget: 'http' | 'graphql' | 'grpc' | 'mcp' | 'proxy'
      jumpLabel: string
      copySnippet?: { label: string; value: string }
    }> = [
      {
        icon: 'http',
        title: 'HTTP + 9 Auth Schemes & OAuth 2.0',
        badge: 'Bearer · PKCE · Device · SigV4 · Digest · OAuth1',
        diagram: 'http-auth',
        summary:
          'Author Git-friendly .http files with # @auth-default inheritance, visual JWT 3-part anatomy, live OAuth 2.0 PKCE/Device sign-in, timing waterfalls, and contract diffing.',
        jumpTarget: 'http',
        jumpLabel: 'Jump to HTTP Studio'
      },
      {
        icon: 'graphql',
        title: 'GraphQL Schema Explorer & Live Subscriptions',
        badge: 'Introspection · graphql-transport-ws',
        diagram: 'graphql',
        summary:
          'Edit .graphql / .gql files with synced variables, introspect queries/mutations/subscriptions into a searchable tree, and monitor real-time WebSocket subscription frames.',
        jumpTarget: 'graphql',
        jumpLabel: 'Jump to GraphQL Studio'
      },
      {
        icon: 'grpc',
        title: 'gRPC HTTP/2 + Server Reflection v1',
        badge: 'Unary · Server · Client · Bidi · WKTs',
        diagram: 'grpc',
        summary:
          'Load local .proto schemas (with built-in Google Well-Known Types) or discover services via Server Reflection v1/v1alpha, then stream JSON/Protobuf over native HTTP/2.',
        jumpTarget: 'grpc',
        jumpLabel: 'Jump to gRPC Studio'
      },
      {
        icon: 'mcp',
        title: 'MCP Form Studio',
        badge: 'JSON-Schema Auto Forms',
        diagram: 'mcp',
        summary:
          'Connect to any Streamable HTTP or SSE Model Context Protocol server, inspect tools/list schemas, and invoke tools through auto-generated typed forms.',
        jumpTarget: 'mcp',
        jumpLabel: 'Jump to MCP Studio'
      },
      {
        icon: 'proxy',
        title: 'Local Recording Proxy',
        badge: '127.0.0.1:8888 · Export to .http',
        diagram: 'proxy',
        summary:
          'Point any CLI, SDK, or local backend through API Studio’s localhost recording proxy to capture live HTTP calls and save clean, redacted .http collections.',
        jumpTarget: 'proxy',
        jumpLabel: 'Jump to Recording Proxy',
        copySnippet: {
          label: 'Copy HTTP_PROXY env',
          value: 'HTTP_PROXY=http://127.0.0.1:8888'
        }
      }
    ]

    for (const pb of playbooks) {
      const card = document.createElement('div')
      card.className = 'guide-card stack-sm'

      const headRow = document.createElement('div')
      headRow.className = 'row wrap'
      headRow.append(createIcon(pb.icon, 15))
      const t = document.createElement('strong')
      t.textContent = pb.title
      const badge = document.createElement('span')
      badge.className = 'badge m-HEAD'
      badge.textContent = pb.badge
      headRow.append(t, badge)

      const desc = document.createElement('p')
      desc.className = 'guide-prose muted'
      desc.textContent = pb.summary

      card.append(headRow, desc, createProtocolFlowDiagram(pb.diagram))

      const actRow = document.createElement('div')
      actRow.className = 'row wrap'
      if (pb.copySnippet) {
        const snippet = pb.copySnippet
        const codeChip = document.createElement('code')
        codeChip.className = 'kbd-chip'
        codeChip.textContent = snippet.value

        const cpBtn = document.createElement('button')
        cpBtn.type = 'button'
        cpBtn.className = 'sm ghost'
        cpBtn.append(createIcon('copy', 12))
        const cpTxt = document.createElement('span')
        cpTxt.textContent = snippet.label
        cpBtn.append(cpTxt)
        cpBtn.addEventListener('click', () => {
          void copyWithFeedback(cpBtn, snippet.value, 'Proxy environment variable copied')
        })
        actRow.append(codeChip, cpBtn)
      }

      if (opts?.onJumpToView) {
        const target = pb.jumpTarget
        const jBtn = document.createElement('button')
        jBtn.type = 'button'
        jBtn.className = 'sm primary'
        jBtn.style.marginInlineStart = 'auto'
        jBtn.append(createIcon('arrowRight', 12))
        const jt = document.createElement('span')
        jt.textContent = pb.jumpLabel
        jBtn.append(jt)
        jBtn.addEventListener('click', () => {
          closeModal()
          opts.onJumpToView?.(target)
        })
        actRow.append(jBtn)
      }

      if (actRow.childElementCount > 0) card.append(actRow)
      p.append(card)
    }

    return p
  }

  const buildShortcutsPanel = (): HTMLDivElement => {
    const p = document.createElement('div')
    p.className = 'stack'

    const kbCard = document.createElement('div')
    kbCard.className = 'guide-card stack-sm'
    const kbTitle = document.createElement('strong')
    kbTitle.textContent = 'Keyboard Shortcuts'
    kbCard.append(kbTitle)

    const shortcuts: Array<[string, string]> = [
      ['Mod+K', 'Open Command Palette (requests, environments, runners & actions)'],
      ['Mod+Enter', 'Send active HTTP request or GraphQL operation / subscription'],
      ['Enter', 'Send active request when focused in the URL input'],
      ['Mod+L', 'Focus the URL / endpoint input bar'],
      ['Mod+F', 'Focus response body search with match stepping'],
      ['Mod+Z', 'Undo structural request or document edit'],
      ['Mod+Shift+Z', 'Redo structural request or document edit'],
      ['Mod+Shift+W', 'Start or stop the local Webhook Catcher & Mock Server']
    ]

    const grid = document.createElement('div')
    grid.className = 'guide-shortcut-grid'
    for (const [combo, desc] of shortcuts) {
      const row = document.createElement('div')
      row.className = 'guide-shortcut-row'
      const kbd = document.createElement('kbd')
      kbd.className = 'kbd-chip'
      kbd.textContent = formatShortcut(combo)
      const txt = document.createElement('span')
      txt.className = 'muted'
      txt.textContent = desc
      row.append(kbd, txt)
      grid.append(row)
    }
    kbCard.append(grid)
    p.append(kbCard)

    // Zero-Leak Security Trust Card
    const secCard = document.createElement('div')
    secCard.className = 'guide-card stack-sm'
    const secHead = document.createElement('div')
    secHead.className = 'row wrap'
    secHead.append(createIcon('shieldCheck', 16))
    const secTitle = document.createElement('strong')
    secTitle.textContent = 'Zero-Leak Security Architecture'
    const secPill = document.createElement('span')
    secPill.className = 'badge st-2xx'
    secPill.textContent = 'Zero Telemetry · Zero npm Deps'
    secHead.append(secTitle, secPill)

    const secBullets: Array<[IconName, string, string]> = [
      [
        'key',
        'Keyring Secret Scrubbing',
        'Secrets stored in Orca OS Keyring are injected only in memory and automatically redacted from History, Sent Wire, CI exports, and Agent handoffs.'
      ],
      [
        'cpu',
        'Isolated Sync Script VM',
        'Pre/post scripts are disabled by default (allowScripts: false) and run inside a strict, timeout-capped VM with no network or filesystem access.'
      ],
      [
        'lock',
        '7 Minimal Capabilities',
        'Declares only workspace:read, workspace:write, agent:launch, storage:own, secrets:own, settings:own, and notifications:show — zero analytics or external SDKs.'
      ]
    ]

    const list = document.createElement('div')
    list.className = 'stack-sm'
    for (const [icon, title, detail] of secBullets) {
      const item = document.createElement('div')
      item.className = 'inline-result'
      const r = document.createElement('div')
      r.className = 'row'
      r.style.alignItems = 'flex-start'
      r.append(createIcon(icon, 14))
      const textCol = document.createElement('div')
      textCol.className = 'stack-sm grow'
      textCol.style.gap = '2px'
      const st = document.createElement('strong')
      st.style.fontSize = '0.78rem'
      st.textContent = title
      const d = document.createElement('span')
      d.className = 'muted'
      d.style.fontSize = '0.75rem'
      d.textContent = detail
      textCol.append(st, d)
      r.append(textCol)
      item.append(r)
      list.append(item)
    }

    secCard.append(secHead, createProtocolFlowDiagram('security'), list)
    p.append(secCard)
    return p
  }

  const buildWhatsNewPanel = (): HTMLDivElement => {
    const p = document.createElement('div')
    p.className = 'stack'

    const intro = document.createElement('div')
    intro.className = 'guide-card stack-sm'
    const introHead = document.createElement('div')
    introHead.className = 'row wrap'
    introHead.append(createIcon('sparkles', 16))
    const introTitle = document.createElement('strong')
    introTitle.textContent = `What's New in API Studio ${version.startsWith('v') ? version : `v${version}`}`
    introHead.append(introTitle)
    const introSub = document.createElement('p')
    introSub.className = 'guide-prose muted'
    introSub.textContent =
      'Precision visual upgrades designed for rapid inspection, zero-friction navigation, and confident production API debugging in both Dark and Light themes.'
    intro.append(introHead, introSub)
    p.append(intro)

    const features: Array<{ icon: IconName; title: string; detail: string; tag: string }> = [
      {
        icon: 'send',
        title: 'Unified Request Capsule',
        detail: 'Streamlined method + URL + split Send bar with instant quick actions and keyboard focus.',
        tag: 'Editor'
      },
      {
        icon: 'hash',
        title: 'Live Variable Chips',
        detail: 'Inspect resolved, Keyring secret, file, dynamic, and missing {{variables}} right below the URL bar.',
        tag: 'Variables'
      },
      {
        icon: 'tree',
        title: 'Interactive JSON Tree',
        detail: 'Collapsible response explorer with path filter, color swatches, relative dates, URL links, and 1-click + Set / + Expect.',
        tag: 'Response'
      },
      {
        icon: 'key',
        title: 'JWT 3-Part Visual Inspector',
        detail: 'Color-coded Header · Payload · Signature ribbon with live expiry countdown and claim pills in Auth & Responses.',
        tag: 'Auth'
      },
      {
        icon: 'shieldCheck',
        title: 'PROD Safety Guard',
        detail: 'Semantic environment dots and production safeguards prevent accidental mutations against live endpoints.',
        tag: 'Safety'
      },
      {
        icon: 'splitHorizontal',
        title: 'Split-Pane Layout Presets',
        detail: 'Toggle cleanly between Horizontal split, Vertical stack, and Focus-Response workspace layouts.',
        tag: 'Layout'
      },
      {
        icon: 'gauge',
        title: 'Benchmark Histogram & Runner DAG',
        detail: 'Inline SVG latency histograms with P50/P95/P99 pins, run sparklines, pass-rate donuts, and chained request DAGs.',
        tag: 'Analytics'
      },
      {
        icon: 'compass',
        title: '~80 Crisp SVG Icons & Guide Hub',
        detail: 'Unified 16×16 stroke iconography across all tabs, protocol emblems, tactile copy feedback, and illustrated empty states.',
        tag: 'Craft'
      }
    ]

    const grid = document.createElement('div')
    grid.className = 'guide-grid'
    for (const feat of features) {
      const card = document.createElement('div')
      card.className = 'guide-card stack-sm'
      const h = document.createElement('div')
      h.className = 'row wrap'
      h.append(createIcon(feat.icon, 14))
      const st = document.createElement('strong')
      st.className = 'grow'
      st.textContent = feat.title
      const badge = document.createElement('span')
      badge.className = 'badge m-HEAD'
      badge.textContent = feat.tag
      h.append(st, badge)
      const d = document.createElement('p')
      d.className = 'guide-prose muted'
      d.textContent = feat.detail
      card.append(h, d)
      grid.append(card)
    }

    p.append(grid)
    return p
  }

  const selectTab = (next: StudioGuideTab) => {
    activeTab = next
    for (const [id, btn] of tabBtns.entries()) {
      const selected = id === activeTab
      btn.setAttribute('aria-selected', String(selected))
      btn.tabIndex = selected ? 0 : -1
    }
    for (const [id, panel] of panels.entries()) {
      panel.hidden = id !== activeTab
    }
    syncTablistRoving(tablist)
    body.scrollTop = 0
  }

  for (const t of tabs) {
    const tabId = `${tabIdPrefix}-${t.id}`
    const panelId = `${panelIdPrefix}-${t.id}`

    const btn = document.createElement('button')
    btn.id = tabId
    btn.type = 'button'
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === activeTab))
    btn.setAttribute('aria-controls', panelId)
    btn.append(createTabLabel(t.icon, t.label))
    btn.addEventListener('click', () => selectTab(t.id))
    tabBtns.set(t.id, btn)
    tablist.append(btn)

    const panel =
      t.id === 'quickstart'
        ? buildQuickstartPanel()
        : t.id === 'directives'
          ? buildDirectivesPanel()
          : t.id === 'protocols'
            ? buildProtocolsPanel()
            : t.id === 'shortcuts'
              ? buildShortcutsPanel()
              : buildWhatsNewPanel()
    panel.id = panelId
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-labelledby', tabId)
    panel.hidden = t.id !== activeTab
    panels.set(t.id, panel)
    body.append(panel)
  }

  enableTablistKeyboard(tablist)

  // Footer
  const foot = document.createElement('div')
  foot.className = 'env-matrix-foot'
  const ctxHint = document.createElement('span')
  ctxHint.className = 'muted grow'
  ctxHint.style.fontSize = '0.75rem'
  ctxHint.textContent = `Press ${formatShortcut('Mod+K')} anywhere to open Command Palette.`
  const doneBtn = document.createElement('button')
  doneBtn.type = 'button'
  doneBtn.className = 'primary'
  doneBtn.textContent = 'Done'
  doneBtn.addEventListener('click', closeModal)
  foot.append(ctxHint, doneBtn)

  dlg.append(head, tablist, body, foot)
  document.body.append(dlg)
  wireDialogLightDismissFallback(dlg)

  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
    dlg.remove()
    if (previouslyFocused && previouslyFocused.isConnected) {
      try {
        previouslyFocused.focus()
      } catch {
        // ignore unfocusable element
      }
    }
  })

  dlg.showModal()
}
