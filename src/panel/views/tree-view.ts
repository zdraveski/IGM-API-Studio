import '../../protocol'
import { createEmptyStateGraphic } from '../../shared/graphics'
import { createIcon, type IconName } from '../../shared/icons'
import { showToast } from '../../shared/styles'
import type {
  WorkspaceGraphqlFile,
  WorkspaceHttpFile,
  WorkspaceProtoFile,
  WorkspaceSnapshot
} from '../../shared/types'
import { createIconButton, debounce, methodBadgeClass, plural } from '../../shared/ui-components'

export interface WorkspaceTreeState {
  filterText: string
  expandedIds: Set<string>
  focusedId: string
  activeId: string
  sendingKeys: Set<string>
}

export interface WorkspaceTreeOptions {
  state: WorkspaceTreeState
  workspace: WorkspaceSnapshot | null
  onOpenHttpFile?: (relativePath: string) => void | Promise<void>
  onOpenRequest?: (relativePath: string, requestIndex: number) => void | Promise<void>
  onSendRequest?: (relativePath: string, requestIndex: number) => void | Promise<void>
  onOpenGraphqlFile?: (relativePath: string, operationName?: string) => void | Promise<void>
  onOpenProtoFile?: (relativePath: string) => void | Promise<void>
  onLaunchSandbox?: () => void | Promise<void>
  onNewHttp?: () => void | Promise<void>
  onOpenGuide?: () => void
}

export function createWorkspaceTreeState(): WorkspaceTreeState {
  return {
    filterText: '',
    expandedIds: new Set<string>(),
    focusedId: '',
    activeId: '',
    sendingKeys: new Set<string>()
  }
}

function splitPathParts(relPath: string): { dir: string; base: string } {
  const norm = String(relPath ?? '').replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  if (idx < 0) return { dir: '', base: norm }
  return { dir: norm.slice(0, idx + 1), base: norm.slice(idx + 1) }
}

function gqlKindBadge(kind: 'query' | 'mutation' | 'subscription'): {
  label: string
  cls: string
} {
  if (kind === 'mutation') return { label: 'M', cls: 'm-POST' }
  if (kind === 'subscription') return { label: 'S', cls: 'm-PATCH' }
  return { label: 'Q', cls: 'm-GET' }
}

function getVisibleTreeItems(treeEl: HTMLElement): HTMLLIElement[] {
  const result: HTMLLIElement[] = []
  const walkList = (ul: Element) => {
    for (const child of Array.from(ul.children)) {
      if (child.tagName !== 'LI' || child.getAttribute('role') !== 'treeitem') continue
      const li = child as HTMLLIElement
      result.push(li)
      if (li.getAttribute('aria-expanded') === 'true') {
        const subGroup = Array.from(li.children).find(
          (el) => el.getAttribute('role') === 'group' && !el.hasAttribute('hidden')
        )
        if (subGroup) walkList(subGroup)
      }
    }
  }
  walkList(treeEl)
  return result
}

function syncTreeRovingTabindex(treeEl: HTMLElement, state: WorkspaceTreeState): void {
  const visible = getVisibleTreeItems(treeEl)
  if (visible.length === 0) return
  let target = visible.find((el) => el.dataset.treeId === state.focusedId)
  if (!target) {
    target = visible.find((el) => el.dataset.treeId === state.activeId) || visible[0]
    state.focusedId = target.dataset.treeId || ''
  }
  for (const li of Array.from(treeEl.querySelectorAll<HTMLLIElement>('[role="treeitem"]'))) {
    li.tabIndex = li === target ? 0 : -1
  }
}

export function renderWorkspaceTree(opts: WorkspaceTreeOptions): HTMLElement {
  const { state, workspace } = opts
  const root = document.createElement('div')
  root.className = 'stack-sm'

  const httpFiles: WorkspaceHttpFile[] = workspace?.files || []
  const gqlFiles: WorkspaceGraphqlFile[] = workspace?.graphqlFiles || []
  const protoFiles: WorkspaceProtoFile[] = workspace?.protoFiles || []
  const totalCount = httpFiles.length + gqlFiles.length + protoFiles.length

  if (totalCount === 0) {
    const actions: Array<{
      label: string
      icon?: IconName
      primary?: boolean
      onClick: () => void
    }> = []
    if (opts.onLaunchSandbox) {
      actions.push({
        label: 'Launch Sandbox',
        icon: 'rocket',
        primary: true,
        onClick: () => void opts.onLaunchSandbox?.()
      })
    }
    if (opts.onNewHttp) {
      actions.push({
        label: 'New .http File',
        icon: 'plus',
        onClick: () => void opts.onNewHttp?.()
      })
    }
    if (opts.onOpenGuide) {
      actions.push({
        label: 'Open Guide',
        icon: 'bookOpen',
        onClick: () => opts.onOpenGuide?.()
      })
    }
    const empty = createEmptyStateGraphic('workspace', {
      title: 'Your Git-native API workbench',
      subtitle:
        'Create a .http collection, scan repo routes, or launch a live local sandbox in 1 click.',
      ...(actions.length > 0 ? { actions } : {})
    })
    empty.classList.add('card')
    root.append(empty)
    return root
  }

  const filterBar = document.createElement('div')
  filterBar.className = 'filter-bar'
  const searchInp = document.createElement('input')
  searchInp.type = 'search'
  searchInp.className = 'grow'
  searchInp.placeholder = 'Filter .http, .graphql, .proto or requests…'
  searchInp.setAttribute('aria-label', 'Filter workspace API tree')
  searchInp.value = state.filterText
  filterBar.append(searchInp)
  root.append(filterBar)

  const treeHost = document.createElement('div')
  treeHost.className = 'stack-sm'
  root.append(treeHost)

  const openHttpFile = async (relativePath: string) => {
    try {
      if (opts.onOpenHttpFile) {
        await opts.onOpenHttpFile(relativePath)
      } else {
        const res = await orca.plugin.request('workspace.openFile', { relativePath })
        if (!res.opened) showToast('Could not open file in editor.', 'warn')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to open file', 'err')
    }
  }

  const openRequest = async (relativePath: string, requestIndex: number) => {
    try {
      if (opts.onOpenRequest) {
        await opts.onOpenRequest(relativePath, requestIndex)
      } else {
        const res = await orca.plugin.request('workspace.openRequest', { relativePath, requestIndex })
        if (!res.opened) showToast('Could not open request in editor.', 'warn')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to open request', 'err')
    }
  }

  const sendRequest = async (relativePath: string, requestIndex: number) => {
    const key = `${relativePath}#${requestIndex}`
    if (state.sendingKeys.has(key)) return
    state.sendingKeys.add(key)
    renderTreeContent()
    try {
      if (opts.onSendRequest) {
        await opts.onSendRequest(relativePath, requestIndex)
      } else {
        const res = await orca.plugin.request(
          'http.sendFromFile',
          {
            relativePath,
            requestIndex,
            ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
          },
          { timeoutMs: 120_000 }
        )
        showToast(
          `${res.entry.method} ${res.entry.name}: ${res.response.status || 'ERR'} (${res.response.timing.totalMs} ms)`,
          res.response.ok ? 'ok' : 'err'
        )
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Request failed', 'err')
    } finally {
      state.sendingKeys.delete(key)
      renderTreeContent()
    }
  }

  const openGraphqlFile = async (relativePath: string, operationName?: string) => {
    try {
      if (opts.onOpenGraphqlFile) {
        await opts.onOpenGraphqlFile(relativePath, operationName)
      } else {
        const res = await orca.plugin.request('workspace.openFile', { relativePath })
        if (!res.opened) showToast('Could not open GraphQL file in editor.', 'warn')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to open GraphQL file', 'err')
    }
  }

  const openProtoFile = async (relativePath: string) => {
    try {
      if (opts.onOpenProtoFile) {
        await opts.onOpenProtoFile(relativePath)
      } else {
        const res = await orca.plugin.request('workspace.openFile', { relativePath })
        if (!res.opened) showToast('Could not open .proto file in editor.', 'warn')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to open .proto file', 'err')
    }
  }

  const renderTreeContent = (refocusId?: string) => {
    treeHost.textContent = ''
    const q = state.filterText.trim().toLowerCase()

    const matchingHttp = httpFiles
      .filter((f): f is WorkspaceHttpFile => Boolean(f))
      .map((f) => {
        const relPath = String(f.relativePath ?? '')
        const fileHit = !q || relPath.toLowerCase().includes(q)
        const matchingReqs = (Array.isArray(f.requests) ? f.requests : [])
          .map((req, idx) => ({ req, idx }))
          .filter(
            ({ req }) =>
              fileHit ||
              String(req?.name ?? '').toLowerCase().includes(q) ||
              String(req?.method ?? '').toLowerCase().includes(q) ||
              String(req?.url ?? '').toLowerCase().includes(q)
          )
        if (!fileHit && matchingReqs.length === 0) return null
        return { file: f, reqs: matchingReqs }
      })
      .filter((x): x is { file: WorkspaceHttpFile; reqs: { req: WorkspaceHttpFile['requests'][number]; idx: number }[] } => Boolean(x))

    const matchingGql = gqlFiles
      .filter((f): f is WorkspaceGraphqlFile => Boolean(f))
      .map((f) => {
        const relPath = String(f.relativePath ?? '')
        const fileHit = !q || relPath.toLowerCase().includes(q)
        const ops = (Array.isArray(f.operations) ? f.operations : []).filter(
          (op) =>
            fileHit ||
            String(op?.name ?? '').toLowerCase().includes(q) ||
            String(op?.kind ?? '').toLowerCase().includes(q)
        )
        if (!fileHit && ops.length === 0) return null
        return { file: f, ops }
      })
      .filter((x): x is { file: WorkspaceGraphqlFile; ops: WorkspaceGraphqlFile['operations'] } => Boolean(x))

    const matchingProtos = protoFiles.filter(
      (p) => !q || p.relativePath.toLowerCase().includes(q) || p.name.toLowerCase().includes(q)
    )

    if (matchingHttp.length === 0 && matchingGql.length === 0 && matchingProtos.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'empty-state card'
      empty.textContent = `No files or requests matching "${state.filterText}".`
      treeHost.append(empty)
      return
    }

    const tree = document.createElement('ul')
    tree.className = 'api-tree'
    tree.setAttribute('role', 'tree')
    tree.setAttribute('aria-label', 'Workspace API files and operations')

    let flatIdx = 0
    const nextRowClass = (base: string) => {
      const idx = flatIdx++
      return idx >= 40 ? `${base} cv-row` : base
    }

    const toggleExpand = (nodeId: string, expand?: boolean) => {
      const next = expand ?? !state.expandedIds.has(nodeId)
      if (next) state.expandedIds.add(nodeId)
      else state.expandedIds.delete(nodeId)
      state.focusedId = nodeId
      renderTreeContent(nodeId)
    }

    const activateByNode = (li: HTMLLIElement) => {
      const kind = li.dataset.nodeKind
      const rel = li.dataset.relPath || ''
      const nodeId = li.dataset.treeId || ''
      state.activeId = nodeId
      state.focusedId = nodeId
      if (kind === 'http-file') {
        void openHttpFile(rel)
      } else if (kind === 'http-req') {
        const idx = Number(li.dataset.reqIndex || '0')
        void openRequest(rel, idx)
      } else if (kind === 'gql-file') {
        void openGraphqlFile(rel)
      } else if (kind === 'gql-op') {
        void openGraphqlFile(rel, li.dataset.opName || undefined)
      } else if (kind === 'proto-file') {
        void openProtoFile(rel)
      }
      renderTreeContent(nodeId)
    }

    const baseCounts = new Map<string, number>()
    for (const f of httpFiles) {
      const b = splitPathParts(f.relativePath).base.toLowerCase()
      baseCounts.set(b, (baseCounts.get(b) || 0) + 1)
    }
    for (const f of gqlFiles) {
      const b = splitPathParts(f.relativePath).base.toLowerCase()
      baseCounts.set(b, (baseCounts.get(b) || 0) + 1)
    }
    for (const f of protoFiles) {
      const b = splitPathParts(f.relativePath).base.toLowerCase()
      baseCounts.set(b, (baseCounts.get(b) || 0) + 1)
    }

    const appendFileLabel = (
      lbl: HTMLSpanElement,
      parts: { dir: string; base: string }
    ) => {
      lbl.textContent = parts.base
      if ((baseCounts.get(parts.base.toLowerCase()) || 0) > 1) {
        const dirHint = document.createElement('span')
        dirHint.className = 'muted'
        dirHint.style.cssText = 'margin-inline-start:6px;font-size:0.75rem;'
        dirHint.textContent = parts.dir.replace(/\/+$/, '') || '.'
        lbl.append(dirHint)
      }
    }

    // 1. HTTP Collections (.http / .rest)
    for (const { file, reqs } of matchingHttp) {
      const fileId = `http:${file.relativePath}`
      const hasChildren = reqs.length > 0
      const isExpanded = hasChildren && (Boolean(q) || state.expandedIds.has(fileId))
      const parts = splitPathParts(file.relativePath)

      const li = document.createElement('li')
      li.className = nextRowClass('')
      li.setAttribute('role', 'treeitem')
      li.setAttribute('aria-level', '1')
      if (hasChildren) li.setAttribute('aria-expanded', String(isExpanded))
      li.setAttribute('aria-selected', String(state.activeId === fileId))
      li.dataset.treeId = fileId
      li.dataset.nodeKind = 'http-file'
      li.dataset.relPath = file.relativePath

      const row = document.createElement('div')
      row.className = `tree-row${state.activeId === fileId ? ' active' : ''}`

      const chev = document.createElement('span')
      chev.className = 'tree-chevron'
      if (hasChildren) {
        chev.append(createIcon(isExpanded ? 'chevronDown' : 'chevronRight', 13))
      }

      const hBadge = document.createElement('span')
      hBadge.className = 'badge tree-kind m-GET'
      hBadge.append(createIcon('http', 12))
      const hTxt = document.createElement('span')
      hTxt.textContent = 'HTTP'
      hBadge.append(hTxt)

      const lbl = document.createElement('span')
      lbl.className = 'tree-label mono'
      appendFileLabel(lbl, parts)
      lbl.title = file.relativePath

      const meta = document.createElement('span')
      meta.className = 'tree-meta'
      meta.textContent = String(file.requestCount)
      meta.title = plural(file.requestCount, 'request')

      const actions = document.createElement('span')
      actions.className = 'tree-actions'
      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'sm ghost'
      openBtn.textContent = 'Open'
      openBtn.title = `Open ${file.relativePath}`
      openBtn.tabIndex = -1
      openBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        state.activeId = fileId
        state.focusedId = fileId
        void openHttpFile(file.relativePath)
      })
      actions.append(openBtn)

      row.append(chev, hBadge, lbl, meta, actions)
      row.addEventListener('click', () => {
        state.focusedId = fileId
        if (hasChildren) toggleExpand(fileId)
        else activateByNode(li)
      })
      row.addEventListener('dblclick', () => {
        activateByNode(li)
      })
      li.append(row)

      if (hasChildren) {
        const group = document.createElement('ul')
        group.setAttribute('role', 'group')
        if (!isExpanded) group.hidden = true

        for (const { req, idx } of reqs) {
          const reqId = `http:${file.relativePath}#${idx}`
          const sendKey = `${file.relativePath}#${idx}`
          const isSending = state.sendingKeys.has(sendKey)

          const childLi = document.createElement('li')
          childLi.className = nextRowClass('')
          childLi.setAttribute('role', 'treeitem')
          childLi.setAttribute('aria-level', '2')
          childLi.setAttribute('aria-selected', String(state.activeId === reqId))
          childLi.dataset.treeId = reqId
          childLi.dataset.nodeKind = 'http-req'
          childLi.dataset.relPath = file.relativePath
          childLi.dataset.reqIndex = String(idx)

          const childRow = document.createElement('div')
          childRow.className = `tree-row${state.activeId === reqId ? ' active' : ''}`

          const badge = document.createElement('span')
          badge.className = `badge m-fixed ${methodBadgeClass(req.method)}`
          badge.textContent = req.method

          const rLbl = document.createElement('span')
          rLbl.className = 'tree-label'
          rLbl.textContent = req.name || req.url || `Request ${idx + 1}`
          rLbl.title = `${req.method} ${req.url}`

          const cActions = document.createElement('span')
          cActions.className = 'tree-actions'
          const playBtn = createIconButton({
            icon: isSending ? 'spinner' : 'play',
            label: `Send ${req.method} ${req.name || req.url}`,
            title: 'Send request immediately',
            disabled: isSending,
            onClick: () => void sendRequest(file.relativePath, idx)
          })
          playBtn.tabIndex = -1
          playBtn.addEventListener('click', (e) => e.stopPropagation())
          cActions.append(playBtn)

          childRow.append(badge, rLbl, cActions)
          childRow.addEventListener('click', () => activateByNode(childLi))
          childLi.append(childRow)
          group.append(childLi)
        }
        li.append(group)
      }

      tree.append(li)
    }

    // 2. GraphQL Documents (.graphql / .gql)
    for (const { file, ops } of matchingGql) {
      const fileId = `gql:${file.relativePath}`
      const hasChildren = ops.length > 0
      const isExpanded = hasChildren && (Boolean(q) || state.expandedIds.has(fileId))
      const parts = splitPathParts(file.relativePath)

      const li = document.createElement('li')
      li.className = nextRowClass('')
      li.setAttribute('role', 'treeitem')
      li.setAttribute('aria-level', '1')
      if (hasChildren) li.setAttribute('aria-expanded', String(isExpanded))
      li.setAttribute('aria-selected', String(state.activeId === fileId))
      li.dataset.treeId = fileId
      li.dataset.nodeKind = 'gql-file'
      li.dataset.relPath = file.relativePath

      const row = document.createElement('div')
      row.className = `tree-row${state.activeId === fileId ? ' active' : ''}`

      const chev = document.createElement('span')
      chev.className = 'tree-chevron'
      if (hasChildren) {
        chev.append(createIcon(isExpanded ? 'chevronDown' : 'chevronRight', 13))
      }

      const gBadge = document.createElement('span')
      gBadge.className = 'badge tree-kind m-PATCH'
      gBadge.append(createIcon('graphql', 12))
      const gTxt = document.createElement('span')
      gTxt.textContent = 'GQL'
      gBadge.append(gTxt)

      const lbl = document.createElement('span')
      lbl.className = 'tree-label mono'
      appendFileLabel(lbl, parts)
      lbl.title = file.relativePath

      const meta = document.createElement('span')
      meta.className = 'tree-meta'
      meta.textContent = ops.length > 0 ? String(ops.length) : ''

      const actions = document.createElement('span')
      actions.className = 'tree-actions'
      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'sm ghost'
      openBtn.textContent = 'Open'
      openBtn.tabIndex = -1
      openBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        state.activeId = fileId
        state.focusedId = fileId
        void openGraphqlFile(file.relativePath)
      })
      actions.append(openBtn)

      row.append(chev, gBadge, lbl, meta, actions)
      row.addEventListener('click', () => {
        state.focusedId = fileId
        if (hasChildren) toggleExpand(fileId)
        else activateByNode(li)
      })
      row.addEventListener('dblclick', () => activateByNode(li))
      li.append(row)

      if (hasChildren) {
        const group = document.createElement('ul')
        group.setAttribute('role', 'group')
        if (!isExpanded) group.hidden = true

        for (const op of ops) {
          const opId = `gql:${file.relativePath}#${op.kind}:${op.name}`
          const kb = gqlKindBadge(op.kind)
          const childLi = document.createElement('li')
          childLi.className = nextRowClass('')
          childLi.setAttribute('role', 'treeitem')
          childLi.setAttribute('aria-level', '2')
          childLi.setAttribute('aria-selected', String(state.activeId === opId))
          childLi.dataset.treeId = opId
          childLi.dataset.nodeKind = 'gql-op'
          childLi.dataset.relPath = file.relativePath
          childLi.dataset.opName = op.name

          const childRow = document.createElement('div')
          childRow.className = `tree-row${state.activeId === opId ? ' active' : ''}`

          const b = document.createElement('span')
          b.className = `badge ${kb.cls}`
          b.textContent = kb.label
          b.title = op.kind

          const oLbl = document.createElement('span')
          oLbl.className = 'tree-label mono'
          oLbl.textContent = op.name
          oLbl.title = `${op.kind} ${op.name}`

          childRow.append(b, oLbl)
          childRow.addEventListener('click', () => activateByNode(childLi))
          childLi.append(childRow)
          group.append(childLi)
        }
        li.append(group)
      }

      tree.append(li)
    }

    // 3. Protobuf Schemas (.proto -> click opens in gRPC Studio)
    for (const proto of matchingProtos) {
      const protoId = `proto:${proto.relativePath}`
      const parts = splitPathParts(proto.relativePath)

      const li = document.createElement('li')
      li.className = nextRowClass('')
      li.setAttribute('role', 'treeitem')
      li.setAttribute('aria-level', '1')
      li.setAttribute('aria-selected', String(state.activeId === protoId))
      li.dataset.treeId = protoId
      li.dataset.nodeKind = 'proto-file'
      li.dataset.relPath = proto.relativePath

      const row = document.createElement('div')
      row.className = `tree-row${state.activeId === protoId ? ' active' : ''}`

      const chev = document.createElement('span')
      chev.className = 'tree-chevron'
      chev.append(createIcon('layers', 13))

      const pBadge = document.createElement('span')
      pBadge.className = 'badge tree-kind m-PUT'
      pBadge.append(createIcon('grpc', 12))
      const pTxt = document.createElement('span')
      pTxt.textContent = 'gRPC'
      pBadge.append(pTxt)

      const lbl = document.createElement('span')
      lbl.className = 'tree-label mono'
      appendFileLabel(lbl, parts)
      lbl.title = `Open ${proto.relativePath} in gRPC Studio`

      const actions = document.createElement('span')
      actions.className = 'tree-actions'
      const studioBtn = document.createElement('button')
      studioBtn.type = 'button'
      studioBtn.className = 'sm ghost'
      studioBtn.textContent = 'Studio'
      studioBtn.title = `Open ${proto.relativePath} in gRPC Studio`
      studioBtn.tabIndex = -1
      studioBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        activateByNode(li)
      })
      actions.append(studioBtn)

      row.append(chev, pBadge, lbl, actions)
      row.addEventListener('click', () => activateByNode(li))
      li.append(row)
      tree.append(li)
    }

    // Full WAI-ARIA Tree keyboard navigation with roving tabindex
    tree.addEventListener('keydown', (e) => {
      const currentLi = (e.target as HTMLElement | null)?.closest<HTMLLIElement>('[role="treeitem"]')
      if (!currentLi) return
      const visible = getVisibleTreeItems(tree)
      const idx = visible.indexOf(currentLi)
      if (idx < 0) return

      const focusItem = (target: HTMLLIElement | undefined) => {
        if (!target) return
        state.focusedId = target.dataset.treeId || ''
        syncTreeRovingTabindex(tree, state)
        target.focus()
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        focusItem(visible[Math.min(visible.length - 1, idx + 1)])
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        focusItem(visible[Math.max(0, idx - 1)])
      } else if (e.key === 'Home') {
        e.preventDefault()
        focusItem(visible[0])
      } else if (e.key === 'End') {
        e.preventDefault()
        focusItem(visible[visible.length - 1])
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        const expanded = currentLi.getAttribute('aria-expanded')
        const nodeId = currentLi.dataset.treeId || ''
        if (expanded === 'false') {
          toggleExpand(nodeId, true)
        } else if (expanded === 'true') {
          const firstChild = currentLi.querySelector<HTMLLIElement>('[role="group"] > [role="treeitem"]')
          focusItem(firstChild || undefined)
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        const expanded = currentLi.getAttribute('aria-expanded')
        const nodeId = currentLi.dataset.treeId || ''
        if (expanded === 'true') {
          toggleExpand(nodeId, false)
        } else {
          const parentItem = currentLi
            .closest('[role="group"]')
            ?.closest<HTMLLIElement>('[role="treeitem"]')
          focusItem(parentItem || undefined)
        }
      } else if (e.key === ' ') {
        e.preventDefault()
        const expanded = currentLi.getAttribute('aria-expanded')
        if (expanded !== null) {
          toggleExpand(currentLi.dataset.treeId || '')
        } else {
          activateByNode(currentLi)
        }
      } else if (e.key === 'Enter') {
        e.preventDefault()
        activateByNode(currentLi)
      }
    })

    syncTreeRovingTabindex(tree, state)
    treeHost.append(tree)

    if (refocusId) {
      const el = tree.querySelector<HTMLLIElement>(`[data-tree-id="${CSS.escape(refocusId)}"]`)
      if (el) el.focus()
    }
  }

  const debouncedFilter = debounce(() => {
    state.filterText = searchInp.value
    renderTreeContent()
  }, 120)
  searchInp.addEventListener('input', debouncedFilter)
  renderTreeContent()

  return root
}
