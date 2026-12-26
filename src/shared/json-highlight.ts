/**
 * Safe DOM-based JSON syntax highlighter (never injects raw HTML).
 * Falls back to plain text node for non-JSON or very large payloads (>150 KB).
 */
export function renderHighlightedJson(container: HTMLElement, text: string): void {
  container.textContent = ''
  if (!text) {
    container.textContent = '(empty body)'
    return
  }
  const trimmed = text.trim()
  if (
    text.length > 150_000 ||
    (trimmed[0] !== '{' && trimmed[0] !== '[')
  ) {
    container.textContent = text
    return
  }

  const tokenRe =
    /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g
  const frag = document.createDocumentFragment()
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      frag.append(document.createTextNode(text.slice(lastIndex, match.index)))
    }
    const token = match[0]
    const span = document.createElement('span')
    if (token.startsWith('"')) {
      if (token.endsWith(':')) {
        span.className = 'tok-key'
      } else {
        span.className = 'tok-str'
      }
    } else if (token === 'true' || token === 'false') {
      span.className = 'tok-bool'
    } else if (token === 'null') {
      span.className = 'tok-null'
    } else {
      span.className = 'tok-num'
    }
    span.textContent = token
    frag.append(span)
    lastIndex = tokenRe.lastIndex
  }

  if (lastIndex < text.length) {
    frag.append(document.createTextNode(text.slice(lastIndex)))
  }
  container.append(frag)
}

/**
 * Synchronizes roving tabindex across [role="tab"] children so only the selected tab
 * is in the Tab order (WCAG / WAI-ARIA Tabs pattern).
 */
export function syncTablistRoving(tablist: HTMLElement): void {
  const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  if (tabs.length === 0) return
  let hasSelected = false
  for (const tab of tabs) {
    const selected = tab.getAttribute('aria-selected') === 'true'
    if (selected) hasSelected = true
    tab.tabIndex = selected ? 0 : -1
  }
  if (!hasSelected) tabs[0].tabIndex = 0
}

/**
 * Adds WAI-ARIA arrow-key navigation (Left, Right, Home, End) and roving tabindex
 * to any role="tablist", preserving keyboard focus across click-triggered re-renders.
 */
export function enableTablistKeyboard(tablist: HTMLElement): void {
  syncTablistRoving(tablist)

  tablist.addEventListener('keydown', (e) => {
    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    if (tabs.length < 2) return
    const idx = tabs.indexOf(document.activeElement as HTMLButtonElement)
    if (idx === -1) return
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = tabs.length - 1
    if (nextIdx >= 0) {
      e.preventDefault()
      const parent = tablist.parentElement
      tabs[nextIdx].click()
      // Click handlers often rebuild the tablist DOM; restore focus to the newly selected tab
      const liveTablist = tablist.isConnected
        ? tablist
        : parent?.querySelector<HTMLElement>('[role="tablist"]') || null
      if (liveTablist) {
        syncTablistRoving(liveTablist)
        const active = liveTablist.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
        if (active) {
          active.focus()
          active.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
      }
    }
  })
}
