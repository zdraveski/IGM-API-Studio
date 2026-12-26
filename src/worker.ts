import './protocol'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseHttpDocument, resolveTemplate } from './shared/http-parser'
import { buildAgentBrief, redactHistoryEntry } from './shared/redaction'
import type {
  EnvironmentProfile,
  GoldenSnapshot,
  GraphqlFieldSummary,
  GraphqlSchemaSummary,
  HistoryEntry,
  MockRouteRule,
  WorkspaceSnapshot
} from './shared/types'
import { CookieJar } from './worker/cookie-jar'
import {
  loadWorkspaceEnvironments,
  safeWriteWorkspaceFile,
  scanWorkspaceHttpFiles
} from './worker/env-loader'
import { executeHttpRequest, runHttpBenchmark } from './worker/http-runner'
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
          type { kind name ofType { kind name ofType { kind name } } }
        }
        type { kind name ofType { kind name ofType { kind name } } }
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

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let cachedSnapshot: WorkspaceSnapshot | null = null
  const cookieJar = new CookieJar()
  cookieJar.load(await orca.storage.get(STORAGE_COOKIES))

  async function persistCookies(): Promise<void> {
    const list = cookieJar.toJSON()
    await orca.storage.set(STORAGE_COOKIES, list)
    orca.panels.post('cookies.updated', { cookies: list })
  }

  async function readSettings() {
    const raw = (await orca.settings.get()) || {}
    return {
      defaultTimeoutMs: Number(raw.defaultTimeoutMs) || 30000,
      followRedirects: raw.followRedirects !== false,
      allowInsecureLocalhost: raw.allowInsecureLocalhost !== false,
      useCookieJar: raw.useCookieJar !== false,
      defaultAgent:
        typeof raw.defaultAgent === 'string' && raw.defaultAgent ? raw.defaultAgent : 'claude',
      maxHistory: Number(raw.maxHistory) || 50,
      webhookPort: Number(raw.webhookPort) || 0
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
          (branch && list.workspaces.find((w) => w.branch === branch && w.name === workspaceName)) ||
          list.workspaces[0]
        if (match) {
          workspaceId = match.id
          workspaceName = match.name || workspaceName
          branch = match.branch ?? branch
          rootPath = match.path || null
        }
      }
    } catch {
      // workspace.list may not be available in minimal mocks
    }

    return { workspaceId, workspaceName, branch, rootPath }
  }

  async function buildWorkspaceSnapshot(): Promise<WorkspaceSnapshot> {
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
        environments.push({ name, source: 'custom', variables })
      }
    }

    const storedActive = await orca.storage.get(STORAGE_ACTIVE_ENV)
    let activeEnv = typeof storedActive === 'string' ? storedActive : ''
    if (!activeEnv || (environments.length > 0 && !environments.some((e) => e.name === activeEnv))) {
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
      activeEnv,
      secretKeys,
      secretsAvailable
    }
    cachedSnapshot = snapshot
    await updateStatusBar(snapshot)
    return snapshot
  }

  async function updateStatusBar(snapshot?: WorkspaceSnapshot | null) {
    const envLabel = snapshot?.activeEnv || 'default'
    const wh = activeWebhook?.getStatus()
    const activeMocks = wh ? wh.mockRoutes.filter((r) => r.enabled).length : 0
    const text = wh?.running
      ? `API: ${envLabel} | Mock :${wh.port}`
      : `API: ${envLabel}`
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
    const merged: Record<string, string> = {}

    if (profile) Object.assign(merged, profile.variables)

    for (const key of snap.secretKeys) {
      try {
        const val = await orca.secrets.get(key)
        if (val !== null && val !== undefined) merged[key] = val
      } catch {
        // ignore unreadable secret
      }
    }

    if (fileVariables) {
      for (const [k, v] of Object.entries(fileVariables)) {
        merged[k] = resolveTemplate(v, merged)
      }
    }

    return { merged, resolvedEnvName: targetEnv }
  }

  async function appendHistory(entry: HistoryEntry): Promise<void> {
    const settings = await readSettings()
    const stored = await orca.storage.get(STORAGE_HISTORY)
    const list: HistoryEntry[] = Array.isArray(stored) ? (stored as HistoryEntry[]) : []
    const safeEntry = redactHistoryEntry(entry)
    const next = [safeEntry, ...list].slice(0, settings.maxHistory)
    await orca.storage.set(STORAGE_HISTORY, next)
    orca.panels.post('history.updated', { latest: safeEntry, total: next.length })
  }

  // Initialize stream & webhook/mock managers
  activeStreams = new StreamManager(
    (status) => orca.panels.post('stream.status', status),
    (msg) => orca.panels.post('stream.message', msg)
  )

  activeWebhook = new WebhookCatcherServer(
    (status) => {
      orca.panels.post('webhook.status', status)
      void updateStatusBar(cachedSnapshot)
    },
    (hit) => {
      orca.panels.post('webhook.hit', hit)
      void updateStatusBar(cachedSnapshot)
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
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.workspaceId || !input?.relativePath) return { opened: false }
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
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) throw new Error('No local workspace folder is focused.')
    const relativePath = safeWriteWorkspaceFile(snap.rootPath, input.fileName, input.content)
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
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) throw new Error('No local workspace folder is focused.')
    const content = discoveredRoutesToHttpText(
      input.routes,
      input.baseUrl || 'http://localhost:3000'
    )
    const relativePath = safeWriteWorkspaceFile(
      snap.rootPath,
      input.fileName || 'workspace-routes.http',
      content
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
    const name = (input?.name || 'default').trim()
    await orca.storage.set(STORAGE_ACTIVE_ENV, name)
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
    return { activeEnv: snap.activeEnv }
  })

  orca.panels.handle('env.saveCustom', async (input) => {
    const name = input.name.trim()
    if (!name) throw new Error('Environment name is required.')
    const all = await getCustomEnvs()
    all[name] = input.variables || {}
    await orca.storage.set(STORAGE_CUSTOM_ENVS, all)
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
    return { ok: true }
  })

  orca.panels.handle('env.deleteCustom', async (input) => {
    const all = await getCustomEnvs()
    delete all[input.name]
    await orca.storage.set(STORAGE_CUSTOM_ENVS, all)
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
    return { ok: true }
  })

  orca.panels.handle('secret.set', async (input) => {
    const key = input.key.trim()
    if (!key) throw new Error('Secret key is required.')
    await orca.secrets.set(key, input.value)
    const keys = await getSecretKeys()
    if (!keys.includes(key)) {
      keys.push(key)
      keys.sort()
      await orca.storage.set(STORAGE_SECRET_KEYS, keys)
    }
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
    return { ok: true, secretKeys: keys }
  })

  orca.panels.handle('secret.delete', async (input) => {
    const key = input.key.trim()
    await orca.secrets.delete(key)
    const keys = (await getSecretKeys()).filter((k) => k !== key)
    await orca.storage.set(STORAGE_SECRET_KEYS, keys)
    const snap = await buildWorkspaceSnapshot()
    orca.panels.post('workspace.updated', snap)
    return { ok: true, secretKeys: keys }
  })

  orca.panels.handle('cookies.list', async () => ({ cookies: cookieJar.list() }))

  orca.panels.handle('cookies.delete', async (input) => {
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
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged, resolvedEnvName } = await resolveVariables(
      input.envName,
      input.fileVariables
    )
    const prelimUrl = resolveTemplate(input.request.url.trim(), merged)
    const fullPrelim = /^https?:\/\//i.test(prelimUrl) ? prelimUrl : `http://${prelimUrl}`
    const cookieHeader = settings.useCookieJar ? cookieJar.getCookieHeader(fullPrelim) : null

    const exec = await executeHttpRequest(input.request, {
      variables: merged,
      timeoutMs: input.timeoutMs || settings.defaultTimeoutMs,
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: settings.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      cookieHeader,
      signal: ctx.signal
    })

    if (settings.useCookieJar && exec.setCookies.length > 0) {
      if (cookieJar.storeFromSetCookie(exec.response.url || exec.resolvedUrl, exec.setCookies)) {
        await persistCookies()
      }
    }

    const entry: HistoryEntry = {
      id: `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name: input.request.name || `${input.request.method} ${input.request.url}`,
      method: input.request.method,
      url: input.request.url,
      resolvedUrl: exec.resolvedUrl,
      requestHeaders: exec.resolvedHeaders,
      requestBody: exec.resolvedBody,
      envName: resolvedEnvName,
      workspaceName: snap.workspaceName,
      response: exec.response
    }

    await appendHistory(entry)
    return { entry: redactHistoryEntry(entry), response: exec.response }
  })

  orca.panels.handle('http.sendFromFile', async (input, ctx) => {
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    if (!snap.rootPath) throw new Error('No local workspace folder is focused.')
    const full = path.resolve(snap.rootPath, input.relativePath)
    if (!full.startsWith(path.resolve(snap.rootPath))) throw new Error('Path outside workspace.')
    const text = fs.readFileSync(full, 'utf8')
    const doc = parseHttpDocument(text)
    const req = doc.requests[input.requestIndex]
    if (!req) throw new Error(`Request #${input.requestIndex + 1} not found in ${input.relativePath}`)
    const fileVars: Record<string, string> = {}
    for (const v of doc.variables) {
      if (v.enabled && v.key.trim()) fileVars[v.key.trim()] = v.value
    }

    const settings = await readSettings()
    const { merged, resolvedEnvName } = await resolveVariables(input.envName, fileVars)
    const prelimUrl = resolveTemplate(req.url.trim(), merged)
    const fullPrelim = /^https?:\/\//i.test(prelimUrl) ? prelimUrl : `http://${prelimUrl}`
    const cookieHeader = settings.useCookieJar ? cookieJar.getCookieHeader(fullPrelim) : null

    const exec = await executeHttpRequest(req, {
      variables: merged,
      timeoutMs: settings.defaultTimeoutMs,
      followRedirects: settings.followRedirects,
      allowInsecureLocalhost: settings.allowInsecureLocalhost,
      workspaceRoot: snap.rootPath,
      cookieHeader,
      signal: ctx.signal
    })

    if (settings.useCookieJar && exec.setCookies.length > 0) {
      if (cookieJar.storeFromSetCookie(exec.response.url || exec.resolvedUrl, exec.setCookies)) {
        await persistCookies()
      }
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
      response: exec.response
    }
    await appendHistory(entry)
    return { entry: redactHistoryEntry(entry), response: exec.response }
  })

  orca.panels.handle('http.benchmark', async (input, ctx) => {
    const settings = await readSettings()
    const snap = cachedSnapshot || (await buildWorkspaceSnapshot())
    const { merged } = await resolveVariables(input.envName, input.fileVariables)
    const prelimUrl = resolveTemplate(input.request.url.trim(), merged)
    const fullPrelim = /^https?:\/\//i.test(prelimUrl) ? prelimUrl : `http://${prelimUrl}`
    const cookieHeader = settings.useCookieJar ? cookieJar.getCookieHeader(fullPrelim) : null

    return await runHttpBenchmark(
      input.request,
      {
        variables: merged,
        timeoutMs: settings.defaultTimeoutMs,
        followRedirects: settings.followRedirects,
        allowInsecureLocalhost: settings.allowInsecureLocalhost,
        workspaceRoot: snap.rootPath,
        cookieHeader,
        signal: ctx.signal
      },
      input.count,
      input.concurrency
    )
  })

  // --- History & Golden Contract Snapshots ---

  orca.panels.handle('history.list', async (input) => {
    const stored = await orca.storage.get(STORAGE_HISTORY)
    const list: HistoryEntry[] = Array.isArray(stored) ? (stored as HistoryEntry[]) : []
    return { entries: list.slice(0, input?.limit ?? 50) }
  })

  orca.panels.handle('history.clear', async () => {
    await orca.storage.set(STORAGE_HISTORY, [])
    return { ok: true }
  })

  orca.panels.handle('history.delete', async (input) => {
    const stored = await orca.storage.get(STORAGE_HISTORY)
    const list: HistoryEntry[] = Array.isArray(stored) ? (stored as HistoryEntry[]) : []
    await orca.storage.set(STORAGE_HISTORY, list.filter((e) => e.id !== input.id))
    return { ok: true }
  })

  orca.panels.handle('golden.list', async () => ({ snapshots: await getGoldens() }))

  orca.panels.handle('golden.save', async (input) => {
    const existing = await getGoldens()
    const next = [
      input.snapshot,
      ...existing.filter((g) => g.key !== input.snapshot.key)
    ].slice(0, 100)
    await orca.storage.set(STORAGE_GOLDENS, next)
    return { snapshots: next }
  })

  orca.panels.handle('golden.delete', async (input) => {
    const existing = await getGoldens()
    const next = existing.filter((g) => g.key !== input.key)
    await orca.storage.set(STORAGE_GOLDENS, next)
    return { snapshots: next }
  })

  // --- WebSocket & SSE Stream Handlers ---

  orca.panels.handle('stream.connect', async (input) => {
    const settings = await readSettings()
    const { merged } = await resolveVariables(input.envName)
    const resolvedUrl = resolveTemplate(input.url.trim(), merged)
    const resolvedHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(input.headers || {})) {
      resolvedHeaders[k] = resolveTemplate(v, merged)
    }
    return activeStreams!.connect({
      kind: input.kind,
      url: resolvedUrl,
      headers: resolvedHeaders,
      allowInsecureLocalhost: settings.allowInsecureLocalhost
    })
  })

  orca.panels.handle('stream.send', async (input) => {
    activeStreams!.send(input.connectionId, input.data)
    return { ok: true }
  })

  orca.panels.handle('stream.disconnect', async (input) => {
    activeStreams!.disconnect(input.connectionId)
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

  orca.panels.handle('webhook.updateReply', async (input) =>
    activeWebhook!.updateReply(input.replyStatus, input.replyContentType, input.replyBody)
  )

  orca.panels.handle('webhook.clearHits', async () => activeWebhook!.clearHits())

  orca.panels.handle('mock.setRoutes', async (input) => {
    const status = activeWebhook!.setMockRoutes(input.routes || [])
    await orca.storage.set(STORAGE_MOCK_ROUTES, status.mockRoutes)
    return status
  })

  // --- GraphQL Introspection & Agent Handoff Handlers ---

  orca.panels.handle('graphql.introspect', async (input, ctx) => {
    const settings = await readSettings()
    const { merged } = await resolveVariables(input.envName, input.fileVariables)
    const headers: { key: string; value: string; enabled: boolean }[] = [
      { key: 'Content-Type', value: 'application/json', enabled: true },
      { key: 'Accept', value: 'application/json', enabled: true }
    ]
    for (const [k, v] of Object.entries(input.headers || {})) {
      if (k.toLowerCase() === 'content-type') continue
      headers.push({ key: k, value: v, enabled: true })
    }
    const exec = await executeHttpRequest(
      {
        id: 'gql-introspect',
        name: 'GraphQL Introspection',
        method: 'POST',
        url: input.url,
        headers,
        body: JSON.stringify({ query: INTROSPECTION_QUERY }),
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: merged,
        timeoutMs: settings.defaultTimeoutMs,
        followRedirects: settings.followRedirects,
        allowInsecureLocalhost: settings.allowInsecureLocalhost,
        signal: ctx.signal
      }
    )
    if (exec.response.error) throw new Error(exec.response.error)
    if (exec.response.status >= 400) {
      throw new Error(`Introspection failed: HTTP ${exec.response.status} ${exec.response.statusText}`)
    }
    const parsed = JSON.parse(exec.response.body) as {
      data?: {
        __schema?: {
          queryType?: { name?: string } | null
          mutationType?: { name?: string } | null
          types?: {
            kind: string
            name: string
            fields?: {
              name: string
              description?: string
              args?: { name: string; type?: { kind?: string; name?: string | null; ofType?: unknown } }[]
              type?: { kind?: string; name?: string | null; ofType?: unknown }
            }[] | null
          }[]
        }
      }
      errors?: { message?: string }[]
    }
    const schema = parsed?.data?.__schema
    if (!schema) {
      throw new Error(parsed?.errors?.[0]?.message || 'Endpoint did not return a GraphQL __schema payload.')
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
          (t.fields?.length || 0) > 0
      )
      .slice(0, 60)
      .map((t) => ({
        name: t.name,
        kind: t.kind,
        fields: (t.fields || []).slice(0, 20).map((f) => f.name)
      }))

    const summary: GraphqlSchemaSummary = {
      url: exec.resolvedUrl,
      queries: toFields(qName),
      mutations: toFields(mName),
      types: userTypes
    }
    return summary
  })

  orca.panels.handle('agent.buildBrief', async (input) => ({
    prompt: buildAgentBrief(input.goal, input.entry, input.extraInstruction)
  }))

  orca.panels.handle('agent.handoff', async (input) => {
    const prompt = buildAgentBrief(input.goal, input.entry, input.extraInstruction)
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
      try {
        await orca.host.call('notifications.show', {
          title: 'API Studio -> Agent',
          body: `Started ${settings.defaultAgent} (${input.goal}) for ${input.entry.method} ${input.entry.name}`
        })
      } catch {
        // ignore notification errors
      }
      return {
        launched: true,
        terminalId: res.terminalId,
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

  orca.events.on('workspace.changed', async () => {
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
    await orca.storage.set(STORAGE_HISTORY, [])
    return 'API Studio history cleared.'
  })

  await buildWorkspaceSnapshot()
}

export async function deactivate(): Promise<void> {
  activeStreams?.closeAll()
  activeStreams = null
  if (activeWebhook) {
    await activeWebhook.stop()
    activeWebhook = null
  }
}
