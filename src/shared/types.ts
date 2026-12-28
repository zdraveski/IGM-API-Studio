import type { ProtoSchema } from './proto-parser'

export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'

export type JwtAlgorithm = 'HS256' | 'HS384' | 'HS512' | 'RS256' | 'ES256'

export type AuthConfig =
  | { type: 'none' }
  | { type: 'inherit' }
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string }
  | { type: 'apikey'; key: string; value: string; in: 'header' | 'query' }
  | {
      type: 'oauth2'
      tokenUrl: string
      authUrl?: string
      deviceAuthUrl?: string
      redirectUri?: string
      grantType: 'client_credentials' | 'refresh_token' | 'authorization_code' | 'device_code'
      clientId: string
      clientSecret: string
      refreshToken?: string
      scope?: string
      audience?: string
    }
  | {
      type: 'aws-sigv4'
      accessKeyId: string
      secretAccessKey: string
      sessionToken?: string
      region: string
      service: string
      unsignedPayload?: boolean
    }
  | {
      type: 'digest'
      username: string
      password: string
      algorithm?: 'MD5' | 'SHA-256'
    }
  | {
      type: 'oauth1'
      consumerKey: string
      consumerSecret: string
      token?: string
      tokenSecret?: string
      signatureMethod?: 'HMAC-SHA1' | 'HMAC-SHA256'
    }

export type EffectiveAuthConfig = Exclude<AuthConfig, { type: 'inherit' }>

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

export type BodyKind = 'raw' | 'form' | 'multipart' | 'graphql' | 'binary'

export interface HttpRequestBlock {
  id: string
  name: string
  method: HttpMethod
  url: string
  headers: KeyValueRow[]
  pathParams?: KeyValueRow[]
  body: string
  bodyKind?: BodyKind
  binaryFilePath?: string
  formFields?: FormFieldRow[]
  auth: AuthConfig
  expects: ExpectRule[]
  captures?: CaptureRule[]
  preScript?: string
  postScript?: string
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
  subscriptions?: GraphqlFieldSummary[]
  types: { name: string; kind: string; fields: string[] }[]
}

export interface GraphqlSubEvent {
  subscriptionId: string
  kind: 'connecting' | 'connected' | 'next' | 'error' | 'complete' | 'closed'
  data?: string
  error?: string
  timestamp: number
}

export interface HttpDocument {
  variables: KeyValueRow[]
  requests: HttpRequestBlock[]
  preamble: string[]
  defaultAuth?: EffectiveAuthConfig
  parseWarnings?: string[]
}

export interface TimingBreakdown {
  dnsMs: number
  tcpMs: number
  tlsMs: number
  ttfbMs: number
  downloadMs: number
  totalMs: number
}

export type HttpTiming = TimingBreakdown

export interface TlsCertInfo {
  subject: string
  issuer: string
  validFrom?: string
  validTo: string
  daysRemaining: number
  protocol: string
  cipher: string
  sans: string[]
  authorized?: boolean
}

export type TlsInfo = TlsCertInfo

export interface SentWireSnapshot {
  method: string
  url: string
  headers: Record<string, string>
  bodyPreview: string
  bodyBytes: number
  truncated?: boolean
}

export interface ScriptLogEntry {
  level: 'log' | 'info' | 'warn' | 'error'
  phase: 'pre' | 'post'
  message: string
  timestamp: number
}

export interface ScriptRunResult {
  skipped?: boolean
  skippedReason?: string
  preDurationMs?: number
  postDurationMs?: number
  preError?: string
  postError?: string
  logs: ScriptLogEntry[]
}

export type ScriptExecutionSummary = ScriptRunResult

export interface AssertionResult {
  rule: string
  passed: boolean
  actual: string
}

export interface RedirectHop {
  status: number
  from: string
  to: string
  latencyMs?: number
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
  tlsInfo?: TlsCertInfo
  sentWire?: SentWireSnapshot
  scriptResult?: ScriptRunResult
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
  pinned?: boolean
  response: HttpResponseRecord
}

export interface WorkspaceHttpFile {
  relativePath: string
  fullPath: string
  name: string
  requestCount: number
  requests: { name: string; method: string; url: string }[]
}

export interface WorkspaceProtoFile {
  relativePath: string
  fullPath: string
  name: string
}

export interface WorkspaceGraphqlOperation {
  name: string
  kind: 'query' | 'mutation' | 'subscription'
}

export interface WorkspaceGraphqlFile {
  relativePath: string
  fullPath: string
  name: string
  operations: WorkspaceGraphqlOperation[]
}

export interface EnvNetworkOverride {
  proxyUrl?: string
  bypassProxy?: boolean
  customCaPath?: string
  clientCertPath?: string
  clientKeyPath?: string
  allowInsecureLocalhost?: boolean
}

export interface RequestFocusTarget {
  token: string
  relativePath: string
  requestIndex: number
  requestId?: string
  requestName?: string
  requestMethod?: HttpMethod
  requestUrl?: string
  requestCount?: number
  createdAt: number
}

export interface EnvironmentProfile {
  name: string
  source: 'dotenv' | 'http-client' | 'custom'
  variables: Record<string, string>
  network?: EnvNetworkOverride
}

export interface WorkspaceSnapshot {
  workspaceId: string | null
  workspaceName: string
  branch: string | null
  rootPath: string | null
  files: WorkspaceHttpFile[]
  protoFiles?: WorkspaceProtoFile[]
  graphqlFiles?: WorkspaceGraphqlFile[]
  environments: EnvironmentProfile[]
  customEnvs?: Record<string, Record<string, string>>
  envNetworkOverrides?: Record<string, EnvNetworkOverride>
  activeEnv: string
  secretKeys: string[]
  secretsAvailable: boolean
  allowScripts?: boolean
  warnings?: string[]
}

export interface StreamMessage {
  id: string
  connectionId: string
  direction: 'in' | 'out' | 'system'
  eventType?: string
  eventId?: string
  data: string
  timestamp: number
}

export interface StreamStatus {
  connectionId: string
  kind: 'ws' | 'sse'
  url: string
  state: 'connecting' | 'open' | 'closed' | 'error'
  protocol?: string
  lastEventId?: string
  error?: string
}

export interface StreamConnectOptions {
  kind: 'ws' | 'sse'
  url: string
  headers?: Record<string, string>
  protocols?: string[]
  lastEventId?: string
  allowInsecureLocalhost?: boolean
}

export interface ProxyRecordedEntry {
  id: string
  timestamp: number
  kind: 'http' | 'connect'
  method: string
  url: string
  host: string
  status: number
  durationMs: number
  requestHeaders: Record<string, string>
  requestBody: string
  responseHeaders: Record<string, string>
  responseBody: string
  sizeBytes: number
  truncated?: boolean
}

export interface RecordingProxyStatus {
  running: boolean
  port: number | null
  url: string | null
  totalCaptured: number
  entries: ProxyRecordedEntry[]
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
  mockRoutesTruncated?: boolean
  totalMockRoutes?: number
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

export type GrpcTransport = 'grpc' | 'grpc-web' | 'grpc-web-text'

export type GrpcStreamMode = 'unary' | 'server' | 'client' | 'bidi'

export interface GrpcLoadedProto {
  relativePath: string
  protoText: string
  schema: ProtoSchema
  importedFiles: string[]
  missingImports: string[]
}

export interface GrpcReflectResult {
  schema: ProtoSchema
  services: string[]
  protoPreview: string
  reflectionVersion: 'v1' | 'v1alpha'
}

export interface GrpcStreamEvent {
  streamId: string
  kind: 'open' | 'headers' | 'message' | 'trailers' | 'close' | 'error'
  payloadJson?: unknown
  rawHex?: string
  headers?: Record<string, string>
  trailers?: Record<string, string>
  grpcStatus?: number
  grpcStatusName?: string
  error?: string
  timestamp: number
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

export interface BenchmarkHistogramBucket {
  bucketLabel: string
  minMs: number
  maxMs: number
  count: number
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
  histogram?: BenchmarkHistogramBucket[]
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

export type CodegenTarget =
  | 'curl'
  | 'fetch'
  | 'node'
  | 'axios'
  | 'python'
  | 'python-httpx'
  | 'go'
  | 'rust'
  | 'php'
  | 'ruby'
  | 'csharp'
  | 'java'
  | 'httpie'
  | 'powershell'

export type ImportSourceKind =
  | 'curl'
  | 'postman'
  | 'openapi'
  | 'har'
  | 'insomnia'
  | 'bruno'
  | 'hoppscotch'

export type AgentHandoffGoal = 'debug' | 'types' | 'tests' | 'explain' | 'contract' | 'perf'

export interface DiffLine {
  type: 'equal' | 'add' | 'remove'
  text: string
  leftLine?: number
  rightLine?: number
}
