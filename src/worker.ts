import './protocol'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseHttpDocument } from './shared/http-parser'
import { buildAgentBrief, redactBody, redactHistoryEntry } from './shared/redaction'
import type {
  EnvironmentProfile,
  GoldenSnapshot,
  GraphqlFieldSummary,
  GraphqlSchemaSummary,
  HistoryEntry,
  HttpRequestBlock,
  MockRouteRule,
  WorkspaceSnapshot
} from './shared/types'
import { CookieJar } from './worker/cookie-jar'
import {
  loadWorkspaceEnvironments,
  safeWriteWorkspaceFile,
  scanWorkspaceHttpFiles
} from './worker/env-loader'
import { executeHttpRequest, resolveTemplateNode, runHttpBenchmark } from './worker/http-runner'
import { discoveredRoutesToHttpText, scanWorkspaceRoutes } from './worker/route-scanner'
import { StreamManager } from './worker/stream-manager'
import { WebhookCatcherServer } from './worker/webhook-server'

const STORAGE_HISTORY = 'history.v1'
const STORAGE_CUSTOM_ENVS = 'customEnvs.v1'
const STORAGE_ACTIVE_ENV = 'activeEnv.v1'
const STORAGE_SECRET_KEYS = 'secretKeys.v1'
const STORAGE_COOKIES = 'cookies.v1'
const STORAGE_MOCK_ROUTES = 'mockRoutes.v1'
const STORAGE_GOLDENS = 'goldens.v1'

let activeStreams: StreamManager | null = null
let activeWebhook: WebhookCatcherServer | null = null
let statusBarTimer: ReturnType<typeof setTimeout> | null = null

const TYPE_REF_FRAGMENT =
  'kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } }'

const INTROSPECTION_QUERY = `query IntrospectionQuery {
  __schema {
    queryType { name }
    mutationType { name }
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

function normalizeRequestInput(raw: unknown): HttpRequestBlock {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Request payload is required.')
  }
  const r = raw as Partial<HttpRequestBlock>
  const url = typeof r.url === 'string' ? r.url : ''
  if (!url.trim()) {
    throw new Error('Request URL is required.')
  }
  return {
    id: typeof r.id === 'string' && r.id ? r.id : `req-${Date.now().toString(36)}`,
    name: typeof r.name === 'string' ? r.name : `${r.method || 'GET'} ${url}`,
    method: (r.method || 'GET') as HttpRequestBlock['method'],
    url,
    headers: Array.isArray(r.headers) ? r.headers : [],
    body: typeof r.body === 'string' ? r.body : '',
    ...(r.bodyKind ? { bodyKind: r.bodyKind } : {}),
    ...(Array.isArray(r.formFields) ? { formFields: r.formFields } : {}),
    auth: r.auth && typeof r.auth === 'object' ? r.auth : { type: 'none' },
    expects: Array.isArray(r.expects) ? r.expects : [],
    ...(Array.isArray(r.captures) ? { captures: r.captures } : {}),
    comments: Array.isArray(r.comments) ? r.comments : []
  }
}

function resolveVariablesMultiPass(raw: Record<string, string>): Record<string, string> {
  const cur: Record<string, string> = { ...raw }
  const MAX_PASSES = 5
  const MAX_VAL_LEN = 32 * 1024
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    let changed = false
    for (const [k, v] of Object.entries(cur)) {
      if (!v || !v.includes('{{')) continue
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

  const cookieJar = new CookieJar()
  cookieJar.load(await orca.storage.get(STORAGE_COOKIES))

  async function persistCookies(): Promise<void> {
    await withStorageLock(STORAGE_COOKIES, async () => {
      const list = cookieJar.toJSON()
      await orca.storage.set(STORAGE_COOKIES, list)
      orca.panels.post('cookies.updated', { cookies: list })
    })
  }

  async function readSettings() {
    const raw = (await orca.settings.get()) || {}
    return {
      defaultTimeoutMs: clampInt(raw.defaultTimeoutMs, 30000, 1000, 120000),
      followRedirects: raw.followRedirects !== false,
      allowInsecureLocalhost: raw.allowInsecureLocalhost !== false,
      useCookieJar: raw.useCookieJar !== false,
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

  interface CachedOAuthToken {
    accessToken: string
    tokenType: string
    expiresAt: number
    refreshToken?: string
    scope?: string
  }
  const oauthCache = new Map<string, CachedOAuthToken>()

  async function fetchOAuth2Token(
    params: {
      tokenUrl: string
      grantType: 'client_credentials' | 'refresh_token'
      clientId: string
      clientSecret?: string
      refreshToken?: string
      scope?: string
      audience?: string
    },
    variables: Record<string, string>,
    forceRefresh = false,
    signal?: AbortSignal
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

    const secretHash = crypto.createHash('sha256').update(clientSecret, 'utf8').digest('hex')
    const refreshHash = crypto.createHash('sha256').update(refreshToken, 'utf8').digest('hex')
    const cacheKey = JSON.stringify([
      tokenUrl,
      params.grantType,
      clientId,
      scope,
      audience,
      secretHash,
      refreshHash
    ])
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

    const effectiveRefreshToken = cached?.refreshToken || refreshToken
    const formPairs: [string, string][] = [['grant_type', params.grantType]]
    if (clientId) formPairs.push(['client_id', clientId])
    if (clientSecret) formPairs.push(['client_secret', clientSecret])
    if (params.grantType === 'refresh_token' && effectiveRefreshToken) {
      formPairs.push(['refresh_token', effectiveRefreshToken])
    }
    if (scope) formPairs.push(['scope', scope])
    if (audience) formPairs.push(['audience', audience])

    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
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
        followRedirects: settings.followRedirects,
        allowInsecureLocalhost: settings.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        proxyUrl: settings.proxyUrl,
        customCaPath: settings.customCaPath,
        clientCertPath: settings.clientCertPath,
        clientKeyPath: settings.clientKeyPath,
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
    const tokenType = typeof parsed.token_type === 'string' && parsed.token_type ? parsed.token_type : 'Bearer'
    const expiresInNum = Number(parsed.expires_in)
    const expiresIn = Number.isFinite(expiresInNum) && expiresInNum > 0 ? Math.round(expiresInNum) : 3600
    const expiresAt = Date.now() + expiresIn * 1000
    const nextRefresh = typeof parsed.refresh_token === 'string' ? parsed.refresh_token : undefined
    const nextScope = typeof parsed.scope === 'string' ? parsed.scope : undefined

    oauthCache.set(cacheKey, {
      accessToken,
      tokenType,
      expiresAt,
      ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
      ...(nextScope ? { scope: nextScope } : {})
    })
    return {
      accessToken,
      tokenType,
      expiresIn,
      expiresAt,
      ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
      ...(nextScope ? { scope: nextScope } : {})
    }
  }

  async function resolveRequestOAuth(
    req: HttpRequestBlock,
    variables: Record<string, string>,
    signal?: AbortSignal
  ): Promise<HttpRequestBlock> {
    if (req.auth.type !== 'oauth2') return req
    const tok = await fetchOAuth2Token(req.auth, variables, false, signal)
    return {
      ...req,
      auth: { type: 'bearer', token: tok.accessToken }
    }
  }

  async function getSecretKeys(): Promise<string[]> {
    const stored = await orca.storage.get(STORAGE_SECRET_KEYS)
    return Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : []
  }

  async function getCustomEnvs(): Promise<Record<string, Record<string, string>>> {
    const stored = await orca.storage.get(STORAGE_CUSTOM_ENVS)
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
    return stored as Record<string, Record<string, string>>
  }

  async function getGoldens(): Promise<GoldenSnapshot[]> {
    const stored = await orca.storage.get(STORAGE_GOLDENS)
    return Array.isArray(stored) ? (stored as GoldenSnapshot[]) : []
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
    const diskEnvs = loadWorkspaceEnvironments(ws.rootPath)
    const customEnvMap = await getCustomEnvs()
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

    const storedActive = await orca.storage.get(STORAGE_ACTIVE_ENV)
    let activeEnv = typeof storedActive === 'string' ? storedActive : ''
    if (!activeEnv || !environments.some((e) => e.name === activeEnv)) {
      activeEnv = environments[0]?.name || 'default'
    }

    let secretsAvailable = true
    try {
      const prot = await orca.host.call('secrets.protection', {})
      secretsAvailable = prot?.status === 'os-keyring'
    } catch {
      secretsAvailable = true
    }

    const secretKeys = await getSecretKeys()
    const files = scanWorkspaceHttpFiles(ws.rootPath)

    const snapshot: WorkspaceSnapshot = {
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      branch: ws.branch,
      rootPath: ws.rootPath,
      files,
      environments,
      customEnvs: customEnvMap,
      activeEnv,
      secretKeys,
      secretsAvailable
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
    const activeMocks = wh ? wh.mockRoutes.filter((r) => r.enabled).length : 0
    const text = wh?.running ? `API: ${envLabel} | Mock :${wh.port}` : `API: ${envLabel}`
    const tone = wh?.running ? 'accent' : 'neutral'
    const tooltip = wh?.running
      ? `API Studio — Env: ${envLabel} | Local Mock/Webhook server at ${wh.url} (${activeMocks} routes, ${wh.hits.length} hits)`
      : `API Studio — Env: ${envLabel} (${snapshot?.files.length ?? 0} .http files)`
    try {
      await orca.host.call('statusBar.update', {
        id: 'env-status',
        text: text.slice(0, 64),
        icon: wh?.running ? 'zap' : 'globe',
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
  ): Promise<{ merged: Record<string, string>; resolvedEnvName: string }> {
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const targetEnv = envName || snap.activeEnv
    const profile = snap.environments.find((e) => e.name === targetEnv)
    const rawMerged: Record<string, string> = {}

    if (profile) Object.assign(rawMerged, profile.variables)

    for (const key of snap.secretKeys) {
      try {
        const val = await orca.secrets.get(key)
        if (val !== null && val !== undefined) rawMerged[key] = val
      } catch {
        // ignore unreadable secret
      }
    }

    if (fileVariables && typeof fileVariables === 'object') {
      for (const [k, v] of Object.entries(fileVariables)) {
        if (typeof v === 'string') rawMerged[k] = v
      }
    }

    return {
      merged: resolveVariablesMultiPass(rawMerged),
      resolvedEnvName: targetEnv
    }
  }

  async function appendHistory(entry: HistoryEntry): Promise<HistoryEntry> {
    const safeEntry = redactHistoryEntry(entry)
    await withStorageLock(STORAGE_HISTORY, async () => {
      const settings = await readSettings()
      const stored = await orca.storage.get(STORAGE_HISTORY)
      const list: HistoryEntry[] = Array.isArray(stored) ? (stored as HistoryEntry[]) : []
      const next = [safeEntry, ...list].slice(0, settings.maxHistory)
      await orca.storage.set(STORAGE_HISTORY, next)
      orca.panels.post('history.updated', { latest: safeEntry, total: next.length })
    })
    return safeEntry
  }

  // Initialize stream & webhook/mock managers
  activeStreams = new StreamManager(
    (status) => orca.panels.post('stream.status', status),
    (msg) => orca.panels.post('stream.message', msg)
  )

  activeWebhook = new WebhookCatcherServer(
    (status) => {
      orca.panels.post('webhook.status', status)
      scheduleStatusBarUpdate(cachedSnapshot)
    },
    (hit) => {
      orca.panels.post('webhook.hit', hit)
      scheduleStatusBarUpdate(cachedSnapshot)
    }
  )
  const storedMocks = await orca.storage.get(STORAGE_MOCK_ROUTES)
  if (Array.isArray(storedMocks) && storedMocks.length > 0) {
    activeWebhook.setMockRoutes(storedMocks as MockRouteRule[])
  }

  // --- Workspace & Route Scanner RPCs ---

  orca.panels.handle('workspace.snapshot', async (input) => {
    if (!input?.refresh && cachedSnapshot) return cachedSnapshot
    return await buildWorkspaceSnapshot()
  })

  orca.panels.handle('workspace.openFile', async (input) => {
    if (!input || typeof input.relativePath !== 'string' || !input.relativePath.trim()) {
      return { opened: false }
    }
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.workspaceId) return { opened: false }
    try {
      await orca.host.call('editor.open', {
        workspaceId: snap.workspaceId,
        path: input.relativePath
      })
      return { opened: true }
    } catch {
      return { opened: false }
    }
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
    orca.panels.post('workspace.updated', updated)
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
    orca.panels.post('workspace.updated', updated)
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
    orca.panels.post('workspace.updated', snap)
    return { activeEnv: snap.activeEnv }
  })

  orca.panels.handle('env.saveCustom', async (input) => {
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name) throw new Error('Environment name is required.')
    await withStorageLock(STORAGE_CUSTOM_ENVS, async () => {
      const all = await getCustomEnvs()
      all[name] = input.variables && typeof input.variables === 'object' ? input.variables : {}
      await orca.storage.set(STORAGE_CUSTOM_ENVS, all)
    })
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
    return { ok: true }
  })

  orca.panels.handle('env.deleteCustom', async (input) => {
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name) throw new Error('Environment name is required.')
    await withStorageLock(STORAGE_CUSTOM_ENVS, async () => {
      const all = await getCustomEnvs()
      delete all[name]
      await orca.storage.set(STORAGE_CUSTOM_ENVS, all)
    })
    const curActive = await orca.storage.get(STORAGE_ACTIVE_ENV)
    if (curActive === name) {
      await orca.storage.set(STORAGE_ACTIVE_ENV, 'default')
    }
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
    return { ok: true }
  })

  orca.panels.handle('secret.set', async (input) => {
    const key = typeof input?.key === 'string' ? input.key.trim() : ''
    if (!key) throw new Error('Secret key is required.')
    const value = typeof input?.value === 'string' ? input.value : String(input?.value ?? '')
    await orca.secrets.set(key, value)
    oauthCache.clear()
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
    orca.panels.post('workspace.updated', snap)
    return { ok: true, secretKeys: keys }
  })

  orca.panels.handle('secret.delete', async (input) => {
    const key = typeof input?.key === 'string' ? input.key.trim() : ''
    if (!key) throw new Error('Secret key is required.')
    await orca.secrets.delete(key)
    oauthCache.clear()
    const keys = await withStorageLock(STORAGE_SECRET_KEYS, async () => {
      const filtered = (await getSecretKeys()).filter((k) => k !== key)
      await orca.storage.set(STORAGE_SECRET_KEYS, filtered)
      return filtered
    })
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
    return { ok: true, secretKeys: keys }
  })

  orca.panels.handle('cookies.list', async () => ({ cookies: cookieJar.list() }))

  orca.panels.handle('cookies.delete', async (input) => {
    if (!input || typeof input.domain !== 'string' || typeof input.name !== 'string') {
      throw new Error('Cookie domain and name are required.')
    }
    cookieJar.delete(input.domain, input.name, input.path || '/')
    await persistCookies()
    return { cookies: cookieJar.list() }
  })

  orca.panels.handle('cookies.clear', async () => {
    cookieJar.clear()
    await persistCookies()
    return { cookies: [] }
  })

  // --- HTTP Execution & Benchmark RPCs ---

  orca.panels.handle('http.send', async (input, ctx) => {
    if (!input || typeof input !== 'object') {
      throw new Error('http.send requires an input object with request.')
    }
    const reqRaw = normalizeRequestInput(input.request)
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName } = await resolveVariables(
      input.envName,
      input.fileVariables
    )
    const req = await resolveRequestOAuth(reqRaw, merged, ctx.signal)

    let cookiesChanged = false
    const exec = await executeHttpRequest(req, {
      variables: merged,
      timeoutMs: clampInt(input.timeoutMs, settings.defaultTimeoutMs, 1000, 120000),
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: settings.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      proxyUrl: settings.proxyUrl,
      customCaPath: settings.customCaPath,
      clientCertPath: settings.clientCertPath,
      clientKeyPath: settings.clientKeyPath,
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
      return { entry: redactHistoryEntry(entry), response: exec.response }
    }
    const safeEntry = await appendHistory(entry)
    return { entry: safeEntry, response: exec.response }
  })

  orca.panels.handle('http.sendFromFile', async (input, ctx) => {
    if (!input || typeof input.relativePath !== 'string') {
      throw new Error('relativePath and requestIndex are required.')
    }
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) throw new Error('No local workspace folder is focused.')

    const realRoot = fs.realpathSync(snap.rootPath)
    const candidate = path.resolve(realRoot, input.relativePath)
    if (!fs.existsSync(candidate)) {
      throw new Error(`File not found: ${input.relativePath}`)
    }
    const realTarget = fs.realpathSync(candidate)
    const rel = path.relative(realRoot, realTarget)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Path outside workspace.')
    }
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

    const settings = await readSettings()
    const { merged, resolvedEnvName } = await resolveVariables(input.envName, fileVars)
    const resolvedReq = await resolveRequestOAuth(req, merged, ctx.signal)

    let cookiesChanged = false
    const exec = await executeHttpRequest(resolvedReq, {
      variables: merged,
      timeoutMs: settings.defaultTimeoutMs,
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: settings.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      proxyUrl: settings.proxyUrl,
      customCaPath: settings.customCaPath,
      clientCertPath: settings.clientCertPath,
      clientKeyPath: settings.clientKeyPath,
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
      return { entry: redactHistoryEntry(entry), response: exec.response }
    }
    const safeEntry = await appendHistory(entry)
    return { entry: safeEntry, response: exec.response }
  })

  orca.panels.handle('http.benchmark', async (input, ctx) => {
    if (!input || typeof input !== 'object') {
      throw new Error('http.benchmark requires an input object with request.')
    }
    const reqRaw = normalizeRequestInput(input.request)
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged } = await resolveVariables(input.envName, input.fileVariables)
    const req = await resolveRequestOAuth(reqRaw, merged, ctx.signal)

    return await runHttpBenchmark(
      req,
      {
        variables: merged,
        timeoutMs: settings.defaultTimeoutMs,
        followRedirects: settings.followRedirects,
        allowInsecureLocalhost: settings.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        proxyUrl: settings.proxyUrl,
        customCaPath: settings.customCaPath,
        clientCertPath: settings.clientCertPath,
        clientKeyPath: settings.clientKeyPath,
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
    const stored = await orca.storage.get(STORAGE_HISTORY)
    const list: HistoryEntry[] = Array.isArray(stored) ? (stored as HistoryEntry[]) : []
    const limit = clampInt(input?.limit, settings.maxHistory, 1, 200)
    return { entries: list.slice(0, limit) }
  })

  orca.panels.handle('history.clear', async () => {
    await withStorageLock(STORAGE_HISTORY, async () => {
      await orca.storage.set(STORAGE_HISTORY, [])
    })
    orca.panels.post('history.cleared', { ok: true })
    return { ok: true }
  })

  orca.panels.handle('history.delete', async (input) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    await withStorageLock(STORAGE_HISTORY, async () => {
      const stored = await orca.storage.get(STORAGE_HISTORY)
      const list: HistoryEntry[] = Array.isArray(stored) ? (stored as HistoryEntry[]) : []
      await orca.storage.set(
        STORAGE_HISTORY,
        list.filter((e) => e.id !== id)
      )
    })
    return { ok: true }
  })

  orca.panels.handle('golden.list', async () => ({ snapshots: await getGoldens() }))

  orca.panels.handle('golden.save', async (input) => {
    if (!input?.snapshot || typeof input.snapshot.key !== 'string') {
      throw new Error('Golden snapshot is required.')
    }
    const safeSnapshot: GoldenSnapshot = {
      ...input.snapshot,
      body: redactBody(input.snapshot.body || '', 64000)
    }
    const next = await withStorageLock(STORAGE_GOLDENS, async () => {
      const existing = await getGoldens()
      const updated = [
        safeSnapshot,
        ...existing.filter((g) => g.key !== safeSnapshot.key)
      ].slice(0, 100)
      await orca.storage.set(STORAGE_GOLDENS, updated)
      return updated
    })
    return { snapshots: next }
  })

  orca.panels.handle('golden.delete', async (input) => {
    const key = typeof input?.key === 'string' ? input.key : ''
    const next = await withStorageLock(STORAGE_GOLDENS, async () => {
      const existing = await getGoldens()
      const updated = existing.filter((g) => g.key !== key)
      await orca.storage.set(STORAGE_GOLDENS, updated)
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
    const { merged } = await resolveVariables(input.envName)
    const resolvedUrl = resolveTemplateNode(input.url.trim(), merged)
    const resolvedHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(input.headers || {})) {
      if (k.trim()) resolvedHeaders[k.trim()] = resolveTemplateNode(String(v), merged)
    }
    return activeStreams!.connect({
      kind: input.kind === 'sse' ? 'sse' : 'ws',
      url: resolvedUrl,
      headers: resolvedHeaders,
      allowInsecureLocalhost: settings.allowInsecureLocalhost
    })
  })

  orca.panels.handle('stream.send', async (input) => {
    if (!input || typeof input.connectionId !== 'string') {
      throw new Error('connectionId and data are required.')
    }
    activeStreams!.send(input.connectionId, typeof input.data === 'string' ? input.data : '')
    return { ok: true }
  })

  orca.panels.handle('stream.disconnect', async (input) => {
    if (input && typeof input.connectionId === 'string') {
      activeStreams!.disconnect(input.connectionId)
    }
    return { ok: true }
  })

  orca.panels.handle('stream.status', async () => ({ connections: activeStreams!.list() }))

  // --- Local Webhook Catcher & Multi-Route Mock Server Handlers ---

  orca.panels.handle('webhook.status', async () => activeWebhook!.getStatus())

  orca.panels.handle('webhook.start', async (input) => {
    const settings = await readSettings()
    return await activeWebhook!.start({
      port: input?.port ?? settings.webhookPort,
      replyStatus: input?.replyStatus,
      replyContentType: input?.replyContentType,
      replyBody: input?.replyBody
    })
  })

  orca.panels.handle('webhook.stop', async () => await activeWebhook!.stop())

  orca.panels.handle('webhook.updateReply', async (input) => {
    if (!input || typeof input !== 'object') {
      throw new Error('Reply configuration is required.')
    }
    return activeWebhook!.updateReply(
      input.replyStatus,
      input.replyContentType,
      input.replyBody
    )
  })

  orca.panels.handle('webhook.clearHits', async () => activeWebhook!.clearHits())

  orca.panels.handle('mock.setRoutes', async (input) => {
    const routes = Array.isArray(input?.routes) ? input.routes : []
    const status = activeWebhook!.setMockRoutes(routes)
    await orca.storage.set(STORAGE_MOCK_ROUTES, status.mockRoutes)
    return status
  })

  // --- GraphQL Introspection & Agent Handoff Handlers ---

  orca.panels.handle('graphql.introspect', async (input, ctx) => {
    if (!input || typeof input.url !== 'string' || !input.url.trim()) {
      throw new Error('GraphQL endpoint URL is required.')
    }
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged } = await resolveVariables(input.envName, input.fileVariables)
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
        auth: input.auth && typeof input.auth === 'object' ? input.auth : { type: 'none' },
        expects: [],
        comments: []
      },
      merged,
      ctx.signal
    )

    let cookiesChanged = false
    const exec = await executeHttpRequest(introspectReq, {
      variables: merged,
      timeoutMs: settings.defaultTimeoutMs,
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: settings.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      proxyUrl: settings.proxyUrl,
      customCaPath: settings.customCaPath,
      clientCertPath: settings.clientCertPath,
      clientKeyPath: settings.clientKeyPath,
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
            ? (t.fields || []).slice(0, 25).map((f) => f.name)
            : (t.inputFields?.length || 0) > 0
              ? (t.inputFields || [])
                  .slice(0, 25)
                  .map((f) => `${f.name}: ${formatGqlType(f.type)}`)
              : (t.enumValues || []).slice(0, 25).map((e) => e.name)
      }))

    const summary: GraphqlSchemaSummary = {
      url: exec.resolvedUrl,
      queries: toFields(qName),
      mutations: toFields(mName),
      types: userTypes
    }
    return summary
  })

  orca.panels.handle('auth.fetchOAuthToken', async (input, ctx) => {
    if (!input || typeof input.tokenUrl !== 'string') {
      throw new Error('tokenUrl and grantType are required.')
    }
    const { merged } = await resolveVariables(input.envName, input.fileVariables)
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
      ctx.signal
    )
    const preview =
      tok.accessToken.length > 8
        ? `${tok.accessToken.slice(0, 4)}…${tok.accessToken.slice(-4)}`
        : '••••'
    return {
      ok: true,
      tokenType: tok.tokenType,
      ...(tok.expiresIn !== undefined ? { expiresIn: tok.expiresIn } : {}),
      ...(tok.expiresAt !== undefined ? { expiresAt: tok.expiresAt } : {}),
      ...(tok.scope ? { scope: tok.scope } : {}),
      tokenPreview: preview
    }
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
    const { merged } = await resolveVariables(input.envName)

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

    const reqId = ++mcpSeq
    const rpcBody = JSON.stringify({
      jsonrpc: '2.0',
      id: reqId,
      method: input.method.trim(),
      params: input.params && typeof input.params === 'object' ? input.params : {}
    })

    // Pass empty variables so MCP tool arguments are NEVER template-expanded with worker secrets
    const exec = await executeHttpRequest(
      {
        id: `mcp-${reqId}`,
        name: `MCP ${input.method}`,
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
        allowInsecureLocalhost: settings.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        proxyUrl: settings.proxyUrl,
        customCaPath: settings.customCaPath,
        clientCertPath: settings.clientCertPath,
        clientKeyPath: settings.clientKeyPath,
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

    // Parse direct JSON-RPC response or multi-line Streamable HTTP SSE events
    type McpRpcEnvelope = {
      id?: number | string | null
      result?: unknown
      error?: { code?: number; message?: string; data?: unknown }
    }
    let rpcPayload: McpRpcEnvelope | null = null
    const rawText = res.body.trim()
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
    return {
      prompt: buildAgentBrief(input.goal || 'debug', input.entry, input.extraInstruction)
    }
  })

  orca.panels.handle('agent.handoff', async (input) => {
    if (!input?.entry) throw new Error('History entry is required.')
    const prompt = buildAgentBrief(input.goal || 'debug', input.entry, input.extraInstruction)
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
    const incomingWsId =
      payload && typeof payload === 'object' && 'context' in payload
        ? (payload as { context?: { workspaceId?: string | null } }).context?.workspaceId
        : undefined
    // Skip redundant filesystem rescan when only terminal state changed inside same workspace
    if (cachedSnapshot && incomingWsId && incomingWsId === cachedSnapshot.workspaceId) {
      return
    }
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
  })

  orca.commands.register('api-studio.refreshWorkspace', async () => {
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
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
    orca.panels.post('history.cleared', { ok: true })
    return 'API Studio history cleared.'
  })

  await buildWorkspaceSnapshot()
}

export async function deactivate(): Promise<void> {
  if (statusBarTimer) {
    clearTimeout(statusBarTimer)
    statusBarTimer = null
  }
  activeStreams?.closeAll()
  activeStreams = null
  if (activeWebhook) {
    await activeWebhook.stop()
    activeWebhook = null
  }
}
