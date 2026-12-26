import type {
  AgentHandoffGoal,
  GraphqlSchemaSummary,
  HistoryEntry,
  HttpRequestBlock,
  HttpResponseRecord,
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
      input?: { refresh?: boolean }
      output: WorkspaceSnapshot
    }
    'workspace.openFile': {
      input: { relativePath: string }
      output: { opened: boolean }
    }
    'workspace.createHttpFile': {
      input: { fileName: string; content: string; open?: boolean }
      output: { relativePath: string; opened: boolean }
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
    'secret.set': {
      input: { key: string; value: string }
      output: { ok: true; secretKeys: string[] }
    }
    'secret.delete': {
      input: { key: string }
      output: { ok: true; secretKeys: string[] }
    }
    'http.send': {
      input: {
        request: HttpRequestBlock
        fileVariables?: Record<string, string>
        envName?: string
        timeoutMs?: number
      }
      output: { entry: HistoryEntry; response: HttpResponseRecord }
    }
    'http.sendFromFile': {
      input: { relativePath: string; requestIndex: number; envName?: string }
      output: { entry: HistoryEntry; response: HttpResponseRecord }
    }
    'history.list': {
      input?: { limit?: number }
      output: { entries: HistoryEntry[] }
    }
    'history.clear': {
      output: { ok: true }
    }
    'history.delete': {
      input: { id: string }
      output: { ok: true }
    }
    'stream.connect': {
      input: {
        kind: 'ws' | 'sse'
        url: string
        headers?: Record<string, string>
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
      input?: {
        port?: number
        replyStatus?: number
        replyContentType?: string
        replyBody?: string
      }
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
        envName?: string
        fileVariables?: Record<string, string>
      }
      output: GraphqlSchemaSummary
    }
  }

  interface PluginPanelEvents {
    'workspace.updated': WorkspaceSnapshot
    'history.updated': { latest: HistoryEntry; total: number }
    'stream.status': StreamStatus
    'stream.message': StreamMessage
    'webhook.status': WebhookServerStatus
    'webhook.hit': WebhookHit
  }
}
