import './protocol'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { PluginPanelEvents } from 'orca/host'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  appendQueryParamSafe,
  buildEffectiveHeaders,
  parseHttpDocument,
  resolveEffectiveAuth,
  serializeHttpDocument
} from './shared/http-parser'
import { importOpenApiSpec, importOpenApiToMockRoutes } from './shared/importers'
import type { ProtoSchema } from './shared/proto-parser'
import { buildAgentBrief, redactBody, redactHistoryEntry, redactUrl } from './shared/redaction'
import { parseSimpleYaml } from './shared/yaml-parser'
import type {
  AuthConfig,
  BodyKind,
  CookieEntry,
  EffectiveAuthConfig,
  EnvironmentProfile,
  EnvNetworkOverride,
  GoldenSnapshot,
  GraphqlFieldSummary,
  GraphqlSchemaSummary,
  GrpcTransport,
  HistoryEntry,
  HttpRequestBlock,
  JwtAlgorithm,
  KeyValueRow,
  MockRouteRule,
  RequestFocusTarget,
  WebhookServerStatus,
  WorkspaceSnapshot
} from './shared/types'
import { signJwtToken } from './worker/auth-signer'
import { CookieJar } from './worker/cookie-jar'
import {
  loadWorkspaceEnvironments,
  resolveContainedWorkspaceFile,
  safeWriteWorkspaceFile,
  scanWorkspaceGraphqlFiles,
  scanWorkspaceHttpFiles,
  scanWorkspaceProtoFiles,
  validateRelativeWorkspacePath
} from './worker/env-loader'
import { executeGrpcUnaryCall, GrpcStreamManager, reflectGrpcServer } from './worker/grpc-client'
import {
  executeHttpRequest,
  loadWorkspacePemFile,
  NODE_TEMPLATE_OPTIONS,
  resolveTemplateNode,
  runHttpBenchmark
} from './worker/http-runner'
import { loadWorkspaceProto } from './worker/proto-loader'
import { RecordingProxyServer } from './worker/recording-proxy'
import { discoveredRoutesToHttpText, scanWorkspaceRoutes } from './worker/route-scanner'
import { clipStringForJsonBytes, StreamManager } from './worker/stream-manager'
import { WebhookCatcherServer } from './worker/webhook-server'

const STORAGE_HISTORY = 'history.v1'
const STORAGE_CUSTOM_ENVS = 'customEnvs.v1'
const STORAGE_ACTIVE_ENV = 'activeEnv.v1'
const STORAGE_SECRET_KEYS = 'secretKeys.v1'
const STORAGE_COOKIES = 'cookies.v1'
const STORAGE_MOCK_ROUTES = 'mockRoutes.v1'
const STORAGE_GOLDENS = 'goldens.v1'
const STORAGE_ENV_NETWORK = 'apiStudio.envNetworkOverrides'
const PENDING_FOCUS_TTL_MS = 10_000
const MAX_SCRIPT_CHARS = 32_768
const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])
const VALID_BODY_KINDS = new Set<BodyKind>(['raw', 'form', 'multipart', 'graphql', 'binary'])
const VALID_JWT_ALGS = new Set<JwtAlgorithm>(['HS256', 'HS384', 'HS512', 'RS256', 'ES256'])

let activeStreams: StreamManager | null = null
let activeWebhook: WebhookCatcherServer | null = null
let activeGrpcStreams: GrpcStreamManager | null = null
let activeRecordingProxy: RecordingProxyServer | null = null
let statusBarTimer: ReturnType<typeof setTimeout> | null = null
const activePkceCleanup = new Set<() => void>()
const activeTransientCleanup = new Set<() => void>()

const TYPE_REF_FRAGMENT =
  'kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } }'

const INTROSPECTION_QUERY = `query IntrospectionQuery {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types {
      kind
      name
      fields(includeDeprecated: false) {
        name
        description
        args {
          name
          type { ${TYPE_REF_FRAGMENT} }
        }
        type { ${TYPE_REF_FRAGMENT} }
      }
      inputFields {
        name
        type { ${TYPE_REF_FRAGMENT} }
      }
      enumValues(includeDeprecated: false) {
        name
      }
    }
  }
}`

function formatGqlType(
  t: { kind?: string; name?: string | null; ofType?: unknown } | undefined
): string {
  if (!t) return 'Unknown'
  if (t.kind === 'NON_NULL') return `${formatGqlType(t.ofType as typeof t)}!`
  if (t.kind === 'LIST') return `[${formatGqlType(t.ofType as typeof t)}]`
  return t.name || t.kind || 'Unknown'
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function normalizeAuthConfig(raw: unknown, allowInherit = true): AuthConfig {
  if (!raw || typeof raw !== 'object') return { type: 'none' }
  const a = raw as Record<string, unknown>
  switch (a.type) {
    case 'inherit':
      return allowInherit ? { type: 'inherit' } : { type: 'none' }
    case 'bearer':
      return { type: 'bearer', token: typeof a.token === 'string' ? a.token : '' }
    case 'basic':
      return {
        type: 'basic',
        username: typeof a.username === 'string' ? a.username : '',
        password: typeof a.password === 'string' ? a.password : ''
      }
    case 'apikey':
      return {
        type: 'apikey',
        key: typeof a.key === 'string' ? a.key : '',
        value: typeof a.value === 'string' ? a.value : '',
        in: a.in === 'query' ? 'query' : 'header'
      }
    case 'oauth2': {
      const grantType =
        a.grantType === 'refresh_token'
          ? 'refresh_token'
          : a.grantType === 'authorization_code'
            ? 'authorization_code'
            : a.grantType === 'device_code'
              ? 'device_code'
              : 'client_credentials'
      return {
        type: 'oauth2',
        tokenUrl: typeof a.tokenUrl === 'string' ? a.tokenUrl : '',
        ...(typeof a.authUrl === 'string' && a.authUrl ? { authUrl: a.authUrl } : {}),
        ...(typeof a.deviceAuthUrl === 'string' && a.deviceAuthUrl
          ? { deviceAuthUrl: a.deviceAuthUrl }
          : {}),
        ...(typeof a.redirectUri === 'string' && a.redirectUri ? { redirectUri: a.redirectUri } : {}),
        grantType,
        clientId: typeof a.clientId === 'string' ? a.clientId : '',
        clientSecret: typeof a.clientSecret === 'string' ? a.clientSecret : '',
        ...(typeof a.refreshToken === 'string' && a.refreshToken
          ? { refreshToken: a.refreshToken }
          : {}),
        ...(typeof a.scope === 'string' && a.scope ? { scope: a.scope } : {}),
        ...(typeof a.audience === 'string' && a.audience ? { audience: a.audience } : {})
      }
    }
    case 'aws-sigv4':
      return {
        type: 'aws-sigv4',
        accessKeyId: typeof a.accessKeyId === 'string' ? a.accessKeyId : '',
        secretAccessKey: typeof a.secretAccessKey === 'string' ? a.secretAccessKey : '',
        ...(typeof a.sessionToken === 'string' && a.sessionToken
          ? { sessionToken: a.sessionToken }
          : {}),
        region: typeof a.region === 'string' ? a.region : '',
        service: typeof a.service === 'string' ? a.service : '',
        ...(a.unsignedPayload === true ? { unsignedPayload: true } : {})
      }
    case 'digest': {
      const alg =
        a.algorithm === 'SHA-256' ? 'SHA-256' : a.algorithm === 'MD5' ? 'MD5' : undefined
      return {
        type: 'digest',
        username: typeof a.username === 'string' ? a.username : '',
        password: typeof a.password === 'string' ? a.password : '',
        ...(alg ? { algorithm: alg } : {})
      }
    }
    case 'oauth1': {
      const sigMethod =
        a.signatureMethod === 'HMAC-SHA256'
          ? 'HMAC-SHA256'
          : a.signatureMethod === 'HMAC-SHA1'
            ? 'HMAC-SHA1'
            : undefined
      return {
        type: 'oauth1',
        consumerKey: typeof a.consumerKey === 'string' ? a.consumerKey : '',
        consumerSecret: typeof a.consumerSecret === 'string' ? a.consumerSecret : '',
        ...(typeof a.token === 'string' && a.token ? { token: a.token } : {}),
        ...(typeof a.tokenSecret === 'string' && a.tokenSecret
          ? { tokenSecret: a.tokenSecret }
          : {}),
        ...(sigMethod ? { signatureMethod: sigMethod } : {})
      }
    }
    default:
      return { type: 'none' }
  }
}

function normalizeDefaultAuth(raw: unknown): EffectiveAuthConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const norm = normalizeAuthConfig(raw, false) as EffectiveAuthConfig
  return norm.type === 'none' ? undefined : norm
}

function normalizePathParams(raw: unknown): KeyValueRow[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: KeyValueRow[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Partial<KeyValueRow>
    const key = typeof row.key === 'string' ? row.key.trim() : ''
    if (!key) continue
    out.push({
      key,
      value: typeof row.value === 'string' ? row.value : String(row.value ?? ''),
      enabled: row.enabled !== false
    })
  }
  return out.length > 0 ? out : undefined
}

function sanitizeEnvNetworkOverride(
  raw: unknown,
  strict = false
): EnvNetworkOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const out: EnvNetworkOverride = {}
  const cleanField = (val: unknown, label: string): string | undefined => {
    if (typeof val !== 'string') return undefined
    const trimmed = val.trim()
    if (!trimmed) return undefined
    if (/[\r\n\0]/.test(trimmed)) {
      if (strict) throw new Error(`${label} contains invalid control characters.`)
      return undefined
    }
    return trimmed
  }
  const proxyUrl = cleanField(r.proxyUrl, 'Proxy URL')
  if (proxyUrl) {
    try {
      const parsed = new URL(proxyUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        if (strict) throw new Error(`Unsupported proxy URL protocol: ${parsed.protocol}`)
      } else {
        out.proxyUrl = proxyUrl
      }
    } catch (err) {
      if (strict) {
        throw err instanceof Error ? err : new Error('Invalid proxy URL.')
      }
    }
  }
  if (r.bypassProxy === true) out.bypassProxy = true
  const customCaPath = cleanField(r.customCaPath, 'Custom CA path')
  if (customCaPath) out.customCaPath = customCaPath
  const clientCertPath = cleanField(r.clientCertPath, 'Client certificate path')
  if (clientCertPath) out.clientCertPath = clientCertPath
  const clientKeyPath = cleanField(r.clientKeyPath, 'Client key path')
  if (clientKeyPath) out.clientKeyPath = clientKeyPath
  if (typeof r.allowInsecureLocalhost === 'boolean') {
    out.allowInsecureLocalhost = r.allowInsecureLocalhost
  }
  return Object.keys(out).length > 0 ? out : null
}

function normalizeRequestInput(raw: unknown): HttpRequestBlock {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Request payload is required.')
  }
  const r = raw as Partial<HttpRequestBlock>
  const url = typeof r.url === 'string' ? r.url : ''
  if (!url.trim()) {
    throw new Error('Request URL is required.')
  }
  const bodyKind =
    typeof r.bodyKind === 'string' && VALID_BODY_KINDS.has(r.bodyKind as BodyKind)
      ? (r.bodyKind as BodyKind)
      : undefined
  const pathParams = normalizePathParams(r.pathParams)
  const binaryFilePath =
    typeof r.binaryFilePath === 'string' && r.binaryFilePath.trim()
      ? r.binaryFilePath.trim()
      : undefined
  const preScript =
    typeof r.preScript === 'string' && r.preScript.trim()
      ? r.preScript.slice(0, MAX_SCRIPT_CHARS)
      : undefined
  const postScript =
    typeof r.postScript === 'string' && r.postScript.trim()
      ? r.postScript.slice(0, MAX_SCRIPT_CHARS)
      : undefined

  return {
    id: typeof r.id === 'string' && r.id ? r.id : `req-${Date.now().toString(36)}`,
    name: typeof r.name === 'string' ? r.name : `${r.method || 'GET'} ${url}`,
    method: (r.method || 'GET') as HttpRequestBlock['method'],
    url,
    headers: Array.isArray(r.headers) ? r.headers : [],
    ...(pathParams ? { pathParams } : {}),
    body: typeof r.body === 'string' ? r.body : '',
    ...(bodyKind ? { bodyKind } : {}),
    ...(binaryFilePath ? { binaryFilePath } : {}),
    ...(Array.isArray(r.formFields) ? { formFields: r.formFields } : {}),
    auth: normalizeAuthConfig(r.auth, true),
    expects: Array.isArray(r.expects) ? r.expects : [],
    ...(Array.isArray(r.captures) ? { captures: r.captures } : {}),
    ...(preScript ? { preScript } : {}),
    ...(postScript ? { postScript } : {}),
    ...(typeof r.sleepMs === 'number' && Number.isFinite(r.sleepMs) && r.sleepMs > 0
      ? { sleepMs: clampInt(r.sleepMs, 0, 0, 60_000) }
      : {}),
    ...(typeof r.retryCount === 'number' && Number.isFinite(r.retryCount) && r.retryCount > 0
      ? { retryCount: clampInt(r.retryCount, 0, 0, 10) }
      : {}),
    ...(typeof r.retryDelayMs === 'number' && Number.isFinite(r.retryDelayMs) && r.retryDelayMs > 0
      ? { retryDelayMs: clampInt(r.retryDelayMs, 500, 50, 30_000) }
      : {}),
    comments: Array.isArray(r.comments) ? r.comments : []
  }
}

function resolveVariablesMultiPass(raw: Record<string, string>): Record<string, string> {
  const cur: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw || {})) {
    if (!k || FORBIDDEN_KEYS.has(k) || typeof v !== 'string') continue
    cur[k] = v
  }
  const MAX_PASSES = 5
  const MAX_VAL_LEN = 32 * 1024
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    let changed = false
    for (const [k, v] of Object.entries(cur)) {
      if (typeof v !== 'string' || !v || !v.includes('{{')) continue
      // Prevent direct self-reference amplification (@a = x{{a}})
      const lookup: Record<string, string> = { ...cur }
      delete lookup[k]
      const next = resolveTemplateNode(v, lookup)
      if (next !== v && next.length <= MAX_VAL_LEN) {
        cur[k] = next
        changed = true
      }
    }
    if (!changed) break
  }
  return cur
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let cachedSnapshot: WorkspaceSnapshot | null = null
  let snapshotGen = 0

  // Per-key async mutex to prevent concurrent read-modify-write lost updates on orca.storage
  const storageLocks = new Map<string, Promise<unknown>>()
  function withStorageLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = storageLocks.get(key) || Promise.resolve()
    const next = prev.then(fn, fn)
    storageLocks.set(
      key,
      next.catch(() => undefined)
    )
    return next
  }

  // Centralized panel-post byte-budget (<= 220 KiB, strictly < Orca 256 KiB limit)
  // and monotonic sliding-window rate pacer (<= 195 posts / 10.25s, strictly < Orca 200 / 10s limit).
  const PANEL_POST_MAX_BYTES = 220 * 1024
  const PANEL_POST_HISTORY_BYTES = 180 * 1024
  const PANEL_POST_WINDOW_MS = 10_250
  const PANEL_POST_STREAM_LIMIT = 155
  const PANEL_POST_HARD_LIMIT = 195
  const PANEL_POST_MAX_QUEUE = 250
  const PROTECTED_POST_KEYS = new Set([
    'id',
    'connectionId',
    'streamId',
    'subscriptionId',
    'relativePath',
    'rootPath',
    'workspaceId',
    'activeEnv',
    'kind',
    'method',
    'state',
    'removedId'
  ])

  function compactHistoryEntryForPost(entry: HistoryEntry, maxBytes: number): HistoryEntry {
    if (Buffer.byteLength(JSON.stringify(entry), 'utf8') <= maxBytes) return entry
    const resp = entry.response
    const bodyBudget = Math.max(1024, Math.floor(maxBytes * 0.4))
    const reqBudget = Math.max(512, Math.floor(maxBytes * 0.2))
    const wireBudget = Math.max(512, Math.floor(maxBytes * 0.15))
    const compactResp = resp
      ? {
          ...resp,
          body: clipStringForJsonBytes(resp.body || '', bodyBudget),
          bodyTruncated:
            resp.bodyTruncated ||
            Buffer.byteLength(JSON.stringify(resp.body || ''), 'utf8') > bodyBudget,
          ...(resp.bodyBase64
            ? { bodyBase64: clipStringForJsonBytes(resp.bodyBase64, Math.min(4096, bodyBudget)) }
            : {}),
          ...(resp.sentWire
            ? {
                sentWire: {
                  ...resp.sentWire,
                  bodyPreview: clipStringForJsonBytes(resp.sentWire.bodyPreview || '', wireBudget)
                }
              }
            : {})
        }
      : resp
    const compact: HistoryEntry = {
      ...entry,
      requestBody: clipStringForJsonBytes(entry.requestBody || '', reqBudget),
      response: compactResp
    }
    if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= maxBytes) return compact
    return {
      ...compact,
      requestBody: clipStringForJsonBytes(compact.requestBody || '', 256),
      response: compactResp
        ? {
            ...compactResp,
            body: clipStringForJsonBytes(compactResp.body || '', 512),
            bodyTruncated: true,
            bodyBase64: undefined,
            sentWire: undefined,
            headers: Object.fromEntries(Object.entries(compactResp.headers || {}).slice(0, 40)),
            assertions: (compactResp.assertions || []).slice(0, 40),
            redirects: (compactResp.redirects || []).slice(0, 10)
          }
        : compactResp
    }
  }

  function compactHistoryListForPost(entries: HistoryEntry[], maxBytes: number): HistoryEntry[] {
    if (Buffer.byteLength(JSON.stringify(entries), 'utf8') <= maxBytes) return entries
    const perEntry = Math.max(512, Math.floor(maxBytes / Math.max(1, entries.length)) - 64)
    const out: HistoryEntry[] = []
    let used = 2
    for (const entry of entries) {
      const c = compactHistoryEntryForPost(entry, perEntry)
      const sz = Buffer.byteLength(JSON.stringify(c), 'utf8') + 1
      if (used + sz > maxBytes && out.length > 0) break
      used += sz
      out.push(c)
    }
    return out
  }

  function trimOversizedPayload(
    val: unknown,
    strCap: number,
    maxArrLen: number,
    maxObjKeys: number,
    parentKey?: string
  ): unknown {
    if (typeof val === 'string') {
      if (parentKey && PROTECTED_POST_KEYS.has(parentKey)) return val
      return clipStringForJsonBytes(val, strCap)
    }
    if (Array.isArray(val)) {
      const sliced = val.length > maxArrLen ? val.slice(0, maxArrLen) : val
      return sliced.map((item) => trimOversizedPayload(item, strCap, maxArrLen, maxObjKeys))
    }
    if (val && typeof val === 'object') {
      const entries = Object.entries(val as Record<string, unknown>)
      const kept = entries.length > maxObjKeys ? entries.slice(0, maxObjKeys) : entries
      const out: Record<string, unknown> = {}
      for (const [k, v] of kept) {
        out[k] = trimOversizedPayload(v, strCap, maxArrLen, maxObjKeys, k)
      }
      return out
    }
    return val
  }

  function enforcePanelPostByteBudget<T>(payload: T): T {
    let serialized = ''
    try {
      serialized = JSON.stringify(payload)
    } catch {
      return payload
    }
    if (!serialized || Buffer.byteLength(serialized, 'utf8') <= PANEL_POST_MAX_BYTES) {
      return payload
    }
    const passes: [number, number, number][] = [
      [32 * 1024, 200, 120],
      [8 * 1024, 100, 80],
      [2048, 50, 50],
      [512, 25, 32],
      [128, 12, 20],
      [64, 4, 12]
    ]
    let current: unknown = payload
    for (const [strCap, arrCap, keyCap] of passes) {
      current = trimOversizedPayload(payload, strCap, arrCap, keyCap)
      if (Buffer.byteLength(JSON.stringify(current), 'utf8') <= PANEL_POST_MAX_BYTES) {
        return current as T
      }
    }
    return trimOversizedPayload(payload, 32, 2, 8) as T
  }

  const postTimestamps: number[] = []
  const coalescedPosts = new Map<string, { event: string; payload: unknown }>()
  const queuedPosts: Array<{ event: string; payload: unknown; critical: boolean }> = []
  let flushPostsTimer: ReturnType<typeof setTimeout> | null = null
  let postsDisposed = false

  function prunePostWindow(now: number): void {
    while (postTimestamps.length > 0 && now - postTimestamps[0] >= PANEL_POST_WINDOW_MS) {
      postTimestamps.shift()
    }
  }

  function coalescingKeyForPost(event: string, payload: unknown): string | null {
    if (
      event === 'workspace.updated' ||
      event === 'webhook.status' ||
      event === 'proxy.status' ||
      event === 'cookies.updated'
    ) {
      return event
    }
    if (event === 'stream.status' && payload && typeof payload === 'object') {
      const cid = (payload as { connectionId?: unknown }).connectionId
      return `stream.status:${typeof cid === 'string' ? cid : ''}`
    }
    return null
  }

  function isInteractiveControlPost(event: string): boolean {
    return (
      event === 'workspace.updated' ||
      event === 'editor.focusRequest' ||
      event === 'history.cleared' ||
      event === 'history.updated' ||
      event === 'cookies.updated'
    )
  }

  function isCriticalPost(event: string, payload: unknown): boolean {
    if (isInteractiveControlPost(event)) {
      return true
    }
    if (
      (event === 'grpc.event' || event === 'graphql.subEvent') &&
      payload &&
      typeof payload === 'object'
    ) {
      const kind = (payload as { kind?: unknown }).kind
      return kind === 'close' || kind === 'closed' || kind === 'error' || kind === 'complete'
    }
    return false
  }

  function hasEligiblePendingWork(): { anyWork: boolean; hasPriority: boolean } {
    let hasPriority = false
    for (const item of coalescedPosts.values()) {
      if (isInteractiveControlPost(item.event)) {
        hasPriority = true
        break
      }
    }
    if (!hasPriority && queuedPosts.some((q) => q.critical)) {
      hasPriority = true
    }
    return {
      anyWork: coalescedPosts.size > 0 || queuedPosts.length > 0,
      hasPriority
    }
  }

  function schedulePostFlush(): void {
    if (postsDisposed || flushPostsTimer) return
    const { anyWork, hasPriority } = hasEligiblePendingWork()
    if (!anyWork) return
    const now = performance.now()
    prunePostWindow(now)
    const effectiveLimit = hasPriority ? PANEL_POST_HARD_LIMIT : PANEL_POST_STREAM_LIMIT
    const delayMs =
      postTimestamps.length >= effectiveLimit && postTimestamps.length > 0
        ? Math.max(25, Math.ceil(PANEL_POST_WINDOW_MS - (now - postTimestamps[0]) + 15))
        : 40
    flushPostsTimer = setTimeout(() => {
      flushPostsTimer = null
      flushPendingPosts()
    }, delayMs)
    flushPostsTimer.unref?.()
  }

  function flushPendingPosts(): void {
    if (postsDisposed) return
    const now = performance.now()
    prunePostWindow(now)
    while (postTimestamps.length < PANEL_POST_HARD_LIMIT) {
      const allowNonPriority = postTimestamps.length < PANEL_POST_STREAM_LIMIT
      let next: { event: string; payload: unknown } | undefined
      if (coalescedPosts.size > 0) {
        for (const [k, cand] of coalescedPosts.entries()) {
          if (allowNonPriority || isInteractiveControlPost(cand.event)) {
            next = cand
            coalescedPosts.delete(k)
            break
          }
        }
      }
      if (!next && queuedPosts.length > 0) {
        const idx = allowNonPriority
          ? 0
          : queuedPosts.findIndex((item) => item.critical)
        if (idx >= 0) {
          next = queuedPosts.splice(idx, 1)[0]
        }
      }
      if (!next) break
      postTimestamps.push(performance.now())
      orca.panels.post(next.event as never, enforcePanelPostByteBudget(next.payload) as never)
    }
    if (coalescedPosts.size > 0 || queuedPosts.length > 0) {
      schedulePostFlush()
    }
  }

  function postPanelEvent<K extends keyof PluginPanelEvents>(
    event: K,
    payload: PluginPanelEvents[K]
  ): void
  function postPanelEvent(event: string, payload: unknown): void {
    if (postsDisposed) return
    const now = performance.now()
    prunePostWindow(now)
    const cKey = coalescingKeyForPost(event, payload)
    if (event === 'history.cleared') {
      for (let i = queuedPosts.length - 1; i >= 0; i--) {
        if (queuedPosts[i].event === 'history.updated') queuedPosts.splice(i, 1)
      }
    }
    const interactive = isInteractiveControlPost(event)
    if (interactive && postTimestamps.length < PANEL_POST_HARD_LIMIT) {
      if (cKey) coalescedPosts.delete(cKey)
      postTimestamps.push(now)
      orca.panels.post(event as never, enforcePanelPostByteBudget(payload) as never)
      return
    }
    if (
      !interactive &&
      postTimestamps.length < PANEL_POST_STREAM_LIMIT &&
      coalescedPosts.size === 0 &&
      queuedPosts.length === 0
    ) {
      postTimestamps.push(now)
      orca.panels.post(event as never, enforcePanelPostByteBudget(payload) as never)
      return
    }
    if (cKey) {
      coalescedPosts.set(cKey, { event, payload })
    } else {
      const critical = isCriticalPost(event, payload)
      if (queuedPosts.length >= PANEL_POST_MAX_QUEUE) {
        const dropIdx = queuedPosts.findIndex((item) => !item.critical)
        if (dropIdx >= 0) queuedPosts.splice(dropIdx, 1)
        else if (!critical) return
        else queuedPosts.shift()
      }
      queuedPosts.push({ event, payload, critical })
    }
    schedulePostFlush()
  }

  activeTransientCleanup.add(() => {
    postsDisposed = true
    if (flushPostsTimer) {
      clearTimeout(flushPostsTimer)
      flushPostsTimer = null
    }
    coalescedPosts.clear()
    queuedPosts.length = 0
  })

  const cookieJar = new CookieJar()
  cookieJar.load(await orca.storage.get(STORAGE_COOKIES))

  async function persistCookies(): Promise<void> {
    await withStorageLock(STORAGE_COOKIES, async () => {
      const list = cookieJar.toJSON()
      await orca.storage.set(STORAGE_COOKIES, list as unknown as JsonValue)
      const budgetedCookies: CookieEntry[] = []
      let used = 32
      for (const c of list) {
        const sz = Buffer.byteLength(JSON.stringify(c), 'utf8') + 1
        if (used + sz > PANEL_POST_HISTORY_BYTES && budgetedCookies.length > 0) break
        used += sz
        budgetedCookies.push(c)
      }
      postPanelEvent('cookies.updated', { cookies: budgetedCookies })
    })
  }

  async function readSettings() {
    const raw = (await orca.settings.get()) || {}
    return {
      defaultTimeoutMs: clampInt(raw.defaultTimeoutMs, 30000, 1000, 120000),
      followRedirects: raw.followRedirects !== false,
      allowInsecureLocalhost: raw.allowInsecureLocalhost !== false,
      useCookieJar: raw.useCookieJar !== false,
      allowScripts: raw.allowScripts === true,
      defaultAgent:
        typeof raw.defaultAgent === 'string' && raw.defaultAgent ? raw.defaultAgent : 'claude',
      maxHistory: clampInt(raw.maxHistory, 50, 10, 200),
      webhookPort: clampInt(raw.webhookPort, 0, 0, 65535),
      proxyUrl: typeof raw.proxyUrl === 'string' ? raw.proxyUrl.trim() : '',
      customCaPath: typeof raw.customCaPath === 'string' ? raw.customCaPath.trim() : '',
      clientCertPath: typeof raw.clientCertPath === 'string' ? raw.clientCertPath.trim() : '',
      clientKeyPath: typeof raw.clientKeyPath === 'string' ? raw.clientKeyPath.trim() : ''
    }
  }

  async function getEnvNetworkOverrides(): Promise<Record<string, EnvNetworkOverride>> {
    const stored = await orca.storage.get(STORAGE_ENV_NETWORK)
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
    const out: Record<string, EnvNetworkOverride> = {}
    for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
      if (!k || FORBIDDEN_KEYS.has(k)) continue
      const clean = sanitizeEnvNetworkOverride(v, false)
      if (clean) out[k] = clean
    }
    return out
  }

  async function resolveNetworkSettings(
    settings: Awaited<ReturnType<typeof readSettings>>,
    envName?: string
  ): Promise<{
    proxyUrl: string
    customCaPath: string
    clientCertPath: string
    clientKeyPath: string
    allowInsecureLocalhost: boolean
  }> {
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const targetEnv = envName || snap.activeEnv
    const overrides = snap.envNetworkOverrides || (await getEnvNetworkOverrides())
    const ov = targetEnv ? overrides[targetEnv] : undefined
    return {
      proxyUrl: ov?.bypassProxy ? '' : ov?.proxyUrl ? ov.proxyUrl : settings.proxyUrl,
      customCaPath: ov?.customCaPath ? ov.customCaPath : settings.customCaPath,
      clientCertPath: ov?.clientCertPath ? ov.clientCertPath : settings.clientCertPath,
      clientKeyPath: ov?.clientKeyPath ? ov.clientKeyPath : settings.clientKeyPath,
      allowInsecureLocalhost:
        typeof ov?.allowInsecureLocalhost === 'boolean'
          ? ov.allowInsecureLocalhost
          : settings.allowInsecureLocalhost
    }
  }

  interface DeviceFlowSession {
    id: string
    deviceCode: string
    tokenUrl: string
    clientId: string
    clientSecret: string
    scope: string
    audience: string
    envName: string
    expiresAt: number
    intervalSec: number
  }
  const deviceSessions = new Map<string, DeviceFlowSession>()
  let pendingFocus: RequestFocusTarget | null = null
  let lastUnreadableSecretKeys: string[] = []
  const workerShutdownAc = new AbortController()

  interface CachedOAuthToken {
    accessToken: string
    tokenType: string
    expiresAt: number
    issuedAt: number
    issueSeq: number
    refreshToken?: string
    scope?: string
  }
  interface OAuthExchangeResult {
    accessToken: string
    tokenType: string
    expiresIn: number
    expiresAt: number
    refreshToken?: string
    scope?: string
  }
  const MAX_OAUTH_CACHE_ENTRIES = 100
  const oauthCache = new Map<string, CachedOAuthToken>()
  const oauthInFlight = new Map<string, Promise<OAuthExchangeResult>>()
  let oauthIssueSeq = 0

  activeTransientCleanup.add(() => {
    workerShutdownAc.abort()
    pendingFocus = null
    deviceSessions.clear()
    oauthCache.clear()
    oauthInFlight.clear()
  })

  function setOAuthCacheEntry(cacheKey: string, next: CachedOAuthToken): void {
    const now = Date.now()
    for (const [k, v] of oauthCache.entries()) {
      if (v.expiresAt <= now && !v.refreshToken) {
        oauthCache.delete(k)
      }
    }
    const existing = oauthCache.get(cacheKey)
    if (
      existing &&
      (next.issueSeq < existing.issueSeq ||
        (next.issueSeq === existing.issueSeq && next.issuedAt < existing.issuedAt))
    ) {
      if (!existing.refreshToken && next.refreshToken) {
        oauthCache.set(cacheKey, { ...existing, refreshToken: next.refreshToken })
      }
      return
    }
    const merged: CachedOAuthToken = {
      ...next,
      ...(next.refreshToken || existing?.refreshToken
        ? { refreshToken: next.refreshToken || existing?.refreshToken }
        : {})
    }
    oauthCache.delete(cacheKey)
    oauthCache.set(cacheKey, merged)
    while (oauthCache.size > MAX_OAUTH_CACHE_ENTRIES) {
      const oldestKey = oauthCache.keys().next().value as string | undefined
      if (!oldestKey) break
      oauthCache.delete(oldestKey)
    }
  }

  function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise
    if (signal.aborted) return Promise.reject(new Error('Request cancelled'))
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error('Request cancelled'))
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort)
          resolve(val)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        }
      )
    })
  }

  function buildOAuthCacheKey(p: {
    tokenUrl: string
    grantType: string
    clientId: string
    scope: string
    audience: string
    clientSecret: string
    refreshToken: string
  }): string {
    const secretHash = crypto.createHash('sha256').update(p.clientSecret, 'utf8').digest('hex')
    const refreshHash = crypto.createHash('sha256').update(p.refreshToken, 'utf8').digest('hex')
    return JSON.stringify([
      p.tokenUrl,
      p.grantType,
      p.clientId,
      p.scope,
      p.audience,
      secretHash,
      refreshHash
    ])
  }

  function maskTokenPreview(accessToken: string): string {
    return accessToken.length > 8
      ? `${accessToken.slice(0, 4)}…${accessToken.slice(-4)}`
      : '••••'
  }

  async function exchangeOAuthForm(
    tokenUrl: string,
    formPairs: [string, string][],
    signal?: AbortSignal,
    envName?: string
  ): Promise<{
    accessToken: string
    tokenType: string
    expiresIn: number
    expiresAt: number
    refreshToken?: string
    scope?: string
  }> {
    const parsedTokUrl = new URL(tokenUrl)
    if (parsedTokUrl.protocol !== 'http:' && parsedTokUrl.protocol !== 'https:') {
      throw new Error(`Unsupported OAuth token URL protocol: ${parsedTokUrl.protocol}`)
    }
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const netCfg = await resolveNetworkSettings(settings, envName)
    const exec = await executeHttpRequest(
      {
        id: 'oauth2-token',
        name: 'OAuth 2.0 Token',
        method: 'POST',
        url: tokenUrl,
        headers: [
          { key: 'Accept', value: 'application/json', enabled: true },
          { key: 'Content-Type', value: 'application/x-www-form-urlencoded', enabled: true }
        ],
        body: '',
        bodyKind: 'form',
        formFields: formPairs.map(([key, value]) => ({
          key,
          value,
          kind: 'text' as const,
          enabled: true
        })),
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        skipTemplate: true,
        timeoutMs: settings.defaultTimeoutMs,
        followRedirects: false,
        allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        proxyUrl: netCfg.proxyUrl,
        customCaPath: netCfg.customCaPath,
        clientCertPath: netCfg.clientCertPath,
        clientKeyPath: netCfg.clientKeyPath,
        signal
      }
    )

    if (exec.response.error) throw new Error(`OAuth token error: ${exec.response.error}`)
    if (exec.response.status >= 400) {
      throw new Error(
        `OAuth token request failed (HTTP ${exec.response.status}): ${exec.response.body.slice(0, 240)}`
      )
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(exec.response.body) as Record<string, unknown>
    } catch {
      throw new Error('OAuth token endpoint returned non-JSON response.')
    }
    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : ''
    if (!accessToken) {
      throw new Error(
        typeof parsed.error_description === 'string'
          ? parsed.error_description
          : typeof parsed.error === 'string'
            ? `OAuth error: ${parsed.error}`
            : 'OAuth response missing access_token.'
      )
    }
    const tokenType =
      typeof parsed.token_type === 'string' && parsed.token_type ? parsed.token_type : 'Bearer'
    const expiresInNum = Number(parsed.expires_in)
    const expiresIn =
      Number.isFinite(expiresInNum) && expiresInNum > 0 ? Math.round(expiresInNum) : 3600
    const expiresAt = Date.now() + expiresIn * 1000
    const nextRefresh = typeof parsed.refresh_token === 'string' ? parsed.refresh_token : undefined
    const nextScope = typeof parsed.scope === 'string' ? parsed.scope : undefined
    return {
      accessToken,
      tokenType,
      expiresIn,
      expiresAt,
      ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
      ...(nextScope ? { scope: nextScope } : {})
    }
  }

  async function fetchOAuth2Token(
    params: {
      tokenUrl: string
      grantType: 'client_credentials' | 'refresh_token' | 'authorization_code' | 'device_code'
      clientId: string
      clientSecret?: string
      refreshToken?: string
      scope?: string
      audience?: string
    },
    variables: Record<string, string>,
    forceRefresh = false,
    signal?: AbortSignal,
    envName?: string
  ): Promise<{
    accessToken: string
    tokenType: string
    expiresIn?: number
    expiresAt?: number
    refreshToken?: string
    scope?: string
  }> {
    const tokenUrl = resolveTemplateNode(params.tokenUrl.trim(), variables)
    if (!tokenUrl) throw new Error('OAuth 2.0 Token URL is required.')
    const clientId = resolveTemplateNode(params.clientId.trim(), variables)
    const clientSecret = resolveTemplateNode((params.clientSecret || '').trim(), variables)
    const refreshToken = resolveTemplateNode((params.refreshToken || '').trim(), variables)
    const scope = resolveTemplateNode((params.scope || '').trim(), variables)
    const audience = resolveTemplateNode((params.audience || '').trim(), variables)

    const isInteractiveGrant =
      params.grantType === 'authorization_code' || params.grantType === 'device_code'
    const cacheKey = buildOAuthCacheKey({
      tokenUrl,
      grantType: params.grantType,
      clientId,
      scope,
      audience,
      clientSecret,
      refreshToken: isInteractiveGrant ? '' : refreshToken
    })
    const cached = oauthCache.get(cacheKey)
    if (!forceRefresh && cached && cached.expiresAt > Date.now() + 30_000) {
      return {
        accessToken: cached.accessToken,
        tokenType: cached.tokenType,
        expiresAt: cached.expiresAt,
        expiresIn: Math.max(1, Math.round((cached.expiresAt - Date.now()) / 1000)),
        ...(cached.refreshToken ? { refreshToken: cached.refreshToken } : {}),
        ...(cached.scope ? { scope: cached.scope } : {})
      }
    }

    if (signal?.aborted) {
      throw new Error('Request cancelled')
    }

    const usesRefreshToken = params.grantType === 'refresh_token' || isInteractiveGrant
    const existingFlight = oauthInFlight.get(cacheKey)
    if (existingFlight && (!forceRefresh || usesRefreshToken)) {
      return await raceWithAbortSignal(existingFlight, signal)
    }

    const shareFlight = !forceRefresh || usesRefreshToken
    const exchangeSignal = shareFlight ? workerShutdownAc.signal : signal
    const startedSeq = ++oauthIssueSeq
    const runExchange = async (): Promise<OAuthExchangeResult> => {
      const latestCached = oauthCache.get(cacheKey)
      if (isInteractiveGrant) {
        const rt = latestCached?.refreshToken || refreshToken
        if (!rt) {
          throw new Error(
            params.grantType === 'device_code'
              ? 'No cached OAuth 2.0 Device Flow token. Start Device Login in the Auth tab first.'
              : 'No cached OAuth 2.0 PKCE token. Click "Sign In (Browser PKCE)" in the Auth tab first.'
          )
        }
        const pairs: [string, string][] = [
          ['grant_type', 'refresh_token'],
          ['refresh_token', rt]
        ]
        if (clientId) pairs.push(['client_id', clientId])
        if (clientSecret) pairs.push(['client_secret', clientSecret])
        if (scope) pairs.push(['scope', scope])
        const exchanged = await exchangeOAuthForm(tokenUrl, pairs, exchangeSignal, envName)
        setOAuthCacheEntry(cacheKey, {
          accessToken: exchanged.accessToken,
          tokenType: exchanged.tokenType,
          expiresAt: exchanged.expiresAt,
          issuedAt: Date.now(),
          issueSeq: startedSeq,
          refreshToken: exchanged.refreshToken || rt,
          ...(exchanged.scope ? { scope: exchanged.scope } : {})
        })
        return exchanged
      }

      const effectiveRefreshToken = latestCached?.refreshToken || refreshToken
      const formPairs: [string, string][] = [['grant_type', params.grantType]]
      if (clientId) formPairs.push(['client_id', clientId])
      if (clientSecret) formPairs.push(['client_secret', clientSecret])
      if (params.grantType === 'refresh_token' && effectiveRefreshToken) {
        formPairs.push(['refresh_token', effectiveRefreshToken])
      }
      if (scope) formPairs.push(['scope', scope])
      if (audience) formPairs.push(['audience', audience])

      const exchanged = await exchangeOAuthForm(tokenUrl, formPairs, exchangeSignal, envName)
      const preservedRefresh = exchanged.refreshToken || effectiveRefreshToken
      setOAuthCacheEntry(cacheKey, {
        accessToken: exchanged.accessToken,
        tokenType: exchanged.tokenType,
        expiresAt: exchanged.expiresAt,
        issuedAt: Date.now(),
        issueSeq: startedSeq,
        ...(preservedRefresh ? { refreshToken: preservedRefresh } : {}),
        ...(exchanged.scope ? { scope: exchanged.scope } : {})
      })
      return exchanged
    }

    if (shareFlight) {
      const flight = runExchange().finally(() => {
        if (oauthInFlight.get(cacheKey) === flight) {
          oauthInFlight.delete(cacheKey)
        }
      })
      flight.catch(() => undefined)
      oauthInFlight.set(cacheKey, flight)
      return await raceWithAbortSignal(flight, signal)
    }

    return await runExchange()
  }

  interface PkceSession {
    id: string
    promise: Promise<{
      ok: boolean
      tokenType: string
      expiresIn?: number
      expiresAt?: number
      scope?: string
      tokenPreview?: string
    }>
    cancel: () => void
  }
  const pkceSessions = new Map<string, PkceSession>()

  async function resolveRequestOAuth(
    req: HttpRequestBlock,
    variables: Record<string, string>,
    signal?: AbortSignal,
    defaultAuth?: EffectiveAuthConfig,
    envName?: string
  ): Promise<HttpRequestBlock> {
    const effective = resolveEffectiveAuth(req.auth, defaultAuth)
    if (effective.type !== 'oauth2') return req
    const tok = await fetchOAuth2Token(effective, variables, false, signal, envName)
    return {
      ...req,
      auth: { type: 'bearer', token: tok.accessToken }
    }
  }

  async function getSecretKeys(): Promise<string[]> {
    const stored = await orca.storage.get(STORAGE_SECRET_KEYS)
    return Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : []
  }

  async function loadActiveSecretValues(): Promise<string[]> {
    const keys = await getSecretKeys()
    const secretValues: string[] = []
    for (const key of keys) {
      try {
        const val = await orca.secrets.get(key)
        if (typeof val === 'string' && val.length >= 6) {
          secretValues.push(val)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[api-studio] Failed to read secret "${key}" from keyring: ${msg}`)
      }
    }
    return secretValues
  }

  async function getHistoryList(): Promise<HistoryEntry[]> {
    const stored = await orca.storage.get(STORAGE_HISTORY)
    if (!Array.isArray(stored)) return []
    const out: HistoryEntry[] = []
    for (const item of stored) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const e = item as unknown as Partial<HistoryEntry>
      if (typeof e.id !== 'string' || !e.id) continue
      if (!e.response || typeof e.response !== 'object' || Array.isArray(e.response)) continue
      out.push(e as HistoryEntry)
    }
    return out
  }

  async function getCustomEnvs(): Promise<Record<string, Record<string, string>>> {
    const stored = await orca.storage.get(STORAGE_CUSTOM_ENVS)
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
    const out: Record<string, Record<string, string>> = {}
    for (const [envName, val] of Object.entries(stored as Record<string, unknown>)) {
      if (!envName || FORBIDDEN_KEYS.has(envName)) continue
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue
      const cleanVars: Record<string, string> = {}
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (!k || FORBIDDEN_KEYS.has(k)) continue
        if (typeof v === 'string') cleanVars[k] = v
      }
      out[envName] = cleanVars
    }
    return out
  }

  async function getGoldens(): Promise<GoldenSnapshot[]> {
    const stored = await orca.storage.get(STORAGE_GOLDENS)
    if (!Array.isArray(stored)) return []
    const out: GoldenSnapshot[] = []
    for (const item of stored) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const g = item as unknown as Partial<GoldenSnapshot>
      if (typeof g.key !== 'string' || !g.key) continue
      out.push(g as GoldenSnapshot)
    }
    return out
  }

  async function resolveActiveWorkspace(): Promise<{
    workspaceId: string | null
    workspaceName: string
    branch: string | null
    rootPath: string | null
  }> {
    let workspaceId: string | null = null
    let workspaceName = 'No workspace'
    let branch: string | null = null
    let rootPath: string | null = null

    try {
      const ctx = await orca.host.call('workspace.readContext', {})
      if (ctx) {
        workspaceId = ctx.workspaceId ?? null
        workspaceName = ctx.displayName || 'Workspace'
        branch = ctx.branch || null
      }
    } catch {
      // workspace context may be unavailable
    }

    try {
      const list = await orca.host.call('workspace.list', {})
      if (list && Array.isArray(list.workspaces)) {
        const match =
          (workspaceId && list.workspaces.find((w) => w.id === workspaceId)) ||
          (branch &&
            list.workspaces.find((w) => w.branch === branch && w.name === workspaceName)) ||
          list.workspaces[0]
        if (match) {
          workspaceId = match.id
          workspaceName = match.name || workspaceName
          branch = match.branch ?? branch
          const isLocal = !match.hostId || match.hostId === 'local'
          rootPath = isLocal ? match.path || null : null
        }
      }
    } catch {
      // workspace.list may not be available in minimal mocks
    }

    return { workspaceId, workspaceName, branch, rootPath }
  }

  async function buildWorkspaceSnapshot(): Promise<WorkspaceSnapshot> {
    const myGen = ++snapshotGen
    const ws = await resolveActiveWorkspace()
    const warnings: string[] = []
    const diskEnvs = loadWorkspaceEnvironments(ws.rootPath, warnings)
    const customEnvMap = await getCustomEnvs()
    const envNetworkOverrides = await getEnvNetworkOverrides()
    const settings = await readSettings()
    const environments: EnvironmentProfile[] = [...diskEnvs]
    for (const [name, variables] of Object.entries(customEnvMap)) {
      const idx = environments.findIndex((e) => e.name === name)
      if (idx >= 0) {
        environments[idx] = {
          name,
          source: 'custom',
          variables: { ...environments[idx].variables, ...variables }
        }
      } else {
        environments.push({ name, source: 'custom', variables: { ...variables } })
      }
    }
    for (let i = 0; i < environments.length; i++) {
      const ov = envNetworkOverrides[environments[i].name]
      if (ov) {
        environments[i] = { ...environments[i], network: ov }
      }
    }

    const storedActive = await orca.storage.get(STORAGE_ACTIVE_ENV)
    let activeEnv = typeof storedActive === 'string' ? storedActive.trim() : ''
    if (activeEnv === 'default') {
      if (environments.some((e) => e.name === 'default')) {
        activeEnv = 'default'
      } else {
        activeEnv = diskEnvs[0]?.name || 'default'
      }
    } else if (activeEnv && environments.some((e) => e.name === activeEnv)) {
      // keep explicitly selected environment
    } else if (!activeEnv && cachedSnapshot?.activeEnv === 'default') {
      // preserve 'default' when creating first custom environment without env.select (and no disk .env)
      activeEnv = diskEnvs[0]?.name || 'default'
    } else {
      activeEnv = diskEnvs[0]?.name || 'default'
    }

    let secretsAvailable = true
    try {
      const prot = await orca.host.call('secrets.protection', {})
      secretsAvailable = prot?.status === 'os-keyring'
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : ''
      const isUnimplemented =
        /unknown[_\s-]?method|not[_\s-]?(?:implemented|supported|found|registered)|unsupported|unimplemented/i.test(
          `${code} ${msg}`
        )
      if (isUnimplemented) {
        secretsAvailable = true
      } else {
        secretsAvailable = false
        warnings.push(`OS keyring unavailable: ${msg || 'unable to verify keyring protection'}`)
      }
    }

    if (lastUnreadableSecretKeys.length > 0) {
      warnings.push(
        `Could not read keyring secret(s): ${lastUnreadableSecretKeys.join(', ')}`
      )
    }

    const secretKeys = await getSecretKeys()
    const files = scanWorkspaceHttpFiles(ws.rootPath)
    const protoFiles = scanWorkspaceProtoFiles(ws.rootPath)
    const graphqlFiles = scanWorkspaceGraphqlFiles(ws.rootPath)

    const snapshot: WorkspaceSnapshot = {
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      branch: ws.branch,
      rootPath: ws.rootPath,
      files,
      protoFiles,
      graphqlFiles,
      environments,
      customEnvs: customEnvMap,
      envNetworkOverrides,
      activeEnv,
      secretKeys,
      secretsAvailable,
      allowScripts: settings.allowScripts,
      ...(warnings.length > 0 ? { warnings } : {})
    }

    if (myGen === snapshotGen) {
      cachedSnapshot = snapshot
      scheduleStatusBarUpdate(snapshot)
    }
    return cachedSnapshot || snapshot
  }

  function scheduleStatusBarUpdate(snapshot?: WorkspaceSnapshot | null) {
    if (statusBarTimer) clearTimeout(statusBarTimer)
    statusBarTimer = setTimeout(() => {
      statusBarTimer = null
      void updateStatusBar(snapshot ?? cachedSnapshot)
    }, 80)
  }

  async function updateStatusBar(snapshot?: WorkspaceSnapshot | null) {
    const envLabel = snapshot?.activeEnv || 'default'
    const wh = activeWebhook?.getStatus()
    const px = activeRecordingProxy?.getStatus()
    const activeMocks = wh ? wh.mockRoutes.filter((r) => r.enabled).length : 0
    const textParts = [`API: ${envLabel}`]
    if (wh?.running) textParts.push(`Mock :${wh.port}`)
    if (px?.running) textParts.push(`Proxy :${px.port}`)
    const text = textParts.join(' | ')
    const tone = wh?.running || px?.running ? 'accent' : 'neutral'
    const tipParts = [`API Studio — Env: ${envLabel}`]
    if (wh?.running) {
      tipParts.push(
        `Local Mock/Webhook server at ${wh.url} (${activeMocks} routes, ${wh.hits.length} hits)`
      )
    }
    if (px?.running) {
      tipParts.push(`Recording Proxy at ${px.url} (${px.totalCaptured} captured)`)
    }
    if (!wh?.running && !px?.running) {
      tipParts[0] = `API Studio — Env: ${envLabel} (${snapshot?.files.length ?? 0} .http files)`
    }
    const tooltip = tipParts.join(' | ')
    try {
      await orca.host.call('statusBar.update', {
        id: 'env-status',
        text: text.slice(0, 64),
        icon: wh?.running || px?.running ? 'zap' : 'globe',
        tone,
        tooltip: tooltip.slice(0, 256)
      })
    } catch {
      // statusBar.update is desktop-only
    }
  }

  async function resolveVariables(
    envName?: string,
    fileVariables?: Record<string, string>
  ): Promise<{ merged: Record<string, string>; resolvedEnvName: string; secretValues: string[] }> {
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const targetEnv = envName || snap.activeEnv
    const profile = snap.environments.find((e) => e.name === targetEnv)
    const rawMerged: Record<string, string> = {}
    const secretValues: string[] = []

    if (profile) Object.assign(rawMerged, profile.variables)

    const unreadableKeys: string[] = []
    for (const key of snap.secretKeys) {
      try {
        const val = await orca.secrets.get(key)
        if (val !== null && val !== undefined) {
          rawMerged[key] = val
          if (val.length >= 6) secretValues.push(val)
        }
      } catch (err) {
        unreadableKeys.push(key)
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`[api-studio] Failed to read secret "${key}" from keyring: ${msg}`)
      }
    }
    lastUnreadableSecretKeys = unreadableKeys

    if (fileVariables && typeof fileVariables === 'object') {
      for (const [k, v] of Object.entries(fileVariables)) {
        if (!k || FORBIDDEN_KEYS.has(k)) continue
        if (typeof v === 'string') rawMerged[k] = v
      }
    }

    return {
      merged: resolveVariablesMultiPass(rawMerged),
      resolvedEnvName: targetEnv,
      secretValues
    }
  }

  async function appendHistory(
    entry: HistoryEntry,
    secretValues?: string[]
  ): Promise<HistoryEntry> {
    const safeEntry = redactHistoryEntry(entry, secretValues)
    await withStorageLock(STORAGE_HISTORY, async () => {
      const settings = await readSettings()
      const list = await getHistoryList()
      const combined = [safeEntry, ...list]
      const pinned = combined.filter((e) => e.pinned === true).slice(0, settings.maxHistory)
      const unpinnedSlots = Math.max(0, settings.maxHistory - pinned.length)
      const unpinned = combined.filter((e) => e.pinned !== true).slice(0, unpinnedSlots)
      const kept = new Set<HistoryEntry>([...pinned, ...unpinned])
      const next = combined.filter((e) => kept.has(e))
      await orca.storage.set(STORAGE_HISTORY, next as unknown as JsonValue)
      if (kept.has(safeEntry)) {
        postPanelEvent('history.updated', {
          latest: compactHistoryEntryForPost(safeEntry, PANEL_POST_HISTORY_BYTES),
          total: next.length
        })
      }
    })
    return safeEntry
  }

  // Initialize stream, gRPC streaming, webhook/mock & recording proxy managers
  activeStreams = new StreamManager(
    (status) => postPanelEvent('stream.status', status),
    (msg) => postPanelEvent('stream.message', msg)
  )

  activeGrpcStreams = new GrpcStreamManager((ev) => {
    postPanelEvent('grpc.event', ev)
  })

  activeWebhook = new WebhookCatcherServer(
    (status) => {
      postPanelEvent('webhook.status', status)
      scheduleStatusBarUpdate(cachedSnapshot)
    },
    (hit) => {
      postPanelEvent('webhook.hit', hit)
      scheduleStatusBarUpdate(cachedSnapshot)
    }
  )
  const storedMocks = await orca.storage.get(STORAGE_MOCK_ROUTES)
  if (Array.isArray(storedMocks) && storedMocks.length > 0) {
    activeWebhook.setMockRoutes(storedMocks as unknown as MockRouteRule[])
  }

  activeRecordingProxy = new RecordingProxyServer(
    (status) => {
      postPanelEvent('proxy.status', status)
      scheduleStatusBarUpdate(cachedSnapshot)
    },
    (hit) => {
      postPanelEvent('proxy.hit', hit)
    }
  )

  // --- Workspace & Route Scanner RPCs ---

  orca.panels.handle('workspace.snapshot', async (input) => {
    if (!input?.refresh && cachedSnapshot) return cachedSnapshot
    return await buildWorkspaceSnapshot()
  })

  orca.panels.handle('workspace.openFile', async (input) => {
    if (!input || typeof input.relativePath !== 'string' || !input.relativePath.trim()) {
      return { opened: false }
    }
    const rawErr = validateRelativeWorkspacePath(input.relativePath)
    if (rawErr) {
      throw new Error(rawErr)
    }
    const trimmedRel = input.relativePath.replace(/\\/g, '/').trim()
    const trimmedErr = validateRelativeWorkspacePath(trimmedRel)
    if (trimmedErr) {
      throw new Error(trimmedErr)
    }
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.workspaceId) return { opened: false }
    let targetPath: string
    if (snap.rootPath) {
      const { normalizedRel } = resolveContainedWorkspaceFile(trimmedRel, snap.rootPath, 'File')
      targetPath = normalizedRel
    } else {
      // Remote / SSH workspace mode: validateRelativeWorkspacePath already blocked traversal/absolute/ADS/reserved names
      targetPath = trimmedRel.replace(/^\.\//, '')
    }
    try {
      await orca.host.call('editor.open', {
        workspaceId: snap.workspaceId,
        path: targetPath
      })
      return { opened: true }
    } catch {
      return { opened: false }
    }
  })

  orca.panels.handle('workspace.openRequest', async (input) => {
    if (!input || typeof input.relativePath !== 'string' || !input.relativePath.trim()) {
      return { opened: false }
    }
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.workspaceId || !snap.rootPath) return { opened: false }

    const { realTarget, normalizedRel } = resolveContainedWorkspaceFile(
      input.relativePath,
      snap.rootPath,
      'File'
    )
    const lowerTarget = realTarget.toLowerCase()
    if (!lowerTarget.endsWith('.http') && !lowerTarget.endsWith('.rest')) {
      throw new Error('Only .http and .rest files support request focus.')
    }
    const stat = fs.statSync(realTarget)
    if (!stat.isFile() || stat.size > 512 * 1024) {
      throw new Error('Target must be a regular file under 512 KB.')
    }

    const text = fs.readFileSync(realTarget, 'utf8')
    const doc = parseHttpDocument(text)

    let targetIdx = Number.isInteger(input.requestIndex) ? Math.max(0, input.requestIndex) : 0
    if (input.requestId) {
      const byId = doc.requests.findIndex((r) => r.id === input.requestId)
      if (byId >= 0) targetIdx = byId
    }
    if (doc.requests.length > 0 && targetIdx >= doc.requests.length) {
      targetIdx = doc.requests.length - 1
    }
    const targetReq = doc.requests[targetIdx]

    const focusTarget: RequestFocusTarget = {
      token: `focus-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      relativePath: normalizedRel,
      requestIndex: targetIdx,
      ...(targetReq
        ? {
            requestId: targetReq.id,
            requestName: targetReq.name,
            requestMethod: targetReq.method,
            requestUrl: targetReq.url
          }
        : {}),
      requestCount: doc.requests.length,
      createdAt: Date.now()
    }
    pendingFocus = focusTarget

    try {
      await orca.host.call('editor.open', {
        workspaceId: snap.workspaceId,
        path: normalizedRel
      })
    } catch {
      if (pendingFocus?.token === focusTarget.token) pendingFocus = null
      return { opened: false }
    }

    postPanelEvent('editor.focusRequest', focusTarget)
    return { opened: true }
  })

  orca.panels.handle('editor.consumePendingFocus', async (input) => {
    if (!pendingFocus) return { focus: null }
    if (Date.now() - pendingFocus.createdAt > PENDING_FOCUS_TTL_MS) {
      pendingFocus = null
      return { focus: null }
    }

    const cur = pendingFocus
    if (input?.token) {
      if (input.token === cur.token) {
        pendingFocus = null
        return { focus: cur }
      }
      return { focus: null }
    }

    if (Array.isArray(input?.signatures) && input.signatures.length > 0) {
      const sigs = input.signatures
      const matched =
        (cur.requestId && sigs.some((s) => s.id === cur.requestId)) ||
        (cur.requestMethod &&
          sigs.some(
            (s) =>
              s.method === cur.requestMethod &&
              s.url === cur.requestUrl &&
              s.name === cur.requestName
          )) ||
        (!cur.requestId && !cur.requestMethod && sigs.length > cur.requestIndex)
      if (!matched) {
        return { focus: null }
      }
      pendingFocus = null
      return { focus: cur }
    }

    pendingFocus = null
    return { focus: cur }
  })

  orca.panels.handle('workspace.createHttpFile', async (input) => {
    if (!input || typeof input.fileName !== 'string') {
      throw new Error('fileName and content are required.')
    }
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) throw new Error('No local workspace folder is focused.')
    const relativePath = safeWriteWorkspaceFile(
      snap.rootPath,
      input.fileName,
      typeof input.content === 'string' ? input.content : '',
      Boolean(input.overwrite)
    )
    const updated = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', updated)
    let opened = false
    if (input.open !== false && snap.workspaceId) {
      try {
        await orca.host.call('editor.open', { workspaceId: snap.workspaceId, path: relativePath })
        opened = true
      } catch {
        opened = false
      }
    }
    return { relativePath, opened }
  })

  orca.panels.handle('routes.scan', async () => {
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    return { routes: scanWorkspaceRoutes(snap.rootPath) }
  })

  orca.panels.handle('routes.exportHttp', async (input) => {
    if (!input || !Array.isArray(input.routes)) {
      throw new Error('routes array is required.')
    }
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) throw new Error('No local workspace folder is focused.')
    const content = discoveredRoutesToHttpText(
      input.routes,
      input.baseUrl || 'http://localhost:3000'
    )
    const relativePath = safeWriteWorkspaceFile(
      snap.rootPath,
      input.fileName || 'workspace-routes.http',
      content,
      Boolean(input.overwrite)
    )
    const updated = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', updated)
    let opened = false
    if (snap.workspaceId) {
      try {
        await orca.host.call('editor.open', { workspaceId: snap.workspaceId, path: relativePath })
        opened = true
      } catch {
        opened = false
      }
    }
    return { relativePath, opened, count: input.routes.length }
  })

  // --- Environment, Secrets & Cookies RPCs ---

  orca.panels.handle('env.select', async (input) => {
    const name = (typeof input?.name === 'string' ? input.name : 'default').trim() || 'default'
    await orca.storage.set(STORAGE_ACTIVE_ENV, name)
    const snap = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', snap)
    return { activeEnv: snap.activeEnv }
  })

  orca.panels.handle('env.saveCustom', async (input) => {
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name || FORBIDDEN_KEYS.has(name)) {
      throw new Error('Valid environment name is required.')
    }
    const sanitizedVars: Record<string, string> = {}
    if (input.variables && typeof input.variables === 'object' && !Array.isArray(input.variables)) {
      for (const [k, v] of Object.entries(input.variables)) {
        if (!k || FORBIDDEN_KEYS.has(k)) continue
        if (typeof v === 'string') sanitizedVars[k] = v
      }
    }
    await withStorageLock(STORAGE_CUSTOM_ENVS, async () => {
      const all = await getCustomEnvs()
      all[name] = sanitizedVars
      await orca.storage.set(STORAGE_CUSTOM_ENVS, all)
    })
    const snap = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', snap)
    return { ok: true as const }
  })

  orca.panels.handle('env.deleteCustom', async (input) => {
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name) throw new Error('Environment name is required.')
    await withStorageLock(STORAGE_CUSTOM_ENVS, async () => {
      const all = await getCustomEnvs()
      delete all[name]
      await orca.storage.set(STORAGE_CUSTOM_ENVS, all)
    })
    const ws = await resolveActiveWorkspace()
    const diskEnvs = loadWorkspaceEnvironments(ws.rootPath)
    if (!diskEnvs.some((e) => e.name === name)) {
      await withStorageLock(STORAGE_ENV_NETWORK, async () => {
        const allOverrides = await getEnvNetworkOverrides()
        if (Object.prototype.hasOwnProperty.call(allOverrides, name)) {
          delete allOverrides[name]
          await orca.storage.set(STORAGE_ENV_NETWORK, allOverrides as unknown as JsonValue)
        }
      })
    }
    const curActive = await orca.storage.get(STORAGE_ACTIVE_ENV)
    if (curActive === name) {
      await orca.storage.set(STORAGE_ACTIVE_ENV, diskEnvs[0]?.name || 'default')
    }
    const snap = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', snap)
    return { ok: true as const }
  })

  orca.panels.handle('env.saveNetworkOverride', async (input) => {
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name || FORBIDDEN_KEYS.has(name)) {
      throw new Error('Valid environment name is required.')
    }
    const sanitized =
      input?.override === null || input?.override === undefined
        ? null
        : sanitizeEnvNetworkOverride(input.override, true)
    await withStorageLock(STORAGE_ENV_NETWORK, async () => {
      const all = await getEnvNetworkOverrides()
      if (sanitized) all[name] = sanitized
      else delete all[name]
      await orca.storage.set(STORAGE_ENV_NETWORK, all as unknown as JsonValue)
    })
    const snap = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', snap)
    return { ok: true as const }
  })

  orca.panels.handle('secret.set', async (input) => {
    const key = typeof input?.key === 'string' ? input.key.trim() : ''
    if (!key) throw new Error('Secret key is required.')
    const value = typeof input?.value === 'string' ? input.value : String(input?.value ?? '')
    await orca.secrets.set(key, value)
    oauthCache.clear()
    oauthInFlight.clear()
    lastUnreadableSecretKeys = lastUnreadableSecretKeys.filter((k) => k !== key)
    const keys = await withStorageLock(STORAGE_SECRET_KEYS, async () => {
      const current = await getSecretKeys()
      if (!current.includes(key)) {
        current.push(key)
        current.sort()
        await orca.storage.set(STORAGE_SECRET_KEYS, current)
      }
      return current
    })
    const snap = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', snap)
    return { ok: true as const, secretKeys: keys }
  })

  orca.panels.handle('secret.delete', async (input) => {
    const key = typeof input?.key === 'string' ? input.key.trim() : ''
    if (!key) throw new Error('Secret key is required.')
    await orca.secrets.delete(key)
    oauthCache.clear()
    oauthInFlight.clear()
    lastUnreadableSecretKeys = lastUnreadableSecretKeys.filter((k) => k !== key)
    const keys = await withStorageLock(STORAGE_SECRET_KEYS, async () => {
      const filtered = (await getSecretKeys()).filter((k) => k !== key)
      await orca.storage.set(STORAGE_SECRET_KEYS, filtered)
      return filtered
    })
    const snap = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', snap)
    return { ok: true as const, secretKeys: keys }
  })

  orca.panels.handle('cookies.list', async () => ({ cookies: cookieJar.list() }))

  orca.panels.handle('cookies.set', async (input) => {
    if (!input || !input.cookie || typeof input.cookie !== 'object') {
      throw new Error('Cookie payload is required.')
    }
    cookieJar.setCookie(input.cookie, input.previous)
    await persistCookies()
    return { cookies: cookieJar.list() }
  })

  orca.panels.handle('cookies.delete', async (input) => {
    if (!input || typeof input.domain !== 'string' || typeof input.name !== 'string') {
      throw new Error('Cookie domain and name are required.')
    }
    cookieJar.delete(input.domain, input.name, input.path || '/')
    await persistCookies()
    return { cookies: cookieJar.list() }
  })

  orca.panels.handle('cookies.clear', async (input) => {
    if (typeof input?.domain === 'string' && input.domain.trim()) {
      cookieJar.clearDomain(input.domain.trim())
    } else {
      cookieJar.clear()
    }
    await persistCookies()
    return { cookies: cookieJar.list() }
  })

  // --- HTTP Execution & Benchmark RPCs ---

  orca.panels.handle('http.send', async (input, ctx) => {
    if (!input || typeof input !== 'object') {
      throw new Error('http.send requires an input object with request.')
    }
    const reqRaw = normalizeRequestInput(input.request)
    const defaultAuth = normalizeDefaultAuth(input.defaultAuth)
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName, secretValues } = await resolveVariables(
      input.envName,
      input.fileVariables
    )
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)
    const req = reqRaw

    let cookiesChanged = false
    const exec = await executeHttpRequest(req, {
      variables: merged,
      ...(defaultAuth ? { defaultAuth } : {}),
      allowScripts: settings.allowScripts,
      secretValues,
      timeoutMs: clampInt(input.timeoutMs, settings.defaultTimeoutMs, 1000, 120000),
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      proxyUrl: netCfg.proxyUrl,
      customCaPath: netCfg.customCaPath,
      clientCertPath: netCfg.clientCertPath,
      clientKeyPath: netCfg.clientKeyPath,
      resolveOAuth: async (liveReq, liveVars) =>
        await resolveRequestOAuth(liveReq, liveVars, ctx.signal, defaultAuth, resolvedEnvName),
      getCookieHeader: settings.useCookieJar ? (u) => cookieJar.getCookieHeader(u) : undefined,
      storeSetCookies: settings.useCookieJar
        ? (u, setCookies) => {
            if (cookieJar.storeFromSetCookie(u, setCookies)) cookiesChanged = true
          }
        : undefined,
      signal: ctx.signal
    })

    if (!ctx.signal.aborted && cookiesChanged) {
      await persistCookies()
    }

    const entry: HistoryEntry = {
      id: `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: req.name || `${req.method} ${req.url}`,
      method: req.method,
      url: req.url,
      resolvedUrl: exec.resolvedUrl,
      requestHeaders: exec.resolvedHeaders,
      requestBody: exec.resolvedBody,
      envName: resolvedEnvName,
      workspaceName: snap.workspaceName,
      response: exec.response
    }

    if (ctx.signal.aborted) {
      return { entry: redactHistoryEntry(entry, secretValues), response: exec.response }
    }
    const safeEntry = await appendHistory(entry, secretValues)
    return { entry: safeEntry, response: exec.response }
  })

  orca.panels.handle('http.sendFromFile', async (input, ctx) => {
    if (!input || typeof input.relativePath !== 'string') {
      throw new Error('relativePath and requestIndex are required.')
    }
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) throw new Error('No local workspace folder is focused.')

    const { realTarget } = resolveContainedWorkspaceFile(input.relativePath, snap.rootPath, 'File')
    const lowerTarget = realTarget.toLowerCase()
    if (!lowerTarget.endsWith('.http') && !lowerTarget.endsWith('.rest')) {
      throw new Error('Only .http and .rest files can be executed.')
    }
    const stat = fs.statSync(realTarget)
    if (!stat.isFile() || stat.size > 512 * 1024) {
      throw new Error('Target must be a regular file under 512 KB.')
    }

    const text = fs.readFileSync(realTarget, 'utf8')
    const doc = parseHttpDocument(text)
    const reqIdx = Number(input.requestIndex)
    const req = Number.isInteger(reqIdx) ? doc.requests[reqIdx] : undefined
    if (!req) {
      throw new Error(`Request #${reqIdx + 1} not found in ${input.relativePath}`)
    }
    const fileVars: Record<string, string> = {}
    for (const v of doc.variables) {
      if (v.enabled && v.key.trim()) fileVars[v.key.trim()] = v.value
    }
    if (
      input.runtimeVars &&
      typeof input.runtimeVars === 'object' &&
      !Array.isArray(input.runtimeVars)
    ) {
      for (const [k, v] of Object.entries(input.runtimeVars)) {
        const cleanKey = k.trim()
        if (!cleanKey || FORBIDDEN_KEYS.has(cleanKey)) continue
        if (typeof v === 'string') fileVars[cleanKey] = v
      }
    }

    const settings = await readSettings()
    const { merged, resolvedEnvName, secretValues } = await resolveVariables(
      input.envName,
      fileVars
    )
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)

    let cookiesChanged = false
    const exec = await executeHttpRequest(req, {
      variables: merged,
      ...(doc.defaultAuth ? { defaultAuth: doc.defaultAuth } : {}),
      allowScripts: settings.allowScripts,
      secretValues,
      timeoutMs: settings.defaultTimeoutMs,
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      proxyUrl: netCfg.proxyUrl,
      customCaPath: netCfg.customCaPath,
      clientCertPath: netCfg.clientCertPath,
      clientKeyPath: netCfg.clientKeyPath,
      resolveOAuth: async (liveReq, liveVars) =>
        await resolveRequestOAuth(liveReq, liveVars, ctx.signal, doc.defaultAuth, resolvedEnvName),
      getCookieHeader: settings.useCookieJar ? (u) => cookieJar.getCookieHeader(u) : undefined,
      storeSetCookies: settings.useCookieJar
        ? (u, setCookies) => {
            if (cookieJar.storeFromSetCookie(u, setCookies)) cookiesChanged = true
          }
        : undefined,
      signal: ctx.signal
    })

    if (!ctx.signal.aborted && cookiesChanged) {
      await persistCookies()
    }

    const entry: HistoryEntry = {
      id: `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: req.name,
      method: req.method,
      url: req.url,
      resolvedUrl: exec.resolvedUrl,
      requestHeaders: exec.resolvedHeaders,
      requestBody: exec.resolvedBody,
      envName: resolvedEnvName,
      workspaceName: snap.workspaceName,
      sourceFile: input.relativePath,
      requestIndex: reqIdx,
      response: exec.response
    }
    if (ctx.signal.aborted) {
      return { entry: redactHistoryEntry(entry, secretValues), response: exec.response }
    }
    const safeEntry = await appendHistory(entry, secretValues)
    return { entry: safeEntry, response: exec.response }
  })

  orca.panels.handle('http.benchmark', async (input, ctx) => {
    if (!input || typeof input !== 'object') {
      throw new Error('http.benchmark requires an input object with request.')
    }
    const reqRaw = normalizeRequestInput(input.request)
    const defaultAuth = normalizeDefaultAuth(input.defaultAuth)
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName, secretValues } = await resolveVariables(
      input.envName,
      input.fileVariables
    )
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)
    const req = await resolveRequestOAuth(reqRaw, merged, ctx.signal, defaultAuth, resolvedEnvName)
    const benchReq: HttpRequestBlock = {
      ...req,
      sleepMs: 0,
      retryCount: 0,
      preScript: undefined,
      postScript: undefined
    }

    return await runHttpBenchmark(
      benchReq,
      {
        variables: merged,
        ...(defaultAuth ? { defaultAuth } : {}),
        allowScripts: false,
        secretValues,
        timeoutMs: settings.defaultTimeoutMs,
        followRedirects: settings.followRedirects,
        allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        proxyUrl: netCfg.proxyUrl,
        customCaPath: netCfg.customCaPath,
        clientCertPath: netCfg.clientCertPath,
        clientKeyPath: netCfg.clientKeyPath,
        getCookieHeader: settings.useCookieJar ? (u) => cookieJar.getCookieHeader(u) : undefined,
        signal: ctx.signal
      },
      input.count,
      input.concurrency
    )
  })

  // --- History & Golden Contract Snapshots ---

  orca.panels.handle('history.list', async (input) => {
    const settings = await readSettings()
    const list = await getHistoryList()
    const limit = clampInt(input?.limit, settings.maxHistory, 1, 200)
    return { entries: list.slice(0, limit) }
  })

  orca.panels.handle('history.clear', async (input) => {
    const keepPinned = input?.keepPinned === true
    let retained: HistoryEntry[] = []
    await withStorageLock(STORAGE_HISTORY, async () => {
      if (keepPinned) {
        const list = await getHistoryList()
        retained = list.filter((e) => e.pinned === true)
        await orca.storage.set(STORAGE_HISTORY, retained as unknown as JsonValue)
      } else {
        retained = []
        await orca.storage.set(STORAGE_HISTORY, [])
      }
    })
    if (retained.length === 0) {
      postPanelEvent('history.cleared', { ok: true })
    } else {
      postPanelEvent('history.updated', {
        entries: compactHistoryListForPost(retained, PANEL_POST_HISTORY_BYTES),
        total: retained.length
      })
    }
    return { ok: true as const }
  })

  orca.panels.handle('history.delete', async (input) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    let next: HistoryEntry[] = []
    await withStorageLock(STORAGE_HISTORY, async () => {
      const list = await getHistoryList()
      next = list.filter((e) => e.id !== id)
      await orca.storage.set(STORAGE_HISTORY, next as unknown as JsonValue)
    })
    postPanelEvent('history.updated', {
      removedId: id,
      total: next.length
    })
    return { ok: true as const }
  })

  orca.panels.handle('history.togglePin', async (input) => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (!id) throw new Error('History entry id is required.')
    let updatedEntry: HistoryEntry | null = null
    let updatedList: HistoryEntry[] = []
    await withStorageLock(STORAGE_HISTORY, async () => {
      const list = await getHistoryList()
      updatedList = list.map((e) => {
        if (e.id !== id) return e
        const nextPinned = typeof input.pinned === 'boolean' ? input.pinned : !e.pinned
        let nextEntry: HistoryEntry
        if (nextPinned) {
          nextEntry = { ...e, pinned: true }
        } else {
          const { pinned: _removed, ...rest } = e
          nextEntry = rest
        }
        updatedEntry = nextEntry
        return nextEntry
      })
      if (updatedEntry) {
        await orca.storage.set(STORAGE_HISTORY, updatedList as unknown as JsonValue)
        postPanelEvent('history.updated', {
          latest: compactHistoryEntryForPost(updatedEntry, PANEL_POST_HISTORY_BYTES),
          total: updatedList.length
        })
      }
    })
    return { ok: true as const, entry: updatedEntry, entries: updatedList }
  })

  orca.panels.handle('openapi.fetchUrl', async (input, ctx) => {
    if (!input || typeof input.url !== 'string' || !input.url.trim()) {
      throw new Error('OpenAPI spec URL is required.')
    }
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName, secretValues } = await resolveVariables(
      input.envName,
      input.fileVariables
    )
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)

    const resolvedUrl = resolveTemplateNode(input.url.trim(), merged)
    let parsedTarget: URL
    try {
      parsedTarget = new URL(resolvedUrl)
    } catch {
      throw new Error('Invalid OpenAPI spec URL.')
    }
    if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
      throw new Error(`Unsupported OpenAPI URL protocol: ${parsedTarget.protocol}`)
    }

    const userHeaders = Object.entries(input.headers || {}).filter(([k]) => k.trim())
    const hasAccept = userHeaders.some(([k]) => k.trim().toLowerCase() === 'accept')
    const headers: KeyValueRow[] = [
      ...(hasAccept
        ? []
        : [
            {
              key: 'Accept',
              value: 'application/json, application/yaml, text/yaml, */*',
              enabled: true
            }
          ])
    ]
    for (const [k, v] of userHeaders) {
      headers.push({ key: k.trim(), value: String(v), enabled: true })
    }

    const fetchReq = await resolveRequestOAuth(
      {
        id: 'openapi-fetch',
        name: 'Fetch OpenAPI Spec',
        method: 'GET',
        url: resolvedUrl,
        headers,
        body: '',
        auth: normalizeAuthConfig(input.auth, false),
        expects: [],
        comments: []
      },
      merged,
      ctx.signal,
      undefined,
      resolvedEnvName
    )

    const exec = await executeHttpRequest(fetchReq, {
      variables: merged,
      secretValues,
      timeoutMs: settings.defaultTimeoutMs,
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      proxyUrl: netCfg.proxyUrl,
      customCaPath: netCfg.customCaPath,
      clientCertPath: netCfg.clientCertPath,
      clientKeyPath: netCfg.clientKeyPath,
      maxBodyBytes: 2 * 1024 * 1024,
      signal: ctx.signal
    })

    if (exec.response.error) throw new Error(exec.response.error)
    if (exec.response.status >= 400) {
      throw new Error(
        `OpenAPI fetch failed: HTTP ${exec.response.status} ${exec.response.statusText}`
      )
    }
    if (exec.response.bodyTruncated) {
      throw new Error('OpenAPI specification exceeded the 2 MiB size limit.')
    }

    const specText = exec.response.body
    const doc = importOpenApiSpec(specText)
    let mockRoutes: MockRouteRule[] = []
    try {
      mockRoutes = importOpenApiToMockRoutes(specText)
    } catch {
      mockRoutes = []
    }

    let title = 'OpenAPI Specification'
    let version = ''
    try {
      const parsed = parseSimpleYaml(specText) as {
        info?: { title?: unknown; version?: unknown }
      }
      if (parsed && typeof parsed === 'object' && parsed.info && typeof parsed.info === 'object') {
        if (typeof parsed.info.title === 'string' && parsed.info.title.trim()) {
          title = parsed.info.title.trim()
        }
        if (
          typeof parsed.info.version === 'string' ||
          typeof parsed.info.version === 'number'
        ) {
          version = String(parsed.info.version).trim()
        }
      }
    } catch {
      // keep default title/version
    }

    return {
      url: redactUrl(exec.resolvedUrl, secretValues),
      title,
      version,
      specText,
      httpText: serializeHttpDocument(doc),
      endpointCount: doc.requests.length,
      mockRoutes
    }
  })

  orca.panels.handle('golden.list', async () => ({ snapshots: await getGoldens() }))

  orca.panels.handle('golden.save', async (input) => {
    if (!input?.snapshot || typeof input.snapshot.key !== 'string') {
      throw new Error('Golden snapshot is required.')
    }
    const secretValues = await loadActiveSecretValues()
    const safeSnapshot: GoldenSnapshot = {
      ...input.snapshot,
      body: redactBody(input.snapshot.body || '', 64000, secretValues)
    }
    const next = await withStorageLock(STORAGE_GOLDENS, async () => {
      const existing = await getGoldens()
      const updated = [
        safeSnapshot,
        ...existing.filter((g) => g.key !== safeSnapshot.key)
      ].slice(0, 100)
      await orca.storage.set(STORAGE_GOLDENS, updated as unknown as JsonValue)
      return updated
    })
    return { snapshots: next }
  })

  orca.panels.handle('golden.delete', async (input) => {
    const key = typeof input?.key === 'string' ? input.key : ''
    const next = await withStorageLock(STORAGE_GOLDENS, async () => {
      const existing = await getGoldens()
      const updated = existing.filter((g) => g.key !== key)
      await orca.storage.set(STORAGE_GOLDENS, updated as unknown as JsonValue)
      return updated
    })
    return { snapshots: next }
  })

  // --- WebSocket & SSE Stream Handlers ---

  orca.panels.handle('stream.connect', async (input) => {
    if (!input || typeof input.url !== 'string' || !input.url.trim()) {
      throw new Error('Stream URL is required.')
    }
    const settings = await readSettings()
    const { merged, resolvedEnvName } = await resolveVariables(input.envName)
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)
    const resolvedUrl = resolveTemplateNode(input.url.trim(), merged)
    const resolvedHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(input.headers || {})) {
      if (k.trim()) resolvedHeaders[k.trim()] = resolveTemplateNode(String(v), merged)
    }
    const protocols = Array.isArray(input.protocols)
      ? input.protocols
          .filter((p): p is string => typeof p === 'string')
          .map((p) => resolveTemplateNode(p, merged).trim())
          .filter(Boolean)
      : undefined
    const lastEventId =
      typeof input.lastEventId === 'string' && input.lastEventId.trim()
        ? resolveTemplateNode(input.lastEventId.trim(), merged)
        : undefined
    return activeStreams!.connect({
      kind: input.kind === 'sse' ? 'sse' : 'ws',
      url: resolvedUrl,
      headers: resolvedHeaders,
      ...(protocols && protocols.length > 0 ? { protocols } : {}),
      ...(lastEventId ? { lastEventId } : {}),
      allowInsecureLocalhost: netCfg.allowInsecureLocalhost
    })
  })

  orca.panels.handle('stream.send', async (input) => {
    if (!input || typeof input.connectionId !== 'string') {
      throw new Error('connectionId and data are required.')
    }
    activeStreams!.send(input.connectionId, typeof input.data === 'string' ? input.data : '')
    return { ok: true as const }
  })

  orca.panels.handle('stream.disconnect', async (input) => {
    if (input && typeof input.connectionId === 'string') {
      activeStreams!.disconnect(input.connectionId)
    }
    return { ok: true as const }
  })

  orca.panels.handle('stream.status', async () => ({ connections: activeStreams!.list() }))

  // --- Local Webhook Catcher & Multi-Route Mock Server Handlers ---

  const withFullMockRoutes = (status: WebhookServerStatus): WebhookServerStatus => {
    const rawRoutes = activeWebhook!.getRawMockRoutes()
    return {
      ...status,
      mockRoutes: rawRoutes,
      mockRoutesTruncated: false,
      totalMockRoutes: rawRoutes.length
    }
  }

  orca.panels.handle('webhook.status', async () => withFullMockRoutes(activeWebhook!.getStatus()))

  orca.panels.handle('webhook.start', async (input) => {
    const settings = await readSettings()
    return withFullMockRoutes(
      await activeWebhook!.start({
        port: input?.port ?? settings.webhookPort,
        replyStatus: input?.replyStatus,
        replyContentType: input?.replyContentType,
        replyBody: input?.replyBody
      })
    )
  })

  orca.panels.handle('webhook.stop', async () => withFullMockRoutes(await activeWebhook!.stop()))

  orca.panels.handle('webhook.updateReply', async (input) => {
    if (!input || typeof input !== 'object') {
      throw new Error('Reply configuration is required.')
    }
    return withFullMockRoutes(
      activeWebhook!.updateReply(
        input.replyStatus,
        input.replyContentType,
        input.replyBody
      )
    )
  })

  orca.panels.handle('webhook.clearHits', async () => withFullMockRoutes(activeWebhook!.clearHits()))

  orca.panels.handle('mock.setRoutes', async (input) => {
    const routes = Array.isArray(input?.routes) ? input.routes : []
    const status = activeWebhook!.setMockRoutes(routes)
    const rawRoutes = activeWebhook!.getRawMockRoutes()
    await withStorageLock(STORAGE_MOCK_ROUTES, async () => {
      await orca.storage.set(STORAGE_MOCK_ROUTES, rawRoutes as unknown as JsonValue)
    })
    return {
      ...status,
      mockRoutes: rawRoutes,
      mockRoutesTruncated: false,
      totalMockRoutes: rawRoutes.length
    }
  })

  // --- Local Recording Proxy Handlers ---

  orca.panels.handle('proxy.status', async () => activeRecordingProxy!.getStatus())

  orca.panels.handle('proxy.start', async (input) => {
    return await activeRecordingProxy!.start(
      input?.port !== undefined ? { port: input.port } : undefined
    )
  })

  orca.panels.handle('proxy.stop', async () => await activeRecordingProxy!.stop())

  orca.panels.handle('proxy.clear', async () => activeRecordingProxy!.clear())

  orca.panels.handle('proxy.exportHttp', async (input) => {
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) throw new Error('No local workspace folder is focused.')
    const exported = activeRecordingProxy!.exportHttp({
      ...(Array.isArray(input?.entryIds) ? { entryIds: input.entryIds } : {}),
      ...(typeof input?.excludeStatic === 'boolean'
        ? { excludeStatic: input.excludeStatic }
        : {})
    })
    if (exported.count === 0 || !exported.content) {
      throw new Error(
        'No captured HTTP requests matched export criteria (CONNECT tunnels and filtered static assets are excluded).'
      )
    }
    const fileName =
      typeof input?.fileName === 'string' && input.fileName.trim()
        ? input.fileName.trim()
        : 'recorded-proxy.http'
    const relativePath = safeWriteWorkspaceFile(
      snap.rootPath,
      fileName,
      exported.content,
      Boolean(input?.overwrite)
    )
    const updated = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', updated)
    let opened = false
    if (snap.workspaceId) {
      try {
        await orca.host.call('editor.open', {
          workspaceId: snap.workspaceId,
          path: relativePath
        })
        opened = true
      } catch {
        opened = false
      }
    }
    return { relativePath, opened, count: exported.count }
  })

  // --- GraphQL Introspection & Agent Handoff Handlers ---

  orca.panels.handle('graphql.introspect', async (input, ctx) => {
    if (!input || typeof input.url !== 'string' || !input.url.trim()) {
      throw new Error('GraphQL endpoint URL is required.')
    }
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName, secretValues } = await resolveVariables(
      input.envName,
      input.fileVariables
    )
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)
    const userHeaders = Object.entries(input.headers || {}).filter(([k]) => k.trim())
    const hasAccept = userHeaders.some(([k]) => k.trim().toLowerCase() === 'accept')
    const headers: { key: string; value: string; enabled: boolean }[] = [
      { key: 'Content-Type', value: 'application/json', enabled: true },
      ...(hasAccept ? [] : [{ key: 'Accept', value: 'application/json', enabled: true }])
    ]
    for (const [k, v] of userHeaders) {
      if (k.trim().toLowerCase() === 'content-type') continue
      headers.push({ key: k.trim(), value: String(v), enabled: true })
    }

    const introspectReq = await resolveRequestOAuth(
      {
        id: 'gql-introspect',
        name: 'GraphQL Introspection',
        method: 'POST',
        url: input.url,
        headers,
        body: JSON.stringify({ query: INTROSPECTION_QUERY }),
        auth: normalizeAuthConfig(input.auth, false),
        expects: [],
        comments: []
      },
      merged,
      ctx.signal,
      undefined,
      resolvedEnvName
    )

    let cookiesChanged = false
    const exec = await executeHttpRequest(introspectReq, {
      variables: merged,
      secretValues,
      timeoutMs: settings.defaultTimeoutMs,
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      proxyUrl: netCfg.proxyUrl,
      customCaPath: netCfg.customCaPath,
      clientCertPath: netCfg.clientCertPath,
      clientKeyPath: netCfg.clientKeyPath,
      getCookieHeader: settings.useCookieJar ? (u) => cookieJar.getCookieHeader(u) : undefined,
      storeSetCookies: settings.useCookieJar
        ? (u, setCookies) => {
            if (cookieJar.storeFromSetCookie(u, setCookies)) cookiesChanged = true
          }
        : undefined,
      signal: ctx.signal
    })
    if (!ctx.signal.aborted && cookiesChanged) await persistCookies()
    if (exec.response.error) throw new Error(exec.response.error)
    if (exec.response.status >= 400) {
      throw new Error(
        `Introspection failed: HTTP ${exec.response.status} ${exec.response.statusText}`
      )
    }
    let parsed: {
      data?: {
        __schema?: {
          queryType?: { name?: string } | null
          mutationType?: { name?: string } | null
          subscriptionType?: { name?: string } | null
          types?: {
            kind: string
            name: string
            fields?:
              | {
                  name: string
                  description?: string
                  args?: {
                    name: string
                    type?: { kind?: string; name?: string | null; ofType?: unknown }
                  }[]
                  type?: { kind?: string; name?: string | null; ofType?: unknown }
                }[]
              | null
            inputFields?:
              | {
                  name: string
                  type?: { kind?: string; name?: string | null; ofType?: unknown }
                }[]
              | null
            enumValues?: { name: string }[] | null
          }[]
        }
      }
      errors?: { message?: string }[]
    }
    try {
      parsed = JSON.parse(exec.response.body)
    } catch {
      const ct = exec.response.contentType || 'unknown'
      throw new Error(`Introspection returned non-JSON response (${ct}).`)
    }

    const schema = parsed?.data?.__schema
    if (!schema) {
      throw new Error(
        parsed?.errors?.[0]?.message || 'Endpoint did not return a GraphQL __schema payload.'
      )
    }
    const qName = schema.queryType?.name || 'Query'
    const mName = schema.mutationType?.name || 'Mutation'
    const sName = schema.subscriptionType?.name || ''
    const allTypes = schema.types || []

    const toFields = (typeName: string): GraphqlFieldSummary[] => {
      const found = allTypes.find((t) => t.name === typeName)
      return (found?.fields || []).map((f) => ({
        name: f.name,
        ...(f.description ? { description: f.description } : {}),
        args: (f.args || []).map((a) => ({ name: a.name, type: formatGqlType(a.type) })),
        returnType: formatGqlType(f.type)
      }))
    }

    const userTypes = allTypes
      .filter(
        (t) =>
          !t.name.startsWith('__') &&
          t.name !== qName &&
          t.name !== mName &&
          (!sName || t.name !== sName) &&
          ((t.fields?.length || 0) > 0 ||
            (t.inputFields?.length || 0) > 0 ||
            (t.enumValues?.length || 0) > 0)
      )
      .slice(0, 80)
      .map((t) => ({
        name: t.name,
        kind: t.kind,
        fields:
          (t.fields?.length || 0) > 0
            ? (t.fields || []).slice(0, 25).map((f) => `${f.name}: ${formatGqlType(f.type)}`)
            : (t.inputFields?.length || 0) > 0
              ? (t.inputFields || [])
                  .slice(0, 25)
                  .map((f) => `${f.name}: ${formatGqlType(f.type)}`)
              : (t.enumValues || []).slice(0, 25).map((e) => e.name)
      }))

    const summary: GraphqlSchemaSummary = {
      url: redactUrl(exec.resolvedUrl, secretValues),
      queries: toFields(qName),
      mutations: toFields(mName),
      subscriptions: sName ? toFields(sName) : [],
      types: userTypes
    }
    return summary
  })

  orca.panels.handle('graphql.subStart', async (input, ctx) => {
    if (!input || typeof input.url !== 'string' || !input.url.trim()) {
      throw new Error('GraphQL subscription URL is required.')
    }
    if (typeof input.query !== 'string' || !input.query.trim()) {
      throw new Error('GraphQL subscription query is required.')
    }
    const settings = await readSettings()
    const { merged, resolvedEnvName } = await resolveVariables(input.envName)
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)

    const headerRows: KeyValueRow[] = []
    for (const [k, v] of Object.entries(input.headers || {})) {
      if (k.trim()) headerRows.push({ key: k.trim(), value: String(v), enabled: true })
    }

    const subReq = await resolveRequestOAuth(
      {
        id: 'gql-sub',
        name: 'GraphQL Subscription',
        method: 'GET',
        url: input.url.trim(),
        headers: headerRows,
        body: '',
        auth: normalizeAuthConfig(input.auth, false),
        expects: [],
        comments: []
      },
      merged,
      ctx.signal,
      undefined,
      resolvedEnvName
    )
    if (ctx.signal.aborted) {
      throw new Error('Request cancelled.')
    }

    let resolvedUrl = resolveTemplateNode(subReq.url, merged)
    const effectiveAuth = resolveEffectiveAuth(subReq.auth)
    if (
      effectiveAuth.type === 'apikey' &&
      effectiveAuth.in === 'query' &&
      effectiveAuth.key.trim()
    ) {
      resolvedUrl = appendQueryParamSafe(
        resolvedUrl,
        effectiveAuth.key.trim(),
        resolveTemplateNode(effectiveAuth.value, merged)
      )
    }
    const resolvedHeaders = buildEffectiveHeaders(subReq, merged, NODE_TEMPLATE_OPTIONS)

    let resolvedConnParams: Record<string, unknown> | undefined
    if (
      input.connectionParams &&
      typeof input.connectionParams === 'object' &&
      !Array.isArray(input.connectionParams)
    ) {
      resolvedConnParams = {}
      for (const [k, v] of Object.entries(input.connectionParams)) {
        if (FORBIDDEN_KEYS.has(k)) continue
        resolvedConnParams[k] = typeof v === 'string' ? resolveTemplateNode(v, merged) : v
      }
    }

    return activeStreams!.startGraphqlSubscription(
      {
        url: resolvedUrl,
        query: input.query,
        ...(input.variables &&
        typeof input.variables === 'object' &&
        !Array.isArray(input.variables)
          ? { variables: input.variables }
          : {}),
        ...(typeof input.operationName === 'string' && input.operationName.trim()
          ? { operationName: input.operationName.trim() }
          : {}),
        headers: resolvedHeaders,
        ...(resolvedConnParams ? { connectionParams: resolvedConnParams } : {}),
        allowInsecureLocalhost: netCfg.allowInsecureLocalhost
      },
      (ev) => postPanelEvent('graphql.subEvent', ev)
    )
  })

  orca.panels.handle('graphql.subStop', async (input) => {
    if (input && typeof input.subscriptionId === 'string' && input.subscriptionId.trim()) {
      activeStreams!.stopGraphqlSubscription(input.subscriptionId.trim())
    }
    return { ok: true as const }
  })

  orca.panels.handle('auth.fetchOAuthToken', async (input, ctx) => {
    if (!input || typeof input.tokenUrl !== 'string') {
      throw new Error('tokenUrl and grantType are required.')
    }
    const { merged, resolvedEnvName } = await resolveVariables(input.envName, input.fileVariables)
    const tok = await fetchOAuth2Token(
      {
        tokenUrl: input.tokenUrl,
        grantType: input.grantType === 'refresh_token' ? 'refresh_token' : 'client_credentials',
        clientId: input.clientId || '',
        clientSecret: input.clientSecret,
        refreshToken: input.refreshToken,
        scope: input.scope,
        audience: input.audience
      },
      merged,
      true,
      ctx.signal,
      resolvedEnvName
    )
    return {
      ok: true,
      tokenType: tok.tokenType,
      ...(tok.expiresIn !== undefined ? { expiresIn: tok.expiresIn } : {}),
      ...(tok.expiresAt !== undefined ? { expiresAt: tok.expiresAt } : {}),
      ...(tok.scope ? { scope: tok.scope } : {}),
      tokenPreview: maskTokenPreview(tok.accessToken)
    }
  })

  orca.panels.handle('auth.startOAuthPkce', async (input) => {
    if (!input || typeof input.authUrl !== 'string' || typeof input.tokenUrl !== 'string') {
      throw new Error('OAuth 2.0 Authorize URL and Token URL are required.')
    }
    const { merged, resolvedEnvName } = await resolveVariables(input.envName, input.fileVariables)
    const authUrlStr = resolveTemplateNode(input.authUrl.trim(), merged)
    const tokenUrlStr = resolveTemplateNode(input.tokenUrl.trim(), merged)
    const clientId = resolveTemplateNode((input.clientId || '').trim(), merged)
    const clientSecret = resolveTemplateNode((input.clientSecret || '').trim(), merged)
    const scope = resolveTemplateNode((input.scope || '').trim(), merged)
    const audience = resolveTemplateNode((input.audience || '').trim(), merged)
    if (!authUrlStr || !tokenUrlStr || !clientId) {
      throw new Error('Authorize URL, Token URL, and Client ID are required for PKCE.')
    }

    const parsedAuth = new URL(authUrlStr)
    if (parsedAuth.protocol !== 'http:' && parsedAuth.protocol !== 'https:') {
      throw new Error(`Unsupported OAuth Authorize URL protocol: ${parsedAuth.protocol}`)
    }
    const parsedTok = new URL(tokenUrlStr)
    if (parsedTok.protocol !== 'http:' && parsedTok.protocol !== 'https:') {
      throw new Error(`Unsupported OAuth Token URL protocol: ${parsedTok.protocol}`)
    }

    let listenPort = 0
    let listenHost = '127.0.0.1'
    let callbackPath = '/callback'
    let customRedirectHost = '127.0.0.1'
    const customRedirectRaw = resolveTemplateNode((input.redirectUri || '').trim(), merged)
    if (customRedirectRaw) {
      const parsedRedir = new URL(customRedirectRaw)
      const h = parsedRedir.hostname.toLowerCase()
      if (
        parsedRedir.protocol !== 'http:' ||
        (h !== '127.0.0.1' && h !== 'localhost' && h !== '[::1]' && h !== '::1')
      ) {
        throw new Error(
          'PKCE Redirect URI must use http://127.0.0.1, http://[::1], or http://localhost.'
        )
      }
      listenPort = parsedRedir.port ? Number(parsedRedir.port) : 80
      callbackPath = parsedRedir.pathname || '/callback'
      if (h === '[::1]' || h === '::1') {
        listenHost = '::1'
        customRedirectHost = '[::1]'
      } else {
        listenHost = '127.0.0.1'
        customRedirectHost = parsedRedir.hostname
      }
    }

    // Cap concurrent pending PKCE sessions to 3 by cancelling the oldest
    while (pkceSessions.size >= 3) {
      const oldest = pkceSessions.values().next().value as PkceSession | undefined
      if (!oldest) break
      oldest.cancel()
      pkceSessions.delete(oldest.id)
    }

    const codeVerifier = crypto.randomBytes(32).toString('base64url')
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
    const expectedState = crypto.randomBytes(16).toString('hex')
    const sessionId = `pkce-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`

    let settled = false
    let resolveCb!: (code: string) => void
    let rejectCb!: (err: Error) => void
    const codePromise = new Promise<string>((res, rej) => {
      resolveCb = res
      rejectCb = rej
    })

    const pkceAc = new AbortController()
    const srv = http.createServer((req, res) => {
      let reqUrl: URL
      try {
        reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Malformed OAuth callback URL.')
        return
      }
      if (reqUrl.pathname !== callbackPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not found')
        return
      }
      const errParam = reqUrl.searchParams.get('error')
      const errDesc = reqUrl.searchParams.get('error_description')
      const stateParam = reqUrl.searchParams.get('state') || ''
      const codeParam = reqUrl.searchParams.get('code') || ''

      if (errParam) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`OAuth authorization failed: ${errParam}. You can close this tab and return to Orca.`)
        if (!settled) {
          settled = true
          rejectCb(new Error(`OAuth authorization failed: ${errDesc || errParam}`))
        }
        return
      }

      const aBuf = Buffer.from(stateParam, 'utf8')
      const bBuf = Buffer.from(expectedState, 'utf8')
      const stateOk = aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf)
      if (!stateOk || !codeParam) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Invalid or mismatched OAuth state/code. You can close this tab.')
        if (!settled) {
          settled = true
          rejectCb(new Error('OAuth callback state mismatch or missing authorization code.'))
        }
        return
      }

      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('API Studio sign-in complete! You can close this browser tab and return to Orca.')
      if (!settled) {
        settled = true
        resolveCb(codeParam)
      }
    })

    await new Promise<void>((res, rej) => {
      srv.once('error', rej)
      srv.listen(listenPort, listenHost, () => {
        srv.off('error', rej)
        res()
      })
    })
    const boundPort = (srv.address() as { port: number }).port
    const callbackUrl = `http://${customRedirectHost}:${boundPort}${callbackPath}`

    parsedAuth.searchParams.set('response_type', 'code')
    parsedAuth.searchParams.set('client_id', clientId)
    parsedAuth.searchParams.set('redirect_uri', callbackUrl)
    parsedAuth.searchParams.set('code_challenge', codeChallenge)
    parsedAuth.searchParams.set('code_challenge_method', 'S256')
    parsedAuth.searchParams.set('state', expectedState)
    if (scope) parsedAuth.searchParams.set('scope', scope)
    if (audience) parsedAuth.searchParams.set('audience', audience)

    const closeServer = () => {
      clearTimeout(timeoutTimer)
      srv.closeAllConnections?.()
      try {
        srv.close()
      } catch {
        // ignore
      }
    }
    const cancel = () => {
      pkceAc.abort()
      if (!settled) {
        settled = true
        rejectCb(new Error('OAuth 2.0 PKCE sign-in cancelled.'))
      }
      closeServer()
    }
    const timeoutTimer = setTimeout(() => {
      pkceAc.abort()
      if (!settled) {
        settled = true
        rejectCb(new Error('OAuth 2.0 PKCE sign-in timed out waiting for browser callback (120s).'))
      }
      closeServer()
    }, 120_000)
    activePkceCleanup.add(cancel)

    const exchangePromise = codePromise
      .then(async (code) => {
        closeServer()
        if (pkceAc.signal.aborted) {
          throw new Error('OAuth 2.0 PKCE sign-in cancelled.')
        }
        const formPairs: [string, string][] = [
          ['grant_type', 'authorization_code'],
          ['code', code],
          ['redirect_uri', callbackUrl],
          ['client_id', clientId],
          ['code_verifier', codeVerifier]
        ]
        if (clientSecret) formPairs.push(['client_secret', clientSecret])
        const exchanged = await exchangeOAuthForm(tokenUrlStr, formPairs, pkceAc.signal, resolvedEnvName)
        if (pkceAc.signal.aborted) {
          throw new Error('OAuth 2.0 PKCE sign-in cancelled.')
        }
        const cacheKey = buildOAuthCacheKey({
          tokenUrl: tokenUrlStr,
          grantType: 'authorization_code',
          clientId,
          scope,
          audience,
          clientSecret,
          refreshToken: ''
        })
        setOAuthCacheEntry(cacheKey, {
          accessToken: exchanged.accessToken,
          tokenType: exchanged.tokenType,
          expiresAt: exchanged.expiresAt,
          issuedAt: Date.now(),
          issueSeq: ++oauthIssueSeq,
          ...(exchanged.refreshToken ? { refreshToken: exchanged.refreshToken } : {}),
          ...(exchanged.scope ? { scope: exchanged.scope } : {})
        })
        return {
          ok: true,
          tokenType: exchanged.tokenType,
          expiresIn: exchanged.expiresIn,
          expiresAt: exchanged.expiresAt,
          ...(exchanged.scope ? { scope: exchanged.scope } : {}),
          tokenPreview: maskTokenPreview(exchanged.accessToken)
        }
      })
      .finally(() => {
        closeServer()
        activePkceCleanup.delete(cancel)
        pkceSessions.delete(sessionId)
      })
    // Prevent unhandled rejection if caller cancels before awaiting
    exchangePromise.catch(() => undefined)

    pkceSessions.set(sessionId, { id: sessionId, promise: exchangePromise, cancel })
    return {
      sessionId,
      authorizeUrl: parsedAuth.toString(),
      callbackUrl
    }
  })

  orca.panels.handle('auth.awaitOAuthPkce', async (input, ctx) => {
    const sid = typeof input?.sessionId === 'string' ? input.sessionId : ''
    const sess = pkceSessions.get(sid)
    if (!sess) throw new Error('PKCE sign-in session not found or expired.')
    const onAbort = () => sess.cancel()
    if (ctx.signal.aborted) {
      sess.cancel()
      throw new Error('OAuth 2.0 PKCE sign-in cancelled.')
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await sess.promise
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  })

  orca.panels.handle('auth.startOAuthDevice', async (input, ctx) => {
    if (
      !input ||
      typeof input.deviceAuthUrl !== 'string' ||
      typeof input.tokenUrl !== 'string'
    ) {
      throw new Error('OAuth 2.0 Device Authorization URL and Token URL are required.')
    }
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName } = await resolveVariables(input.envName, input.fileVariables)
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)

    const deviceAuthUrl = resolveTemplateNode(input.deviceAuthUrl.trim(), merged)
    const tokenUrl = resolveTemplateNode(input.tokenUrl.trim(), merged)
    const clientId = resolveTemplateNode((input.clientId || '').trim(), merged)
    const clientSecret = resolveTemplateNode((input.clientSecret || '').trim(), merged)
    const scope = resolveTemplateNode((input.scope || '').trim(), merged)
    const audience = resolveTemplateNode((input.audience || '').trim(), merged)

    if (!deviceAuthUrl || !tokenUrl || !clientId) {
      throw new Error('Device Auth URL, Token URL, and Client ID are required.')
    }
    const parsedDev = new URL(deviceAuthUrl)
    if (parsedDev.protocol !== 'http:' && parsedDev.protocol !== 'https:') {
      throw new Error(`Unsupported Device Auth URL protocol: ${parsedDev.protocol}`)
    }
    const parsedTok = new URL(tokenUrl)
    if (parsedTok.protocol !== 'http:' && parsedTok.protocol !== 'https:') {
      throw new Error(`Unsupported OAuth Token URL protocol: ${parsedTok.protocol}`)
    }

    const formPairs: [string, string][] = [['client_id', clientId]]
    if (scope) formPairs.push(['scope', scope])
    if (audience) formPairs.push(['audience', audience])

    const exec = await executeHttpRequest(
      {
        id: 'oauth2-device-start',
        name: 'OAuth 2.0 Device Authorization',
        method: 'POST',
        url: deviceAuthUrl,
        headers: [
          { key: 'Accept', value: 'application/json', enabled: true },
          { key: 'Content-Type', value: 'application/x-www-form-urlencoded', enabled: true }
        ],
        body: '',
        bodyKind: 'form',
        formFields: formPairs.map(([key, value]) => ({
          key,
          value,
          kind: 'text' as const,
          enabled: true
        })),
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        skipTemplate: true,
        timeoutMs: settings.defaultTimeoutMs,
        followRedirects: false,
        allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        proxyUrl: netCfg.proxyUrl,
        customCaPath: netCfg.customCaPath,
        clientCertPath: netCfg.clientCertPath,
        clientKeyPath: netCfg.clientKeyPath,
        signal: ctx.signal
      }
    )

    if (exec.response.error) throw new Error(`Device authorization error: ${exec.response.error}`)
    if (exec.response.status >= 400) {
      throw new Error(
        `Device authorization failed (HTTP ${exec.response.status}): ${exec.response.body.slice(0, 240)}`
      )
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(exec.response.body) as Record<string, unknown>
    } catch {
      throw new Error('Device authorization endpoint returned non-JSON response.')
    }

    const deviceCode = typeof parsed.device_code === 'string' ? parsed.device_code.trim() : ''
    const userCode = typeof parsed.user_code === 'string' ? parsed.user_code.trim() : ''
    const rawVerifyUri =
      typeof parsed.verification_uri === 'string'
        ? parsed.verification_uri.trim()
        : typeof parsed.verification_url === 'string'
          ? parsed.verification_url.trim()
          : ''
    const rawVerifyComplete =
      typeof parsed.verification_uri_complete === 'string'
        ? parsed.verification_uri_complete.trim()
        : ''

    if (!deviceCode || !userCode || !rawVerifyUri) {
      throw new Error('Device authorization response missing device_code, user_code, or verification_uri.')
    }
    const parsedVerify = new URL(rawVerifyUri)
    if (parsedVerify.protocol !== 'http:' && parsedVerify.protocol !== 'https:') {
      throw new Error(`Unsupported verification_uri protocol: ${parsedVerify.protocol}`)
    }
    let verificationUriComplete: string | undefined
    if (rawVerifyComplete) {
      const parsedComplete = new URL(rawVerifyComplete)
      if (parsedComplete.protocol === 'http:' || parsedComplete.protocol === 'https:') {
        verificationUriComplete = parsedComplete.toString()
      }
    }

    const expiresIn = clampInt(parsed.expires_in, 600, 60, 3600)
    const intervalSec = clampInt(parsed.interval, 5, 2, 60)

    const now = Date.now()
    for (const [k, s] of deviceSessions.entries()) {
      if (now >= s.expiresAt) deviceSessions.delete(k)
    }
    while (deviceSessions.size >= 5) {
      const oldestKey = deviceSessions.keys().next().value as string | undefined
      if (!oldestKey) break
      deviceSessions.delete(oldestKey)
    }

    const sessionId = `dev-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`
    deviceSessions.set(sessionId, {
      id: sessionId,
      deviceCode,
      tokenUrl,
      clientId,
      clientSecret,
      scope,
      audience,
      envName: resolvedEnvName,
      expiresAt: now + expiresIn * 1000,
      intervalSec
    })

    return {
      sessionId,
      userCode,
      verificationUri: parsedVerify.toString(),
      ...(verificationUriComplete ? { verificationUriComplete } : {}),
      expiresIn,
      intervalSec
    }
  })

  orca.panels.handle('auth.pollOAuthDevice', async (input, ctx) => {
    const sid = typeof input?.sessionId === 'string' ? input.sessionId : ''
    const sess = deviceSessions.get(sid)
    const now = Date.now()
    if (!sess || now >= sess.expiresAt) {
      deviceSessions.delete(sid)
      return { status: 'expired' as const, error: 'Device authorization expired.' }
    }

    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const netCfg = await resolveNetworkSettings(settings, sess.envName)

    const formPairs: [string, string][] = [
      ['grant_type', 'urn:ietf:params:oauth:grant-type:device_code'],
      ['device_code', sess.deviceCode],
      ['client_id', sess.clientId]
    ]
    if (sess.clientSecret) formPairs.push(['client_secret', sess.clientSecret])

    const exec = await executeHttpRequest(
      {
        id: 'oauth2-device-poll',
        name: 'OAuth 2.0 Device Poll',
        method: 'POST',
        url: sess.tokenUrl,
        headers: [
          { key: 'Accept', value: 'application/json', enabled: true },
          { key: 'Content-Type', value: 'application/x-www-form-urlencoded', enabled: true }
        ],
        body: '',
        bodyKind: 'form',
        formFields: formPairs.map(([key, value]) => ({
          key,
          value,
          kind: 'text' as const,
          enabled: true
        })),
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        skipTemplate: true,
        timeoutMs: settings.defaultTimeoutMs,
        followRedirects: false,
        allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        proxyUrl: netCfg.proxyUrl,
        customCaPath: netCfg.customCaPath,
        clientCertPath: netCfg.clientCertPath,
        clientKeyPath: netCfg.clientKeyPath,
        signal: ctx.signal
      }
    )

    if (exec.response.error) {
      return { status: 'error' as const, error: exec.response.error }
    }

    let parsed: Record<string, unknown> = {}
    try {
      parsed = JSON.parse(exec.response.body) as Record<string, unknown>
    } catch {
      if (exec.response.status >= 400) {
        deviceSessions.delete(sid)
        return {
          status: 'error' as const,
          error: `Device token endpoint failed (HTTP ${exec.response.status}).`
        }
      }
    }

    const errCode = typeof parsed.error === 'string' ? parsed.error.trim() : ''
    const errDesc =
      typeof parsed.error_description === 'string' ? parsed.error_description.trim() : ''
    if (errCode === 'authorization_pending') {
      return {
        status: 'pending' as const,
        intervalSec: sess.intervalSec,
        expiresAt: sess.expiresAt
      }
    }
    if (errCode === 'slow_down') {
      sess.intervalSec = Math.min(60, sess.intervalSec + 5)
      return {
        status: 'slow_down' as const,
        intervalSec: sess.intervalSec,
        expiresAt: sess.expiresAt
      }
    }
    if (errCode === 'access_denied') {
      deviceSessions.delete(sid)
      return { status: 'denied' as const, error: errDesc || 'Authorization denied by user.' }
    }
    if (errCode === 'expired_token') {
      deviceSessions.delete(sid)
      return { status: 'expired' as const, error: errDesc || 'Device code expired.' }
    }

    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : ''
    if (exec.response.status < 400 && accessToken) {
      const tokenType =
        typeof parsed.token_type === 'string' && parsed.token_type ? parsed.token_type : 'Bearer'
      const expiresInNum = Number(parsed.expires_in)
      const expiresIn =
        Number.isFinite(expiresInNum) && expiresInNum > 0 ? Math.round(expiresInNum) : 3600
      const expiresAt = Date.now() + expiresIn * 1000
      const nextRefresh =
        typeof parsed.refresh_token === 'string' ? parsed.refresh_token : undefined
      const nextScope = typeof parsed.scope === 'string' ? parsed.scope : undefined

      const cacheKey = buildOAuthCacheKey({
        tokenUrl: sess.tokenUrl,
        grantType: 'device_code',
        clientId: sess.clientId,
        scope: sess.scope,
        audience: sess.audience,
        clientSecret: sess.clientSecret,
        refreshToken: ''
      })
      setOAuthCacheEntry(cacheKey, {
        accessToken,
        tokenType,
        expiresAt,
        issuedAt: Date.now(),
        issueSeq: ++oauthIssueSeq,
        ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
        ...(nextScope ? { scope: nextScope } : {})
      })
      deviceSessions.delete(sid)

      return {
        status: 'authorized' as const,
        tokenType,
        expiresIn,
        expiresAt,
        ...(nextScope ? { scope: nextScope } : {}),
        tokenPreview: maskTokenPreview(accessToken)
      }
    }

    deviceSessions.delete(sid)
    return {
      status: 'error' as const,
      error: errDesc || errCode || `Device poll failed (HTTP ${exec.response.status}).`
    }
  })

  orca.panels.handle('auth.signJwt', async (input) => {
    if (!input || typeof input !== 'object') {
      throw new Error('JWT signing input is required.')
    }
    const algorithm = input.algorithm
    if (typeof algorithm !== 'string' || !VALID_JWT_ALGS.has(algorithm as JwtAlgorithm)) {
      throw new Error(`Unsupported JWT algorithm: ${String(algorithm)}`)
    }
    if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
      throw new Error('JWT payload must be a JSON object.')
    }
    if (typeof input.secret !== 'string' || !input.secret.trim()) {
      throw new Error('JWT secret or PEM private key is required.')
    }

    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged } = await resolveVariables(input.envName, input.fileVariables)
    const resolvedSecret = resolveTemplateNode(input.secret, merged)

    let keyMaterial: string | Buffer = resolvedSecret
    if (
      (algorithm === 'RS256' || algorithm === 'ES256') &&
      !resolvedSecret.includes('-----BEGIN ') &&
      !/[\r\n]/.test(resolvedSecret) &&
      /\.(pem|key)$/i.test(resolvedSecret.trim())
    ) {
      const pemBuf = loadWorkspacePemFile(
        resolvedSecret.trim(),
        snap.rootPath,
        'JWT private key file'
      )
      if (!pemBuf) throw new Error('JWT private key file could not be loaded.')
      keyMaterial = pemBuf
    }

    const expiresInSec =
      typeof input.expiresInSec === 'number' &&
      Number.isFinite(input.expiresInSec) &&
      input.expiresInSec > 0
        ? clampInt(input.expiresInSec, 3600, 1, 31_536_000)
        : undefined

    const signed = signJwtToken({
      algorithm: algorithm as JwtAlgorithm,
      payload: input.payload,
      ...(input.header && typeof input.header === 'object' && !Array.isArray(input.header)
        ? { header: input.header }
        : {}),
      secret: keyMaterial,
      ...(expiresInSec !== undefined ? { expiresInSec } : {})
    })

    return {
      token: signed.token,
      header: signed.header,
      payload: signed.payload,
      ...(signed.expiresAt !== undefined ? { expiresAt: signed.expiresAt } : {})
    }
  })

  // --- gRPC Pro Handlers (Workspace .proto, Reflection, Unary, Streaming & gRPC-Web) ---

  function normalizeGrpcTransport(raw: unknown): GrpcTransport | undefined {
    if (raw === 'grpc' || raw === 'grpc-web' || raw === 'grpc-web-text') return raw
    return undefined
  }

  async function resolveGrpcSchemaInput(input: {
    protoText?: string
    protoSchema?: ProtoSchema
    protoFilePath?: string
  }): Promise<{ protoSchema?: ProtoSchema; protoText?: string }> {
    if (input.protoSchema && typeof input.protoSchema === 'object') {
      return { protoSchema: input.protoSchema }
    }
    if (typeof input.protoFilePath === 'string' && input.protoFilePath.trim()) {
      const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
      if (!snap.rootPath) {
        throw new Error('No local workspace folder is focused to load a .proto file.')
      }
      const loaded = loadWorkspaceProto(snap.rootPath, input.protoFilePath.trim())
      return { protoSchema: loaded.schema }
    }
    if (typeof input.protoText === 'string' && input.protoText.trim()) {
      return { protoText: input.protoText }
    }
    throw new Error('Provide protoSchema, protoFilePath, or .proto schema text.')
  }

  orca.panels.handle('grpc.loadWorkspaceProto', async (input) => {
    if (!input || typeof input.relativePath !== 'string' || !input.relativePath.trim()) {
      throw new Error('relativePath is required to load a workspace .proto file.')
    }
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) {
      throw new Error('No local workspace folder is focused.')
    }
    return loadWorkspaceProto(snap.rootPath, input.relativePath.trim())
  })

  orca.panels.handle('grpc.reflect', async (input, ctx) => {
    if (!input || typeof input.targetUrl !== 'string' || !input.targetUrl.trim()) {
      throw new Error('gRPC server URL is required for reflection.')
    }
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName } = await resolveVariables(input.envName)
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)
    return await reflectGrpcServer({
      targetUrl: input.targetUrl,
      metadata: input.metadata || {},
      variables: merged,
      timeoutMs: settings.defaultTimeoutMs,
      allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      customCaPath: netCfg.customCaPath,
      clientCertPath: netCfg.clientCertPath,
      clientKeyPath: netCfg.clientKeyPath,
      signal: ctx.signal
    })
  })

  orca.panels.handle('grpc.call', async (input, ctx) => {
    if (!input || typeof input.targetUrl !== 'string' || !input.targetUrl.trim()) {
      throw new Error('gRPC server URL is required.')
    }
    const schemaSource = await resolveGrpcSchemaInput(input)
    const transport = normalizeGrpcTransport(input.transport)
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName } = await resolveVariables(input.envName)
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)
    return await executeGrpcUnaryCall({
      targetUrl: input.targetUrl,
      ...schemaSource,
      serviceName: input.serviceName || '',
      methodName: input.methodName || '',
      payloadJson: input.payloadJson || '{}',
      metadata: input.metadata || {},
      ...(transport ? { transport } : {}),
      variables: merged,
      timeoutMs: settings.defaultTimeoutMs,
      allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      customCaPath: netCfg.customCaPath,
      clientCertPath: netCfg.clientCertPath,
      clientKeyPath: netCfg.clientKeyPath,
      signal: ctx.signal
    })
  })

  orca.panels.handle('grpc.streamOpen', async (input) => {
    if (!input || typeof input.targetUrl !== 'string' || !input.targetUrl.trim()) {
      throw new Error('gRPC server URL is required.')
    }
    const schemaSource = await resolveGrpcSchemaInput(input)
    const transport = normalizeGrpcTransport(input.transport)
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName } = await resolveVariables(input.envName)
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)
    return activeGrpcStreams!.openStream({
      targetUrl: input.targetUrl,
      ...schemaSource,
      serviceName: input.serviceName || '',
      methodName: input.methodName || '',
      ...(input.initialPayloadJson !== undefined
        ? { initialPayloadJson: input.initialPayloadJson }
        : {}),
      metadata: input.metadata || {},
      ...(transport ? { transport } : {}),
      variables: merged,
      timeoutMs: settings.defaultTimeoutMs,
      allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      customCaPath: netCfg.customCaPath,
      clientCertPath: netCfg.clientCertPath,
      clientKeyPath: netCfg.clientKeyPath
    })
  })

  orca.panels.handle('grpc.streamSend', async (input) => {
    if (!input || typeof input.streamId !== 'string' || !input.streamId.trim()) {
      throw new Error('streamId is required.')
    }
    return activeGrpcStreams!.sendMessage(
      input.streamId,
      typeof input.payloadJson === 'string' ? input.payloadJson : '{}'
    )
  })

  orca.panels.handle('grpc.streamHalfClose', async (input) => {
    if (!input || typeof input.streamId !== 'string' || !input.streamId.trim()) {
      throw new Error('streamId is required.')
    }
    return activeGrpcStreams!.halfClose(input.streamId)
  })

  orca.panels.handle('grpc.streamClose', async (input) => {
    if (!input || typeof input.streamId !== 'string' || !input.streamId.trim()) {
      throw new Error('streamId is required.')
    }
    return activeGrpcStreams!.closeStream(input.streamId)
  })

  let mcpSeq = 0
  orca.panels.handle('mcp.call', async (input, ctx) => {
    if (!input || typeof input.url !== 'string' || !input.url.trim()) {
      throw new Error('MCP server URL is required.')
    }
    if (typeof input.method !== 'string' || !input.method.trim()) {
      throw new Error('MCP JSON-RPC method is required.')
    }
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName } = await resolveVariables(input.envName)
    const netCfg = await resolveNetworkSettings(settings, resolvedEnvName)

    const resolvedUrl = resolveTemplateNode(input.url.trim(), merged)
    const headers: { key: string; value: string; enabled: boolean }[] = [
      { key: 'Content-Type', value: 'application/json', enabled: true },
      { key: 'Accept', value: 'application/json, text/event-stream', enabled: true }
    ]
    if (input.sessionId) {
      headers.push({ key: 'Mcp-Session-Id', value: input.sessionId, enabled: true })
    }
    for (const [k, v] of Object.entries(input.headers || {})) {
      const low = k.trim().toLowerCase()
      if (!low || low === 'content-type' || low === 'accept' || low === 'mcp-session-id') continue
      headers.push({ key: k.trim(), value: resolveTemplateNode(String(v), merged), enabled: true })
    }

    const methodName = input.method.trim()
    const isNotification = methodName.startsWith('notifications/')
    const reqId = ++mcpSeq
    const rpcBody = JSON.stringify({
      jsonrpc: '2.0',
      ...(isNotification ? {} : { id: reqId }),
      method: methodName,
      params: input.params && typeof input.params === 'object' ? input.params : {}
    })

    // Pass empty variables so MCP tool arguments are NEVER template-expanded with worker secrets
    const exec = await executeHttpRequest(
      {
        id: `mcp-${reqId}`,
        name: `MCP ${methodName}`,
        method: 'POST',
        url: resolvedUrl,
        headers,
        body: rpcBody,
        bodyKind: 'raw',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        skipTemplate: true,
        timeoutMs: settings.defaultTimeoutMs,
        followRedirects: settings.followRedirects,
        allowInsecureLocalhost: netCfg.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        proxyUrl: netCfg.proxyUrl,
        customCaPath: netCfg.customCaPath,
        clientCertPath: netCfg.clientCertPath,
        clientKeyPath: netCfg.clientKeyPath,
        signal: ctx.signal
      }
    )

    const res = exec.response
    const sessionHdr = Object.entries(res.headers).find(
      ([k]) => k.toLowerCase() === 'mcp-session-id'
    )?.[1]

    if (res.error) {
      return {
        ok: false,
        status: 0,
        error: { message: res.error },
        latencyMs: res.timing.totalMs,
        rawBody: ''
      }
    }

    const rawText = res.body.trim()
    if (
      res.status === 202 ||
      res.status === 204 ||
      (res.status >= 200 && res.status < 300 && !rawText)
    ) {
      return {
        ok: true,
        status: res.status,
        ...(sessionHdr ? { sessionId: sessionHdr } : {}),
        result: null,
        latencyMs: res.timing.totalMs,
        rawBody: res.body
      }
    }

    // Parse direct JSON-RPC response or multi-line Streamable HTTP SSE events
    type McpRpcEnvelope = {
      id?: number | string | null
      result?: unknown
      error?: { code?: number; message?: string; data?: unknown }
    }
    let rpcPayload: McpRpcEnvelope | null = null
    const isSse =
      res.contentType.toLowerCase().includes('text/event-stream') ||
      (!rawText.startsWith('{') && /(?:^|\n)data:/m.test(rawText))

    if (!isSse && rawText.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawText) as McpRpcEnvelope
        if (parsed && typeof parsed === 'object' && (parsed.result !== undefined || parsed.error !== undefined)) {
          rpcPayload = parsed
        }
      } catch {
        rpcPayload = null
      }
    } else if (isSse) {
      const eventBlocks = rawText.split(/\r?\n\r?\n/)
      let fallbackPayload: McpRpcEnvelope | null = null
      for (const block of eventBlocks) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''))
        if (dataLines.length === 0) continue
        const joined = dataLines.join('\n').trim()
        if (!joined || joined === '[DONE]') continue
        try {
          const parsed = JSON.parse(joined) as McpRpcEnvelope
          if (parsed && typeof parsed === 'object' && (parsed.result !== undefined || parsed.error !== undefined)) {
            if (parsed.id === reqId) {
              rpcPayload = parsed
              break
            }
            fallbackPayload = parsed
          }
        } catch {
          // ignore non-JSON SSE comments/keepalives
        }
      }
      if (!rpcPayload) rpcPayload = fallbackPayload
    }

    if (res.status >= 400 || rpcPayload?.error || !rpcPayload) {
      return {
        ok: false,
        status: res.status,
        ...(sessionHdr ? { sessionId: sessionHdr } : {}),
        error: rpcPayload?.error
          ? {
              ...(rpcPayload.error.code !== undefined ? { code: rpcPayload.error.code } : {}),
              message: rpcPayload.error.message || 'MCP RPC error',
              ...(rpcPayload.error.data !== undefined ? { data: rpcPayload.error.data } : {})
            }
          : res.status >= 400
            ? { message: `HTTP ${res.status} ${res.statusText}` }
            : { message: 'MCP server returned an invalid or non-JSON-RPC response.' },
        latencyMs: res.timing.totalMs,
        rawBody: res.body
      }
    }

    return {
      ok: true,
      status: res.status,
      ...(sessionHdr ? { sessionId: sessionHdr } : {}),
      ...(rpcPayload.result !== undefined ? { result: rpcPayload.result } : {}),
      latencyMs: res.timing.totalMs,
      rawBody: res.body
    }
  })

  orca.panels.handle('agent.buildBrief', async (input) => {
    if (!input?.entry) throw new Error('History entry is required.')
    const secretValues = await loadActiveSecretValues()
    return {
      prompt: buildAgentBrief(
        input.goal || 'debug',
        input.entry,
        input.extraInstruction,
        secretValues
      )
    }
  })

  orca.panels.handle('agent.handoff', async (input) => {
    if (!input?.entry) throw new Error('History entry is required.')
    const secretValues = await loadActiveSecretValues()
    const prompt = buildAgentBrief(
      input.goal || 'debug',
      input.entry,
      input.extraInstruction,
      secretValues
    )
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.workspaceId) {
      return {
        launched: false,
        prompt,
        error: 'No active Orca workspace to launch an agent in. Brief copied instead.'
      }
    }
    try {
      const res = await orca.host.call('agent.launch', {
        workspaceId: snap.workspaceId,
        agent: settings.defaultAgent,
        prompt
      })
      const agentLabels: Record<string, string> = {
        claude: 'Claude Code',
        codex: 'Codex',
        gemini: 'Gemini CLI',
        antigravity: 'Antigravity',
        opencode: 'OpenCode'
      }
      const goalLabels: Record<string, string> = {
        debug: 'Debug',
        types: 'Generate Types',
        tests: 'Write Tests',
        explain: 'Explain',
        contract: 'Fix Contract',
        perf: 'Optimize Latency'
      }
      try {
        await orca.host.call('notifications.show', {
          title: 'API Studio → Agent',
          body: `Started ${agentLabels[settings.defaultAgent] || settings.defaultAgent} (${goalLabels[input.goal] || input.goal}) for ${input.entry.method} ${input.entry.name}`
        })
      } catch {
        // ignore notification errors
      }
      return {
        launched: true,
        ...(res?.terminalId ? { terminalId: res.terminalId } : {}),
        agent: settings.defaultAgent,
        prompt
      }
    } catch (err) {
      return {
        launched: false,
        agent: settings.defaultAgent,
        prompt,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  })

  // --- Workspace Events & Commands ---

  orca.events.on('workspace.changed', async (payload) => {
    try {
      const incomingWsId =
        payload && typeof payload === 'object' && 'context' in payload
          ? (payload as { context?: { workspaceId?: string | null } }).context?.workspaceId
          : undefined
      // Skip redundant filesystem rescan when only terminal state changed inside same workspace
      if (cachedSnapshot && incomingWsId && incomingWsId === cachedSnapshot.workspaceId) {
        return
      }
      const snap = await buildWorkspaceSnapshot()
      postPanelEvent('workspace.updated', snap)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[api-studio] workspace.changed handler failed: ${msg}`)
    }
  })

  if (typeof orca.settings?.onDidChange === 'function') {
    const settingsDisp = orca.settings.onDidChange(() => {
      void (async () => {
        try {
          const snap = await buildWorkspaceSnapshot()
          postPanelEvent('workspace.updated', snap)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.warn(`[api-studio] settings.onDidChange handler failed: ${msg}`)
        }
      })()
    })
    if (settingsDisp && typeof settingsDisp.dispose === 'function') {
      activeTransientCleanup.add(() => settingsDisp.dispose())
    }
  }

  orca.commands.register('api-studio.refreshWorkspace', async () => {
    const snap = await buildWorkspaceSnapshot()
    postPanelEvent('workspace.updated', snap)
    return `API Studio refreshed: ${snap.files.length} .http files, ${snap.environments.length} environments (${snap.activeEnv}).`
  })

  orca.commands.register('api-studio.toggleWebhook', async () => {
    const cur = activeWebhook!.getStatus()
    if (cur.running) {
      await activeWebhook!.stop()
      return 'Local Mock & Webhook server stopped.'
    }
    const settings = await readSettings()
    const next = await activeWebhook!.start({ port: settings.webhookPort })
    try {
      await orca.host.call('notifications.show', {
        title: 'API Studio Mock & Webhook Server',
        body: `Listening on ${next.url}`
      })
    } catch {
      // ignore
    }
    return `Mock & Webhook server listening at ${next.url}`
  })

  orca.commands.register('api-studio.clearHistory', async () => {
    await withStorageLock(STORAGE_HISTORY, async () => {
      await orca.storage.set(STORAGE_HISTORY, [])
    })
    postPanelEvent('history.cleared', { ok: true })
    return 'API Studio history cleared.'
  })

  await buildWorkspaceSnapshot()
}

export async function deactivate(): Promise<void> {
  if (statusBarTimer) {
    clearTimeout(statusBarTimer)
    statusBarTimer = null
  }
  for (const cleanup of Array.from(activePkceCleanup)) {
    try {
      cleanup()
    } catch {
      // ignore
    }
  }
  activePkceCleanup.clear()
  for (const cleanup of Array.from(activeTransientCleanup)) {
    try {
      cleanup()
    } catch {
      // ignore
    }
  }
  activeTransientCleanup.clear()
  activeStreams?.closeAll()
  activeStreams = null
  activeGrpcStreams?.closeAll()
  activeGrpcStreams = null
  if (activeWebhook) {
    await activeWebhook.stop()
    activeWebhook = null
  }
  if (activeRecordingProxy) {
    await activeRecordingProxy.stop()
    activeRecordingProxy = null
  }
}
