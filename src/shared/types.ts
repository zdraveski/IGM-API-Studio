export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'

export type AuthConfig =
  | { type: 'none' }
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | { type: 'apikey'; key: string; value: string; in: 'header' | 'query' }
  | {
      type: 'oauth2'
      tokenUrl: string
      authUrl?: string
      redirectUri?: string
      grantType: 'client_credentials' | 'refresh_token' | 'authorization_code'
      clientId: string
      clientSecret: string
      refreshToken?: string
      scope?: string
      audience?: string
    }

export interface KeyValueRow {
  key: string
  value: string
  enabled: boolean
}

export interface ExpectRule {
  raw: string
  kind: 'status' | 'header' | 'contains' | 'json' | 'time'
  target?: string
  operator?: '==' | '!=' | '<' | '<=' | '>' | '>=' | 'contains' | 'exists'
  expected: string
}

export interface CaptureRule {
  raw: string
  varName: string
  jsonPath: string
}

export interface FormFieldRow {
  key: string
  value: string
  kind: 'text' | 'file'
  enabled: boolean
}

export type BodyKind = 'raw' | 'form' | 'multipart' | 'graphql'

export interface HttpRequestBlock {
  id: string
  name: string
  method: HttpMethod
  url: string
  headers: KeyValueRow[]
  body: string
  bodyKind?: BodyKind
  formFields?: FormFieldRow[]
  auth: AuthConfig
  expects: ExpectRule[]
  captures?: CaptureRule[]
  sleepMs?: number
  retryCount?: number
  retryDelayMs?: number
  comments: string[]
}

export interface GraphqlFieldSummary {
  name: string
  description?: string
  args: { name: string; type: string }[]
  returnType: string
}

export interface GraphqlSchemaSummary {
  url: string
  queries: GraphqlFieldSummary[]
  mutations: GraphqlFieldSummary[]
  types: { name: string; kind: string; fields: string[] }[]
}

export interface HttpDocument {
  variables: KeyValueRow[]
  requests: HttpRequestBlock[]
  preamble: string[]
}

export interface TimingBreakdown {
  dnsMs: number
  tcpMs: number
  tlsMs: number
  ttfbMs: number
  downloadMs: number
  totalMs: number
}

export interface AssertionResult {
  rule: string
  passed: boolean
  actual: string
}

export interface RedirectHop {
  status: number
  from: string
  to: string
}

export interface HttpResponseRecord {
  ok: boolean
  status: number
  statusText: string
  url: string
  method: string
  headers: Record<string, string>
  body: string
  bodyTruncated: boolean
  isBinary?: boolean
  bodyBase64?: string
  contentType: string
  sizeBytes: number
  timing: TimingBreakdown
  redirects: RedirectHop[]
  assertions: AssertionResult[]
  capturedVars?: Record<string, string>
  attempts?: number
  error?: string
  errorHint?: string
  timestamp: number
}

export interface HistoryEntry {
  id: string
  name: string
  method: string
  url: string
  resolvedUrl: string
  requestHeaders: Record<string, string>
  requestBody: string
  envName: string
  workspaceName?: string
  sourceFile?: string
  requestIndex?: number
  response: HttpResponseRecord
}

export interface WorkspaceHttpFile {
  relativePath: string
  fullPath: string
  name: string
  requestCount: number
  requests: { name: string; method: string; url: string }[]
}

export interface EnvironmentProfile {
  name: string
  source: 'dotenv' | 'http-client' | 'custom'
  variables: Record<string, string>
}

export interface WorkspaceSnapshot {
  workspaceId: string | null
  workspaceName: string
  branch: string | null
  rootPath: string | null
  files: WorkspaceHttpFile[]
  environments: EnvironmentProfile[]
  customEnvs?: Record<string, Record<string, string>>
  activeEnv: string
  secretKeys: string[]
  secretsAvailable: boolean
}

export interface StreamMessage {
  id: string
  connectionId: string
  direction: 'in' | 'out' | 'system'
  eventType?: string
  data: string
  timestamp: number
}

export interface StreamStatus {
  connectionId: string
  kind: 'ws' | 'sse'
  url: string
  state: 'connecting' | 'open' | 'closed' | 'error'
  error?: string
}

export interface WebhookHit {
  id: string
  timestamp: number
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string>
  body: string
  remoteAddress: string
  responseStatus: number
}

export interface MockRouteRule {
  id: string
  enabled: boolean
  method: 'ANY' | HttpMethod
  pathPattern: string
  status: number
  delayMs: number
  contentType: string
  body: string
}

export interface WebhookServerStatus {
  running: boolean
  port: number | null
  url: string | null
  replyStatus: number
  replyContentType: string
  replyBody: string
  mockRoutes: MockRouteRule[]
  hits: WebhookHit[]
}

export interface CookieEntry {
  domain: string
  path: string
  name: string
  value: string
  secure: boolean
  httpOnly: boolean
  hostOnly?: boolean
  expiresAt?: number
}

export interface DiscoveredRoute {
  framework: 'OpenAPI' | 'Next.js' | 'Express/Hono' | 'FastAPI/Flask' | 'Go' | 'ASP.NET'
  method: HttpMethod
  path: string
  sourceFile: string
  name: string
  sampleBody?: string
}

export interface GrpcCallResult {
  ok: boolean
  grpcStatus: number
  grpcStatusName: string
  grpcMessage?: string
  responseJson?: unknown
  rawHex?: string
  headers: Record<string, string>
  trailers: Record<string, string>
  latencyMs: number
  error?: string
}

export interface BenchmarkResult {
  url: string
  method: string
  totalRequests: number
  concurrency: number
  okCount: number
  errorCount: number
  durationMs: number
  rps: number
  minMs: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  statusCounts: Record<string, number>
}

export interface GoldenSnapshot {
  key: string
  name: string
  method: string
  url: string
  status: number
  body: string
  savedAt: number
}

export interface ContractChange {
  severity: 'breaking' | 'non-breaking'
  path: string
  kind: 'removed' | 'added' | 'type-changed' | 'status-changed'
  expected: string
  actual: string
}

export interface ContractReport {
  goldenKey: string
  breakingCount: number
  nonBreakingCount: number
  changes: ContractChange[]
}

export type CodegenTarget = 'curl' | 'fetch' | 'axios' | 'python' | 'go' | 'powershell'

export type AgentHandoffGoal = 'debug' | 'types' | 'tests' | 'explain' | 'contract' | 'perf'

export interface DiffLine {
  type: 'equal' | 'add' | 'remove'
  text: string
  leftLine?: number
  rightLine?: number
}
