import type { EnvTone } from './graphics'
import { createIcon, formatShortcut, type IconName } from './icons'
import { showToast } from './styles'
import {
  debounce,
  nextUid,
  plural,
  wireDeclarativeDialogClose,
  wireDialogLightDismissFallback
} from './ui-components'

export interface CommandPaletteItem {
  id: string
  group: string
  label: string
  hint?: string
  shortcut?: string
  tone?: EnvTone
  badge?: string
  badgeClass?: string
  icon?: IconName
  keywords?: string[]
  run: () => void | Promise<void>
}

export interface CommandPaletteOptions {
  placeholder?: string
  ariaLabel?: string
}

export interface CommandPaletteController {
  open: () => void
  close: () => void
  isOpen: () => boolean
  destroy: () => void
}

/**
 * Scores a palette item against a search query using exact, prefix, word-boundary,
 * substring, and acronym/subsequence matching. Returns `-1` when there is no match.
 */
export function scoreCommandMatch(item: CommandPaletteItem, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return 0

  const label = item.label.toLowerCase()
  const group = item.group.toLowerCase()
  const hint = (item.hint || '').toLowerCase()
  const badge = (item.badge || '').toLowerCase()
  const keywords = (item.keywords || []).join(' ').toLowerCase()
  const combined = `${label} ${badge} ${group} ${hint} ${keywords}`

  if (label === q) return 1000
  if (label.startsWith(q)) return 850 - Math.min(200, label.length)

  const labelIdx = label.indexOf(q)
  if (labelIdx >= 0) {
    const atWordBoundary = labelIdx === 0 || /[\s/._:-]/.test(label[labelIdx - 1])
    return (atWordBoundary ? 720 : 620) - labelIdx * 2
  }

  const combinedIdx = combined.indexOf(q)
  if (combinedIdx >= 0) {
    return 480 - Math.min(200, combinedIdx)
  }

  // Multi-token AND match (e.g. "get users" matches badge GET + label /users)
  const tokens = q.split(/\s+/).filter(Boolean)
  if (tokens.length > 1 && tokens.every((t) => combined.includes(t))) {
    return 420 - tokens.length * 10
  }

  // Acronym / ordered subsequence match on label + combined
  const subseqScore = (hay: string, base: number): number => {
    let qi = 0
    let bonus = 0
    let prevMatch = -2
    for (let hi = 0; hi < hay.length && qi < q.length; hi++) {
      if (hay[hi] === q[qi]) {
        if (hi === 0 || /[\s/._:-]/.test(hay[hi - 1])) bonus += 14
        if (hi === prevMatch + 1) bonus += 8
        prevMatch = hi
        qi += 1
      }
    }
    return qi === q.length ? base + bonus - Math.min(100, hay.length) : -1
  }

  const labelSub = subseqScore(label, 280)
  if (labelSub >= 0) return labelSub
  return subseqScore(combined, 160)
}

/**
 * Mounts an accessible native `<dialog class="cmd-palette" closedby="any">` command palette
 * implementing WAI-ARIA `combobox` + `aria-activedescendant` + `listbox` + `option`
 * with keyboard navigation (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Enter`/`Escape`),
 * debounced polite result announcements, and `.cv-row` deferral at `idx >= 40`.
 */
export function createCommandPalette(
  getItems: () => CommandPaletteItem[],
  opts?: CommandPaletteOptions
): CommandPaletteController {
  const placeholder = opts?.placeholder || 'Type a command, request, or environment…'
  const ariaLabel = opts?.ariaLabel || 'Command palette'

  const dlg = document.createElement('dialog')
  dlg.className = 'cmd-palette'
  dlg.setAttribute('closedby', 'any')
  dlg.setAttribute('aria-label', ariaLabel)

  const listboxId = nextUid('cmd-list')
  const optionPrefix = nextUid('cmd-opt')

  const head = document.createElement('div')
  head.className = 'cmd-palette-head'

  const searchIcon = createIcon('search', 15)
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'cmd-palette-input'
  input.placeholder = placeholder
  input.autocomplete = 'off'
  input.spellcheck = false
  input.setAttribute('role', 'combobox')
  input.setAttribute('aria-label', ariaLabel)
  input.setAttribute('aria-autocomplete', 'list')
  input.setAttribute('aria-expanded', 'true')
  input.setAttribute('aria-controls', listboxId)
  input.setAttribute('aria-activedescendant', '')

  const escBtn = document.createElement('button')
  escBtn.type = 'button'
  escBtn.className = 'sm ghost'
  escBtn.setAttribute('aria-label', 'Close command palette')
  escBtn.textContent = 'Esc'
  wireDeclarativeDialogClose(escBtn, dlg)
  head.append(searchIcon, input, escBtn)

  const liveRegion = document.createElement('div')
  liveRegion.className = 'sr-only'
  liveRegion.setAttribute('aria-live', 'polite')
  liveRegion.setAttribute('aria-atomic', 'true')

  const list = document.createElement('ul')
  list.id = listboxId
  list.className = 'cmd-palette-list'
  list.setAttribute('role', 'listbox')
  list.setAttribute('aria-label', 'Matching commands')

  const foot = document.createElement('div')
  foot.className = 'cmd-palette-foot'
  const makeHint = (key: string, label: string) => {
    const span = document.createElement('span')
    span.className = 'row'
    span.style.gap = '4px'
    const k = document.createElement('kbd')
    k.textContent = key
    const t = document.createElement('span')
    t.textContent = label
    span.append(k, t)
    return span
  }
  foot.append(
    makeHint('↑↓', 'Navigate'),
    makeHint(formatShortcut('Enter'), 'Run'),
    makeHint(formatShortcut('Esc'), 'Close')
  )

  dlg.append(head, liveRegion, list, foot)

  let destroyed = false
  let allItems: CommandPaletteItem[] = []
  let filteredItems: CommandPaletteItem[] = []
  let optionEls: HTMLLIElement[] = []
  let activeIndex = -1
  let previouslyFocused: HTMLElement | null = null

  const announceCount = debounce(() => {
    if (!dlg.open) return
    liveRegion.textContent =
      filteredItems.length === 0
        ? 'No matching commands.'
        : `${plural(filteredItems.length, 'command')} available.`
  }, 180)

  const setActiveIndex = (nextIdx: number, scrollIntoView = true) => {
    if (filteredItems.length === 0) {
      activeIndex = -1
      input.setAttribute('aria-activedescendant', '')
      return
    }
    const clamped = Math.max(0, Math.min(filteredItems.length - 1, nextIdx))
    if (activeIndex >= 0 && optionEls[activeIndex]) {
      optionEls[activeIndex].setAttribute('aria-selected', 'false')
      optionEls[activeIndex].classList.remove('is-active')
    }
    activeIndex = clamped
    const el = optionEls[activeIndex]
    if (el) {
      el.setAttribute('aria-selected', 'true')
      el.classList.add('is-active')
      input.setAttribute('aria-activedescendant', el.id)
      if (scrollIntoView) el.scrollIntoView({ block: 'nearest' })
    }
  }

  const runItem = (item: CommandPaletteItem) => {
    close()
    try {
      const maybePromise = item.run()
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch((err) => {
          showToast(err instanceof Error ? err.message : 'Command failed', 'err')
        })
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Command failed', 'err')
    }
  }

  const renderList = () => {
    list.textContent = ''
    optionEls = []
    activeIndex = -1

    const q = input.value.trim()
    if (!q) {
      filteredItems = [...allItems]
    } else {
      const scored = allItems
        .map((item, idx) => ({ item, idx, score: scoreCommandMatch(item, q) }))
        .filter((x) => x.score >= 0)
        .sort((a, b) => b.score - a.score || a.idx - b.idx)
      filteredItems = scored.map((x) => x.item)
    }

    if (filteredItems.length === 0) {
      input.setAttribute('aria-activedescendant', '')
      const empty = document.createElement('li')
      empty.className = 'empty-state'
      empty.setAttribute('role', 'presentation')
      empty.style.padding = '18px 10px'
      empty.textContent = q ? `No commands matching "${q}".` : 'No commands available.'
      list.append(empty)
      announceCount()
      return
    }

    const orderedWithGroups: { group: string; item: CommandPaletteItem }[] = []
    if (!q) {
      const byGroup = new Map<string, CommandPaletteItem[]>()
      for (const item of filteredItems) {
        const g = item.group || 'Commands'
        const arr = byGroup.get(g)
        if (arr) arr.push(item)
        else byGroup.set(g, [item])
      }
      const flat: CommandPaletteItem[] = []
      for (const [group, items] of byGroup.entries()) {
        for (const item of items) {
          flat.push(item)
          orderedWithGroups.push({ group, item })
        }
      }
      filteredItems = flat
    } else {
      for (const item of filteredItems) {
        orderedWithGroups.push({ group: item.group || 'Commands', item })
      }
    }

    let lastGroup = ''
    orderedWithGroups.forEach(({ group, item }, idx) => {
      if (!q && group !== lastGroup) {
        lastGroup = group
        const grpLi = document.createElement('li')
        grpLi.className = 'cmd-palette-group'
        grpLi.setAttribute('role', 'presentation')
        grpLi.textContent = group
        list.append(grpLi)
      }

      const li = document.createElement('li')
      li.id = `${optionPrefix}-${idx}`
      li.className = idx >= 40 ? 'cmd-palette-item cv-row' : 'cmd-palette-item'
      li.setAttribute('role', 'option')
      li.setAttribute('aria-selected', 'false')

      if (item.tone) {
        const dot = document.createElement('span')
        dot.className = `env-dot env-dot-${item.tone}`
        dot.setAttribute('aria-hidden', 'true')
        li.append(dot)
      }
      if (item.icon) {
        li.append(createIcon(item.icon, 14))
      }
      if (item.badge) {
        const b = document.createElement('span')
        b.className = `badge ${item.badgeClass || 'm-HEAD'}`
        b.textContent = item.badge
        li.append(b)
      }

      const lbl = document.createElement('span')
      lbl.className = 'truncate grow'
      lbl.textContent = item.label
      li.append(lbl)

      if (q && item.group) {
        const gSpan = document.createElement('span')
        gSpan.className = 'muted'
        gSpan.style.fontSize = '0.75rem'
        gSpan.textContent = item.group
        li.append(gSpan)
      }

      if (item.hint) {
        const h = document.createElement('span')
        h.className = 'mono muted'
        h.style.fontSize = '0.75rem'
        h.textContent = item.hint
        li.append(h)
      }

      if (item.shortcut) {
        const kbd = document.createElement('kbd')
        kbd.className = 'cmd-shortcut'
        kbd.textContent = formatShortcut(item.shortcut)
        li.append(kbd)
      }

      li.addEventListener('pointerenter', () => {
        setActiveIndex(idx, false)
      })
      li.addEventListener('mousedown', (e) => {
        e.preventDefault()
      })
      li.addEventListener('click', () => {
        runItem(item)
      })

      optionEls.push(li)
      list.append(li)
    })

    setActiveIndex(0, false)
    announceCount()
  }

  input.addEventListener('input', () => {
    renderList()
  })

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (filteredItems.length > 0) {
        setActiveIndex((activeIndex + 1) % filteredItems.length, true)
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (filteredItems.length > 0) {
        setActiveIndex((activeIndex - 1 + filteredItems.length) % filteredItems.length, true)
      }
    } else if (e.key === 'Home') {
      if (filteredItems.length > 0) {
        e.preventDefault()
        setActiveIndex(0, true)
      }
    } else if (e.key === 'End') {
      if (filteredItems.length > 0) {
        e.preventDefault()
        setActiveIndex(filteredItems.length - 1, true)
      }
    } else if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return
      if (activeIndex >= 0 && filteredItems[activeIndex]) {
        e.preventDefault()
        runItem(filteredItems[activeIndex])
      }
    } else if (e.key === 'Escape') {
      if (e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      close()
    }
  })

  wireDialogLightDismissFallback(dlg)

  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
    input.setAttribute('aria-expanded', 'false')
    liveRegion.textContent = ''
    const restore = previouslyFocused
    previouslyFocused = null
    if (restore && restore.isConnected) {
      try {
        restore.focus()
      } catch {
        // ignore unfocusable element
      }
    }
  })

  const open = () => {
    if (destroyed) return
    if (!dlg.isConnected) document.body.append(dlg)
    if (dlg.open) {
      input.focus()
      input.select()
      return
    }
    previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    allItems = getItems()
    input.value = ''
    input.setAttribute('aria-expanded', 'true')
    renderList()
    dlg.showModal()
    input.focus()
  }

  const close = () => {
    if (dlg.open) dlg.close()
  }

  const isOpen = () => dlg.open

  const destroy = () => {
    if (destroyed) return
    destroyed = true
    if (dlg.open) dlg.close()
    dlg.remove()
  }

  return { open, close, isOpen, destroy }
}
