import * as http2 from 'node:http2'
import * as zlib from 'node:zlib'
import {
  decodeProtoMessage,
  encodeProtoMessage,
  parseProtoSchema
} from '../shared/proto-parser'
import type { GrpcCallResult } from '../shared/types'
import {
  isLocalHostname,
  loadWorkspacePemFile,
  resolveTemplateNode
} from './http-runner'

const MAX_GRPC_BODY_BYTES = 512 * 1024

const GRPC_STATUS_NAMES: Record<number, string> = {
  0: 'OK',
  1: 'CANCELLED',
  2: 'UNKNOWN',
  3: 'INVALID_ARGUMENT',
  4: 'DEADLINE_EXCEEDED',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  8: 'RESOURCE_EXHAUSTED',
  9: 'FAILED_PRECONDITION',
  10: 'ABORTED',
  11: 'OUT_OF_RANGE',
  12: 'UNIMPLEMENTED',
  13: 'INTERNAL',
  14: 'UNAVAILABLE',
  15: 'DATA_LOSS',
  16: 'UNAUTHENTICATED'
}

export interface GrpcCallOptions {
  targetUrl: string
  protoText: string
  serviceName: string
  methodName: string
  payloadJson: string
  metadata?: Record<string, string>
  variables: Record<string, string>
  timeoutMs: number
  allowInsecureLocalhost: boolean
  workspaceRoot?: string | null
  customCaPath?: string | null
  clientCertPath?: string | null
  clientKeyPath?: string | null
  signal?: AbortSignal
}

function safeDecodeGrpcMessage(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function gunzipBounded(compressed: Buffer, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const gunzip = zlib.createGunzip()
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    gunzip.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > maxBytes) {
        done = true
        gunzip.destroy()
        reject(new Error(`gRPC gzip response exceeded ${maxBytes} byte limit.`))
        return
      }
      chunks.push(chunk)
    })
    gunzip.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks))
    })
    gunzip.on('error', (err) => {
      if (!done) reject(err)
    })
    gunzip.end(compressed)
  })
}

export async function executeGrpcUnaryCall(options: GrpcCallOptions): Promise<GrpcCallResult> {
  const t0 = performance.now()
  const roundMs = (n: number) => Math.round(n * 10) / 10

  const resolvedTarget = resolveTemplateNode(options.targetUrl.trim(), options.variables)
  if (!resolvedTarget) {
    throw new Error('gRPC server URL is required (e.g. http://127.0.0.1:50051 or https://api.example.com).')
  }
  const normalizedUrl = /^https?:\/\//i.test(resolvedTarget)
    ? resolvedTarget
    : `http://${resolvedTarget}`
  const parsedUrl = new URL(normalizedUrl)
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported gRPC protocol: ${parsedUrl.protocol}`)
  }

  const schema = parseProtoSchema(options.protoText)
  const svc = schema.services.find(
    (s) => s.fullName === options.serviceName || s.name === options.serviceName
  )
  if (!svc) {
    throw new Error(`gRPC service "${options.serviceName}" not found in .proto schema.`)
  }
  const method = svc.methods.find((m) => m.name === options.methodName)
  if (!method) {
    throw new Error(`RPC method "${options.methodName}" not found in service "${svc.fullName}".`)
  }
  if (method.clientStreaming || method.serverStreaming) {
    throw new Error(
      `RPC ${method.fullPath} uses streaming; API Studio gRPC inspector currently supports unary RPCs.`
    )
  }

  let payloadObj: Record<string, unknown> = {}
  const trimmedPayload = (options.payloadJson || '').trim()
  if (trimmedPayload) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmedPayload)
    } catch (err) {
      throw new Error(
        `Invalid request JSON: ${err instanceof Error ? err.message : String(err)}`
      )
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('gRPC request payload must be a JSON object.')
    }
    payloadObj = parsed as Record<string, unknown>
  }

  const encoded = encodeProtoMessage(schema, method.inputType, payloadObj)
  const frame = Buffer.allocUnsafe(5 + encoded.byteLength)
  frame.writeUInt8(0, 0) // uncompressed flag
  frame.writeUInt32BE(encoded.byteLength, 1)
  Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength).copy(frame, 5)

  const ca = loadWorkspacePemFile(options.customCaPath, options.workspaceRoot, 'Custom CA file')
  const cert = loadWorkspacePemFile(
    options.clientCertPath,
    options.workspaceRoot,
    'Client certificate file'
  )
  const key = loadWorkspacePemFile(options.clientKeyPath, options.workspaceRoot, 'Client key file')

  const isHttps = parsedUrl.protocol === 'https:'
  const connectOpts: http2.SecureClientSessionOptions = {}
  if (isHttps) {
    if (ca) connectOpts.ca = ca
    if (cert) connectOpts.cert = cert
    if (key) connectOpts.key = key
    if (options.allowInsecureLocalhost && isLocalHostname(parsedUrl.hostname)) {
      connectOpts.rejectUnauthorized = false
    }
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      grpcStatus: 1,
      grpcStatusName: 'CANCELLED',
      headers: {},
      trailers: {},
      latencyMs: 0,
      error: 'Request cancelled.'
    }
  }

  const reqHeaders: http2.OutgoingHttpHeaders = {
    ':method': 'POST',
    ':path': method.fullPath,
    'content-type': 'application/grpc',
    te: 'trailers',
    'grpc-accept-encoding': 'identity, gzip',
    'user-agent': 'orca-api-studio-grpc/1.2.0'
  }
  for (const [k, v] of Object.entries(options.metadata || {})) {
    const low = k.trim().toLowerCase()
    if (!low || low.startsWith(':') || low === 'content-type' || low === 'te') continue
    reqHeaders[low] = resolveTemplateNode(String(v), options.variables)
  }

  const client = http2.connect(parsedUrl.origin, connectOpts)

  return await new Promise<GrpcCallResult>((resolve) => {
    let settled = false
    let streamEnded = false
    let req: http2.ClientHttp2Stream | null = null
    const respHeaders: Record<string, string> = {}
    const respTrailers: Record<string, string> = {}
    const chunks: Buffer[] = []
    let totalBytes = 0
    let truncated = false

    const cleanup = () => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      try {
        req?.close()
      } catch {
        // ignore
      }
      try {
        client.destroy()
      } catch {
        // ignore
      }
    }

    const finish = (result: GrpcCallResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    const fail = (code: number, msg: string) => {
      finish({
        ok: false,
        grpcStatus: code,
        grpcStatusName: GRPC_STATUS_NAMES[code] || 'UNKNOWN',
        headers: respHeaders,
        trailers: respTrailers,
        latencyMs: roundMs(performance.now() - t0),
        error: msg
      })
    }

    const timer = setTimeout(() => {
      fail(4, `gRPC request timed out after ${options.timeoutMs}ms`)
    }, Math.max(200, options.timeoutMs))

    const onAbort = () => fail(1, 'Request cancelled.')
    options.signal?.addEventListener('abort', onAbort, { once: true })

    client.on('error', (err) => {
      if (!settled && !streamEnded) fail(14, err instanceof Error ? err.message : String(err))
    })
    client.on('goaway', (errorCode, lastStreamID) => {
      if (
        !settled &&
        !streamEnded &&
        (errorCode !== 0 || !req || req.id === undefined || lastStreamID < req.id)
      ) {
        fail(14, `HTTP/2 GOAWAY received (code ${errorCode}).`)
      }
    })
    client.on('close', () => {
      if (!settled && !streamEnded) {
        fail(14, 'gRPC HTTP/2 session closed before completing response.')
      }
    })

    req = client.request(reqHeaders)
    req.on('error', (err) => {
      if (!settled && !streamEnded) fail(14, err instanceof Error ? err.message : String(err))
    })
    req.on('close', () => {
      if (!settled && !streamEnded) {
        const rst = req?.rstCode ?? 0
        if (rst !== 0) {
          fail(rst === 8 ? 1 : 14, `gRPC stream reset by peer (HTTP/2 RST_STREAM code ${rst}).`)
        } else if (!respHeaders[':status']) {
          fail(14, 'gRPC stream closed without response headers.')
        }
      }
    })

    req.on('response', (hdrs) => {
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) respHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v)
      }
    })

    req.on('trailers', (trls) => {
      for (const [k, v] of Object.entries(trls)) {
        if (v !== undefined) respTrailers[k] = Array.isArray(v) ? v.join(', ') : String(v)
      }
    })

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.byteLength
      if (totalBytes <= MAX_GRPC_BODY_BYTES) {
        chunks.push(chunk)
      } else {
        truncated = true
        req?.close()
      }
    })

    req.on('end', () => {
      streamEnded = true
      void (async () => {
        const rst = req?.rstCode ?? 0
        if (rst !== 0) {
          fail(rst === 8 ? 1 : 14, `gRPC stream reset by peer (HTTP/2 RST_STREAM code ${rst}).`)
          return
        }
        if (respHeaders[':status'] === undefined) {
          fail(14, 'gRPC stream ended without HTTP/2 :status response header.')
          return
        }
        const rawStatusStr = respTrailers['grpc-status'] ?? respHeaders['grpc-status']
        const httpStatus = Number(respHeaders[':status'])
        const grpcStatus =
          rawStatusStr !== undefined && /^\d+$/.test(rawStatusStr.trim())
            ? Number(rawStatusStr.trim())
            : httpStatus >= 400
              ? 13
              : 0
        const rawMsg = respTrailers['grpc-message'] ?? respHeaders['grpc-message']
        const grpcMessage = rawMsg ? safeDecodeGrpcMessage(rawMsg) : undefined
        const combined = Buffer.concat(chunks)

        if (truncated) {
          fail(8, `gRPC response exceeded ${MAX_GRPC_BODY_BYTES} byte limit.`)
          return
        }

        let responseJson: unknown = undefined
        if (combined.byteLength > 0) {
          if (combined.byteLength < 5) {
            fail(13, `Truncated gRPC frame header (${combined.byteLength} bytes).`)
            return
          }
          const compressedFlag = combined.readUInt8(0)
          if (compressedFlag !== 0 && compressedFlag !== 1) {
            fail(13, `Unsupported gRPC compression flag: ${compressedFlag}.`)
            return
          }
          const msgLen = combined.readUInt32BE(1)
          if (5 + msgLen > combined.byteLength) {
            fail(
              13,
              `Truncated gRPC frame payload (expected ${msgLen} bytes, received ${combined.byteLength - 5}).`
            )
            return
          }
          let msgBuf: Buffer = combined.subarray(5, 5 + msgLen)
          if (compressedFlag === 1) {
            try {
              msgBuf = await gunzipBounded(msgBuf, MAX_GRPC_BODY_BYTES)
            } catch (err) {
              fail(13, err instanceof Error ? err.message : 'Failed to decompress gRPC payload.')
              return
            }
          }
          try {
            responseJson = decodeProtoMessage(schema, method.outputType, new Uint8Array(msgBuf))
          } catch (err) {
            fail(
              13,
              `Failed to decode Protobuf response (${method.outputType}): ${err instanceof Error ? err.message : String(err)}`
            )
            return
          }
        } else if (grpcStatus === 0 && httpStatus < 400) {
          responseJson = {}
        }

        const grpcStatusName = GRPC_STATUS_NAMES[grpcStatus] || `STATUS_${grpcStatus}`
        finish({
          ok: grpcStatus === 0 && httpStatus < 400,
          grpcStatus,
          grpcStatusName,
          ...(grpcMessage ? { grpcMessage } : {}),
          ...(responseJson !== undefined ? { responseJson } : {}),
          ...(combined.byteLength > 0 && combined.byteLength <= 4096
            ? { rawHex: combined.toString('hex') }
            : {}),
          headers: respHeaders,
          trailers: respTrailers,
          latencyMs: roundMs(performance.now() - t0),
          ...(grpcStatus !== 0
            ? { error: `gRPC ${grpcStatusName} (${grpcStatus})${grpcMessage ? `: ${grpcMessage}` : ''}` }
            : httpStatus >= 400
              ? { error: `HTTP ${httpStatus}` }
              : {})
        })
      })()
    })

    req.end(frame)
  })
}
