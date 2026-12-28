import '../../protocol'
import { tryFormatJson } from '../../shared/diff'
import { createEmptyStateGraphic } from '../../shared/graphics'
import { createIcon, type IconName } from '../../shared/icons'
import {
  enableTablistKeyboard,
  renderHighlightedJson,
  syncTablistRoving
} from '../../shared/json-highlight'
import {
  buildSampleProtoPayload,
  parseProtoSchema,
  SAMPLE_GRPC_PROTO,
  type ProtoMethod,
  type ProtoSchema
} from '../../shared/proto-parser'
import { formatBytes, showToast } from '../../shared/styles'
import type {
  GrpcCallResult,
  GrpcLoadedProto,
  GrpcReflectResult,
  GrpcStreamEvent,
  GrpcStreamMode,
  GrpcTransport,
  WorkspaceSnapshot
} from '../../shared/types'
import {
  copyWithFeedback,
  debounce,
  nextUid,
  parseHeaderLines,
  plural,
  renderTruncationNotice
} from '../../shared/ui-components'

export type GrpcSchemaSourceMode = 'workspace' | 'reflect' | 'paste'
export type GrpcResponseTab = 'json' | 'hex' | 'headers' | 'trailers'

export interface GrpcStreamFrameItem {
  id: string
  direction: 'in' | 'out' | 'sys'
  kind: GrpcStreamEvent['kind'] | 'sent'
  timestamp: number
  payloadJson?: unknown
  rawHex?: string
  headers?: Record<string, string>
  trailers?: Record<string, string>
  grpcStatus?: number
  grpcStatusName?: string
  error?: string
  byteLength?: number
}

export interface GrpcStudioState {
  schemaSource: GrpcSchemaSourceMode
  transport: GrpcTransport
  protoText: string
  lastParsedProto: string
  schema: ProtoSchema
  selectedWorkspaceProto: string
  loadedProtoInfo: GrpcLoadedProto | null
  reflectInfo: GrpcReflectResult | null
  selectedServiceName: string
  selectedMethodName: string
  payloadJson: string
  metadataRaw: string
  busy: boolean
  loadingSchema: boolean
  schemaLoadGen: number
  activeAbort: AbortController | null
  unaryResult: GrpcCallResult | null
  responseTab: GrpcResponseTab
  activeStreamId: string | null
  lastStreamId: string | null
  openingStream: boolean
  closingStream: boolean
  halfClosing: boolean
  pendingStreamEvents: GrpcStreamEvent[]
  halfClosed: boolean
  sendingFrame: boolean
  streamFrames: GrpcStreamFrameItem[]
  streamViewMode: 'json' | 'hex'
  streamNewestFirst: boolean
  streamFilter: string
  lastStreamError: string
}

export interface GrpcStudioOptions {
  state: GrpcStudioState
  url: string
  headersRaw?: string
  workspace?: WorkspaceSnapshot | null
  activeEnv?: () => string | undefined
  onRequestRerender: () => void
}

const MAX_STREAM_FRAMES = 300
const MAX_HEX_ROWS = 512

let frameSeq = 0

function nextFrameId(): string {
  frameSeq += 1
  return `grpc-frame-${frameSeq}`
}

function methodStreamMode(method: ProtoMethod): GrpcStreamMode {
  if (method.clientStreaming && method.serverStreaming) return 'bidi'
  if (method.clientStreaming) return 'client'
  if (method.serverStreaming) return 'server'
  return 'unary'
}

function streamModeMeta(mode: GrpcStreamMode): {
  label: string
  arrow: string
  icon: IconName
  badgeClass: string
} {
  if (mode === 'server') {
    return { label: 'Server', arrow: '←', icon: 'arrowLeft', badgeClass: 'm-PUT' }
  }
  if (mode === 'client') {
    return { label: 'Client', arrow: '→', icon: 'arrowRight', badgeClass: 'm-POST' }
  }
  if (mode === 'bidi') {
    return { label: 'Bidi', arrow: '⇄', icon: 'arrowLeftRight', badgeClass: 'm-PATCH' }
  }
  return { label: 'Unary', arrow: '→', icon: 'arrowRight', badgeClass: 'm-GET' }
}

function formatFrameTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const ms = String(d.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

function mergedMetadata(opts: GrpcStudioOptions): Record<string, string> {
  return {
    ...parseHeaderLines(opts.headersRaw),
    ...parseHeaderLines(opts.state.metadataRaw)
  }
}

function ensureSelectedServiceMethod(state: GrpcStudioState): {
  serviceName: string
  method: ProtoMethod | null
} {
  const services = state.schema.services || []
  if (services.length === 0) {
    state.selectedServiceName = ''
    state.selectedMethodName = ''
    return { serviceName: '', method: null }
  }
  let svc = services.find((s) => s.fullName === state.selectedServiceName)
  if (!svc) {
    svc = services.find((s) => s.methods.length > 0) || services[0]
    state.selectedServiceName = svc.fullName
  }
  if (!svc.methods || svc.methods.length === 0) {
    state.selectedMethodName = ''
    return { serviceName: svc.fullName, method: null }
  }
  let method = svc.methods.find((m) => m.name === state.selectedMethodName)
  if (!method) {
    method = svc.methods[0]
    state.selectedMethodName = method.name
  }
  return { serviceName: svc.fullName, method }
}

function applySchemaSelection(state: GrpcStudioState, nextSchema: ProtoSchema): void {
  state.schema = nextSchema
  state.selectedServiceName = ''
  state.selectedMethodName = ''
  const { method } = ensureSelectedServiceMethod(state)
  if (method) {
    const sample = buildSampleProtoPayload(state.schema, method.inputType)
    state.payloadJson = JSON.stringify(sample, null, 2)
  } else {
    state.payloadJson = '{}'
  }
}

function renderHexTable(rawHex: string): HTMLElement {
  const clean = rawHex.replace(/\s+/g, '').toLowerCase()
  const wrap = document.createElement('div')
  wrap.className = 'stack-sm'

  if (!clean) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = '(0 wire bytes)'
    wrap.append(empty)
    return wrap
  }

  const byteCount = Math.floor(clean.length / 2)
  const totalRows = Math.ceil(byteCount / 16)
  const shownRows = Math.min(totalRows, MAX_HEX_ROWS)

  const head = document.createElement('div')
  head.className = 'row wrap'
  const info = document.createElement('span')
  info.className = 'mono muted grow'
  info.textContent = `${formatBytes(byteCount)} (${byteCount} bytes)`
  const cpBtn = document.createElement('button')
  cpBtn.type = 'button'
  cpBtn.className = 'sm ghost'
  cpBtn.append(createIcon('copy', 12))
  const cpLbl = document.createElement('span')
  cpLbl.textContent = 'Copy Hex'
  cpBtn.append(cpLbl)
  cpBtn.addEventListener('click', () => {
    void copyWithFeedback(cpBtn, clean, 'Wire hex copied')
  })
  head.append(info, cpBtn)
  wrap.append(head)

  const table = document.createElement('div')
  table.className = 'hex-table'
  table.setAttribute('role', 'region')
  table.setAttribute('aria-label', 'Protobuf wire hex dump')

  for (let rowIdx = 0; rowIdx < shownRows; rowIdx++) {
    const offset = rowIdx * 16
    const bytesParts: string[] = []
    let ascii = ''
    for (let col = 0; col < 16; col++) {
      const idx = offset + col
      if (idx < byteCount) {
        const pair = clean.slice(idx * 2, idx * 2 + 2)
        bytesParts.push(pair)
        const val = Number.parseInt(pair, 16)
        ascii += val >= 32 && val <= 126 ? String.fromCharCode(val) : '.'
      } else {
        bytesParts.push('  ')
        ascii += ' '
      }
    }

    const row = document.createElement('div')
    row.className = rowIdx >= 40 ? 'hex-row cv-row' : 'hex-row'

    const offEl = document.createElement('span')
    offEl.className = 'hex-offset'
    offEl.textContent = offset.toString(16).padStart(8, '0')

    const hexEl = document.createElement('span')
    hexEl.className = 'hex-bytes'
    hexEl.textContent = `${bytesParts.slice(0, 8).join(' ')}  ${bytesParts.slice(8).join(' ')}`

    const ascEl = document.createElement('span')
    ascEl.className = 'hex-ascii'
    ascEl.textContent = ascii

    row.append(offEl, hexEl, ascEl)
    table.append(row)
  }

  wrap.append(table)
  if (totalRows > shownRows) {
    wrap.append(renderTruncationNotice(shownRows * 16, byteCount, 'bytes'))
  }
  return wrap
}

function renderKeyValueBlock(record: Record<string, string> | undefined, emptyText: string): HTMLElement {
  const pre = document.createElement('pre')
  pre.className = 'wire-dump'
  const entries = Object.entries(record || {})
  pre.textContent =
    entries.length > 0 ? entries.map(([k, v]) => `${k}: ${v}`).join('\n') : emptyText
  return pre
}

export function createGrpcStudioState(): GrpcStudioState {
  const initialSchema = parseProtoSchema(SAMPLE_GRPC_PROTO)
  const firstSvc = initialSchema.services[0]
  const firstMethod = firstSvc?.methods[0]
  const samplePayload = firstMethod
    ? JSON.stringify(buildSampleProtoPayload(initialSchema, firstMethod.inputType), null, 2)
    : '{\n  "name": "world"\n}'

  return {
    schemaSource: 'paste',
    transport: 'grpc',
    protoText: SAMPLE_GRPC_PROTO,
    lastParsedProto: SAMPLE_GRPC_PROTO,
    schema: initialSchema,
    selectedWorkspaceProto: '',
    loadedProtoInfo: null,
    reflectInfo: null,
    selectedServiceName: firstSvc?.fullName || '',
    selectedMethodName: firstMethod?.name || '',
    payloadJson: samplePayload,
    metadataRaw: '',
    busy: false,
    loadingSchema: false,
    schemaLoadGen: 0,
    activeAbort: null,
    unaryResult: null,
    responseTab: 'json',
    activeStreamId: null,
    lastStreamId: null,
    openingStream: false,
    closingStream: false,
    halfClosing: false,
    pendingStreamEvents: [],
    halfClosed: false,
    sendingFrame: false,
    streamFrames: [],
    streamViewMode: 'json',
    streamNewestFirst: true,
    streamFilter: '',
    lastStreamError: ''
  }
}

let liveGrpcFeedRef: { root: HTMLElement; refresh: () => void } | null = null

export function refreshGrpcFeedInPlace(): boolean {
  if (!liveGrpcFeedRef || !liveGrpcFeedRef.root.isConnected) {
    liveGrpcFeedRef = null
    return false
  }
  liveGrpcFeedRef.refresh()
  return true
}

/**
 * Applies a live `grpc.event` worker notification to the gRPC Studio state.
 * Returns true if the event matched the active/recent stream and updated state.
 */
export function applyGrpcStreamEvent(state: GrpcStudioState, ev: GrpcStreamEvent): boolean {
  if (!state.activeStreamId && state.openingStream) {
    state.pendingStreamEvents.push(ev)
    if (state.pendingStreamEvents.length > MAX_STREAM_FRAMES) {
      state.pendingStreamEvents.shift()
    }
    return false
  }

  const matchesActive = Boolean(state.activeStreamId && ev.streamId === state.activeStreamId)
  const matchesRecent = Boolean(state.lastStreamId && ev.streamId === state.lastStreamId)
  if (!matchesActive && !matchesRecent) return false

  // Ignore late open/error status events on an already-closed recent stream
  if (!matchesActive && (ev.kind === 'open' || ev.kind === 'error')) {
    return false
  }

  if (ev.kind === 'open') {
    state.lastStreamError = ''
  } else if (ev.kind === 'error') {
    state.lastStreamError = ev.error || `gRPC stream error (${ev.grpcStatusName || 'UNKNOWN'})`
  } else if (ev.kind === 'close') {
    if (state.activeStreamId === ev.streamId) {
      state.activeStreamId = null
      state.halfClosed = false
      state.halfClosing = false
      state.closingStream = false
    }
  }

  const item: GrpcStreamFrameItem = {
    id: nextFrameId(),
    direction: ev.kind === 'message' ? 'in' : 'sys',
    kind: ev.kind,
    timestamp: ev.timestamp || Date.now(),
    ...(ev.payloadJson !== undefined ? { payloadJson: ev.payloadJson } : {}),
    ...(ev.rawHex ? { rawHex: ev.rawHex } : {}),
    ...(ev.headers ? { headers: ev.headers } : {}),
    ...(ev.trailers ? { trailers: ev.trailers } : {}),
    ...(ev.grpcStatus !== undefined ? { grpcStatus: ev.grpcStatus } : {}),
    ...(ev.grpcStatusName ? { grpcStatusName: ev.grpcStatusName } : {}),
    ...(ev.error ? { error: ev.error } : {})
  }

  state.streamFrames = [item, ...state.streamFrames].slice(0, MAX_STREAM_FRAMES)
  return true
}

function validatePayloadObject(raw: string): { ok: true; text: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, text: '{}' }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'gRPC payload must be a JSON object.' }
    }
    return { ok: true, text: trimmed }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'gRPC payload must be valid JSON.'
    }
  }
}

export function renderGrpcStudio(opts: GrpcStudioOptions): HTMLElement {
  const { state } = opts
  const root = document.createElement('div')
  root.className = 'stack'

  const targetUrl = () => opts.url.trim()
  const activeEnv = () => opts.activeEnv?.()

  const ensurePasteParsed = (): boolean => {
    if (state.schemaSource !== 'paste') return true
    if (state.protoText === state.lastParsedProto) return true
    try {
      const parsed = parseProtoSchema(state.protoText)
      state.lastParsedProto = state.protoText
      state.schema = parsed
      ensureSelectedServiceMethod(state)
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to parse .proto schema.', 'err')
      return false
    }
  }

  const handleLoadWorkspaceProto = async () => {
    const rel = state.selectedWorkspaceProto.trim()
    if (!rel) {
      showToast('Select a workspace .proto file first.', 'warn')
      return
    }
    const myGen = ++state.schemaLoadGen
    state.loadingSchema = true
    opts.onRequestRerender()
    try {
      const loaded = await orca.plugin.request('grpc.loadWorkspaceProto', {
        relativePath: rel
      })
      if (myGen !== state.schemaLoadGen) return
      state.loadedProtoInfo = loaded
      state.protoText = loaded.protoText
      state.lastParsedProto = loaded.protoText
      applySchemaSelection(state, loaded.schema)
      const svcCount = loaded.schema.services.length
      const rpcCount = loaded.schema.services.reduce((n, s) => n + s.methods.length, 0)
      showToast(
        `Loaded ${loaded.relativePath}: ${plural(svcCount, 'service')}, ${plural(rpcCount, 'RPC')}`,
        loaded.missingImports.length > 0 ? 'warn' : 'ok'
      )
    } catch (err) {
      if (myGen !== state.schemaLoadGen) return
      showToast(err instanceof Error ? err.message : 'Failed to load workspace .proto', 'err')
    } finally {
      if (myGen === state.schemaLoadGen) {
        state.loadingSchema = false
        opts.onRequestRerender()
      }
    }
  }

  const handleReflect = async () => {
    const url = targetUrl()
    if (!url) {
      showToast('Enter a gRPC server URL first (e.g. http://127.0.0.1:50051).', 'warn')
      return
    }
    const myGen = ++state.schemaLoadGen
    state.loadingSchema = true
    opts.onRequestRerender()
    try {
      const env = activeEnv()
      const res = await orca.plugin.request(
        'grpc.reflect',
        {
          targetUrl: url,
          metadata: mergedMetadata(opts),
          ...(env ? { envName: env } : {})
        },
        { timeoutMs: 120_000 }
      )
      if (myGen !== state.schemaLoadGen) return
      state.reflectInfo = res
      applySchemaSelection(state, res.schema)
      showToast(
        `Reflected ${plural(res.services.length, 'service')} via ${res.reflectionVersion}`,
        'ok'
      )
    } catch (err) {
      if (myGen !== state.schemaLoadGen) return
      showToast(err instanceof Error ? err.message : 'gRPC Server Reflection failed', 'err')
    } finally {
      if (myGen === state.schemaLoadGen) {
        state.loadingSchema = false
        opts.onRequestRerender()
      }
    }
  }

  const handleParsePaste = () => {
    try {
      const parsed = parseProtoSchema(state.protoText)
      state.schemaLoadGen += 1
      state.loadingSchema = false
      state.lastParsedProto = state.protoText
      applySchemaSelection(state, parsed)
      const rpcCount = parsed.services.reduce((n, s) => n + s.methods.length, 0)
      showToast(
        `Parsed ${plural(parsed.services.length, 'service')}, ${plural(rpcCount, 'RPC')}`,
        rpcCount > 0 ? 'ok' : 'warn'
      )
      opts.onRequestRerender()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to parse .proto text', 'err')
    }
  }

  const handleUnaryCall = async () => {
    if (state.busy) {
      state.activeAbort?.abort()
      return
    }
    const url = targetUrl()
    if (!url) {
      showToast('Enter a gRPC server URL first (e.g. http://127.0.0.1:50051).', 'warn')
      return
    }
    if (!ensurePasteParsed()) return
    const { serviceName, method } = ensureSelectedServiceMethod(state)
    if (!serviceName || !method) {
      showToast('Load, reflect, or parse a .proto schema with at least one RPC first.', 'warn')
      return
    }
    const check = validatePayloadObject(state.payloadJson)
    if (!check.ok) {
      showToast(check.error, 'err')
      return
    }

    state.busy = true
    state.activeAbort = new AbortController()
    opts.onRequestRerender()
    try {
      const env = activeEnv()
      const res = await orca.plugin.request(
        'grpc.call',
        {
          targetUrl: url,
          protoSchema: state.schema,
          ...(state.schemaSource === 'paste' ? { protoText: state.protoText } : {}),
          ...(state.schemaSource === 'workspace' && state.loadedProtoInfo?.relativePath
            ? { protoFilePath: state.loadedProtoInfo.relativePath }
            : {}),
          serviceName,
          methodName: method.name,
          payloadJson: check.text,
          metadata: mergedMetadata(opts),
          transport: state.transport,
          ...(env ? { envName: env } : {})
        },
        { signal: state.activeAbort.signal, timeoutMs: 120_000 }
      )
      state.unaryResult = res
      showToast(
        res.ok
          ? `gRPC ${res.grpcStatusName} in ${res.latencyMs} ms`
          : res.error || res.grpcMessage || `gRPC ${res.grpcStatusName} (${res.grpcStatus})`,
        res.ok ? 'ok' : 'err'
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'gRPC invocation failed', 'err')
    } finally {
      state.busy = false
      state.activeAbort = null
      opts.onRequestRerender()
    }
  }

  const handleOpenStream = async () => {
    const url = targetUrl()
    if (!url) {
      showToast('Enter a gRPC server URL first (e.g. http://127.0.0.1:50051).', 'warn')
      return
    }
    if (!ensurePasteParsed()) return
    const { serviceName, method } = ensureSelectedServiceMethod(state)
    if (!serviceName || !method) {
      showToast('Select a streaming RPC method first.', 'warn')
      return
    }
    const mode = methodStreamMode(method)
    if ((mode === 'client' || mode === 'bidi') && state.transport !== 'grpc') {
      showToast('Client and Bidi streaming require gRPC HTTP/2 transport.', 'warn')
      return
    }
    let initialPayloadJson: string | undefined
    if (mode === 'server') {
      const check = validatePayloadObject(state.payloadJson)
      if (!check.ok) {
        showToast(check.error, 'err')
        return
      }
      initialPayloadJson = check.text
    }

    state.busy = true
    state.openingStream = true
    state.closingStream = false
    state.activeStreamId = null
    state.pendingStreamEvents = []
    state.lastStreamError = ''
    opts.onRequestRerender()
    try {
      const env = activeEnv()
      const res = await orca.plugin.request('grpc.streamOpen', {
        targetUrl: url,
        protoSchema: state.schema,
        ...(state.schemaSource === 'paste' ? { protoText: state.protoText } : {}),
        ...(state.schemaSource === 'workspace' && state.loadedProtoInfo?.relativePath
          ? { protoFilePath: state.loadedProtoInfo.relativePath }
          : {}),
        serviceName,
        methodName: method.name,
        ...(initialPayloadJson !== undefined ? { initialPayloadJson } : {}),
        metadata: mergedMetadata(opts),
        transport: state.transport,
        ...(env ? { envName: env } : {})
      })
      state.openingStream = false
      state.activeStreamId = res.streamId
      state.lastStreamId = res.streamId
      state.halfClosed = false
      state.halfClosing = false
      const buffered = state.pendingStreamEvents
      state.pendingStreamEvents = []
      for (const ev of buffered) {
        if (ev.streamId === res.streamId) {
          applyGrpcStreamEvent(state, ev)
        }
      }
      showToast(`Opened ${res.mode} stream ${res.fullPath}`, 'ok')
    } catch (err) {
      state.openingStream = false
      state.pendingStreamEvents = []
      state.lastStreamError = err instanceof Error ? err.message : 'Failed to open gRPC stream'
      showToast(state.lastStreamError, 'err')
    } finally {
      state.busy = false
      opts.onRequestRerender()
    }
  }

  const handleSendFrame = async () => {
    if (!state.activeStreamId) return
    const check = validatePayloadObject(state.payloadJson)
    if (!check.ok) {
      showToast(check.error, 'err')
      return
    }
    state.sendingFrame = true
    opts.onRequestRerender()
    try {
      const res = await orca.plugin.request('grpc.streamSend', {
        streamId: state.activeStreamId,
        payloadJson: check.text
      })
      let parsedPayload: unknown = check.text
      try {
        parsedPayload = JSON.parse(check.text)
      } catch {
        // keep text fallback
      }
      state.streamFrames = [
        {
          id: nextFrameId(),
          direction: 'out' as const,
          kind: 'sent' as const,
          timestamp: Date.now(),
          payloadJson: parsedPayload,
          byteLength: res.byteLength
        },
        ...state.streamFrames
      ].slice(0, MAX_STREAM_FRAMES)
      showToast(`Sent frame (${formatBytes(res.byteLength)})`, 'ok')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to send gRPC frame', 'err')
    } finally {
      state.sendingFrame = false
      opts.onRequestRerender()
    }
  }

  const handleHalfClose = async () => {
    if (!state.activeStreamId || state.halfClosed || state.halfClosing) return
    state.halfClosing = true
    opts.onRequestRerender()
    try {
      await orca.plugin.request('grpc.streamHalfClose', {
        streamId: state.activeStreamId
      })
      state.halfClosed = true
      showToast('Client write stream half-closed; waiting for server responses', 'info')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Half-close failed', 'err')
    } finally {
      state.halfClosing = false
      opts.onRequestRerender()
    }
  }

  const handleCloseStream = async () => {
    const id = state.activeStreamId
    if (!id || state.closingStream) return
    state.closingStream = true
    opts.onRequestRerender()
    try {
      await orca.plugin.request('grpc.streamClose', { streamId: id })
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to close stream', 'warn')
    } finally {
      state.activeStreamId = null
      state.halfClosed = false
      state.halfClosing = false
      state.closingStream = false
      opts.onRequestRerender()
    }
  }

  // --- 1. Schema Source Switcher & Transport Bar ---
  const schemaSection = document.createElement('div')
  schemaSection.className = 'stack-sm'

  const topRow = document.createElement('div')
  topRow.className = 'row wrap'

  const srcSeg = document.createElement('div')
  srcSeg.className = 'segmented'
  srcSeg.setAttribute('role', 'group')
  srcSeg.setAttribute('aria-label', 'Protobuf schema source')

  const protoFiles = opts.workspace?.protoFiles || []
  const srcModes: { id: GrpcSchemaSourceMode; label: string }[] = [
    {
      id: 'workspace',
      label: protoFiles.length > 0 ? `Workspace (${protoFiles.length})` : 'Workspace .proto'
    },
    { id: 'reflect', label: 'Reflect' },
    { id: 'paste', label: 'Paste .proto' }
  ]
  for (const m of srcModes) {
    const b = document.createElement('button')
    b.type = 'button'
    b.setAttribute('aria-pressed', String(state.schemaSource === m.id))
    b.textContent = m.label
    b.disabled = Boolean(state.activeStreamId)
    b.addEventListener('click', () => {
      if (state.schemaSource === m.id) return
      state.schemaSource = m.id
      opts.onRequestRerender()
    })
    srcSeg.append(b)
  }

  const transportSel = document.createElement('select')
  transportSel.setAttribute('aria-label', 'gRPC transport protocol')
  transportSel.disabled = Boolean(state.activeStreamId || state.busy)
  const transportOptions: [GrpcTransport, string][] = [
    ['grpc', 'gRPC HTTP/2'],
    ['grpc-web', 'gRPC-Web Binary'],
    ['grpc-web-text', 'gRPC-Web Text']
  ]
  for (const [val, label] of transportOptions) {
    const o = document.createElement('option')
    o.value = val
    o.textContent = label
    o.selected = state.transport === val
    transportSel.append(o)
  }
  transportSel.addEventListener('change', () => {
    const v = transportSel.value
    state.transport = v === 'grpc-web' || v === 'grpc-web-text' ? v : 'grpc'
    opts.onRequestRerender()
  })

  topRow.append(srcSeg, transportSel)
  schemaSection.append(topRow)

  // Schema source panel body
  if (state.schemaSource === 'workspace') {
    if (protoFiles.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'inline-result muted'
      empty.textContent =
        'No .proto files found in this workspace. Switch to Reflect or Paste .proto.'
      schemaSection.append(empty)
    } else {
      if (!protoFiles.some((f) => f.relativePath === state.selectedWorkspaceProto)) {
        state.selectedWorkspaceProto = protoFiles[0].relativePath
      }
      const pickRow = document.createElement('div')
      pickRow.className = 'row wrap'
      const fileSel = document.createElement('select')
      fileSel.className = 'mono grow'
      fileSel.setAttribute('aria-label', 'Workspace .proto file')
      fileSel.disabled = state.loadingSchema || Boolean(state.activeStreamId)
      for (const f of protoFiles) {
        const o = document.createElement('option')
        o.value = f.relativePath
        o.textContent = f.relativePath
        o.selected = f.relativePath === state.selectedWorkspaceProto
        fileSel.append(o)
      }
      fileSel.addEventListener('change', () => {
        state.selectedWorkspaceProto = fileSel.value
      })

      const loadBtn = document.createElement('button')
      loadBtn.type = 'button'
      loadBtn.className = 'sm'
      loadBtn.disabled = state.loadingSchema || Boolean(state.activeStreamId)
      if (state.loadingSchema) loadBtn.append(createIcon('spinner', 13))
      else loadBtn.append(createIcon('file', 13))
      const loadLbl = document.createElement('span')
      loadLbl.textContent = state.loadingSchema ? 'Loading…' : 'Load'
      loadBtn.append(loadLbl)
      loadBtn.addEventListener('click', () => void handleLoadWorkspaceProto())

      pickRow.append(fileSel, loadBtn)
      schemaSection.append(pickRow)

      if (state.loadedProtoInfo) {
        const info = state.loadedProtoInfo
        const summary = document.createElement('div')
        summary.className = 'inline-result'
        const line = document.createElement('div')
        line.className = 'row wrap'
        const okBadge = document.createElement('span')
        okBadge.className = 'badge st-2xx'
        okBadge.textContent = 'Loaded'
        const pathEl = document.createElement('code')
        pathEl.className = 'mono truncate grow'
        pathEl.textContent = info.relativePath
        line.append(okBadge, pathEl)
        summary.append(line)

        const importedFiles = Array.isArray(info.importedFiles) ? info.importedFiles : []
        const missingImports = Array.isArray(info.missingImports) ? info.missingImports : []
        if (importedFiles.length > 0) {
          const impEl = document.createElement('div')
          impEl.className = 'muted mono'
          impEl.style.fontSize = '0.75rem'
          impEl.textContent = `Resolved imports (${importedFiles.length}): ${importedFiles.join(', ')}`
          summary.append(impEl)
        }
        schemaSection.append(summary)

        if (missingImports.length > 0) {
          const warn = document.createElement('div')
          warn.className = 'field-warn'
          warn.setAttribute('role', 'alert')
          warn.append(createIcon('alertTriangle', 14))
          const msg = document.createElement('span')
          msg.textContent = `Missing imports (${missingImports.length}): ${missingImports.join(', ')}`
          warn.append(msg)
          schemaSection.append(warn)
        }
      }
    }
  } else if (state.schemaSource === 'reflect') {
    const refRow = document.createElement('div')
    refRow.className = 'row wrap'
    const refBtn = document.createElement('button')
    refBtn.type = 'button'
    refBtn.className = 'sm'
    refBtn.disabled = state.loadingSchema || Boolean(state.activeStreamId)
    refBtn.append(createIcon(state.loadingSchema ? 'spinner' : 'globe', 13))
    const refLbl = document.createElement('span')
    refLbl.textContent = state.loadingSchema ? 'Reflecting…' : 'Reflect Server'
    refBtn.append(refLbl)
    refBtn.addEventListener('click', () => void handleReflect())

    const hint = document.createElement('span')
    hint.className = 'muted grow'
    hint.style.fontSize = '0.75rem'
    hint.textContent = 'Discovers services & descriptors via gRPC Server Reflection (v1 / v1alpha).'
    refRow.append(refBtn, hint)
    schemaSection.append(refRow)

    if (state.reflectInfo) {
      const ref = state.reflectInfo
      const refBox = document.createElement('div')
      refBox.className = 'inline-result'

      const rHead = document.createElement('div')
      rHead.className = 'row wrap'
      const vBadge = document.createElement('span')
      vBadge.className = 'badge st-2xx'
      vBadge.textContent = `Reflection ${ref.reflectionVersion}`
      const svcSummary = document.createElement('span')
      svcSummary.className = 'mono muted grow'
      svcSummary.style.fontSize = '0.75rem'
      svcSummary.textContent = `${plural(ref.services.length, 'service')}: ${ref.services.join(', ') || '(none)'}`
      rHead.append(vBadge, svcSummary)
      refBox.append(rHead)

      if (ref.protoPreview) {
        const det = document.createElement('details')
        det.className = 'section-disclosure'
        const sum = document.createElement('summary')
        sum.append(createIcon('code', 13))
        const sumTxt = document.createElement('span')
        sumTxt.className = 'grow'
        sumTxt.textContent = 'Reconstructed .proto preview'
        sum.append(sumTxt)

        const body = document.createElement('div')
        body.className = 'section-body'
        const cpBtn = document.createElement('button')
        cpBtn.type = 'button'
        cpBtn.className = 'sm ghost'
        cpBtn.style.alignSelf = 'flex-start'
        cpBtn.append(createIcon('copy', 12))
        const cpSpan = document.createElement('span')
        cpSpan.textContent = 'Copy Preview'
        cpBtn.append(cpSpan)
        cpBtn.addEventListener('click', () => {
          void copyWithFeedback(cpBtn, ref.protoPreview, 'Reconstructed .proto copied')
        })
        const pre = document.createElement('pre')
        pre.className = 'code-view'
        pre.style.maxBlockSize = '180px'
        pre.textContent = ref.protoPreview
        body.append(cpBtn, pre)
        det.append(sum, body)
        refBox.append(det)
      }
      schemaSection.append(refBox)
    }
  } else {
    const pasteHead = document.createElement('div')
    pasteHead.className = 'row wrap'
    const protoId = nextUid('grpc-proto')
    const protoLbl = document.createElement('label')
    protoLbl.htmlFor = protoId
    protoLbl.className = 'field-label grow'
    protoLbl.style.margin = '0'
    protoLbl.textContent = 'Protobuf Schema (.proto)'

    const sampleBtn = document.createElement('button')
    sampleBtn.type = 'button'
    sampleBtn.className = 'sm ghost'
    sampleBtn.textContent = 'Sample'
    sampleBtn.disabled = Boolean(state.activeStreamId)
    sampleBtn.addEventListener('click', () => {
      state.protoText = SAMPLE_GRPC_PROTO
      handleParsePaste()
    })

    const parseBtn = document.createElement('button')
    parseBtn.type = 'button'
    parseBtn.className = 'sm'
    parseBtn.textContent = 'Parse .proto'
    parseBtn.disabled = Boolean(state.activeStreamId)
    parseBtn.addEventListener('click', () => handleParsePaste())

    pasteHead.append(protoLbl, sampleBtn, parseBtn)

    const protoTa = document.createElement('textarea')
    protoTa.id = protoId
    protoTa.className = 'code'
    protoTa.rows = 5
    protoTa.value = state.protoText
    protoTa.disabled = Boolean(state.activeStreamId)
    protoTa.placeholder = 'syntax = "proto3";\nservice Greeter { rpc SayHello (Req) returns (Res); }'
    protoTa.addEventListener('input', () => {
      state.protoText = protoTa.value
    })
    schemaSection.append(pasteHead, protoTa)
  }

  root.append(schemaSection)

  // --- 2. Service & Method Picker + Stream Mode Badge ---
  const { serviceName, method } = ensureSelectedServiceMethod(state)
  const services = state.schema.services || []
  const activeService = services.find((s) => s.fullName === serviceName)
  const activeMode: GrpcStreamMode = method ? methodStreamMode(method) : 'unary'
  const isStreamingMethod = activeMode !== 'unary'
  const modeMeta = streamModeMeta(activeMode)
  const transportIncompatible =
    (activeMode === 'client' || activeMode === 'bidi') && state.transport !== 'grpc'

  const rpcSection = document.createElement('div')
  rpcSection.className = 'stack-sm card-divider'

  if (services.length === 0 || !method) {
    const emptyRpc = document.createElement('div')
    emptyRpc.className = 'muted'
    emptyRpc.textContent =
      'No gRPC services or RPC methods loaded. Load a workspace .proto, reflect a server, or paste & parse a .proto definition.'
    rpcSection.append(emptyRpc)
  } else {
    const selRow = document.createElement('div')
    selRow.className = 'row wrap'

    const svcSel = document.createElement('select')
    svcSel.setAttribute('aria-label', 'gRPC Service')
    svcSel.className = 'mono'
    svcSel.style.flex = '1 1 130px'
    svcSel.disabled = Boolean(state.activeStreamId || state.busy)
    for (const s of services) {
      const o = document.createElement('option')
      o.value = s.fullName
      o.textContent = s.fullName
      o.selected = s.fullName === serviceName
      svcSel.append(o)
    }
    svcSel.addEventListener('change', () => {
      state.selectedServiceName = svcSel.value
      state.selectedMethodName = ''
      const next = ensureSelectedServiceMethod(state)
      if (next.method) {
        state.payloadJson = JSON.stringify(
          buildSampleProtoPayload(state.schema, next.method.inputType),
          null,
          2
        )
      }
      opts.onRequestRerender()
    })

    const mSel = document.createElement('select')
    mSel.setAttribute('aria-label', 'gRPC Method')
    mSel.className = 'mono'
    mSel.style.flex = '1 1 130px'
    mSel.disabled = Boolean(state.activeStreamId || state.busy)
    for (const m of activeService?.methods || []) {
      const o = document.createElement('option')
      o.value = m.name
      const mm = streamModeMeta(methodStreamMode(m))
      o.textContent = `${m.name} (${mm.label} ${mm.arrow})`
      o.selected = m.name === method.name
      mSel.append(o)
    }
    mSel.addEventListener('change', () => {
      state.selectedMethodName = mSel.value
      const next = ensureSelectedServiceMethod(state)
      if (next.method) {
        state.payloadJson = JSON.stringify(
          buildSampleProtoPayload(state.schema, next.method.inputType),
          null,
          2
        )
      }
      opts.onRequestRerender()
    })

    const modeBadge = document.createElement('span')
    modeBadge.className = `badge ${modeMeta.badgeClass}`
    modeBadge.append(createIcon(modeMeta.icon, 11))
    const modeTxt = document.createElement('span')
    modeTxt.textContent = `${modeMeta.label} ${modeMeta.arrow}`
    modeBadge.append(modeTxt)
    modeBadge.title = `RPC stream mode: ${modeMeta.label}`

    selRow.append(svcSel, mSel, modeBadge)

    const sigLine = document.createElement('div')
    sigLine.className = 'mono muted truncate'
    sigLine.style.fontSize = '0.75rem'
    const inSig = method.clientStreaming ? `stream ${method.inputType}` : method.inputType
    const outSig = method.serverStreaming ? `stream ${method.outputType}` : method.outputType
    sigLine.textContent = `${method.fullPath} (${inSig}) -> (${outSig})`
    sigLine.title = sigLine.textContent

    rpcSection.append(selRow, sigLine)
  }

  if (transportIncompatible) {
    const warn = document.createElement('div')
    warn.className = 'field-warn'
    warn.setAttribute('role', 'alert')
    warn.append(createIcon('alertTriangle', 14))
    const msg = document.createElement('span')
    msg.className = 'grow'
    msg.textContent = `${modeMeta.label} streaming requires gRPC HTTP/2 transport (gRPC-Web only supports Unary and Server streaming).`
    const switchBtn = document.createElement('button')
    switchBtn.type = 'button'
    switchBtn.className = 'sm'
    switchBtn.textContent = 'Switch to HTTP/2'
    switchBtn.addEventListener('click', () => {
      state.transport = 'grpc'
      opts.onRequestRerender()
    })
    warn.append(msg, switchBtn)
    rpcSection.append(warn)
  }

  // --- 3. Payload JSON & Metadata ---
  const payHead = document.createElement('div')
  payHead.className = 'row wrap'
  const payId = nextUid('grpc-payload')
  const payLbl = document.createElement('label')
  payLbl.htmlFor = payId
  payLbl.className = 'field-label grow'
  payLbl.style.margin = '0'
  payLbl.textContent = isStreamingMethod ? 'Message Frame Payload (JSON)' : 'Request Payload (JSON)'

  const samplePayBtn = document.createElement('button')
  samplePayBtn.type = 'button'
  samplePayBtn.className = 'sm ghost'
  samplePayBtn.textContent = 'Sample'
  samplePayBtn.disabled = !method
  samplePayBtn.addEventListener('click', () => {
    if (!method) return
    state.payloadJson = JSON.stringify(
      buildSampleProtoPayload(state.schema, method.inputType),
      null,
      2
    )
    opts.onRequestRerender()
  })

  const fmtPayBtn = document.createElement('button')
  fmtPayBtn.type = 'button'
  fmtPayBtn.className = 'sm ghost'
  fmtPayBtn.textContent = 'Format'
  fmtPayBtn.addEventListener('click', () => {
    const res = tryFormatJson(state.payloadJson)
    if (!res.isJson) {
      showToast('Payload is not valid JSON.', 'warn')
      return
    }
    state.payloadJson = res.formatted
    payTa.value = res.formatted
    payErr.style.display = 'none'
  })

  payHead.append(payLbl, samplePayBtn, fmtPayBtn)

  const payTa = document.createElement('textarea')
  payTa.id = payId
  payTa.className = 'code'
  payTa.rows = 4
  payTa.value = state.payloadJson
  payTa.placeholder = '{\n  "name": "world"\n}'

  const payErr = document.createElement('div')
  payErr.className = 'field-error'
  payErr.setAttribute('role', 'alert')
  payErr.style.display = 'none'

  const checkPayload = () => {
    const check = validatePayloadObject(payTa.value)
    if (check.ok) {
      payErr.style.display = 'none'
    } else {
      payErr.style.display = ''
      payErr.textContent = check.error
    }
  }
  checkPayload()
  payTa.addEventListener('input', () => {
    state.payloadJson = payTa.value
    checkPayload()
  })

  rpcSection.append(payHead, payTa, payErr)

  // Collapsible gRPC Metadata
  const metaDet = document.createElement('details')
  metaDet.className = 'section-disclosure'
  const metaCount = Object.keys(mergedMetadata(opts)).length
  const metaSum = document.createElement('summary')
  metaSum.append(createIcon('key', 13))
  const metaTitle = document.createElement('span')
  metaTitle.className = 'grow'
  metaTitle.textContent = metaCount > 0 ? `gRPC Metadata (${metaCount})` : 'gRPC Metadata'
  metaSum.append(metaTitle)

  const metaBody = document.createElement('div')
  metaBody.className = 'section-body'
  const metaId = nextUid('grpc-meta')
  const metaLbl = document.createElement('label')
  metaLbl.htmlFor = metaId
  metaLbl.className = 'field-label'
  metaLbl.textContent = 'Metadata headers (one Key: Value per line; {{VAR}} supported)'
  const metaTa = document.createElement('textarea')
  metaTa.id = metaId
  metaTa.className = 'code'
  metaTa.rows = 2
  metaTa.value = state.metadataRaw
  metaTa.placeholder = 'authorization: Bearer {{API_TOKEN}}\nx-request-id: {{$uuid}}'
  metaTa.addEventListener('input', () => {
    state.metadataRaw = metaTa.value
  })
  metaBody.append(metaLbl, metaTa)
  metaDet.append(metaSum, metaBody)
  rpcSection.append(metaDet)

  // --- 4. Execution Action Bar (Single .primary CTA) ---
  const actionRow = document.createElement('div')
  actionRow.className = 'row wrap'

  if (!isStreamingMethod) {
    const invokeBtn = document.createElement('button')
    invokeBtn.type = 'button'
    invokeBtn.className = state.busy ? 'sm danger' : 'sm primary'
    invokeBtn.disabled = !method && !state.busy
    invokeBtn.append(createIcon(state.busy ? 'close' : 'play', 13))
    const lbl = document.createElement('span')
    lbl.textContent = state.busy ? 'Cancel RPC' : 'Invoke RPC'
    invokeBtn.append(lbl)
    invokeBtn.addEventListener('click', () => void handleUnaryCall())
    actionRow.append(invokeBtn)
  } else {
    const streamOpen = Boolean(state.activeStreamId)
    const canClientSend = activeMode === 'client' || activeMode === 'bidi'

    if (!streamOpen) {
      const openBtn = document.createElement('button')
      openBtn.type = 'button'
      openBtn.className = 'sm primary'
      openBtn.disabled = state.busy || !method || transportIncompatible
      openBtn.append(createIcon(state.busy ? 'spinner' : 'radio', 13))
      const openLbl = document.createElement('span')
      openLbl.textContent = state.busy ? 'Opening…' : 'Open Stream'
      openBtn.append(openLbl)
      openBtn.addEventListener('click', () => void handleOpenStream())
      actionRow.append(openBtn)
    } else {
      if (canClientSend) {
        const sendBtn = document.createElement('button')
        sendBtn.type = 'button'
        sendBtn.className = 'sm primary'
        sendBtn.disabled = state.halfClosed || state.sendingFrame
        sendBtn.append(createIcon(state.sendingFrame ? 'spinner' : 'play', 13))
        const sLbl = document.createElement('span')
        sLbl.textContent = state.sendingFrame ? 'Sending…' : 'Send Frame'
        sendBtn.append(sLbl)
        sendBtn.addEventListener('click', () => void handleSendFrame())

        const halfBtn = document.createElement('button')
        halfBtn.type = 'button'
        halfBtn.className = 'sm'
        halfBtn.disabled = state.halfClosed || state.halfClosing
        halfBtn.textContent = state.halfClosing
          ? 'Half-Closing…'
          : state.halfClosed
            ? 'Half-Closed'
            : 'Half-Close'
        halfBtn.title = 'Signal end of client request messages while keeping server stream open'
        halfBtn.addEventListener('click', () => void handleHalfClose())

        actionRow.append(sendBtn, halfBtn)
      }

      const closeBtn = document.createElement('button')
      closeBtn.type = 'button'
      closeBtn.className = 'sm danger'
      closeBtn.disabled = state.closingStream
      closeBtn.append(createIcon(state.closingStream ? 'spinner' : 'close', 13))
      const cLbl = document.createElement('span')
      cLbl.textContent = state.closingStream ? 'Closing…' : 'Close'
      closeBtn.append(cLbl)
      closeBtn.addEventListener('click', () => void handleCloseStream())
      actionRow.append(closeBtn)

      const liveBadge = document.createElement('span')
      liveBadge.className = state.halfClosed ? 'badge st-3xx' : 'badge st-2xx'
      if (!state.halfClosed) {
        const dot = document.createElement('span')
        dot.className = 'live-pulse-dot'
        dot.setAttribute('aria-hidden', 'true')
        liveBadge.append(dot)
      }
      const liveTxt = document.createElement('span')
      liveTxt.textContent = state.halfClosed ? 'Half-Closed' : 'Stream Open'
      liveBadge.append(liveTxt)
      actionRow.append(liveBadge)
    }
  }

  rpcSection.append(actionRow)
  root.append(rpcSection)

  // --- 5. Unary Response Viewer ---
  if (!isStreamingMethod && state.unaryResult) {
    const res = state.unaryResult
    const resBox = document.createElement('div')
    resBox.className = 'inline-result'

    const resHead = document.createElement('div')
    resHead.className = 'row wrap'
    const stBadge = document.createElement('span')
    stBadge.className = `badge ${res.ok ? 'st-2xx' : 'st-5xx'}`
    stBadge.textContent = `gRPC ${res.grpcStatusName} (${res.grpcStatus})`

    const lat = document.createElement('span')
    lat.className = 'mono muted grow'
    lat.textContent = `${res.latencyMs} ms`

    const cpResBtn = document.createElement('button')
    cpResBtn.type = 'button'
    cpResBtn.className = 'sm ghost'
    cpResBtn.append(createIcon('copy', 12))
    const cpTxt = document.createElement('span')
    cpTxt.textContent = 'Copy JSON'
    cpResBtn.append(cpTxt)
    cpResBtn.addEventListener('click', () => {
      const text =
        res.responseJson !== undefined
          ? JSON.stringify(res.responseJson, null, 2)
          : res.rawHex || res.error || ''
      void copyWithFeedback(cpResBtn, text, 'gRPC response copied')
    })

    resHead.append(stBadge, lat, cpResBtn)
    resBox.append(resHead)

    if (!res.ok && (res.error || res.grpcMessage)) {
      const errBanner = document.createElement('div')
      errBanner.className = 'field-error'
      errBanner.setAttribute('role', 'alert')
      errBanner.textContent = res.error || res.grpcMessage || 'gRPC error'
      resBox.append(errBanner)
    }

    const tablist = document.createElement('div')
    tablist.className = 'tablist'
    tablist.setAttribute('role', 'tablist')
    tablist.setAttribute('aria-label', 'gRPC response inspector')

    const headerCount = Object.keys(res.headers || {}).length
    const trailerCount = Object.keys(res.trailers || {}).length
    const rTabs: { id: GrpcResponseTab; label: string }[] = [
      { id: 'json', label: 'JSON' },
      { id: 'hex', label: 'Hex' },
      { id: 'headers', label: `Headers (${headerCount})` },
      { id: 'trailers', label: `Trailers (${trailerCount})` }
    ]

    for (const t of rTabs) {
      const tb = document.createElement('button')
      tb.type = 'button'
      tb.id = `grpc-res-tab-${t.id}`
      tb.setAttribute('role', 'tab')
      tb.setAttribute('aria-selected', String(state.responseTab === t.id))
      tb.textContent = t.label
      tb.addEventListener('click', () => {
        state.responseTab = t.id
        opts.onRequestRerender()
      })
      tablist.append(tb)
    }
    enableTablistKeyboard(tablist)
    syncTablistRoving(tablist)
    resBox.append(tablist)

    const panel = document.createElement('div')
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-labelledby', `grpc-res-tab-${state.responseTab}`)

    if (state.responseTab === 'json') {
      const pre = document.createElement('pre')
      pre.className = 'code-view'
      pre.style.maxBlockSize = '240px'
      const bodyStr =
        res.responseJson !== undefined
          ? JSON.stringify(res.responseJson, null, 2)
          : res.error || '(empty response)'
      renderHighlightedJson(pre, bodyStr)
      panel.append(pre)
    } else if (state.responseTab === 'hex') {
      panel.append(renderHexTable(res.rawHex || ''))
    } else if (state.responseTab === 'headers') {
      panel.append(renderKeyValueBlock(res.headers, '(no response headers)'))
    } else {
      panel.append(renderKeyValueBlock(res.trailers, '(no response trailers)'))
    }

    resBox.append(panel)
    root.append(resBox)
  }

  // --- 6. Live Streaming Frame Feed ---
  if (isStreamingMethod || state.streamFrames.length > 0 || state.activeStreamId) {
    const feedSection = document.createElement('div')
    feedSection.className = 'stack-sm card-divider'

    const feedHead = document.createElement('div')
    feedHead.className = 'row wrap'

    const title = document.createElement('strong')
    title.style.fontSize = '0.78rem'
    title.textContent = `Stream Feed (${state.streamFrames.length})`

    const viewSeg = document.createElement('div')
    viewSeg.className = 'segmented'
    viewSeg.setAttribute('role', 'group')
    viewSeg.setAttribute('aria-label', 'Stream frame format')
    for (const [m, lbl] of [
      ['json', 'JSON'],
      ['hex', 'Hex']
    ] as const) {
      const b = document.createElement('button')
      b.type = 'button'
      b.setAttribute('aria-pressed', String(state.streamViewMode === m))
      b.textContent = lbl
      b.addEventListener('click', () => {
        if (state.streamViewMode === m) return
        state.streamViewMode = m
        for (const child of Array.from(viewSeg.querySelectorAll('button'))) {
          child.setAttribute('aria-pressed', String(child === b))
        }
        renderFeedList()
      })
      viewSeg.append(b)
    }

    const orderBtn = document.createElement('button')
    orderBtn.type = 'button'
    orderBtn.className = 'sm ghost'
    orderBtn.textContent = state.streamNewestFirst ? 'Newest' : 'Oldest'
    orderBtn.title = 'Toggle chronological order'
    orderBtn.addEventListener('click', () => {
      state.streamNewestFirst = !state.streamNewestFirst
      opts.onRequestRerender()
    })

    const clearBtn = document.createElement('button')
    clearBtn.type = 'button'
    clearBtn.className = 'sm ghost'
    clearBtn.textContent = 'Clear'
    clearBtn.disabled = state.streamFrames.length === 0
    clearBtn.addEventListener('click', () => {
      state.streamFrames = []
      state.lastStreamError = ''
      opts.onRequestRerender()
    })

    const spacer = document.createElement('span')
    spacer.className = 'spacer'

    feedHead.append(title, spacer, viewSeg, orderBtn, clearBtn)
    feedSection.append(feedHead)

    const errSlot = document.createElement('div')
    const syncStreamErrSlot = () => {
      errSlot.textContent = ''
      if (state.lastStreamError) {
        const errEl = document.createElement('div')
        errEl.className = 'field-error'
        errEl.setAttribute('role', 'alert')
        errEl.textContent = state.lastStreamError
        errSlot.append(errEl)
      }
    }
    syncStreamErrSlot()
    feedSection.append(errSlot)

    const filterInp = document.createElement('input')
    filterInp.type = 'search'
    filterInp.placeholder = 'Filter stream frames…'
    filterInp.setAttribute('aria-label', 'Filter gRPC stream frames')
    filterInp.value = state.streamFilter
    feedSection.append(filterInp)

    const feedList = document.createElement('div')
    feedList.className = 'stack-sm'
    feedList.setAttribute('role', 'log')
    feedList.setAttribute('aria-live', 'polite')
    feedList.setAttribute('aria-label', 'gRPC stream frames')

    const feedTruncSlot = document.createElement('div')
    let lastRenderedHeadId = ''

    const matchesFrameFilter = (f: GrpcStreamFrameItem, q: string): boolean => {
      if (!q) return true
      const hay = [
        f.kind,
        f.grpcStatusName || '',
        f.error || '',
        f.rawHex || '',
        f.payloadJson !== undefined ? JSON.stringify(f.payloadJson) : '',
        f.headers ? JSON.stringify(f.headers) : '',
        f.trailers ? JSON.stringify(f.trailers) : ''
      ]
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    }

    const buildFrameNode = (frame: GrpcStreamFrameItem, deferred: boolean): HTMLDivElement => {
      const row = document.createElement('div')
      row.className = deferred ? 'inline-result cv-row' : 'inline-result'

      const meta = document.createElement('div')
      meta.className = 'row wrap'

      const kindBadge = document.createElement('span')
      if (frame.kind === 'sent') {
        kindBadge.className = 'badge m-POST'
        kindBadge.textContent = '→ OUT'
      } else if (frame.kind === 'message') {
        kindBadge.className = 'badge m-GET'
        kindBadge.textContent = '← IN'
      } else if (frame.kind === 'headers') {
        kindBadge.className = 'badge m-PUT'
        kindBadge.textContent = '◆ HDR'
      } else if (frame.kind === 'trailers') {
        kindBadge.className = 'badge m-PATCH'
        kindBadge.textContent = '■ TRAIL'
      } else if (frame.kind === 'error') {
        kindBadge.className = 'badge st-5xx'
        kindBadge.textContent = '✕ ERR'
      } else if (frame.kind === 'open') {
        kindBadge.className = 'badge st-2xx'
        kindBadge.textContent = '● OPEN'
      } else {
        kindBadge.className = 'badge m-HEAD'
        kindBadge.textContent = '○ CLOSE'
      }

      const timeEl = document.createElement('span')
      timeEl.className = 'mono muted'
      timeEl.style.fontSize = '0.75rem'
      timeEl.textContent = formatFrameTime(frame.timestamp)

      meta.append(kindBadge, timeEl)

      if (frame.grpcStatus !== undefined) {
        const stPill = document.createElement('span')
        stPill.className = `badge ${frame.grpcStatus === 0 ? 'st-2xx' : 'st-5xx'}`
        stPill.textContent = `${frame.grpcStatusName || 'STATUS'} (${frame.grpcStatus})`
        meta.append(stPill)
      }
      if (frame.byteLength !== undefined) {
        const sz = document.createElement('span')
        sz.className = 'mono muted'
        sz.style.fontSize = '0.75rem'
        sz.textContent = formatBytes(frame.byteLength)
        meta.append(sz)
      }

      row.append(meta)

      if (frame.error) {
        const errLine = document.createElement('div')
        errLine.className = 'mono'
        errLine.style.color = 'var(--as-err)'
        errLine.style.fontSize = '0.75rem'
        errLine.textContent = frame.error
        row.append(errLine)
      }

      if (frame.headers && Object.keys(frame.headers).length > 0) {
        row.append(renderKeyValueBlock(frame.headers, ''))
      }

      if (frame.trailers && Object.keys(frame.trailers).length > 0) {
        row.append(renderKeyValueBlock(frame.trailers, ''))
      }

      if (state.streamViewMode === 'hex' && frame.rawHex) {
        row.append(renderHexTable(frame.rawHex))
      } else if (frame.payloadJson !== undefined) {
        const pre = document.createElement('pre')
        pre.className = 'code-view'
        pre.style.maxBlockSize = '150px'
        const txt =
          typeof frame.payloadJson === 'string'
            ? frame.payloadJson
            : JSON.stringify(frame.payloadJson, null, 2)
        renderHighlightedJson(pre, txt)
        row.append(pre)
      } else if (frame.rawHex) {
        row.append(renderHexTable(frame.rawHex))
      }

      return row
    }

    const renderFeedList = () => {
      feedList.textContent = ''
      feedTruncSlot.textContent = ''
      lastRenderedHeadId = state.streamFrames[0]?.id || ''
      const q = state.streamFilter.trim().toLowerCase()
      const ordered = state.streamNewestFirst
        ? state.streamFrames
        : [...state.streamFrames].reverse()

      const filtered = ordered.filter((f) => matchesFrameFilter(f, q))

      if (filtered.length === 0) {
        if (state.streamFrames.length === 0) {
          const empty = createEmptyStateGraphic('streams', {
            title: 'No gRPC stream frames yet',
            subtitle:
              'Click Open Stream to start sending and receiving live Protobuf messages, headers, and trailers.'
          })
          empty.dataset.emptyFeed = 'true'
          feedList.append(empty)
        } else {
          const empty = document.createElement('div')
          empty.className = 'muted'
          empty.dataset.emptyFeed = 'true'
          empty.style.fontSize = '0.76rem'
          empty.textContent = `No frames matching "${state.streamFilter}".`
          feedList.append(empty)
        }
        return
      }

      const frag = document.createDocumentFragment()
      const visible = state.streamNewestFirst ? filtered.slice(0, 150) : filtered.slice(-150)
      visible.forEach((frame, idx) => {
        frag.append(buildFrameNode(frame, idx >= 40))
      })
      feedList.append(frag)
      if (filtered.length > 150) {
        feedTruncSlot.append(renderTruncationNotice(150, filtered.length, 'frames'))
      }
    }

    const refreshFeedIncremental = () => {
      title.textContent = `Stream Feed (${state.streamFrames.length})`
      clearBtn.disabled = state.streamFrames.length === 0
      syncStreamErrSlot()

      if (state.streamFrames.length === 0 || !lastRenderedHeadId) {
        renderFeedList()
        return
      }
      const headIdx = state.streamFrames.findIndex((f) => f.id === lastRenderedHeadId)
      if (headIdx === 0) return
      if (headIdx < 0 || headIdx > 50) {
        renderFeedList()
        return
      }
      const q = state.streamFilter.trim().toLowerCase()
      const newFrames = state.streamFrames.slice(0, headIdx)
      lastRenderedHeadId = state.streamFrames[0]?.id || ''
      let inserted = false
      for (let i = newFrames.length - 1; i >= 0; i--) {
        const frame = newFrames[i]
        if (!matchesFrameFilter(frame, q)) continue
        if (!inserted) {
          const empty = feedList.querySelector('[data-empty-feed="true"]')
          if (empty) empty.remove()
          inserted = true
        }
        const node = buildFrameNode(frame, feedList.children.length >= 40)
        if (state.streamNewestFirst) {
          feedList.prepend(node)
          while (feedList.children.length > 150) {
            feedList.lastElementChild?.remove()
          }
        } else {
          feedList.append(node)
          while (feedList.children.length > 150) {
            feedList.firstElementChild?.remove()
          }
        }
      }
      feedTruncSlot.textContent = ''
      const totalMatched = q
        ? state.streamFrames.reduce((n, f) => n + (matchesFrameFilter(f, q) ? 1 : 0), 0)
        : state.streamFrames.length
      if (totalMatched > 150) {
        feedTruncSlot.append(renderTruncationNotice(150, totalMatched, 'frames'))
      }
    }

    const debouncedFilter = debounce(() => {
      state.streamFilter = filterInp.value
      renderFeedList()
    }, 150)
    filterInp.addEventListener('input', debouncedFilter)
    renderFeedList()

    feedSection.append(feedList, feedTruncSlot)
    root.append(feedSection)

    liveGrpcFeedRef = {
      root: feedSection,
      refresh: refreshFeedIncremental
    }
  } else {
    liveGrpcFeedRef = null
  }

  return root
}
