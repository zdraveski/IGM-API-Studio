// Generated from src/shared/json-highlight.ts by scripts/build-pages-bundle.mjs (zero-dep browser ESM)
/**
 * Safe DOM-based JSON syntax highlighter & interactive JSONPath picker (never injects raw HTML).
 * Falls back to plain text node for non-JSON or very large payloads (>150 KB).
 */

                               
              
                
                      
                      
 

export function suggestVarName(pathExpr        , keyLabel         )         {
  let raw = ''
  if (keyLabel && keyLabel !== '$' && !/^\[\d+\]$/.test(keyLabel)) {
    raw = keyLabel
  } else {
    let i = pathExpr.startsWith('$') ? 1 : 0
    let lastNamed = ''
    while (i < pathExpr.length) {
      const ch = pathExpr[i]
      if (ch === '.') {
        i += 1
        const start = i
        while (i < pathExpr.length && pathExpr[i] !== '.' && pathExpr[i] !== '[') i += 1
        if (i > start) lastNamed = pathExpr.slice(start, i)
      } else if (ch === '[') {
        if (pathExpr[i + 1] === '"' || pathExpr[i + 1] === "'") {
          const quote = pathExpr[i + 1]
          let j = i + 2
          while (j < pathExpr.length) {
            if (pathExpr[j] === '\\' && j + 1 < pathExpr.length) {
              j += 2
              continue
            }
            if (pathExpr[j] === quote) break
            j += 1
          }
          const inner = pathExpr.slice(i + 1, j + 1)
          let parsedKey = pathExpr.slice(i + 2, j)
          if (quote === '"') {
            try {
              parsedKey = JSON.parse(inner)
            } catch {
              // keep raw slice
            }
          }
          lastNamed = parsedKey
          const close = pathExpr.indexOf(']', j)
          i = close >= 0 ? close + 1 : pathExpr.length
        } else {
          const close = pathExpr.indexOf(']', i)
          i = close >= 0 ? close + 1 : pathExpr.length
        }
      } else {
        i += 1
      }
    }
    raw = lastNamed
  }
  const clean = raw.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (!clean) return 'value'
  return /^[A-Za-z_]/.test(clean) ? clean : `v_${clean}`
}

function formatLeafValue(val         )         {
  if (typeof val === 'string') return val
  if (val === null) return 'null'
  return String(val)
}

export function extractJsonPaths(text        , maxPaths = 200)                 {
  const trimmed = text.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[') || text.length > 200_000) return []
  let parsed         
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  const out                 = []
  const walk = (node         , curPath        , depth        ) => {
    if (out.length >= maxPaths || depth > 6) return
    if (node === null || typeof node !== 'object') {
      if (curPath !== '$') {
        out.push({
          path: curPath,
          value: node,
          suggestedVar: suggestVarName(curPath),
          displayValue: formatLeafValue(node)
        })
      }
      return
    }
    if (Array.isArray(node)) {
      const cap = Math.min(node.length, 20)
      for (let i = 0; i < cap; i++) {
        walk(node[i], `${curPath}[${i}]`, depth + 1)
      }
      return
    }
    for (const [k, v] of Object.entries(node                           )) {
      const nextPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)
        ? `${curPath}.${k}`
        : `${curPath}[${JSON.stringify(k)}]`
      walk(v, nextPath, depth + 1)
    }
  }
  walk(parsed, '$', 0)
  return out
}

const MAX_INTERACTIVE_DEPTH = 32
const MAX_INTERACTIVE_LEAVES = 1500
const delegatedPickers = new WeakMap                                                   ()
const leafByButton = new WeakMap                                 ()

export function renderHighlightedJson(
  container             ,
  text        ,
  onPickLeaf                               
)       {
  const prevDelegate = delegatedPickers.get(container)
  if (prevDelegate) {
    container.removeEventListener('click', prevDelegate.handler)
    delegatedPickers.delete(container)
  }
  container.textContent = ''
  if (!text) {
    container.textContent = '(empty body)'
    return
  }
  const trimmed = text.trim()
  if (text.length > 150_000 || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    container.textContent = text
    return
  }

  // Interactive recursive DOM rendering when click-to-assert/capture is requested on valid JSON
  if (onPickLeaf && text.length <= 80_000) {
    try {
      const parsed = JSON.parse(trimmed)           
      const frag = document.createDocumentFragment()
      const indent = (lvl        ) => '  '.repeat(lvl)
      let leafCount = 0
      let exceededCap = false

      const renderNode = (node         , curPath        , level        ) => {
        if (exceededCap) return
        if (level > MAX_INTERACTIVE_DEPTH) {
          exceededCap = true
          return
        }
        if (node === null || typeof node !== 'object') {
          leafCount += 1
          if (leafCount > MAX_INTERACTIVE_LEAVES) {
            exceededCap = true
            return
          }
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = `json-pick ${
            typeof node === 'string'
              ? 'tok-str'
              : typeof node === 'number'
                ? 'tok-num'
                : typeof node === 'boolean'
                  ? 'tok-bool'
                  : 'tok-null'
          }`
          btn.textContent = JSON.stringify(node)
          btn.title = `Click to assert or capture ${curPath}`
          btn.setAttribute('aria-label', `Select ${curPath} (${formatLeafValue(node)})`)
          leafByButton.set(btn, {
            path: curPath,
            value: node,
            suggestedVar: suggestVarName(curPath),
            displayValue: formatLeafValue(node)
          })
          frag.append(btn)
          return
        }
        if (Array.isArray(node)) {
          if (node.length === 0) {
            frag.append(document.createTextNode('[]'))
            return
          }
          frag.append(document.createTextNode('[\n'))
          for (let i = 0; i < node.length; i++) {
            frag.append(document.createTextNode(indent(level + 1)))
            renderNode(node[i], `${curPath}[${i}]`, level + 1)
            if (exceededCap) return
            frag.append(document.createTextNode(i < node.length - 1 ? ',\n' : '\n'))
          }
          frag.append(document.createTextNode(`${indent(level)}]`))
          return
        }
        const entries = Object.entries(node                           )
        if (entries.length === 0) {
          frag.append(document.createTextNode('{}'))
          return
        }
        frag.append(document.createTextNode('{\n'))
        for (let i = 0; i < entries.length; i++) {
          const [k, v] = entries[i]
          frag.append(document.createTextNode(indent(level + 1)))
          const kSpan = document.createElement('span')
          kSpan.className = 'tok-key'
          kSpan.textContent = `${JSON.stringify(k)}:`
          frag.append(kSpan, document.createTextNode(' '))
          const nextPath = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)
            ? `${curPath}.${k}`
            : `${curPath}[${JSON.stringify(k)}]`
          renderNode(v, nextPath, level + 1)
          if (exceededCap) return
          frag.append(document.createTextNode(i < entries.length - 1 ? ',\n' : '\n'))
        }
        frag.append(document.createTextNode(`${indent(level)}}`))
      }

      renderNode(parsed, '$', 0)
      if (!exceededCap) {
        const handler = (e            ) => {
          const target = e.target                      
          const btn = target?.closest?.('button.json-pick')                            
          if (!btn || !container.contains(btn)) return
          const leaf = leafByButton.get(btn)
          if (leaf) onPickLeaf(leaf)
        }
        container.addEventListener('click', handler)
        delegatedPickers.set(container, { handler })
        container.append(frag)
        return
      }
    } catch {
      // fall through to tokenizer
    }
  }

  const tokenRe =
    /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g
  const frag = document.createDocumentFragment()
  let lastIndex = 0
  let match                        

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
export function syncTablistRoving(tablist             )       {
  const tabs = Array.from(tablist.querySelectorAll                   ('[role="tab"]'))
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
export function enableTablistKeyboard(tablist             )       {
  syncTablistRoving(tablist)

  tablist.addEventListener('keydown', (e) => {
    const tabs = Array.from(tablist.querySelectorAll                   ('[role="tab"]'))
    if (tabs.length < 2) return
    const idx = tabs.indexOf(document.activeElement                     )
    if (idx === -1) return
    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = tabs.length - 1
    if (nextIdx >= 0) {
      e.preventDefault()
      const nextTabId = tabs[nextIdx].id
      const parent = tablist.parentElement
      tabs[nextIdx].click()
      if (tablist.isConnected) {
        syncTablistRoving(tablist)
        const active = tablist.querySelector                   ('[role="tab"][aria-selected="true"]')
        if (active) {
          active.focus()
          active.scrollIntoView({
            block: 'nearest',
            inline: 'nearest',
            container: 'nearest'
          }                         )
        }
      } else {
        const liveBtn = nextTabId ? document.getElementById(nextTabId) : null
        const liveTablist =
          liveBtn?.closest             ('[role="tablist"]') ||
          (parent?.isConnected ? parent.querySelector             ('[role="tablist"]') : null)
        if (liveTablist) syncTablistRoving(liveTablist)
        const targetFocus =
          (liveBtn instanceof HTMLButtonElement ? liveBtn : null) ||
          liveTablist?.querySelector                   ('[role="tab"][aria-selected="true"]') ||
          null
        if (targetFocus) {
          targetFocus.focus()
          targetFocus.scrollIntoView({
            block: 'nearest',
            inline: 'nearest',
            container: 'nearest'
          }                         )
        }
      }
    }
  })
}
