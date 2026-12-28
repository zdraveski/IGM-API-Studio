import '../../protocol'
import { createEnvDot } from '../../shared/graphics'
import { createIcon } from '../../shared/icons'
import { showToast } from '../../shared/styles'
import type { AuthConfig, HttpDocument, WorkspaceSnapshot } from '../../shared/types'
import {
  confirmActionDialog,
  debounce,
  nextUid,
  plural,
  wireDeclarativeDialogClose
} from '../../shared/ui-components'

export interface EnvMatrixDialogOptions {
  doc: HttpDocument
  workspace: WorkspaceSnapshot | null
  focusVar?: string
  onWorkspaceUpdated?: () => void | Promise<void>
}

const TEMPLATE_TOKEN_RE = /\{\{\s*([A-Za-z0-9_.$:-]+)\s*\}\}/g
const SENSITIVE_KEY_RE = /(secret|token|key|password|passwd|auth|credential|private)/i

function collectTokensFromString(text: string | undefined, out: Set<string>): void {
  if (!text || !text.includes('{{')) return
  let m: RegExpExecArray | null
  TEMPLATE_TOKEN_RE.lastIndex = 0
  while ((m = TEMPLATE_TOKEN_RE.exec(text)) !== null) {
    const name = m[1].trim()
    if (name) out.add(name)
  }
}

function collectTokensFromAuth(auth: AuthConfig | undefined, out: Set<string>): void {
  if (!auth || auth.type === 'none' || auth.type === 'inherit') return
  if (auth.type === 'bearer') {
    collectTokensFromString(auth.token, out)
  } else if (auth.type === 'basic') {
    collectTokensFromString(auth.username, out)
    collectTokensFromString(auth.password, out)
  } else if (auth.type === 'apikey') {
    collectTokensFromString(auth.key, out)
    collectTokensFromString(auth.value, out)
  } else if (auth.type === 'oauth2') {
    collectTokensFromString(auth.tokenUrl, out)
    collectTokensFromString(auth.authUrl, out)
    collectTokensFromString(auth.deviceAuthUrl, out)
    collectTokensFromString(auth.redirectUri, out)
    collectTokensFromString(auth.clientId, out)
    collectTokensFromString(auth.clientSecret, out)
    collectTokensFromString(auth.refreshToken, out)
    collectTokensFromString(auth.scope, out)
    collectTokensFromString(auth.audience, out)
  } else if (auth.type === 'aws-sigv4') {
    collectTokensFromString(auth.accessKeyId, out)
    collectTokensFromString(auth.secretAccessKey, out)
    collectTokensFromString(auth.sessionToken, out)
    collectTokensFromString(auth.region, out)
    collectTokensFromString(auth.service, out)
  } else if (auth.type === 'digest') {
    collectTokensFromString(auth.username, out)
    collectTokensFromString(auth.password, out)
  } else if (auth.type === 'oauth1') {
    collectTokensFromString(auth.consumerKey, out)
    collectTokensFromString(auth.consumerSecret, out)
    collectTokensFromString(auth.token, out)
    collectTokensFromString(auth.tokenSecret, out)
  }
}

/**
 * Scans all requests in an `HttpDocument` (URL, headers, body, form fields, path params,
 * auth, defaultAuth, and file `@vars` values) for `{{var}}` placeholders that are NOT
 * defined in `@vars`, `resolvedVars`, `$dynamic` helpers, or `secretKeys`.
 */
export function findUnresolvedVarsInDocument(
  doc: HttpDocument,
  resolvedVars: Record<string, string>,
  secretKeys: string[]
): string[] {
  const fileVarKeys = new Set<string>()
  for (const v of doc.variables || []) {
    if (v.enabled && v.key.trim()) fileVarKeys.add(v.key.trim())
  }
  const secretSet = new Set(secretKeys || [])
  const unresolved = new Set<string>()

  const checkTokenSet = (tokens: Set<string>, localPathKeys: Set<string>) => {
    for (const key of tokens) {
      if (key.startsWith('$')) continue
      if (fileVarKeys.has(key)) continue
      if (localPathKeys.has(key)) continue
      if (secretSet.has(key)) continue
      if (Object.prototype.hasOwnProperty.call(resolvedVars, key)) continue
      unresolved.add(key)
    }
  }

  const globalTokens = new Set<string>()
  for (const v of doc.variables || []) {
    if (v.enabled) collectTokensFromString(v.value, globalTokens)
  }
  collectTokensFromAuth(doc.defaultAuth, globalTokens)
  checkTokenSet(globalTokens, new Set())

  for (const req of doc.requests || []) {
    const reqTokens = new Set<string>()
    const localPathKeys = new Set<string>()
    for (const p of req.pathParams || []) {
      if (p.enabled && p.key.trim()) {
        localPathKeys.add(p.key.trim())
        collectTokensFromString(p.value, reqTokens)
      }
    }
    collectTokensFromString(req.url, reqTokens)
    for (const h of req.headers || []) {
      if (h.enabled) {
        collectTokensFromString(h.key, reqTokens)
        collectTokensFromString(h.value, reqTokens)
      }
    }
    collectTokensFromString(req.body, reqTokens)
    collectTokensFromString(req.binaryFilePath, reqTokens)
    for (const f of req.formFields || []) {
      if (f.enabled) {
        collectTokensFromString(f.key, reqTokens)
        collectTokensFromString(f.value, reqTokens)
      }
    }
    collectTokensFromAuth(req.auth, reqTokens)
    checkTokenSet(reqTokens, localPathKeys)
  }

  return [...unresolved].sort((a, b) => a.localeCompare(b))
}

interface EnvColumnInfo {
  name: string
  source: 'dotenv' | 'http-client' | 'custom'
  isCustom: boolean
  isActive: boolean
}

/**
 * Opens the native `<dialog class="env-matrix-dialog" closedby="any">` Environment Matrix
 * with accessible `role="grid"` navigation, unresolved `{{var}}` detection & 1-click add,
 * masked secret rows, and inline custom environment editing via `env.saveCustom`.
 */
export function openEnvMatrixDialog(opts: EnvMatrixDialogOptions): void {
  const { doc, workspace } = opts
  const previouslyFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null

  const activeEnvName = workspace?.activeEnv || 'default'
  const rawCustomEnvs: Record<string, Record<string, string>> = {}
  for (const [envName, vars] of Object.entries(workspace?.customEnvs || {})) {
    rawCustomEnvs[envName] = { ...vars }
  }

  const profiles = workspace?.environments || []
  const columns: EnvColumnInfo[] = []
  const seenCols = new Set<string>()
  const addCol = (name: string, source: 'dotenv' | 'http-client' | 'custom', isCustom: boolean) => {
    if (seenCols.has(name)) return
    seenCols.add(name)
    columns.push({ name, source, isCustom, isActive: name === activeEnvName })
  }

  for (const p of profiles) {
    const isCustom =
      p.source === 'custom' || Object.prototype.hasOwnProperty.call(rawCustomEnvs, p.name)
    addCol(p.name, p.source, isCustom)
  }
  for (const cname of Object.keys(rawCustomEnvs)) {
    addCol(cname, 'custom', true)
  }
  if (columns.length === 0) {
    addCol(activeEnvName, 'custom', true)
    rawCustomEnvs[activeEnvName] = {}
  }

  // Ensure there is always a target custom env for 1-click "+ Add to custom env"
  const resolveTargetCustomEnv = (): string => {
    const activeCol = columns.find((c) => c.name === activeEnvName && c.isCustom)
    if (activeCol) return activeCol.name
    const anyCustom = columns.find((c) => c.isCustom)
    if (anyCustom) return anyCustom.name
    const createdName = 'custom'
    if (!Object.prototype.hasOwnProperty.call(rawCustomEnvs, createdName)) {
      rawCustomEnvs[createdName] = {}
      addCol(createdName, 'custom', true)
    }
    return createdName
  }

  const baseVarsByEnv = new Map<string, Record<string, string>>()
  for (const p of profiles) {
    baseVarsByEnv.set(p.name, { ...p.variables })
  }

  const draftCustomVars = new Map<string, Record<string, string>>()
  for (const [k, v] of Object.entries(rawCustomEnvs)) {
    draftCustomVars.set(k, { ...v })
  }
  const dirtyCustomEnvs = new Set<string>()
  const addedRowKeys = new Set<string>()
  const secretKeys = [...(workspace?.secretKeys || [])].sort((a, b) => a.localeCompare(b))
  const fileVarKeys = new Set(
    (doc.variables || []).filter((v) => v.enabled && v.key.trim()).map((v) => v.key.trim())
  )

  const getEffectiveEnvVars = (envName: string): Record<string, string> => {
    const base = baseVarsByEnv.get(envName) || {}
    const custom = draftCustomVars.get(envName)
    return custom ? { ...base, ...custom } : base
  }

  const computeUnresolved = (): string[] =>
    findUnresolvedVarsInDocument(doc, getEffectiveEnvVars(activeEnvName), secretKeys)

  const collectAllVariableKeys = (): string[] => {
    const keys = new Set<string>()
    for (const col of columns) {
      for (const k of Object.keys(getEffectiveEnvVars(col.name))) keys.add(k)
    }
    for (const k of addedRowKeys) keys.add(k)
    const unresolved = computeUnresolved()
    for (const k of unresolved) keys.add(k)

    const unresolvedSet = new Set(unresolved)
    return [...keys].sort((a, b) => {
      const au = unresolvedSet.has(a) ? 0 : 1
      const bu = unresolvedSet.has(b) ? 0 : 1
      if (au !== bu) return au - bu
      return a.localeCompare(b)
    })
  }

  let filterText = ''
  let saving = false

  const dlg = document.createElement('dialog')
  dlg.className = 'env-matrix-dialog'
  dlg.setAttribute('closedby', 'closerequest')
  const titleId = nextUid('env-matrix-title')
  dlg.setAttribute('aria-labelledby', titleId)

  // --- Header ---
  const head = document.createElement('div')
  head.className = 'env-matrix-head'
  head.append(createIcon('table', 16))

  const titleEl = document.createElement('h1')
  titleEl.id = titleId
  titleEl.className = 'dialog-title grow'
  titleEl.textContent = 'Environment Matrix'

  const filterInp = document.createElement('input')
  filterInp.type = 'search'
  filterInp.placeholder = 'Filter variables…'
  filterInp.setAttribute('aria-label', 'Filter environment variables')
  filterInp.style.inlineSize = '180px'

  const addVarBtn = document.createElement('button')
  addVarBtn.type = 'button'
  addVarBtn.className = 'sm'
  addVarBtn.append(createIcon('plus', 12))
  const avTxt = document.createElement('span')
  avTxt.textContent = 'Add Variable'
  addVarBtn.append(avTxt)

  const closeTopBtn = document.createElement('button')
  closeTopBtn.type = 'button'
  closeTopBtn.className = 'sm ghost icon-btn'
  closeTopBtn.setAttribute('aria-label', 'Close Environment Matrix')
  closeTopBtn.append(createIcon('close', 14))
  wireDeclarativeDialogClose(closeTopBtn, dlg)

  head.append(titleEl, filterInp, addVarBtn, closeTopBtn)

  // --- Body ---
  const bodyEl = document.createElement('div')
  bodyEl.className = 'env-matrix-body'

  const addVarBar = document.createElement('div')
  addVarBar.className = 'row wrap'
  addVarBar.style.display = 'none'
  const newKeyInp = document.createElement('input')
  newKeyInp.type = 'text'
  newKeyInp.className = 'mono'
  newKeyInp.placeholder = 'VARIABLE_NAME'
  newKeyInp.setAttribute('aria-label', 'New variable key')
  const newValInp = document.createElement('input')
  newValInp.type = 'text'
  newValInp.className = 'mono grow'
  newValInp.placeholder = 'Initial value'
  newValInp.setAttribute('aria-label', 'New variable value')
  const confirmAddBtn = document.createElement('button')
  confirmAddBtn.type = 'button'
  confirmAddBtn.className = 'sm'
  confirmAddBtn.textContent = 'Add Row'
  const cancelAddBtn = document.createElement('button')
  cancelAddBtn.type = 'button'
  cancelAddBtn.className = 'sm ghost'
  cancelAddBtn.textContent = 'Cancel'
  addVarBar.append(newKeyInp, newValInp, confirmAddBtn, cancelAddBtn)

  const warnSlot = document.createElement('div')
  const tableSlot = document.createElement('div')
  tableSlot.className = 'stack-sm'
  tableSlot.style.cssText = 'flex:1 1 auto;min-block-size:0;display:flex;flex-direction:column;'

  bodyEl.append(addVarBar, warnSlot, tableSlot)

  // --- Footer ---
  const foot = document.createElement('div')
  foot.className = 'env-matrix-foot'

  const footHint = document.createElement('span')
  footHint.className = 'muted grow'
  footHint.style.fontSize = '0.75rem'
  footHint.textContent =
    'File-backed (.env / http-client) cells are read-only. Custom environment edits save to workspace storage.'

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.textContent = 'Close'
  wireDeclarativeDialogClose(cancelBtn, dlg)

  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'primary'
  saveBtn.disabled = true
  saveBtn.textContent = 'Save Changes'

  foot.append(footHint, cancelBtn, saveBtn)
  dlg.append(head, bodyEl, foot)

  let switching = false

  const mapsEqual = (a: Record<string, string>, b: Record<string, string>): boolean => {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    if (ka.length !== kb.length) return false
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false
    }
    return true
  }

  const setInteractiveDisabled = (disabled: boolean) => {
    addVarBtn.disabled = disabled
    confirmAddBtn.disabled = disabled
    for (const el of Array.from(
      tableSlot.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')
    )) {
      el.disabled = disabled
    }
  }

  const syncSaveBtn = () => {
    saveBtn.disabled = saving || switching || dirtyCustomEnvs.size === 0
    saveBtn.textContent = saving
      ? 'Saving…'
      : dirtyCustomEnvs.size > 0
        ? `Save Changes (${plural(dirtyCustomEnvs.size, 'env')})`
        : 'Save Changes'
  }

  const ensureKeyInCustomEnv = (key: string, initialValue = '') => {
    const targetEnv = resolveTargetCustomEnv()
    const map = draftCustomVars.get(targetEnv) || {}
    if (!Object.prototype.hasOwnProperty.call(map, key)) {
      map[key] = initialValue
    }
    draftCustomVars.set(targetEnv, map)
    dirtyCustomEnvs.add(targetEnv)
    addedRowKeys.add(key)
    syncSaveBtn()
    renderGrid(key, targetEnv)
  }

  addVarBtn.addEventListener('click', () => {
    addVarBar.style.display = ''
    newKeyInp.focus()
  })
  cancelAddBtn.addEventListener('click', () => {
    addVarBar.style.display = 'none'
    newKeyInp.value = ''
    newValInp.value = ''
  })
  const commitAddNewVar = () => {
    const key = newKeyInp.value.trim()
    if (!key) {
      showToast('Enter a variable name first.', 'warn')
      newKeyInp.focus()
      return
    }
    const val = newValInp.value
    addVarBar.style.display = 'none'
    newKeyInp.value = ''
    newValInp.value = ''
    ensureKeyInCustomEnv(key, val)
  }
  confirmAddBtn.addEventListener('click', commitAddNewVar)
  newValInp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      commitAddNewVar()
    }
  })

  saveBtn.addEventListener('click', async () => {
    if (saving || switching || dirtyCustomEnvs.size === 0) return
    saving = true
    syncSaveBtn()
    setInteractiveDisabled(true)
    try {
      const targets = [...dirtyCustomEnvs]
      const snapshots = new Map<string, Record<string, string>>()
      for (const envName of targets) {
        snapshots.set(envName, { ...(draftCustomVars.get(envName) || {}) })
      }
      for (const envName of targets) {
        const snap = snapshots.get(envName) || {}
        await orca.plugin.request('env.saveCustom', { name: envName, variables: snap })
        const current = draftCustomVars.get(envName) || {}
        if (mapsEqual(current, snap)) {
          dirtyCustomEnvs.delete(envName)
        }
      }
      showToast(`Saved ${plural(targets.length, 'custom environment')}`, 'ok')
      await opts.onWorkspaceUpdated?.()
      if (dirtyCustomEnvs.size === 0) {
        dlg.close('saved')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save custom environments', 'err')
    } finally {
      saving = false
      setInteractiveDisabled(false)
      syncSaveBtn()
    }
  })

  let pendingFocusAction: (() => void) | null = null

  const renderGrid = (focusVarKey?: string, focusEnvName?: string, highlightTarget = false) => {
    warnSlot.textContent = ''
    tableSlot.textContent = ''
    pendingFocusAction = null

    const unresolved = computeUnresolved()
    const unresolvedSet = new Set(unresolved)

    if (unresolved.length > 0) {
      const warn = document.createElement('div')
      warn.className = 'field-warn'
      warn.setAttribute('role', 'status')
      warn.append(createIcon('alertTriangle', 14))
      const txt = document.createElement('span')
      txt.className = 'grow'
      txt.textContent = `${plural(unresolved.length, 'unresolved placeholder')} in active env "${activeEnvName}": ${unresolved.map((k) => `{{${k}}}`).join(', ')}`
      const addAllBtn = document.createElement('button')
      addAllBtn.type = 'button'
      addAllBtn.className = 'sm'
      addAllBtn.textContent = '+ Add All to Custom Env'
      addAllBtn.addEventListener('click', () => {
        const targetEnv = resolveTargetCustomEnv()
        const map = draftCustomVars.get(targetEnv) || {}
        for (const k of unresolved) {
          if (!Object.prototype.hasOwnProperty.call(map, k)) map[k] = ''
          addedRowKeys.add(k)
        }
        draftCustomVars.set(targetEnv, map)
        dirtyCustomEnvs.add(targetEnv)
        syncSaveBtn()
        renderGrid(unresolved[0], targetEnv)
      })
      warn.append(txt, addAllBtn)
      warnSlot.append(warn)
    }

    const q = filterText.trim().toLowerCase()
    const allKeys = collectAllVariableKeys().filter((k) => !q || k.toLowerCase().includes(q))
    const visibleSecrets = secretKeys.filter((k) => !q || k.toLowerCase().includes(q))

    const wrapper = document.createElement('div')
    wrapper.className = 'table-wrapper'
    wrapper.tabIndex = 0
    wrapper.setAttribute('role', 'region')
    wrapper.setAttribute('aria-label', 'Environment variables matrix')

    const table = document.createElement('table')
    table.className = 'data-table'
    table.setAttribute('role', 'grid')

    const caption = document.createElement('caption')
    caption.textContent = `${plural(allKeys.length, 'variable')} · ${plural(visibleSecrets.length, 'encrypted secret')} across ${plural(columns.length, 'environment')}`
    table.append(caption)

    const thead = document.createElement('thead')
    const headTr = document.createElement('tr')
    headTr.setAttribute('role', 'row')

    const varTh = document.createElement('th')
    varTh.scope = 'col'
    varTh.setAttribute('role', 'columnheader')
    varTh.textContent = 'Variable'
    headTr.append(varTh)

    for (const col of columns) {
      const th = document.createElement('th')
      th.scope = 'col'
      th.setAttribute('role', 'columnheader')
      const colHead = document.createElement('div')
      colHead.className = 'row'
      colHead.style.gap = '5px'

      const nameSpan = document.createElement('span')
      nameSpan.className = 'mono'
      nameSpan.textContent = col.name
      colHead.append(createEnvDot(col.name), nameSpan)

      if (col.isActive) {
        const ab = document.createElement('span')
        ab.className = 'badge st-2xx'
        ab.textContent = 'Active'
        colHead.append(ab)
      } else {
        const useBtn = document.createElement('button')
        useBtn.type = 'button'
        useBtn.className = 'sm ghost'
        useBtn.style.padding = '1px 5px'
        useBtn.textContent = 'Use'
        useBtn.disabled = saving || switching
        useBtn.title = `Switch active environment to ${col.name}`
        useBtn.addEventListener('click', async () => {
          if (saving || switching) return
          if (dirtyCustomEnvs.size > 0) {
            const ok = await confirmActionDialog({
              title: 'Discard unsaved environment changes?',
              message: `Switching active environment to "${col.name}" will close the Environment Matrix and discard unsaved edits in ${plural(dirtyCustomEnvs.size, 'custom environment')}.`,
              confirmLabel: 'Discard & Switch',
              danger: true
            })
            if (!ok) return
          }
          switching = true
          setInteractiveDisabled(true)
          syncSaveBtn()
          try {
            await orca.plugin.request('env.select', { name: col.name })
            showToast(`Switched active environment to ${col.name}`, 'ok')
            await opts.onWorkspaceUpdated?.()
            dlg.close('switched')
          } catch (err) {
            showToast(err instanceof Error ? err.message : 'Failed to switch environment', 'err')
          } finally {
            switching = false
            setInteractiveDisabled(false)
            syncSaveBtn()
          }
        })
        colHead.append(useBtn)
      }

      const srcTag = document.createElement('span')
      srcTag.className = 'muted'
      srcTag.style.fontSize = '0.75rem'
      srcTag.textContent = col.isCustom ? 'custom' : col.source
      colHead.append(srcTag)

      th.append(colHead)
      headTr.append(th)
    }

    thead.append(headTr)
    table.append(thead)

    const tbody = document.createElement('tbody')
    const gridRows: HTMLElement[][] = []
    let inputToFocus: HTMLInputElement | null = null
    let rowToHighlight: HTMLTableRowElement | null = null
    let cellToFocus: HTMLElement | null = null
    let rowIdx = 0

    for (const key of allKeys) {
      const tr = document.createElement('tr')
      tr.setAttribute('role', 'row')
      if (rowIdx >= 40) tr.className = 'cv-row'
      rowIdx += 1
      const isFocusedRow = Boolean(focusVarKey && key === focusVarKey)
      if (isFocusedRow) {
        rowToHighlight = tr
        if (highlightTarget) {
          tr.style.background = 'var(--as-info-bg)'
          tr.style.boxShadow = 'inset 0 0 0 2px var(--as-primary)'
        }
      }

      const rowCells: HTMLElement[] = []

      const th = document.createElement('th')
      th.scope = 'row'
      th.setAttribute('role', 'rowheader')
      const keyWrap = document.createElement('div')
      keyWrap.className = 'row'
      keyWrap.style.gap = '5px'
      const kSpan = document.createElement('span')
      kSpan.textContent = key
      keyWrap.append(kSpan)

      if (unresolvedSet.has(key)) {
        const mb = document.createElement('span')
        mb.className = 'badge st-4xx'
        mb.textContent = 'Missing'
        keyWrap.append(mb)
      } else if (fileVarKeys.has(key)) {
        const fb = document.createElement('span')
        fb.className = 'badge m-HEAD'
        fb.textContent = '@var'
        keyWrap.append(fb)
      }
      th.append(keyWrap)
      tr.append(th)

      const isSensitive = SENSITIVE_KEY_RE.test(key)

      for (const col of columns) {
        const td = document.createElement('td')
        td.setAttribute('role', 'gridcell')
        td.tabIndex = -1

        const envVars = getEffectiveEnvVars(col.name)
        const hasVal = Object.prototype.hasOwnProperty.call(envVars, key)
        const val = hasVal ? envVars[key] : ''
        const isMissingHere = (!hasVal || val === '') && unresolvedSet.has(key)
        if (isMissingHere) td.classList.add('env-matrix-cell-missing')

        if (col.isCustom) {
          const inp = document.createElement('input')
          inp.type = isSensitive ? 'password' : 'text'
          inp.value = val
          inp.disabled = saving || switching
          inp.placeholder = isMissingHere ? 'Enter value…' : '(unset)'
          inp.setAttribute('aria-label', `${key} in environment ${col.name}`)
          inp.addEventListener('input', () => {
            const map = draftCustomVars.get(col.name) || {}
            map[key] = inp.value
            draftCustomVars.set(col.name, map)
            dirtyCustomEnvs.add(col.name)
            td.classList.toggle('env-matrix-cell-missing', inp.value === '' && unresolvedSet.has(key))
            syncSaveBtn()
          })
          inp.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              td.focus()
            }
          })
          if (
            focusVarKey === key &&
            (focusEnvName ? focusEnvName === col.name : col.isActive || !inputToFocus)
          ) {
            inputToFocus = inp
          }
          td.append(inp)
        } else {
          const cellBox = document.createElement('div')
          cellBox.className = 'row'
          cellBox.style.gap = '6px'
          const span = document.createElement('span')
          span.className = hasVal ? 'mono truncate grow' : 'muted grow'
          span.textContent = hasVal ? (isSensitive ? '••••' : val) : '—'
          if (hasVal && !isSensitive && val.length > 24) span.title = val
          cellBox.append(span)

          if (isMissingHere && col.isActive) {
            const addHereBtn = document.createElement('button')
            addHereBtn.type = 'button'
            addHereBtn.className = 'sm ghost'
            addHereBtn.textContent = '+ Add to custom env'
            addHereBtn.addEventListener('click', () => ensureKeyInCustomEnv(key, ''))
            cellBox.append(addHereBtn)
          }
          td.append(cellBox)
        }

        if (isFocusedRow && (col.isActive || !cellToFocus)) {
          cellToFocus = td
        }

        rowCells.push(td)
        tr.append(td)
      }

      gridRows.push(rowCells)
      tbody.append(tr)
    }

    // Encrypted Secrets Section (masked across all environments)
    for (const secKey of visibleSecrets) {
      const tr = document.createElement('tr')
      tr.setAttribute('role', 'row')
      if (rowIdx >= 40) tr.className = 'cv-row'
      rowIdx += 1
      const isFocusedSecret = Boolean(focusVarKey && secKey === focusVarKey)
      if (isFocusedSecret) {
        rowToHighlight = tr
        if (highlightTarget) {
          tr.style.background = 'var(--as-info-bg)'
          tr.style.boxShadow = 'inset 0 0 0 2px var(--as-primary)'
        }
      }

      const rowCells: HTMLElement[] = []

      const th = document.createElement('th')
      th.scope = 'row'
      th.setAttribute('role', 'rowheader')
      const keyWrap = document.createElement('div')
      keyWrap.className = 'row'
      keyWrap.style.gap = '5px'
      keyWrap.append(createIcon('lock', 12))
      const kSpan = document.createElement('span')
      kSpan.textContent = secKey
      const sb = document.createElement('span')
      sb.className = 'badge m-PUT'
      sb.textContent = 'Secret'
      keyWrap.append(kSpan, sb)
      th.append(keyWrap)
      tr.append(th)

      for (const _col of columns) {
        const td = document.createElement('td')
        td.setAttribute('role', 'gridcell')
        td.tabIndex = -1
        const mask = document.createElement('span')
        mask.className = 'mono muted'
        mask.textContent = '••••'
        mask.setAttribute('aria-label', `Encrypted secret ${secKey}`)
        td.append(mask)
        if (isFocusedSecret && !cellToFocus) {
          cellToFocus = td
        }
        rowCells.push(td)
        tr.append(td)
      }

      gridRows.push(rowCells)
      tbody.append(tr)
    }

    if (allKeys.length === 0 && visibleSecrets.length === 0) {
      const tr = document.createElement('tr')
      const td = document.createElement('td')
      td.colSpan = columns.length + 1
      td.className = 'muted'
      td.style.padding = '16px'
      td.textContent = q
        ? `No variables or secrets matching "${filterText}".`
        : 'No environment variables defined yet. Click Add Variable above.'
      tr.append(td)
      tbody.append(tr)
    }

    // Roving grid keyboard navigation (NEVER hijacks arrows inside inputs/selects)
    if (gridRows[0]?.[0]) {
      gridRows[0][0].tabIndex = 0
    }
    table.addEventListener('keydown', (e) => {
      const origin = e.composedPath()[0] as Element | undefined
      if (origin?.matches(':read-write, select')) return

      const cell = (e.target as HTMLElement | null)?.closest<HTMLElement>('[role="gridcell"]')
      if (!cell) return

      let rIdx = -1
      let cIdx = -1
      for (let r = 0; r < gridRows.length; r++) {
        const c = gridRows[r].indexOf(cell)
        if (c >= 0) {
          rIdx = r
          cIdx = c
          break
        }
      }
      if (rIdx < 0 || cIdx < 0) return

      const moveTo = (nr: number, nc: number) => {
        const clampedR = Math.max(0, Math.min(gridRows.length - 1, nr))
        const clampedC = Math.max(0, Math.min(gridRows[clampedR].length - 1, nc))
        const nextCell = gridRows[clampedR]?.[clampedC]
        if (!nextCell) return
        cell.tabIndex = -1
        nextCell.tabIndex = 0
        nextCell.focus()
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault()
        moveTo(rIdx, cIdx + 1)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        moveTo(rIdx, cIdx - 1)
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        moveTo(rIdx + 1, cIdx)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        moveTo(rIdx - 1, cIdx)
      } else if (e.key === 'Home') {
        e.preventDefault()
        moveTo(rIdx, 0)
      } else if (e.key === 'End') {
        e.preventDefault()
        moveTo(rIdx, gridRows[rIdx].length - 1)
      } else if (e.key === 'Enter') {
        const innerInput = cell.querySelector<HTMLElement>('input, button')
        if (innerInput) {
          e.preventDefault()
          innerInput.focus()
        }
      }
    })

    table.append(tbody)
    wrapper.append(table)
    tableSlot.append(wrapper)

    const targetIsUnresolved = Boolean(
      focusVarKey &&
        (unresolvedSet.has(focusVarKey) ||
          (!rowToHighlight && !visibleSecrets.includes(focusVarKey)))
    )

    const applyFocus = () => {
      if (rowToHighlight) {
        rowToHighlight.scrollIntoView({ block: 'center', behavior: 'auto' })
      }
      if (inputToFocus) {
        inputToFocus.focus()
        inputToFocus.select()
      } else if (focusVarKey && targetIsUnresolved) {
        addVarBar.style.display = ''
        newKeyInp.value = focusVarKey
        newValInp.focus()
        newValInp.select()
      } else if (cellToFocus) {
        if (gridRows[0]?.[0] && gridRows[0][0] !== cellToFocus) {
          gridRows[0][0].tabIndex = -1
        }
        cellToFocus.tabIndex = 0
        cellToFocus.focus()
      }
    }

    if (dlg.open) {
      applyFocus()
    } else if (focusVarKey) {
      pendingFocusAction = applyFocus
    }
  }

  const debouncedFilter = debounce(() => {
    filterText = filterInp.value
    renderGrid()
  }, 120)
  filterInp.addEventListener('input', debouncedFilter)

  dlg.addEventListener('cancel', (e) => {
    const active = document.activeElement
    if (active instanceof HTMLInputElement && tableSlot.contains(active)) {
      e.preventDefault()
      active.closest<HTMLElement>('[role="gridcell"]')?.focus()
    }
  })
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

  const initialFocusVar = opts.focusVar?.trim() || undefined
  renderGrid(initialFocusVar, undefined, Boolean(initialFocusVar))
  syncSaveBtn()
  document.body.append(dlg)
  dlg.showModal()
  if (pendingFocusAction) {
    ;(pendingFocusAction as () => void)()
    pendingFocusAction = null
  }
}

export const openEnvMatrixModal = openEnvMatrixDialog
