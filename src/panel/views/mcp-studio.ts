import '../../protocol'
import { tryFormatJson } from '../../shared/diff'
import { createIcon, createTabLabel, type IconName } from '../../shared/icons'
import {
  enableTablistKeyboard,
  renderHighlightedJson,
  syncTablistRoving
} from '../../shared/json-highlight'
import { checkPatternSafety } from '../../shared/openapi-validator'
import {
  redactBody,
  redactInlineUrlsAndSecrets,
  redactTextSecrets,
  redactUrl,
  SENSITIVE_HEADER_RE
} from '../../shared/redaction'
import { showToast } from '../../shared/styles'
import {
  copyWithFeedback,
  createCheckboxHitbox,
  debounce,
  nextUid,
  parseHeaderLines,
  plural,
  renderTruncationNotice
} from '../../shared/ui-components'

export interface McpToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface McpResourceDef {
  uri: string
  name?: string
  description?: string
  mimeType?: string
}

export interface McpPromptArgDef {
  name: string
  description?: string
  required?: boolean
}

export interface McpPromptDef {
  name: string
  description?: string
  arguments?: McpPromptArgDef[]
}

export type McpStudioSubTab = 'tools' | 'resources' | 'prompts'

export interface McpStudioState {
  discoveredUrl: string
  sessionId: string
  serverInfo: string
  tools: McpToolDef[]
  resources: McpResourceDef[]
  prompts: McpPromptDef[]
  subTab: McpStudioSubTab
  toolFilter: string
  resourceFilter: string
  selectedTool: string
  inputMode: 'form' | 'json'
  formValuesByTool: Map<string, Record<string, unknown>>
  argsJsonByTool: Map<string, string>
  selectedPrompt: string
  promptArgsByName: Map<string, Record<string, string>>
  busy: boolean
  lastActionLabel: string
  lastLatencyMs: number
  lastOk: boolean
  lastOutput: string
  lastTextPreview: string
  resultViewMode: 'rendered' | 'raw'
}

export interface McpStudioOptions {
  state: McpStudioState
  url: string
  headersRaw: string
  activeEnv?: () => string | undefined
  onWorkspaceChanged?: () => void
  onRequestRerender: () => void
}

interface JsonSchemaProperty {
  type?: string | string[]
  description?: string
  enum?: unknown[]
  default?: unknown
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  pattern?: string
  format?: string
  items?: Record<string, unknown>
  properties?: Record<string, JsonSchemaProperty>
}

export function createMcpStudioState(): McpStudioState {
  return {
    discoveredUrl: '',
    sessionId: '',
    serverInfo: '',
    tools: [],
    resources: [],
    prompts: [],
    subTab: 'tools',
    toolFilter: '',
    resourceFilter: '',
    selectedTool: '',
    inputMode: 'form',
    formValuesByTool: new Map(),
    argsJsonByTool: new Map(),
    selectedPrompt: '',
    promptArgsByName: new Map(),
    busy: false,
    lastActionLabel: '',
    lastLatencyMs: 0,
    lastOk: true,
    lastOutput: '',
    lastTextPreview: '',
    resultViewMode: 'rendered'
  }
}

export function resetMcpStudioState(state: McpStudioState): void {
  state.discoveredUrl = ''
  state.sessionId = ''
  state.serverInfo = ''
  state.tools = []
  state.resources = []
  state.prompts = []
  state.selectedTool = ''
  state.selectedPrompt = ''
  state.formValuesByTool.clear()
  state.argsJsonByTool.clear()
  state.promptArgsByName.clear()
  state.lastActionLabel = ''
  state.lastLatencyMs = 0
  state.lastOk = true
  state.lastOutput = ''
  state.lastTextPreview = ''
}

export function parseMcpRawHeaders(raw: string): Record<string, string> {
  return parseHeaderLines(raw)
}

function primarySchemaType(prop: JsonSchemaProperty | undefined): string {
  if (!prop) return 'string'
  if (Array.isArray(prop.type)) {
    return prop.type.find((t) => t !== 'null') || prop.type[0] || 'string'
  }
  return prop.type || (prop.properties ? 'object' : prop.items ? 'array' : 'string')
}

export function buildMcpSampleArgsObject(
  schema?: Record<string, unknown>
): Record<string, unknown> {
  const props = schema?.properties as Record<string, JsonSchemaProperty> | undefined
  if (!props || typeof props !== 'object') return {}
  const out: Record<string, unknown> = {}
  for (const [key, def] of Object.entries(props)) {
    if (def && def.default !== undefined) {
      out[key] = structuredClone(def.default)
      continue
    }
    if (Array.isArray(def?.enum) && def.enum.length > 0) {
      out[key] = def.enum[0]
      continue
    }
    const t = primarySchemaType(def)
    if (t === 'number' || t === 'integer') {
      out[key] = typeof def?.minimum === 'number' ? def.minimum : 0
    } else if (t === 'boolean') {
      out[key] = false
    } else if (t === 'array') {
      out[key] = []
    } else if (t === 'object') {
      out[key] = {}
    } else {
      out[key] = ''
    }
  }
  return out
}

function extractMcpTextPreview(result: unknown): string {
  if (!result || typeof result !== 'object') return ''
  const rec = result as Record<string, unknown>
  if (Array.isArray(rec.content)) {
    const lines: string[] = []
    for (const part of rec.content) {
      if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>
        if (typeof p.text === 'string') lines.push(p.text)
        else if (typeof p.uri === 'string') lines.push(`[Resource: ${p.uri}]`)
      }
    }
    return lines.join('\n\n')
  }
  if (Array.isArray(rec.contents)) {
    const lines: string[] = []
    for (const item of rec.contents) {
      if (item && typeof item === 'object') {
        const c = item as Record<string, unknown>
        if (typeof c.text === 'string') lines.push(c.text)
        else if (typeof c.blob === 'string') {
          lines.push(`[Binary resource (${c.mimeType || 'octet-stream'}), ${c.blob.length} base64 chars]`)
        }
      }
    }
    return lines.join('\n\n')
  }
  if (Array.isArray(rec.messages)) {
    const lines: string[] = []
    for (const msg of rec.messages) {
      if (msg && typeof msg === 'object') {
        const m = msg as Record<string, unknown>
        const role = typeof m.role === 'string' ? m.role.toUpperCase() : 'MESSAGE'
        const c = m.content as Record<string, unknown> | string | undefined
        const body =
          typeof c === 'string'
            ? c
            : c && typeof c === 'object' && typeof c.text === 'string'
              ? c.text
              : JSON.stringify(c ?? '')
        lines.push(`[${role}]\n${body}`)
      }
    }
    return lines.join('\n\n')
  }
  return ''
}

/**
 * Generates a secret-scrubbed `.http` smoke suite for an MCP Streamable HTTP server
 * covering `initialize`, `tools/list`, and sample `tools/call` requests.
 */
const PURE_TEMPLATE_VAL_RE =
  /^(?:(?:Bearer|Basic|Token)\s+)?\{\{\s*[A-Za-z0-9_.$:-]+\s*\}\}$/i
const MAX_MCP_PATTERN_INPUT_LEN = 2048

function testSchemaPatternSafe(pattern: string, val: string): boolean {
  if (val.length > MAX_MCP_PATTERN_INPUT_LEN) return true
  if (checkPatternSafety(pattern) !== null) return true
  try {
    return new RegExp(pattern).test(val)
  } catch {
    return true
  }
}

export function generateMcpSmokeHttp(
  url: string,
  headersRaw: string,
  tools: McpToolDef[],
  serverInfo?: string
): string {
  const cleanUrl = redactUrl(url.trim() || 'http://localhost:3000/mcp')
  const rawHdrs = parseHeaderLines(headersRaw)
  const safeHeaderLines: string[] = []
  let needsTokenVar = false

  for (const [k, v] of Object.entries(rawHdrs)) {
    const low = k.toLowerCase()
    if (low === 'content-type' || low === 'accept' || low === 'mcp-session-id') continue
    if (SENSITIVE_HEADER_RE.test(k)) {
      needsTokenVar = true
      const isPureTpl = PURE_TEMPLATE_VAL_RE.test(v.trim())
      const safeVal = isPureTpl
        ? v.trim()
        : low === 'authorization' && /^bearer\s+/i.test(v)
          ? 'Bearer {{MCP_TOKEN}}'
          : '{{MCP_TOKEN}}'
      safeHeaderLines.push(`${k}: ${safeVal}`)
    } else {
      safeHeaderLines.push(`${k}: ${redactInlineUrlsAndSecrets(v)}`)
    }
  }

  const safeServerInfo = serverInfo
    ? redactTextSecrets(serverInfo).replace(/[\r\n]+/g, ' ').trim()
    : ''

  const lines: string[] = [
    `# MCP Smoke Suite${safeServerInfo ? ` — ${safeServerInfo}` : ''}`,
    `# Generated by API Studio MCP Studio`,
    `@mcpUrl = ${cleanUrl}`,
    ...(needsTokenVar ? ['# Store MCP_TOKEN in API Studio Encrypted Secrets'] : []),
    '',
    '### 1. MCP Initialize',
    '# @expect status 200',
    '# @set mcpSessionId = header.mcp-session-id',
    'POST {{mcpUrl}}',
    'Content-Type: application/json',
    'Accept: application/json, text/event-stream',
    ...safeHeaderLines,
    '',
    JSON.stringify(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'orca-api-studio', version: '2.0.0' }
        }
      },
      null,
      2
    ),
    '',
    '### 2. MCP List Tools',
    '# @expect status 200',
    'POST {{mcpUrl}}',
    'Content-Type: application/json',
    'Accept: application/json, text/event-stream',
    'Mcp-Session-Id: {{mcpSessionId}}',
    ...safeHeaderLines,
    '',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, null, 2)
  ]

  const sampleTools = tools.slice(0, 3)
  sampleTools.forEach((tool, idx) => {
    const sampleArgs = buildMcpSampleArgsObject(tool.inputSchema)
    let safeSampleArgs: unknown = sampleArgs
    try {
      safeSampleArgs = JSON.parse(redactBody(JSON.stringify(sampleArgs, null, 2), 32000))
    } catch {
      safeSampleArgs = {}
    }
    const safeToolName = redactTextSecrets(tool.name).replace(/[\r\n]+/g, ' ').trim() || 'tool'
    lines.push(
      '',
      `### ${idx + 3}. MCP Call Tool: ${safeToolName}`,
      '# @expect status 200',
      'POST {{mcpUrl}}',
      'Content-Type: application/json',
      'Accept: application/json, text/event-stream',
      'Mcp-Session-Id: {{mcpSessionId}}',
      ...safeHeaderLines,
      '',
      JSON.stringify(
        {
          jsonrpc: '2.0',
          id: idx + 3,
          method: 'tools/call',
          params: {
            name: tool.name,
            arguments: safeSampleArgs
          }
        },
        null,
        2
      )
    )
  })

  return lines.join('\n') + '\n'
}

function getToolFormValues(state: McpStudioState, tool: McpToolDef): Record<string, unknown> {
  let values = state.formValuesByTool.get(tool.name)
  if (!values) {
    const props = tool.inputSchema?.properties as Record<string, JsonSchemaProperty> | undefined
    const reqSet = new Set<string>(
      Array.isArray(tool.inputSchema?.required) ? (tool.inputSchema!.required as string[]) : []
    )
    const sample = buildMcpSampleArgsObject(tool.inputSchema)
    values = {}
    if (props && typeof props === 'object') {
      for (const [k, def] of Object.entries(props)) {
        if (reqSet.has(k) || def?.default !== undefined) {
          values[k] = sample[k]
        }
      }
    }
    state.formValuesByTool.set(tool.name, values)
  }
  return values
}

function getToolArgsJson(state: McpStudioState, tool: McpToolDef): string {
  let raw = state.argsJsonByTool.get(tool.name)
  if (raw === undefined) {
    raw = JSON.stringify(getToolFormValues(state, tool), null, 2)
    state.argsJsonByTool.set(tool.name, raw)
  }
  return raw
}

/**
 * Connects to an MCP Streamable HTTP endpoint (`initialize`) and discovers
 * `tools/list`, `resources/list`, and `prompts/list` in parallel.
 */
export async function discoverMcpStudio(opts: McpStudioOptions): Promise<void> {
  const { state } = opts
  const targetUrl = opts.url.trim()
  if (state.busy || !targetUrl) {
    if (!targetUrl) showToast('Enter an MCP server URL first.', 'warn')
    return
  }
  resetMcpStudioState(state)
  state.busy = true
  opts.onRequestRerender()

  const hdrs = parseMcpRawHeaders(opts.headersRaw)
  const envName = opts.activeEnv?.()
  try {
    const initRes = await orca.plugin.request(
      'mcp.call',
      {
        url: targetUrl,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'orca-api-studio', version: '2.0.0' }
        },
        headers: hdrs,
        ...(envName ? { envName } : {})
      },
      { timeoutMs: 120_000 }
    )
    if (!initRes.ok) {
      state.lastOk = false
      state.lastActionLabel = 'initialize'
      state.lastLatencyMs = initRes.latencyMs
      state.lastOutput = initRes.error?.message || `HTTP ${initRes.status}: ${initRes.rawBody}`
      state.lastTextPreview = ''
      showToast(state.lastOutput, 'err')
      return
    }

    state.discoveredUrl = targetUrl
    state.sessionId = initRes.sessionId || ''
    const srv = (initRes.result as { serverInfo?: { name?: string; version?: string } } | undefined)
      ?.serverInfo
    state.serverInfo = srv?.name
      ? `${srv.name}${srv.version ? ` v${srv.version}` : ''}`
      : 'MCP Server'

    const common = {
      url: targetUrl,
      headers: hdrs,
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      ...(envName ? { envName } : {})
    }

    const [toolsRes, resRes, promptsRes] = await Promise.allSettled([
      orca.plugin.request('mcp.call', { ...common, method: 'tools/list', params: {} }, { timeoutMs: 120_000 }),
      orca.plugin.request('mcp.call', { ...common, method: 'resources/list', params: {} }, { timeoutMs: 120_000 }),
      orca.plugin.request('mcp.call', { ...common, method: 'prompts/list', params: {} }, { timeoutMs: 120_000 })
    ])

    if (toolsRes.status === 'fulfilled' && toolsRes.value.ok) {
      const rawTools = (toolsRes.value.result as { tools?: McpToolDef[] } | undefined)?.tools
      state.tools = Array.isArray(rawTools) ? rawTools : []
      if (state.tools[0]) {
        state.selectedTool = state.tools[0].name
      }
    }
    if (resRes.status === 'fulfilled' && resRes.value.ok) {
      const rawR = (resRes.value.result as { resources?: McpResourceDef[] } | undefined)?.resources
      state.resources = Array.isArray(rawR) ? rawR : []
    }
    if (promptsRes.status === 'fulfilled' && promptsRes.value.ok) {
      const rawP = (promptsRes.value.result as { prompts?: McpPromptDef[] } | undefined)?.prompts
      state.prompts = Array.isArray(rawP) ? rawP : []
      if (state.prompts[0]) state.selectedPrompt = state.prompts[0].name
    }

    state.lastOk = true
    state.lastActionLabel = 'initialize'
    state.lastLatencyMs = initRes.latencyMs
    state.lastOutput = JSON.stringify(initRes.result ?? {}, null, 2)
    state.lastTextPreview = ''

    showToast(
      `Connected to ${state.serverInfo}: ${plural(state.tools.length, 'tool')}, ${plural(state.resources.length, 'resource')}, ${plural(state.prompts.length, 'prompt')}`,
      'ok'
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'MCP connection failed'
    state.lastOk = false
    state.lastActionLabel = 'initialize'
    state.lastLatencyMs = 0
    state.lastOutput = msg
    state.lastTextPreview = ''
    showToast(msg, 'err')
  } finally {
    state.busy = false
    opts.onRequestRerender()
  }
}

/**
 * Renders the full interactive MCP Studio view (Tools Form/JSON Studio, Resources Reader,
 * Prompts Runner, and 1-click `.http` Smoke Suite exporter).
 */
export function renderMcpStudio(opts: McpStudioOptions): HTMLDivElement {
  const { state } = opts
  const root = document.createElement('div')
  root.className = 'stack'

  const targetUrl = opts.url.trim()
  const activeSession = state.discoveredUrl === targetUrl ? state.sessionId : ''

  if (!state.discoveredUrl) {
    const empty = document.createElement('div')
    empty.className = 'empty-state empty-illustrated card'
    empty.append(createIcon('mcp', 24))
    const strong = document.createElement('strong')
    strong.className = 'empty-title'
    strong.textContent = 'MCP Streamable HTTP Studio'
    const desc = document.createElement('p')
    desc.className = 'empty-subtitle'
    desc.textContent =
      'Discover tools, resources, and prompts from any JSON-RPC 2.0 MCP HTTP server, invoke tools with auto-generated typed forms, or export a .http smoke suite.'
    const discBtn = document.createElement('button')
    discBtn.type = 'button'
    discBtn.className = 'sm primary'
    discBtn.disabled = state.busy || !targetUrl
    discBtn.append(createIcon(state.busy ? 'spinner' : 'zap', 13))
    const discTxt = document.createElement('span')
    discTxt.textContent = state.busy ? 'Connecting…' : 'Discover MCP Server'
    discBtn.append(discTxt)
    discBtn.addEventListener('click', () => void discoverMcpStudio(opts))
    empty.append(strong, desc, discBtn)
    root.append(empty)
    if (state.lastOutput) root.append(renderResultCard(state, opts.onRequestRerender))
    return root
  }

  // Server summary + Export .http Smoke Suite
  const summaryCard = document.createElement('div')
  summaryCard.className = 'card stack-sm'

  const sHead = document.createElement('div')
  sHead.className = 'row wrap'
  const srvBadge = document.createElement('span')
  srvBadge.className = 'badge st-2xx'
  srvBadge.append(createIcon('mcp', 12))
  const srvTxt = document.createElement('span')
  srvTxt.textContent = state.serverInfo || 'Connected'
  srvBadge.append(srvTxt)

  const counts = document.createElement('span')
  counts.className = 'mono muted grow'
  counts.textContent = `${plural(state.tools.length, 'tool')} · ${plural(state.resources.length, 'resource')} · ${plural(state.prompts.length, 'prompt')}`

  const exportBtn = document.createElement('button')
  exportBtn.type = 'button'
  exportBtn.className = 'sm'
  exportBtn.title = 'Generate a secret-scrubbed .http smoke test suite for this MCP server'
  exportBtn.append(createIcon('file', 12))
  const expTxt = document.createElement('span')
  expTxt.textContent = 'Export .http'
  exportBtn.append(expTxt)
  exportBtn.addEventListener('click', async () => {
    exportBtn.disabled = true
    try {
      const httpText = generateMcpSmokeHttp(targetUrl, opts.headersRaw, state.tools, state.serverInfo)
      const created = await orca.plugin.request('workspace.createHttpFile', {
        fileName: 'requests/mcp-smoke.http',
        content: httpText,
        open: true,
        overwrite: false
      })
      showToast(`Created ${created.relativePath}`, 'ok')
      opts.onWorkspaceChanged?.()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to export MCP .http suite', 'err')
    } finally {
      if (exportBtn.isConnected) exportBtn.disabled = false
    }
  })

  sHead.append(srvBadge, counts, exportBtn)
  summaryCard.append(sHead)

  // Sub-tabs: Tools | Resources | Prompts
  const tablist = document.createElement('div')
  tablist.className = 'tablist'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'MCP capabilities')
  const tabs: { id: McpStudioSubTab; icon: IconName; label: string; count: number }[] = [
    { id: 'tools', icon: 'zap', label: 'Tools', count: state.tools.length },
    { id: 'resources', icon: 'file', label: 'Resources', count: state.resources.length },
    { id: 'prompts', icon: 'bookOpen', label: 'Prompts', count: state.prompts.length }
  ]
  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = `mcp-subtab-${t.id}`
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(state.subTab === t.id))
    btn.append(createTabLabel(t.icon, t.label, t.count))
    btn.addEventListener('click', () => {
      state.subTab = t.id
      opts.onRequestRerender()
    })
    tablist.append(btn)
  }
  enableTablistKeyboard(tablist)
  syncTablistRoving(tablist)
  summaryCard.append(tablist)

  const panel = document.createElement('div')
  panel.className = 'stack-sm'
  panel.setAttribute('role', 'tabpanel')
  panel.setAttribute('aria-labelledby', `mcp-subtab-${state.subTab}`)

  const invokeRpc = async (
    method: string,
    params: Record<string, unknown>,
    actionLabel: string
  ) => {
    if (state.busy || !targetUrl) return
    state.busy = true
    opts.onRequestRerender()
    try {
      const envName = opts.activeEnv?.()
      const res = await orca.plugin.request(
        'mcp.call',
        {
          url: targetUrl,
          method,
          params,
          headers: parseMcpRawHeaders(opts.headersRaw),
          ...(activeSession ? { sessionId: activeSession } : {}),
          ...(envName ? { envName } : {})
        },
        { timeoutMs: 120_000 }
      )
      state.lastActionLabel = actionLabel
      state.lastLatencyMs = res.latencyMs
      state.lastOk = res.ok
      if (res.ok) {
        state.lastOutput = JSON.stringify(res.result ?? {}, null, 2)
        state.lastTextPreview = extractMcpTextPreview(res.result)
        showToast(`${actionLabel} completed in ${res.latencyMs} ms`, 'ok')
      } else {
        state.lastOutput = JSON.stringify(
          res.error || { status: res.status, body: res.rawBody },
          null,
          2
        )
        state.lastTextPreview = ''
        showToast(res.error?.message || `MCP error (${res.status})`, 'err')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : `${actionLabel} failed`
      state.lastActionLabel = actionLabel
      state.lastLatencyMs = 0
      state.lastOk = false
      state.lastOutput = msg
      state.lastTextPreview = ''
      showToast(msg, 'err')
    } finally {
      state.busy = false
      opts.onRequestRerender()
    }
  }

  if (state.subTab === 'tools') {
    if (state.tools.length === 0) {
      const e = document.createElement('div')
      e.className = 'empty-state'
      e.textContent = 'This MCP server did not expose any tools.'
      panel.append(e)
    } else {
      // Searchable tool list
      if (state.tools.length > 4) {
        const searchInp = document.createElement('input')
        searchInp.type = 'search'
        searchInp.value = state.toolFilter
        searchInp.placeholder = 'Filter MCP tools…'
        searchInp.setAttribute('aria-label', 'Filter MCP tools')
        const applyFilter = debounce(() => {
          state.toolFilter = searchInp.value
          renderToolList()
        }, 140)
        searchInp.addEventListener('input', applyFilter)
        panel.append(searchInp)
      }

      const listEl = document.createElement('div')
      listEl.className = 'stack-sm'
      listEl.style.cssText = 'max-block-size:150px;overflow:auto;'

      const renderToolList = () => {
        listEl.textContent = ''
        const q = state.toolFilter.trim().toLowerCase()
        const filtered = state.tools.filter(
          (t) =>
            !q ||
            t.name.toLowerCase().includes(q) ||
            (t.description || '').toLowerCase().includes(q)
        )
        if (filtered.length === 0) {
          const nm = document.createElement('div')
          nm.className = 'muted'
          nm.style.fontSize = '0.75rem'
          nm.textContent = `No tools matching "${state.toolFilter}".`
          listEl.append(nm)
          return
        }
        const frag = document.createDocumentFragment()
        filtered.slice(0, 80).forEach((tool, idx) => {
          const isSel = tool.name === state.selectedTool
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = `list-item${isSel ? ' active' : ''}${idx >= 40 ? ' cv-row' : ''}`
          if (isSel) btn.setAttribute('aria-current', 'true')
          btn.append(createIcon('zap', 13))
          const nm = document.createElement('span')
          nm.className = 'mono truncate grow'
          nm.textContent = tool.name
          btn.append(nm)
          const propCount = Object.keys(
            (tool.inputSchema?.properties as Record<string, unknown> | undefined) || {}
          ).length
          if (propCount > 0) {
            const cb = document.createElement('span')
            cb.className = 'tree-meta'
            cb.textContent = `${propCount} arg${propCount === 1 ? '' : 's'}`
            btn.append(cb)
          }
          btn.addEventListener('click', () => {
            state.selectedTool = tool.name
            opts.onRequestRerender()
          })
          frag.append(btn)
        })
        listEl.append(frag)
        if (filtered.length > 80) {
          listEl.append(renderTruncationNotice(80, filtered.length, 'tools'))
        }
      }
      renderToolList()
      panel.append(listEl)

      const activeTool = state.tools.find((t) => t.name === state.selectedTool) || state.tools[0]
      if (activeTool) {
        if (state.selectedTool !== activeTool.name) state.selectedTool = activeTool.name

        const formCard = document.createElement('div')
        formCard.className = 'card-divider stack-sm'

        const fHead = document.createElement('div')
        fHead.className = 'row wrap'
        fHead.append(createIcon('zap', 14))
        const tName = document.createElement('strong')
        tName.className = 'mono grow truncate'
        tName.textContent = activeTool.name

        const propsObj = (activeTool.inputSchema?.properties || {}) as Record<
          string,
          JsonSchemaProperty
        >
        const propEntries = Object.entries(propsObj)
        const requiredSet = new Set<string>(
          Array.isArray(activeTool.inputSchema?.required)
            ? (activeTool.inputSchema!.required as string[])
            : []
        )

        const modeSeg = document.createElement('div')
        modeSeg.className = 'segmented'
        const bForm = document.createElement('button')
        bForm.type = 'button'
        bForm.setAttribute('aria-pressed', String(state.inputMode === 'form'))
        bForm.textContent = 'Form'
        const bJson = document.createElement('button')
        bJson.type = 'button'
        bJson.setAttribute('aria-pressed', String(state.inputMode === 'json'))
        bJson.textContent = 'JSON'

        bForm.addEventListener('click', () => {
          if (state.inputMode === 'form') return
          const rawJson = getToolArgsJson(state, activeTool).trim()
          if (rawJson) {
            try {
              const parsed: unknown = JSON.parse(rawJson)
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('Tool arguments must be a JSON object.')
              }
              state.formValuesByTool.set(activeTool.name, parsed as Record<string, unknown>)
            } catch (err) {
              showToast(
                err instanceof Error ? err.message : 'Fix JSON syntax before switching to Form mode.',
                'warn'
              )
              return
            }
          } else {
            state.formValuesByTool.set(activeTool.name, {})
          }
          state.inputMode = 'form'
          opts.onRequestRerender()
        })

        bJson.addEventListener('click', () => {
          if (state.inputMode === 'json') return
          const vals = getToolFormValues(state, activeTool)
          state.argsJsonByTool.set(activeTool.name, JSON.stringify(vals, null, 2))
          state.inputMode = 'json'
          opts.onRequestRerender()
        })

        modeSeg.append(bForm, bJson)
        fHead.append(tName, modeSeg)
        formCard.append(fHead)

        if (activeTool.description) {
          const desc = document.createElement('div')
          desc.className = 'muted'
          desc.style.fontSize = '0.75rem'
          desc.textContent = activeTool.description
          formCard.append(desc)
        }

        const validationErr = document.createElement('div')
        validationErr.className = 'field-error'
        validationErr.setAttribute('role', 'alert')
        validationErr.style.display = 'none'

        const fieldErrors = new Map<string, string>()
        const controlByKey = new Map<string, HTMLElement>()

        if (state.inputMode === 'form') {
          if (propEntries.length === 0) {
            const noArgs = document.createElement('span')
            noArgs.className = 'muted'
            noArgs.style.fontSize = '0.75rem'
            noArgs.textContent = 'This tool accepts no typed parameters (or switch to JSON to pass custom arguments).'
            formCard.append(noArgs)
          } else {
            const values = getToolFormValues(state, activeTool)
            for (const [propKey, rawPropDef] of propEntries) {
              const propDef =
                rawPropDef && typeof rawPropDef === 'object' ? rawPropDef : {}
              const isReq = requiredSet.has(propKey)
              const pType = primarySchemaType(propDef)
              const fieldId = nextUid(`mcp-f-${propKey}`)
              const hintId = propDef.description ? nextUid(`mcp-h-${propKey}`) : ''

              const grp = document.createElement('div')
              grp.className = 'field-group'

              const lblRow = document.createElement('div')
              lblRow.className = 'row wrap'
              const lbl = document.createElement('label')
              lbl.htmlFor = fieldId
              lbl.className = 'field-label mono'
              lbl.style.margin = '0'
              lbl.textContent = isReq ? `${propKey} (required)` : propKey
              const typeBadge = document.createElement('span')
              typeBadge.className = 'muted mono'
              typeBadge.style.fontSize = '0.75rem'
              typeBadge.textContent = Array.isArray(propDef.enum) ? 'enum' : pType
              lblRow.append(lbl, typeBadge)
              grp.append(lblRow)

              if (propDef.description) {
                const hint = document.createElement('span')
                hint.id = hintId
                hint.className = 'muted'
                hint.style.fontSize = '0.75rem'
                hint.textContent = propDef.description
                grp.append(hint)
              }

              const syncJsonCache = () => {
                state.argsJsonByTool.set(activeTool.name, JSON.stringify(values, null, 2))
              }

              if (Array.isArray(propDef.enum) && propDef.enum.length > 0) {
                if (isReq && values[propKey] === undefined) {
                  values[propKey] = propDef.enum[0]
                  syncJsonCache()
                }
                const sel = document.createElement('select')
                sel.id = fieldId
                if (hintId) sel.setAttribute('aria-describedby', hintId)
                if (isReq) sel.required = true
                if (!isReq) {
                  const emptyOpt = document.createElement('option')
                  emptyOpt.value = ''
                  emptyOpt.textContent = '(unset)'
                  emptyOpt.selected = values[propKey] === undefined || values[propKey] === ''
                  sel.append(emptyOpt)
                }
                propDef.enum.forEach((ev, idx) => {
                  const o = document.createElement('option')
                  o.value = String(idx)
                  o.textContent = String(ev)
                  o.selected = values[propKey] === ev
                  sel.append(o)
                })
                sel.addEventListener('change', () => {
                  if (sel.value === '') delete values[propKey]
                  else values[propKey] = propDef.enum![Number(sel.value)]
                  syncJsonCache()
                })
                controlByKey.set(propKey, sel)
                grp.append(sel)
              } else if (pType === 'boolean') {
                const row = document.createElement('div')
                row.className = 'row'
                const cb = document.createElement('input')
                cb.id = fieldId
                cb.type = 'checkbox'
                cb.checked = Boolean(values[propKey])
                if (hintId) cb.setAttribute('aria-describedby', hintId)
                const wrap = createCheckboxHitbox(cb, propKey)
                const stateTxt = document.createElement('span')
                stateTxt.className = 'mono muted'
                stateTxt.textContent = cb.checked ? 'true' : 'false'
                cb.addEventListener('change', () => {
                  values[propKey] = cb.checked
                  stateTxt.textContent = cb.checked ? 'true' : 'false'
                  syncJsonCache()
                })
                controlByKey.set(propKey, cb)
                row.append(wrap, stateTxt)
                grp.append(row)
              } else if (pType === 'number' || pType === 'integer') {
                const inp = document.createElement('input')
                inp.id = fieldId
                inp.type = 'number'
                inp.className = 'mono'
                inp.step = pType === 'integer' ? '1' : 'any'
                inp.inputMode = pType === 'integer' ? 'numeric' : 'decimal'
                if (typeof propDef.minimum === 'number') inp.min = String(propDef.minimum)
                if (typeof propDef.maximum === 'number') inp.max = String(propDef.maximum)
                if (isReq) inp.required = true
                if (hintId) inp.setAttribute('aria-describedby', hintId)
                inp.value =
                  values[propKey] !== undefined && values[propKey] !== null
                    ? String(values[propKey])
                    : ''
                const validateNumber = () => {
                  if (inp.validity.badInput) {
                    fieldErrors.set(propKey, `${propKey} must be a valid ${pType}`)
                    return
                  }
                  const raw = inp.value.trim()
                  if (!raw) {
                    delete values[propKey]
                    fieldErrors.delete(propKey)
                    return
                  }
                  const num = Number(raw)
                  if (!Number.isFinite(num) || (pType === 'integer' && !Number.isInteger(num))) {
                    fieldErrors.set(propKey, `${propKey} must be a valid ${pType}`)
                  } else if (typeof propDef.minimum === 'number' && num < propDef.minimum) {
                    values[propKey] = num
                    fieldErrors.set(propKey, `${propKey} must be >= ${propDef.minimum}`)
                  } else if (typeof propDef.maximum === 'number' && num > propDef.maximum) {
                    values[propKey] = num
                    fieldErrors.set(propKey, `${propKey} must be <= ${propDef.maximum}`)
                  } else {
                    values[propKey] = num
                    fieldErrors.delete(propKey)
                  }
                }
                inp.addEventListener('input', () => {
                  validateNumber()
                  syncJsonCache()
                })
                controlByKey.set(propKey, inp)
                grp.append(inp)
              } else if (pType === 'array' || pType === 'object') {
                if (isReq && values[propKey] === undefined) {
                  values[propKey] = pType === 'array' ? [] : {}
                  syncJsonCache()
                }
                const ta = document.createElement('textarea')
                ta.id = fieldId
                ta.className = 'code'
                ta.rows = 3
                if (hintId) ta.setAttribute('aria-describedby', hintId)
                const curVal = values[propKey]
                ta.value =
                  curVal !== undefined
                    ? JSON.stringify(curVal, null, 2)
                    : pType === 'array'
                      ? '[]'
                      : '{}'
                const inlineErr = document.createElement('div')
                inlineErr.className = 'field-error'
                inlineErr.setAttribute('role', 'alert')
                inlineErr.style.display = 'none'
                ta.addEventListener('input', () => {
                  const t = ta.value.trim()
                  if (!t) {
                    delete values[propKey]
                    fieldErrors.delete(propKey)
                    inlineErr.style.display = 'none'
                    syncJsonCache()
                    return
                  }
                  try {
                    const parsed: unknown = JSON.parse(t)
                    if (pType === 'array' && !Array.isArray(parsed)) {
                      throw new Error('Must be a JSON array [...]')
                    }
                    if (
                      pType === 'object' &&
                      (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                    ) {
                      throw new Error('Must be a JSON object {...}')
                    }
                    values[propKey] = parsed
                    fieldErrors.delete(propKey)
                    inlineErr.style.display = 'none'
                    syncJsonCache()
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : 'Invalid JSON'
                    fieldErrors.set(propKey, `${propKey}: ${msg}`)
                    inlineErr.style.display = ''
                    inlineErr.textContent = msg
                  }
                })
                controlByKey.set(propKey, ta)
                grp.append(ta, inlineErr)
              } else {
                const validateStringVal = (strVal: string) => {
                  if (!strVal && !isReq) {
                    fieldErrors.delete(propKey)
                    return
                  }
                  if (typeof propDef.minLength === 'number' && strVal.length < propDef.minLength) {
                    fieldErrors.set(
                      propKey,
                      `${propKey} must be at least ${propDef.minLength} characters`
                    )
                    return
                  }
                  if (typeof propDef.maxLength === 'number' && strVal.length > propDef.maxLength) {
                    fieldErrors.set(
                      propKey,
                      `${propKey} must be at most ${propDef.maxLength} characters`
                    )
                    return
                  }
                  if (propDef.pattern) {
                    if (!testSchemaPatternSafe(propDef.pattern, strVal)) {
                      fieldErrors.set(propKey, `${propKey} does not match pattern ${propDef.pattern}`)
                      return
                    }
                  }
                  fieldErrors.delete(propKey)
                }
                const isMultiline =
                  propDef.format === 'multiline' ||
                  (typeof values[propKey] === 'string' &&
                    ((values[propKey] as string).includes('\n') ||
                      (values[propKey] as string).length > 80))
                if (isMultiline) {
                  const ta = document.createElement('textarea')
                  ta.id = fieldId
                  ta.className = 'code'
                  ta.rows = 3
                  ta.value = typeof values[propKey] === 'string' ? (values[propKey] as string) : ''
                  if (isReq) ta.required = true
                  if (typeof propDef.minLength === 'number') ta.minLength = propDef.minLength
                  if (typeof propDef.maxLength === 'number') ta.maxLength = propDef.maxLength
                  if (hintId) ta.setAttribute('aria-describedby', hintId)
                  ta.addEventListener('input', () => {
                    if (!ta.value && !isReq) delete values[propKey]
                    else values[propKey] = ta.value
                    validateStringVal(ta.value)
                    syncJsonCache()
                  })
                  controlByKey.set(propKey, ta)
                  grp.append(ta)
                } else {
                  const inp = document.createElement('input')
                  inp.id = fieldId
                  inp.type = 'text'
                  inp.className = 'mono'
                  inp.value =
                    values[propKey] !== undefined && values[propKey] !== null
                      ? String(values[propKey])
                      : ''
                  inp.placeholder = propDef.format ? `${propDef.format}` : propKey
                  if (isReq) inp.required = true
                  if (typeof propDef.minLength === 'number') inp.minLength = propDef.minLength
                  if (typeof propDef.maxLength === 'number') inp.maxLength = propDef.maxLength
                  if (propDef.pattern && checkPatternSafety(propDef.pattern) === null) {
                    inp.pattern = propDef.pattern
                  }
                  if (hintId) inp.setAttribute('aria-describedby', hintId)
                  inp.addEventListener('input', () => {
                    if (!inp.value && !isReq) delete values[propKey]
                    else values[propKey] = inp.value
                    validateStringVal(inp.value)
                    syncJsonCache()
                  })
                  controlByKey.set(propKey, inp)
                  grp.append(inp)
                }
              }

              formCard.append(grp)
            }
          }
        } else {
          const jId = nextUid('mcp-args-json')
          const jLbl = document.createElement('label')
          jLbl.htmlFor = jId
          jLbl.className = 'field-label'
          jLbl.textContent = 'Arguments (JSON)'
          const jTa = document.createElement('textarea')
          jTa.id = jId
          jTa.className = 'code'
          jTa.rows = 5
          jTa.value = getToolArgsJson(state, activeTool)
          jTa.addEventListener('input', () => {
            state.argsJsonByTool.set(activeTool.name, jTa.value)
          })
          formCard.append(jLbl, jTa)
        }

        const callBtn = document.createElement('button')
        callBtn.type = 'button'
        callBtn.className = 'sm primary'
        callBtn.style.alignSelf = 'flex-start'
        callBtn.disabled = state.busy
        callBtn.append(createIcon(state.busy ? 'spinner' : 'play', 12))
        const callTxt = document.createElement('span')
        callTxt.textContent = state.busy ? 'Calling…' : `Call ${activeTool.name}`
        callBtn.append(callTxt)
        callBtn.addEventListener('click', () => {
          let payloadArgs: Record<string, unknown> = {}
          if (state.inputMode === 'form') {
            const vals = getToolFormValues(state, activeTool)
            for (const [propKey, propDef] of propEntries) {
              const ctrl = controlByKey.get(propKey)
              const pType = primarySchemaType(propDef)
              if (ctrl instanceof HTMLInputElement && ctrl.validity.badInput) {
                fieldErrors.set(propKey, `${propKey} must be a valid ${pType}`)
                continue
              }
              if (
                (ctrl instanceof HTMLInputElement ||
                  ctrl instanceof HTMLTextAreaElement ||
                  ctrl instanceof HTMLSelectElement) &&
                !ctrl.checkValidity() &&
                !fieldErrors.has(propKey)
              ) {
                fieldErrors.set(propKey, `${propKey}: ${ctrl.validationMessage || 'Invalid value'}`)
                continue
              }
              const val = vals[propKey]
              if (typeof val === 'number') {
                if (typeof propDef.minimum === 'number' && val < propDef.minimum) {
                  fieldErrors.set(propKey, `${propKey} must be >= ${propDef.minimum}`)
                } else if (typeof propDef.maximum === 'number' && val > propDef.maximum) {
                  fieldErrors.set(propKey, `${propKey} must be <= ${propDef.maximum}`)
                }
              } else if (typeof val === 'string' && val.length > 0) {
                if (typeof propDef.minLength === 'number' && val.length < propDef.minLength) {
                  fieldErrors.set(
                    propKey,
                    `${propKey} must be at least ${propDef.minLength} characters`
                  )
                } else if (typeof propDef.maxLength === 'number' && val.length > propDef.maxLength) {
                  fieldErrors.set(
                    propKey,
                    `${propKey} must be at most ${propDef.maxLength} characters`
                  )
                } else if (propDef.pattern) {
                  if (!testSchemaPatternSafe(propDef.pattern, val)) {
                    fieldErrors.set(propKey, `${propKey} does not match pattern ${propDef.pattern}`)
                  }
                }
              }
            }
            if (fieldErrors.size > 0) {
              const [firstKey, firstMsg] = [...fieldErrors.entries()][0]
              validationErr.style.display = ''
              validationErr.textContent = firstMsg
              controlByKey.get(firstKey)?.focus()
              return
            }
            for (const reqKey of requiredSet) {
              const v = vals[reqKey]
              const missing =
                v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
              if (missing) {
                validationErr.style.display = ''
                validationErr.textContent = `Required argument "${reqKey}" cannot be empty.`
                controlByKey.get(reqKey)?.focus()
                return
              }
            }
            validationErr.style.display = 'none'
            payloadArgs = { ...vals }
          } else {
            const raw = getToolArgsJson(state, activeTool).trim()
            try {
              const parsed: unknown = raw ? JSON.parse(raw) : {}
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('MCP tool arguments must be a JSON object.')
              }
              payloadArgs = parsed as Record<string, unknown>
              validationErr.style.display = 'none'
            } catch (err) {
              validationErr.style.display = ''
              validationErr.textContent =
                err instanceof Error ? err.message : 'MCP tool arguments must be valid JSON.'
              return
            }
          }
          void invokeRpc(
            'tools/call',
            { name: activeTool.name, arguments: payloadArgs },
            `tools/call ${activeTool.name}`
          )
        })

        formCard.append(validationErr, callBtn)
        panel.append(formCard)
      }
    }
  } else if (state.subTab === 'resources') {
    if (state.resources.length === 0) {
      const e = document.createElement('div')
      e.className = 'empty-state'
      e.textContent = 'This MCP server did not expose any resources.'
      panel.append(e)
    } else {
      if (state.resources.length > 4) {
        const resSearch = document.createElement('input')
        resSearch.type = 'search'
        resSearch.value = state.resourceFilter
        resSearch.placeholder = 'Filter MCP resources…'
        resSearch.setAttribute('aria-label', 'Filter MCP resources')
        const applyResFilter = debounce(() => {
          state.resourceFilter = resSearch.value
          renderResourceList()
        }, 140)
        resSearch.addEventListener('input', applyResFilter)
        panel.append(resSearch)
      }

      const resListEl = document.createElement('div')
      resListEl.className = 'stack-sm'

      const renderResourceList = () => {
        resListEl.textContent = ''
        const q = state.resourceFilter.trim().toLowerCase()
        const filtered = state.resources.filter(
          (r) =>
            !q ||
            r.uri.toLowerCase().includes(q) ||
            (r.name || '').toLowerCase().includes(q) ||
            (r.mimeType || '').toLowerCase().includes(q)
        )
        if (filtered.length === 0) {
          const nm = document.createElement('div')
          nm.className = 'muted'
          nm.style.fontSize = '0.75rem'
          nm.textContent = `No resources matching "${state.resourceFilter}".`
          resListEl.append(nm)
          return
        }
        const frag = document.createDocumentFragment()
        filtered.slice(0, 80).forEach((resItem, idx) => {
          const row = document.createElement('div')
          row.className = `row wrap${idx > 0 ? ' card-divider' : ''}${idx >= 40 ? ' cv-row' : ''}`
          const info = document.createElement('div')
          info.className = 'grow'
          info.style.minInlineSize = '0'
          const nameRow = document.createElement('div')
          nameRow.className = 'row'
          nameRow.append(createIcon('file', 13))
          const nameEl = document.createElement('div')
          nameEl.className = 'mono truncate grow'
          nameEl.style.fontWeight = '600'
          nameEl.title = resItem.uri
          nameEl.textContent = resItem.name || resItem.uri
          nameRow.append(nameEl)
          const uriEl = document.createElement('div')
          uriEl.className = 'mono muted truncate'
          uriEl.style.fontSize = '0.75rem'
          uriEl.textContent = resItem.uri
          info.append(nameRow, uriEl)

          if (resItem.mimeType) {
            const mt = document.createElement('span')
            mt.className = 'badge m-HEAD'
            mt.textContent = resItem.mimeType
            row.append(info, mt)
          } else {
            row.append(info)
          }

          const readBtn = document.createElement('button')
          readBtn.type = 'button'
          readBtn.className = 'sm'
          readBtn.disabled = state.busy
          readBtn.setAttribute('aria-label', `Read resource ${resItem.name || resItem.uri}`)
          readBtn.append(createIcon('play', 11))
          const readTxt = document.createElement('span')
          readTxt.textContent = 'Read'
          readBtn.append(readTxt)
          readBtn.addEventListener('click', () =>
            void invokeRpc(
              'resources/read',
              { uri: resItem.uri },
              `resources/read ${resItem.name || resItem.uri}`
            )
          )
          row.append(readBtn)
          frag.append(row)
        })
        resListEl.append(frag)
        if (filtered.length > 80) {
          resListEl.append(renderTruncationNotice(80, filtered.length, 'resources'))
        }
      }
      renderResourceList()
      panel.append(resListEl)
    }
  } else {
    if (state.prompts.length === 0) {
      const e = document.createElement('div')
      e.className = 'empty-state'
      e.textContent = 'This MCP server did not expose any prompts.'
      panel.append(e)
    } else {
      const pSelId = nextUid('mcp-prompt')
      const pLblRow = document.createElement('div')
      pLblRow.className = 'row'
      pLblRow.append(createIcon('bookOpen', 13))
      const pLbl = document.createElement('label')
      pLbl.htmlFor = pSelId
      pLbl.className = 'field-label'
      pLbl.style.margin = '0'
      pLbl.textContent = 'Prompt'
      pLblRow.append(pLbl)
      const pSel = document.createElement('select')
      pSel.id = pSelId
      pSel.className = 'mono'
      for (const pr of state.prompts) {
        const o = document.createElement('option')
        o.value = pr.name
        o.textContent = pr.name
        o.selected = pr.name === state.selectedPrompt
        pSel.append(o)
      }
      pSel.addEventListener('change', () => {
        state.selectedPrompt = pSel.value
        opts.onRequestRerender()
      })
      panel.append(pLblRow, pSel)

      const activePrompt =
        state.prompts.find((p) => p.name === state.selectedPrompt) || state.prompts[0]
      if (activePrompt) {
        if (state.selectedPrompt !== activePrompt.name) state.selectedPrompt = activePrompt.name
        if (activePrompt.description) {
          const d = document.createElement('div')
          d.className = 'muted'
          d.style.fontSize = '0.75rem'
          d.textContent = activePrompt.description
          panel.append(d)
        }
        let pArgs = state.promptArgsByName.get(activePrompt.name)
        if (!pArgs) {
          pArgs = {}
          state.promptArgsByName.set(activePrompt.name, pArgs)
        }
        const argErr = document.createElement('div')
        argErr.className = 'field-error'
        argErr.setAttribute('role', 'alert')
        argErr.style.display = 'none'
        const argInputs = new Map<string, HTMLInputElement>()

        for (const arg of activePrompt.arguments || []) {
          const aId = nextUid(`mcp-pa-${arg.name}`)
          const grp = document.createElement('div')
          grp.className = 'field-group'
          const l = document.createElement('label')
          l.htmlFor = aId
          l.className = 'field-label mono'
          l.textContent = arg.required ? `${arg.name} (required)` : arg.name
          const inp = document.createElement('input')
          inp.id = aId
          inp.type = 'text'
          inp.className = 'mono'
          inp.value = pArgs[arg.name] || ''
          inp.placeholder = arg.description || arg.name
          if (arg.required) inp.required = true
          inp.addEventListener('input', () => {
            pArgs![arg.name] = inp.value
          })
          argInputs.set(arg.name, inp)
          grp.append(l, inp)
          panel.append(grp)
        }

        const getBtn = document.createElement('button')
        getBtn.type = 'button'
        getBtn.className = 'sm primary'
        getBtn.style.alignSelf = 'flex-start'
        getBtn.disabled = state.busy
        getBtn.append(createIcon(state.busy ? 'spinner' : 'play', 12))
        const getTxt = document.createElement('span')
        getTxt.textContent = state.busy ? 'Loading…' : `Get Prompt: ${activePrompt.name}`
        getBtn.append(getTxt)
        getBtn.addEventListener('click', () => {
          for (const arg of activePrompt.arguments || []) {
            if (arg.required && !(pArgs?.[arg.name] || '').trim()) {
              argErr.style.display = ''
              argErr.textContent = `Required prompt argument "${arg.name}" cannot be empty.`
              argInputs.get(arg.name)?.focus()
              return
            }
          }
          argErr.style.display = 'none'
          const cleanArgs: Record<string, string> = {}
          for (const [k, v] of Object.entries(pArgs || {})) {
            if (v !== '') cleanArgs[k] = v
          }
          void invokeRpc(
            'prompts/get',
            { name: activePrompt.name, arguments: cleanArgs },
            `prompts/get ${activePrompt.name}`
          )
        })
        panel.append(argErr, getBtn)
      }
    }
  }

  summaryCard.append(panel)
  root.append(summaryCard)

  if (state.lastOutput) {
    root.append(renderResultCard(state, opts.onRequestRerender))
  }

  return root
}

function renderResultCard(state: McpStudioState, onRerender: () => void): HTMLDivElement {
  const outCard = document.createElement('div')
  outCard.className = 'card stack-sm'

  const oHead = document.createElement('div')
  oHead.className = 'row wrap'
  const stB = document.createElement('span')
  stB.className = `badge ${state.lastOk ? 'st-2xx' : 'st-5xx'}`
  stB.textContent = state.lastOk ? 'OK' : 'ERR'

  const oTitle = document.createElement('strong')
  oTitle.className = 'truncate grow'
  oTitle.style.fontSize = '0.78rem'
  oTitle.textContent = state.lastActionLabel || 'MCP Result'

  const latBadge = document.createElement('span')
  latBadge.className = 'badge m-HEAD'
  latBadge.append(createIcon('clock', 11))
  const latTxt = document.createElement('span')
  latTxt.textContent = `${state.lastLatencyMs} ms`
  latBadge.append(latTxt)

  oHead.append(stB, oTitle, latBadge)

  if (state.lastTextPreview) {
    const seg = document.createElement('div')
    seg.className = 'segmented'
    const bRen = document.createElement('button')
    bRen.type = 'button'
    bRen.setAttribute('aria-pressed', String(state.resultViewMode === 'rendered'))
    bRen.textContent = 'Text'
    bRen.addEventListener('click', () => {
      state.resultViewMode = 'rendered'
      onRerender()
    })
    const bRaw = document.createElement('button')
    bRaw.type = 'button'
    bRaw.setAttribute('aria-pressed', String(state.resultViewMode === 'raw'))
    bRaw.textContent = 'JSON'
    bRaw.addEventListener('click', () => {
      state.resultViewMode = 'raw'
      onRerender()
    })
    seg.append(bRen, bRaw)
    oHead.append(seg)
  }

  const cpOut = document.createElement('button')
  cpOut.type = 'button'
  cpOut.className = 'sm ghost'
  cpOut.append(createIcon('copy', 12))
  const cpTxt = document.createElement('span')
  cpTxt.textContent = 'Copy'
  cpOut.append(cpTxt)
  cpOut.addEventListener('click', () => {
    const text =
      state.lastTextPreview && state.resultViewMode === 'rendered'
        ? state.lastTextPreview
        : state.lastOutput
    void copyWithFeedback(cpOut, text, 'MCP output copied')
  })
  oHead.append(cpOut)

  const pre = document.createElement('pre')
  pre.className = 'code-view'
  pre.style.maxBlockSize = '260px'
  if (state.lastTextPreview && state.resultViewMode === 'rendered') {
    const formatted = tryFormatJson(state.lastTextPreview)
    if (formatted.isJson) renderHighlightedJson(pre, formatted.formatted)
    else pre.textContent = state.lastTextPreview
  } else {
    renderHighlightedJson(pre, state.lastOutput)
  }

  outCard.append(oHead, pre)
  return outCard
}
