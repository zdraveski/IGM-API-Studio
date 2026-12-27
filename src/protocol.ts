import type { ProtoSchema } from './shared/proto-parser'
import type {
  AgentHandoffGoal,
  AuthConfig,
  BenchmarkResult,
  CookieEntry,
  DiscoveredRoute,
  EffectiveAuthConfig,
  EnvNetworkOverride,
  GoldenSnapshot,
  GraphqlSchemaSummary,
  GraphqlSubEvent,
  GrpcCallResult,
  GrpcLoadedProto,
  GrpcReflectResult,
  GrpcStreamEvent,
  GrpcStreamMode,
  GrpcTransport,
  HistoryEntry,
  HttpRequestBlock,
  HttpResponseRecord,
  JwtAlgorithm,
  MockRouteRule,
  ProxyRecordedEntry,
  RecordingProxyStatus,
  RequestFocusTarget,
  StreamMessage,
  StreamStatus,
  WebhookHit,
  WebhookServerStatus,
  WorkspaceSnapshot
} from './shared/types'

export {}

declare module 'orca' {
  interface PluginRequests {
    'workspace.snapshot': {
      input: { refresh?: boolean } | undefined
      output: WorkspaceSnapshot
    }
    'workspace.openFile': {
      input: { relativePath: string }
      output: { opened: boolean }
    }
    'workspace.openRequest': {
      input: { relativePath: string; requestIndex: number; requestId?: string }
      output: { opened: boolean }
    }
    'editor.consumePendingFocus': {
      input:
        | {
            token?: string
            signatures?: { id: string; method: string; url: string; name: string }[]
          }
        | undefined
      output: { focus: RequestFocusTarget | null }
    }
    'workspace.createHttpFile': {
      input: { fileName: string; content: string; open?: boolean; overwrite?: boolean }
      output: { relativePath: string; opened: boolean }
    }
    'routes.scan': {
      output: { routes: DiscoveredRoute[] }
    }
    'routes.exportHttp': {
      input: { routes: DiscoveredRoute[]; baseUrl?: string; fileName?: string; overwrite?: boolean }
      output: { relativePath: string; opened: boolean; count: number }
    }
    'env.select': {
      input: { name: string }
      output: { activeEnv: string }
    }
    'env.saveCustom': {
      input: { name: string; variables: Record<string, string> }
      output: { ok: true }
    }
    'env.deleteCustom': {
      input: { name: string }
      output: { ok: true }
    }
    'env.saveNetworkOverride': {
      input: { name: string; override: EnvNetworkOverride | null }
      output: { ok: true }
    }
    'secret.set': {
      input: { key: string; value: string }
      output: { ok: true; secretKeys: string[] }
    }
    'secret.delete': {
      input: { key: string }
      output: { ok: true; secretKeys: string[] }
    }
    'cookies.list': {
      output: { cookies: CookieEntry[] }
    }
    'cookies.set': {
      input: {
        cookie: CookieEntry
        previous?: { domain: string; name: string; path: string }
      }
      output: { cookies: CookieEntry[] }
    }
    'cookies.delete': {
      input: { domain: string; name: string; path?: string }
      output: { cookies: CookieEntry[] }
    }
    'cookies.clear': {
      input: { domain?: string } | undefined
      output: { cookies: CookieEntry[] }
    }
    'http.send': {
      input: {
        request: HttpRequestBlock
        defaultAuth?: EffectiveAuthConfig
        fileVariables?: Record<string, string>
        envName?: string
        timeoutMs?: number
      }
      output: { entry: HistoryEntry; response: HttpResponseRecord }
    }
    'http.sendFromFile': {
      input: {
        relativePath: string
        requestIndex: number
        envName?: string
        runtimeVars?: Record<string, string>
      }
      output: { entry: HistoryEntry; response: HttpResponseRecord }
    }
    'http.benchmark': {
      input: {
        request: HttpRequestBlock
        defaultAuth?: EffectiveAuthConfig
        fileVariables?: Record<string, string>
        envName?: string
        count: number
        concurrency: number
      }
      output: BenchmarkResult
    }
    'history.list': {
      input: { limit?: number } | undefined
      output: { entries: HistoryEntry[] }
    }
    'history.clear': {
      input: { keepPinned?: boolean } | undefined
      output: { ok: true }
    }
    'history.delete': {
      input: { id: string }
      output: { ok: true }
    }
    'history.togglePin': {
      input: { id: string; pinned?: boolean }
      output: { ok: true; entry: HistoryEntry | null; entries: HistoryEntry[] }
    }
    'openapi.fetchUrl': {
      input: {
        url: string
        headers?: Record<string, string>
        auth?: AuthConfig
        envName?: string
        fileVariables?: Record<string, string>
      }
      output: {
        url: string
        title: string
        version: string
        specText: string
        httpText: string
        endpointCount: number
        mockRoutes: MockRouteRule[]
      }
    }
    'golden.list': {
      output: { snapshots: GoldenSnapshot[] }
    }
    'golden.save': {
      input: { snapshot: GoldenSnapshot }
      output: { snapshots: GoldenSnapshot[] }
    }
    'golden.delete': {
      input: { key: string }
      output: { snapshots: GoldenSnapshot[] }
    }
    'stream.connect': {
      input: {
        kind: 'ws' | 'sse'
        url: string
        headers?: Record<string, string>
        protocols?: string[]
        lastEventId?: string
        envName?: string
      }
      output: StreamStatus
    }
    'stream.send': {
      input: { connectionId: string; data: string }
      output: { ok: true }
    }
    'stream.disconnect': {
      input: { connectionId: string }
      output: { ok: true }
    }
    'stream.status': {
      output: { connections: StreamStatus[] }
    }
    'webhook.status': {
      output: WebhookServerStatus
    }
    'webhook.start': {
      input:
        | {
            port?: number
            replyStatus?: number
            replyContentType?: string
            replyBody?: string
          }
        | undefined
      output: WebhookServerStatus
    }
    'webhook.stop': {
      output: WebhookServerStatus
    }
    'webhook.updateReply': {
      input: {
        replyStatus: number
        replyContentType: string
        replyBody: string
      }
      output: WebhookServerStatus
    }
    'webhook.clearHits': {
      output: WebhookServerStatus
    }
    'mock.setRoutes': {
      input: { routes: MockRouteRule[] }
      output: WebhookServerStatus
    }
    'proxy.status': {
      output: RecordingProxyStatus
    }
    'proxy.start': {
      input: { port?: number } | undefined
      output: RecordingProxyStatus
    }
    'proxy.stop': {
      output: RecordingProxyStatus
    }
    'proxy.clear': {
      output: RecordingProxyStatus
    }
    'proxy.exportHttp': {
      input:
        | {
            entryIds?: string[]
            fileName?: string
            excludeStatic?: boolean
            overwrite?: boolean
          }
        | undefined
      output: { relativePath: string; opened: boolean; count: number }
    }
    'agent.handoff': {
      input: {
        goal: AgentHandoffGoal
        entry: HistoryEntry
        extraInstruction?: string
      }
      output: { launched: boolean; terminalId?: string; prompt: string; agent?: string; error?: string }
    }
    'agent.buildBrief': {
      input: {
        goal: AgentHandoffGoal
        entry: HistoryEntry
        extraInstruction?: string
      }
      output: { prompt: string }
    }
    'graphql.introspect': {
      input: {
        url: string
        headers?: Record<string, string>
        auth?: AuthConfig
        envName?: string
        fileVariables?: Record<string, string>
      }
      output: GraphqlSchemaSummary
    }
    'graphql.subStart': {
      input: {
        url: string
        query: string
        variables?: Record<string, unknown>
        operationName?: string
        headers?: Record<string, string>
        auth?: AuthConfig
        connectionParams?: Record<string, unknown>
        envName?: string
      }
      output: {
        subscriptionId: string
        url: string
        state: 'connecting'
      }
    }
    'graphql.subStop': {
      input: { subscriptionId: string }
      output: { ok: true }
    }
    'mcp.call': {
      input: {
        url: string
        method: string
        params?: Record<string, unknown>
        headers?: Record<string, string>
        sessionId?: string
        envName?: string
      }
      output: {
        ok: boolean
        status: number
        sessionId?: string
        result?: unknown
        error?: { code?: number; message: string; data?: unknown }
        latencyMs: number
        rawBody: string
      }
    }
    'auth.fetchOAuthToken': {
      input: {
        tokenUrl: string
        grantType: 'client_credentials' | 'refresh_token'
        clientId: string
        clientSecret?: string
        refreshToken?: string
        scope?: string
        audience?: string
        envName?: string
        fileVariables?: Record<string, string>
      }
      output: {
        ok: boolean
        tokenType: string
        expiresIn?: number
        expiresAt?: number
        scope?: string
        tokenPreview?: string
      }
    }
    'auth.startOAuthPkce': {
      input: {
        authUrl: string
        tokenUrl: string
        clientId: string
        clientSecret?: string
        redirectUri?: string
        scope?: string
        audience?: string
        envName?: string
        fileVariables?: Record<string, string>
      }
      output: {
        sessionId: string
        authorizeUrl: string
        callbackUrl: string
      }
    }
    'auth.awaitOAuthPkce': {
      input: {
        sessionId: string
      }
      output: {
        ok: boolean
        tokenType: string
        expiresIn?: number
        expiresAt?: number
        scope?: string
        tokenPreview?: string
      }
    }
    'auth.startOAuthDevice': {
      input: {
        deviceAuthUrl: string
        tokenUrl: string
        clientId: string
        clientSecret?: string
        scope?: string
        audience?: string
        envName?: string
        fileVariables?: Record<string, string>
      }
      output: {
        sessionId: string
        userCode: string
        verificationUri: string
        verificationUriComplete?: string
        expiresIn: number
        intervalSec: number
      }
    }
    'auth.pollOAuthDevice': {
      input: {
        sessionId: string
      }
      output: {
        status: 'pending' | 'slow_down' | 'authorized' | 'expired' | 'denied' | 'error'
        intervalSec?: number
        expiresAt?: number
        tokenType?: string
        expiresIn?: number
        scope?: string
        tokenPreview?: string
        error?: string
      }
    }
    'auth.signJwt': {
      input: {
        algorithm: JwtAlgorithm
        payload: Record<string, unknown>
        header?: Record<string, unknown>
        secret: string
        expiresInSec?: number
        envName?: string
        fileVariables?: Record<string, string>
      }
      output: {
        token: string
        header: Record<string, unknown>
        payload: Record<string, unknown>
        expiresAt?: number
      }
    }
    'grpc.call': {
      input: {
        targetUrl: string
        protoText?: string
        protoSchema?: ProtoSchema
        protoFilePath?: string
        serviceName: string
        methodName: string
        payloadJson: string
        metadata?: Record<string, string>
        transport?: GrpcTransport
        envName?: string
      }
      output: GrpcCallResult
    }
    'grpc.loadWorkspaceProto': {
      input: { relativePath: string }
      output: GrpcLoadedProto
    }
    'grpc.reflect': {
      input: {
        targetUrl: string
        metadata?: Record<string, string>
        envName?: string
      }
      output: GrpcReflectResult
    }
    'grpc.streamOpen': {
      input: {
        targetUrl: string
        protoText?: string
        protoSchema?: ProtoSchema
        protoFilePath?: string
        serviceName: string
        methodName: string
        initialPayloadJson?: string
        metadata?: Record<string, string>
        transport?: GrpcTransport
        envName?: string
      }
      output: {
        streamId: string
        mode: GrpcStreamMode
        fullPath: string
      }
    }
    'grpc.streamSend': {
      input: {
        streamId: string
        payloadJson: string
      }
      output: { ok: true; byteLength: number }
    }
    'grpc.streamHalfClose': {
      input: { streamId: string }
      output: { ok: true }
    }
    'grpc.streamClose': {
      input: { streamId: string }
      output: { ok: true }
    }
  }

  interface PluginPanelEvents {
    'workspace.updated': WorkspaceSnapshot
    'editor.focusRequest': RequestFocusTarget
    'history.updated': {
      latest?: HistoryEntry
      total: number
      entries?: HistoryEntry[]
      removedId?: string
    }
    'history.cleared': { ok: true }
    'cookies.updated': { cookies: CookieEntry[] }
    'stream.status': StreamStatus
    'stream.message': StreamMessage
    'webhook.status': WebhookServerStatus
    'webhook.hit': WebhookHit
    'grpc.event': GrpcStreamEvent
    'graphql.subEvent': GraphqlSubEvent
    'proxy.status': RecordingProxyStatus
    'proxy.hit': ProxyRecordedEntry
  }
}
