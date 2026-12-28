import {
  CODEGEN_TARGETS,
  SAMPLE_GRPC_PROTO,
  buildAgentBrief,
  buildRequestDependencyGraph,
  buildSampleProtoPayload,
  decodeProtoMessage,
  diffLines,
  enableTablistKeyboard,
  encodeProtoMessage,
  extractJsonPaths,
  generateCodeSnippet,
  getUpstreamChainIndices,
  mergeHttpDocuments,
  parseHttpDocument,
  parseProtoSchema,
  redactTextSecrets,
  serializeHttpDocument,
  suggestVarName
} from './assets/shared/index.js'
import { highlightCodeHtml } from './highlight.js'

const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
const prefersReducedMotion = () => reducedMotionQuery.matches

/* =========================================================================
   UTILITIES: PULSE, TOAST, CLIPBOARD, SAFE VIEW TRANSITIONS
   ========================================================================= */
function pulseElement(el) {
  if (!el || prefersReducedMotion()) return
  el.classList.remove('is-pulsed')
  void el.offsetWidth
  el.classList.add('is-pulsed')
}

function showToast(msg) {
  const rail = document.getElementById('toast-rail')
  if (!rail) return
  while (rail.children.length >= 4) {
    rail.firstElementChild?.remove()
  }
  const item = document.createElement('div')
  item.className = 'bench-toast'
  item.textContent = msg
  rail.appendChild(item)
  setTimeout(() => {
    item.classList.add('is-leaving')
    setTimeout(() => item.remove(), 220)
  }, 2200)
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text)
    showToast(`Copied: ${label}`)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    ta.remove()
    if (ok) showToast(`Copied: ${label}`)
    return ok
  }
}

const activeElementTransitions = new WeakMap()

function withViewTransition(el, name, updateFn) {
  if (prefersReducedMotion() || typeof document.startViewTransition !== 'function' || !el) {
    updateFn()
    return
  }
  el.style.viewTransitionName = name
  try {
    const transition = document.startViewTransition(() => {
      updateFn()
    })
    activeElementTransitions.set(el, transition)
    transition.updateCallbackDone?.catch(() => {})
    transition.ready?.catch(() => {})
    transition.finished?.catch(() => {}).finally(() => {
      if (activeElementTransitions.get(el) === transition) {
        el.style.viewTransitionName = ''
      }
    })
  } catch {
    el.style.viewTransitionName = ''
    updateFn()
  }
}

/* =========================================================================
   1. HERO PROTOCOL SELECTOR + LIVE OSCILLOSCOPE + NIXIE JUMPS + CLI COPY
   ========================================================================= */
const HERO_PROTOCOLS = {
  http: {
    title: '.HTTP WORKBENCH',
    status: 'DEMO · 201 CREATED · 18 MS',
    lines: [
      '<span class="tok-method">POST</span> <span class="tok-tpl">{{baseUrl}}</span><span class="tok-path">/api/orders</span>',
      '<span class="tok-comment"># @expect status 201</span>'
    ],
    bursts: [
      { c: 0.21, amp: 0.38, freq: 24, sigma: 0.042 },
      { c: 0.50, amp: 0.40, freq: 26, sigma: 0.040 },
      { c: 0.79, amp: 0.41, freq: 24, sigma: 0.042 }
    ]
  },
  graphql: {
    title: 'GRAPHQL STUDIO',
    status: 'DEMO · 200 OK · 24 MS',
    lines: [
      '<span class="tok-method">query</span> <span class="tok-tpl">ActiveOrders</span><span class="tok-path">($limit: Int!)</span>',
      '<span class="tok-comment"># Introspected schema · WS sub</span>'
    ],
    bursts: [
      { c: 0.28, amp: 0.34, freq: 22, sigma: 0.065 },
      { c: 0.72, amp: 0.36, freq: 24, sigma: 0.060 }
    ]
  },
  grpc: {
    title: 'GRPC + REFLECTION',
    status: 'DEMO · 0 OK · 9 MS',
    lines: [
      '<span class="tok-method">RPC</span> <span class="tok-tpl">orders.v1.OrderService</span><span class="tok-path">/Create</span>',
      '<span class="tok-comment"># Pure-TS proto3 wire codec</span>'
    ],
    bursts: [
      { c: 0.16, amp: 0.41, freq: 36, sigma: 0.030 },
      { c: 0.38, amp: 0.28, freq: 34, sigma: 0.032 },
      { c: 0.62, amp: 0.39, freq: 38, sigma: 0.030 },
      { c: 0.85, amp: 0.30, freq: 34, sigma: 0.032 }
    ]
  },
  mcp: {
    title: 'MCP TOOL TESTER',
    status: 'DEMO · JSON-RPC 2.0 · 31 MS',
    lines: [
      '<span class="tok-method">CALL</span> <span class="tok-tpl">tools/call</span><span class="tok-path"> · search_orders</span>',
      '<span class="tok-comment"># Streamable HTTP JSON-RPC 2.0</span>'
    ],
    bursts: [
      { c: 0.24, amp: 0.32, freq: 20, sigma: 0.052 },
      { c: 0.54, amp: 0.42, freq: 26, sigma: 0.044 },
      { c: 0.82, amp: 0.24, freq: 18, sigma: 0.056 }
    ]
  },
  ws: {
    title: 'WS & SSE STREAMS',
    status: 'DEMO · 101 LIVE STREAM',
    lines: [
      '<span class="tok-method">WSS</span> <span class="tok-tpl">{{wsUrl}}</span><span class="tok-path">/events/orders</span>',
      '<span class="tok-comment"># NDJSON / SSE token inspector</span>'
    ],
    bursts: [
      { c: 0.18, amp: 0.24, freq: 18, sigma: 0.12 },
      { c: 0.50, amp: 0.31, freq: 22, sigma: 0.14 },
      { c: 0.82, amp: 0.26, freq: 18, sigma: 0.12 }
    ]
  }
}

function drawHeroOscilloscope(bursts) {
  const canvas = document.getElementById('hero-scope')
  if (typeof window.__drawHeroOscilloscope === 'function') {
    window.__drawHeroOscilloscope(canvas, bursts)
  }
}

let activateLabTabById = null

function initHeroControls() {
  const toggles = document.querySelectorAll('.proto-toggle')
  const titleEl = document.getElementById('workbench')
  const codeEl = document.getElementById('hero-code-preview')
  const statusEl = document.getElementById('hero-status-badge')

  toggles.forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.proto
      const spec = HERO_PROTOCOLS[key]
      if (!spec) return

      toggles.forEach((other) => {
        const active = other === btn
        other.classList.toggle('is-active', active)
        other.setAttribute('aria-pressed', active ? 'true' : 'false')
      })

      withViewTransition(codeEl, 'hero-workbench-code', () => {
        if (titleEl) titleEl.textContent = spec.title
        if (codeEl) codeEl.innerHTML = `<code>${spec.lines.join('\n')}</code>`
        if (statusEl) {
          statusEl.textContent = spec.status
          pulseElement(statusEl)
        }
        drawHeroOscilloscope(spec.bursts)
      })
    })
  })

  // Oscilloscope Pause / Resume button (WCAG 2.2.2)
  const holdBtn = document.getElementById('btn-scope-hold')
  if (holdBtn) {
    holdBtn.addEventListener('click', () => {
      if (typeof window.__setHeroScopePaused !== 'function') return
      const nowPaused = window.__setHeroScopePaused(!window.__isHeroScopePaused?.())
      holdBtn.classList.toggle('is-paused', nowPaused)
      holdBtn.textContent = nowPaused ? 'RESUME' : 'PAUSE'
    })
  }

  // Clickable Nixie counter legends jump cleanly to matching live bench sections
  document.querySelectorAll('[data-nixie-jump]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.nixieJump
      if (target === 'codegen') {
        activateLabTabById?.('tab-codegen')
        document.getElementById('merge-lab')?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
        return
      }
      document.getElementById(target)?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    })
  })

  const cliBtn = document.getElementById('btn-copy-cli')
  if (cliBtn) {
    const cap = cliBtn.querySelector('.switch-cap')
    const defaultLabel = cap?.textContent?.trim() || 'COPY CLI INSTALL'
    let resetTimer = null
    cliBtn.addEventListener('click', async () => {
      const cmd = cliBtn.dataset.cli || 'orca plugin install zdraveski/IGM-API-Studio@v2.0.2'
      const ok = await copyText(cmd, 'CLI install command')
      if (ok && cap) {
        if (resetTimer) clearTimeout(resetTimer)
        cap.textContent = 'CLI COPIED'
        resetTimer = setTimeout(() => {
          cap.textContent = defaultLabel
          resetTimer = null
        }, 1800)
      }
    })
  }

  const stickyCopyBtn = document.getElementById('btn-sticky-copy-cli')
  if (stickyCopyBtn) {
    stickyCopyBtn.addEventListener('click', () => {
      const cmd = stickyCopyBtn.dataset.cli || 'orca plugin install zdraveski/IGM-API-Studio@v2.0.2'
      copyText(cmd, 'CLI install command')
    })
  }

  const installCopyBtn = document.getElementById('btn-copy-install-box')
  if (installCopyBtn) {
    installCopyBtn.addEventListener('click', () => {
      const cmd =
        document.getElementById('install-cli-text')?.textContent?.trim() ||
        'orca plugin install zdraveski/IGM-API-Studio@v2.0.2'
      copyText(cmd, cmd)
    })
  }
}

/* =========================================================================
   1B. STATE-AWARE STICKY TELEMETRY BAR + SCROLL SPY
   ========================================================================= */
function initStickyTelemetryBar() {
  const bar = document.getElementById('sticky-telemetry-bar')
  const hero = document.querySelector('.hero-chassis')
  const spyLinks = Array.from(document.querySelectorAll('.sticky-link[data-spy-target]'))
  if (!bar || !hero || typeof IntersectionObserver !== 'function') return

  const heroObserver = new IntersectionObserver(
    (entries) => {
      const heroVisible = entries.some((e) => e.isIntersecting)
      bar.classList.toggle('is-visible', !heroVisible)
      bar.inert = heroVisible
      bar.setAttribute('aria-hidden', heroVisible ? 'true' : 'false')
    },
    { threshold: 0.08 }
  )
  heroObserver.observe(hero)

  const sections = spyLinks
    .map((link) => document.getElementById(link.dataset.spyTarget))
    .filter(Boolean)

  if (sections.length) {
    const spyObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            spyLinks.forEach((link) => {
              link.classList.toggle('is-active', link.dataset.spyTarget === entry.target.id)
            })
          }
        }
      },
      { rootMargin: '-28% 0px -56% 0px', threshold: 0.01 }
    )
    sections.forEach((sec) => spyObserver.observe(sec))
  }
}

/* =========================================================================
   2. ACCESSIBLE TABLIST WITH ROVING FOCUS + hidden="until-found" beforematch
   ========================================================================= */
function initLabTabs() {
  const tablist = document.querySelector('.bench-tabs')
  if (!tablist) return
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'))
  const panels = tabs
    .map((t) => document.getElementById(t.getAttribute('aria-controls')))
    .filter(Boolean)

  function activateTab(tab, focusTab = false) {
    const targetId = tab.getAttribute('aria-controls')
    tabs.forEach((t) => {
      const selected = t === tab
      t.classList.toggle('is-selected', selected)
      t.setAttribute('aria-selected', selected ? 'true' : 'false')
      t.tabIndex = selected ? 0 : -1
    })
    panels.forEach((p) => {
      if (p.id === targetId) {
        p.removeAttribute('hidden')
        p.classList.remove('is-entering')
        void p.offsetWidth
        p.classList.add('is-entering')
      } else {
        p.classList.remove('is-entering')
        p.setAttribute('hidden', 'until-found')
      }
    })
    if (focusTab) tab.focus()
  }

  activateLabTabById = (id) => {
    const found = tabs.find((t) => t.id === id)
    if (found) activateTab(found)
  }

  tabs.forEach((tab, idx) => {
    tab.tabIndex = tab.classList.contains('is-selected') ? 0 : -1
    tab.addEventListener('click', () => activateTab(tab))
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault()
        let next = idx
        if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length
        else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length
        else if (e.key === 'Home') next = 0
        else if (e.key === 'End') next = tabs.length - 1
        activateTab(tabs[next], true)
      }
    })
  })

  panels.forEach((panel) => {
    panel.addEventListener('beforematch', () => {
      const tab = tabs.find((t) => t.getAttribute('aria-controls') === panel.id)
      if (tab) activateTab(tab)
    })
  })
}

/* =========================================================================
   3. LIVE 3-WAY .HTTP MERGE LAB (REAL mergeHttpDocuments + diffLines)
   ========================================================================= */
const MERGE_PRESETS = {
  concurrent: {
    base: [
      '### Create Order',
      'POST {{baseUrl}}/api/orders',
      'Content-Type: application/json',
      '# @expect status 200',
      '',
      '{"sku":"NX-18","qty":2}'
    ].join('\n'),
    outside: [
      '### Create Order',
      'POST {{baseUrl}}/api/orders',
      'Content-Type: application/json',
      'X-Idempotency-Key: ord_99281',
      '# @expect status 201',
      '',
      '{"sku":"NX-18","qty":2}'
    ].join('\n'),
    mine: [
      '### Create Order',
      'POST {{baseUrl}}/api/orders?region=eu',
      'Content-Type: application/json',
      'X-Trace-Source: orca-bench',
      '# @expect status 200',
      '',
      '{"sku":"NX-18","qty":4}'
    ].join('\n')
  },
  headers: {
    base: [
      '### List Invoices',
      'GET {{baseUrl}}/api/invoices',
      'Accept: application/json',
      '# @expect status 200'
    ].join('\n'),
    outside: [
      '### List Invoices',
      'GET {{baseUrl}}/api/invoices',
      'Accept: application/json',
      'X-Agent-Review: claude-code',
      '# @expect status 200',
      '# @expect time < 250'
    ].join('\n'),
    mine: [
      '### List Invoices',
      'GET {{baseUrl}}/api/invoices?limit=50',
      'Accept: application/json',
      'X-Currency: EUR',
      '# @expect status 200'
    ].join('\n')
  },
  chain: {
    base: [
      '### Login',
      'POST {{baseUrl}}/auth/token',
      'Content-Type: application/json',
      '# @set accessToken = $.access_token',
      '',
      '{"scope":"orders:read"}'
    ].join('\n'),
    outside: [
      '### Login',
      'POST {{baseUrl}}/auth/token',
      'Content-Type: application/json',
      '# @set accessToken = $.access_token',
      '# @expect status 200',
      '',
      '{"scope":"orders:read"}'
    ].join('\n'),
    mine: [
      '### Login',
      'POST {{baseUrl}}/auth/token',
      'Content-Type: application/json',
      '# @set accessToken = $.access_token',
      '',
      '{"scope":"orders:write"}'
    ].join('\n')
  }
}

function initMergeLab() {
  const baseEl = document.getElementById('merge-base')
  const outsideEl = document.getElementById('merge-outside')
  const mineEl = document.getElementById('merge-mine')
  const resultEl = document.getElementById('merge-result-code')
  const diffEl = document.getElementById('merge-diff-view')
  const statsEl = document.getElementById('merge-diff-stats')
  const readoutEl = document.getElementById('merge-readout')
  const presetBtns = document.querySelectorAll('[data-merge-preset]')
  if (!baseEl || !outsideEl || !mineEl || !resultEl || !diffEl) return

  let latestMerged = ''
  let initialized = false

  function recomputeMerge() {
    try {
      const baseDoc = parseHttpDocument(baseEl.value)
      const outsideDoc = parseHttpDocument(outsideEl.value)
      const mineDoc = parseHttpDocument(mineEl.value)
      const mergedDoc = mergeHttpDocuments(baseDoc, outsideDoc, mineDoc)
      latestMerged = serializeHttpDocument(mergedDoc).trimEnd()
      resultEl.innerHTML = highlightCodeHtml(latestMerged)

      // Match normalized line endings so no phantom trailing empty "+" row renders
      const lines = diffLines(baseEl.value.trimEnd(), latestMerged)
      let added = 0
      let removed = 0
      diffEl.innerHTML = ''
      for (const line of lines) {
        if (line.type === 'add') added++
        if (line.type === 'remove') removed++
        const row = document.createElement('div')
        row.className = `diff-line diff-line--${line.type}`
        const sigil = document.createElement('span')
        sigil.className = 'diff-sigil'
        sigil.textContent = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '
        const txt = document.createElement('span')
        txt.textContent = line.text
        row.append(sigil, txt)
        diffEl.appendChild(row)
      }

      if (statsEl) statsEl.textContent = `+${added} / -${removed} lines`
      const reqCount = mergedDoc.requests.length
      if (readoutEl) {
        readoutEl.textContent = `MERGED ${reqCount} REQUEST${reqCount === 1 ? '' : 'S'} · BOTH EDITS PRESERVED`
        if (initialized) pulseElement(readoutEl)
      }
    } catch (err) {
      latestMerged = ''
      resultEl.textContent = `Parse error: ${err instanceof Error ? err.message : String(err)}`
      diffEl.textContent = ''
      if (statsEl) statsEl.textContent = '+0 / -0 lines'
      if (readoutEl) readoutEl.textContent = 'MERGE INPUT ERROR'
    }
  }

  function applyPreset(name) {
    const preset = MERGE_PRESETS[name]
    if (!preset) return
    baseEl.value = preset.base
    outsideEl.value = preset.outside
    mineEl.value = preset.mine
    presetBtns.forEach((b) => b.classList.toggle('is-active', b.dataset.mergePreset === name))
    recomputeMerge()
  }

  presetBtns.forEach((btn) => {
    btn.addEventListener('click', () => applyPreset(btn.dataset.mergePreset))
  })
  ;[baseEl, outsideEl, mineEl].forEach((el) => el.addEventListener('input', recomputeMerge))

  const copyMergedBtn = document.getElementById('btn-copy-merged')
  if (copyMergedBtn) {
    copyMergedBtn.addEventListener('click', () => copyText(latestMerged, 'merged .http document'))
  }

  applyPreset('concurrent')
  initialized = true
}

/* =========================================================================
   4. LIVE 14-LANGUAGE CODEGEN LAB (REAL CODEGEN_TARGETS + generateCodeSnippet)
   ========================================================================= */
const DEFAULT_CODEGEN_HTTP = [
  '### Create Fulfillment Order',
  'POST {{baseUrl}}/v2/orders?region=eu',
  'Authorization: Bearer sk_live_demo_9f8a7b6c5d4e',
  'X-Api-Key: orca_key_demo_4412',
  'Content-Type: application/json',
  '# @expect status 201',
  '',
  '{"sku":"NX-18","quantity":2,"priority":"express"}'
].join('\n')

function initCodegenLab() {
  const selectEl = document.getElementById('codegen-target')
  const maskEl = document.getElementById('codegen-mask')
  const srcEl = document.getElementById('codegen-source')
  const outEl = document.getElementById('codegen-output')
  const badgeEl = document.getElementById('codegen-lang-badge')
  const copyBtn = document.getElementById('btn-copy-codegen')
  if (!selectEl || !maskEl || !srcEl || !outEl) return

  selectEl.innerHTML = ''
  for (const t of CODEGEN_TARGETS) {
    const opt = document.createElement('option')
    opt.value = t.id
    opt.textContent = t.label
    if (t.id === 'python') opt.selected = true
    selectEl.appendChild(opt)
  }
  if (badgeEl) badgeEl.textContent = `${CODEGEN_TARGETS.length} LANGUAGES`

  srcEl.value = DEFAULT_CODEGEN_HTTP
  let latestSnippet = ''
  let initialized = false

  function updateCodegen() {
    try {
      const doc = parseHttpDocument(srcEl.value)
      const req = doc.requests[0]
      if (!req) {
        latestSnippet = ''
        outEl.textContent = '# Add an HTTP request line (e.g. GET https://api.example.com/health)'
        return
      }
      latestSnippet = generateCodeSnippet(
        selectEl.value,
        req,
        { baseUrl: 'https://api.example.com' },
        undefined,
        { maskSecrets: maskEl.checked }
      )
      outEl.innerHTML = highlightCodeHtml(latestSnippet)
      if (initialized && badgeEl) pulseElement(badgeEl)
    } catch (err) {
      latestSnippet = ''
      outEl.textContent = `Codegen error: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  selectEl.addEventListener('change', updateCodegen)
  maskEl.addEventListener('change', updateCodegen)
  srcEl.addEventListener('input', updateCodegen)
  if (copyBtn) {
    copyBtn.addEventListener('click', () => copyText(latestSnippet, `${selectEl.value} snippet`))
  }
  updateCodegen()
  initialized = true
}

/* =========================================================================
   5. LIVE PROTOBUF WIRE CODEC (REAL parseProtoSchema + encode/decode)
   ========================================================================= */
function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ')
}

function initProtoLab() {
  const srcEl = document.getElementById('proto-source')
  const payloadEl = document.getElementById('proto-payload')
  const hexEl = document.getElementById('proto-wire-hex')
  const svcBadge = document.getElementById('proto-service-count')
  const byteBadge = document.getElementById('proto-byte-count')
  const resetBtn = document.getElementById('btn-proto-reset')
  if (!srcEl || !payloadEl || !hexEl) return

  srcEl.value = SAMPLE_GRPC_PROTO.trim()
  let initialized = false

  function updateProto() {
    try {
      const schema = parseProtoSchema(srcEl.value)
      const services = schema.services || []
      const firstSvc = services[0]
      const firstMethod = firstSvc?.methods?.[0]
      if (svcBadge) {
        const rpcTotal = services.reduce((acc, s) => acc + (s.methods?.length || 0), 0)
        svcBadge.textContent =
          `${services.length} SERVICE${services.length === 1 ? '' : 'S'} · ${rpcTotal} RPC${rpcTotal === 1 ? '' : 'S'}`
        if (initialized) pulseElement(svcBadge)
      }

      const msgName = firstMethod?.inputType || Object.keys(schema.messages || {})[0]
      if (!msgName || !schema.messages?.[msgName]) {
        payloadEl.textContent = '// Define at least one matching message block in proto3'
        hexEl.textContent = ''
        if (byteBadge) byteBadge.textContent = '0 WIRE BYTES'
        return
      }
      const sample = buildSampleProtoPayload(schema, msgName)
      const encoded = encodeProtoMessage(schema, msgName, sample)
      const decoded = decodeProtoMessage(schema, msgName, encoded)

      const payloadText =
        `// Service: ${firstSvc ? firstSvc.name : 'n/a'} · Method: ${firstMethod ? firstMethod.name : msgName}\n` +
        JSON.stringify(sample, null, 2)
      payloadEl.innerHTML = highlightCodeHtml(payloadText)

      if (byteBadge) byteBadge.textContent = `${encoded.length} WIRE BYTES`
      const wireText =
        `HEX (${encoded.length}B):\n${bytesToHex(encoded)}\n\nDECODED ROUND-TRIP:\n${JSON.stringify(decoded, null, 2)}`
      hexEl.innerHTML = highlightCodeHtml(wireText)
    } catch (err) {
      payloadEl.textContent = `Proto parse error: ${err instanceof Error ? err.message : String(err)}`
      hexEl.textContent = ''
      if (svcBadge) svcBadge.textContent = '0 SERVICES · 0 RPCS'
      if (byteBadge) byteBadge.textContent = '0 WIRE BYTES'
    }
  }

  srcEl.addEventListener('input', updateProto)
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      srcEl.value = SAMPLE_GRPC_PROTO.trim()
      updateProto()
    })
  }
  updateProto()
  initialized = true
}

/* =========================================================================
   6. LIVE JSON TREE CAPTURE & 3-PART JWT ANATOMY
   ========================================================================= */
const SAMPLE_RESPONSE_JSON = JSON.stringify(
  {
    order: {
      id: 'ord_0193f8a2',
      status: 'confirmed',
      region: 'eu-central-1',
      totalCents: 14900
    },
    items: [
      { sku: 'NX-18', qty: 2, unitCents: 7450 }
    ],
    trace: {
      requestId: 'req_7741c09e',
      durationMs: 18,
      tls: 'TLSv1.3'
    }
  },
  null,
  2
)

const SAMPLE_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6Im9yY2EtYmVuY2gtMSJ9.' +
  'eyJzdWIiOiJ1c3JfNDIwOSIsImlzcyI6ImFwaS5leGFtcGxlLmNvbSIsInNjb3BlIjoib3JkZXJzOndyaXRlIHJlYWQ6dHJhY2UiLCJpYXQiOjE3OTg0NTAwMDAsImV4cCI6MTc5ODQ1MzYwMH0.' +
  '9fK2vW8xQ3mL1pR6tY4nB7cH0jD5sA8eU2wZ9xC3vN1'

function decodeBase64Url(segment) {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(segment.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

function formatUtcEpoch(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return null
  const d = new Date(sec * 1000)
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
}

function initInspectLab() {
  const listEl = document.getElementById('json-path-list')
  const copiedEl = document.getElementById('json-capture-copied')
  const jwtInput = document.getElementById('jwt-input')
  const jwtView = document.getElementById('jwt-anatomy-view')
  const jwtBadge = document.getElementById('jwt-exp-badge')
  const jwtRibbon = document.getElementById('jwt-ribbon')
  const jwtClaimsMeta = document.getElementById('jwt-claims-meta')

  if (listEl) {
    const leaves = extractJsonPaths(SAMPLE_RESPONSE_JSON, 30)
    listEl.innerHTML = ''
    for (const leaf of leaves) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'json-leaf-btn'
      const pathSpan = document.createElement('span')
      pathSpan.className = 'json-leaf-path'
      pathSpan.textContent = leaf.path
      const valSpan = document.createElement('span')
      valSpan.className = 'json-leaf-val'
      valSpan.textContent = leaf.displayValue ?? String(leaf.value ?? '')
      btn.append(pathSpan, valSpan)
      let copyTimer = null
      btn.addEventListener('click', () => {
        const varName = suggestVarName(leaf.path)
        const rule = `# @set ${varName} = ${leaf.path}`
        copyText(rule, rule)
        btn.classList.add('is-copied')
        if (copyTimer) clearTimeout(copyTimer)
        copyTimer = setTimeout(() => {
          btn.classList.remove('is-copied')
          copyTimer = null
        }, 900)
        if (copiedEl) copiedEl.textContent = `COPIED ${varName}`
      })
      listEl.appendChild(btn)
    }
  }

  function renderJwtError(msg) {
    if (!jwtView) return
    if (jwtBadge) jwtBadge.textContent = 'INVALID TOKEN'
    if (jwtRibbon) jwtRibbon.innerHTML = ''
    if (jwtClaimsMeta) jwtClaimsMeta.innerHTML = ''
    jwtView.textContent = ''
    const card = document.createElement('div')
    card.className = 'jwt-card jwt-card--sig'
    const pre = document.createElement('pre')
    pre.textContent = msg
    card.appendChild(pre)
    jwtView.appendChild(card)
  }

  function renderJwt() {
    if (!jwtInput || !jwtView) return
    const raw = jwtInput.value.trim()
    const parts = raw.split('.')
    if (parts.length !== 3 || parts.some((p) => !p)) {
      renderJwtError('Enter a 3-segment header.payload.signature JWT token.')
      return
    }
    try {
      const hdr = JSON.parse(decodeBase64Url(parts[0]))
      const pay = JSON.parse(decodeBase64Url(parts[1]))
      if (!hdr || typeof hdr !== 'object' || Array.isArray(hdr) || !pay || typeof pay !== 'object' || Array.isArray(pay)) {
        renderJwtError('JWT header and payload must decode to JSON objects.')
        return
      }
      if (jwtBadge) {
        jwtBadge.textContent = `${hdr.alg || 'JWT'} · KID ${hdr.kid || 'NONE'}`
      }
      if (jwtRibbon) {
        jwtRibbon.innerHTML = ''
        const segs = [
          ['hdr', parts[0].length],
          ['pay', parts[1].length],
          ['sig', parts[2].length]
        ]
        for (const [kind, len] of segs) {
          const bar = document.createElement('span')
          bar.className = `jwt-ribbon-seg jwt-ribbon-seg--${kind}`
          bar.style.flexGrow = String(Math.max(12, len))
          jwtRibbon.appendChild(bar)
        }
      }
      if (jwtClaimsMeta) {
        jwtClaimsMeta.innerHTML = ''
        const iatText = formatUtcEpoch(pay.iat)
        const expText = formatUtcEpoch(pay.exp)
        const tags = []
        if (iatText) tags.push(`IAT ${iatText}`)
        if (expText) tags.push(`EXP ${expText}`)
        if (typeof pay.iat === 'number' && typeof pay.exp === 'number' && pay.exp > pay.iat) {
          tags.push(`TTL ${Math.round((pay.exp - pay.iat) / 60)} MIN`)
        }
        for (const t of tags) {
          const span = document.createElement('span')
          span.className = 'jwt-claim-tag'
          span.textContent = t
          jwtClaimsMeta.appendChild(span)
        }
      }

      jwtView.textContent = ''
      const makeCard = (title, cls, content, extraCls = '') => {
        const card = document.createElement('div')
        card.className = `jwt-card ${extraCls}`
        const h = document.createElement('h4')
        h.className = `jwt-part-title ${cls}`
        h.textContent = title
        const pre = document.createElement('pre')
        pre.textContent = content
        card.append(h, pre)
        return card
      }

      jwtView.append(
        makeCard('HEADER', 'jwt-part-title--hdr', JSON.stringify(hdr, null, 2)),
        makeCard('PAYLOAD CLAIMS', 'jwt-part-title--pay', JSON.stringify(pay, null, 2)),
        makeCard('SIGNATURE (BASE64URL)', 'jwt-part-title--sig', parts[2], 'jwt-card--sig')
      )
    } catch {
      renderJwtError('Invalid Base64URL JSON in JWT header or payload.')
    }
  }

  if (jwtInput) {
    jwtInput.value = SAMPLE_JWT
    jwtInput.addEventListener('input', renderJwt)
    renderJwt()
  }
}

/* =========================================================================
   7. SECTION 3: 6-PROTOCOL SWITCHBOARD + LIVE DEPENDENCY CHAIN DAG
   ========================================================================= */
const CHANNEL_SPECS = {
  http: {
    name: 'HTTP / REST + 9 AUTH FLOWS',
    summary:
      'Plain-text .http files with {{variables}}, @set capture chains, @expect assertions, CSV/JSON dataset sweeps, timing waterfalls, TLS cert inspection, and zero-dep OAuth2/PKCE, OAuth 1.0a, AWS SigV4, HTTP Digest, JWT Signer, and mTLS.',
    specs: [
      '9 built-in auth flows stored in OS Keyring',
      '7 importers (Postman, Insomnia, Bruno, Hoppscotch, OpenAPI, cURL, HAR) · 3 exporters (OpenAPI, Postman, HAR)',
      'Streaming responses + DNS/TCP/TLS/TTFB timing bars'
    ],
    capTitle: '9 ZERO-DEP AUTH FLOWS IN OS KEYRING',
    caps: ['Bearer', 'API Key', 'Basic', 'OAuth2 / PKCE', 'OAuth 1.0a', 'AWS SigV4', 'HTTP Digest', 'JWT Signer', 'mTLS'],
    file: 'orders.http',
    pill: 'DEMO · TLS 1.3 · 18 MS',
    code: [
      '### Create Order',
      'POST {{baseUrl}}/api/orders',
      'Authorization: Bearer {{accessToken}}',
      'Content-Type: application/json',
      '# @set orderId = $.order.id',
      '# @expect status 201',
      '# @expect time < 150',
      '',
      '{"sku":"NX-18","qty":2}'
    ].join('\n')
  },
  graphql: {
    name: 'GRAPHQL SCHEMA & SUBSCRIPTIONS',
    summary:
      'Execute queries, mutations, and graphql-ws live subscriptions directly from .graphql files with full schema introspection, field explorer, typed variables, and response diffing.',
    specs: [
      'One-click live schema introspection tree',
      'graphql-ws subscription frame stream viewer',
      'Shared environments & OS Keyring auth headers'
    ],
    capTitle: 'GRAPHQL WORKBENCH CAPABILITIES',
    caps: ['Schema Introspection', 'Field Explorer', 'Typed Variables', 'graphql-ws Subs', 'Response Diff', '.graphql in Git'],
    file: 'orders.graphql',
    pill: 'DEMO · 200 OK · 24 MS',
    code: [
      'query GetOrderLedger($region: String!, $limit: Int = 20) {',
      '  orders(region: $region, first: $limit) {',
      '    id',
      '    status',
      '    totalCents',
      '    fulfillment { warehouse eta }',
      '  }',
      '}'
    ].join('\n')
  },
  grpc: {
    name: 'GRPC + SERVER REFLECTION (PURE TS)',
    summary:
      'Native HTTP/2 gRPC unary and streaming calls powered by API Studio’s zero-dependency TypeScript protobuf wire codec — load local .proto files or discover services live via gRPC Server Reflection.',
    specs: [
      'Zero external protoc or grpcurl binaries required',
      'Unary, server-streaming, client-streaming, and bidi calls',
      'Live server reflection + FileDescriptorProto decoder'
    ],
    capTitle: 'PURE-TS GRPC WIRE ENGINE',
    caps: ['HTTP/2 Framing', 'Server Reflection', 'Unary & Bidi Streams', 'Metadata Headers', 'Sample Payload Gen', '0 External Binaries'],
    file: 'orders.proto',
    pill: 'DEMO · 0 OK · 9 MS',
    code: [
      'syntax = "proto3";',
      'package orders.v1;',
      '',
      'service OrderService {',
      '  rpc CreateOrder (CreateOrderRequest) returns (OrderReply);',
      '  rpc WatchStatus (OrderId) returns (stream StatusEvent);',
      '}'
    ].join('\n')
  },
  mcp: {
    name: 'MCP STREAMABLE HTTP TESTER',
    summary:
      'Connect to Streamable HTTP Model Context Protocol servers over JSON-RPC 2.0, discover tools, resources, and prompts, invoke tool calls with schema-driven arguments, and inspect raw payloads.',
    specs: [
      'Streamable HTTP JSON-RPC 2.0 discovery & execution',
      'Interactive tools, resources, and prompts inspection',
      'Zero external MCP CLI dependencies'
    ],
    capTitle: 'MCP PROTOCOL SURFACE',
    caps: ['Streamable HTTP', 'JSON-RPC 2.0', 'tools/list & call', 'resources/read', 'prompts/get', 'Session Headers'],
    file: 'mcp-tools.json',
    pill: 'DEMO · JSON-RPC 2.0 · 31 MS',
    code: [
      '{',
      '  "jsonrpc": "2.0",',
      '  "id": 7,',
      '  "method": "tools/call",',
      '  "params": {',
      '    "name": "query_orders",',
      '    "arguments": { "region": "eu", "limit": 10 }',
      '  }',
      '}'
    ].join('\n')
  },
  streams: {
    name: 'WEBSOCKETS, SSE & LLM STREAMING',
    summary:
      'Inspect bidirectional WebSocket frames, Server-Sent Events, and chunked NDJSON / OpenAI / Anthropic LLM token streams with live frame search, timestamps, and JSON formatting.',
    specs: [
      'Live bidirectional WS frame composer & timeline',
      'SSE event-type filtering + automatic token reassembly',
      'Zero-flicker streaming inspector inside Orca'
    ],
    capTitle: 'REAL-TIME STREAM INSPECTOR',
    caps: ['WebSocket Frames', 'Server-Sent Events', 'NDJSON', 'LLM Token Reassembly', 'Frame Search', 'Timestamps'],
    file: 'events.sse',
    pill: 'DEMO · 101 LIVE · 42 FRAMES',
    code: [
      'event: order.dispatched',
      'id: evt_88219',
      'data: {"orderId":"ord_0193f8a2","carrier":"DHL-EU","ms":18}',
      '',
      'event: token.delta',
      'data: {"delta":"Order verified cleanly."}'
    ].join('\n')
  },
  proxy: {
    name: 'LOCAL RECORDING PROXY & MOCK SERVER',
    summary:
      'Run a local HTTP recording proxy with MITM-free HTTPS CONNECT tunneling (no root certificates installed), capture traffic into scrubbed Git .http files, or serve OpenAPI mock routes and webhook catchers.',
    specs: [
      'HTTP capture + MITM-free HTTPS CONNECT (zero root CA installs)',
      'Export captured calls directly to secret-scrubbed .http files',
      'Built-in 1-click OpenAPI mock server & webhook catcher'
    ],
    capTitle: 'LOCAL NETWORKING TOOLS',
    caps: ['HTTP Recording Proxy', 'MITM-Free CONNECT', '0 Root CA Installs', 'Scrubbed .http Export', 'OpenAPI Mock', 'Webhook Catcher'],
    file: 'proxy-capture.http',
    pill: 'DEMO · 127.0.0.1:8899',
    code: [
      '# Captured via API Studio Local Recording Proxy (HTTP)',
      'POST http://127.0.0.1:3000/v2/webhooks/orders',
      'X-Webhook-Signature: [REDACTED]',
      'Content-Type: application/json',
      '',
      '{"type":"order.dispatched","amount":14900}'
    ].join('\n')
  }
}

const DAG_COLLECTION_HTTP = [
  '### 1. Mint Token',
  'POST {{baseUrl}}/auth/token',
  'Content-Type: application/json',
  '# @set accessToken = $.access_token',
  '',
  '{"grant_type":"client_credentials"}',
  '',
  '### 2. Create Order',
  'POST {{baseUrl}}/api/orders',
  'Authorization: Bearer {{accessToken}}',
  'Content-Type: application/json',
  '# @set orderId = $.order.id',
  '',
  '{"sku":"NX-18","qty":2}',
  '',
  '### 3. Verify Receipt',
  'GET {{baseUrl}}/api/orders/{{orderId}}',
  'Authorization: Bearer {{accessToken}}',
  '# @expect status 200'
].join('\n')

const DAG_TIMINGS = [
  { ms: 21, phases: { DNS: 3, TCP: 4, TLS: 6, TTFB: 6, DL: 2 } },
  { ms: 18, phases: { DNS: 0, TCP: 0, TLS: 0, TTFB: 14, DL: 4 } },
  { ms: 19, phases: { DNS: 0, TCP: 0, TLS: 0, TTFB: 15, DL: 4 } }
]

function initProtocolsAndDag() {
  const tablist = document.querySelector('.channel-matrix')
  if (tablist) enableTablistKeyboard(tablist)
  const btns = document.querySelectorAll('.channel-btn')
  const detailWrap = document.getElementById('channel-detail-view')
  const nameEl = document.getElementById('channel-name')
  const sumEl = document.getElementById('channel-summary')
  const specsEl = document.getElementById('channel-specs')
  const fileEl = document.getElementById('channel-file-label')
  const pillEl = document.getElementById('channel-pill')
  const codeEl = document.getElementById('channel-code')
  const capTitleEl = document.getElementById('channel-cap-title')
  const capTagsEl = document.getElementById('channel-cap-tags')

  function showChannel(key, animate = true) {
    const ch = CHANNEL_SPECS[key]
    if (!ch) return
    let activeTabId = ''
    btns.forEach((b) => {
      const sel = b.dataset.channel === key
      b.classList.toggle('is-selected', sel)
      b.setAttribute('aria-selected', sel ? 'true' : 'false')
      b.tabIndex = sel ? 0 : -1
      if (sel && b.id) activeTabId = b.id
    })
    if (detailWrap && activeTabId) {
      detailWrap.setAttribute('aria-labelledby', activeTabId)
    }

    const applyContent = () => {
      if (nameEl) nameEl.textContent = ch.name
      if (sumEl) sumEl.textContent = ch.summary
      if (specsEl) {
        specsEl.textContent = ''
        for (const s of ch.specs) {
          const li = document.createElement('li')
          li.textContent = s
          specsEl.appendChild(li)
        }
      }
      if (fileEl) fileEl.textContent = ch.file
      if (pillEl) pillEl.textContent = ch.pill
      if (codeEl) codeEl.innerHTML = highlightCodeHtml(ch.code)
      if (capTitleEl) capTitleEl.textContent = ch.capTitle
      if (capTagsEl) {
        capTagsEl.textContent = ''
        for (const tag of ch.caps) {
          const span = document.createElement('span')
          span.className = 'cap-tag'
          span.textContent = tag
          capTagsEl.appendChild(span)
        }
      }
    }

    if (animate) withViewTransition(detailWrap, 'channel-detail-view', applyContent)
    else applyContent()
  }

  btns.forEach((b) => b.addEventListener('click', () => showChannel(b.dataset.channel, true)))
  showChannel('http', false)

  // Live Dependency Chain DAG powered by real buildRequestDependencyGraph + getUpstreamChainIndices
  const dagStage = document.getElementById('dag-stage')
  const wfEl = document.getElementById('waterfall-bars')
  const chainReadout = document.getElementById('dag-chain-readout')
  const runDagBtn = document.getElementById('btn-run-dag')
  if (!dagStage || !wfEl) return

  const doc = parseHttpDocument(DAG_COLLECTION_HTTP)
  const nodes = buildRequestDependencyGraph(doc)
  let selectedIdx = nodes.length - 1
  let runTimers = []
  let firingIdx = -1
  let pulsingConnIdx = -1

  function clearRunTimers() {
    for (const id of runTimers) clearTimeout(id)
    runTimers = []
    firingIdx = -1
    pulsingConnIdx = -1
    if (runDagBtn) runDagBtn.textContent = 'RUN CHAIN DEMO'
  }

  function renderDag() {
    const chain = new Set(getUpstreamChainIndices(doc, selectedIdx))
    chain.add(selectedIdx)
    dagStage.innerHTML = ''

    nodes.forEach((node, idx) => {
      const req = doc.requests[idx]
      const timing = DAG_TIMINGS[idx] || { ms: 20 }
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'dag-node'
      if (idx === selectedIdx) btn.classList.add('is-selected')
      else if (chain.has(idx)) btn.classList.add('is-upstream')
      if (idx === firingIdx) btn.classList.add('is-firing')

      const caps = (node.produces || []).map((c) => `@set ${c}`).join(' · ')
      const uses = (node.consumes || []).map((v) => `{{${v}}}`).join(', ')

      const top = document.createElement('div')
      top.className = 'dag-node-top'
      const mSpan = document.createElement('span')
      mSpan.className = 'dag-method'
      mSpan.textContent = req.method
      const nSpan = document.createElement('span')
      nSpan.className = 'dag-name'
      nSpan.textContent = node.name || req.name
      const msSpan = document.createElement('span')
      msSpan.className = 'dag-ms'
      msSpan.textContent = `${timing.ms} MS`
      top.append(mSpan, nSpan, msSpan)

      const meta = document.createElement('div')
      meta.className = 'dag-meta'
      meta.textContent = [uses ? `Needs: ${uses}` : 'Entry node', caps || 'Final assertion'].join('  |  ')

      btn.append(top, meta)
      btn.addEventListener('click', () => {
        clearRunTimers()
        selectedIdx = idx
        renderDag()
      })
      dagStage.appendChild(btn)

      if (idx < nodes.length - 1) {
        const conn = document.createElement('div')
        conn.className = 'dag-connector'
        if (chain.has(idx) && chain.has(idx + 1)) conn.classList.add('is-lit')
        if (idx === pulsingConnIdx) conn.classList.add('is-pulsing')
        dagStage.appendChild(conn)
      }
    })

    const activeIndices = Array.from(chain).sort((a, b) => a - b)
    const totalMs = activeIndices.reduce((acc, i) => acc + (DAG_TIMINGS[i]?.ms || 18), 0)
    if (chainReadout) {
      chainReadout.textContent = `DEMO · ${activeIndices.length} STEP${activeIndices.length === 1 ? '' : 'S'} · ${totalMs} MS`
    }

    const focusTiming = DAG_TIMINGS[selectedIdx] || DAG_TIMINGS[0]
    wfEl.innerHTML = ''
    let offset = 0
    let phaseIdx = 0
    for (const [label, val] of Object.entries(focusTiming.phases)) {
      const pctLeft = (offset / focusTiming.ms) * 100
      offset += val

      const row = document.createElement('div')
      row.className = 'wf-row'
      const lbl = document.createElement('span')
      lbl.textContent = label
      const track = document.createElement('div')
      track.className = 'wf-track'

      const valSpan = document.createElement('span')
      if (val === 0) {
        const tick = document.createElement('span')
        tick.className = 'wf-zero-tick'
        tick.style.left = `${pctLeft.toFixed(1)}%`
        track.appendChild(tick)
        valSpan.className = 'wf-val wf-val--reused'
        valSpan.textContent = 'reused'
      } else {
        const pctWidth = Math.max(4, (val / focusTiming.ms) * 100)
        const fill = document.createElement('span')
        fill.className = 'wf-fill'
        fill.style.left = `${pctLeft.toFixed(1)}%`
        fill.style.width = `${pctWidth.toFixed(1)}%`
        fill.style.setProperty('--wf-delay', `${phaseIdx * 45}ms`)
        track.appendChild(fill)
        valSpan.className = 'wf-val'
        valSpan.textContent = `${val} ms`
      }
      phaseIdx++

      row.append(lbl, track, valSpan)
      wfEl.appendChild(row)
    }
  }

  if (runDagBtn) {
    runDagBtn.addEventListener('click', () => {
      clearRunTimers()
      if (prefersReducedMotion()) {
        selectedIdx = nodes.length - 1
        renderDag()
        showToast('Chain trace complete: 3 steps · 58 ms')
        return
      }
      runDagBtn.textContent = 'TRACING...'
      nodes.forEach((_, step) => {
        const t = setTimeout(() => {
          selectedIdx = step
          firingIdx = step
          pulsingConnIdx = step < nodes.length - 1 ? step : -1
          renderDag()
        }, step * 440)
        runTimers.push(t)
      })
      const finishT = setTimeout(() => {
        firingIdx = -1
        pulsingConnIdx = -1
        selectedIdx = nodes.length - 1
        renderDag()
        runDagBtn.textContent = 'RUN CHAIN DEMO'
        if (chainReadout) pulseElement(chainReadout)
      }, nodes.length * 440 + 280)
      runTimers.push(finishT)
    })
  }

  renderDag()
}

/* =========================================================================
   8. SECTION 4: LIVE SECRET-REDACTED AI AGENT HANDOFF (REAL buildAgentBrief)
   ========================================================================= */
function initSecurityLab() {
  const authEl = document.getElementById('sec-auth')
  const keyEl = document.getElementById('sec-apikey')
  const urlEl = document.getElementById('sec-url')
  const bodyEl = document.getElementById('sec-body')
  const outEl = document.getElementById('agent-brief-output')
  const auditEl = document.getElementById('redaction-audit-badge')
  const copyBtn = document.getElementById('btn-copy-brief')
  const goalBtns = document.querySelectorAll('[data-agent-goal]')
  const envBtns = document.querySelectorAll('[data-env]')
  const prodBanner = document.getElementById('prod-guard-banner')
  if (!authEl || !keyEl || !urlEl || !bodyEl || !outEl) return

  let activeGoal = 'debug'
  let activeEnv = 'dev'
  let latestBrief = ''
  let initialized = false

  function extractSensitiveTokens(authVal, keyVal, urlVal, bodyVal) {
    const tokens = new Set()
    const rawBearer = authVal.replace(/^(?:Bearer|Basic|Token)\s+/i, '').trim()
    if (rawBearer.length >= 6) tokens.add(rawBearer)
    if (keyVal.length >= 6) tokens.add(keyVal)

    const sensitiveKeyRe = /(?:api[_-]?key|token|secret|password|passwd|auth|signature|credential|private)/i
    try {
      const parsedUrl = new URL(urlVal)
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        if (sensitiveKeyRe.test(k) && v.trim().length >= 6) tokens.add(v.trim())
      }
    } catch {
      // ignore malformed URLs while user types
    }

    try {
      const parsedBody = JSON.parse(bodyVal)
      const walk = (node) => {
        if (!node || typeof node !== 'object') return
        if (Array.isArray(node)) {
          for (const item of node) walk(item)
          return
        }
        for (const [k, v] of Object.entries(node)) {
          if (typeof v === 'string' && sensitiveKeyRe.test(k) && v.trim().length >= 6) {
            tokens.add(v.trim())
          } else if (v && typeof v === 'object') {
            walk(v)
          }
        }
      }
      walk(parsedBody)
    } catch {
      // ignore incomplete JSON while user types
    }
    return Array.from(tokens)
  }

  function updateBrief() {
    const authVal = authEl.value.trim()
    const keyVal = keyEl.value.trim()
    const urlVal = urlEl.value.trim()
    const bodyVal = bodyEl.value

    const rawBearer = authVal.replace(/^(?:Bearer|Basic|Token)\s+/i, '').trim()
    const explicitSecrets = Array.from(new Set([rawBearer, keyVal].filter((s) => s.length >= 6)))
    const auditedTokens = extractSensitiveTokens(authVal, keyVal, urlVal, bodyVal)

    const entry = {
      id: 'hist_demo_1',
      name: 'Create Fulfillment Order',
      method: 'POST',
      url: urlVal,
      resolvedUrl: urlVal,
      requestHeaders: {
        Authorization: authVal,
        'X-Api-Key': keyVal,
        'Content-Type': 'application/json'
      },
      requestBody: '{"sku":"NX-18","qty":2}',
      envName: activeEnv,
      sourceFile: 'api/orders.http',
      requestIndex: 0,
      response: {
        status: 504,
        statusText: 'Gateway Timeout',
        contentType: 'application/json',
        timing: {
          dnsMs: 12,
          tcpMs: 18,
          tlsMs: 24,
          ttfbMs: 1140,
          downloadMs: 10,
          totalMs: 1204
        },
        sizeBytes: bodyVal.length,
        headers: {
          'content-type': 'application/json',
          'x-request-id': 'req_7741c09e'
        },
        body: bodyVal,
        timestamp: Date.now()
      }
    }

    latestBrief = buildAgentBrief(
      activeGoal,
      entry,
      'Focus on safe retry idempotency and verify zero secret exposure in logs.',
      explicitSecrets
    )
    outEl.innerHTML = highlightCodeHtml(latestBrief, 'brief')

    let leaked = 0
    for (const token of auditedTokens) {
      if (latestBrief.includes(token)) leaked++
    }
    const scrubbed = auditedTokens.length - leaked
    if (auditEl) {
      const redactedPreview = redactTextSecrets(authVal, explicitSecrets)
      auditEl.textContent = `${scrubbed} SECRET${scrubbed === 1 ? '' : 'S'} SCRUBBED · ${leaked} LEAKED`
      auditEl.title = `Authorization -> ${redactedPreview}`
      if (initialized) pulseElement(auditEl)
    }
  }

  goalBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      activeGoal = btn.dataset.agentGoal
      goalBtns.forEach((b) => b.classList.toggle('is-active', b === btn))
      updateBrief()
    })
  })

  envBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      activeEnv = btn.dataset.env
      envBtns.forEach((b) => b.classList.toggle('is-active', b === btn))
      if (prodBanner) {
        if (activeEnv === 'prod') prodBanner.removeAttribute('hidden')
        else prodBanner.setAttribute('hidden', '')
      }
      updateBrief()
    })
  })

  ;[authEl, keyEl, urlEl, bodyEl].forEach((el) => el.addEventListener('input', updateBrief))
  if (copyBtn) {
    copyBtn.addEventListener('click', () => copyText(latestBrief, 'redacted AI agent brief'))
  }
  updateBrief()
  initialized = true
}

/* =========================================================================
   9. SECTION 5: SCREENSHOT GALLERY FILTER & INSTANT WEBP <dialog> LIGHTBOX
   ========================================================================= */
function initGalleryAndLightbox() {
  const filterBtns = document.querySelectorAll('[data-shot-filter]')
  const frames = Array.from(document.querySelectorAll('.shot-frame'))
  const gallery = document.getElementById('screenshot-gallery')
  const dialog = document.getElementById('shot-lightbox')
  const dialogImg = document.getElementById('lightbox-img')
  const dialogCap = document.getElementById('lightbox-caption')
  const counterEl = document.getElementById('lightbox-counter')
  const prevBtn = document.getElementById('btn-lightbox-prev')
  const nextBtn = document.getElementById('btn-lightbox-next')
  const pairBtn = document.getElementById('btn-lightbox-pair')
  const closeBtn = document.getElementById('btn-close-lightbox')

  let currentIdx = 0

  function visibleIndices() {
    const vis = frames
      .map((f, i) => (!f.hasAttribute('hidden') ? i : -1))
      .filter((i) => i >= 0)
    return vis.length ? vis : frames.map((_, i) => i)
  }

  function showSlide(index) {
    const frame = frames[index]
    if (!frame || !dialogImg || !dialogCap) return
    currentIdx = index
    const trigger = frame.querySelector('.shot-trigger')
    const thumbImg = frame.querySelector('img')
    const preferredSrc =
      (thumbImg && thumbImg.currentSrc) ||
      trigger?.dataset.fullWebp ||
      trigger?.dataset.fullSrc ||
      ''
    const fallbackSrc = trigger?.dataset.fullSrc || ''

    dialogImg.onerror = () => {
      dialogImg.onerror = null
      if (fallbackSrc && dialogImg.getAttribute('src') !== fallbackSrc) {
        dialogImg.src = fallbackSrc
      }
    }
    dialogImg.src = preferredSrc
    dialogImg.alt = trigger?.dataset.caption || ''
    dialogCap.textContent = trigger?.dataset.caption || ''

    if (counterEl) {
      counterEl.textContent = `${index + 1} / ${frames.length}`
    }

    if (pairBtn) {
      const pairRaw = frame.dataset.pairIndex
      if (pairRaw !== undefined && frames[Number(pairRaw)]) {
        const pairMode = frames[Number(pairRaw)].dataset.shotMode
        pairBtn.hidden = false
        pairBtn.textContent = pairMode === 'light' ? 'VIEW LIGHT' : 'VIEW DARK'
        pairBtn.dataset.targetIndex = pairRaw
      } else {
        pairBtn.hidden = true
      }
    }
  }

  function stepSlide(delta) {
    const vis = visibleIndices()
    const pos = vis.indexOf(currentIdx)
    const nextPos = pos >= 0 ? (pos + delta + vis.length) % vis.length : 0
    showSlide(vis[nextPos])
  }

  let activeGalleryTransition = null

  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const filter = btn.dataset.shotFilter
      filterBtns.forEach((b) => b.classList.toggle('is-active', b === btn))
      const applyFilter = () => {
        frames.forEach((frame) => {
          const match = filter === 'all' || frame.dataset.shotMode === filter
          if (match) frame.removeAttribute('hidden')
          else frame.setAttribute('hidden', '')
        })
      }
      if (!prefersReducedMotion() && typeof document.startViewTransition === 'function' && gallery) {
        frames.forEach((frame, i) => {
          frame.style.viewTransitionName = `shot-card-${i}`
        })
        try {
          const vt = document.startViewTransition(applyFilter)
          activeGalleryTransition = vt
          vt.updateCallbackDone?.catch(() => {})
          vt.ready?.catch(() => {})
          vt.finished?.catch(() => {}).finally(() => {
            if (activeGalleryTransition === vt) {
              frames.forEach((frame) => {
                frame.style.viewTransitionName = ''
              })
            }
          })
        } catch {
          frames.forEach((frame) => {
            frame.style.viewTransitionName = ''
          })
          applyFilter()
        }
      } else {
        applyFilter()
      }
    })
  })

  frames.forEach((frame, idx) => {
    const trigger = frame.querySelector('.shot-trigger')
    if (!trigger) return
    trigger.addEventListener('click', () => {
      if (!dialog) return
      showSlide(idx)
      dialog.showModal()
    })
  })

  prevBtn?.addEventListener('click', () => stepSlide(-1))
  nextBtn?.addEventListener('click', () => stepSlide(1))
  pairBtn?.addEventListener('click', () => {
    const target = Number(pairBtn.dataset.targetIndex)
    if (Number.isInteger(target) && frames[target]) showSlide(target)
  })
  closeBtn?.addEventListener('click', () => dialog?.close())

  if (dialog) {
    dialog.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        stepSlide(-1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        stepSlide(1)
      }
    })
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog || (e.clientX === 0 && e.clientY === 0)) return
      const rect = dialog.getBoundingClientRect()
      const outside =
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      if (outside) dialog.close()
    })
  }
}

/* =========================================================================
   10. E2E DARK <-> DAYLIGHT THEME TOGGLE (CIRCULAR VIEW TRANSITION + SYNC)
   ========================================================================= */
function initThemeToggle() {
  const btns = Array.from(document.querySelectorAll('.js-theme-toggle'))
  if (!btns.length) return
  const meta = document.querySelector('meta[name="color-scheme"]')

  function applyTheme(theme) {
    const isDaylight = theme === 'daylight'
    if (isDaylight) {
      document.documentElement.dataset.theme = 'daylight'
      if (meta) meta.setAttribute('content', 'light')
    } else {
      delete document.documentElement.dataset.theme
      if (meta) meta.setAttribute('content', 'dark')
    }

    btns.forEach((btn) => {
      const isCompact = btn.closest('.sticky-telemetry-bar') !== null
      btn.textContent = isDaylight
        ? (isCompact ? 'DARK' : 'BLACKENED STEEL')
        : (isCompact ? 'DAYLIGHT' : 'DAYLIGHT THEME')
      btn.setAttribute('aria-pressed', isDaylight ? 'true' : 'false')
    })

    if (typeof window.__redrawHeroScope === 'function') {
      window.__redrawHeroScope()
    }
  }

  applyTheme(document.documentElement.dataset.theme === 'daylight' ? 'daylight' : 'dark')

  let activeThemeTransition = null

  function switchTheme(next, originBtn) {
    const commit = () => {
      applyTheme(next)
      try {
        localStorage.setItem('api-studio-theme', next)
      } catch {
        // ignore private storage restrictions
      }
    }

    if (prefersReducedMotion() || typeof document.startViewTransition !== 'function' || !originBtn) {
      commit()
      return
    }

    const rect = originBtn.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const maxR = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    )
    document.documentElement.style.setProperty('--theme-x', `${Math.round(x)}px`)
    document.documentElement.style.setProperty('--theme-y', `${Math.round(y)}px`)
    document.documentElement.style.setProperty('--theme-r', `${Math.ceil(maxR)}px`)
    document.documentElement.classList.add('is-theme-transitioning')

    try {
      const vt = document.startViewTransition(commit)
      activeThemeTransition = vt
      vt.updateCallbackDone?.catch(() => {})
      vt.ready?.catch(() => {})
      vt.finished?.catch(() => {}).finally(() => {
        if (activeThemeTransition === vt) {
          document.documentElement.classList.remove('is-theme-transitioning')
        }
      })
    } catch {
      document.documentElement.classList.remove('is-theme-transitioning')
      commit()
    }
  }

  const lightPlate = document.querySelector('.nixie-plate-img--light')
  const warmLightPlate = () => {
    if (lightPlate && lightPlate.loading !== 'eager') {
      lightPlate.loading = 'eager'
    }
  }

  btns.forEach((btn) => {
    btn.addEventListener('pointerenter', warmLightPlate, { passive: true })
    btn.addEventListener('focus', warmLightPlate)
    btn.addEventListener('click', () => {
      warmLightPlate()
      const next = document.documentElement.dataset.theme === 'daylight' ? 'dark' : 'daylight'
      switchTheme(next, btn)
    })
  })

  window.addEventListener('storage', (e) => {
    if (e.key === 'api-studio-theme') {
      applyTheme(e.newValue === 'daylight' ? 'daylight' : 'dark')
    }
  })
}

/* =========================================================================
   BOOT ALL INTERACTIVE STUDIOS
   ========================================================================= */
initHeroControls()
initStickyTelemetryBar()
initLabTabs()
initMergeLab()
initCodegenLab()
initProtoLab()
initInspectLab()
initProtocolsAndDag()
initSecurityLab()
initGalleryAndLightbox()
initThemeToggle()
