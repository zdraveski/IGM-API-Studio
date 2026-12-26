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

export interface HttpRequestBlock {
  id: string
  name: string
  method: HttpMethod
  url: string
  headers: KeyValueRow[]
  body: string
  auth: AuthConfig
  expects: ExpectRule[]
  captures?: CaptureRule[]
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
  contentType: string
  sizeBytes: number
  timing: TimingBreakdown
  redirects: RedirectHop[]
  assertions: AssertionResult[]
  capturedVars?: Record<string, string>
  error?: string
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

export interface WebhookServerStatus {
  running: boolean
  port: number | null
  url: string | null
  replyStatus: number
  replyContentType: string
  replyBody: string
  hits: WebhookHit[]
}

export type AgentHandoffGoal = 'debug' | 'types' | 'tests' | 'explain'

export interface DiffLine {
  type: 'equal' | 'add' | 'remove'
  text: string
  leftLine?: number
  rightLine?: number
}
