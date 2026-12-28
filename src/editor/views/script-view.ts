import { createIcon } from '../../shared/icons'
import { showToast } from '../../shared/styles'
import type { HttpRequestBlock, ScriptRunResult } from '../../shared/types'
import { copyWithFeedback, nextUid, plural } from '../../shared/ui-components'

export interface ScriptEditorOptions {
  locked?: boolean
}

export interface ScriptPatch {
  preScript?: string
  postScript?: string
}

/**
 * Collapsible Pre/Post Script editor section (`# @pre-script` / `# @post-script`)
 * with explicit opt-in security gate banner when `allowScripts !== true`.
 */
export function renderScriptEditorSection(
  req: HttpRequestBlock,
  allowScripts: boolean,
  onChange: (patch: ScriptPatch, coalesceMs?: number) => void,
  opts?: ScriptEditorOptions
): HTMLElement {
  const locked = Boolean(opts?.locked)
  const hasPre = Boolean(req.preScript?.trim())
  const hasPost = Boolean(req.postScript?.trim())
  const hasAny = hasPre || hasPost

  const details = document.createElement('details')
  details.className = 'section-disclosure'
  details.open = hasAny

  const summary = document.createElement('summary')
  const chev = createIcon(details.open ? 'chevronDown' : 'chevronRight', 13)
  const titleSpan = document.createElement('span')
  titleSpan.className = 'grow'
  titleSpan.textContent = 'Pre / Post Scripts'

  const statusBadge = document.createElement('span')
  const syncStatusBadge = (preVal: string, postVal: string) => {
    const p = Boolean(preVal.trim())
    const q = Boolean(postVal.trim())
    if (!allowScripts) {
      statusBadge.className = p || q ? 'badge st-4xx' : 'badge m-HEAD'
      statusBadge.textContent = p || q ? 'Gated (Off)' : 'Disabled'
    } else if (p && q) {
      statusBadge.className = 'badge st-2xx'
      statusBadge.textContent = 'Pre + Post'
    } else if (p) {
      statusBadge.className = 'badge st-2xx'
      statusBadge.textContent = 'Pre'
    } else if (q) {
      statusBadge.className = 'badge st-2xx'
      statusBadge.textContent = 'Post'
    } else {
      statusBadge.className = 'badge m-HEAD'
      statusBadge.textContent = 'Optional'
    }
  }
  syncStatusBadge(req.preScript || '', req.postScript || '')

  summary.append(chev, createIcon('terminal', 13), titleSpan, statusBadge)
  details.addEventListener('toggle', () => {
    const nextIcon = createIcon(details.open ? 'chevronDown' : 'chevronRight', 13)
    if (summary.firstElementChild) summary.replaceChild(nextIcon, summary.firstElementChild)
  })

  const body = document.createElement('div')
  body.className = 'section-body'

  if (!allowScripts) {
    const gate = document.createElement('div')
    gate.className = 'field-warn'
    gate.setAttribute('role', 'status')
    gate.append(createIcon('shield', 14))
    const gateTxt = document.createElement('span')
    gateTxt.textContent =
      'Workspace scripts disabled — enable allowScripts in API Studio plugin settings to run # @pre-script / # @post-script.'
    gate.append(gateTxt)
    body.append(gate)
  }

  // Compact API hint strip
  const apiRow = document.createElement('div')
  apiRow.className = 'row wrap'
  apiRow.style.fontSize = '0.75rem'
  const apiLbl = document.createElement('span')
  apiLbl.className = 'muted'
  apiLbl.textContent = 'Sandbox API (1500 ms):'
  apiRow.append(apiLbl)
  for (const sym of ['req', 'res', 'env.get/set', 'assert', 'crypto', 'console.log']) {
    const chip = document.createElement('code')
    chip.className = 'kbd-chip'
    chip.textContent = sym
    apiRow.append(chip)
  }
  body.append(apiRow)

  // Quick-insert preset chips above pre/post script editors
  const presetRow = document.createElement('div')
  presetRow.className = 'preset-chips'
  presetRow.setAttribute('aria-label', 'Quick script presets')

  const scriptPresets: Array<{
    label: string
    target: 'pre' | 'post'
    code: string
    title: string
  }> = [
    {
      label: '+ Assert 200',
      target: 'post',
      title: 'Insert HTTP 200 status assertion into post-response script',
      code: "assert.equal(res.status, 200, 'Expected HTTP 200');"
    },
    {
      label: '+ Capture JSON id',
      target: 'post',
      title: 'Extract JSON id into {{capturedId}} environment variable',
      code: "{\n  const body = res.json();\n  const id = body?.id ?? body?.data?.id;\n  if (id != null) env.set('capturedId', String(id));\n}"
    },
    {
      label: '+ Latency < 300ms',
      target: 'post',
      title: 'Assert total response latency stays under 300 ms',
      code: "assert((res.timing?.totalMs ?? 0) < 300, 'Expected latency < 300ms');"
    },
    {
      label: '+ Verify Header',
      target: 'post',
      title: 'Assert response Content-Type includes application/json',
      code: "assert(String(res.headers['content-type'] || '').includes('application/json'), 'Expected JSON content-type');"
    },
    {
      label: '+ HMAC Signature',
      target: 'pre',
      title: 'Sign outbound request with HMAC-SHA256 in pre-request script',
      code: "{\n  const ts = String(Date.now());\n  req.headers['X-Timestamp'] = ts;\n  req.headers['X-Signature'] = crypto.hmacSha256(env.get('API_SECRET') || 'secret', ts + ':' + req.url);\n}"
    }
  ]

  // Pre-request script editor
  const preId = nextUid('pre-script')
  const preHead = document.createElement('div')
  preHead.className = 'row wrap'
  const preLbl = document.createElement('label')
  preLbl.htmlFor = preId
  preLbl.className = 'field-label grow'
  preLbl.style.margin = '0'
  preLbl.textContent = 'Pre-request script (# @pre-script)'

  const preSnippetBtn = document.createElement('button')
  preSnippetBtn.type = 'button'
  preSnippetBtn.className = 'sm ghost'
  preSnippetBtn.textContent = '+ Nonce Header'
  preSnippetBtn.disabled = locked
  preHead.append(preLbl, preSnippetBtn)

  const preTa = document.createElement('textarea')
  preTa.id = preId
  preTa.className = 'code'
  preTa.rows = 4
  preTa.value = req.preScript || ''
  preTa.disabled = locked
  preTa.placeholder =
    "// Runs before sending\nreq.headers['X-Request-Id'] = crypto.randomUUID();\nconsole.log('Sending to', req.url);"
  preTa.addEventListener('input', () => {
    syncStatusBadge(preTa.value, postTa.value)
    onChange({ preScript: preTa.value, postScript: postTa.value }, 450)
  })
  preSnippetBtn.addEventListener('click', () => {
    if (locked) return
    const snippet =
      "{\n  const ts = String(Date.now());\n  req.headers['X-Timestamp'] = ts;\n  req.headers['X-Request-Id'] = crypto.randomUUID();\n}"
    preTa.value = preTa.value.trim() ? `${preTa.value.trimEnd()}\n${snippet}` : snippet
    syncStatusBadge(preTa.value, postTa.value)
    onChange({ preScript: preTa.value, postScript: postTa.value }, 0)
    preTa.focus()
  })

  // Post-response script editor
  const postId = nextUid('post-script')
  const postHead = document.createElement('div')
  postHead.className = 'row wrap'
  const postLbl = document.createElement('label')
  postLbl.htmlFor = postId
  postLbl.className = 'field-label grow'
  postLbl.style.margin = '0'
  postLbl.textContent = 'Post-response script (# @post-script)'

  const postSnippetBtn = document.createElement('button')
  postSnippetBtn.type = 'button'
  postSnippetBtn.className = 'sm ghost'
  postSnippetBtn.textContent = '+ Assert & Capture'
  postSnippetBtn.disabled = locked
  postHead.append(postLbl, postSnippetBtn)

  const postTa = document.createElement('textarea')
  postTa.id = postId
  postTa.className = 'code'
  postTa.rows = 4
  postTa.value = req.postScript || ''
  postTa.disabled = locked
  postTa.placeholder =
    "// Runs after receiving response\nassert.equal(res.status, 200, 'Expected 200 OK');\nif (res.json()?.id) env.set('lastId', String(res.json().id));"
  postTa.addEventListener('input', () => {
    syncStatusBadge(preTa.value, postTa.value)
    onChange({ preScript: preTa.value, postScript: postTa.value }, 450)
  })
  postSnippetBtn.addEventListener('click', () => {
    if (locked) return
    const snippet =
      "assert.equal(res.status, 200, 'Expected HTTP 200');\nconsole.log('Latency:', res.timing.totalMs, 'ms');"
    postTa.value = postTa.value.trim() ? `${postTa.value.trimEnd()}\n${snippet}` : snippet
    syncStatusBadge(preTa.value, postTa.value)
    onChange({ preScript: preTa.value, postScript: postTa.value }, 0)
    postTa.focus()
  })

  for (const preset of scriptPresets) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'sm ghost'
    chip.textContent = preset.label
    chip.title = preset.title
    chip.disabled = locked
    chip.addEventListener('click', () => {
      if (locked) return
      const ta = preset.target === 'pre' ? preTa : postTa
      ta.value = ta.value.trim() ? `${ta.value.trimEnd()}\n${preset.code}` : preset.code
      syncStatusBadge(preTa.value, postTa.value)
      onChange({ preScript: preTa.value, postScript: postTa.value }, 0)
      ta.focus()
      showToast(
        `Inserted "${preset.label.replace(/^\+\s*/, '')}" into ${preset.target === 'pre' ? '# @pre-script' : '# @post-script'}`,
        'ok'
      )
    })
    presetRow.append(chip)
  }

  body.append(presetRow, preHead, preTa, postHead, postTa)
  details.append(summary, body)
  return details
}

/**
 * Redacted Script Console output panel for the Response -> Tests tab.
 */
export function renderScriptConsoleSection(
  scriptResult: ScriptRunResult | undefined,
  mutatedVarsCount?: number
): HTMLElement | null {
  if (!scriptResult) return null

  const card = document.createElement('div')
  card.className = 'card stack-sm'

  const head = document.createElement('div')
  head.className = 'row wrap'
  head.append(createIcon('terminal', 14))

  const title = document.createElement('strong')
  title.className = 'grow'
  title.style.fontSize = '0.78rem'
  title.textContent = 'Script Console'

  const hasError = Boolean(scriptResult.preError || scriptResult.postError)
  const stBadge = document.createElement('span')
  stBadge.className = `badge ${
    scriptResult.skipped ? 'st-4xx' : hasError ? 'st-5xx' : 'st-2xx'
  }`
  stBadge.append(
    createIcon(
      scriptResult.skipped ? 'alertTriangle' : hasError ? 'xCircle' : 'checkCircle',
      11
    )
  )
  const stTxt = document.createElement('span')
  stTxt.textContent = scriptResult.skipped ? 'Skipped' : hasError ? 'Error' : 'OK'
  stBadge.append(stTxt)
  head.append(title, stBadge)

  const totalDur = (scriptResult.preDurationMs ?? 0) + (scriptResult.postDurationMs ?? 0)
  if (scriptResult.preDurationMs !== undefined || scriptResult.postDurationMs !== undefined) {
    const durBadge = document.createElement('span')
    durBadge.className = 'badge m-HEAD'
    durBadge.textContent = `${totalDur} ms`
    head.append(durBadge)
  }

  if (mutatedVarsCount && mutatedVarsCount > 0) {
    const varsBadge = document.createElement('span')
    varsBadge.className = 'badge m-PUT'
    varsBadge.textContent = plural(mutatedVarsCount, 'var updated', 'vars updated')
    head.append(varsBadge)
  }

  const logs = Array.isArray(scriptResult.logs) ? scriptResult.logs : []
  if (logs.length > 0) {
    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'sm ghost'
    copyBtn.append(createIcon('copy', 12))
    const cpTxt = document.createElement('span')
    cpTxt.textContent = 'Copy Logs'
    copyBtn.append(cpTxt)
    copyBtn.addEventListener('click', () => {
      const text = logs
        .map((l) => `[${l?.phase || 'post'}:${l?.level || 'log'}] ${l?.message ?? ''}`)
        .join('\n')
      void copyWithFeedback(copyBtn, text, 'Redacted script console logs copied')
    })
    head.append(copyBtn)
  }
  card.append(head)

  if (scriptResult.skipped) {
    const skipWarn = document.createElement('div')
    skipWarn.className = 'field-warn'
    skipWarn.setAttribute('role', 'status')
    skipWarn.append(createIcon('shield', 14))
    const skipTxt = document.createElement('span')
    skipTxt.textContent =
      scriptResult.skippedReason ||
      'Pre/post scripts were skipped because allowScripts is disabled in API Studio settings.'
    skipWarn.append(skipTxt)
    card.append(skipWarn)
  }

  if (scriptResult.preError) {
    const err = document.createElement('div')
    err.className = 'field-error'
    err.setAttribute('role', 'alert')
    err.append(createIcon('xCircle', 14))
    const txt = document.createElement('span')
    txt.className = 'mono'
    txt.textContent = `Pre-script error: ${scriptResult.preError}`
    err.append(txt)
    card.append(err)
  }

  if (scriptResult.postError) {
    const err = document.createElement('div')
    err.className = 'field-error'
    err.setAttribute('role', 'alert')
    err.append(createIcon('xCircle', 14))
    const txt = document.createElement('span')
    txt.className = 'mono'
    txt.textContent = `Post-script error: ${scriptResult.postError}`
    err.append(txt)
    card.append(err)
  }

  if (logs.length > 0) {
    const consoleEl = document.createElement('div')
    consoleEl.className = 'script-console'
    const frag = document.createDocumentFragment()

    logs.forEach((entry, idx) => {
      const level = entry?.level || 'log'
      const phase = entry?.phase || 'post'
      const line = document.createElement('div')
      line.className = `script-log-line${
        level === 'error'
          ? ' is-error'
          : level === 'warn'
            ? ' is-warn'
            : ''
      }${idx >= 40 ? ' cv-row' : ''}`

      const phaseBadge = document.createElement('span')
      phaseBadge.className = `badge ${
        level === 'error'
          ? 'st-5xx'
          : level === 'warn'
            ? 'st-4xx'
            : phase === 'pre'
              ? 'm-PUT'
              : 'm-GET'
      }`
      phaseBadge.textContent =
        level === 'log' || level === 'info'
          ? phase.toUpperCase()
          : `${phase.toUpperCase()}:${level.toUpperCase()}`

      const timeEl = document.createElement('span')
      timeEl.className = 'script-log-time'
      timeEl.textContent = new Date(entry?.timestamp || 0).toLocaleTimeString()

      const msgEl = document.createElement('span')
      msgEl.className = 'grow'
      msgEl.textContent = String(entry?.message ?? '')

      line.append(phaseBadge, timeEl, msgEl)
      frag.append(line)
    })

    consoleEl.append(frag)
    card.append(consoleEl)
  } else if (!scriptResult.skipped && !hasError) {
    const empty = document.createElement('span')
    empty.className = 'muted'
    empty.style.fontSize = '0.75rem'
    empty.textContent = 'Scripts ran cleanly with no console output.'
    card.append(empty)
  }

  return card
}
