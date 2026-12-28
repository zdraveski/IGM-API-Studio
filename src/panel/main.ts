import '../protocol'
import { createCommandPalette, type CommandPaletteItem } from '../shared/command-palette'
import { tryFormatJson } from '../shared/diff'
import {
  classifyEnvTone,
  createEmptyStateGraphic,
  createEnvDot
} from '../shared/graphics'
import { openStudioGuideModal } from '../shared/guide-modal'
import {
  createBrandMark,
  createIcon,
  createTabLabel,
  formatShortcut,
  type IconName
} from '../shared/icons'
import { importAnyToHttpText, importOpenApiToMockRoutes } from '../shared/importers'
import {
  enableTablistKeyboard,
  renderHighlightedJson,
  syncTablistRoving
} from '../shared/json-highlight'
import { extractLlmDelta } from '../shared/llm-stream'
import {
  buildSampleProtoPayload,
  parseProtoSchema,
  SAMPLE_GRPC_PROTO
} from '../shared/proto-parser'
import {
  copyText,
  formatBytes,
  mountStudioStyles,
  showToast
} from '../shared/styles'
import type {
  AgentHandoffGoal,
  CookieEntry,
  DiscoveredRoute,
  EnvNetworkOverride,
  HistoryEntry,
  HttpMethod,
  ImportSourceKind,
  MockRouteRule,
  StreamMessage,
  StreamStatus,
  WebhookHit,
  WebhookServerStatus,
  WorkspaceSnapshot
} from '../shared/types'
import {
  confirmActionDialog,
  copyWithFeedback,
  createCheckboxHitbox,
  createIconButton,
  debounce,
  formatStatusBadge,
  humanizeAgent,
  humanizeGoal,
  nextUid,
  openAgentHandoffDialog,
  parseHeaderLines,
  plural,
  renderBootErrorCard,
  renderTruncationNotice,
  truncateCodePoints
} from '../shared/ui-components'
import {
  createCookiesViewState,
  refreshCookiesViewInPlace,
  renderCookiesView
} from './views/cookies-view'
import {
  applyGrpcStreamEvent,
  createGrpcStudioState,
  refreshGrpcFeedInPlace,
  renderGrpcStudio
} from './views/grpc-studio'
import {
  createHistoryViewState,
  refreshHistoryViewInPlace,
  renderHistoryView
} from './views/history-view'
import {
  createMcpStudioState,
  discoverMcpStudio,
  renderMcpStudio
} from './views/mcp-studio'
import {
  applyProxyHit,
  applyProxyStatus,
  createProxyViewState,
  refreshProxyTrafficInPlace,
  renderProxyView
} from './views/proxy-view'
import { createWorkspaceTreeState, renderWorkspaceTree } from './views/tree-view'

mountStudioStyles('API Studio')

type PanelTab = 'files' | 'history' | 'streams' | 'webhooks' | 'import'
type ServerSubTab = 'webhooks' | 'mocks' | 'proxy'

let activeTab: PanelTab = 'files'
let serverSubTab: ServerSubTab = 'mocks'
let workspace: WorkspaceSnapshot | null = null
let refreshingWorkspace = false
let pendingForceRefresh = false
let pendingRefreshFeedback = false
let discoveredRoutes: DiscoveredRoute[] = []
let scanningRoutes = false
let quickMethod: HttpMethod = 'GET'
let quickUrl = 'http://localhost:3000/health'
let quickSending = false
let quickAbort: AbortController | null = null
let lastQuickResult: HistoryEntry | null = null
let replayTargetUrl = 'http://localhost:3000'
let customEnvName = ''
let customEnvText = 'baseUrl=http://localhost:3000\nAPI_VERSION=v1'
let secretKeyDraft = ''
let secretValDraft = ''
let replyStatusDraft = ''
let replyCtDraft = ''
let replyBodyDraft = ''
let replyDraftDirty = false
let ignoreNextWebhookStatusRender = false
let cookies: CookieEntry[] = []
let history: HistoryEntry[] = []
const MAX_STREAM_CONNECTIONS = 20
let streamKind: 'ws' | 'sse' | 'mcp' | 'grpc' = 'ws'
let streamUrl = 'ws://localhost:3000'
let streamHeadersRaw = ''
let streamConnections: StreamStatus[] = []
let activeStreamId = ''
let streamConnecting = false
let streamConnectGen = 0
let pendingStreamMsgs: StreamMessage[] = []
let streamMessages: StreamMessage[] = []
let streamNewestFirst = true
let streamDraft = '{"type":"ping"}'
let wsSendBtnEl: HTMLButtonElement | null = null
let streamConnBtnEl: HTMLButtonElement | null = null
let streamKindSwitcherEl: HTMLDivElement | null = null
let pendingBodyRerender = false
let grpcFeedRafId: number | null = null
let grpcNeedsFullRender = false
let launchingSandbox = false
const mockRouteDebounceTimers = new Map<string, number>()

// Dismissible 5-Step Onboarding Checklist (persisted in localStorage, scoped per workspace root)
const ONBOARDING_STORAGE_KEY = 'api-studio:onboarding-v201'
const MAX_ONBOARDING_ROOTS = 30

interface OnboardingState {
  eligibleRoots?: Record<string, boolean>
  dismissed?: boolean
  sandboxLaunched?: boolean
  envInspected?: boolean
  streamOrProxyTried?: boolean
  guideOpened?: boolean
}

function normalizeWorkspaceRootKey(rootPath: string | null | undefined): string | null {
  if (!rootPath || !rootPath.trim()) return null
  const unified = rootPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!unified) return null
  return /^[A-Za-z]:/.test(unified) ? unified.toLowerCase() : unified
}

function loadOnboardingState(): OnboardingState {
  try {
    const raw = window.localStorage.getItem(ONBOARDING_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      const out: OnboardingState = {}
      if (obj.eligibleRoots && typeof obj.eligibleRoots === 'object' && !Array.isArray(obj.eligibleRoots)) {
        const cleanRoots: Record<string, boolean> = {}
        const entries = Object.entries(obj.eligibleRoots as Record<string, unknown>).slice(
          -MAX_ONBOARDING_ROOTS
        )
        for (const [k, v] of entries) {
          if (typeof v === 'boolean') cleanRoots[k] = v
        }
        out.eligibleRoots = cleanRoots
      }
      if (typeof obj.dismissed === 'boolean') out.dismissed = obj.dismissed
      if (typeof obj.sandboxLaunched === 'boolean') out.sandboxLaunched = obj.sandboxLaunched
      if (typeof obj.envInspected === 'boolean') out.envInspected = obj.envInspected
      if (typeof obj.streamOrProxyTried === 'boolean') {
        out.streamOrProxyTried = obj.streamOrProxyTried
      }
      if (typeof obj.guideOpened === 'boolean') out.guideOpened = obj.guideOpened
      return out
    }
  } catch {
    // ignore storage errors in restricted frames
  }
  return {}
}

let onboardingState: OnboardingState = loadOnboardingState()

function saveOnboardingState(): void {
  try {
    window.localStorage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(onboardingState))
  } catch {
    // ignore storage errors in restricted frames
  }
}

function updateOnboardingEligibility(): boolean {
  const rootKey = normalizeWorkspaceRootKey(workspace?.rootPath)
  if (!workspace || !rootKey) return false
  if (!onboardingState.eligibleRoots) onboardingState.eligibleRoots = {}
  const existing = onboardingState.eligibleRoots[rootKey]
  if (typeof existing === 'boolean') return existing
  const totalFiles =
    workspace.files.length +
    (workspace.graphqlFiles?.length ?? 0) +
    (workspace.protoFiles?.length ?? 0)
  const isEligible = totalFiles === 0
  onboardingState.eligibleRoots[rootKey] = isEligible
  const keys = Object.keys(onboardingState.eligibleRoots)
  if (keys.length > MAX_ONBOARDING_ROOTS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_ONBOARDING_ROOTS)) {
      delete onboardingState.eligibleRoots[oldKey]
    }
  }
  saveOnboardingState()
  return isEligible
}

function isCurrentWorkspaceOnboardingEligible(): boolean {
  const rootKey = normalizeWorkspaceRootKey(workspace?.rootPath)
  if (!rootKey) return false
  return onboardingState.eligibleRoots?.[rootKey] === true
}

function markOnboardingFlag(
  flag: 'sandboxLaunched' | 'envInspected' | 'streamOrProxyTried' | 'guideOpened'
): void {
  if (onboardingState[flag]) return
  onboardingState[flag] = true
  saveOnboardingState()
}

// WebSocket polish state: Subprotocols, Saved Message Presets, Auto-Reconnect
interface WsMessagePreset {
  id: string
  label: string
  payload: string
}
const WS_MAX_RECONNECT_ATTEMPTS = 5
let wsProtocolsRaw = ''
let wsAutoReconnect = false
let wsManualDisconnect = false
let wsReconnectAttempt = 0
let wsReconnectTimer: number | null = null
let wsPresets: WsMessagePreset[] = [
  { id: 'ws-preset-ping', label: 'ping', payload: '{"type":"ping"}' },
  {
    id: 'ws-preset-sub',
    label: 'subscribe',
    payload: '{"type":"subscribe","channel":"updates"}'
  }
]

// SSE polish state: event: type filter & Last-Event-ID resume
let sseEventFilter = ''
let sseLastEventId = ''
let sseLastEventIdInputEl: HTMLInputElement | null = null
let sseEventPillsEl: HTMLDivElement | null = null

// Live AI / LLM SSE stream reassembly state
const MAX_LLM_ASSEMBLED_CHARS = 200_000
let llmProvider = ''
let llmAssembled = ''
let llmTruncated = false
let llmChunkCount = 0
let llmStreamStartMs = 0
let llmFirstTokenMs = 0
let llmLastTokenMs = 0
let llmBoxEl: HTMLDivElement | null = null
let llmBadgeEl: HTMLSpanElement | null = null
let llmMetaEl: HTMLSpanElement | null = null
let llmPreEl: HTMLPreElement | null = null
let llmRafId: number | null = null
let streamClearBtnEl: HTMLButtonElement | null = null

// Modular Milestone B & C View States
const mcpState = createMcpStudioState()
const grpcState = createGrpcStudioState()
const proxyState = createProxyViewState()
const treeState = createWorkspaceTreeState()
const historyState = createHistoryViewState()
const cookiesState = createCookiesViewState()

// Fetch OpenAPI URL state
let openApiFetchUrl = ''
let openApiFetching = false
let openApiFetched: {
  url: string
  title: string
  version: string
  specText: string
  httpText: string
  endpointCount: number
  mockRoutes: MockRouteRule[]
} | null = null

let showAllMockRoutes = false
let webhookStatus: WebhookServerStatus = {
  running: false,
  port: null,
  url: null,
  replyStatus: 200,
  replyContentType: 'application/json',
  replyBody: '{\n  "ok": true\n}',
  mockRoutes: [],
  hits: []
}

const DEMO_MOCK_ROUTES: MockRouteRule[] = [
  {
    id: 'demo-health',
    enabled: true,
    method: 'GET',
    pathPattern: '/health',
    status: 200,
    delayMs: 15,
    contentType: 'application/json',
    body: JSON.stringify(
      {
        status: 'healthy',
        service: 'api-studio-demo',
        version: '2.0.2',
        checks: { database: 'ok', cache: 'ok' }
      },
      null,
      2
    )
  },
  {
    id: 'demo-create-item',
    enabled: true,
    method: 'POST',
    pathPattern: '/api/items',
    status: 201,
    delayMs: 25,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, id: 'itm_42', status: 'created' }, null, 2)
  },
  {
    id: 'demo-get-user',
    enabled: true,
    method: 'GET',
    pathPattern: '/api/users/:id',
    status: 200,
    delayMs: 20,
    contentType: 'application/json',
    body: JSON.stringify({ id: '{{params.id}}', name: 'Ada Lovelace', role: 'owner' }, null, 2)
  }
]

const SANDBOX_EXTRA_MOCK_ROUTES: MockRouteRule[] = [
  {
    id: 'sandbox-list-orders',
    enabled: true,
    method: 'GET',
    pathPattern: '/api/orders',
    status: 200,
    delayMs: 20,
    contentType: 'application/json',
    body: JSON.stringify(
      {
        total: 1,
        items: [
          {
            id: '42',
            status: 'pending',
            customerEmail: 'ada.lovelace@example.com',
            currency: 'USD',
            totalCents: 9800,
            items: [{ sku: 'ORCA-PRO-01', quantity: 2, unitPriceCents: 4900 }]
          }
        ]
      },
      null,
      2
    )
  },
  {
    id: 'sandbox-create-order',
    enabled: true,
    method: 'POST',
    pathPattern: '/api/orders',
    status: 201,
    delayMs: 25,
    contentType: 'application/json',
    body: JSON.stringify(
      {
        id: '42',
        status: 'pending',
        customerEmail: 'ada.lovelace@example.com',
        currency: 'USD',
        totalCents: 9800
      },
      null,
      2
    )
  },
  {
    id: 'sandbox-get-order',
    enabled: true,
    method: 'GET',
    pathPattern: '/api/orders/:id',
    status: 200,
    delayMs: 18,
    contentType: 'application/json',
    body: JSON.stringify(
      {
        id: '{{params.id}}',
        status: 'pending',
        customerEmail: 'ada.lovelace@example.com',
        currency: 'USD',
        totalCents: 9800
      },
      null,
      2
    )
  },
  {
    id: 'sandbox-confirm-order',
    enabled: true,
    method: 'PATCH',
    pathPattern: '/api/orders/:id',
    status: 200,
    delayMs: 18,
    contentType: 'application/json',
    body: JSON.stringify(
      {
        id: '{{params.id}}',
        status: 'confirmed',
        customerEmail: 'ada.lovelace@example.com',
        currency: 'USD',
        totalCents: 9800
      },
      null,
      2
    )
  },
  {
    id: 'sandbox-cancel-order',
    enabled: true,
    method: 'DELETE',
    pathPattern: '/api/orders/:id',
    status: 200,
    delayMs: 18,
    contentType: 'application/json',
    body: JSON.stringify({ id: '{{params.id}}', status: 'cancelled' }, null, 2)
  },
  {
    id: 'sandbox-graphql',
    enabled: true,
    method: 'POST',
    pathPattern: '/graphql',
    status: 200,
    delayMs: 20,
    contentType: 'application/json',
    body: JSON.stringify(
      {
        data: {
          order: {
            id: '42',
            status: 'confirmed',
            customerEmail: 'ada.lovelace@example.com',
            currency: 'USD',
            totalCents: 9800,
            items: [{ sku: 'ORCA-PRO-01', quantity: 2, unitPriceCents: 4900 }]
          }
        }
      },
      null,
      2
    )
  }
]

const SANDBOX_ORDERS_HTTP = `# API Studio Sandbox — Acme Orders API
# Env: demo is preconfigured with {{baseUrl}} pointing to your local Mock Server.

# @auth-default bearer {{API_TOKEN}}

### Health check
# @expect status 200
# @expect json $.status == healthy
# @auth none
GET {{baseUrl}}/health
Accept: application/json

### List orders
# @expect status 200
# @expect time < 2000
# @retry 2 250ms
GET {{baseUrl}}/api/orders?status=pending&limit=10
Accept: application/json

### Create order
# @expect status 201
# @expect json $.id exists
# @set orderId = $.id
POST {{baseUrl}}/api/orders
Accept: application/json
Content-Type: application/json
Idempotency-Key: {{$uuid}}

{
  "requestId": "{{$uuid}}",
  "customerEmail": "ada.lovelace@example.com",
  "currency": "USD",
  "items": [
    {
      "sku": "ORCA-PRO-01",
      "quantity": 2,
      "unitPriceCents": 4900
    }
  ],
  "createdAt": "{{$isoTimestamp}}"
}

### Get order by ID
# @path id = 42
# @expect status 200
# @expect json $.id == 42
GET {{baseUrl}}/api/orders/:id
Accept: application/json

### Confirm created order
# @path id = {{orderId}}
# @expect status 200
# @expect json $.status == confirmed
PATCH {{baseUrl}}/api/orders/:id
Accept: application/json
Content-Type: application/json

{
  "status": "confirmed",
  "updatedAt": "{{$isoTimestamp}}"
}

### Cancel order
# @path id = {{orderId}}
# @expect status 200
# @expect json $.status == cancelled
DELETE {{baseUrl}}/api/orders/:id
Accept: application/json
`

const SANDBOX_ORDERS_GRAPHQL = `# @endpoint {{baseUrl}}/graphql
# @auth bearer {{API_TOKEN}}
# @header X-Client: api-studio-sandbox
# @variables {"id":"42","input":{"customerEmail":"ada.lovelace@example.com","currency":"USD","items":[{"sku":"ORCA-PRO-01","quantity":2,"unitPriceCents":4900}]}}

query GetOrder($id: ID!) {
  order(id: $id) {
    id
    status
    customerEmail
    currency
    totalCents
    items {
      sku
      quantity
      unitPriceCents
    }
  }
}

mutation CreateOrder($input: CreateOrderInput!) {
  createOrder(input: $input) {
    id
    status
    totalCents
  }
}

subscription OrderUpdated($id: ID!) {
  orderUpdated(id: $id) {
    id
    status
  }
}
`

const SANDBOX_ORDERS_PROTO = `syntax = "proto3";

package acme.orders.v1;

service OrderService {
  rpc GetOrder (GetOrderRequest) returns (Order);
  rpc ListOrders (ListOrdersRequest) returns (stream Order);
  rpc UploadOrders (stream CreateOrderRequest) returns (UploadOrdersSummary);
  rpc WatchOrderStream (stream WatchOrderCommand) returns (stream WatchOrderEvent);
}

enum OrderStatus {
  ORDER_STATUS_UNSPECIFIED = 0;
  ORDER_STATUS_PENDING = 1;
  ORDER_STATUS_CONFIRMED = 2;
  ORDER_STATUS_CANCELLED = 3;
}

message OrderItem {
  string sku = 1;
  int32 quantity = 2;
  int64 unit_price_cents = 3;
}

message Order {
  string id = 1;
  OrderStatus status = 2;
  string customer_email = 3;
  string currency = 4;
  int64 total_cents = 5;
  repeated OrderItem items = 6;
}

message GetOrderRequest {
  string id = 1;
}

message ListOrdersRequest {
  OrderStatus status = 1;
  int32 limit = 2;
}

message CreateOrderRequest {
  string request_id = 1;
  string customer_email = 2;
  string currency = 3;
  repeated OrderItem items = 4;
}

message UploadOrdersSummary {
  int32 accepted_count = 1;
  int64 total_cents = 2;
  repeated string order_ids = 3;
}

message WatchOrderCommand {
  string order_id = 1;
  string action = 2;
}

message WatchOrderEvent {
  string order_id = 1;
  OrderStatus status = 2;
  string detail = 3;
}
`

const SANDBOX_OPENAPI_YAML = `openapi: "3.1.0"
info:
  title: Acme Orders API
  version: "2.0.1"
paths:
  /health:
    get:
      summary: Health check
      responses:
        "200":
          description: Healthy
  /api/orders:
    get:
      summary: List orders
      responses:
        "200":
          description: Orders list
    post:
      summary: Create order
      responses:
        "201":
          description: Created order
  /api/orders/{id}:
    get:
      summary: Get order by ID
      responses:
        "200":
          description: Order detail
    patch:
      summary: Confirm order
      responses:
        "200":
          description: Confirmed order
    delete:
      summary: Cancel order
      responses:
        "200":
          description: Cancelled order
`

async function startDemoMock(): Promise<void> {
  try {
    if (webhookStatus.mockRoutes.length === 0) {
      try {
        webhookStatus = await orca.plugin.request('webhook.status', undefined)
      } catch {
        // keep current status snapshot
      }
    }
    const mergedRoutes =
      webhookStatus.mockRoutes.length > 0 ? webhookStatus.mockRoutes : DEMO_MOCK_ROUTES
    webhookStatus = await orca.plugin.request('mock.setRoutes', { routes: mergedRoutes })
    if (!webhookStatus.running) {
      webhookStatus = await orca.plugin.request('webhook.start', {})
    }
    if (webhookStatus.url) {
      const existingDemoVars = workspace?.customEnvs?.demo || {}
      await orca.plugin.request('env.saveCustom', {
        name: 'demo',
        variables: { ...existingDemoVars, baseUrl: webhookStatus.url }
      })
      await orca.plugin.request('env.select', { name: 'demo' })
      quickUrl = `${webhookStatus.url}/health`
      await refreshWorkspace(true)
      showToast(`Demo Mock live at ${webhookStatus.url} — Env: demo selected`, 'ok')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Could not start Demo Mock', 'err')
  } finally {
    renderHeader()
    renderTabs()
    renderBody()
  }
}

async function createNewStarterHttpFile(): Promise<void> {
  try {
    const starter = `# API Studio\n@baseUrl = http://localhost:3000\n\n### Health Check\n# @expect status 200\nGET {{baseUrl}}/health\nAccept: application/json\n`
    const res = await orca.plugin.request('workspace.createHttpFile', {
      fileName: 'api-requests.http',
      content: starter,
      open: true,
      overwrite: false
    })
    showToast(`Created ${res.relativePath}`, 'ok')
    await refreshWorkspace(true)
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Could not create file', 'err')
  }
}

async function launchFullSandbox(): Promise<void> {
  if (launchingSandbox) return
  launchingSandbox = true
  try {
    await startDemoMock()
    const existingIds = new Set(webhookStatus.mockRoutes.map((r) => r.id))
    const existingMethodPaths = new Set(
      webhookStatus.mockRoutes.map(
        (r) => `${r.method.toUpperCase()} ${r.pathPattern.trim()}`
      )
    )
    const missingSandboxRoutes = [...DEMO_MOCK_ROUTES, ...SANDBOX_EXTRA_MOCK_ROUTES].filter((r) => {
      const mpKey = `${r.method.toUpperCase()} ${r.pathPattern.trim()}`
      if (existingIds.has(r.id) || existingMethodPaths.has(mpKey)) return false
      existingIds.add(r.id)
      existingMethodPaths.add(mpKey)
      return true
    })
    if (missingSandboxRoutes.length > 0) {
      try {
        webhookStatus = await orca.plugin.request('mock.setRoutes', {
          routes: [...webhookStatus.mockRoutes, ...missingSandboxRoutes]
        })
      } catch {
        // non-fatal: base Demo Mock routes are already running
      }
    }

    if (
      !grpcState.activeStreamId &&
      !grpcState.openingStream &&
      (grpcState.protoText === SAMPLE_GRPC_PROTO || !grpcState.protoText.trim())
    ) {
      try {
        const parsed = parseProtoSchema(SANDBOX_ORDERS_PROTO)
        grpcState.protoText = SANDBOX_ORDERS_PROTO
        grpcState.lastParsedProto = SANDBOX_ORDERS_PROTO
        grpcState.schema = parsed
        const firstSvc = parsed.services[0]
        const firstMethod = firstSvc?.methods[0]
        grpcState.selectedServiceName = firstSvc?.fullName || ''
        grpcState.selectedMethodName = firstMethod?.name || ''
        grpcState.payloadJson = firstMethod
          ? JSON.stringify(buildSampleProtoPayload(parsed, firstMethod.inputType), null, 2)
          : '{}'
      } catch {
        // ignore schema preload errors
      }
    }

    if (workspace?.rootPath) {
      const hasHttp = workspace.files.some((f) => f.relativePath === 'sandbox/orders.http')
      const hasGql = (workspace.graphqlFiles || []).some(
        (f) => f.relativePath === 'sandbox/orders.graphql'
      )
      const hasProto = (workspace.protoFiles || []).some(
        (f) => f.relativePath === 'sandbox/orders.proto'
      )

      if (!hasGql) {
        try {
          await orca.plugin.request('workspace.createHttpFile', {
            fileName: 'sandbox/orders.graphql',
            content: SANDBOX_ORDERS_GRAPHQL,
            open: false,
            overwrite: false
          })
        } catch {
          // continue writing other starter files
        }
      }
      if (!hasHttp) {
        try {
          await orca.plugin.request('workspace.createHttpFile', {
            fileName: 'sandbox/openapi.yaml',
            content: SANDBOX_OPENAPI_YAML,
            open: false,
            overwrite: false
          })
        } catch {
          // continue writing other starter files
        }
      }
      if (!hasProto) {
        try {
          await orca.plugin.request('workspace.createHttpFile', {
            fileName: 'sandbox/orders.proto',
            content: SANDBOX_ORDERS_PROTO,
            open: false,
            overwrite: false
          })
        } catch {
          // continue writing other starter files
        }
      }
      if (!hasHttp) {
        try {
          await orca.plugin.request('workspace.createHttpFile', {
            fileName: 'sandbox/orders.http',
            content: SANDBOX_ORDERS_HTTP,
            open: true,
            overwrite: false
          })
        } catch {
          // fallback below still fires health check
        }
      } else {
        try {
          await orca.plugin.request('workspace.openFile', {
            relativePath: 'sandbox/orders.http'
          })
        } catch {
          // ignore open error
        }
      }
      await refreshWorkspace(true)
    }

    markOnboardingFlag('sandboxLaunched')
    activeTab = 'files'
    renderHeader()
    renderTabs()
    renderBody()

    if (webhookStatus.url) {
      const healthUrl = `${webhookStatus.url}/health`
      quickMethod = 'GET'
      quickUrl = healthUrl
      await runQuickRequest('GET', healthUrl, {
        name: 'Sandbox Health Check',
        envName: 'demo'
      })
    }
  } finally {
    launchingSandbox = false
    renderHeader()
    renderTabs()
    if (activeTab === 'files') renderBody()
  }
}

function handleGuideJump(
  target: 'http' | 'graphql' | 'grpc' | 'mcp' | 'proxy' | 'matrix'
): void {
  if (target === 'grpc') {
    activeTab = 'streams'
    streamKind = 'grpc'
    markOnboardingFlag('streamOrProxyTried')
  } else if (target === 'mcp') {
    activeTab = 'streams'
    streamKind = 'mcp'
    markOnboardingFlag('streamOrProxyTried')
  } else if (target === 'proxy') {
    activeTab = 'webhooks'
    serverSubTab = 'proxy'
    markOnboardingFlag('streamOrProxyTried')
  } else if (target === 'matrix') {
    activeTab = 'import'
    openEnvSections.add('active-env')
    markOnboardingFlag('envInspected')
  } else if (target === 'graphql') {
    const firstGql = workspace?.graphqlFiles?.[0]
    if (firstGql) {
      void orca.plugin.request('workspace.openFile', { relativePath: firstGql.relativePath })
    }
    activeTab = 'files'
  } else {
    activeTab = 'files'
  }
  renderHeader()
  renderTabs()
  renderBody()
}

function openPanelGuide(): void {
  markOnboardingFlag('guideOpened')
  openStudioGuideModal({
    context: 'panel',
    version: '2.0.2',
    onLaunchSandbox: () => launchFullSandbox(),
    onJumpToView: handleGuideJump
  })
  if (activeTab === 'files') renderBody()
}
let selectedWebhookId = ''
let importKind: ImportSourceKind = 'curl'
let importInput = ''
let importFileName = 'requests/imported.http'
let importPreview = ''
const openEnvSections = new Set<string>(['import', 'openapi-url', 'secrets', 'active-env'])

let streamLogBoxEl: HTMLDivElement | null = null
let streamStatusLabelEl: HTMLSpanElement | null = null
let webhookHitsContainerEl: HTMLDivElement | null = null
let quickUrlInputEl: HTMLInputElement | null = null

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'accept-encoding',
  'proxy-connection',
  'te',
  'trailer'
])

const shell = document.createElement('div')
shell.className = 'pn-shell'
document.body.append(shell)

const head = document.createElement('header')
head.className = 'pn-head'

const tabBar = document.createElement('div')
tabBar.className = 'tablist'
tabBar.setAttribute('role', 'tablist')
tabBar.setAttribute('aria-label', 'API Studio sections')

const mainEl = document.createElement('main')
mainEl.className = 'pn-body scroll'
mainEl.setAttribute('aria-label', 'API Studio panel content')

const body = document.createElement('div')
body.id = 'pn-tabpanel'
body.className = 'pn-tabpanel'
body.setAttribute('role', 'tabpanel')
body.setAttribute('aria-labelledby', 'pn-tab-files')
mainEl.append(body)

shell.append(head, tabBar, mainEl)

async function openProtoInGrpcStudio(relativePath: string): Promise<void> {
  cancelWsReconnect()
  streamConnectGen += 1
  streamConnecting = false
  activeTab = 'streams'
  streamKind = 'grpc'
  if (grpcState.activeStreamId || grpcState.openingStream) {
    renderTabs()
    renderBody()
    showToast('Close the active gRPC stream before loading a different .proto schema.', 'warn')
    return
  }
  const myGen = ++grpcState.schemaLoadGen
  grpcState.schemaSource = 'workspace'
  grpcState.selectedWorkspaceProto = relativePath
  grpcState.loadingSchema = true
  renderTabs()
  renderBody()
  try {
    const loaded = await orca.plugin.request('grpc.loadWorkspaceProto', { relativePath })
    if (myGen !== grpcState.schemaLoadGen) return
    grpcState.loadedProtoInfo = loaded
    grpcState.protoText = loaded.protoText
    grpcState.lastParsedProto = loaded.protoText
    grpcState.schema = loaded.schema
    const firstSvc = loaded.schema.services[0]
    const firstMethod = firstSvc?.methods[0]
    grpcState.selectedServiceName = firstSvc?.fullName || ''
    grpcState.selectedMethodName = firstMethod?.name || ''
    grpcState.payloadJson = firstMethod
      ? JSON.stringify(buildSampleProtoPayload(loaded.schema, firstMethod.inputType), null, 2)
      : '{}'
    showToast(`Loaded ${loaded.relativePath} in gRPC Studio`, 'ok')
  } catch (err) {
    if (myGen !== grpcState.schemaLoadGen) return
    showToast(err instanceof Error ? err.message : 'Failed to load .proto in gRPC Studio', 'err')
  } finally {
    if (myGen === grpcState.schemaLoadGen) {
      grpcState.loadingSchema = false
      if (activeTab === 'streams' && streamKind === 'grpc') renderBody()
    }
  }
}

async function replayHistoryEntry(cur: HistoryEntry): Promise<void> {
  if (cur.sourceFile !== undefined && cur.requestIndex !== undefined) {
    try {
      const res = await orca.plugin.request(
        'http.sendFromFile',
        {
          relativePath: cur.sourceFile,
          requestIndex: cur.requestIndex,
          ...(cur.envName ? { envName: cur.envName } : {})
        },
        { timeoutMs: 120_000 }
      )
      historyState.selectedId = res.entry.id
      await refreshHistory()
      renderTabs()
      renderBody()
      const info = formatStatusBadge(res.response)
      showToast(`${info.label} · ${res.response.timing.totalMs} ms`, res.response.ok ? 'ok' : 'err')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Replay failed', 'err')
    }
    return
  }

  const targetUrl = cur.resolvedUrl || cur.url
  const hasRedacted =
    targetUrl.includes('[REDACTED]') ||
    (cur.requestBody || '').includes('[REDACTED]') ||
    Object.values(cur.requestHeaders || {}).some((v) => v.includes('[REDACTED]'))
  const isTruncated = /\.\.\.\s*\[truncated \d+ chars\]$/.test(cur.requestBody || '')
  if (isTruncated) {
    showToast('Original body was truncated in history; re-run from the .http editor instead.', 'warn')
    return
  }
  if (hasRedacted) {
    const ok = await confirmActionDialog({
      title: 'Replay without redacted secrets?',
      message:
        'Sensitive headers or fields were redacted when this run was saved. Replaying from History will omit those redacted values. Re-run from the .http file if authentication is required.',
      confirmLabel: 'Replay Anyway'
    })
    if (!ok) return
  }
  const safeHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(cur.requestHeaders || {})) {
    if (!v.includes('[REDACTED]')) safeHeaders[k] = v
  }
  void runQuickRequest(cur.method as HttpMethod, targetUrl, {
    name: cur.name,
    body: cur.requestBody || '',
    headers: safeHeaders,
    envName: cur.envName,
    switchToHistory: true
  })
}

function buildPanelCommandItems(): CommandPaletteItem[] {
  const items: CommandPaletteItem[] = [
    {
      id: 'act-guide',
      group: 'Help & Sandbox',
      label: 'Open API Studio Guide',
      icon: 'bookOpen',
      shortcut: 'Mod+?',
      keywords: ['help', 'docs', 'directives', 'shortcuts', 'quickstart', 'guide'],
      run: () => openPanelGuide()
    },
    {
      id: 'act-sandbox',
      group: 'Help & Sandbox',
      label: 'Launch Interactive Sandbox',
      icon: 'rocket',
      badge: 'Demo',
      badgeClass: 'st-2xx',
      keywords: ['demo', 'mock', 'starter', 'orders', 'quickstart', 'sandbox'],
      run: () => void launchFullSandbox()
    },
    {
      id: 'nav-files',
      group: 'Navigation',
      label: 'Files & Workspace Tree',
      icon: 'folder',
      keywords: ['tree', 'collections', 'http', 'graphql', 'proto'],
      run: () => {
        activeTab = 'files'
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'nav-history',
      group: 'Navigation',
      label: 'History Pro (Filter, Pin, Diff)',
      icon: 'clock',
      keywords: ['runs', 'pinned', 'diff'],
      run: () => {
        activeTab = 'history'
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'nav-streams',
      group: 'Navigation',
      label: 'Streams, MCP & gRPC Studio',
      icon: 'radio',
      keywords: ['ws', 'websocket', 'sse', 'mcp', 'grpc'],
      run: () => {
        activeTab = 'streams'
        markOnboardingFlag('streamOrProxyTried')
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'nav-mcp',
      group: 'Navigation',
      label: 'MCP Form Studio',
      icon: 'mcp',
      keywords: ['mcp', 'tools', 'resources', 'prompts', 'json-rpc'],
      run: () => {
        activeTab = 'streams'
        streamKind = 'mcp'
        markOnboardingFlag('streamOrProxyTried')
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'nav-grpc',
      group: 'Navigation',
      label: 'gRPC HTTP/2 Studio',
      icon: 'grpc',
      keywords: ['grpc', 'proto', 'protobuf', 'reflect'],
      run: () => {
        activeTab = 'streams'
        streamKind = 'grpc'
        markOnboardingFlag('streamOrProxyTried')
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'nav-proxy',
      group: 'Navigation',
      label: 'Local Recording Proxy',
      icon: 'proxy',
      badge: proxyState.status.running ? `:${proxyState.status.port}` : 'Off',
      badgeClass: proxyState.status.running ? 'st-2xx' : 'm-HEAD',
      keywords: ['capture', 'http_proxy', 'record'],
      run: () => {
        activeTab = 'webhooks'
        serverSubTab = 'proxy'
        markOnboardingFlag('streamOrProxyTried')
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'nav-openapi-url',
      group: 'Navigation',
      label: 'Fetch OpenAPI URL (Create .http / 1-Click Mock)',
      icon: 'globe',
      keywords: ['swagger', 'spec', 'sync', 'import'],
      run: () => {
        activeTab = 'import'
        openEnvSections.add('openapi-url')
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'nav-cookies',
      group: 'Navigation',
      label: 'Cookie Jar Manager',
      icon: 'cookie',
      keywords: ['cookies', 'session', 'domain'],
      run: () => {
        activeTab = 'import'
        openEnvSections.add('cookies')
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'act-toggle-proxy',
      group: 'Local Servers',
      label: proxyState.status.running ? 'Stop Local Recording Proxy' : 'Start Local Recording Proxy',
      icon: 'proxy',
      run: async () => {
        const next = proxyState.status.running
          ? await orca.plugin.request('proxy.stop', undefined)
          : await orca.plugin.request('proxy.start', {})
        applyProxyStatus(proxyState, next)
        renderHeader()
        renderTabs()
        if (activeTab === 'webhooks' && serverSubTab === 'proxy') renderBody()
        showToast(next.running ? `Recording proxy on 127.0.0.1:${next.port}` : 'Recording proxy stopped', 'ok')
      }
    },
    {
      id: 'act-toggle-mock',
      group: 'Local Servers',
      label: webhookStatus.running ? 'Stop Mock & Webhook Server' : 'Start Mock & Webhook Server',
      icon: 'server',
      run: async () => {
        webhookStatus = webhookStatus.running
          ? await orca.plugin.request('webhook.stop', undefined)
          : await orca.plugin.request('webhook.start', {})
        renderHeader()
        renderTabs()
        if (activeTab === 'webhooks') renderBody()
        showToast(webhookStatus.url ? `Mock server listening at ${webhookStatus.url}` : 'Mock server stopped', 'ok')
      }
    },
    {
      id: 'act-refresh',
      group: 'Actions',
      label: 'Refresh Workspace Files & Environments',
      icon: 'refresh',
      run: () => void refreshWorkspace(true, true)
    }
  ]

  for (const env of workspace?.environments || []) {
    const isActive = env.name === workspace?.activeEnv
    items.push({
      id: `env:${env.name}`,
      group: 'Environments',
      label: `Switch Environment: ${env.name}`,
      tone: classifyEnvTone(env.name),
      badge: isActive ? 'Active' : env.source,
      badgeClass: isActive ? 'st-2xx' : 'm-HEAD',
      keywords: ['env', 'profile', env.name],
      run: async () => {
        await orca.plugin.request('env.select', { name: env.name })
        markOnboardingFlag('envInspected')
        await refreshWorkspace(true)
        showToast(`Switched environment to ${env.name}`, 'ok')
      }
    })
  }

  for (const file of workspace?.files || []) {
    file.requests.forEach((req, idx) => {
      items.push({
        id: `req:${file.relativePath}#${idx}`,
        group: 'HTTP Requests',
        label: req.name || req.url,
        hint: file.name,
        icon: 'http',
        badge: req.method,
        badgeClass: `m-${req.method}`,
        keywords: [file.relativePath, req.url, req.method],
        run: async () => {
          const res = await orca.plugin.request('workspace.openRequest', {
            relativePath: file.relativePath,
            requestIndex: idx
          })
          if (!res.opened) showToast('Could not open request in editor.', 'warn')
        }
      })
    })
  }

  for (const gFile of workspace?.graphqlFiles || []) {
    items.push({
      id: `gql:${gFile.relativePath}`,
      group: 'GraphQL',
      label: gFile.relativePath,
      icon: 'graphql',
      badge: 'GQL',
      badgeClass: 'm-PATCH',
      keywords: (gFile.operations || []).map((o) => o.name),
      run: async () => {
        const res = await orca.plugin.request('workspace.openFile', {
          relativePath: gFile.relativePath
        })
        if (!res.opened) showToast('Could not open GraphQL file in editor.', 'warn')
      }
    })
  }

  for (const pFile of workspace?.protoFiles || []) {
    items.push({
      id: `proto:${pFile.relativePath}`,
      group: 'Protobuf (.proto)',
      label: pFile.relativePath,
      badge: 'gRPC',
      badgeClass: 'm-PUT',
      icon: 'grpc',
      run: () => void openProtoInGrpcStudio(pFile.relativePath)
    })
  }

  return items
}

const panelCommandPalette = createCommandPalette(() => buildPanelCommandItems(), {
  placeholder: 'Jump to request, environment, proxy, or action…',
  ariaLabel: 'API Studio command palette'
})

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    if (panelCommandPalette.isOpen()) panelCommandPalette.close()
    else panelCommandPalette.open()
  } else if (
    (e.ctrlKey || e.metaKey) &&
    !e.altKey &&
    (e.key === '?' || (e.shiftKey && e.key === '/'))
  ) {
    const openGuide = document.querySelector<HTMLDialogElement>('dialog.guide-dialog[open]')
    if (openGuide) {
      e.preventDefault()
      openGuide.close('toggle')
      return
    }
    if (document.querySelector('dialog[open]')) return
    e.preventDefault()
    openPanelGuide()
  }
})

async function refreshWorkspace(force = false, showFeedback = false): Promise<void> {
  if (refreshingWorkspace) {
    if (force) pendingForceRefresh = true
    if (showFeedback) pendingRefreshFeedback = true
    return
  }
  refreshingWorkspace = true
  renderHeader()
  try {
    workspace = await orca.plugin.request('workspace.snapshot', { refresh: force })
    if (showFeedback) {
      showToast(
        `Refreshed: ${plural(workspace.files.length, '.http file')}, env ${workspace.activeEnv}`,
        'ok'
      )
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to load workspace', 'err')
  } finally {
    refreshingWorkspace = false
    renderHeader()
    renderTabs()
    if (activeTab === 'files' || activeTab === 'import') renderBody()
    if (pendingForceRefresh) {
      const nextFeedback = pendingRefreshFeedback
      pendingForceRefresh = false
      pendingRefreshFeedback = false
      void refreshWorkspace(true, nextFeedback)
    }
  }
}

async function refreshHistory(): Promise<void> {
  try {
    const res = await orca.plugin.request('history.list', {})
    history = res.entries
    if (!historyState.selectedId && history[0]) historyState.selectedId = history[0].id
    renderTabs()
    if (activeTab === 'history') {
      if (isEditingPanelInput()) {
        if (!refreshHistoryViewInPlace(history)) pendingBodyRerender = true
      } else {
        renderBody()
      }
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to refresh history', 'warn')
  }
}

async function launchAgentDirect(goal: AgentHandoffGoal, entry: HistoryEntry): Promise<void> {
  try {
    const res = await orca.plugin.request('agent.handoff', { goal, entry })
    if (res.launched) {
      showToast(
        `Started ${humanizeAgent(res.agent)} (${humanizeGoal(goal)}) with secrets redacted.`,
        'ok'
      )
    } else {
      await copyText(res.prompt)
      showToast(res.error || 'Redacted Agent brief copied', 'warn')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Agent handoff failed', 'err')
  }
}

function stageAgentHandoff(goal: AgentHandoffGoal, entry: HistoryEntry): void {
  void openAgentHandoffDialog({
    initialGoal: goal,
    entry,
    buildBrief: async (g) => {
      const { prompt } = await orca.plugin.request('agent.buildBrief', { goal: g, entry })
      return prompt
    },
    launchAgent: async (g) => {
      await launchAgentDirect(g, entry)
    }
  })
}

function renderInlineResultStrip(entry: HistoryEntry, onDismiss: () => void): HTMLDivElement {
  const strip = document.createElement('div')
  strip.className = 'inline-result'
  strip.setAttribute('aria-live', 'polite')

  const top = document.createElement('div')
  top.className = 'row wrap'
  const stInfo = formatStatusBadge(entry.response)
  const stB = document.createElement('span')
  stB.className = `badge ${stInfo.className}`
  stB.textContent = stInfo.label

  const meta = document.createElement('span')
  meta.className = 'mono muted grow'
  meta.textContent = `${entry.response.timing.totalMs} ms · ${formatBytes(entry.response.sizeBytes)}`

  const viewBtn = document.createElement('button')
  viewBtn.type = 'button'
  viewBtn.className = 'sm ghost'
  viewBtn.textContent = 'View in History'
  viewBtn.addEventListener('click', () => {
    historyState.selectedId = entry.id
    activeTab = 'history'
    renderTabs()
    renderBody()
  })

  top.append(stB, meta)
  if (entry.response.body) {
    const copyResBtn = document.createElement('button')
    copyResBtn.type = 'button'
    copyResBtn.className = 'sm ghost'
    copyResBtn.title = 'Copy response body'
    copyResBtn.append(createIcon('copy', 12))
    const cpTxt = document.createElement('span')
    cpTxt.textContent = 'Copy'
    copyResBtn.append(cpTxt)
    copyResBtn.addEventListener('click', () => {
      void copyWithFeedback(copyResBtn, entry.response.body, 'Response body copied')
    })
    top.append(copyResBtn)
  }

  const closeBtn = createIconButton({
    icon: 'close',
    label: 'Dismiss inline response',
    onClick: onDismiss
  })
  top.append(viewBtn, closeBtn)
  strip.append(top)

  if (entry.response.error) {
    const errEl = document.createElement('div')
    errEl.className = 'field-error'
    errEl.textContent = entry.response.errorHint || entry.response.error
    strip.append(errEl)
  } else if (entry.response.body) {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '110px'
    const formatted = tryFormatJson(entry.response.body).formatted
    const snippet = formatted.length > 600 ? `${formatted.slice(0, 600)}\n…` : formatted
    renderHighlightedJson(pre, snippet)
    strip.append(pre)
  }

  return strip
}

function getLiveServices(): Array<{
  id: string
  label: string
  title: string
  onJump: () => void
}> {
  const active: Array<{ id: string; label: string; title: string; onJump: () => void }> = []
  if (proxyState.status.running && proxyState.status.port !== null) {
    active.push({
      id: 'proxy',
      label: `Proxy :${proxyState.status.port}`,
      title: `Recording Proxy listening at ${proxyState.status.url || `http://127.0.0.1:${proxyState.status.port}`}`,
      onJump: () => {
        activeTab = 'webhooks'
        serverSubTab = 'proxy'
        renderTabs()
        renderBody()
      }
    })
  }
  if (webhookStatus.running && webhookStatus.port !== null) {
    active.push({
      id: 'mock',
      label: `Mock :${webhookStatus.port}`,
      title: `Mock & Webhook Server listening at ${webhookStatus.url || `http://127.0.0.1:${webhookStatus.port}`}`,
      onJump: () => {
        activeTab = 'webhooks'
        serverSubTab = 'mocks'
        renderTabs()
        renderBody()
      }
    })
  }
  const hasWsLive = streamConnections.some(
    (c) => c.kind === 'ws' && (c.state === 'open' || c.state === 'connecting')
  )
  if (hasWsLive) {
    active.push({
      id: 'ws',
      label: 'WS Live',
      title: 'Jump to live WebSocket stream',
      onJump: () => {
        activeTab = 'streams'
        streamKind = 'ws'
        renderTabs()
        renderBody()
      }
    })
  }
  const hasSseLive = streamConnections.some(
    (c) => c.kind === 'sse' && (c.state === 'open' || c.state === 'connecting')
  )
  if (hasSseLive) {
    active.push({
      id: 'sse',
      label: 'SSE Live',
      title: 'Jump to live SSE / AI stream',
      onJump: () => {
        activeTab = 'streams'
        streamKind = 'sse'
        renderTabs()
        renderBody()
      }
    })
  }
  if (grpcState.activeStreamId) {
    active.push({
      id: 'grpc',
      label: 'gRPC Open',
      title: 'Jump to open gRPC stream',
      onJump: () => {
        activeTab = 'streams'
        streamKind = 'grpc'
        renderTabs()
        renderBody()
      }
    })
  }
  return active
}

let pendingHeaderRerender = false
let pendingWebhookHitsRerender = false
let pointerDownActive = false

function isEditingHeaderInput(): boolean {
  const el = document.activeElement
  if (!el || !head.contains(el)) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
}

function flushDeferredPanelRerenders(): void {
  if (pointerDownActive || document.querySelector('dialog[open]')) return
  if (pendingHeaderRerender && !isEditingHeaderInput()) {
    pendingHeaderRerender = false
    renderHeader()
  }
  if (pendingBodyRerender && !isEditingPanelInput()) {
    pendingBodyRerender = false
    pendingWebhookHitsRerender = false
    renderBody()
  } else if (pendingWebhookHitsRerender && !isEditingWebhookHitsInput()) {
    pendingWebhookHitsRerender = false
    if (activeTab === 'webhooks' && serverSubTab === 'webhooks') renderWebhookHitsSection()
  }
}

function scheduleDeferredPanelFlush(): void {
  window.setTimeout(flushDeferredPanelRerenders, 0)
}

window.addEventListener(
  'pointerdown',
  () => {
    pointerDownActive = true
  },
  true
)
const releasePanelPointer = (): void => {
  if (!pointerDownActive) return
  window.setTimeout(() => {
    pointerDownActive = false
    flushDeferredPanelRerenders()
  }, 0)
}
window.addEventListener('pointerup', releasePanelPointer, true)
window.addEventListener('pointercancel', releasePanelPointer, true)
window.addEventListener('focusin', scheduleDeferredPanelFlush, true)
head.addEventListener('focusout', scheduleDeferredPanelFlush)

function renderHeader(force = false): void {
  if (!force && isEditingHeaderInput()) {
    pendingHeaderRerender = true
    return
  }
  pendingHeaderRerender = false
  head.textContent = ''
  const top = document.createElement('div')
  top.className = 'row'
  const brandMark = createBrandMark(20)
  const wsTitle = document.createElement('h1')
  wsTitle.className = 'truncate grow'
  wsTitle.style.cssText = 'margin:0;font-size:0.84rem;font-weight:600;'
  wsTitle.textContent = workspace
    ? `${workspace.workspaceName}${workspace.branch ? ` (${workspace.branch})` : ''}`
    : 'API Studio'

  const guideBtn = document.createElement('button')
  guideBtn.type = 'button'
  guideBtn.className = 'sm ghost icon-btn'
  guideBtn.setAttribute('aria-label', `Open API Studio Guide (${formatShortcut('Mod+?')})`)
  guideBtn.title = `API Studio Guide (${formatShortcut('Mod+?')})`
  guideBtn.append(createIcon('help', 14))
  guideBtn.addEventListener('click', () => openPanelGuide())

  const cmdShortcut = formatShortcut('Mod+K')
  const cmdBtn = document.createElement('button')
  cmdBtn.type = 'button'
  cmdBtn.className = 'sm cmd-trigger'
  cmdBtn.setAttribute('aria-label', `Open Command Palette (${cmdShortcut})`)
  cmdBtn.title = `Command Palette (${cmdShortcut})`
  const cmdKbd = document.createElement('kbd')
  cmdKbd.textContent = cmdShortcut
  cmdBtn.append(cmdKbd)
  cmdBtn.addEventListener('click', () => panelCommandPalette.open())

  const refBtn = document.createElement('button')
  refBtn.type = 'button'
  refBtn.className = 'sm ghost icon-btn'
  refBtn.disabled = refreshingWorkspace
  refBtn.setAttribute('aria-label', 'Refresh workspace files and environments')
  refBtn.title = refreshingWorkspace ? 'Refreshing…' : 'Refresh workspace files and environments'
  refBtn.append(createIcon(refreshingWorkspace ? 'spinner' : 'refresh', 13))
  refBtn.addEventListener('click', () => void refreshWorkspace(true, true))

  top.append(brandMark, wsTitle, guideBtn, cmdBtn, refBtn)

  const envRow = document.createElement('div')
  envRow.className = 'row wrap'
  const activeEnv = workspace?.activeEnv || 'default'
  const isProdEnv = classifyEnvTone(activeEnv) === 'prod'

  const envDot = createEnvDot(activeEnv)
  const envSel = document.createElement('select')
  envSel.setAttribute('aria-label', 'Active environment')
  envSel.className = isProdEnv ? 'grow env-prod-guard' : 'grow'
  const envs = workspace?.environments || []
  const names = envs.map((e) => e.name)
  if (!names.includes(activeEnv)) {
    names.unshift(activeEnv)
  }
  for (const name of names) {
    const opt = document.createElement('option')
    opt.value = name
    const profile = envs.find((e) => e.name === name)
    const count = profile ? Object.keys(profile.variables).length : 0
    opt.textContent = `Env: ${name}${count ? ` (${count})` : ''}`
    opt.selected = name === activeEnv
    envSel.append(opt)
  }
  envSel.addEventListener('change', async () => {
    const targetEnv = envSel.value
    try {
      await orca.plugin.request('env.select', { name: targetEnv })
      markOnboardingFlag('envInspected')
      await refreshWorkspace(true)
      const stillFocused = document.activeElement === envSel
      renderHeader(true)
      if (stillFocused) {
        const nextSel = head.querySelector<HTMLSelectElement>('select[aria-label="Active environment"]')
        nextSel?.focus({ preventScroll: true })
      }
      showToast(`Switched environment to ${targetEnv}`, 'ok')
    } catch (err) {
      envSel.value = workspace?.activeEnv || 'default'
      showToast(err instanceof Error ? err.message : 'Failed to select environment', 'err')
    }
  })

  envRow.append(envDot, envSel)

  if (isProdEnv) {
    const prodPill = document.createElement('span')
    prodPill.className = 'prod-danger-pill'
    prodPill.title = `Production environment "${activeEnv}" is active`
    prodPill.append(createIcon('alertTriangle', 11))
    const pTxt = document.createElement('span')
    pTxt.textContent = 'PROD'
    prodPill.append(pTxt)
    envRow.append(prodPill)
  }

  const liveServices = getLiveServices()
  if (liveServices.length === 0) {
    const mockPill = document.createElement('button')
    mockPill.type = 'button'
    mockPill.className = 'pill-status'
    mockPill.textContent = 'Servers Off'
    mockPill.title = 'Open Mock, Webhook & Proxy tab'
    mockPill.addEventListener('click', () => {
      activeTab = 'webhooks'
      renderTabs()
      renderBody()
    })
    envRow.append(mockPill)
    head.append(top, envRow)
  } else {
    const liveStrip = document.createElement('div')
    liveStrip.className = 'row wrap'
    liveStrip.setAttribute('aria-label', 'Live background services')
    for (const svc of liveServices) {
      const pill = document.createElement('button')
      pill.type = 'button'
      pill.className = 'pill-status ok'
      pill.title = svc.title
      const dot = document.createElement('span')
      dot.className = 'live-pulse-dot'
      dot.setAttribute('aria-hidden', 'true')
      const txt = document.createElement('span')
      txt.textContent = svc.label
      pill.append(dot, txt)
      pill.addEventListener('click', svc.onJump)
      liveStrip.append(pill)
    }
    head.append(top, envRow, liveStrip)
  }
}

function renderTabs(): void {
  tabBar.textContent = ''
  const totalFileCount =
    (workspace?.files.length ?? 0) +
    (workspace?.graphqlFiles?.length ?? 0) +
    (workspace?.protoFiles?.length ?? 0)
  const serverBadgeCount = webhookStatus.hits.length + proxyState.status.entries.length
  const hasLiveStream =
    streamConnections.some((c) => c.state === 'open' || c.state === 'connecting') ||
    Boolean(grpcState.activeStreamId)
  const hasLiveServer =
    webhookStatus.running ||
    (proxyState.status.running && proxyState.status.port !== null)

  const tabs: {
    id: PanelTab
    icon: IconName
    label: string
    count?: number
    live?: boolean
    title: string
  }[] = [
    {
      id: 'files',
      icon: 'folder',
      label: 'Files',
      count: totalFileCount,
      title: `Workspace API files (.http, .graphql, .proto — ${totalFileCount})`
    },
    {
      id: 'history',
      icon: 'clock',
      label: 'History',
      count: history.length,
      title: `Request History (${history.length})`
    },
    {
      id: 'streams',
      icon: 'radio',
      label: 'Streams',
      live: hasLiveStream,
      title: 'WebSocket, SSE, MCP Studio & gRPC Studio'
    },
    {
      id: 'webhooks',
      icon: 'server',
      label: 'Servers',
      ...(serverBadgeCount > 0 ? { count: serverBadgeCount } : {}),
      live: hasLiveServer,
      title: 'Webhook Catcher, Local Mock Routes & Recording Proxy'
    },
    {
      id: 'import',
      icon: 'sliders',
      label: 'Env',
      title: 'Environments, Importers, OpenAPI URL Fetch, Secrets & Cookies'
    }
  ]
  for (const t of tabs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = `pn-tab-${t.id}`
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(t.id === activeTab))
    btn.title = t.title
    btn.append(createTabLabel(t.icon, t.label, t.count))
    if (t.live) {
      const dot = document.createElement('span')
      dot.className = 'live-pulse-dot'
      dot.setAttribute('aria-hidden', 'true')
      btn.append(dot)
    }
    btn.addEventListener('click', () => {
      activeTab = t.id
      if (t.id === 'streams') markOnboardingFlag('streamOrProxyTried')
      else if (t.id === 'import') markOnboardingFlag('envInspected')
      renderTabs()
      renderBody()
    })
    tabBar.append(btn)
  }
  syncTablistRoving(tabBar)
  body.setAttribute('aria-labelledby', `pn-tab-${activeTab}`)
}
enableTablistKeyboard(tabBar)

async function runQuickRequest(
  method: HttpMethod,
  url: string,
  opts?: {
    name?: string
    body?: string
    headers?: Record<string, string>
    envName?: string
    fileVariables?: Record<string, string>
    fromScratchpad?: boolean
    switchToHistory?: boolean
  }
): Promise<void> {
  if (quickSending) {
    quickAbort?.abort()
    if (opts?.fromScratchpad) return
  }
  if (!url.trim()) {
    showToast('Enter a URL first.', 'warn')
    quickUrlInputEl?.focus()
    return
  }
  const bodyStr = opts?.body || ''
  quickSending = true
  quickAbort = new AbortController()
  const myAbort = quickAbort
  if (activeTab === 'files') renderBody()
  try {
    const hdrRows: { key: string; value: string; enabled: boolean }[] = []
    let hasAccept = false
    let hasCt = false
    for (const [k, v] of Object.entries(opts?.headers || {})) {
      const low = k.trim().toLowerCase()
      if (!low || HOP_BY_HOP_HEADERS.has(low)) continue
      if (low === 'accept') hasAccept = true
      if (low === 'content-type') hasCt = true
      hdrRows.push({ key: k.trim(), value: v, enabled: true })
    }
    if (!hasAccept) hdrRows.push({ key: 'Accept', value: 'application/json', enabled: true })
    if (!hasCt && bodyStr.trim()) {
      hdrRows.push({ key: 'Content-Type', value: 'application/json', enabled: true })
    }

    const effectiveEnv = opts?.envName || workspace?.activeEnv
    const cleanPathLabel =
      url
        .trim()
        .replace(/^https?:\/\/[^/]+/i, '')
        .split(/[?#]/)[0]
        .slice(0, 36) || '/'
    const res = await orca.plugin.request(
      'http.send',
      {
        request: {
          id: `quick-${Date.now().toString(36)}`,
          name: opts?.name || `${method} ${cleanPathLabel}`,
          method,
          url: url.trim(),
          headers: hdrRows,
          body: bodyStr,
          bodyKind: 'raw',
          auth: { type: 'none' },
          expects: [],
          comments: []
        },
        ...(opts?.fileVariables ? { fileVariables: opts.fileVariables } : {}),
        ...(effectiveEnv ? { envName: effectiveEnv } : {})
      },
      { signal: myAbort.signal, timeoutMs: 120_000 }
    )
    historyState.selectedId = res.entry.id
    lastQuickResult = res.entry
    await refreshHistory()
    if (opts?.switchToHistory) {
      activeTab = 'history'
      renderTabs()
    }
    const stInfo = formatStatusBadge(res.response)
    showToast(
      `${stInfo.label} · ${res.response.timing.totalMs} ms`,
      res.response.ok ? 'ok' : 'err'
    )
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Request cancelled or failed', 'err')
  } finally {
    if (quickAbort === myAbort) {
      quickSending = false
      quickAbort = null
    }
    renderBody()
  }
}

function resolveDefaultBaseUrl(): string {
  const activeProfile = (Array.isArray(workspace?.environments) ? workspace.environments : []).find((e) => e.name === workspace?.activeEnv)
  const fromEnv =
    activeProfile?.variables?.baseUrl ||
    activeProfile?.variables?.BASE_URL ||
    activeProfile?.variables?.API_URL
  if (fromEnv && /^https?:\/\//i.test(fromEnv)) return fromEnv.replace(/\/+$/, '')
  try {
    return new URL(quickUrl).origin
  } catch {
    return 'http://localhost:3000'
  }
}

function renderOnboardingCard(): HTMLDivElement | null {
  const eligible = updateOnboardingEligibility()
  if (onboardingState.dismissed || !eligible) return null

  const steps: Array<{
    id: string
    label: string
    done: boolean
    actionLabel: string
    onAction: () => void
  }> = [
    {
      id: 'send',
      label: 'Launch Sandbox or Send a request',
      done: history.length > 0 || Boolean(onboardingState.sandboxLaunched),
      actionLabel: 'Launch',
      onAction: () => void launchFullSandbox()
    },
    {
      id: 'env',
      label: 'Inspect or Select an Environment',
      done:
        Boolean(onboardingState.envInspected) ||
        Boolean(workspace?.activeEnv && workspace.activeEnv !== 'default') ||
        Object.keys(workspace?.customEnvs || {}).length > 0,
      actionLabel: 'Env',
      onAction: () => {
        markOnboardingFlag('envInspected')
        activeTab = 'import'
        openEnvSections.add('active-env')
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'secret',
      label: 'Store an Orca Keyring secret',
      done: (workspace?.secretKeys.length || 0) > 0,
      actionLabel: 'Secrets',
      onAction: () => {
        activeTab = 'import'
        openEnvSections.add('secrets')
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'streams',
      label: 'Try Streams / gRPC / MCP or Proxy',
      done:
        Boolean(onboardingState.streamOrProxyTried) ||
        streamMessages.length > 0 ||
        Boolean(grpcState.activeStreamId) ||
        Boolean(mcpState.discoveredUrl) ||
        proxyState.status.running ||
        proxyState.status.entries.length > 0,
      actionLabel: 'Streams',
      onAction: () => {
        markOnboardingFlag('streamOrProxyTried')
        activeTab = 'streams'
        renderTabs()
        renderBody()
      }
    },
    {
      id: 'guide',
      label: 'Open API Studio Guide (?)',
      done: Boolean(onboardingState.guideOpened),
      actionLabel: 'Guide',
      onAction: () => openPanelGuide()
    }
  ]

  const doneCount = steps.filter((s) => s.done).length
  if (doneCount >= steps.length) {
    onboardingState.dismissed = true
    saveOnboardingState()
    return null
  }

  const card = document.createElement('div')
  card.className = 'onboard-card stack-sm'
  card.setAttribute('aria-label', 'API Studio onboarding checklist')

  const headRow = document.createElement('div')
  headRow.className = 'row wrap'
  headRow.append(createIcon('rocket', 14))
  const title = document.createElement('strong')
  title.className = 'grow'
  title.style.fontSize = '0.78rem'
  title.textContent = 'Get Started with API Studio'
  const progressBadge = document.createElement('span')
  progressBadge.className = 'badge st-2xx'
  progressBadge.textContent = `${doneCount}/5`
  const dismissBtn = createIconButton({
    icon: 'close',
    label: 'Dismiss onboarding checklist',
    title: 'Dismiss checklist',
    onClick: () => {
      onboardingState.dismissed = true
      saveOnboardingState()
      renderBody()
    }
  })
  headRow.append(title, progressBadge, dismissBtn)

  const list = document.createElement('div')
  list.className = 'stack-sm'
  steps.forEach((step, idx) => {
    const row = document.createElement('div')
    row.className = 'row'
    row.style.fontSize = '0.75rem'
    if (step.done) {
      const iconWrap = document.createElement('span')
      iconWrap.style.color = 'var(--as-ok)'
      iconWrap.style.display = 'inline-flex'
      iconWrap.append(createIcon('checkCircle', 14))
      const lbl = document.createElement('span')
      lbl.className = 'muted grow truncate'
      lbl.style.textDecoration = 'line-through'
      lbl.textContent = `${idx + 1}. ${step.label}`
      row.append(iconWrap, lbl)
    } else {
      const num = document.createElement('span')
      num.className = 'badge m-HEAD'
      num.textContent = String(idx + 1)
      const lbl = document.createElement('span')
      lbl.className = 'grow truncate'
      lbl.textContent = step.label
      const goBtn = document.createElement('button')
      goBtn.type = 'button'
      goBtn.className = 'sm ghost'
      goBtn.textContent = step.actionLabel
      goBtn.addEventListener('click', step.onAction)
      row.append(num, lbl, goBtn)
    }
    list.append(row)
  })

  card.append(headRow, list)
  return card
}

function renderFilesTab(): void {
  const onboardCard = renderOnboardingCard()
  if (onboardCard) body.append(onboardCard)

  // Quick Request Scratchpad (wraps cleanly at <340px + inline result strip)
  const quickCard = document.createElement('div')
  quickCard.className = 'card stack-sm'

  const qRow = document.createElement('div')
  qRow.className = 'row wrap'

  const qMeth = document.createElement('select')
  qMeth.setAttribute('aria-label', 'Quick request method')
  qMeth.className = `method-sel m-${quickMethod}`
  for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as HttpMethod[]) {
    const o = document.createElement('option')
    o.value = m
    o.textContent = m
    o.selected = m === quickMethod
    qMeth.append(o)
  }
  qMeth.addEventListener('change', () => {
    quickMethod = qMeth.value as HttpMethod
    qMeth.className = `method-sel m-${quickMethod}`
  })

  const qUrl = document.createElement('input')
  qUrl.type = 'text'
  qUrl.className = 'mono'
  qUrl.style.flex = '1 1 150px'
  qUrl.value = quickUrl
  qUrl.placeholder = 'https://… or {{baseUrl}}/health'
  qUrl.setAttribute('aria-label', 'Quick request URL')
  quickUrlInputEl = qUrl
  qUrl.addEventListener('input', () => {
    quickUrl = qUrl.value
  })
  qUrl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      void runQuickRequest(quickMethod, quickUrl, { fromScratchpad: true })
    }
  })

  const qSend = document.createElement('button')
  qSend.type = 'button'
  qSend.className = quickSending ? 'sm danger' : 'sm primary'
  qSend.textContent = quickSending ? 'Cancel' : 'Send'
  qSend.addEventListener('click', () =>
    void runQuickRequest(quickMethod, quickUrl, { fromScratchpad: true })
  )
  qRow.append(qMeth, qUrl, qSend)
  quickCard.append(qRow)

  if (lastQuickResult) {
    quickCard.append(
      renderInlineResultStrip(lastQuickResult, () => {
        lastQuickResult = null
        renderBody()
      })
    )
  }
  body.append(quickCard)

  const actions = document.createElement('div')
  actions.className = 'row wrap'

  const newBtn = document.createElement('button')
  newBtn.type = 'button'
  newBtn.className = 'sm'
  newBtn.append(createIcon('plus', 13))
  const newTxt = document.createElement('span')
  newTxt.textContent = 'New .http File'
  newBtn.append(newTxt)
  newBtn.addEventListener('click', async () => {
    newBtn.disabled = true
    try {
      await createNewStarterHttpFile()
    } finally {
      newBtn.disabled = false
    }
  })

  const scanBtn = document.createElement('button')
  scanBtn.type = 'button'
  scanBtn.className = 'sm'
  scanBtn.append(createIcon(scanningRoutes ? 'spinner' : 'compass', 13))
  const scanTxt = document.createElement('span')
  scanTxt.textContent = scanningRoutes ? 'Scanning…' : 'Scan Repo Routes'
  scanBtn.append(scanTxt)
  scanBtn.title = 'Auto-discover Next.js, Express, FastAPI, Go, ASP.NET, and OpenAPI routes'
  scanBtn.disabled = scanningRoutes
  scanBtn.addEventListener('click', async () => {
    scanningRoutes = true
    renderBody()
    try {
      const res = await orca.plugin.request('routes.scan', undefined)
      discoveredRoutes = res.routes
      showToast(
        discoveredRoutes.length
          ? `Discovered ${plural(discoveredRoutes.length, 'endpoint')}`
          : 'No framework routes or OpenAPI specs found in workspace',
        discoveredRoutes.length ? 'ok' : 'info'
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Route scan failed', 'err')
    } finally {
      scanningRoutes = false
      renderBody()
    }
  })

  const demoBtn = document.createElement('button')
  demoBtn.type = 'button'
  demoBtn.className = 'sm'
  demoBtn.append(createIcon(webhookStatus.running ? 'checkCircle' : 'rocket', 13))
  const demoTxt = document.createElement('span')
  demoTxt.textContent = webhookStatus.running ? 'Demo Mock On' : 'Demo Mock'
  demoBtn.append(demoTxt)
  demoBtn.title = 'Start local mock server with 3 starter routes and select Env: demo'
  demoBtn.disabled = webhookStatus.running && webhookStatus.mockRoutes.length > 0
  demoBtn.addEventListener('click', () => {
    demoBtn.disabled = true
    void startDemoMock()
  })

  actions.append(newBtn, scanBtn, demoBtn)
  body.append(actions)

  if (discoveredRoutes.length > 0) {
    const rCard = document.createElement('div')
    rCard.className = 'card stack-sm'
    const rHead = document.createElement('div')
    rHead.className = 'row'
    const rTitle = document.createElement('h2')
    rTitle.className = 'grow'
    rTitle.style.cssText = 'margin:0;font-size:0.78rem;font-weight:600;'
    rTitle.textContent = `Discovered Routes (${discoveredRoutes.length})`
    const expBtn = document.createElement('button')
    expBtn.type = 'button'
    expBtn.className = 'sm'
    expBtn.textContent = 'Export .http'
    expBtn.addEventListener('click', async () => {
      expBtn.disabled = true
      try {
        const res = await orca.plugin.request('routes.exportHttp', {
          routes: discoveredRoutes,
          fileName: 'workspace-routes.http',
          overwrite: false
        })
        showToast(`Exported ${plural(res.count, 'route')} to ${res.relativePath}`, 'ok')
        await refreshWorkspace(true)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Export failed', 'err')
      } finally {
        expBtn.disabled = false
      }
    })
    rHead.append(rTitle, expBtn)
    rCard.append(rHead)

    const rList = document.createElement('div')
    rList.className = 'stack-sm'
    rList.style.cssText = 'max-block-size:170px;overflow:auto;'
    for (const rt of discoveredRoutes.slice(0, 40)) {
      const rRow = document.createElement('div')
      rRow.className = 'row'
      const mBadge = document.createElement('span')
      mBadge.className = `badge m-fixed m-${rt.method}`
      mBadge.textContent = rt.method
      const pathSpan = document.createElement('span')
      pathSpan.className = 'mono truncate grow'
      pathSpan.title = rt.path
      pathSpan.textContent = rt.path
      const fwBadge = document.createElement('span')
      fwBadge.className = 'badge m-HEAD'
      fwBadge.textContent = rt.framework
      const tryBtn = document.createElement('button')
      tryBtn.type = 'button'
      tryBtn.className = 'sm ghost'
      tryBtn.textContent = 'Try'
      tryBtn.setAttribute('aria-label', `Try ${rt.method} ${rt.path}`)
      tryBtn.addEventListener('click', () => {
        const baseUrl = resolveDefaultBaseUrl()
        if (rt.path.includes('{{')) {
          quickMethod = rt.method
          quickUrl = `${baseUrl}${rt.path}`
          renderBody()
          quickUrlInputEl?.focus()
          showToast('Replace {{param}} placeholders and press Send', 'info')
          return
        }
        void runQuickRequest(rt.method, `{{baseUrl}}${rt.path}`, {
          name: rt.name,
          body: rt.sampleBody || '',
          fileVariables: { baseUrl }
        })
      })
      rRow.append(mBadge, pathSpan, fwBadge, tryBtn)
      rList.append(rRow)
    }
    rCard.append(rList)
    if (discoveredRoutes.length > 40) {
      rCard.append(renderTruncationNotice(40, discoveredRoutes.length, 'routes'))
    }
    body.append(rCard)
  }

  body.append(
    renderWorkspaceTree({
      state: treeState,
      workspace,
      onOpenHttpFile: async (relativePath) => {
        const res = await orca.plugin.request('workspace.openFile', { relativePath })
        if (!res.opened) showToast('Could not open file in editor.', 'warn')
      },
      onOpenRequest: async (relativePath, requestIndex) => {
        const res = await orca.plugin.request('workspace.openRequest', {
          relativePath,
          requestIndex
        })
        if (!res.opened) showToast('Could not open request in editor.', 'warn')
      },
      onSendRequest: async (relativePath, requestIndex) => {
        const res = await orca.plugin.request(
          'http.sendFromFile',
          {
            relativePath,
            requestIndex,
            ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
          },
          { timeoutMs: 120_000 }
        )
        historyState.selectedId = res.entry.id
        await refreshHistory()
        const stInfo = formatStatusBadge(res.response)
        showToast(
          `${stInfo.label} · ${res.response.timing.totalMs} ms`,
          res.response.ok ? 'ok' : 'err'
        )
      },
      onOpenGraphqlFile: async (relativePath) => {
        const res = await orca.plugin.request('workspace.openFile', { relativePath })
        if (!res.opened) showToast('Could not open GraphQL file in editor.', 'warn')
      },
      onOpenProtoFile: (relativePath) => void openProtoInGrpcStudio(relativePath),
      onLaunchSandbox: () => void launchFullSandbox(),
      onNewHttp: () => void createNewStarterHttpFile(),
      onOpenGuide: () => openPanelGuide()
    })
  )
}

function renderHistoryTab(): void {
  body.append(
    renderHistoryView({
      state: historyState,
      entries: history,
      onEntriesChanged: (nextEntries) => {
        history = nextEntries
        renderTabs()
      },
      onReplayRequest: (entry) => void replayHistoryEntry(entry),
      onAgentHandoff: (goal, entry) => stageAgentHandoff(goal, entry),
      onWorkspaceChanged: () => void refreshWorkspace(true),
      onRequestRerender: () => {
        renderTabs()
        if (activeTab === 'history') renderBody()
      }
    })
  )
}

function buildStreamMessageNode(m: StreamMessage, deferred = false): HTMLDivElement {
  const row = document.createElement('div')
  row.className = deferred ? 'cv-row' : ''
  row.style.cssText = 'border-block-end:1px solid var(--as-border);padding-block-end:5px;'
  const meta = document.createElement('div')
  meta.className = 'row wrap'
  const dir = document.createElement('span')
  dir.className = `badge ${m.direction === 'in' ? 'st-2xx' : m.direction === 'out' ? 'st-3xx' : 'm-HEAD'}`
  dir.textContent =
    m.direction === 'in'
      ? m.eventType
        ? `IN:${m.eventType}`
        : 'IN'
      : m.direction.toUpperCase()
  const t = document.createElement('span')
  t.className = 'mono muted grow'
  t.style.fontSize = '0.75rem'
  t.textContent = new Date(m.timestamp).toLocaleTimeString()
  meta.append(dir, t)
  if (m.eventId) {
    const idPill = document.createElement('span')
    idPill.className = 'badge m-HEAD'
    idPill.textContent = `id:${truncateCodePoints(m.eventId, 24)}`
    idPill.title = `SSE Event ID: ${m.eventId}`
    meta.append(idPill)
  }
  const cpFrameBtn = createIconButton({
    icon: 'copy',
    label: 'Copy stream message payload',
    title: 'Copy message payload',
    size: 12,
    onClick: () => {
      void copyWithFeedback(cpFrameBtn, m.data, 'Stream frame copied')
    }
  })
  meta.append(cpFrameBtn)
  const data = document.createElement('pre')
  data.className = 'mono'
  data.style.cssText = 'margin:3px 0 0;white-space:pre-wrap;word-break:break-word;'
  data.textContent = m.data
  row.append(meta, data)
  return row
}

function matchesSseEventFilter(m: StreamMessage): boolean {
  if (streamKind !== 'sse') return true
  const q = sseEventFilter.trim().toLowerCase()
  if (!q) return true
  if (m.direction !== 'in') return true
  const evType = (m.eventType || 'message').toLowerCase()
  return evType.includes(q)
}

function getActiveStreamConn(): StreamStatus | undefined {
  return streamConnections.find(
    (c) =>
      c.connectionId === activeStreamId && (c.state === 'connecting' || c.state === 'open')
  )
}

function cancelWsReconnect(): void {
  if (wsReconnectTimer !== null) {
    window.clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
  }
  wsReconnectAttempt = 0
}

function inferWsPresetLabel(payload: string): string {
  const trimmed = payload.trim()
  if (!trimmed) return 'frame'
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      for (const key of ['type', 'action', 'event', 'method', 'op']) {
        if (typeof obj[key] === 'string' && obj[key].trim()) {
          return truncateCodePoints(obj[key].trim(), 18)
        }
      }
    }
  } catch {
    // fallback to raw snippet
  }
  return truncateCodePoints(trimmed.replace(/\s+/g, ' '), 18)
}

function updateStreamStatusText(): void {
  if (!streamStatusLabelEl) return
  const activeConn = getActiveStreamConn()
  const latest = streamConnections.find((c) => c.connectionId === activeStreamId)
  if (activeConn) {
    const protoSuffix = activeConn.protocol ? ` · proto ${activeConn.protocol}` : ''
    streamStatusLabelEl.textContent = `${activeConn.kind.toUpperCase()} ${activeConn.state}${protoSuffix} · ${plural(streamMessages.length, 'frame')}`
  } else if (wsReconnectTimer !== null) {
    streamStatusLabelEl.textContent = `Reconnecting (${wsReconnectAttempt}/${WS_MAX_RECONNECT_ATTEMPTS})… · ${plural(streamMessages.length, 'frame')}`
  } else if (latest?.state === 'error' && latest.error) {
    streamStatusLabelEl.textContent = `${latest.kind.toUpperCase()} error: ${latest.error}`
  } else {
    streamStatusLabelEl.textContent = `Idle · ${plural(streamMessages.length, 'frame')}`
  }
}

function resetLlmMetrics(startNow = false): void {
  llmProvider = ''
  llmAssembled = ''
  llmTruncated = false
  llmChunkCount = 0
  llmStreamStartMs = startNow ? Date.now() : 0
  llmFirstTokenMs = 0
  llmLastTokenMs = 0
}

function updateLlmInspectorBox(): void {
  if (!llmBoxEl) return
  if (!llmAssembled && llmChunkCount === 0) {
    llmBoxEl.style.display = 'none'
    return
  }
  llmBoxEl.style.display = ''
  if (!llmPreEl || !llmBoxEl.contains(llmPreEl)) {
    llmBoxEl.textContent = ''
    const head = document.createElement('div')
    head.className = 'row wrap'
    const badge = document.createElement('span')
    badge.className = 'badge m-PATCH'
    llmBadgeEl = badge
    const meta = document.createElement('span')
    meta.className = 'mono muted grow'
    llmMetaEl = meta
    const cpBtn = document.createElement('button')
    cpBtn.type = 'button'
    cpBtn.className = 'sm ghost'
    cpBtn.append(createIcon('copy', 12))
    const cpTxt = document.createElement('span')
    cpTxt.textContent = 'Copy Text'
    cpBtn.append(cpTxt)
    cpBtn.addEventListener('click', () => {
      void copyWithFeedback(cpBtn, llmAssembled, 'Assembled AI stream text copied')
    })
    head.append(badge, meta, cpBtn)

    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '160px'
    llmPreEl = pre
    llmBoxEl.append(head, pre)
  }

  if (llmBadgeEl) llmBadgeEl.textContent = `AI Stream · ${llmProvider || 'LLM'}`
  const ttft =
    llmFirstTokenMs && llmStreamStartMs ? Math.max(0, llmFirstTokenMs - llmStreamStartMs) : 0
  const spanSec =
    llmFirstTokenMs && llmLastTokenMs > llmFirstTokenMs
      ? (llmLastTokenMs - llmFirstTokenMs) / 1000
      : 0
  const rate =
    spanSec > 0.05 ? `${(llmChunkCount / spanSec).toFixed(1)} chunks/s` : `${llmChunkCount} chunks`
  if (llmMetaEl) {
    llmMetaEl.textContent = `TTFT ${ttft} ms · ${llmChunkCount} chunks · ${rate}${llmTruncated ? ' (capped 200 KB)' : ''}`
  }
  if (llmPreEl) {
    llmPreEl.textContent = llmAssembled
      ? llmTruncated
        ? `${llmAssembled}\n\n… [stream preview capped at 200 KB]`
        : llmAssembled
      : '(streaming…)'
  }
}

function scheduleLlmInspectorUpdate(): void {
  if (llmRafId !== null) return
  llmRafId = window.requestAnimationFrame(() => {
    llmRafId = null
    if (activeTab === 'streams') updateLlmInspectorBox()
  })
}

function syncLiveStreamControls(): void {
  const liveConn = getActiveStreamConn()
  const isWsOpenNow = Boolean(liveConn && liveConn.kind === 'ws' && liveConn.state === 'open')
  if (wsSendBtnEl && wsSendBtnEl.isConnected) {
    wsSendBtnEl.disabled = !isWsOpenNow
    wsSendBtnEl.className = isWsOpenNow ? 'sm primary' : 'sm'
  }
  if (streamConnBtnEl && streamConnBtnEl.isConnected) {
    streamConnBtnEl.disabled = streamConnecting
    streamConnBtnEl.className = liveConn ? 'sm danger' : 'sm primary'
    streamConnBtnEl.textContent = liveConn ? 'Disconnect' : 'Connect'
  }
  if (streamKindSwitcherEl && streamKindSwitcherEl.isConnected) {
    const locked = Boolean(
      liveConn || streamConnecting || grpcState.busy || grpcState.activeStreamId || mcpState.busy
    )
    for (const btn of Array.from(streamKindSwitcherEl.querySelectorAll('button'))) {
      btn.disabled = locked
    }
  }
  updateStreamStatusText()
}

function handleIncomingStreamMessage(msg: StreamMessage): void {
  if (!activeStreamId && streamConnecting) {
    pendingStreamMsgs.push(msg)
    if (pendingStreamMsgs.length > 100) pendingStreamMsgs.shift()
    return
  }
  if (activeStreamId && msg.connectionId !== activeStreamId) return
  streamMessages = [msg, ...streamMessages].slice(0, 200)
  if (msg.eventId) {
    sseLastEventId = msg.eventId
    if (sseLastEventIdInputEl && document.activeElement !== sseLastEventIdInputEl) {
      sseLastEventIdInputEl.value = sseLastEventId
    }
  }
  if (streamClearBtnEl) streamClearBtnEl.disabled = false
  if (msg.direction === 'in') {
    const delta = extractLlmDelta(msg.data)
    if (delta) {
      if (!llmProvider) llmProvider = delta.provider
      if (delta.text) {
        const now = Date.now()
        if (!llmFirstTokenMs) llmFirstTokenMs = now
        llmLastTokenMs = now
        llmChunkCount += 1
        if (llmAssembled.length < MAX_LLM_ASSEMBLED_CHARS) {
          const rem = MAX_LLM_ASSEMBLED_CHARS - llmAssembled.length
          if (delta.text.length <= rem) {
            llmAssembled += delta.text
          } else {
            llmAssembled += delta.text.slice(0, rem)
            llmTruncated = true
          }
        } else {
          llmTruncated = true
        }
      }
      if (activeTab === 'streams') scheduleLlmInspectorUpdate()
    }
  }
  if (activeTab === 'streams' && streamKind === 'sse') {
    renderSseEventPills()
  }
  if (activeTab === 'streams' && streamLogBoxEl && matchesSseEventFilter(msg)) {
    const empty = streamLogBoxEl.querySelector('.empty-state')
    if (empty) empty.remove()
    const node = buildStreamMessageNode(msg, streamLogBoxEl.children.length >= 40)
    if (streamNewestFirst) {
      streamLogBoxEl.prepend(node)
      while (streamLogBoxEl.children.length > 150) {
        streamLogBoxEl.lastElementChild?.remove()
      }
    } else {
      streamLogBoxEl.append(node)
      while (streamLogBoxEl.children.length > 150) {
        streamLogBoxEl.firstElementChild?.remove()
      }
      streamLogBoxEl.scrollTop = streamLogBoxEl.scrollHeight
    }
    updateStreamStatusText()
  }
}

async function connectActiveStream(isReconnect = false): Promise<void> {
  if (streamKind !== 'ws' && streamKind !== 'sse') return
  const targetUrl = streamUrl.trim()
  if (!targetUrl) {
    showToast('Enter a WebSocket or SSE endpoint URL first.', 'warn')
    return
  }
  if (!isReconnect) {
    wsManualDisconnect = false
    cancelWsReconnect()
  }
  const headers = parseHeaderLines(streamHeadersRaw)
  const protocols =
    streamKind === 'ws'
      ? wsProtocolsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
  const lastEventId = streamKind === 'sse' ? sseLastEventId.trim() : ''

  const myGen = ++streamConnectGen
  const requestedKind = streamKind
  activeStreamId = ''
  streamConnecting = true
  pendingStreamMsgs = []
  resetLlmMetrics(true)
  syncLiveStreamControls()
  try {
    const status = await orca.plugin.request('stream.connect', {
      kind: requestedKind === 'sse' ? 'sse' : 'ws',
      url: targetUrl,
      headers,
      ...(protocols.length > 0 ? { protocols } : {}),
      ...(lastEventId ? { lastEventId } : {}),
      ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
    })
    if (myGen !== streamConnectGen || streamKind !== requestedKind) {
      void orca.plugin
        .request('stream.disconnect', { connectionId: status.connectionId })
        .catch(() => {})
      return
    }
    streamConnecting = false
    activeStreamId = status.connectionId
    // Only insert initial 'connecting' status if no newer stream.status event already arrived for this connectionId
    if (!streamConnections.some((c) => c.connectionId === status.connectionId)) {
      streamConnections = [status, ...streamConnections].slice(0, MAX_STREAM_CONNECTIONS)
    }
    const buffered = pendingStreamMsgs
    pendingStreamMsgs = []
    for (const m of buffered) {
      if (m.connectionId === status.connectionId) {
        handleIncomingStreamMessage(m)
      }
    }
    if (activeTab === 'streams') {
      if (isEditingPanelInput()) {
        syncLiveStreamControls()
        pendingBodyRerender = true
      } else {
        renderBody()
      }
    }
  } catch (err) {
    if (myGen === streamConnectGen) {
      streamConnecting = false
      pendingStreamMsgs = []
      syncLiveStreamControls()
    }
    throw err
  } finally {
    if (myGen === streamConnectGen) {
      streamConnecting = false
      syncLiveStreamControls()
    }
  }
}

function scheduleWsReconnect(): void {
  if (
    streamKind !== 'ws' ||
    !wsAutoReconnect ||
    wsManualDisconnect ||
    wsReconnectTimer !== null ||
    getActiveStreamConn()
  ) {
    return
  }
  if (wsReconnectAttempt >= WS_MAX_RECONNECT_ATTEMPTS) {
    showToast(`WebSocket auto-reconnect stopped after ${WS_MAX_RECONNECT_ATTEMPTS} attempts.`, 'warn')
    updateStreamStatusText()
    return
  }
  const delayMs = Math.min(16_000, 1000 * 2 ** wsReconnectAttempt)
  wsReconnectAttempt += 1
  updateStreamStatusText()
  wsReconnectTimer = window.setTimeout(async () => {
    wsReconnectTimer = null
    if (!wsAutoReconnect || wsManualDisconnect || streamKind !== 'ws' || getActiveStreamConn()) {
      updateStreamStatusText()
      return
    }
    try {
      await connectActiveStream(true)
      if (!wsAutoReconnect || wsManualDisconnect || streamKind !== 'ws') {
        const orphanId = activeStreamId
        if (orphanId) {
          activeStreamId = ''
          void orca.plugin.request('stream.disconnect', { connectionId: orphanId }).catch(() => {})
        }
      }
    } catch (err) {
      if (wsAutoReconnect && !wsManualDisconnect && streamKind === 'ws') {
        showToast(
          `WebSocket reconnect failed (${wsReconnectAttempt}/${WS_MAX_RECONNECT_ATTEMPTS}): ${err instanceof Error ? err.message : 'connection error'}`,
          'warn'
        )
        scheduleWsReconnect()
      }
    }
  }, delayMs)
}

function renderSseEventPills(): void {
  const host = sseEventPillsEl
  if (!host) return
  if (streamKind !== 'sse') {
    host.textContent = ''
    delete host.dataset.pillsKey
    return
  }

  const types = new Set<string>()
  for (const m of streamMessages) {
    if (m.direction === 'in') types.add(m.eventType || 'message')
  }
  const visibleTypes = [...types].slice(0, 8)
  const nextKey = `${sseEventFilter.trim().toLowerCase()}|${visibleTypes.join(',')}`
  if (host.dataset.pillsKey === nextKey) return
  host.dataset.pillsKey = nextKey
  host.textContent = ''
  if (visibleTypes.length === 0) return

  const makePill = (label: string, value: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'sm ghost'
    const isActive = sseEventFilter.trim().toLowerCase() === value.toLowerCase()
    b.setAttribute('aria-pressed', String(isActive))
    if (isActive) {
      b.style.borderColor = 'var(--as-primary)'
      b.style.color = 'var(--as-primary)'
    }
    b.textContent = label
    b.addEventListener('click', () => {
      sseEventFilter = value
      const filterInp = body.querySelector<HTMLInputElement>('[data-sse-filter="true"]')
      if (filterInp) filterInp.value = value
      renderSseEventPills()
      renderStreamLogBox()
    })
    return b
  }

  host.append(makePill('All', ''))
  for (const t of [...types].slice(0, 8)) {
    host.append(makePill(t, t))
  }
}

function renderStreamLogBox(): void {
  const logBox = streamLogBoxEl
  if (!logBox) return
  logBox.textContent = ''
  const activeConn = getActiveStreamConn()
  const filtered = streamMessages.filter(matchesSseEventFilter)

  if (filtered.length === 0) {
    if (streamMessages.length > 0 && sseEventFilter.trim()) {
      const e = document.createElement('div')
      e.className = 'empty-state'
      e.textContent = `No SSE events matching "${sseEventFilter}".`
      logBox.append(e)
    } else if (activeConn?.state === 'connecting') {
      const e = document.createElement('div')
      e.className = 'empty-state'
      e.append(createIcon('spinner', 16))
      const t = document.createElement('span')
      t.textContent = `Connecting to ${activeConn.url}…`
      e.append(t)
      logBox.append(e)
    } else if (activeConn?.state === 'open') {
      const e = document.createElement('div')
      e.className = 'empty-state'
      const dot = document.createElement('span')
      dot.className = 'live-pulse-dot'
      dot.setAttribute('aria-hidden', 'true')
      const t = document.createElement('span')
      t.textContent = `Connected (${activeConn.kind.toUpperCase()}) — waiting for live messages…`
      e.append(dot, t)
      logBox.append(e)
    } else {
      const empty = createEmptyStateGraphic('streams', {
        title: streamKind === 'sse' ? 'Ready for SSE & AI streams' : 'Ready for WebSocket frames',
        subtitle:
          streamKind === 'sse'
            ? 'Connect to an SSE endpoint to stream events, filter event types, and inspect live LLM tokens.'
            : 'Connect to a WebSocket endpoint to send JSON frames, presets, and inspect live traffic.'
      })
      logBox.append(empty)
    }
    return
  }

  const slice = filtered.slice(0, 150)
  const ordered = streamNewestFirst ? slice : [...slice].reverse()
  ordered.forEach((m, idx) => {
    logBox.append(buildStreamMessageNode(m, idx >= 40))
  })
  if (filtered.length > 150) {
    logBox.append(renderTruncationNotice(150, filtered.length, 'messages'))
  }
}

function renderStreamsTab(): void {
  const activeConn = getActiveStreamConn()
  const form = document.createElement('div')
  form.className = 'card stack'

  const switcherLocked = Boolean(
    activeConn || streamConnecting || grpcState.busy || grpcState.activeStreamId || mcpState.busy
  )
  const kindSwitcher = document.createElement('div')
  kindSwitcher.className = 'segmented'
  kindSwitcher.setAttribute('role', 'group')
  kindSwitcher.setAttribute('aria-label', 'Stream, MCP, or gRPC protocol')
  streamKindSwitcherEl = kindSwitcher

  const protoKinds: Array<{
    id: 'ws' | 'sse' | 'mcp' | 'grpc'
    label: string
    icon: IconName
    title: string
  }> = [
    { id: 'ws', label: 'WS', icon: 'radio', title: 'WebSocket live client' },
    { id: 'sse', label: 'SSE', icon: 'activity', title: 'Server-Sent Events & AI Stream' },
    { id: 'mcp', label: 'MCP', icon: 'mcp', title: 'Model Context Protocol Studio' },
    { id: 'grpc', label: 'gRPC', icon: 'grpc', title: 'gRPC HTTP/2 & Protobuf Studio' }
  ]

  for (const pk of protoKinds) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'grow'
    b.disabled = switcherLocked
    b.title = pk.title
    b.setAttribute('aria-pressed', String(streamKind === pk.id))
    b.append(createIcon(pk.icon, 13))
    const lbl = document.createElement('span')
    lbl.textContent = pk.label
    b.append(lbl)
    b.addEventListener('click', () => {
      if (streamKind === pk.id) return
      cancelWsReconnect()
      streamConnectGen += 1
      streamConnecting = false
      streamKind = pk.id
      if (
        streamKind === 'grpc' &&
        (streamUrl.startsWith('ws') || streamUrl.endsWith('/mcp') || streamUrl.endsWith('/events'))
      ) {
        streamUrl = 'http://127.0.0.1:50051'
      } else if (
        streamKind === 'mcp' &&
        (streamUrl.startsWith('ws') || streamUrl.endsWith('/events') || streamUrl.includes(':50051'))
      ) {
        streamUrl = 'http://localhost:3000/mcp'
      } else if (streamKind === 'sse' && streamUrl.startsWith('ws')) {
        streamUrl = streamUrl.replace(/^ws/, 'http')
      } else if (streamKind === 'ws' && streamUrl.startsWith('http')) {
        streamUrl = streamUrl.replace(/^http/, 'ws')
      }
      renderBody()
    })
    kindSwitcher.append(b)
  }
  form.append(kindSwitcher)

  const row1 = document.createElement('div')
  row1.className = 'row wrap'

  const urlInp = document.createElement('input')
  urlInp.type = 'text'
  urlInp.className = 'mono'
  urlInp.style.flex = '1 1 150px'
  urlInp.value = streamUrl
  urlInp.placeholder =
    streamKind === 'ws'
      ? 'ws://localhost:3000/ws'
      : streamKind === 'mcp'
        ? 'http://localhost:3000/mcp'
        : streamKind === 'grpc'
          ? 'http://127.0.0.1:50051'
          : 'http://localhost:3000/events'
  urlInp.setAttribute(
    'aria-label',
    streamKind === 'mcp'
      ? 'MCP server URL'
      : streamKind === 'grpc'
        ? 'gRPC server URL'
        : 'Stream endpoint URL'
  )
  urlInp.addEventListener('input', () => {
    streamUrl = urlInp.value
  })

  if (streamKind === 'grpc') {
    row1.append(urlInp)
    const grpcOpts = {
      state: grpcState,
      get url() {
        return streamUrl
      },
      get headersRaw() {
        return streamHeadersRaw
      },
      get workspace() {
        return workspace
      },
      activeEnv: () => workspace?.activeEnv,
      onRequestRerender: () => {
        renderHeader()
        renderTabs()
        if (activeTab === 'streams' && streamKind === 'grpc') renderBody()
      }
    }
    form.append(row1, renderGrpcStudio(grpcOpts))
    body.append(form)
    return
  }

  if (streamKind === 'mcp') {
    const mcpOpts = {
      state: mcpState,
      get url() {
        return streamUrl
      },
      get headersRaw() {
        return streamHeadersRaw
      },
      activeEnv: () => workspace?.activeEnv,
      onWorkspaceChanged: () => void refreshWorkspace(true),
      onRequestRerender: () => {
        if (activeTab === 'streams' && streamKind === 'mcp') renderBody()
      }
    }
    const discBtn = document.createElement('button')
    discBtn.type = 'button'
    discBtn.className = mcpState.discoveredUrl ? 'sm' : 'sm ghost'
    discBtn.disabled = mcpState.busy
    discBtn.textContent = mcpState.busy
      ? 'Connecting…'
      : mcpState.discoveredUrl
        ? 'Re-discover'
        : 'Discover'
    discBtn.addEventListener('click', () => void discoverMcpStudio(mcpOpts))
    urlInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (e.isComposing || e.keyCode === 229) return
        e.preventDefault()
        void discoverMcpStudio(mcpOpts)
      }
    })
    row1.append(urlInp, discBtn)
    form.append(row1)

    const hdrTa = document.createElement('textarea')
    hdrTa.className = 'code'
    hdrTa.rows = 2
    hdrTa.setAttribute('aria-label', 'Optional MCP headers')
    hdrTa.placeholder = 'Optional headers (one per line), e.g. Authorization: Bearer {{MCP_TOKEN}}'
    hdrTa.value = streamHeadersRaw
    hdrTa.addEventListener('input', () => {
      streamHeadersRaw = hdrTa.value
    })
    form.append(hdrTa)
    body.append(form, renderMcpStudio(mcpOpts))
    return
  }

  const triggerConnect = async () => {
    const liveConn = getActiveStreamConn()
    if (!liveConn && !streamUrl.trim()) {
      showToast('Enter a WebSocket or SSE endpoint URL first.', 'warn')
      urlInp.focus()
      return
    }
    connBtn.disabled = true
    try {
      if (liveConn) {
        wsManualDisconnect = true
        cancelWsReconnect()
        await orca.plugin.request('stream.disconnect', { connectionId: liveConn.connectionId })
        streamConnections = streamConnections.map((c) =>
          c.connectionId === liveConn.connectionId ? { ...c, state: 'closed' as const } : c
        )
        if (activeStreamId === liveConn.connectionId) {
          activeStreamId = ''
        }
        renderHeader()
        renderTabs()
        if (activeTab === 'streams' && !isEditingPanelInput()) {
          renderBody()
        }
        return
      }
      await connectActiveStream(false)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Connection failed', 'err')
    } finally {
      renderHeader()
      renderTabs()
      syncLiveStreamControls()
    }
  }

  urlInp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !getActiveStreamConn()) {
      if (e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      void triggerConnect()
    }
  })

  const connBtn = document.createElement('button')
  connBtn.type = 'button'
  connBtn.className = activeConn ? 'sm danger' : 'sm primary'
  connBtn.textContent = activeConn ? 'Disconnect' : 'Connect'
  connBtn.disabled = streamConnecting
  connBtn.addEventListener('click', () => void triggerConnect())
  streamConnBtnEl = connBtn

  row1.append(urlInp, connBtn)
  form.append(row1)

  const hdrTa = document.createElement('textarea')
  hdrTa.className = 'code'
  hdrTa.rows = 2
  hdrTa.setAttribute('aria-label', 'Optional stream headers')
  hdrTa.placeholder = 'Optional headers (one per line), e.g. Authorization: Bearer {{API_TOKEN}}'
  hdrTa.value = streamHeadersRaw
  hdrTa.addEventListener('input', () => {
    streamHeadersRaw = hdrTa.value
  })
  form.append(hdrTa)

  if (streamKind === 'ws') {
    // WebSocket Subprotocols + Auto-Reconnect controls
    const wsOptRow = document.createElement('div')
    wsOptRow.className = 'row wrap'

    const protoId = nextUid('ws-proto')
    const protoLbl = document.createElement('label')
    protoLbl.htmlFor = protoId
    protoLbl.className = 'muted'
    protoLbl.style.fontSize = '0.75rem'
    protoLbl.textContent = 'Subprotocols'
    const protoInp = document.createElement('input')
    protoInp.id = protoId
    protoInp.type = 'text'
    protoInp.className = 'mono grow'
    protoInp.style.minInlineSize = '120px'
    protoInp.placeholder = 'graphql-transport-ws, chat.v2'
    protoInp.value = wsProtocolsRaw
    protoInp.disabled = Boolean(activeConn)
    protoInp.addEventListener('input', () => {
      wsProtocolsRaw = protoInp.value
    })

    const reconCb = document.createElement('input')
    reconCb.type = 'checkbox'
    reconCb.checked = wsAutoReconnect
    reconCb.addEventListener('change', () => {
      wsAutoReconnect = reconCb.checked
      if (!wsAutoReconnect) {
        cancelWsReconnect()
        updateStreamStatusText()
      }
    })
    const reconLbl = document.createElement('label')
    reconLbl.className = 'row'
    reconLbl.style.cssText = 'min-block-size:24px;cursor:pointer;font-size:0.75rem;'
    const reconTxt = document.createElement('span')
    reconTxt.textContent = 'Auto-reconnect'
    reconLbl.append(reconCb, reconTxt)

    wsOptRow.append(protoLbl, protoInp, reconLbl)
    form.append(wsOptRow)

    // Message composer & Saved Message Presets
    const sendRow = document.createElement('div')
    sendRow.className = 'row wrap'
    const draftInp = document.createElement('input')
    draftInp.type = 'text'
    draftInp.className = 'mono'
    draftInp.style.flex = '1 1 140px'
    draftInp.value = streamDraft
    draftInp.placeholder = 'WebSocket message payload…'
    draftInp.setAttribute('aria-label', 'WebSocket message payload')
    draftInp.addEventListener('input', () => {
      streamDraft = draftInp.value
    })

    const isWsOpen = Boolean(activeConn && activeConn.kind === 'ws' && activeConn.state === 'open')
    const doSendFrame = async () => {
      const liveConn = getActiveStreamConn()
      if (!liveConn || liveConn.kind !== 'ws' || liveConn.state !== 'open') return
      sendBtn.disabled = true
      try {
        await orca.plugin.request('stream.send', {
          connectionId: liveConn.connectionId,
          data: streamDraft
        })
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Send failed', 'err')
      } finally {
        const afterConn = getActiveStreamConn()
        if (sendBtn.isConnected) {
          sendBtn.disabled = !(afterConn && afterConn.kind === 'ws' && afterConn.state === 'open')
        }
      }
    }
    draftInp.addEventListener('keydown', (e) => {
      const liveConn = getActiveStreamConn()
      if (e.key === 'Enter' && liveConn && liveConn.kind === 'ws' && liveConn.state === 'open') {
        if (e.isComposing || e.keyCode === 229) return
        e.preventDefault()
        void doSendFrame()
      }
    })

    const sendBtn = document.createElement('button')
    sendBtn.type = 'button'
    sendBtn.className = isWsOpen ? 'sm primary' : 'sm'
    sendBtn.disabled = !isWsOpen
    sendBtn.textContent = 'Send Frame'
    sendBtn.addEventListener('click', () => void doSendFrame())
    wsSendBtnEl = sendBtn

    const savePresetBtn = document.createElement('button')
    savePresetBtn.type = 'button'
    savePresetBtn.className = 'sm ghost'
    savePresetBtn.title = 'Save current payload as a quick WebSocket message preset'
    savePresetBtn.append(createIcon('plus', 12))
    const spTxt = document.createElement('span')
    spTxt.textContent = 'Preset'
    savePresetBtn.append(spTxt)
    savePresetBtn.addEventListener('click', () => {
      const payload = streamDraft.trim()
      if (!payload) {
        showToast('Enter a WebSocket payload before saving a preset.', 'warn')
        return
      }
      if (wsPresets.some((p) => p.payload === payload)) {
        showToast('That payload is already saved as a preset.', 'info')
        return
      }
      wsPresets = [
        ...wsPresets,
        { id: nextUid('ws-preset'), label: inferWsPresetLabel(payload), payload }
      ].slice(-12)
      showToast('Saved WebSocket message preset', 'ok')
      renderBody()
    })

    sendRow.append(draftInp, sendBtn, savePresetBtn)
    form.append(sendRow)

    if (wsPresets.length > 0) {
      const presetRow = document.createElement('div')
      presetRow.className = 'row wrap'
      presetRow.setAttribute('aria-label', 'Saved WebSocket message presets')
      const pLbl = document.createElement('span')
      pLbl.className = 'muted'
      pLbl.style.fontSize = '0.75rem'
      pLbl.textContent = 'Presets:'
      presetRow.append(pLbl)

      for (const preset of wsPresets) {
        const chip = document.createElement('div')
        chip.className = 'row'
        chip.style.gap = '2px'

        const loadBtn = document.createElement('button')
        loadBtn.type = 'button'
        loadBtn.className = 'sm ghost mono'
        loadBtn.textContent = preset.label
        loadBtn.title = isWsOpen
          ? `Click to load (Shift+Click to send): ${preset.payload}`
          : `Click to load payload: ${preset.payload}`
        loadBtn.addEventListener('click', (e) => {
          streamDraft = preset.payload
          draftInp.value = preset.payload
          draftInp.focus()
          const liveConn = getActiveStreamConn()
          if (e.shiftKey && liveConn && liveConn.kind === 'ws' && liveConn.state === 'open') {
            void doSendFrame()
          }
        })

        const delBtn = createIconButton({
          icon: 'close',
          label: `Delete preset ${preset.label}`,
          onClick: () => {
            wsPresets = wsPresets.filter((p) => p.id !== preset.id)
            renderBody()
          }
        })

        chip.append(loadBtn, delBtn)
        presetRow.append(chip)
      }
      form.append(presetRow)
    }
  } else if (streamKind === 'sse') {
    // SSE Last-Event-ID resume input (auto-populated from stream id: fields)
    const sseRow = document.createElement('div')
    sseRow.className = 'row wrap'

    const leidId = nextUid('sse-last-id')
    const leidLbl = document.createElement('label')
    leidLbl.htmlFor = leidId
    leidLbl.className = 'muted'
    leidLbl.style.fontSize = '0.75rem'
    leidLbl.textContent = 'Last-Event-ID'

    const leidInp = document.createElement('input')
    leidInp.id = leidId
    leidInp.type = 'text'
    leidInp.className = 'mono grow'
    leidInp.style.minInlineSize = '120px'
    leidInp.placeholder = 'Auto-filled from SSE id: field'
    leidInp.value = sseLastEventId
    leidInp.disabled = Boolean(activeConn)
    sseLastEventIdInputEl = leidInp
    leidInp.addEventListener('input', () => {
      sseLastEventId = leidInp.value
    })

    const clrIdBtn = document.createElement('button')
    clrIdBtn.type = 'button'
    clrIdBtn.className = 'sm ghost'
    clrIdBtn.textContent = 'Reset ID'
    clrIdBtn.disabled = Boolean(activeConn) || !sseLastEventId
    clrIdBtn.addEventListener('click', () => {
      sseLastEventId = ''
      leidInp.value = ''
      clrIdBtn.disabled = true
    })

    sseRow.append(leidLbl, leidInp, clrIdBtn)
    form.append(sseRow)
  }

  body.append(form)

  const logHead = document.createElement('div')
  logHead.className = 'row wrap'
  const statusLabel = document.createElement('span')
  statusLabel.className = 'muted grow'
  statusLabel.setAttribute('aria-live', 'polite')
  streamStatusLabelEl = statusLabel
  updateStreamStatusText()

  const orderBtn = document.createElement('button')
  orderBtn.type = 'button'
  orderBtn.className = 'sm ghost'
  orderBtn.textContent = streamNewestFirst ? 'Newest' : 'Oldest'
  orderBtn.title = 'Toggle message sort order'
  orderBtn.addEventListener('click', () => {
    streamNewestFirst = !streamNewestFirst
    renderBody()
  })

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = 'sm ghost'
  clearBtn.textContent = 'Clear'
  clearBtn.disabled = streamMessages.length === 0 && llmChunkCount === 0
  streamClearBtnEl = clearBtn
  clearBtn.addEventListener('click', () => {
    streamMessages = []
    resetLlmMetrics(false)
    renderBody()
  })
  logHead.append(statusLabel, orderBtn, clearBtn)
  body.append(logHead)

  if (streamKind === 'sse') {
    const sseFilterBar = document.createElement('div')
    sseFilterBar.className = 'filter-bar'

    const filterInp = document.createElement('input')
    filterInp.type = 'search'
    filterInp.className = 'grow'
    filterInp.dataset.sseFilter = 'true'
    filterInp.placeholder = 'Filter SSE event: type (e.g. message, token, done)…'
    filterInp.setAttribute('aria-label', 'Filter SSE event types')
    filterInp.value = sseEventFilter
    const debouncedSseFilter = debounce(() => {
      sseEventFilter = filterInp.value
      renderSseEventPills()
      renderStreamLogBox()
    }, 120)
    filterInp.addEventListener('input', debouncedSseFilter)

    const pillsWrap = document.createElement('div')
    pillsWrap.className = 'row wrap'
    sseEventPillsEl = pillsWrap
    renderSseEventPills()

    sseFilterBar.append(filterInp, pillsWrap)
    body.append(sseFilterBar)
  }

  // Live AI / LLM Stream Inspector card (auto-appears when OpenAI/Anthropic/Gemini chunks stream)
  const llmCard = document.createElement('div')
  llmCard.className = 'card stack-sm'
  llmBoxEl = llmCard
  updateLlmInspectorBox()
  body.append(llmCard)

  const logBox = document.createElement('div')
  logBox.className = 'card scroll stack-sm'
  logBox.style.cssText = 'flex:1 1 auto;min-block-size:180px;'
  streamLogBoxEl = logBox
  renderStreamLogBox()
  body.append(logBox)
}

function renderWebhooksTab(): void {
  const modeSeg = document.createElement('div')
  modeSeg.className = 'segmented'
  modeSeg.setAttribute('role', 'group')
  modeSeg.setAttribute('aria-label', 'Local server & proxy mode')

  const subModes: { id: ServerSubTab; label: string }[] = [
    {
      id: 'webhooks',
      label: webhookStatus.hits.length
        ? `Webhooks (${webhookStatus.hits.length})`
        : 'Webhooks'
    },
    {
      id: 'mocks',
      label: webhookStatus.mockRoutes.length
        ? `Mock Routes (${webhookStatus.mockRoutes.length})`
        : 'Mock Routes'
    },
    {
      id: 'proxy',
      label: proxyState.status.entries.length
        ? `Proxy (${proxyState.status.entries.length})`
        : 'Proxy'
    }
  ]

  for (const m of subModes) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'grow'
    b.setAttribute('aria-pressed', String(serverSubTab === m.id))
    b.textContent = m.label
    b.addEventListener('click', () => {
      if (serverSubTab === m.id) return
      serverSubTab = m.id
      if (m.id === 'proxy') markOnboardingFlag('streamOrProxyTried')
      renderBody()
    })
    modeSeg.append(b)
  }
  body.append(modeSeg)

  if (serverSubTab === 'proxy') {
    body.append(
      renderProxyView({
        state: proxyState,
        onWorkspaceChanged: () => void refreshWorkspace(true),
        onRequestRerender: () => {
          renderHeader()
          renderTabs()
          if (activeTab === 'webhooks' && serverSubTab === 'proxy') renderBody()
        }
      })
    )
    return
  }

  const ctrl = document.createElement('div')
  ctrl.className = 'card stack'

  const top = document.createElement('div')
  top.className = 'row wrap'
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = webhookStatus.running ? 'sm danger' : 'sm primary'
  toggle.textContent = webhookStatus.running ? 'Stop Mock Server' : 'Start Mock Server'
  toggle.addEventListener('click', async () => {
    toggle.disabled = true
    try {
      webhookStatus = webhookStatus.running
        ? await orca.plugin.request('webhook.stop', undefined)
        : await orca.plugin.request('webhook.start', {})
      renderHeader()
      renderTabs()
      renderBody()
      if (webhookStatus.url) {
        showToast(`Mock & Webhook Server listening on ${webhookStatus.url}`, 'ok')
      } else {
        showToast('Mock & Webhook Server stopped', 'info')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Mock server error', 'err')
      toggle.disabled = false
    }
  })

  top.append(toggle)

  if (webhookStatus.running && webhookStatus.url) {
    const urlBadge = document.createElement('code')
    urlBadge.className = 'mono truncate grow'
    urlBadge.title = webhookStatus.url
    urlBadge.style.cssText =
      'padding:4px 7px;background:var(--as-surface-inset);border:1px solid var(--as-border);border-radius:var(--as-radius);'
    urlBadge.textContent = webhookStatus.url
    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'sm'
    copyBtn.append(createIcon('copy', 12))
    const copyUrlTxt = document.createElement('span')
    copyUrlTxt.textContent = 'Copy URL'
    copyBtn.append(copyUrlTxt)
    copyBtn.addEventListener('click', () => {
      void copyWithFeedback(copyBtn, webhookStatus.url!, 'Mock Server URL copied')
    })
    top.append(urlBadge, copyBtn)
  }

  // Default Reply Config with persistent accessible labels & numeric bounds
  if (!replyDraftDirty) {
    replyStatusDraft = String(webhookStatus.replyStatus)
    replyCtDraft = webhookStatus.replyContentType
    replyBodyDraft = webhookStatus.replyBody
  }
  const replyDetails = document.createElement('details')
  const sum = document.createElement('summary')
  sum.className = 'muted'
  sum.style.cursor = 'pointer'
  sum.textContent = `Default Reply (${webhookStatus.replyStatus} ${webhookStatus.replyContentType})`
  replyDetails.append(sum)

  const replyForm = document.createElement('div')
  replyForm.className = 'stack-sm'
  replyForm.style.marginBlockStart = '6px'

  const rRow = document.createElement('div')
  rRow.className = 'row wrap'

  const stId = nextUid('def-reply-status')
  const stGrp = document.createElement('div')
  stGrp.className = 'field-group'
  stGrp.style.inlineSize = '5.5rem'
  const stLbl = document.createElement('label')
  stLbl.htmlFor = stId
  stLbl.className = 'field-label'
  stLbl.textContent = 'Status'
  const stInp = document.createElement('input')
  stInp.id = stId
  stInp.type = 'number'
  stInp.min = '100'
  stInp.max = '599'
  stInp.step = '1'
  stInp.inputMode = 'numeric'
  stInp.value = replyStatusDraft
  stInp.addEventListener('input', () => {
    replyStatusDraft = stInp.value
    replyDraftDirty = true
  })
  stGrp.append(stLbl, stInp)

  const ctId = nextUid('def-reply-ct')
  const ctGrp = document.createElement('div')
  ctGrp.className = 'field-group grow'
  ctGrp.style.flex = '1 1 130px'
  const ctLbl = document.createElement('label')
  ctLbl.htmlFor = ctId
  ctLbl.className = 'field-label'
  ctLbl.textContent = 'Content-Type'
  const ctInp = document.createElement('input')
  ctInp.id = ctId
  ctInp.type = 'text'
  ctInp.value = replyCtDraft
  ctInp.placeholder = 'application/json'
  ctInp.addEventListener('input', () => {
    replyCtDraft = ctInp.value
    replyDraftDirty = true
  })
  ctGrp.append(ctLbl, ctInp)
  rRow.append(stGrp, ctGrp)

  const bId = nextUid('def-reply-body')
  const bGrp = document.createElement('div')
  bGrp.className = 'field-group'
  const bLbl = document.createElement('label')
  bLbl.htmlFor = bId
  bLbl.className = 'field-label'
  bLbl.textContent = 'Default Reply Body'
  const bodyInp = document.createElement('textarea')
  bodyInp.id = bId
  bodyInp.className = 'code'
  bodyInp.rows = 3
  bodyInp.value = replyBodyDraft
  bodyInp.addEventListener('input', () => {
    replyBodyDraft = bodyInp.value
    replyDraftDirty = true
  })
  bGrp.append(bLbl, bodyInp)

  const saveReply = document.createElement('button')
  saveReply.type = 'button'
  saveReply.className = 'sm'
  saveReply.style.alignSelf = 'flex-start'
  saveReply.textContent = 'Save Default Reply'
  saveReply.addEventListener('click', async () => {
    saveReply.disabled = true
    try {
      ignoreNextWebhookStatusRender = true
      webhookStatus = await orca.plugin.request('webhook.updateReply', {
        replyStatus: Number(stInp.value) || 200,
        replyContentType: ctInp.value,
        replyBody: bodyInp.value
      })
      replyDraftDirty = false
      sum.textContent = `Default Reply (${webhookStatus.replyStatus} ${webhookStatus.replyContentType})`
      showToast('Saved Default Reply', 'ok')
    } catch (err) {
      ignoreNextWebhookStatusRender = false
      showToast(err instanceof Error ? err.message : 'Failed to update reply', 'err')
    } finally {
      saveReply.disabled = false
    }
  })
  replyForm.append(rRow, bGrp, saveReply)
  replyDetails.append(replyForm)

  ctrl.append(top, replyDetails)
  body.append(ctrl)

  if (serverSubTab === 'mocks') {
  // Multi-Route Local Mock API Rules (2-row layout + divider separators — zero nested cards & zero 300px overflow!)
  const mockCard = document.createElement('div')
  mockCard.className = 'card stack'
  const mHead = document.createElement('div')
  mHead.className = 'row wrap'
  const mTitle = document.createElement('h2')
  mTitle.className = 'grow'
  mTitle.style.cssText = 'margin:0;font-size:0.78rem;font-weight:600;'
  mTitle.textContent = `Mock Routes (${webhookStatus.mockRoutes.length})`

  const oaMockBtn = document.createElement('button')
  oaMockBtn.type = 'button'
  oaMockBtn.className = 'sm ghost'
  oaMockBtn.textContent = 'From OpenAPI'
  oaMockBtn.title = 'Generate mock routes automatically from OpenAPI 3 / Swagger 2 YAML or JSON'
  oaMockBtn.addEventListener('click', () => openOpenApiMockDialog())

  const addMockBtn = document.createElement('button')
  addMockBtn.type = 'button'
  addMockBtn.className = 'sm'
  addMockBtn.append(createIcon('plus', 12))
  const addMTxt = document.createElement('span')
  addMTxt.textContent = 'Add Route'
  addMockBtn.append(addMTxt)
  addMockBtn.addEventListener('click', async () => {
    addMockBtn.disabled = true
    try {
      const newRule: MockRouteRule = {
        id: `mock-${Date.now().toString(36)}`,
        enabled: true,
        method: 'GET',
        pathPattern: '/api/users/:id',
        status: 200,
        delayMs: 0,
        contentType: 'application/json',
        body: '{\n  "id": "{{params.id}}",\n  "mocked": true\n}'
      }
      webhookStatus = await orca.plugin.request('mock.setRoutes', {
        routes: [...webhookStatus.mockRoutes, newRule]
      })
      renderHeader()
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to add route', 'err')
      addMockBtn.disabled = false
    }
  })
  mHead.append(mTitle, oaMockBtn, addMockBtn)
  mockCard.append(mHead)

  if (webhookStatus.mockRoutes.length === 0) {
    const mHint = document.createElement('span')
    mHint.className = 'muted'
    mHint.textContent =
      'Add custom routes (e.g. GET /api/users/:id → 200 with {{params.id}} & optional latency ms) to mock backend APIs locally.'
    const demoBtn = document.createElement('button')
    demoBtn.type = 'button'
    demoBtn.className = 'sm primary'
    demoBtn.style.alignSelf = 'flex-start'
    demoBtn.textContent = 'Start Demo Mock (3 Starter Routes)'
    demoBtn.addEventListener('click', () => {
      demoBtn.disabled = true
      void startDemoMock()
    })
    mockCard.append(mHint, demoBtn)
  } else {
    const visibleMockRoutes = showAllMockRoutes
      ? webhookStatus.mockRoutes
      : webhookStatus.mockRoutes.slice(0, 30)
    visibleMockRoutes.forEach((rule, idx) => {
      const item = document.createElement('div')
      item.className = idx > 0 ? 'stack-sm card-divider' : 'stack-sm'

      // Row 1: Checkbox + Method + Path + Delete
      const r1 = document.createElement('div')
      r1.className = 'row'
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = rule.enabled
      const cbWrap = createCheckboxHitbox(cb, `Enable mock route ${rule.pathPattern || idx + 1}`)

      const mSel = document.createElement('select')
      mSel.setAttribute('aria-label', `Mock route ${idx + 1} HTTP method`)
      mSel.className = 'mono'
      for (const m of [
        'ANY',
        'GET',
        'POST',
        'PUT',
        'PATCH',
        'DELETE',
        'HEAD',
        'OPTIONS'
      ] as ('ANY' | HttpMethod)[]) {
        const o = document.createElement('option')
        o.value = m
        o.textContent = m
        o.selected = m === rule.method
        mSel.append(o)
      }

      const pInp = document.createElement('input')
      pInp.type = 'text'
      pInp.className = 'mono grow'
      pInp.value = rule.pathPattern
      pInp.placeholder = '/api/users/:id'
      pInp.setAttribute('aria-label', `Mock route ${idx + 1} path pattern`)

      const ruleId = rule.id
      const cancelRuleDebounce = () => {
        const prevTimer = mockRouteDebounceTimers.get(ruleId)
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer)
          mockRouteDebounceTimers.delete(ruleId)
        }
      }

      const del = createIconButton({
        icon: 'close',
        label: `Remove mock route ${rule.method} ${rule.pathPattern}`,
        onClick: async () => {
          cancelRuleDebounce()
          del.disabled = true
          await saveRoutes(
            webhookStatus.mockRoutes.filter((x) => x.id !== ruleId),
            false
          )
          renderBody()
        }
      })
      r1.append(cbWrap, mSel, pInp, del)

      // Row 2: Visible Status + Delay ms + Saved indicator
      const r2 = document.createElement('div')
      r2.className = 'row wrap'

      const rStId = nextUid('mr-st')
      const rStGrp = document.createElement('div')
      rStGrp.className = 'row'
      const rStLbl = document.createElement('label')
      rStLbl.htmlFor = rStId
      rStLbl.className = 'muted'
      rStLbl.style.fontSize = '0.75rem'
      rStLbl.textContent = 'Status'
      const stInpRule = document.createElement('input')
      stInpRule.id = rStId
      stInpRule.type = 'number'
      stInpRule.min = '100'
      stInpRule.max = '599'
      stInpRule.step = '1'
      stInpRule.inputMode = 'numeric'
      stInpRule.style.inlineSize = '4.5rem'
      stInpRule.value = String(rule.status)
      rStGrp.append(rStLbl, stInpRule)

      const rDlId = nextUid('mr-dl')
      const rDlGrp = document.createElement('div')
      rDlGrp.className = 'row'
      const rDlLbl = document.createElement('label')
      rDlLbl.htmlFor = rDlId
      rDlLbl.className = 'muted'
      rDlLbl.style.fontSize = '0.75rem'
      rDlLbl.textContent = 'Delay (ms)'
      const dlInp = document.createElement('input')
      dlInp.id = rDlId
      dlInp.type = 'number'
      dlInp.min = '0'
      dlInp.max = '10000'
      dlInp.step = '50'
      dlInp.inputMode = 'numeric'
      dlInp.style.inlineSize = '4.75rem'
      dlInp.value = String(rule.delayMs)
      rDlGrp.append(rDlLbl, dlInp)

      const savedBadge = document.createElement('span')
      savedBadge.className = 'muted'
      savedBadge.style.cssText = 'font-size:0.75rem;margin-inline-start:auto;'
      r2.append(rStGrp, rDlGrp, savedBadge)

      const bTa = document.createElement('textarea')
      bTa.className = 'code'
      bTa.rows = 2
      bTa.value = rule.body
      bTa.setAttribute('aria-label', `Mock route ${rule.pathPattern || idx + 1} response body`)

      const saveRoutes = async (nextRoutes: MockRouteRule[], keepFocus = true) => {
        try {
          if (keepFocus) ignoreNextWebhookStatusRender = true
          webhookStatus = await orca.plugin.request('mock.setRoutes', { routes: nextRoutes })
          renderHeader()
          if (keepFocus) {
            savedBadge.textContent = 'Saved'
            window.setTimeout(() => {
              if (savedBadge.isConnected) savedBadge.textContent = ''
            }, 1600)
          }
        } catch (err) {
          ignoreNextWebhookStatusRender = false
          showToast(err instanceof Error ? err.message : 'Failed to save mock route', 'err')
        }
      }
      const updateRule = () => {
        if (!item.isConnected) return
        if (!webhookStatus.mockRoutes.some((x) => x.id === ruleId)) return
        const next = webhookStatus.mockRoutes.map((x) =>
          x.id === ruleId
            ? {
                ...x,
                enabled: cb.checked,
                method: mSel.value as 'ANY' | HttpMethod,
                pathPattern: pInp.value,
                status: Number(stInpRule.value) || 200,
                delayMs: Math.max(0, Number(dlInp.value) || 0),
                body: bTa.value
              }
            : x
        )
        void saveRoutes(next, true)
      }
      const debouncedUpdate = () => {
        cancelRuleDebounce()
        const timer = window.setTimeout(() => {
          mockRouteDebounceTimers.delete(ruleId)
          updateRule()
        }, 450)
        mockRouteDebounceTimers.set(ruleId, timer)
      }
      cb.addEventListener('change', () => {
        cancelRuleDebounce()
        updateRule()
      })
      mSel.addEventListener('change', () => {
        cancelRuleDebounce()
        updateRule()
      })
      pInp.addEventListener('input', debouncedUpdate)
      stInpRule.addEventListener('input', debouncedUpdate)
      dlInp.addEventListener('input', debouncedUpdate)
      bTa.addEventListener('input', debouncedUpdate)

      item.append(r1, r2, bTa)
      mockCard.append(item)
    })
    if (webhookStatus.mockRoutes.length > 30) {
      const toggleRow = document.createElement('div')
      toggleRow.className = 'row'
      toggleRow.style.justifyContent = 'center'
      const toggleBtn = document.createElement('button')
      toggleBtn.type = 'button'
      toggleBtn.className = 'sm ghost'
      toggleBtn.textContent = showAllMockRoutes
        ? 'Show first 30 routes'
        : `Show all ${webhookStatus.mockRoutes.length} routes`
      toggleBtn.addEventListener('click', () => {
        showAllMockRoutes = !showAllMockRoutes
        renderBody()
      })
      toggleRow.append(toggleBtn)
      mockCard.append(toggleRow)
    }
  }
  body.append(mockCard)
  }

  if (serverSubTab === 'webhooks') {
    const hitsSection = document.createElement('div')
    hitsSection.className = 'stack'
    webhookHitsContainerEl = hitsSection
    renderWebhookHitsSection()
    body.append(hitsSection)
  }
}

function renderWebhookHitsSection(): void {
  pendingWebhookHitsRerender = false
  const container = webhookHitsContainerEl
  if (!container) return
  container.textContent = ''

  const hitsBar = document.createElement('div')
  hitsBar.className = 'row'
  const hitsLbl = document.createElement('span')
  hitsLbl.className = 'muted grow'
  hitsLbl.textContent = `Webhook Hits (${webhookStatus.hits.length})`
  const clrBtn = document.createElement('button')
  clrBtn.type = 'button'
  clrBtn.className = 'sm ghost'
  clrBtn.textContent = 'Clear'
  clrBtn.disabled = webhookStatus.hits.length === 0
  clrBtn.addEventListener('click', async () => {
    clrBtn.disabled = true
    try {
      ignoreNextWebhookStatusRender = true
      webhookStatus = await orca.plugin.request('webhook.clearHits', undefined)
      selectedWebhookId = ''
      renderTabs()
      renderWebhookHitsSection()
    } catch (err) {
      ignoreNextWebhookStatusRender = false
      showToast(err instanceof Error ? err.message : 'Failed to clear hits', 'err')
      clrBtn.disabled = false
    }
  })
  hitsBar.append(hitsLbl, clrBtn)
  container.append(hitsBar)

  if (webhookStatus.hits.length === 0) {
    const empty = createEmptyStateGraphic('proxy', {
      title: webhookStatus.running ? 'Listening for webhook callbacks' : 'Webhook catcher is idle',
      subtitle: webhookStatus.running
        ? `Send any HTTP request to ${webhookStatus.url}/your-path to inspect headers, JSON body, and replay it live.`
        : 'Start the Mock & Webhook Server to capture Stripe, GitHub, or local callback payloads on 127.0.0.1.',
      ...(webhookStatus.running && webhookStatus.url ? { hint: webhookStatus.url } : {})
    })
    empty.classList.add('card')
    container.append(empty)
    return
  }

  const cur: WebhookHit | undefined =
    webhookStatus.hits.find((h) => h.id === selectedWebhookId) || webhookStatus.hits[0]
  if (cur && selectedWebhookId !== cur.id) selectedWebhookId = cur.id

  const list = document.createElement('div')
  list.className = 'stack-sm'
  list.style.cssText = 'max-block-size:160px;overflow:auto;'
  for (const hit of webhookStatus.hits) {
    const isSelected = hit.id === cur?.id
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `list-item${isSelected ? ' active' : ''}`
    if (isSelected) btn.setAttribute('aria-current', 'true')
    const mBadge = document.createElement('span')
    mBadge.className = `badge m-fixed m-${hit.method}`
    mBadge.textContent = hit.method
    const pSpan = document.createElement('span')
    pSpan.className = 'mono truncate grow'
    pSpan.textContent = hit.path
    const tSpan = document.createElement('span')
    tSpan.className = 'mono muted'
    tSpan.style.fontSize = '0.75rem'
    tSpan.textContent = new Date(hit.timestamp).toLocaleTimeString()
    btn.append(mBadge, pSpan, tSpan)
    btn.addEventListener('click', () => {
      selectedWebhookId = hit.id
      renderWebhookHitsSection()
    })
    list.append(btn)
  }
  container.append(list)

  if (cur) {
    const card = document.createElement('div')
    card.className = 'card stack-sm'
    const hTitle = document.createElement('div')
    hTitle.className = 'row'
    const hmBadge = document.createElement('span')
    hmBadge.className = `badge m-${cur.method}`
    hmBadge.textContent = cur.method
    const hPath = document.createElement('strong')
    hPath.className = 'mono truncate grow'
    hPath.textContent = cur.path
    const copyHit = document.createElement('button')
    copyHit.type = 'button'
    copyHit.className = 'sm ghost'
    copyHit.append(createIcon('copy', 12))
    const copyHitTxt = document.createElement('span')
    copyHitTxt.textContent = 'Copy Body'
    copyHit.append(copyHitTxt)
    copyHit.addEventListener('click', () => {
      void copyWithFeedback(copyHit, cur.body, 'Webhook payload copied')
    })
    hTitle.append(hmBadge, hPath, copyHit)

    const hdrPre = document.createElement('pre')
    hdrPre.className = 'code-view'
    hdrPre.style.maxBlockSize = '110px'
    hdrPre.textContent = Object.entries(cur.headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n')

    const bodyPre = document.createElement('pre')
    bodyPre.className = 'code-view'
    bodyPre.style.maxBlockSize = '180px'
    renderHighlightedJson(bodyPre, tryFormatJson(cur.body).formatted)

    const qsEntries = Object.entries(cur.query || {})
    const qsStr =
      qsEntries.length > 0
        ? `?${qsEntries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
        : ''
    const repRow = document.createElement('div')
    repRow.className = 'row wrap'
    const repUrl = document.createElement('input')
    repUrl.type = 'text'
    repUrl.className = 'mono'
    repUrl.style.flex = '1 1 150px'
    repUrl.value = `${replayTargetUrl.replace(/\/$/, '')}${cur.path}${qsStr}`
    repUrl.placeholder = 'http://localhost:3000/webhooks'
    repUrl.setAttribute('aria-label', 'Replay webhook target URL')
    const repBtn = document.createElement('button')
    repBtn.type = 'button'
    repBtn.className = 'sm primary'
    repBtn.textContent = 'Replay Hit'
    repBtn.addEventListener('click', () => {
      try {
        replayTargetUrl = new URL(repUrl.value).origin
      } catch {
        // keep default
      }
      void runQuickRequest(cur.method as HttpMethod, repUrl.value, {
        name: `Replay ${cur.method} ${cur.path}`,
        body: cur.body,
        headers: cur.headers,
        switchToHistory: true
      })
    })
    repRow.append(repUrl, repBtn)

    card.append(hTitle, hdrPre, bodyPre, repRow)
    container.append(card)
  }
}

function createDisclosureCard(
  key: string,
  title: string,
  badgeText?: string
): { details: HTMLDetailsElement; content: HTMLDivElement } {
  const details = document.createElement('details')
  details.className = 'section-disclosure'
  details.open = openEnvSections.has(key)

  const summary = document.createElement('summary')
  const chev = createIcon(details.open ? 'chevronDown' : 'chevronRight', 13)
  const titleSpan = document.createElement('span')
  titleSpan.className = 'grow'
  titleSpan.textContent = title
  summary.append(chev, titleSpan)
  if (badgeText) {
    const b = document.createElement('span')
    b.className = 'badge m-HEAD'
    b.textContent = badgeText
    summary.append(b)
  }

  details.addEventListener('toggle', () => {
    if (details.open) openEnvSections.add(key)
    else openEnvSections.delete(key)
    const nextIcon = createIcon(details.open ? 'chevronDown' : 'chevronRight', 13)
    summary.replaceChild(nextIcon, summary.firstElementChild!)
  })

  const content = document.createElement('div')
  content.className = 'section-body'
  details.append(summary, content)
  return { details, content }
}

function renderImportAndEnvTab(): void {
  // 1. Importer Section
  const impSec = createDisclosureCard('import', 'Import → .http')
  const impHead = document.createElement('div')
  impHead.className = 'row wrap'
  const fmtLbl = document.createElement('label')
  const fmtId = nextUid('imp-fmt')
  fmtLbl.htmlFor = fmtId
  fmtLbl.className = 'field-label grow'
  fmtLbl.style.margin = '0'
  fmtLbl.textContent = 'Source format'
  const sel = document.createElement('select')
  sel.id = fmtId
  for (const [val, txt] of [
    ['curl', 'cURL command'],
    ['postman', 'Postman v2.1 JSON'],
    ['openapi', 'OpenAPI 3 / Swagger (YAML or JSON)'],
    ['bruno', 'Bruno (.bru or JSON bundle)'],
    ['hoppscotch', 'Hoppscotch Collection JSON'],
    ['har', 'HAR 1.2 (DevTools Network JSON)'],
    ['insomnia', 'Insomnia v4 (JSON or YAML)']
  ] as [ImportSourceKind, string][]) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = txt
    opt.selected = importKind === val
    sel.append(opt)
  }
  sel.addEventListener('change', () => {
    importKind = sel.value as ImportSourceKind
    renderBody()
  })
  impHead.append(fmtLbl, sel)

  const ta = document.createElement('textarea')
  ta.className = 'code'
  ta.rows = 4
  ta.value = importInput
  ta.setAttribute('aria-label', 'Source specification or cURL command')
  ta.placeholder =
    importKind === 'curl'
      ? "Paste curl -X POST https://api.example.com/v1/items -H 'Content-Type: application/json' -d '{\"a\":1}'"
      : importKind === 'postman'
        ? 'Paste Postman Collection v2.1 JSON…'
        : importKind === 'bruno'
          ? 'Paste a .bru request, multi-.bru text, or JSON bundle of .bru files…'
          : importKind === 'hoppscotch'
            ? 'Paste Hoppscotch v2/v3 collection JSON…'
            : importKind === 'har'
              ? 'Paste Chrome/Firefox DevTools HAR 1.2 JSON (static assets & cookies auto-stripped)…'
              : importKind === 'insomnia'
                ? 'Paste Insomnia v4 export JSON or YAML…'
                : 'Paste OpenAPI 3.x or Swagger 2.0 YAML or JSON…'
  ta.addEventListener('input', () => {
    importInput = ta.value
  })

  const fileRow = document.createElement('div')
  fileRow.className = 'row wrap'
  const fnInp = document.createElement('input')
  fnInp.type = 'text'
  fnInp.className = 'mono'
  fnInp.style.flex = '1 1 130px'
  fnInp.value = importFileName
  fnInp.placeholder = 'requests/imported.http'
  fnInp.setAttribute('aria-label', 'Output .http file path')
  fnInp.addEventListener('input', () => {
    importFileName = fnInp.value
  })

  const convertBtn = document.createElement('button')
  convertBtn.type = 'button'
  convertBtn.className = 'sm'
  convertBtn.textContent = 'Preview'
  convertBtn.addEventListener('click', () => {
    try {
      const res = importAnyToHttpText(importKind, importInput)
      importPreview = res.httpText
      showToast(`Converted ${plural(res.count, 'request')}`, 'ok')
      renderBody()
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Import failed', 'err')
    }
  })

  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'sm primary'
  saveBtn.textContent = 'Save & Open'
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true
    try {
      const res = importAnyToHttpText(importKind, importInput)
      importPreview = res.httpText
      const created = await orca.plugin.request('workspace.createHttpFile', {
        fileName: importFileName,
        content: res.httpText,
        open: true,
        overwrite: false
      })
      showToast(`Saved ${plural(res.count, 'request')} to ${created.relativePath}`, 'ok')
      await refreshWorkspace(true)
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save failed', 'err')
    } finally {
      saveBtn.disabled = false
    }
  })

  fileRow.append(fnInp, convertBtn, saveBtn)
  impSec.content.append(impHead, ta, fileRow)

  if (importPreview) {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '150px'
    pre.textContent = importPreview
    impSec.content.append(pre)
  }
  body.append(impSec.details)

  // 1b. Fetch Live OpenAPI URL (Create .http Suite + 1-Click Mock Server)
  const oaSec = createDisclosureCard(
    'openapi-url',
    'Fetch OpenAPI URL',
    openApiFetched ? `${openApiFetched.endpointCount} ops` : undefined
  )
  const oaRow = document.createElement('div')
  oaRow.className = 'row wrap'
  const oaInp = document.createElement('input')
  oaInp.type = 'text'
  oaInp.className = 'mono grow'
  oaInp.style.minInlineSize = '140px'
  oaInp.value = openApiFetchUrl
  oaInp.placeholder = 'https://api.example.com/openapi.json or {{baseUrl}}/openapi.yaml'
  oaInp.setAttribute('aria-label', 'Live OpenAPI specification URL')
  oaInp.addEventListener('input', () => {
    openApiFetchUrl = oaInp.value
  })

  const doFetchOpenApi = async () => {
    const targetUrl = openApiFetchUrl.trim()
    if (!targetUrl) {
      showToast('Enter an OpenAPI JSON or YAML URL first.', 'warn')
      oaInp.focus()
      return
    }
    openApiFetching = true
    renderBody()
    try {
      const res = await orca.plugin.request(
        'openapi.fetchUrl',
        {
          url: targetUrl,
          ...(workspace?.activeEnv ? { envName: workspace.activeEnv } : {})
        },
        { timeoutMs: 120_000 }
      )
      openApiFetched = res
      showToast(
        `Fetched ${res.title}${res.version ? ` v${res.version}` : ''}: ${plural(res.endpointCount, 'endpoint')}`,
        'ok'
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to fetch OpenAPI URL', 'err')
    } finally {
      openApiFetching = false
      if (activeTab === 'import') renderBody()
    }
  }
  oaInp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !openApiFetching) {
      if (e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      void doFetchOpenApi()
    }
  })

  const oaFetchBtn = document.createElement('button')
  oaFetchBtn.type = 'button'
  oaFetchBtn.className = 'sm'
  oaFetchBtn.disabled = openApiFetching
  oaFetchBtn.append(createIcon(openApiFetching ? 'spinner' : 'globe', 13))
  const oaLbl = document.createElement('span')
  oaLbl.textContent = openApiFetching ? 'Fetching…' : 'Fetch Spec'
  oaFetchBtn.append(oaLbl)
  oaFetchBtn.addEventListener('click', () => void doFetchOpenApi())

  oaRow.append(oaInp, oaFetchBtn)
  oaSec.content.append(oaRow)

  if (openApiFetched) {
    const spec = openApiFetched
    const resBox = document.createElement('div')
    resBox.className = 'inline-result stack-sm'
    const rTitle = document.createElement('div')
    rTitle.className = 'row wrap'
    const tName = document.createElement('strong')
    tName.className = 'truncate grow'
    tName.textContent = `${spec.title}${spec.version ? ` v${spec.version}` : ''}`
    const cntB = document.createElement('span')
    cntB.className = 'badge st-2xx'
    cntB.textContent = `${plural(spec.endpointCount, 'endpoint')} · ${plural(spec.mockRoutes.length, 'mock')}`
    rTitle.append(tName, cntB)

    const rActions = document.createElement('div')
    rActions.className = 'row wrap'

    const createHttpBtn = document.createElement('button')
    createHttpBtn.type = 'button'
    createHttpBtn.className = 'sm'
    createHttpBtn.append(createIcon('file', 12))
    const chTxt = document.createElement('span')
    chTxt.textContent = 'Create .http Suite'
    createHttpBtn.append(chTxt)
    createHttpBtn.addEventListener('click', async () => {
      createHttpBtn.disabled = true
      try {
        const slug = (spec.title || 'openapi')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 32)
        const created = await orca.plugin.request('workspace.createHttpFile', {
          fileName: `requests/${slug || 'openapi'}.http`,
          content: spec.httpText,
          open: true,
          overwrite: false
        })
        showToast(`Created ${created.relativePath}`, 'ok')
        await refreshWorkspace(true)
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to create .http file', 'err')
      } finally {
        createHttpBtn.disabled = false
      }
    })

    const spinMockBtn = document.createElement('button')
    spinMockBtn.type = 'button'
    spinMockBtn.className = 'sm primary'
    spinMockBtn.disabled = spec.mockRoutes.length === 0
    spinMockBtn.append(createIcon('play', 12))
    const smTxt = document.createElement('span')
    smTxt.textContent = 'Spin Up 1-Click Mock'
    spinMockBtn.append(smTxt)
    spinMockBtn.addEventListener('click', async () => {
      spinMockBtn.disabled = true
      try {
        const capped = spec.mockRoutes.slice(0, 100)
        webhookStatus = await orca.plugin.request('mock.setRoutes', { routes: capped })
        if (!webhookStatus.running) {
          webhookStatus = await orca.plugin.request('webhook.start', {})
        }
        activeTab = 'webhooks'
        serverSubTab = 'mocks'
        renderHeader()
        renderTabs()
        renderBody()
        showToast(
          webhookStatus.url
            ? `Mock server live at ${webhookStatus.url} with ${plural(capped.length, 'route')}`
            : `Loaded ${plural(capped.length, 'mock route')}`,
          'ok'
        )
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to start mock server', 'err')
        spinMockBtn.disabled = false
      }
    })

    rActions.append(createHttpBtn, spinMockBtn)
    resBox.append(rTitle, rActions)
    oaSec.content.append(resBox)
  }
  body.append(oaSec.details)

  // 2. Encrypted Secrets Section
  const secretKeys = workspace?.secretKeys || []
  const secCard = createDisclosureCard(
    'secrets',
    'Encrypted Secrets',
    String(secretKeys.length)
  )

  const secRow = document.createElement('div')
  secRow.className = 'row wrap'
  const skInp = document.createElement('input')
  skInp.type = 'text'
  skInp.className = 'mono'
  skInp.style.flex = '1 1 100px'
  skInp.placeholder = 'API_TOKEN'
  skInp.setAttribute('aria-label', 'Secret variable name')
  skInp.value = secretKeyDraft
  skInp.addEventListener('input', () => {
    secretKeyDraft = skInp.value
  })

  const svInp = document.createElement('input')
  svInp.type = 'password'
  svInp.className = 'mono'
  svInp.style.flex = '1.3 1 110px'
  svInp.placeholder = 'Secret value'
  svInp.setAttribute('aria-label', 'Secret value')
  svInp.value = secretValDraft
  svInp.addEventListener('input', () => {
    secretValDraft = svInp.value
  })

  const addSec = document.createElement('button')
  addSec.type = 'button'
  addSec.className = 'sm'
  addSec.textContent = 'Save Secret'
  addSec.addEventListener('click', async () => {
    if (!skInp.value.trim()) {
      showToast('Enter a secret variable name first.', 'warn')
      skInp.focus()
      return
    }
    addSec.disabled = true
    try {
      const kName = skInp.value.trim()
      await orca.plugin.request('secret.set', { key: kName, value: svInp.value })
      secretKeyDraft = ''
      secretValDraft = ''
      skInp.value = ''
      svInp.value = ''
      await refreshWorkspace(true)
      showToast(`Saved secret {{${kName}}} in encrypted store`, 'ok')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not store secret', 'err')
    } finally {
      addSec.disabled = false
    }
  })
  secRow.append(skInp, svInp, addSec)
  secCard.content.append(secRow)

  if (secretKeys.length === 0) {
    const hint = document.createElement('span')
    hint.className = 'muted'
    hint.textContent =
      'Reference saved keys as {{KEY}}. Values are stored encrypted and redacted from History and Agent briefs.'
    secCard.content.append(hint)
  } else {
    for (const key of secretKeys) {
      const r = document.createElement('div')
      r.className = 'row'
      const k = document.createElement('code')
      k.className = 'mono grow'
      k.textContent = `{{${key}}}`
      const del = document.createElement('button')
      del.type = 'button'
      del.className = 'sm danger'
      del.textContent = 'Delete'
      del.setAttribute('aria-label', `Delete secret ${key}`)
      del.addEventListener('click', async () => {
        const ok = await confirmActionDialog({
          title: `Delete secret {{${key}}}?`,
          message:
            'Encrypted secret values cannot be recovered after deletion. Requests referencing this variable will fail until re-added.',
          confirmLabel: 'Delete Secret',
          danger: true
        })
        if (!ok) return
        del.disabled = true
        try {
          await orca.plugin.request('secret.delete', { key })
          await refreshWorkspace(true)
          showToast(`Deleted secret {{${key}}}`, 'info')
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Failed to delete secret', 'err')
          del.disabled = false
        }
      })
      r.append(k, del)
      secCard.content.append(r)
    }
  }
  body.append(secCard.details)

  // 3. Active Environment Variables Preview + Per-Env Network Override (Proxy / CA / mTLS)
  const activeEnvName = workspace?.activeEnv || 'default'
  const activeProfile = (Array.isArray(workspace?.environments) ? workspace.environments : []).find((e) => e.name === activeEnvName)
  const activeCount = activeProfile ? Object.keys(activeProfile.variables).length : 0
  const envSec = createDisclosureCard(
    'active-env',
    `Active Env: ${activeEnvName}`,
    `${activeCount}`
  )
  if (activeProfile && activeCount > 0) {
    const pre = document.createElement('pre')
    pre.className = 'code-view'
    pre.style.maxBlockSize = '150px'
    pre.textContent = Object.entries(activeProfile.variables)
      .map(([k, v]) => {
        const sensitive = /(secret|token|key|password|passwd|auth)/i.test(k)
        return `${k} = ${sensitive ? '••••••••' : v}`
      })
      .join('\n')
    envSec.content.append(pre)
  } else {
    const hint = document.createElement('span')
    hint.className = 'muted'
    hint.textContent =
      'Reads .env, .env.local, .env.<stage>, and http-client.env.json from the active Orca worktree automatically.'
    envSec.content.append(hint)
  }

  const renderEnvNetworkOverrideDisclosure = (targetEnvName: string): HTMLDetailsElement => {
    const curOverride: EnvNetworkOverride | undefined =
      workspace?.envNetworkOverrides?.[targetEnvName] ||
      (Array.isArray(workspace?.environments) ? workspace.environments : []).find((e) => e.name === targetEnvName)?.network
    const hasCustom = Boolean(
      curOverride &&
        (curOverride.proxyUrl ||
          curOverride.bypassProxy ||
          curOverride.customCaPath ||
          curOverride.clientCertPath ||
          curOverride.clientKeyPath ||
          curOverride.allowInsecureLocalhost !== undefined)
    )

    const det = document.createElement('details')
    det.className = 'card-divider'
    const sum = document.createElement('summary')
    sum.className = 'row'
    sum.style.cursor = 'pointer'
    sum.style.fontSize = '0.75rem'
    sum.style.fontWeight = '600'
    sum.style.listStyle = 'none'
    const sumChev = createIcon('chevronRight', 13)
    const sumTxt = document.createElement('span')
    sumTxt.className = 'grow'
    sumTxt.textContent = `Network override (${targetEnvName}: Proxy / CA / mTLS)`
    sum.append(sumChev, createIcon('shield', 13), sumTxt)
    if (hasCustom) {
      const b = document.createElement('span')
      b.className = 'badge m-PUT'
      b.textContent = 'Custom'
      sum.append(b)
    }
    det.addEventListener('toggle', () => {
      const nextChev = createIcon(det.open ? 'chevronDown' : 'chevronRight', 13)
      if (sum.firstElementChild) sum.replaceChild(nextChev, sum.firstElementChild)
    })
    det.append(sum)

    const formBox = document.createElement('div')
    formBox.className = 'stack-sm'
    formBox.style.marginBlockStart = '8px'

    const makeField = (idPrefix: string, label: string, val: string, placeholder: string) => {
      const id = nextUid(idPrefix)
      const g = document.createElement('div')
      g.className = 'field-group'
      const l = document.createElement('label')
      l.htmlFor = id
      l.className = 'field-label'
      l.textContent = label
      const inp = document.createElement('input')
      inp.id = id
      inp.type = 'text'
      inp.className = 'mono'
      inp.value = val
      inp.placeholder = placeholder
      g.append(l, inp)
      return { g, inp }
    }

    const proxyF = makeField(
      'net-proxy',
      'Proxy URL',
      curOverride?.proxyUrl || '',
      'http://127.0.0.1:8888 (blank = inherit global)'
    )
    const caF = makeField(
      'net-ca',
      'Custom CA PEM path (workspace-relative)',
      curOverride?.customCaPath || '',
      './certs/ca.pem'
    )
    const certF = makeField(
      'net-cert',
      'Client mTLS Cert PEM path',
      curOverride?.clientCertPath || '',
      './certs/client.pem'
    )
    const keyF = makeField(
      'net-key',
      'Client mTLS Key PEM path',
      curOverride?.clientKeyPath || '',
      './certs/client.key'
    )

    const bypassRow = document.createElement('div')
    bypassRow.className = 'row'
    const bypassCb = document.createElement('input')
    bypassCb.type = 'checkbox'
    bypassCb.checked = Boolean(curOverride?.bypassProxy)
    const bypassWrap = createCheckboxHitbox(
      bypassCb,
      `Bypass global proxy for environment ${targetEnvName}`
    )
    const bypassTxt = document.createElement('span')
    bypassTxt.className = 'muted'
    bypassTxt.style.fontSize = '0.75rem'
    bypassTxt.textContent = 'Bypass global proxy for this environment'
    bypassRow.append(bypassWrap, bypassTxt)

    const insecRow = document.createElement('div')
    insecRow.className = 'row'
    const insecId = nextUid('net-insec')
    const insecLbl = document.createElement('label')
    insecLbl.htmlFor = insecId
    insecLbl.className = 'field-label grow'
    insecLbl.style.margin = '0'
    insecLbl.textContent = 'Localhost self-signed TLS'
    const insecSel = document.createElement('select')
    insecSel.id = insecId
    for (const [v, t] of [
      ['inherit', 'Inherit global'],
      ['true', 'Allow'],
      ['false', 'Strict verify']
    ]) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      o.selected =
        curOverride?.allowInsecureLocalhost === undefined
          ? v === 'inherit'
          : String(curOverride.allowInsecureLocalhost) === v
      insecSel.append(o)
    }
    insecRow.append(insecLbl, insecSel)

    const actRow = document.createElement('div')
    actRow.className = 'row wrap'
    const saveNetBtn = document.createElement('button')
    saveNetBtn.type = 'button'
    saveNetBtn.className = 'sm'
    saveNetBtn.textContent = 'Save Network Override'
    saveNetBtn.addEventListener('click', async () => {
      const override: EnvNetworkOverride = {}
      if (proxyF.inp.value.trim()) override.proxyUrl = proxyF.inp.value.trim()
      if (bypassCb.checked) override.bypassProxy = true
      if (caF.inp.value.trim()) override.customCaPath = caF.inp.value.trim()
      if (certF.inp.value.trim()) override.clientCertPath = certF.inp.value.trim()
      if (keyF.inp.value.trim()) override.clientKeyPath = keyF.inp.value.trim()
      if (insecSel.value === 'true') override.allowInsecureLocalhost = true
      else if (insecSel.value === 'false') override.allowInsecureLocalhost = false
      const payload = Object.keys(override).length > 0 ? override : null
      saveNetBtn.disabled = true
      try {
        await orca.plugin.request('env.saveNetworkOverride', {
          name: targetEnvName,
          override: payload
        })
        await refreshWorkspace(true)
        showToast(
          payload
            ? `Saved network override for "${targetEnvName}"`
            : `Cleared network override for "${targetEnvName}"`,
          'ok'
        )
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to save network override', 'err')
      } finally {
        saveNetBtn.disabled = false
      }
    })

    const clearNetBtn = document.createElement('button')
    clearNetBtn.type = 'button'
    clearNetBtn.className = 'sm ghost'
    clearNetBtn.textContent = 'Reset'
    clearNetBtn.disabled = !hasCustom
    clearNetBtn.addEventListener('click', async () => {
      clearNetBtn.disabled = true
      try {
        await orca.plugin.request('env.saveNetworkOverride', {
          name: targetEnvName,
          override: null
        })
        await refreshWorkspace(true)
        showToast(`Reset network override for "${targetEnvName}" to global settings`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to reset network override', 'err')
        clearNetBtn.disabled = false
      }
    })

    actRow.append(saveNetBtn, clearNetBtn)
    formBox.append(proxyF.g, bypassRow, caF.g, certF.g, keyF.g, insecRow, actRow)
    det.append(formBox)
    return det
  }

  envSec.content.append(renderEnvNetworkOverrideDisclosure(activeEnvName))
  body.append(envSec.details)

  // 4. Custom Environments Editor
  const rawCustomEntries = Object.entries(workspace?.customEnvs || {})
  const ceSec = createDisclosureCard(
    'custom-envs',
    'Custom Environments',
    String(rawCustomEntries.length)
  )

  for (const [envName, rawVars] of rawCustomEntries) {
    const envWrap = document.createElement('div')
    envWrap.className = 'stack-sm'

    const r = document.createElement('div')
    r.className = 'row'
    const lbl = document.createElement('span')
    lbl.className = 'mono truncate grow'
    lbl.textContent = `${envName} (${plural(Object.keys(rawVars).length, 'var')})`
    const loadBtn = document.createElement('button')
    loadBtn.type = 'button'
    loadBtn.className = 'sm ghost'
    loadBtn.textContent = 'Edit'
    loadBtn.addEventListener('click', () => {
      customEnvName = envName
      customEnvText = Object.entries(rawVars)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
      openEnvSections.add('custom-envs')
      renderBody()
    })
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'sm danger'
    delBtn.textContent = 'Delete'
    delBtn.setAttribute('aria-label', `Delete custom environment ${envName}`)
    delBtn.addEventListener('click', async () => {
      const ok = await confirmActionDialog({
        title: `Delete environment "${envName}"?`,
        message: `This permanently deletes custom environment "${envName}" and its ${plural(Object.keys(rawVars).length, 'variable')}.`,
        confirmLabel: 'Delete Environment',
        danger: true
      })
      if (!ok) return
      delBtn.disabled = true
      try {
        await orca.plugin.request('env.deleteCustom', { name: envName })
        await refreshWorkspace(true)
        showToast(`Deleted environment "${envName}"`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to delete environment', 'err')
        delBtn.disabled = false
      }
    })
    r.append(lbl, loadBtn, delBtn)
    envWrap.append(r)
    if (envName !== activeEnvName) {
      envWrap.append(renderEnvNetworkOverrideDisclosure(envName))
    }
    ceSec.content.append(envWrap)
  }

  const ceNameId = nextUid('ce-name')
  const ceNameLbl = document.createElement('label')
  ceNameLbl.htmlFor = ceNameId
  ceNameLbl.className = 'field-label'
  ceNameLbl.textContent = 'Environment name'
  const ceNameInp = document.createElement('input')
  ceNameInp.id = ceNameId
  ceNameInp.type = 'text'
  ceNameInp.className = 'mono'
  ceNameInp.value = customEnvName
  ceNameInp.placeholder = 'staging'
  ceNameInp.addEventListener('input', () => {
    customEnvName = ceNameInp.value
  })

  const ceVarsId = nextUid('ce-vars')
  const ceVarsLbl = document.createElement('label')
  ceVarsLbl.htmlFor = ceVarsId
  ceVarsLbl.className = 'field-label'
  ceVarsLbl.textContent = 'Variables (KEY=value per line)'
  const ceTa = document.createElement('textarea')
  ceTa.id = ceVarsId
  ceTa.className = 'code'
  ceTa.rows = 3
  ceTa.value = customEnvText
  ceTa.placeholder = 'baseUrl=https://staging.example.com\nAPI_VERSION=v2'
  ceTa.addEventListener('input', () => {
    customEnvText = ceTa.value
  })

  const ceSave = document.createElement('button')
  ceSave.type = 'button'
  ceSave.className = 'sm'
  ceSave.style.alignSelf = 'flex-start'
  ceSave.textContent = 'Save Custom Environment'
  ceSave.addEventListener('click', async () => {
    const name = customEnvName.trim()
    if (!name) {
      showToast('Enter an environment name first.', 'warn')
      ceNameInp.focus()
      return
    }
    const vars: Record<string, string> = {}
    let ignoredLines = 0
    for (const line of customEnvText.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq > 0) {
        const k = line.slice(0, eq).trim()
        if (k) vars[k] = line.slice(eq + 1).trim()
        else ignoredLines += 1
      } else {
        ignoredLines += 1
      }
    }
    if (workspace?.customEnvs && Object.prototype.hasOwnProperty.call(workspace.customEnvs, name)) {
      const ok = await confirmActionDialog({
        title: `Overwrite environment "${name}"?`,
        message: `A custom environment named "${name}" already exists. Replace its variables with the current editor contents?`,
        confirmLabel: 'Overwrite'
      })
      if (!ok) return
    }
    ceSave.disabled = true
    try {
      await orca.plugin.request('env.saveCustom', { name, variables: vars })
      await orca.plugin.request('env.select', { name })
      await refreshWorkspace(true)
      const extra = ignoredLines > 0 ? ` (${plural(ignoredLines, 'malformed line')} ignored)` : ''
      showToast(`Saved & selected environment "${name}"${extra}`, ignoredLines > 0 ? 'warn' : 'ok')
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save custom environment', 'err')
    } finally {
      ceSave.disabled = false
    }
  })

  ceSec.content.append(ceNameLbl, ceNameInp, ceVarsLbl, ceTa, ceSave)
  body.append(ceSec.details)

  // 5. Cookie Jar CRUD Manager
  const ckSec = createDisclosureCard('cookies', 'Cookie Jar', String(cookies.length))
  ckSec.content.append(
    renderCookiesView({
      state: cookiesState,
      cookies,
      onCookiesChanged: (nextCookies) => {
        cookies = nextCookies
        if (activeTab === 'import') renderBody()
      },
      onRequestRerender: () => {
        if (activeTab === 'import') renderBody()
      }
    })
  )
  body.append(ckSec.details)
}

function openOpenApiMockDialog(): void {
  const dlg = document.createElement('dialog')
  const titleId = nextUid('oa-mock-title')
  dlg.setAttribute('aria-labelledby', titleId)

  const form = document.createElement('form')
  form.method = 'dialog'
  form.className = 'dialog-body'

  const h1 = document.createElement('h1')
  h1.id = titleId
  h1.className = 'dialog-title'
  h1.textContent = 'Generate Mock Routes from OpenAPI'

  const hint = document.createElement('p')
  hint.className = 'dialog-hint'
  hint.textContent =
    'Paste OpenAPI 3.x or Swagger 2.0 YAML/JSON. Path parameters ({id}) become :id routes with realistic sample JSON responses.'

  const taId = nextUid('oa-mock-ta')
  const lbl = document.createElement('label')
  lbl.htmlFor = taId
  lbl.className = 'field-label'
  lbl.textContent = 'OpenAPI YAML or JSON'
  const ta = document.createElement('textarea')
  ta.id = taId
  ta.className = 'code'
  ta.rows = 7
  ta.placeholder = 'openapi: 3.0.3\npaths:\n  /users/{id}:\n    get:\n      responses:\n        "200": ...'
  ta.autofocus = true

  const errEl = document.createElement('div')
  errEl.className = 'field-error'
  errEl.setAttribute('role', 'alert')
  errEl.style.display = 'none'

  const footer = document.createElement('div')
  footer.className = 'row wrap'
  footer.style.justifyContent = 'flex-end'

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'submit'
  cancelBtn.value = 'cancel'
  cancelBtn.textContent = 'Cancel'

  const applyBtn = document.createElement('button')
  applyBtn.type = 'button'
  applyBtn.className = 'primary'
  applyBtn.textContent = 'Add Mock Routes'
  applyBtn.addEventListener('click', async () => {
    try {
      const generated = importOpenApiToMockRoutes(ta.value)
      errEl.style.display = 'none'
      applyBtn.disabled = true
      const capped = generated.slice(0, 100)
      webhookStatus = await orca.plugin.request('mock.setRoutes', {
        routes: [...webhookStatus.mockRoutes, ...capped].slice(0, 200)
      })
      dlg.close('applied')
      renderHeader()
      renderBody()
      showToast(
        generated.length > capped.length
          ? `Added first ${capped.length} of ${generated.length} OpenAPI mock routes`
          : `Generated ${plural(capped.length, 'mock route')} from OpenAPI`,
        'ok'
      )
    } catch (err) {
      errEl.style.display = ''
      errEl.textContent = err instanceof Error ? err.message : 'Failed to parse OpenAPI spec'
      applyBtn.disabled = false
    }
  })

  footer.append(cancelBtn, applyBtn)
  form.append(h1, hint, lbl, ta, errEl, footer)
  dlg.append(form)
  document.body.append(dlg)
  dlg.addEventListener('close', () => {
    dlg.returnValue = ''
    dlg.remove()
  })
  dlg.showModal()
}

function renderBody(): void {
  pendingBodyRerender = false
  pendingWebhookHitsRerender = false
  streamLogBoxEl = null
  streamStatusLabelEl = null
  streamClearBtnEl = null
  wsSendBtnEl = null
  streamConnBtnEl = null
  streamKindSwitcherEl = null
  sseLastEventIdInputEl = null
  sseEventPillsEl = null
  llmBoxEl = null
  llmBadgeEl = null
  llmMetaEl = null
  llmPreEl = null
  webhookHitsContainerEl = null
  quickUrlInputEl = null
  body.textContent = ''
  if (activeTab === 'files') renderFilesTab()
  else if (activeTab === 'history') renderHistoryTab()
  else if (activeTab === 'streams') renderStreamsTab()
  else if (activeTab === 'webhooks') renderWebhooksTab()
  else renderImportAndEnvTab()
}

function isEditingPanelInput(): boolean {
  const el = document.activeElement
  if (!el || !body.contains(el)) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
}

function isEditingWebhookHitsInput(): boolean {
  const el = document.activeElement
  if (!el || !webhookHitsContainerEl || !webhookHitsContainerEl.contains(el)) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
}

body.addEventListener('focusout', scheduleDeferredPanelFlush)

async function boot(): Promise<void> {
  try {
    renderHeader()
    renderTabs()
    renderBody()

    orca.plugin.on('cookies.updated', ({ cookies: next }) => {
      cookies = next
      if (activeTab === 'import') {
        if (isEditingPanelInput()) {
          if (!cookiesState.editing) refreshCookiesViewInPlace(cookies)
          pendingBodyRerender = true
        } else {
          renderBody()
        }
      }
    })

    orca.plugin.on('workspace.updated', (snap) => {
      workspace = snap
      renderHeader()
      renderTabs()
      if (activeTab === 'files' || activeTab === 'import') {
        if (isEditingPanelInput()) pendingBodyRerender = true
        else renderBody()
      }
    })

    orca.plugin.on('history.updated', (payload) => {
      if (Array.isArray(payload.entries)) {
        history = payload.entries.slice(0, 200)
        if (historyState.selectedId && !history.some((h) => h.id === historyState.selectedId)) {
          historyState.selectedId = history[0]?.id || ''
        }
        historyState.compareIds = historyState.compareIds.filter((id) =>
          history.some((h) => h.id === id)
        )
      } else if (payload.removedId) {
        const removedId = payload.removedId
        history = history.filter((h) => h.id !== removedId)
        if (historyState.selectedId === removedId) {
          historyState.selectedId = history[0]?.id || ''
        }
        historyState.compareIds = historyState.compareIds.filter((id) => id !== removedId)
      } else if (payload.latest) {
        const latest = payload.latest
        const existsIdx = history.findIndex((h) => h.id === latest.id)
        if (existsIdx >= 0) {
          history = history.map((h) => (h.id === latest.id ? latest : h))
        } else {
          history = [latest, ...history].slice(0, 200)
        }
        if (!historyState.selectedId) historyState.selectedId = latest.id
      }
      renderTabs()
      if (activeTab === 'history') {
        if (isEditingPanelInput()) {
          if (!refreshHistoryViewInPlace(history)) pendingBodyRerender = true
        } else {
          renderBody()
        }
      } else if (
        activeTab === 'files' &&
        isCurrentWorkspaceOnboardingEligible() &&
        !onboardingState.dismissed &&
        !isEditingPanelInput()
      ) {
        renderBody()
      }
    })

    orca.plugin.on('history.cleared', () => {
      history = []
      historyState.selectedId = ''
      historyState.compareIds = []
      renderTabs()
      if (activeTab === 'history') renderBody()
    })

    orca.plugin.on('stream.status', (status) => {
      const prev = streamConnections.find((c) => c.connectionId === status.connectionId)
      const stateOrProtoChanged =
        !prev ||
        prev.state !== status.state ||
        prev.protocol !== status.protocol ||
        prev.error !== status.error

      streamConnections = [
        status,
        ...streamConnections.filter((c) => c.connectionId !== status.connectionId)
      ].slice(0, MAX_STREAM_CONNECTIONS)
      if (status.lastEventId) {
        sseLastEventId = status.lastEventId
        if (sseLastEventIdInputEl && document.activeElement !== sseLastEventIdInputEl) {
          sseLastEventIdInputEl.value = sseLastEventId
        }
      }
      if (status.state === 'open') {
        activeStreamId = status.connectionId
        wsReconnectAttempt = 0
        if (wsReconnectTimer !== null) {
          window.clearTimeout(wsReconnectTimer)
          wsReconnectTimer = null
        }
      } else if (
        status.connectionId === activeStreamId &&
        status.kind === 'ws' &&
        (status.state === 'closed' || status.state === 'error')
      ) {
        if (!wsManualDisconnect && wsAutoReconnect) {
          scheduleWsReconnect()
        }
      }
      if (stateOrProtoChanged) {
        renderHeader()
        renderTabs()
      }
      if (activeTab === 'streams') {
        if (stateOrProtoChanged) {
          if (isEditingPanelInput()) {
            syncLiveStreamControls()
            pendingBodyRerender = true
          } else {
            renderBody()
          }
        } else {
          syncLiveStreamControls()
        }
      }
    })

    orca.plugin.on('stream.message', (msg) => {
      handleIncomingStreamMessage(msg)
    })

    orca.plugin.on('grpc.event', (ev) => {
      if (applyGrpcStreamEvent(grpcState, ev)) {
        if (ev.kind === 'open' || ev.kind === 'close' || ev.kind === 'error') {
          renderHeader()
          renderTabs()
        }
        if (activeTab === 'streams' && streamKind === 'grpc') {
          if (ev.kind === 'open' || ev.kind === 'close' || ev.kind === 'error') {
            grpcNeedsFullRender = true
          }
          if (grpcFeedRafId === null) {
            grpcFeedRafId = window.requestAnimationFrame(() => {
              grpcFeedRafId = null
              const needsFull = grpcNeedsFullRender
              grpcNeedsFullRender = false
              if (activeTab !== 'streams' || streamKind !== 'grpc') return
              if (needsFull) {
                if (isEditingPanelInput()) {
                  refreshGrpcFeedInPlace()
                  pendingBodyRerender = true
                } else {
                  renderBody()
                }
              } else if (!refreshGrpcFeedInPlace()) {
                if (isEditingPanelInput()) pendingBodyRerender = true
                else renderBody()
              }
            })
          }
        }
      }
    })

    orca.plugin.on('proxy.status', (status) => {
      applyProxyStatus(proxyState, status)
      renderHeader()
      renderTabs()
      if (activeTab === 'webhooks' && serverSubTab === 'proxy') {
        if (isEditingPanelInput()) {
          refreshProxyTrafficInPlace()
          pendingBodyRerender = true
        } else {
          renderBody()
        }
      }
    })

    orca.plugin.on('proxy.hit', (entry) => {
      applyProxyHit(proxyState, entry)
      renderHeader()
      renderTabs()
      if (activeTab === 'webhooks' && serverSubTab === 'proxy') {
        if (isEditingPanelInput()) {
          refreshProxyTrafficInPlace()
          pendingBodyRerender = true
        } else {
          renderBody()
        }
      }
    })

    orca.plugin.on('webhook.status', (status) => {
      // Broadcasts cap mockRoutes to <=64 KiB for Orca's 256 KiB post budget; preserve full editable routes already loaded via RPC
      webhookStatus =
        status.mockRoutesTruncated &&
        !webhookStatus.mockRoutesTruncated &&
        webhookStatus.mockRoutes.length > 0
          ? {
              ...status,
              mockRoutes: webhookStatus.mockRoutes,
              mockRoutesTruncated: false,
              totalMockRoutes: webhookStatus.mockRoutes.length
            }
          : status
      if (!selectedWebhookId && webhookStatus.hits[0]) {
        selectedWebhookId = webhookStatus.hits[0].id
      }
      renderHeader()
      renderTabs()
      if (ignoreNextWebhookStatusRender) {
        ignoreNextWebhookStatusRender = false
        if (activeTab === 'webhooks' && serverSubTab === 'webhooks') {
          if (isEditingWebhookHitsInput()) pendingWebhookHitsRerender = true
          else renderWebhookHitsSection()
        }
        return
      }
      if (
        ((activeTab === 'webhooks' && serverSubTab !== 'proxy') || activeTab === 'files') &&
        !isEditingPanelInput()
      ) {
        renderBody()
      } else if (activeTab === 'webhooks' && serverSubTab === 'webhooks') {
        if (isEditingWebhookHitsInput()) pendingWebhookHitsRerender = true
        else renderWebhookHitsSection()
        pendingBodyRerender = true
      } else if ((activeTab === 'webhooks' && serverSubTab !== 'proxy') || activeTab === 'files') {
        pendingBodyRerender = true
      }
    })

    orca.plugin.on('webhook.hit', (hit) => {
      webhookStatus = {
        ...webhookStatus,
        hits: [hit, ...webhookStatus.hits].slice(0, 50)
      }
      if (!selectedWebhookId) selectedWebhookId = hit.id
      renderHeader()
      renderTabs()
      if (activeTab === 'webhooks' && serverSubTab === 'webhooks') {
        if (isEditingWebhookHitsInput()) pendingWebhookHitsRerender = true
        else renderWebhookHitsSection()
      }
    })

    const [snapRes, histRes, whRes, stRes, ckRes, pxRes] = await Promise.allSettled([
      orca.plugin.request('workspace.snapshot', {}),
      orca.plugin.request('history.list', {}),
      orca.plugin.request('webhook.status', undefined),
      orca.plugin.request('stream.status', undefined),
      orca.plugin.request('cookies.list', undefined),
      orca.plugin.request('proxy.status', undefined)
    ])
    if (snapRes.status === 'fulfilled') {
      workspace = snapRes.value
      updateOnboardingEligibility()
    }
    if (histRes.status === 'fulfilled') {
      history = histRes.value.entries
      if (!historyState.selectedId && history[0]) historyState.selectedId = history[0].id
    }
    if (whRes.status === 'fulfilled') {
      webhookStatus = whRes.value
      if (!selectedWebhookId && webhookStatus.hits[0]) {
        selectedWebhookId = webhookStatus.hits[0].id
      }
    }
    if (stRes.status === 'fulfilled') {
      streamConnections = stRes.value.connections.slice(0, MAX_STREAM_CONNECTIONS)
      if (!activeStreamId && streamConnections[0]) {
        activeStreamId = streamConnections[0].connectionId
      }
      if (streamConnections[0]?.lastEventId && !sseLastEventId) {
        sseLastEventId = streamConnections[0].lastEventId
      }
    }
    if (ckRes.status === 'fulfilled') cookies = ckRes.value.cookies
    if (pxRes.status === 'fulfilled') applyProxyStatus(proxyState, pxRes.value)

    if ([snapRes, histRes, whRes, stRes, ckRes, pxRes].some((r) => r.status === 'rejected')) {
      showToast('Some panel services failed to initialize. Click Refresh to retry.', 'warn')
    }

    renderHeader()
    renderTabs()
    renderBody()
  } catch (err) {
    renderBootErrorCard(
      body,
      err instanceof Error ? err.message : 'Failed to initialize API Studio panel.',
      () => void boot()
    )
  }
}

window.addEventListener('pagehide', () => {
  quickAbort?.abort()
  cancelWsReconnect()
  streamConnectGen += 1
  if (llmRafId !== null) {
    window.cancelAnimationFrame(llmRafId)
    llmRafId = null
  }
  if (grpcFeedRafId !== null) {
    window.cancelAnimationFrame(grpcFeedRafId)
    grpcFeedRafId = null
  }
  for (const timer of mockRouteDebounceTimers.values()) {
    window.clearTimeout(timer)
  }
  mockRouteDebounceTimers.clear()
  const activeConn = getActiveStreamConn()
  if (activeConn) {
    wsManualDisconnect = true
    activeStreamId = ''
    void orca.plugin
      .request('stream.disconnect', { connectionId: activeConn.connectionId })
      .catch(() => {})
  }
  grpcState.activeAbort?.abort()
  if (grpcState.activeStreamId) {
    const sid = grpcState.activeStreamId
    grpcState.activeStreamId = null
    void orca.plugin.request('grpc.streamClose', { streamId: sid }).catch(() => {})
  }
})

void boot()
