import { diffLines, tryFormatJson } from './diff'
import { explainHttpStatus } from './graphics'
import { type IconName, createIcon } from './icons'
import { copyText, formatTimeAgo, showToast, statusClass } from './styles'
import type {
  AgentHandoffGoal,
  ContractReport,
  GoldenSnapshot,
  HistoryEntry,
  HttpResponseRecord,
  TimingBreakdown
} from './types'

let uidCounter = 0
export function nextUid(prefix: string): string {
  uidCounter += 1
  return `${prefix}-${uidCounter}`
}

export function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : pluralForm || `${singular}s`}`
}

export function truncateCodePoints(str: string, maxChars: number): string {
  const safe = typeof str === 'string' ? str : String(str ?? '')
  const chars = [...safe]
  if (chars.length <= maxChars) return safe
  return `${chars.slice(0, maxChars).join('')}…`
}

const KNOWN_HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

export function methodBadgeClass(method: string): string {
  const m = (typeof method === 'string' ? method : String(method || 'GET')).toUpperCase()
  return KNOWN_HTTP_METHODS.has(m) ? `m-${m}` : 'm-HEAD'
}

export function parseHeaderLines(raw?: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw) return out
  for (const line of raw.split(/\r?\n/)) {
    const sep = line.indexOf(':')
    if (sep > 0) {
      const k = line.slice(0, sep).trim()
      if (k) out[k] = line.slice(sep + 1).trim()
    }
  }
  return out
}

export function debounce<T extends (...args: never[]) => void>(fn: T, waitMs: number): T {
  let timer: number | null = null
  return ((...args: Parameters<T>) => {
    if (timer !== null) window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      timer = null
      fn(...args)
    }, waitMs)
  }) as T
}

/**
 * Feature-detects native Invoker Commands API (`commandfor` / `command`) on HTMLButtonElement.prototype.
 */
export function supportsInvokerCommands(): boolean {
  return (
    typeof HTMLButtonElement !== 'undefined' &&
    'commandForElement' in HTMLButtonElement.prototype
  )
}

/**
 * Wires a button to close a `<dialog>` declaratively using Invoker Commands (`commandfor`/`command="close"`),
 * attaching a click listener fallback only when native Invoker Commands are unsupported.
 */
export function wireDeclarativeDialogClose(
  btn: HTMLButtonElement,
  dlg: HTMLDialogElement
): void {
  if (!dlg.id) dlg.id = nextUid('dlg')
  btn.type = 'button'
  btn.setAttribute('commandfor', dlg.id)
  btn.setAttribute('command', 'close')
  if (!supportsInvokerCommands()) {
    btn.addEventListener('click', () => {
      if (dlg.open) dlg.close()
    })
  }
}

/**
 * Wires Modern Web Guidance light-dismiss fallback for `<dialog closedby="any">`:
 * - Resets `dlg.returnValue = ''` on close.
 * - Only attaches backdrop fallback when native `HTMLDialogElement.prototype.closedBy`
 *   is unsupported, requiring BOTH `pointerdown` and `pointerup` outside the dialog's
 *   bounding rect so dragging text selection onto the backdrop never dismisses the modal.
 */
export function wireDialogLightDismissFallback(dlg: HTMLDialogElement): void {
  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
  })
  if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
    return
  }
  const isOutside = (e: PointerEvent): boolean => {
    const rect = dlg.getBoundingClientRect()
    return (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    )
  }
  let pressedOutside = false
  dlg.addEventListener('pointerdown', (e) => {
    pressedOutside = e.target === dlg && isOutside(e)
  })
  dlg.addEventListener('pointerup', (e) => {
    const shouldClose = pressedOutside && e.target === dlg && isOutside(e)
    pressedOutside = false
    if (shouldClose && dlg.open) {
      dlg.close('dismiss')
    }
  })
}

export function humanizeAgent(agent?: string): string {
  const map: Record<string, string> = {
    claude: 'Claude Code',
    codex: 'Codex',
    gemini: 'Gemini CLI',
    antigravity: 'Antigravity',
    opencode: 'OpenCode'
  }
  return (agent && map[agent.toLowerCase()]) || agent || 'Coding Agent'
}

export function humanizeGoal(goal: AgentHandoffGoal): string {
  const map: Record<AgentHandoffGoal, string> = {
    debug: 'Debug',
    types: 'Generate Types',
    tests: 'Write Tests',
    explain: 'Explain',
    contract: 'Fix Contract',
    perf: 'Optimize Latency'
  }
  return map[goal] || goal
}

export function humanizeContractKind(kind: string): string {
  const map: Record<string, string> = {
    removed: 'Removed',
    'type-changed': 'Type changed',
    'status-changed': 'Status changed',
    added: 'Added'
  }
  return map[kind] || kind
}

export function isCancelledResponse(r: Pick<HttpResponseRecord, 'status' | 'statusText' | 'error'>): boolean {
  if (r.status !== 0) return false
  const text = `${r.statusText || ''} ${r.error || ''}`.toLowerCase()
  return text.includes('cancel') || text.includes('abort')
}

export function formatStatusBadge(r: Pick<HttpResponseRecord, 'status' | 'statusText' | 'error'>): {
  label: string
  className: string
} {
  if (r.status === 0) {
    if (isCancelledResponse(r)) {
      return { label: 'Cancelled', className: 'm-HEAD' }
    }
    return { label: 'Network Error', className: 'st-err' }
  }
  return {
    label: `${r.status}${r.statusText ? ` ${r.statusText}` : ''}`,
    className: statusClass(r.status)
  }
}

export function detectGraphqlErrors(body: string): string[] {
  if (!body || !body.trim().startsWith('{')) return []
  try {
    const parsed = JSON.parse(body) as { errors?: unknown }
    if (!Array.isArray(parsed?.errors) || parsed.errors.length === 0) return []
    return parsed.errors.map((e) => {
      if (e && typeof e === 'object' && 'message' in e && typeof (e as { message?: unknown }).message === 'string') {
        return (e as { message: string }).message
      }
      return String(e)
    })
  } catch {
    return []
  }
}

export function createIconButton(opts: {
  icon: IconName
  label: string
  title?: string
  className?: string
  disabled?: boolean
  size?: number
  onClick?: (e: MouseEvent) => void
}): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = opts.className || 'ghost icon-btn'
  btn.setAttribute('aria-label', opts.label)
  btn.title = opts.title || opts.label
  if (opts.disabled) btn.disabled = true
  btn.append(createIcon(opts.icon, opts.size ?? 14))
  if (opts.onClick) btn.addEventListener('click', opts.onClick)
  return btn
}

export function createCheckboxHitbox(
  cb: HTMLInputElement,
  ariaLabel: string
): HTMLLabelElement {
  cb.setAttribute('aria-label', ariaLabel)
  const wrap = document.createElement('label')
  wrap.className = 'cb-hit'
  wrap.title = ariaLabel
  wrap.append(cb)
  return wrap
}

export function createPasswordInput(opts: {
  value: string
  placeholder: string
  ariaLabel: string
  id?: string
  disabled?: boolean
  onInput: (val: string) => void
}): { root: HTMLDivElement; input: HTMLInputElement } {
  const root = document.createElement('div')
  root.className = 'row'
  const input = document.createElement('input')
  input.type = 'password'
  input.className = 'mono grow'
  input.value = opts.value
  input.placeholder = opts.placeholder
  input.setAttribute('aria-label', opts.ariaLabel)
  if (opts.id) input.id = opts.id
  input.disabled = Boolean(opts.disabled)
  input.addEventListener('input', () => opts.onInput(input.value))

  let revealed = false
  const toggleBtn = document.createElement('button')
  toggleBtn.type = 'button'
  toggleBtn.className = 'ghost icon-btn'
  toggleBtn.setAttribute('aria-label', `Show ${opts.ariaLabel}`)
  toggleBtn.setAttribute('aria-pressed', 'false')
  toggleBtn.title = `Show ${opts.ariaLabel}`
  toggleBtn.disabled = Boolean(opts.disabled)
  toggleBtn.append(createIcon('eye', 14))
  toggleBtn.addEventListener('click', () => {
    revealed = !revealed
    input.type = revealed ? 'text' : 'password'
    toggleBtn.setAttribute('aria-pressed', String(revealed))
    toggleBtn.setAttribute('aria-label', `${revealed ? 'Hide' : 'Show'} ${opts.ariaLabel}`)
    toggleBtn.title = `${revealed ? 'Hide' : 'Show'} ${opts.ariaLabel}`
    toggleBtn.textContent = ''
    toggleBtn.append(createIcon(revealed ? 'eyeOff' : 'eye', 14))
  })
  root.append(input, toggleBtn)
  return { root, input }
}

/**
 * Native modal confirmation dialog (Modern Web Guidance compliant: autofocus safe Cancel,
 * Esc dismiss, returnValue reset, browser-managed focus restoration).
 */
export function confirmActionDialog(opts: {
  title: string
  message: string
  confirmLabel: string
  danger?: boolean
}): Promise<boolean> {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog')
    const titleId = nextUid('confirm-title')
    dlg.setAttribute('aria-labelledby', titleId)

    const form = document.createElement('form')
    form.method = 'dialog'
    form.className = 'dialog-body'

    const h1 = document.createElement('h1')
    h1.id = titleId
    h1.className = 'dialog-title'
    h1.textContent = opts.title

    const p = document.createElement('p')
    p.className = 'dialog-hint'
    p.textContent = opts.message

    const actions = document.createElement('div')
    actions.className = 'row'
    actions.style.justifyContent = 'flex-end'

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'submit'
    cancelBtn.value = 'cancel'
    cancelBtn.textContent = 'Cancel'
    cancelBtn.autofocus = true

    const okBtn = document.createElement('button')
    okBtn.type = 'submit'
    okBtn.value = 'confirm'
    okBtn.className = opts.danger ? 'danger-solid' : 'primary'
    okBtn.textContent = opts.confirmLabel

    actions.append(cancelBtn, okBtn)
    form.append(h1, p, actions)
    dlg.append(form)
    document.body.append(dlg)

    dlg.addEventListener('close', () => {
      const accepted = dlg.returnValue === 'confirm'
      dlg.returnValue = ''
      dlg.remove()
      resolve(accepted)
    })
    dlg.showModal()
  })
}

export interface PopupMenuItem {
  kind?: 'item' | 'separator'
  label?: string
  hint?: string
  icon?: IconName
  danger?: boolean
  disabled?: boolean
  onSelect?: () => void
}

/**
 * Accessible popup menu using Popover API + CSS Anchor Positioning (with viewport-clamped
 * JS coordinate fallback when position-area is unsupported) and full keyboard navigation.
 */
export function createPopupMenu(opts: {
  triggerLabel?: string
  triggerIcon?: IconName
  triggerTrailingIcon?: IconName
  triggerAriaLabel: string
  triggerClass?: string
  triggerTitle?: string
  disabled?: boolean
  items: PopupMenuItem[]
}): { wrap: HTMLSpanElement; trigger: HTMLButtonElement; menu: HTMLDivElement } {
  const wrap = document.createElement('span')
  wrap.style.display = 'inline-flex'
  wrap.style.position = 'relative'

  const menuId = nextUid('pop-menu')
  const triggerId = nextUid('pop-trig')

  const trigger = document.createElement('button')
  trigger.id = triggerId
  trigger.type = 'button'
  trigger.className = opts.triggerClass || 'sm'
  trigger.setAttribute('aria-haspopup', 'menu')
  trigger.setAttribute('aria-expanded', 'false')
  trigger.setAttribute('aria-label', opts.triggerAriaLabel)
  if (opts.triggerTitle) trigger.title = opts.triggerTitle
  if (opts.disabled) trigger.disabled = true

  if (opts.triggerIcon) trigger.append(createIcon(opts.triggerIcon, 14))
  if (opts.triggerLabel) {
    const lbl = document.createElement('span')
    lbl.textContent = opts.triggerLabel
    trigger.append(lbl)
  }
  if (opts.triggerTrailingIcon) trigger.append(createIcon(opts.triggerTrailingIcon, 12))

  const supportsPopover = Object.hasOwn(HTMLElement.prototype, 'popover')
  const menu = document.createElement('div')
  menu.id = menuId
  menu.className = 'popover-menu'
  if (supportsPopover) {
    menu.setAttribute('popover', 'auto')
  } else {
    menu.hidden = true
  }

  const list = document.createElement('div')
  list.className = 'popover-menu-list'
  list.setAttribute('focusgroup', 'menu nomemory')
  list.setAttribute('aria-labelledby', triggerId)
  const hasNativeFocusgroup = 'focusGroup' in HTMLElement.prototype
  if (!hasNativeFocusgroup) list.setAttribute('role', 'menu')

  const buttons: HTMLButtonElement[] = []
  for (const item of opts.items) {
    if (item.kind === 'separator') {
      const hr = document.createElement('hr')
      hr.setAttribute('aria-hidden', 'true')
      list.append(hr)
      continue
    }
    const b = document.createElement('button')
    b.type = 'button'
    if (!hasNativeFocusgroup) b.setAttribute('role', 'menuitem')
    if (item.danger) b.classList.add('menu-danger')
    if (item.disabled) b.disabled = true
    if (item.icon) b.append(createIcon(item.icon, 14))
    const txt = document.createElement('span')
    txt.textContent = item.label || ''
    b.append(txt)
    if (item.hint) {
      const h = document.createElement('span')
      h.className = 'hint'
      h.setAttribute('aria-hidden', 'true')
      h.textContent = item.hint
      b.append(h)
    }
    b.addEventListener('click', () => {
      hideMenu()
      trigger.focus({ preventScroll: true })
      item.onSelect?.()
    })
    buttons.push(b)
    list.append(b)
  }
  menu.append(list)

  const useNativeInvoker = supportsPopover && supportsInvokerCommands()
  const supportsAnchor =
    typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area', 'block-end')

  if (useNativeInvoker) {
    trigger.setAttribute('commandfor', menuId)
    trigger.setAttribute('command', 'toggle-popover')
  }

  let keyboardOpen = false
  let programmaticOpen = false
  let pointerPressed = false
  let outsideFocusListener: ((ev: FocusEvent) => void) | null = null

  const detachOutsideFocus = () => {
    if (outsideFocusListener) {
      document.removeEventListener('focusin', outsideFocusListener)
      outsideFocusListener = null
    }
  }

  const attachOutsideFocus = () => {
    if (outsideFocusListener) return
    outsideFocusListener = (ev: FocusEvent) => {
      if (!menu.isConnected) {
        detachOutsideFocus()
        return
      }
      const target = ev.target as Node | null
      if (target && !menu.contains(target) && target !== trigger && !trigger.contains(target)) {
        hideMenu()
      }
    }
    document.addEventListener('focusin', outsideFocusListener)
  }

  const positionFallback = () => {
    if (supportsAnchor) return
    const rect = trigger.getBoundingClientRect()
    const menuW = Math.max(menu.offsetWidth || 190, 180)
    const menuH = Math.max(menu.offsetHeight || 140, 80)
    let left = rect.right - menuW
    if (left < 8) left = Math.max(8, rect.left)
    if (left + menuW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - menuW - 8)
    let top = rect.bottom + 4
    if (top + menuH > window.innerHeight - 8 && rect.top - menuH - 4 >= 8) {
      top = rect.top - menuH - 4
    }
    menu.style.position = 'fixed'
    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${Math.round(top)}px`
  }

  const isMenuOpen = (): boolean => {
    if (supportsPopover) {
      try {
        return menu.matches(':popover-open')
      } catch {
        return !menu.hidden
      }
    }
    return !menu.hidden
  }

  const showMenu = (fromKeyboard: boolean) => {
    keyboardOpen = fromKeyboard
    if (useNativeInvoker) {
      if (!isMenuOpen()) {
        programmaticOpen = fromKeyboard
        trigger.click()
      }
      return
    }
    if (supportsPopover) {
      try {
        ;(menu as HTMLElement & { showPopover: (o?: { source?: Element }) => void }).showPopover({
          source: trigger
        })
      } catch {
        ;(menu as HTMLElement & { showPopover: () => void }).showPopover()
      }
      positionFallback()
    } else {
      menu.hidden = false
      positionFallback()
      trigger.setAttribute('aria-expanded', 'true')
      attachOutsideFocus()
      if (fromKeyboard) {
        const first = buttons.find((b) => !b.disabled)
        first?.focus({ preventScroll: true })
      }
    }
  }

  const hideMenu = () => {
    detachOutsideFocus()
    if (supportsPopover) {
      try {
        if (isMenuOpen()) (menu as HTMLElement & { hidePopover: () => void }).hidePopover()
      } catch {
        // ignore
      }
    } else {
      menu.hidden = true
      trigger.setAttribute('aria-expanded', 'false')
    }
  }

  menu.addEventListener('toggle', (ev) => {
    const newState = (ev as ToggleEvent).newState
    const open = newState === 'open'
    trigger.setAttribute('aria-expanded', String(open))
    if (open) {
      positionFallback()
      attachOutsideFocus()
      if (keyboardOpen) {
        const first = buttons.find((b) => !b.disabled)
        first?.focus({ preventScroll: true })
      }
      keyboardOpen = false
    } else {
      detachOutsideFocus()
    }
  })

  const clearPointerPressedSoon = () => {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pointerup', clearPointerPressedSoon)
      window.removeEventListener('pointercancel', clearPointerPressedSoon)
    }
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(() => {
        pointerPressed = false
      }, 0)
    } else {
      pointerPressed = false
    }
  }

  trigger.addEventListener('pointerdown', () => {
    pointerPressed = true
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointerup', clearPointerPressedSoon, { once: true })
      window.addEventListener('pointercancel', clearPointerPressedSoon, { once: true })
    }
  })
  trigger.addEventListener('pointercancel', () => {
    pointerPressed = false
  })
  trigger.addEventListener('blur', () => {
    pointerPressed = false
  })

  if (useNativeInvoker) {
    trigger.addEventListener('click', (e) => {
      keyboardOpen = programmaticOpen || (!pointerPressed && e.detail === 0)
      programmaticOpen = false
      pointerPressed = false
    })
  } else {
    trigger.addEventListener('click', (e) => {
      const fromKb = programmaticOpen || (!pointerPressed && e.detail === 0)
      programmaticOpen = false
      pointerPressed = false
      if (isMenuOpen()) {
        hideMenu()
      } else {
        showMenu(fromKb)
      }
    })
  }

  // Hover follows focus on fine-pointer desktops (no focus ring via native browser heuristics)
  list.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return
    const target = e.target as HTMLElement | null
    const btn = target?.closest?.('button') as HTMLButtonElement | null
    if (btn && !btn.disabled && list.contains(btn) && document.activeElement !== btn) {
      btn.focus({ preventScroll: true })
    }
  })

  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!isMenuOpen()) showMenu(true)
      else {
        const first = buttons.find((b) => !b.disabled)
        first?.focus({ preventScroll: true })
      }
    }
  })

  list.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      hideMenu()
      trigger.focus({ preventScroll: true })
      return
    }
    if (e.key === 'Tab') {
      hideMenu()
      return
    }
    if (!hasNativeFocusgroup && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
      const enabled = buttons.filter((b) => !b.disabled)
      if (enabled.length === 0) return
      const cur = enabled.indexOf(document.activeElement as HTMLButtonElement)
      let next = 0
      if (e.key === 'Home') next = 0
      else if (e.key === 'End') next = enabled.length - 1
      else if (e.key === 'ArrowDown') next = cur < 0 ? 0 : (cur + 1) % enabled.length
      else next = cur <= 0 ? enabled.length - 1 : cur - 1
      e.preventDefault()
      enabled[next].focus({ preventScroll: true })
    }
  })

  wrap.append(trigger, menu)
  return { wrap, trigger, menu }
}

const SKIP_AGENT_PREVIEW_KEY = 'api-studio.skipAgentPreview'

export function shouldSkipAgentPreview(): boolean {
  try {
    return sessionStorage.getItem(SKIP_AGENT_PREVIEW_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Compact Agent Handoff Staging Dialog: previews the redacted prompt before dispatching
 * an external coding agent, with explicit Launch / Copy Brief / Cancel controls and an
 * optional "Skip preview for this session" power-user preference.
 */
export async function openAgentHandoffDialog(opts: {
  initialGoal: AgentHandoffGoal
  entry: HistoryEntry
  extraInstruction?: string
  buildBrief: (goal: AgentHandoffGoal, extra?: string) => Promise<string>
  launchAgent: (goal: AgentHandoffGoal, extra?: string) => Promise<void>
}): Promise<void> {
  if (shouldSkipAgentPreview()) {
    await opts.launchAgent(opts.initialGoal, opts.extraInstruction)
    return
  }

  let currentGoal: AgentHandoffGoal = opts.initialGoal
  let loadedPrompt = ''

  const dlg = document.createElement('dialog')
  const titleId = nextUid('agent-dlg-title')
  dlg.setAttribute('aria-labelledby', titleId)

  const form = document.createElement('form')
  form.method = 'dialog'
  form.className = 'dialog-body'

  const head = document.createElement('div')
  head.className = 'row wrap'
  const h1 = document.createElement('h1')
  h1.id = titleId
  h1.className = 'dialog-title grow'
  h1.textContent = 'Hand Off to Coding Agent'

  const goalSel = document.createElement('select')
  goalSel.setAttribute('aria-label', 'Agent task goal')
  for (const g of ['debug', 'types', 'tests', 'explain', 'contract', 'perf'] as AgentHandoffGoal[]) {
    const o = document.createElement('option')
    o.value = g
    o.textContent = humanizeGoal(g)
    o.selected = g === currentGoal
    goalSel.append(o)
  }
  head.append(h1, goalSel)

  const safetyBadge = document.createElement('div')
  safetyBadge.className = 'row'
  safetyBadge.style.color = 'var(--as-ok)'
  safetyBadge.style.fontSize = '0.75rem'
  safetyBadge.append(createIcon('shieldCheck', 14))
  const safetyTxt = document.createElement('span')
  safetyTxt.textContent = 'Authorization headers, API keys, cookies & secret tokens are redacted before dispatch.'
  safetyBadge.append(safetyTxt)

  const pre = document.createElement('pre')
  pre.className = 'code-view'
  pre.style.maxBlockSize = '240px'
  pre.textContent = 'Preparing redacted brief…'

  const skipRow = document.createElement('label')
  skipRow.className = 'row'
  skipRow.style.fontSize = '0.75rem'
  skipRow.style.cursor = 'pointer'
  const skipCb = document.createElement('input')
  skipCb.type = 'checkbox'
  skipCb.checked = false
  const skipSpan = document.createElement('span')
  skipSpan.className = 'muted'
  skipSpan.textContent = 'Skip this preview for the rest of this session'
  skipRow.append(skipCb, skipSpan)

  const footer = document.createElement('div')
  footer.className = 'row wrap'
  footer.style.justifyContent = 'flex-end'

  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'sm'
  copyBtn.textContent = 'Copy Brief'
  copyBtn.addEventListener('click', async () => {
    if (!loadedPrompt) return
    await copyText(loadedPrompt)
    showToast('Redacted Agent brief copied', 'ok')
  })

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'submit'
  cancelBtn.value = 'cancel'
  cancelBtn.textContent = 'Cancel'

  const launchBtn = document.createElement('button')
  launchBtn.type = 'submit'
  launchBtn.value = 'launch'
  launchBtn.className = 'primary'
  launchBtn.textContent = `Launch (${humanizeGoal(currentGoal)})`
  launchBtn.autofocus = true

  footer.append(copyBtn, cancelBtn, launchBtn)
  form.append(head, safetyBadge, pre, skipRow, footer)
  dlg.append(form)
  document.body.append(dlg)

  let briefGen = 0
  const refreshBrief = async () => {
    const myGen = ++briefGen
    loadedPrompt = ''
    pre.textContent = 'Preparing redacted brief…'
    launchBtn.textContent = `Launch (${humanizeGoal(currentGoal)})`
    try {
      const prompt = await opts.buildBrief(currentGoal, opts.extraInstruction)
      if (myGen !== briefGen || !dlg.open) return
      loadedPrompt = prompt
      pre.textContent = prompt
    } catch (err) {
      if (myGen !== briefGen || !dlg.open) return
      pre.textContent = err instanceof Error ? err.message : 'Failed to build brief.'
    }
  }
  goalSel.addEventListener('change', () => {
    currentGoal = goalSel.value as AgentHandoffGoal
    void refreshBrief()
  })

  dlg.addEventListener('close', () => {
    briefGen += 1
    const rv = dlg.returnValue
    dlg.returnValue = ''
    const saveSkip = skipCb.checked
    dlg.remove()
    if (rv === 'launch') {
      if (saveSkip) {
        try {
          sessionStorage.setItem(SKIP_AGENT_PREVIEW_KEY, '1')
        } catch {
          // ignore
        }
      }
      void opts.launchAgent(currentGoal, opts.extraInstruction)
    }
  })

  dlg.showModal()
  void refreshBrief()
}

/**
 * Shared Timing Waterfall using logical CSS properties (insetInlineStart / inlineSize).
 */
export function renderTimingWaterfall(timing: TimingBreakdown): HTMLDivElement {
  const wf = document.createElement('div')
  wf.className = 'waterfall card'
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

const copyFeedbackState = new WeakMap<
  HTMLButtonElement,
  {
    timer: number
    origNodes: Node[]
    hadIconOnly: boolean
  }
>()

/**
 * Copies text to clipboard and provides immediate tactile checkmark feedback
 * inside the clicked button for 1500ms before cleanly restoring its original content.
 */
export async function copyWithFeedback(
  btn: HTMLButtonElement,
  text: string,
  toastLabel?: string
): Promise<void> {
  const ok = await copyText(text)
  if (!ok) {
    showToast('Could not copy to clipboard', 'warn')
    return
  }
  if (toastLabel) {
    showToast(toastLabel, 'ok')
  }
  if (!btn.isConnected) return

  const existing = copyFeedbackState.get(btn)
  let origNodes: Node[]
  if (existing) {
    window.clearTimeout(existing.timer)
    origNodes = existing.origNodes
  } else {
    origNodes = Array.from(btn.childNodes)
  }

  const firstSvg = origNodes.find((n): n is SVGSVGElement => n instanceof SVGSVGElement)
  const iconSize = Number(firstSvg?.getAttribute('width')) || 13
  const hadIconOnly = origNodes.every((n) => n instanceof SVGSVGElement)

  btn.classList.add('is-copied', 'btn-copied')
  btn.textContent = ''
  if (hadIconOnly) {
    btn.append(createIcon('check', iconSize))
  } else {
    let replacedIcon = false
    for (const node of origNodes) {
      if (!replacedIcon && node instanceof SVGSVGElement) {
        btn.append(createIcon('check', iconSize))
        replacedIcon = true
      } else {
        btn.append(node.cloneNode(true))
      }
    }
    if (!replacedIcon) {
      btn.prepend(createIcon('check', iconSize))
    }
  }

  const timer = window.setTimeout(() => {
    copyFeedbackState.delete(btn)
    btn.classList.remove('is-copied', 'btn-copied')
    btn.textContent = ''
    for (const node of origNodes) btn.append(node)
  }, 1500)

  copyFeedbackState.set(btn, { timer, origNodes, hadIconOnly })
}

/**
 * Interactive HTTP status badge (`200 OK`, `401 Unauthorized`, etc.) with a native
 * `[popover="auto"]` explainer card (RFC title, explanation, debug hint, and optional
 * 1-click "Debug with Agent" action for 4xx/5xx/network errors).
 */
export function renderHttpStatusBadgeWithExplainer(
  status: number,
  statusText: string,
  opts?: { onDebugWithAgent?: () => void }
): HTMLSpanElement {
  const wrap = document.createElement('span')
  wrap.className = 'status-explainer-wrap'

  const info = explainHttpStatus(status)
  const badgeInfo = formatStatusBadge({ status, statusText })
  const popId = nextUid('status-pop')

  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = `badge status-badge-btn ${badgeInfo.className}`
  trigger.setAttribute('aria-expanded', 'false')
  trigger.setAttribute('aria-controls', popId)
  trigger.title = `${badgeInfo.label} — click for status explanation`

  const lbl = document.createElement('span')
  lbl.textContent = badgeInfo.label
  trigger.append(lbl, createIcon('info', 11))

  const pop = document.createElement('div')
  pop.id = popId
  pop.className = 'status-explainer-pop'
  const supportsPopover = Object.hasOwn(HTMLElement.prototype, 'popover')
  if (supportsPopover) {
    pop.setAttribute('popover', 'auto')
  } else {
    pop.hidden = true
  }

  const head = document.createElement('div')
  head.className = 'row wrap'
  const codePill = document.createElement('span')
  codePill.className = `badge ${badgeInfo.className}`
  codePill.textContent = status === 0 ? 'ERR' : String(status)
  const titleEl = document.createElement('strong')
  titleEl.className = 'grow'
  titleEl.textContent = info.title
  head.append(codePill, titleEl)

  const detailEl = document.createElement('p')
  detailEl.className = 'status-explainer-detail'
  detailEl.textContent = info.detail

  const hintBox = document.createElement('div')
  hintBox.className = 'inline-result'
  const hintRow = document.createElement('div')
  hintRow.className = 'row'
  hintRow.style.alignItems = 'flex-start'
  hintRow.append(createIcon('compass', 13))
  const hintTxt = document.createElement('span')
  hintTxt.className = 'grow'
  hintTxt.style.fontSize = '0.75rem'
  hintTxt.textContent = info.hint
  hintRow.append(hintTxt)
  hintBox.append(hintRow)

  pop.append(head, detailEl, hintBox)

  const isOpen = (): boolean => {
    if (supportsPopover) {
      try {
        return pop.matches(':popover-open')
      } catch {
        return !pop.hidden
      }
    }
    return !pop.hidden
  }

  let fallbackKeydown: ((e: KeyboardEvent) => void) | null = null
  const detachFallbackKeydown = () => {
    if (fallbackKeydown) {
      document.removeEventListener('keydown', fallbackKeydown)
      fallbackKeydown = null
    }
  }

  const hidePop = () => {
    if (supportsPopover) {
      try {
        if (isOpen()) (pop as HTMLElement & { hidePopover: () => void }).hidePopover()
      } catch {
        // ignore
      }
    } else {
      pop.hidden = true
      trigger.setAttribute('aria-expanded', 'false')
      detachFallbackKeydown()
    }
  }

  const supportsAnchor =
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area', 'block-end')

  const positionFallback = () => {
    if (supportsAnchor) return
    const rect = trigger.getBoundingClientRect()
    const popW = Math.min(310, Math.max(240, window.innerWidth - 16))
    const popH = Math.max(pop.offsetHeight || 150, 120)
    let left = rect.left
    if (left + popW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - popW - 8)
    let top = rect.bottom + 6
    if (top + popH > window.innerHeight - 8 && rect.top - popH - 6 >= 8) {
      top = rect.top - popH - 6
    }
    pop.style.position = 'fixed'
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(top)}px`
    pop.style.margin = '0'
  }

  if ((status >= 400 || status === 0) && opts?.onDebugWithAgent) {
    const actions = document.createElement('div')
    actions.className = 'row'
    actions.style.justifyContent = 'flex-end'
    const debugBtn = document.createElement('button')
    debugBtn.type = 'button'
    debugBtn.className = 'sm primary'
    debugBtn.append(createIcon('sparkle', 13))
    const dTxt = document.createElement('span')
    dTxt.textContent = 'Debug with Agent'
    debugBtn.append(dTxt)
    debugBtn.addEventListener('click', () => {
      hidePop()
      opts.onDebugWithAgent?.()
    })
    actions.append(debugBtn)
    pop.append(actions)
  }

  const useNativeInvoker = supportsPopover && supportsInvokerCommands()
  if (useNativeInvoker) {
    trigger.setAttribute('commandfor', popId)
    trigger.setAttribute('command', 'toggle-popover')
  }

  if (supportsPopover) {
    pop.addEventListener('toggle', (ev) => {
      const open = (ev as ToggleEvent).newState === 'open'
      trigger.setAttribute('aria-expanded', String(open))
      if (open) positionFallback()
    })
  }

  if (!useNativeInvoker) {
    trigger.addEventListener('click', () => {
      if (isOpen()) {
        hidePop()
        return
      }
      if (supportsPopover) {
        try {
          ;(pop as HTMLElement & { showPopover: (o?: { source?: Element }) => void }).showPopover({
            source: trigger
          })
        } catch {
          ;(pop as HTMLElement & { showPopover: () => void }).showPopover()
        }
        positionFallback()
      } else {
        pop.hidden = false
        trigger.setAttribute('aria-expanded', 'true')
        positionFallback()
        if (!fallbackKeydown) {
          fallbackKeydown = (e: KeyboardEvent) => {
            if (!pop.isConnected) {
              detachFallbackKeydown()
              return
            }
            if (e.key === 'Escape' && isOpen()) {
              hidePop()
              if (trigger.isConnected) trigger.focus({ preventScroll: true })
            }
          }
          document.addEventListener('keydown', fallbackKeydown)
        }
      }
    })
  }

  wrap.append(trigger, pop)
  return wrap
}

/**
 * Shared Diff View with symmetric redacted text, +N/-M stats, hunk jump controls,
 * DocumentFragment batching, below-fold content-visibility deferral, and explicit truncation banner.
 */
export function renderDiffView(opts: {
  leftBody: string
  rightBody: string
  maxLines?: number
  maxBlockSize?: string
}): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'stack-sm'

  const leftText = tryFormatJson(opts.leftBody).formatted
  const rightText = tryFormatJson(opts.rightBody).formatted
  const lines = diffLines(leftText, rightText)
  const adds = lines.filter((l) => l.type === 'add').length
  const rems = lines.filter((l) => l.type === 'remove').length

  // Identify contiguous change hunks for Prev / Next Change navigation
  const hunkStarts: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].type !== 'equal' && (i === 0 || lines[i - 1].type === 'equal')) {
      hunkStarts.push(i)
    }
  }

  const stats = document.createElement('div')
  stats.className = 'row wrap'
  const addB = document.createElement('span')
  addB.className = 'badge st-2xx'
  addB.textContent = `+${adds} added`
  const remB = document.createElement('span')
  remB.className = 'badge st-5xx'
  remB.textContent = `-${rems} removed`
  const lbl = document.createElement('span')
  lbl.className = 'muted grow'
  lbl.textContent = 'Comparing baseline → current (secrets redacted)'
  stats.append(addB, remB, lbl)

  const box = document.createElement('div')
  box.className = 'diff-box'
  if (opts.maxBlockSize) box.style.maxBlockSize = opts.maxBlockSize

  let limit = opts.maxLines ?? 600
  let rowEls: HTMLDivElement[] = []
  let activeHunkIdx = -1
  let noticeEl: HTMLDivElement | null = null

  const renderRows = () => {
    box.textContent = ''
    rowEls = []
    const frag = document.createDocumentFragment()
    const visible = lines.slice(0, limit)
    visible.forEach((l, i) => {
      const row = document.createElement('div')
      row.className = `diff-line diff-${l.type}${i >= 40 ? ' deferred-row' : ''}`
      const ln1 = document.createElement('span')
      ln1.className = 'ln'
      ln1.textContent = l.leftLine ? String(l.leftLine) : ''
      const ln2 = document.createElement('span')
      ln2.className = 'ln'
      ln2.textContent = l.rightLine ? String(l.rightLine) : ''
      const sign = document.createElement('span')
      sign.textContent = l.type === 'add' ? '+' : l.type === 'remove' ? '-' : ' '
      const code = document.createElement('span')
      code.textContent = l.text
      row.append(ln1, ln2, sign, code)
      rowEls.push(row)
      frag.append(row)
    })
    box.append(frag)
  }

  if (hunkStarts.length > 0) {
    const navWrap = document.createElement('div')
    navWrap.className = 'row'
    navWrap.style.gap = '4px'

    const hunkCounter = document.createElement('span')
    hunkCounter.className = 'mono muted'
    hunkCounter.style.fontSize = '0.75rem'
    hunkCounter.textContent = `${hunkStarts.length} ${hunkStarts.length === 1 ? 'change' : 'changes'}`

    const jumpToHunk = (nextHunk: number) => {
      if (hunkStarts.length === 0) return
      activeHunkIdx = (nextHunk + hunkStarts.length) % hunkStarts.length
      const targetLine = hunkStarts[activeHunkIdx]
      if (targetLine >= limit) {
        limit = lines.length
        renderRows()
        if (noticeEl) {
          noticeEl.remove()
          noticeEl = null
        }
      }
      for (const r of rowEls) r.classList.remove('diff-active-hunk')
      const targetEl = rowEls[targetLine]
      if (targetEl) {
        targetEl.classList.add('diff-active-hunk')
        targetEl.scrollIntoView({ block: 'center', behavior: 'auto' })
      }
      hunkCounter.textContent = `${activeHunkIdx + 1} / ${hunkStarts.length}`
    }

    const prevBtn = document.createElement('button')
    prevBtn.type = 'button'
    prevBtn.className = 'sm ghost icon-btn'
    prevBtn.setAttribute('aria-label', 'Previous change')
    prevBtn.title = 'Previous change'
    prevBtn.append(createIcon('arrowUp', 12))
    prevBtn.addEventListener('click', () => jumpToHunk(activeHunkIdx <= 0 ? hunkStarts.length - 1 : activeHunkIdx - 1))

    const nextBtn = document.createElement('button')
    nextBtn.type = 'button'
    nextBtn.className = 'sm ghost icon-btn'
    nextBtn.setAttribute('aria-label', 'Next change')
    nextBtn.title = 'Next change'
    nextBtn.append(createIcon('arrowDown', 12))
    nextBtn.addEventListener('click', () => jumpToHunk(activeHunkIdx < 0 ? 0 : activeHunkIdx + 1))

    navWrap.append(hunkCounter, prevBtn, nextBtn)
    stats.append(navWrap)
  }

  wrap.append(stats)
  renderRows()
  wrap.append(box)

  if (lines.length > limit) {
    const notice = document.createElement('div')
    notice.className = 'row wrap'
    const txt = document.createElement('span')
    txt.className = 'muted'
    txt.textContent = `Showing ${limit} of ${lines.length} diff lines.`
    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'sm ghost'
    moreBtn.textContent = 'Show all lines'
    moreBtn.addEventListener('click', () => {
      limit = lines.length
      renderRows()
      notice.remove()
      noticeEl = null
    })
    notice.append(txt, moreBtn)
    noticeEl = notice
    wrap.append(notice)
  }

  return wrap
}

/**
 * Shared Contract Snapshot & Diff View (full parity between HTTP Editor & GraphQL Studio).
 */
export function renderContractView(opts: {
  pinnedGolden: GoldenSnapshot | undefined
  contractReport: ContractReport | null
  onPin: () => Promise<void>
  onRemove: () => Promise<void>
  onFixWithAgent: (summary: string) => void
}): HTMLDivElement {
  const wrap = document.createElement('div')
  wrap.className = 'stack'

  const bar = document.createElement('div')
  bar.className = 'row wrap'
  const pinBtn = document.createElement('button')
  pinBtn.type = 'button'
  pinBtn.className = 'sm'
  pinBtn.textContent = opts.pinnedGolden
    ? 'Update Golden Snapshot'
    : 'Pin Response as Golden Snapshot'
  pinBtn.addEventListener('click', async () => {
    pinBtn.disabled = true
    try {
      await opts.onPin()
    } finally {
      pinBtn.disabled = false
    }
  })
  bar.append(pinBtn)

  if (opts.pinnedGolden) {
    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'sm danger'
    removeBtn.textContent = 'Remove Golden Snapshot'
    removeBtn.addEventListener('click', async () => {
      const ok = await confirmActionDialog({
        title: 'Remove Golden Snapshot?',
        message: `Remove the pinned golden contract snapshot for "${opts.pinnedGolden!.name}"? You can pin a new snapshot later.`,
        confirmLabel: 'Remove Snapshot',
        danger: true
      })
      if (!ok) return
      removeBtn.disabled = true
      try {
        await opts.onRemove()
      } finally {
        removeBtn.disabled = false
      }
    })
    bar.append(removeBtn)
  }
  wrap.append(bar)

  if (!opts.contractReport) {
    const empty = document.createElement('div')
    empty.className = 'empty-state card'
    const strong = document.createElement('strong')
    strong.textContent = 'No Golden Snapshot pinned yet'
    const desc = document.createElement('span')
    desc.textContent =
      'Pin a known-good JSON response to automatically catch breaking field removals, type changes, or status regressions on future runs.'
    empty.append(strong, desc)
    wrap.append(empty)
    return wrap
  }

  const report = opts.contractReport
  const sum = document.createElement('div')
  sum.className = 'card row wrap'
  const b1 = document.createElement('span')
  b1.className = `badge ${report.breakingCount > 0 ? 'st-5xx' : 'st-2xx'}`
  b1.textContent =
    report.breakingCount > 0 ? `${report.breakingCount} BREAKING` : 'COMPATIBLE'
  const b2 = document.createElement('span')
  b2.className = 'badge st-3xx'
  b2.textContent = `${report.nonBreakingCount} non-breaking`
  const meta = document.createElement('span')
  meta.className = 'muted'
  meta.textContent = `vs golden pinned ${formatTimeAgo(opts.pinnedGolden!.savedAt)}`
  sum.append(b1, b2, meta)

  if (report.breakingCount > 0) {
    const fixBtn = document.createElement('button')
    fixBtn.type = 'button'
    fixBtn.className = 'sm'
    fixBtn.append(createIcon('sparkle', 13))
    const fixTxt = document.createElement('span')
    fixTxt.textContent = 'Fix Contract with Agent'
    fixBtn.append(fixTxt)
    fixBtn.addEventListener('click', () => {
      const summary = report.changes
        .map((c) => `[${c.severity}] ${c.path} (${c.kind}): expected ${c.expected}, got ${c.actual}`)
        .join('\n')
      opts.onFixWithAgent(`Detected contract changes:\n${summary}`)
    })
    sum.append(fixBtn)
  }
  wrap.append(sum)

  for (const c of report.changes) {
    const row = document.createElement('div')
    row.className = 'card row wrap'
    const kb = document.createElement('span')
    kb.className = `badge ${c.severity === 'breaking' ? 'st-5xx' : 'st-3xx'}`
    kb.textContent = humanizeContractKind(c.kind)
    const code = document.createElement('code')
    code.className = 'mono grow'
    code.textContent = c.path
    const diffSpan = document.createElement('span')
    diffSpan.className = 'mono muted'
    diffSpan.textContent = `${c.expected} → ${c.actual}`
    row.append(kb, code, diffSpan)
    wrap.append(row)
  }

  return wrap
}

export function renderTruncationNotice(shown: number, total: number, noun: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = 'muted'
  el.style.fontSize = '0.75rem'
  el.textContent = `Showing ${shown} of ${total} ${noun} — use the filter to narrow results.`
  return el
}

export function renderBootErrorCard(
  container: HTMLElement,
  message: string,
  onRetry: () => void
): void {
  container.textContent = ''
  const card = document.createElement('div')
  card.className = 'empty-state card'
  card.style.margin = '16px'
  card.setAttribute('role', 'alert')
  card.append(createIcon('alert', 18))
  const strong = document.createElement('strong')
  strong.textContent = 'Could not initialize API Studio'
  const desc = document.createElement('span')
  desc.textContent = message
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.className = 'sm primary'
  retry.textContent = 'Retry'
  retry.addEventListener('click', onRetry)
  card.append(strong, desc, retry)
  container.append(card)
}

export function openShortcutsHelpDialog(): void {
  const dlg = document.createElement('dialog')
  dlg.setAttribute('closedby', 'any')
  const titleId = nextUid('help-title')
  dlg.setAttribute('aria-labelledby', titleId)

  const form = document.createElement('form')
  form.method = 'dialog'
  form.className = 'dialog-body'

  const h1 = document.createElement('h1')
  h1.id = titleId
  h1.className = 'dialog-title'
  h1.textContent = 'Shortcuts & .http Directives'

  const rows: [string, string][] = [
    ['Ctrl / Cmd + K', 'Open Command Palette (jump to requests, envs, runners, or actions)'],
    ['Ctrl / Cmd + Enter', 'Send active request or GraphQL operation / subscription'],
    ['Enter (in URL bar)', 'Send active request'],
    ['Ctrl / Cmd + L', 'Focus URL / endpoint bar'],
    ['Ctrl / Cmd + F', 'Focus response body search'],
    ['Ctrl / Cmd + Z / Shift + Z', 'Undo / Redo structural edits'],
    ['# @auth-default bearer {{TOKEN}}', 'File-level inherited default auth (Bearer, SigV4, Digest, OAuth1/2)'],
    ['# @path id = 42', 'Substitute :id or {id} URL path parameters cleanly'],
    ['# @pre-script / # @post-script', 'Sandboxed JS request/response hooks (enable via allowScripts setting)'],
    ['< ./payload.bin', 'Stream raw binary file body directly from workspace'],
    ['# @expect status 200', 'Assert HTTP status, latency (time < 500), header, or JSONPath'],
    ['# @set token = $.access_token', 'Capture JSON response field into {{token}} for chain & suite runs'],
    ['{{$isoTimestamp}} / {{$guid}}', 'Dynamic built-in variables resolved at request time']
  ]

  const list = document.createElement('div')
  list.className = 'stack-sm'
  for (const [k, desc] of rows) {
    const r = document.createElement('div')
    r.className = 'row wrap'
    const code = document.createElement('code')
    code.className = 'kbd-chip'
    code.textContent = k
    const txt = document.createElement('span')
    txt.className = 'muted grow'
    txt.textContent = desc
    r.append(code, txt)
    list.append(r)
  }

  const footer = document.createElement('div')
  footer.className = 'row'
  footer.style.justifyContent = 'flex-end'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'submit'
  closeBtn.value = 'close'
  closeBtn.className = 'primary'
  closeBtn.textContent = 'Close'
  closeBtn.autofocus = true
  footer.append(closeBtn)

  form.append(h1, list, footer)
  dlg.append(form)
  document.body.append(dlg)
  wireDialogLightDismissFallback(dlg)
  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
    dlg.remove()
  })
  dlg.showModal()
}

/**
 * Pointer-capture + keyboard-accessible vertical split-pane resizer with localStorage persistence.
 */
export function createSplitResizer(opts: {
  container: HTMLElement
  cssVar: string
  storageKey: string
  unit: 'px' | '%'
  min: number
  max: number
  defaultValue: number
  ariaLabel: string
}): HTMLDivElement {
  const sep = document.createElement('div')
  sep.className = 'splitter'
  sep.setAttribute('role', 'separator')
  sep.setAttribute('aria-orientation', 'vertical')
  sep.setAttribute('aria-label', opts.ariaLabel)
  sep.setAttribute('aria-valuemin', String(opts.min))
  sep.setAttribute('aria-valuemax', String(opts.max))
  sep.tabIndex = 0

  let current = opts.defaultValue
  try {
    const raw = localStorage.getItem(opts.storageKey)
    if (raw !== null && raw.trim() !== '') {
      const saved = Number(raw)
      if (Number.isFinite(saved) && saved >= opts.min && saved <= opts.max) {
        current = saved
      }
    }
  } catch {
    // ignore storage restriction
  }

  const apply = (val: number, persist = false) => {
    const clamped = Math.min(opts.max, Math.max(opts.min, Math.round(val)))
    current = clamped
    opts.container.style.setProperty(opts.cssVar, `${clamped}${opts.unit}`)
    sep.setAttribute('aria-valuenow', String(clamped))
    if (persist) {
      try {
        localStorage.setItem(opts.storageKey, String(clamped))
      } catch {
        // ignore
      }
    }
  }
  apply(current, false)

  let dragging = false
  let activePointerId: number | null = null

  const stopDrag = () => {
    if (!dragging) return
    dragging = false
    sep.dataset.dragging = 'false'
    if (activePointerId !== null) {
      try {
        sep.releasePointerCapture(activePointerId)
      } catch {
        // ignore
      }
      activePointerId = null
    }
    apply(current, true)
  }

  sep.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    dragging = true
    activePointerId = e.pointerId
    sep.dataset.dragging = 'true'
    try {
      sep.setPointerCapture(e.pointerId)
    } catch {
      // ignore
    }
  })

  sep.addEventListener('pointermove', (e) => {
    if (!dragging || (activePointerId !== null && e.pointerId !== activePointerId)) return
    const rect = opts.container.getBoundingClientRect()
    if (rect.width <= 0) return
    const offsetPx = e.clientX - rect.left
    if (opts.unit === 'px') {
      apply(offsetPx, false)
    } else {
      apply((offsetPx / rect.width) * 100, false)
    }
  })

  sep.addEventListener('pointerup', (e) => {
    if (activePointerId === null || e.pointerId === activePointerId) stopDrag()
  })
  sep.addEventListener('pointercancel', (e) => {
    if (activePointerId === null || e.pointerId === activePointerId) stopDrag()
  })
  sep.addEventListener('lostpointercapture', stopDrag)
  sep.addEventListener('blur', stopDrag)

  sep.addEventListener('dblclick', () => apply(opts.defaultValue, true))

  sep.addEventListener('keydown', (e) => {
    const step = opts.unit === 'px' ? 16 : 3
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      apply(current - step, true)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      apply(current + step, true)
    } else if (e.key === 'Home') {
      e.preventDefault()
      apply(opts.min, true)
    } else if (e.key === 'End') {
      e.preventDefault()
      apply(opts.max, true)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      apply(opts.defaultValue, true)
    }
  })

  return sep
}

