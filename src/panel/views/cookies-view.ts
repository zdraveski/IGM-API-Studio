import '../../protocol'
import { createIcon } from '../../shared/icons'
import { showToast } from '../../shared/styles'
import type { CookieEntry } from '../../shared/types'
import {
  copyWithFeedback,
  createIconButton,
  debounce,
  nextUid,
  plural,
  renderTruncationNotice,
  truncateCodePoints
} from '../../shared/ui-components'

export interface CookiesViewState {
  domainFilter: string
  editing: boolean
  previousKey: { domain: string; name: string; path: string } | null
  draftDomain: string
  draftName: string
  draftValue: string
  draftPath: string
  draftSecure: boolean
  draftHttpOnly: boolean
  draftHostOnly: boolean
  draftExpires: string
  busy: boolean
}

export interface CookiesViewOptions {
  state: CookiesViewState
  cookies: CookieEntry[]
  onCookiesChanged: (nextCookies: CookieEntry[]) => void
  onRequestRerender: () => void
}

export function createCookiesViewState(): CookiesViewState {
  return {
    domainFilter: '',
    editing: false,
    previousKey: null,
    draftDomain: '',
    draftName: '',
    draftValue: '',
    draftPath: '/',
    draftSecure: false,
    draftHttpOnly: false,
    draftHostOnly: true,
    draftExpires: '',
    busy: false
  }
}

/**
 * Pure helper grouping and filtering cookies by domain (alphabetical domain order).
 */
export function groupCookiesByDomain(
  cookies: CookieEntry[],
  filterText: string
): [string, CookieEntry[]][] {
  const q = filterText.trim().toLowerCase()
  const map = new Map<string, CookieEntry[]>()
  for (const c of cookies) {
    if (q) {
      const hay = `${c.domain} ${c.name} ${c.path}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    const dom = (c.domain || '(unknown)').toLowerCase()
    const list = map.get(dom)
    if (list) list.push(c)
    else map.set(dom, [c])
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
}

function formatEpochForInput(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return ''
  try {
    return new Date(ms).toISOString()
  } catch {
    return ''
  }
}

function formatEpochShort(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return 'Session'
  try {
    return new Date(ms).toLocaleDateString()
  } catch {
    return 'Session'
  }
}

function openCreateForm(state: CookiesViewState): void {
  state.editing = true
  state.previousKey = null
  state.draftDomain = state.domainFilter.trim() || 'localhost'
  state.draftName = ''
  state.draftValue = ''
  state.draftPath = '/'
  state.draftSecure = false
  state.draftHttpOnly = false
  state.draftHostOnly = true
  state.draftExpires = ''
}

function openEditForm(state: CookiesViewState, cookie: CookieEntry): void {
  state.editing = true
  state.previousKey = { domain: cookie.domain, name: cookie.name, path: cookie.path }
  state.draftDomain = cookie.domain
  state.draftName = cookie.name
  state.draftValue = cookie.value
  state.draftPath = cookie.path || '/'
  state.draftSecure = Boolean(cookie.secure)
  state.draftHttpOnly = Boolean(cookie.httpOnly)
  state.draftHostOnly = cookie.hostOnly !== false
  state.draftExpires = formatEpochForInput(cookie.expiresAt)
}

let liveCookiesRef: { root: HTMLElement; refresh: (next: CookieEntry[]) => void } | null = null

export function refreshCookiesViewInPlace(nextCookies: CookieEntry[]): boolean {
  if (!liveCookiesRef || !liveCookiesRef.root.isConnected) {
    liveCookiesRef = null
    return false
  }
  liveCookiesRef.refresh(nextCookies)
  return true
}

export function renderCookiesView(opts: CookiesViewOptions): HTMLElement {
  const { state } = opts
  let cookies = Array.isArray(opts.cookies) ? opts.cookies : []
  const root = document.createElement('div')
  root.className = 'stack-sm'

  // --- 1. Top Toolbar ---
  const toolbar = document.createElement('div')
  toolbar.className = 'filter-bar'

  const filterInp = document.createElement('input')
  filterInp.type = 'search'
  filterInp.className = 'grow'
  filterInp.placeholder = 'Filter by domain, cookie name, or path…'
  filterInp.setAttribute('aria-label', 'Filter stored cookies')
  filterInp.value = state.domainFilter

  const addBtn = document.createElement('button')
  addBtn.type = 'button'
  addBtn.className = 'sm'
  addBtn.disabled = state.busy
  addBtn.append(createIcon('plus', 12))
  const addTxt = document.createElement('span')
  addTxt.textContent = 'Add Cookie'
  addBtn.append(addTxt)
  addBtn.addEventListener('click', () => {
    openCreateForm(state)
    opts.onRequestRerender()
  })

  const clearAllBtn = document.createElement('button')
  clearAllBtn.type = 'button'
  clearAllBtn.className = 'sm ghost'
  clearAllBtn.textContent = 'Clear All'
  clearAllBtn.disabled = cookies.length === 0 || state.busy
  clearAllBtn.addEventListener('click', async () => {
    state.busy = true
    opts.onRequestRerender()
    try {
      const res = await orca.plugin.request('cookies.clear', {})
      opts.onCookiesChanged(res.cookies)
      showToast('All cookies cleared', 'info')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to clear cookies', 'err')
    } finally {
      state.busy = false
      opts.onRequestRerender()
    }
  })

  toolbar.append(filterInp, addBtn, clearAllBtn)
  root.append(toolbar)

  // --- 2. Inline Add / Edit Cookie Form ---
  if (state.editing) {
    const formCard = document.createElement('div')
    formCard.className = 'inline-result stack-sm'

    const fHead = document.createElement('div')
    fHead.className = 'row'
    fHead.append(createIcon('cookie', 14))
    const fTitle = document.createElement('strong')
    fTitle.className = 'grow'
    fTitle.style.fontSize = '0.78rem'
    fTitle.textContent = state.previousKey
      ? `Edit Cookie: ${state.previousKey.name}`
      : 'Add Cookie'
    fHead.append(fTitle)
    formCard.append(fHead)

    const mkField = (
      idSuffix: string,
      label: string,
      value: string,
      placeholder: string,
      onInput: (val: string) => void
    ) => {
      const id = nextUid(`ck-${idSuffix}`)
      const grp = document.createElement('div')
      grp.className = 'field-group grow'
      grp.style.minInlineSize = '110px'
      const lbl = document.createElement('label')
      lbl.htmlFor = id
      lbl.className = 'field-label'
      lbl.textContent = label
      const inp = document.createElement('input')
      inp.id = id
      inp.type = 'text'
      inp.className = 'mono'
      inp.value = value
      inp.placeholder = placeholder
      inp.addEventListener('input', () => onInput(inp.value))
      grp.append(lbl, inp)
      return { grp, inp }
    }

    const rowA = document.createElement('div')
    rowA.className = 'row wrap'
    const nameF = mkField('name', 'Name', state.draftName, 'session_id', (v) => {
      state.draftName = v
    })
    const valF = mkField('val', 'Value', state.draftValue, 'cookie-value', (v) => {
      state.draftValue = v
    })
    rowA.append(nameF.grp, valF.grp)

    const rowB = document.createElement('div')
    rowB.className = 'row wrap'
    const domF = mkField('dom', 'Domain', state.draftDomain, 'api.example.com', (v) => {
      state.draftDomain = v
    })
    const pathF = mkField('path', 'Path', state.draftPath, '/', (v) => {
      state.draftPath = v
    })
    rowB.append(domF.grp, pathF.grp)

    const rowC = document.createElement('div')
    rowC.className = 'row wrap'

    const expF = mkField(
      'exp',
      'Expires (ISO / UTC, optional)',
      state.draftExpires,
      '2027-01-01T00:00:00Z (blank = Session)',
      (v) => {
        state.draftExpires = v
      }
    )
    rowC.append(expF.grp)

    const flagsRow = document.createElement('div')
    flagsRow.className = 'row wrap'

    const secCb = document.createElement('input')
    secCb.type = 'checkbox'
    secCb.checked = state.draftSecure
    secCb.addEventListener('change', () => {
      state.draftSecure = secCb.checked
    })
    const secLbl = document.createElement('label')
    secLbl.className = 'row'
    secLbl.style.cssText = 'min-block-size:24px;cursor:pointer;font-size:0.75rem;'
    const secTxt = document.createElement('span')
    secTxt.textContent = 'Secure'
    secLbl.append(secCb, secTxt)

    const httpCb = document.createElement('input')
    httpCb.type = 'checkbox'
    httpCb.checked = state.draftHttpOnly
    httpCb.addEventListener('change', () => {
      state.draftHttpOnly = httpCb.checked
    })
    const httpLbl = document.createElement('label')
    httpLbl.className = 'row'
    httpLbl.style.cssText = 'min-block-size:24px;cursor:pointer;font-size:0.75rem;'
    const httpTxt = document.createElement('span')
    httpTxt.textContent = 'HttpOnly'
    httpLbl.append(httpCb, httpTxt)

    const hostCb = document.createElement('input')
    hostCb.type = 'checkbox'
    hostCb.checked = state.draftHostOnly
    hostCb.addEventListener('change', () => {
      state.draftHostOnly = hostCb.checked
    })
    const hostLbl = document.createElement('label')
    hostLbl.className = 'row'
    hostLbl.style.cssText = 'min-block-size:24px;cursor:pointer;font-size:0.75rem;'
    const hostTxt = document.createElement('span')
    hostTxt.textContent = 'Host-Only'
    hostLbl.append(hostCb, hostTxt)

    flagsRow.append(secLbl, httpLbl, hostLbl)

    const formErr = document.createElement('div')
    formErr.className = 'field-error'
    formErr.setAttribute('role', 'alert')
    formErr.style.display = 'none'

    const btnRow = document.createElement('div')
    btnRow.className = 'row wrap'
    btnRow.style.justifyContent = 'flex-end'

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'sm ghost'
    cancelBtn.textContent = 'Cancel'
    cancelBtn.addEventListener('click', () => {
      state.editing = false
      state.previousKey = null
      opts.onRequestRerender()
    })

    const saveBtn = document.createElement('button')
    saveBtn.type = 'button'
    saveBtn.className = 'sm primary'
    saveBtn.disabled = state.busy
    saveBtn.textContent = state.busy ? 'Saving…' : 'Save Cookie'
    saveBtn.addEventListener('click', async () => {
      const domain = state.draftDomain.trim().replace(/^\./, '').toLowerCase()
      const name = state.draftName.trim()
      const rawPath = state.draftPath.trim()
      const cookiePath = rawPath ? (rawPath.startsWith('/') ? rawPath : `/${rawPath}`) : '/'

      if (!domain || !name) {
        formErr.style.display = ''
        formErr.textContent = 'Both Domain and Name are required.'
        return
      }

      let expiresAt: number | undefined
      const expStr = state.draftExpires.trim()
      if (expStr) {
        const parsedMs = /^\d+$/.test(expStr) ? Number(expStr) : Date.parse(expStr)
        if (!Number.isFinite(parsedMs)) {
          formErr.style.display = ''
          formErr.textContent = 'Expires must be a valid ISO/UTC date or epoch milliseconds.'
          return
        }
        if (parsedMs <= Date.now()) {
          formErr.style.display = ''
          formErr.textContent = 'Expires must be a future date/time, or leave blank for a Session cookie.'
          return
        }
        expiresAt = parsedMs
      }

      formErr.style.display = 'none'
      state.busy = true
      opts.onRequestRerender()
      try {
        const cookie: CookieEntry = {
          domain,
          path: cookiePath,
          name,
          value: state.draftValue,
          secure: state.draftSecure,
          httpOnly: state.draftHttpOnly,
          hostOnly: state.draftHostOnly,
          ...(expiresAt !== undefined ? { expiresAt } : {})
        }
        const res = await orca.plugin.request('cookies.set', {
          cookie,
          ...(state.previousKey ? { previous: state.previousKey } : {})
        })
        state.editing = false
        state.previousKey = null
        opts.onCookiesChanged(res.cookies)
        showToast(`Saved cookie ${name} (${domain})`, 'ok')
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to save cookie', 'err')
      } finally {
        state.busy = false
        opts.onRequestRerender()
      }
    })

    btnRow.append(cancelBtn, saveBtn)
    formCard.append(rowA, rowB, rowC, flagsRow, formErr, btnRow)
    root.append(formCard)
  }

  // --- 3. Domain-Grouped Cookie List ---
  const listHost = document.createElement('div')
  listHost.className = 'stack-sm'
  root.append(listHost)

  const renderGroups = () => {
    listHost.textContent = ''
    if (cookies.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state empty-illustrated card'
      empty.append(createIcon('cookie', 24))
      const title = document.createElement('strong')
      title.className = 'empty-title'
      title.textContent = 'No cookies stored yet'
      const sub = document.createElement('p')
      sub.className = 'empty-subtitle'
      sub.textContent =
        'Send requests that return Set-Cookie headers or add a cookie manually to inspect and reuse session state.'
      const addEmptyBtn = document.createElement('button')
      addEmptyBtn.type = 'button'
      addEmptyBtn.className = 'sm'
      addEmptyBtn.disabled = state.busy
      addEmptyBtn.append(createIcon('plus', 12))
      const addEmptyTxt = document.createElement('span')
      addEmptyTxt.textContent = 'Add Cookie'
      addEmptyBtn.append(addEmptyTxt)
      addEmptyBtn.addEventListener('click', () => {
        openCreateForm(state)
        opts.onRequestRerender()
      })
      empty.append(title, sub, addEmptyBtn)
      listHost.append(empty)
      return
    }

    const groups = groupCookiesByDomain(cookies, state.domainFilter)
    if (groups.length === 0) {
      const empty = document.createElement('span')
      empty.className = 'muted'
      empty.style.fontSize = '0.76rem'
      empty.textContent = `No cookies matching "${state.domainFilter}".`
      listHost.append(empty)
      return
    }

    let flatIdx = 0
    const MAX_SHOWN = 120

    for (const [domain, items] of groups) {
      if (flatIdx >= MAX_SHOWN) break

      const groupBox = document.createElement('div')
      groupBox.className = 'inline-result stack-sm'

      const gHead = document.createElement('div')
      gHead.className = 'row wrap'
      gHead.append(createIcon('globe', 13))
      const dName = document.createElement('strong')
      dName.className = 'mono truncate grow'
      dName.style.fontSize = '0.76rem'
      dName.textContent = domain
      dName.title = domain

      const dCnt = document.createElement('span')
      dCnt.className = 'muted mono'
      dCnt.style.fontSize = '0.75rem'
      dCnt.textContent = plural(items.length, 'cookie')

      const clrDomBtn = document.createElement('button')
      clrDomBtn.type = 'button'
      clrDomBtn.className = 'sm ghost'
      clrDomBtn.textContent = 'Clear Domain'
      clrDomBtn.disabled = state.busy
      clrDomBtn.addEventListener('click', async () => {
        state.busy = true
        opts.onRequestRerender()
        try {
          const res = await orca.plugin.request('cookies.clear', { domain })
          opts.onCookiesChanged(res.cookies)
          showToast(`Cleared cookies for ${domain}`, 'info')
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to clear domain cookies', 'err')
        } finally {
          state.busy = false
          opts.onRequestRerender()
        }
      })

      gHead.append(dName, dCnt, clrDomBtn)
      groupBox.append(gHead)

      for (const c of items) {
        if (flatIdx >= MAX_SHOWN) break
        const idx = flatIdx++

        const row = document.createElement('div')
        row.className = idx >= 40 ? 'row wrap card-divider cv-row' : 'row wrap card-divider'

        const infoCol = document.createElement('div')
        infoCol.className = 'grow'
        infoCol.style.minInlineSize = '0'

        const topLine = document.createElement('div')
        topLine.className = 'row wrap'
        topLine.style.gap = '4px'
        topLine.append(createIcon('cookie', 12))
        const nameEl = document.createElement('code')
        nameEl.className = 'mono'
        nameEl.style.fontWeight = '600'
        nameEl.textContent = c.name
        const valPreview = document.createElement('span')
        valPreview.className = 'mono muted truncate'
        valPreview.style.fontSize = '0.75rem'
        valPreview.textContent = `= ${truncateCodePoints(c.value, 32)}`
        topLine.append(nameEl, valPreview)

        const metaLine = document.createElement('div')
        metaLine.className = 'row wrap'
        metaLine.style.gap = '4px'
        const pathSpan = document.createElement('span')
        pathSpan.className = 'mono muted'
        pathSpan.style.fontSize = '0.75rem'
        pathSpan.textContent = `${c.path || '/'} · ${formatEpochShort(c.expiresAt)}`
        metaLine.append(pathSpan)

        if (c.secure) {
          const sb = document.createElement('span')
          sb.className = 'badge st-2xx'
          sb.append(createIcon('lock', 11))
          const sbTxt = document.createElement('span')
          sbTxt.textContent = 'Secure'
          sb.append(sbTxt)
          metaLine.append(sb)
        }
        if (c.httpOnly) {
          const hb = document.createElement('span')
          hb.className = 'badge m-PUT'
          hb.append(createIcon('lock', 11))
          const hbTxt = document.createElement('span')
          hbTxt.textContent = 'HttpOnly'
          hb.append(hbTxt)
          metaLine.append(hb)
        }
        if (c.hostOnly) {
          const hob = document.createElement('span')
          hob.className = 'badge m-HEAD'
          hob.textContent = 'Host-Only'
          metaLine.append(hob)
        }

        infoCol.append(topLine, metaLine)

        const cpValBtn = createIconButton({
          icon: 'copy',
          label: `Copy value of ${c.name}`,
          title: 'Copy cookie value',
          onClick: () => {
            void copyWithFeedback(cpValBtn, c.value, `Copied value for ${c.name}`)
          }
        })

        const editBtn = document.createElement('button')
        editBtn.type = 'button'
        editBtn.className = 'sm ghost'
        editBtn.textContent = 'Edit'
        editBtn.disabled = state.busy
        editBtn.addEventListener('click', () => {
          openEditForm(state, c)
          opts.onRequestRerender()
        })

        const delBtn = createIconButton({
          icon: 'close',
          label: `Delete cookie ${c.name} (${c.domain})`,
          disabled: state.busy,
          onClick: async () => {
            state.busy = true
            opts.onRequestRerender()
            try {
              const res = await orca.plugin.request('cookies.delete', {
                domain: c.domain,
                name: c.name,
                path: c.path
              })
              opts.onCookiesChanged(res.cookies)
            } catch (err) {
              showToast(err instanceof Error ? err.message : 'Failed to delete cookie', 'err')
            } finally {
              state.busy = false
              opts.onRequestRerender()
            }
          }
        })

        row.append(infoCol, cpValBtn, editBtn, delBtn)
        groupBox.append(row)
      }

      listHost.append(groupBox)
    }

    const totalMatched = groups.reduce((acc, [, arr]) => acc + arr.length, 0)
    if (totalMatched > MAX_SHOWN) {
      listHost.append(renderTruncationNotice(MAX_SHOWN, totalMatched, 'cookies'))
    }
  }

  const debouncedFilter = debounce(() => {
    state.domainFilter = filterInp.value
    renderGroups()
  }, 120)
  filterInp.addEventListener('input', debouncedFilter)
  renderGroups()

  liveCookiesRef = {
    root,
    refresh: (next) => {
      cookies = next
      renderGroups()
    }
  }

  return root
}
