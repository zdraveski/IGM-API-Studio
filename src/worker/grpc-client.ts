import * as http from 'node:http'
import * as http2 from 'node:http2'
import * as https from 'node:https'
import * as zlib from 'node:zlib'
import {
  decodeFileDescriptorProtoWithDeps,
  decodeProtoMessage,
  encodeProtoMessage,
  mergeProtoSchemas,
  parseProtoSchema,
  type ProtoMethod,
  type ProtoSchema,
  schemaToProtoPreview,
  WELL_KNOWN_PROTO_SOURCES
} from '../shared/proto-parser'
import type {
  GrpcCallResult,
  GrpcReflectResult,
  GrpcStreamEvent,
  GrpcStreamMode,
  GrpcTransport
} from '../shared/types'
import {
  formatNetError,
  isLocalHostname,
  loadWorkspacePemFile,
  resolveTemplateNode
} from './http-runner'

const MAX_GRPC_BODY_BYTES = 512 * 1024
const MAX_GRPC_STREAM_FRAME_BYTES = 1024 * 1024
const MAX_GRPC_STREAM_MESSAGES = 500
const MAX_CONCURRENT_GRPC_STREAMS = 8
const MAX_REFLECT_FILES = 40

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

const REFLECTION_PROTO = `syntax = "proto3";
package grpc.reflection.v1;

message ServerReflectionRequest {
  string host = 1;
  string file_by_filename = 3;
  string file_containing_symbol = 4;
  string list_services = 7;
}

message ServerReflectionResponse {
  string valid_host = 1;
  FileDescriptorResponse file_descriptor_response = 4;
  ListServiceResponse list_services_response = 6;
  ErrorResponse error_response = 7;
}

message FileDescriptorResponse {
  repeated bytes file_descriptor_proto = 1;
}

message ListServiceResponse {
  repeated ServiceResponse service = 1;
}

message ServiceResponse {
  string name = 1;
}

message ErrorResponse {
  int32 error_code = 1;
  string error_message = 2;
}
`

const REFLECTION_SCHEMA: ProtoSchema = parseProtoSchema(REFLECTION_PROTO)

export interface GrpcTlsOptions {
  allowInsecureLocalhost: boolean
  workspaceRoot?: string | null
  customCaPath?: string | null
  clientCertPath?: string | null
  clientKeyPath?: string | null
}

export interface GrpcCallOptions extends GrpcTlsOptions {
  targetUrl: string
  protoText?: string
  protoSchema?: ProtoSchema
  serviceName: string
  methodName: string
  payloadJson: string
  metadata?: Record<string, string>
  transport?: GrpcTransport
  variables: Record<string, string>
  timeoutMs: number
  signal?: AbortSignal
}

export interface GrpcReflectOptions extends GrpcTlsOptions {
  targetUrl: string
  metadata?: Record<string, string>
  variables: Record<string, string>
  timeoutMs: number
  signal?: AbortSignal
}

export interface GrpcStreamOpenOptions extends GrpcTlsOptions {
  targetUrl: string
  protoText?: string
  protoSchema?: ProtoSchema
  serviceName: string
  methodName: string
  initialPayloadJson?: string
  metadata?: Record<string, string>
  transport?: GrpcTransport
  variables: Record<string, string>
  timeoutMs?: number
}

function roundMs(n: number): number {
  return Math.max(0, Math.round(n * 10) / 10)
}

function safeDecodeGrpcMessage(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function grpcStatusName(code: number): string {
  return GRPC_STATUS_NAMES[code] || `STATUS_${code}`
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

function parseTargetUrl(rawTarget: string, variables: Record<string, string>): URL {
  const resolvedTarget = resolveTemplateNode((rawTarget || '').trim(), variables)
  if (!resolvedTarget) {
    throw new Error(
      'gRPC server URL is required (e.g. http://127.0.0.1:50051 or https://api.example.com).'
    )
  }
  const normalizedUrl = /^https?:\/\//i.test(resolvedTarget)
    ? resolvedTarget
    : `http://${resolvedTarget}`
  const parsedUrl = new URL(normalizedUrl)
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported gRPC protocol: ${parsedUrl.protocol}`)
  }
  return parsedUrl
}

function resolveSchema(opts: { protoText?: string; protoSchema?: ProtoSchema }): ProtoSchema {
  if (opts.protoSchema && typeof opts.protoSchema === 'object') {
    return opts.protoSchema
  }
  if (typeof opts.protoText === 'string' && opts.protoText.trim()) {
    return parseProtoSchema(opts.protoText)
  }
  throw new Error('.proto schema text or loaded ProtoSchema is required.')
}

function findRpcMethod(
  schema: ProtoSchema,
  serviceName: string,
  methodName: string
): { serviceFullName: string; method: ProtoMethod } {
  const svc = schema.services.find((s) => s.fullName === serviceName || s.name === serviceName)
  if (!svc) {
    throw new Error(`gRPC service "${serviceName}" not found in .proto schema.`)
  }
  const method = svc.methods.find((m) => m.name === methodName)
  if (!method) {
    throw new Error(`RPC method "${methodName}" not found in service "${svc.fullName}".`)
  }
  return { serviceFullName: svc.fullName, method }
}

function parsePayloadObject(payloadJson: string | undefined): Record<string, unknown> {
  const trimmed = (payloadJson || '').trim()
  if (!trimmed) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    throw new Error(`Invalid request JSON: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('gRPC request payload must be a JSON object.')
  }
  return parsed as Record<string, unknown>
}

function frameGrpcMessage(encoded: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(5 + encoded.byteLength)
  frame.writeUInt8(0, 0)
  frame.writeUInt32BE(encoded.byteLength, 1)
  Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength).copy(frame, 5)
  return frame
}

function loadTlsMaterial(
  parsedUrl: URL,
  opts: GrpcTlsOptions
): { ca?: Buffer; cert?: Buffer; key?: Buffer; rejectUnauthorized?: boolean } {
  const ca = loadWorkspacePemFile(opts.customCaPath, opts.workspaceRoot, 'Custom CA file')
  const cert = loadWorkspacePemFile(
    opts.clientCertPath,
    opts.workspaceRoot,
    'Client certificate file'
  )
  const key = loadWorkspacePemFile(opts.clientKeyPath, opts.workspaceRoot, 'Client key file')
  const isHttps = parsedUrl.protocol === 'https:'
  const out: { ca?: Buffer; cert?: Buffer; key?: Buffer; rejectUnauthorized?: boolean } = {}
  if (isHttps) {
    if (ca) out.ca = ca
    if (cert) out.cert = cert
    if (key) out.key = key
    if (opts.allowInsecureLocalhost && isLocalHostname(parsedUrl.hostname)) {
      out.rejectUnauthorized = false
    }
  }
  return out
}

const RESERVED_METADATA_HEADERS = new Set([
  'content-type',
  'te',
  'accept',
  'content-length',
  'host',
  'x-grpc-web'
])

function buildSafeMetadata(
  metadata: Record<string, string> | undefined,
  variables: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(metadata || {})) {
    const low = k.trim().toLowerCase()
    if (!low || low.startsWith(':') || RESERVED_METADATA_HEADERS.has(low)) continue
    if (/[\r\n\0]/.test(low)) continue
    const resolved = resolveTemplateNode(String(v), variables).replace(/[\r\n\0]/g, '')
    out[low] = resolved
  }
  return out
}

interface ParsedLpmFrame {
  flag: number
  payload: Buffer
}

function extractLpmFrames(
  buf: Buffer,
  maxFrameBytes: number
): { frames: ParsedLpmFrame[]; remainder: Buffer } {
  const frames: ParsedLpmFrame[] = []
  let offset = 0
  while (buf.byteLength - offset >= 5) {
    const flag = buf.readUInt8(offset)
    const len = buf.readUInt32BE(offset + 1)
    if (len > maxFrameBytes) {
      throw new Error(`gRPC frame exceeded ${maxFrameBytes} byte limit (${len} bytes).`)
    }
    if (buf.byteLength - offset < 5 + len) break
    frames.push({
      flag,
      payload: Buffer.from(buf.subarray(offset + 5, offset + 5 + len))
    })
    offset += 5 + len
  }
  const remainder =
    offset === 0
      ? buf
      : offset >= buf.byteLength
        ? Buffer.alloc(0)
        : Buffer.from(buf.subarray(offset))
  return { frames, remainder }
}

function parseGrpcWebTrailers(buf: Buffer): Record<string, string> {
  const trailers: Record<string, string> = {}
  const text = buf.toString('utf8')
  for (const line of text.split(/\r?\n/)) {
    const sep = line.indexOf(':')
    if (sep <= 0) continue
    const k = line.slice(0, sep).trim().toLowerCase()
    const v = line.slice(sep + 1).trim()
    if (k) trailers[k] = v
  }
  return trailers
}

function decodeGrpcWebBase64Text(cleaned: string): Buffer {
  if (!cleaned) return Buffer.alloc(0)
  if (!cleaned.includes('=')) return Buffer.from(cleaned, 'base64')
  const parts: Buffer[] = []
  let segStart = 0
  for (let i = 0; i + 4 <= cleaned.length; i += 4) {
    if (cleaned[i + 2] === '=' || cleaned[i + 3] === '=') {
      parts.push(Buffer.from(cleaned.slice(segStart, i + 4), 'base64'))
      segStart = i + 4
    }
  }
  if (segStart < cleaned.length) {
    parts.push(Buffer.from(cleaned.slice(segStart), 'base64'))
  }
  if (parts.length === 0) return Buffer.alloc(0)
  return parts.length === 1 ? parts[0] : Buffer.concat(parts)
}

class Base64StreamDecoder {
  private pending = ''

  push(chunk: Buffer): Buffer {
    const cleaned = chunk.toString('ascii').replace(/\s+/g, '')
    if (!cleaned) return Buffer.alloc(0)
    this.pending += cleaned
    const usable = Math.floor(this.pending.length / 4) * 4
    if (usable === 0) return Buffer.alloc(0)
    const slice = this.pending.slice(0, usable)
    this.pending = this.pending.slice(usable)
    return decodeGrpcWebBase64Text(slice)
  }

  flush(): Buffer {
    if (!this.pending) return Buffer.alloc(0)
    const rest = this.pending
    this.pending = ''
    return decodeGrpcWebBase64Text(rest)
  }
}

function getStreamMode(method: ProtoMethod): GrpcStreamMode {
  if (method.clientStreaming && method.serverStreaming) return 'bidi'
  if (method.clientStreaming) return 'client'
  if (method.serverStreaming) return 'server'
  return 'unary'
}

// --- gRPC-Web Unary Execution ---

async function executeGrpcWebUnaryCall(
  options: GrpcCallOptions,
  parsedUrl: URL,
  schema: ProtoSchema,
  method: ProtoMethod,
  frame: Buffer,
  t0: number
): Promise<GrpcCallResult> {
  const isText = options.transport === 'grpc-web-text'
  const ct = isText ? 'application/grpc-web-text+proto' : 'application/grpc-web+proto'
  const wireBody = isText ? Buffer.from(frame.toString('base64'), 'ascii') : frame
  const tlsOpts = loadTlsMaterial(parsedUrl, options)
  const meta = buildSafeMetadata(options.metadata, options.variables)

  const basePath = parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/+$/, '')
  const reqPath = `${basePath}${method.fullPath}`

  const headers: http.OutgoingHttpHeaders = {
    'content-type': ct,
    accept: ct,
    'x-grpc-web': '1',
    'content-length': String(wireBody.byteLength),
    'user-agent': 'orca-api-studio-grpc-web/2.0.0',
    ...meta
  }

  const isHttps = parsedUrl.protocol === 'https:'
  const transportMod = isHttps ? https : http

  return await new Promise<GrpcCallResult>((resolve) => {
    let settled = false
    const respHeaders: Record<string, string> = {}
    const respTrailers: Record<string, string> = {}
    const chunks: Buffer[] = []
    let totalBytes = 0
    let truncated = false

    const finish = (res: GrpcCallResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve(res)
    }

    const fail = (code: number, msg: string) => {
      finish({
        ok: false,
        grpcStatus: code,
        grpcStatusName: grpcStatusName(code),
        headers: respHeaders,
        trailers: respTrailers,
        latencyMs: roundMs(performance.now() - t0),
        error: msg
      })
    }

    const reqOpts: https.RequestOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
      path: reqPath,
      method: 'POST',
      headers,
      ...(isHttps ? tlsOpts : {})
    }

    const req = transportMod.request(reqOpts, (res) => {
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined) respHeaders[k] = Array.isArray(v) ? v.join(', ') : v
      }
      const httpStatus = res.statusCode ?? 0
      respHeaders[':status'] = String(httpStatus)

      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.byteLength
        if (totalBytes <= MAX_GRPC_BODY_BYTES * 2) {
          chunks.push(chunk)
        } else {
          truncated = true
          res.destroy()
        }
      })

      res.on('error', (err) => {
        if (!settled) fail(14, formatNetError(err))
      })

      res.on('end', () => {
        void (async () => {
          if (settled) return
          if (truncated) {
            fail(8, `gRPC-Web response exceeded ${MAX_GRPC_BODY_BYTES} byte limit.`)
            return
          }
          const rawBuf = Buffer.concat(chunks)
          const resCt = (respHeaders['content-type'] || '').toLowerCase()
          const decodeAsText = resCt.includes('grpc-web-text') || (!resCt && isText)
          const binaryBuf = decodeAsText
            ? decodeGrpcWebBase64Text(rawBuf.toString('ascii').replace(/\s+/g, ''))
            : rawBuf

          let responseJson: unknown = undefined
          let rawDataBytes: Buffer | null = null
          try {
            const { frames, remainder } = extractLpmFrames(binaryBuf, MAX_GRPC_BODY_BYTES)
            if (remainder.byteLength > 0 && (httpStatus < 400 || frames.length > 0)) {
              fail(
                13,
                `Truncated trailing gRPC-Web frame (${remainder.byteLength} leftover bytes).`
              )
              return
            }
            for (const f of frames) {
              const isTrailer = (f.flag & 0x80) !== 0
              const isCompressed = (f.flag & 0x01) !== 0
              const payloadBuf = isCompressed
                ? await gunzipBounded(f.payload, MAX_GRPC_BODY_BYTES)
                : f.payload
              if (isTrailer) {
                Object.assign(respTrailers, parseGrpcWebTrailers(payloadBuf))
              } else if (responseJson === undefined) {
                rawDataBytes = payloadBuf
                responseJson = decodeProtoMessage(
                  schema,
                  method.outputType,
                  new Uint8Array(payloadBuf)
                )
              }
            }
          } catch (err) {
            fail(13, err instanceof Error ? err.message : 'Failed to parse gRPC-Web response.')
            return
          }

          const rawStatusStr = respTrailers['grpc-status'] ?? respHeaders['grpc-status']
          const grpcStatus =
            rawStatusStr !== undefined && /^\d+$/.test(rawStatusStr.trim())
              ? Number(rawStatusStr.trim())
              : httpStatus >= 400
                ? 13
                : 0
          const rawMsg = respTrailers['grpc-message'] ?? respHeaders['grpc-message']
          const grpcMessage = rawMsg ? safeDecodeGrpcMessage(rawMsg) : undefined

          if (responseJson === undefined && grpcStatus === 0 && httpStatus < 400) {
            responseJson = {}
          }

          const stName = grpcStatusName(grpcStatus)
          finish({
            ok: grpcStatus === 0 && httpStatus < 400,
            grpcStatus,
            grpcStatusName: stName,
            ...(grpcMessage ? { grpcMessage } : {}),
            ...(responseJson !== undefined ? { responseJson } : {}),
            ...(rawDataBytes && rawDataBytes.byteLength > 0 && rawDataBytes.byteLength <= 4096
              ? { rawHex: rawDataBytes.toString('hex') }
              : {}),
            headers: respHeaders,
            trailers: respTrailers,
            latencyMs: roundMs(performance.now() - t0),
            ...(grpcStatus !== 0
              ? { error: `gRPC ${stName} (${grpcStatus})${grpcMessage ? `: ${grpcMessage}` : ''}` }
              : httpStatus >= 400
                ? { error: `HTTP ${httpStatus}` }
                : {})
          })
        })()
      })
    })

    const timer = setTimeout(() => {
      req.destroy()
      fail(4, `gRPC-Web request timed out after ${options.timeoutMs}ms`)
    }, Math.max(200, options.timeoutMs))

    const onAbort = () => {
      req.destroy()
      fail(1, 'Request cancelled.')
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    req.on('error', (err) => {
      if (!settled) fail(14, formatNetError(err))
    })

    req.end(wireBody)
  })
}

// --- Native HTTP/2 Unary Execution (backward-compatible + protoSchema + gRPC-Web dispatch) ---

export async function executeGrpcUnaryCall(options: GrpcCallOptions): Promise<GrpcCallResult> {
  const t0 = performance.now()
  const parsedUrl = parseTargetUrl(options.targetUrl, options.variables)
  const schema = resolveSchema(options)
  const { method } = findRpcMethod(schema, options.serviceName, options.methodName)

  if (method.clientStreaming || method.serverStreaming) {
    throw new Error(
      `RPC ${method.fullPath} uses streaming; use grpc.streamOpen for streaming RPCs.`
    )
  }

  const payloadObj = parsePayloadObject(options.payloadJson)
  const encoded = encodeProtoMessage(schema, method.inputType, payloadObj)
  const frame = frameGrpcMessage(encoded)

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

  if (options.transport === 'grpc-web' || options.transport === 'grpc-web-text') {
    return await executeGrpcWebUnaryCall(options, parsedUrl, schema, method, frame, t0)
  }

  const connectOpts: http2.SecureClientSessionOptions = loadTlsMaterial(parsedUrl, options)
  const basePath = parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/+$/, '')
  const reqHeaders: http2.OutgoingHttpHeaders = {
    ':method': 'POST',
    ':path': `${basePath}${method.fullPath}`,
    'content-type': 'application/grpc',
    te: 'trailers',
    'grpc-accept-encoding': 'identity, gzip',
    'user-agent': 'orca-api-studio-grpc/2.0.0',
    ...buildSafeMetadata(options.metadata, options.variables)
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
        grpcStatusName: grpcStatusName(code),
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
      if (!settled && !streamEnded) fail(14, formatNetError(err))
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
      if (!settled && !streamEnded) fail(14, formatNetError(err))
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
          if (5 + msgLen < combined.byteLength) {
            const extraBytes = combined.byteLength - (5 + msgLen)
            fail(13, `Truncated trailing gRPC frame (${extraBytes} leftover bytes).`)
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

        const stName = grpcStatusName(grpcStatus)
        finish({
          ok: grpcStatus === 0 && httpStatus < 400,
          grpcStatus,
          grpcStatusName: stName,
          ...(grpcMessage ? { grpcMessage } : {}),
          ...(responseJson !== undefined ? { responseJson } : {}),
          ...(combined.byteLength > 0 && combined.byteLength <= 4096
            ? { rawHex: combined.toString('hex') }
            : {}),
          headers: respHeaders,
          trailers: respTrailers,
          latencyMs: roundMs(performance.now() - t0),
          ...(grpcStatus !== 0
            ? { error: `gRPC ${stName} (${grpcStatus})${grpcMessage ? `: ${grpcMessage}` : ''}` }
            : httpStatus >= 400
              ? { error: `HTTP ${httpStatus}` }
              : {})
        })
      })()
    })

    req.end(frame)
  })
}

// --- Zero-Dep gRPC Server Reflection (v1 with automatic v1alpha fallback) ---

const UNIMPLEMENTED_SENTINEL = '__GRPC_REFLECTION_UNIMPLEMENTED__'

async function reflectViaVersion(
  parsedUrl: URL,
  version: 'v1' | 'v1alpha',
  options: GrpcReflectOptions
): Promise<GrpcReflectResult> {
  if (options.signal?.aborted) {
    throw new Error('Reflection cancelled.')
  }

  const rpcPath =
    version === 'v1'
      ? '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo'
      : '/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo'

  const connectOpts: http2.SecureClientSessionOptions = loadTlsMaterial(parsedUrl, options)
  const basePath = parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/+$/, '')
  const reqHeaders: http2.OutgoingHttpHeaders = {
    ':method': 'POST',
    ':path': `${basePath}${rpcPath}`,
    'content-type': 'application/grpc',
    te: 'trailers',
    'grpc-accept-encoding': 'identity, gzip',
    'user-agent': 'orca-api-studio-grpc/2.0.0',
    ...buildSafeMetadata(options.metadata, options.variables)
  }

  const client = http2.connect(parsedUrl.origin, connectOpts)
  const stream = client.request(reqHeaders)

  let buf: Buffer = Buffer.alloc(0)
  let closed = false
  let closeError: Error | null = null
  let respHttpStatus: number | undefined
  let respGrpcStatus: number | undefined
  let respGrpcMessage: string | undefined

  const responseQueue: Record<string, unknown>[] = []
  const waiters: {
    resolve: (msg: Record<string, unknown>) => void
    reject: (err: Error) => void
  }[] = []
  let decodeChain: Promise<void> = Promise.resolve()

  const rejectAllWaiters = (err: Error) => {
    closeError = closeError || err
    while (waiters.length > 0) {
      waiters.shift()!.reject(err)
    }
  }

  const teardown = () => {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    try {
      stream.close()
    } catch {
      // ignore
    }
    try {
      client.destroy()
    } catch {
      // ignore
    }
  }

  const timer = setTimeout(() => {
    closed = true
    rejectAllWaiters(new Error(`gRPC reflection timed out after ${options.timeoutMs}ms`))
    teardown()
  }, Math.max(500, options.timeoutMs))

  const onAbort = () => {
    closed = true
    rejectAllWaiters(new Error('Reflection cancelled.'))
    teardown()
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const readGrpcStatusFromHeaders = (hdrs: http2.IncomingHttpHeaders) => {
    if (hdrs[':status'] !== undefined) respHttpStatus = Number(hdrs[':status'])
    const rawGs = hdrs['grpc-status']
    if (rawGs !== undefined) {
      const s = Array.isArray(rawGs) ? rawGs[0] : String(rawGs)
      if (/^\d+$/.test(s.trim())) respGrpcStatus = Number(s.trim())
    }
    const rawGm = hdrs['grpc-message']
    if (rawGm !== undefined) {
      respGrpcMessage = safeDecodeGrpcMessage(Array.isArray(rawGm) ? rawGm[0] : String(rawGm))
    }
  }

  stream.on('response', (hdrs) => readGrpcStatusFromHeaders(hdrs))
  stream.on('trailers', (trls) => readGrpcStatusFromHeaders(trls))

  stream.on('data', (chunk: Buffer) => {
    buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk])
    try {
      const { frames, remainder } = extractLpmFrames(buf, MAX_GRPC_STREAM_FRAME_BYTES)
      buf = remainder
      for (const f of frames) {
        decodeChain = decodeChain
          .then(async () => {
            if (closeError) return
            const payloadBuf =
              (f.flag & 0x01) !== 0
                ? await gunzipBounded(f.payload, MAX_GRPC_STREAM_FRAME_BYTES)
                : f.payload
            const msg = decodeProtoMessage(
              REFLECTION_SCHEMA,
              'ServerReflectionResponse',
              new Uint8Array(payloadBuf)
            )
            const waiter = waiters.shift()
            if (waiter) waiter.resolve(msg)
            else responseQueue.push(msg)
          })
          .catch((err) => {
            rejectAllWaiters(err instanceof Error ? err : new Error(String(err)))
          })
      }
    } catch (err) {
      rejectAllWaiters(err instanceof Error ? err : new Error(String(err)))
    }
  })

  let streamDoneHandled = false
  const onStreamDone = () => {
    closed = true
    if (streamDoneHandled) return
    streamDoneHandled = true
    void decodeChain.finally(() => {
      if (respGrpcStatus === 12 || respHttpStatus === 404) {
        const err = new Error(UNIMPLEMENTED_SENTINEL)
        rejectAllWaiters(err)
        return
      }
      if (respGrpcStatus !== undefined && respGrpcStatus !== 0) {
        rejectAllWaiters(
          new Error(
            `gRPC reflection error ${grpcStatusName(respGrpcStatus)} (${respGrpcStatus})${respGrpcMessage ? `: ${respGrpcMessage}` : ''}`
          )
        )
        return
      }
      if (buf.byteLength > 0) {
        rejectAllWaiters(
          new Error(`Truncated trailing gRPC reflection frame (${buf.byteLength} leftover bytes).`)
        )
        return
      }
      rejectAllWaiters(new Error('gRPC reflection stream closed before completing response.'))
    })
  }

  stream.on('end', onStreamDone)
  stream.on('close', onStreamDone)
  stream.on('error', (err) => {
    closed = true
    rejectAllWaiters(new Error(formatNetError(err)))
  })
  client.on('error', (err) => {
    closed = true
    rejectAllWaiters(new Error(formatNetError(err)))
  })

  const sendAndReceive = async (reqObj: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (closeError) throw closeError
    const encoded = encodeProtoMessage(REFLECTION_SCHEMA, 'ServerReflectionRequest', reqObj)
    stream.write(frameGrpcMessage(encoded))
    if (responseQueue.length > 0) {
      return responseQueue.shift()!
    }
    if (closed) {
      throw closeError || new Error('gRPC reflection stream closed.')
    }
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      waiters.push({ resolve, reject })
    })
  }

  try {
    const listResp = await sendAndReceive({
      host: parsedUrl.hostname,
      list_services: '*'
    })
    const listErr = listResp.error_response as { error_code?: number; error_message?: string } | undefined
    if (listErr && listErr.error_code) {
      if (listErr.error_code === 12) throw new Error(UNIMPLEMENTED_SENTINEL)
      throw new Error(
        `Reflection list_services failed (${listErr.error_code}): ${listErr.error_message || 'error'}`
      )
    }

    const listBody = listResp.list_services_response as
      | { service?: { name?: string }[] }
      | undefined
    const allServices = (listBody?.service || [])
      .map((s) => (typeof s?.name === 'string' ? s.name.trim() : ''))
      .filter(Boolean)
    const userServices = allServices.filter(
      (name) =>
        !name.startsWith('grpc.reflection.') &&
        name !== 'grpc.health.v1.Health'
    )
    const servicesToFetch = userServices.length > 0 ? userServices : allServices

    const decodedSchemas: ProtoSchema[] = []
    const seenFiles = new Set<string>()
    const pendingDeps: string[] = []

    const ingestDescriptorPayload = (resp: Record<string, unknown>) => {
      const fdr = resp.file_descriptor_response as
        | { file_descriptor_proto?: string[] }
        | undefined
      const rawProtos = Array.isArray(fdr?.file_descriptor_proto)
        ? fdr!.file_descriptor_proto!
        : []
      for (const b64 of rawProtos) {
        if (typeof b64 !== 'string' || !b64) continue
        if (seenFiles.size >= MAX_REFLECT_FILES) break
        const bytes = Buffer.from(b64, 'base64')
        const decoded = decodeFileDescriptorProtoWithDeps(new Uint8Array(bytes))
        const fileKey = decoded.name || `anonymous-${seenFiles.size}.proto`
        if (seenFiles.has(fileKey)) continue
        seenFiles.add(fileKey)
        decodedSchemas.push(decoded.schema)
        for (const dep of decoded.dependencies) {
          if (dep && !seenFiles.has(dep)) pendingDeps.push(dep)
        }
      }
    }

    for (const svcName of servicesToFetch.slice(0, MAX_REFLECT_FILES)) {
      if (seenFiles.size >= MAX_REFLECT_FILES) break
      const symResp = await sendAndReceive({
        host: parsedUrl.hostname,
        file_containing_symbol: svcName
      })
      ingestDescriptorPayload(symResp)
    }

    while (pendingDeps.length > 0 && seenFiles.size < MAX_REFLECT_FILES) {
      const dep = pendingDeps.shift()!
      if (seenFiles.has(dep)) continue
      try {
        const depResp = await sendAndReceive({
          host: parsedUrl.hostname,
          file_by_filename: dep
        })
        const depErr = depResp.error_response as { error_code?: number } | undefined
        if (!depErr?.error_code) {
          ingestDescriptorPayload(depResp)
          continue
        }
      } catch {
        // Fall back to built-in Well-Known Type if available
      }
      if (WELL_KNOWN_PROTO_SOURCES[dep] && !seenFiles.has(dep)) {
        seenFiles.add(dep)
        decodedSchemas.push(parseProtoSchema(WELL_KNOWN_PROTO_SOURCES[dep]))
      }
    }

    try {
      stream.end()
    } catch {
      // ignore
    }

    const merged = mergeProtoSchemas(decodedSchemas)
    const services = merged.services
      .map((s) => s.fullName)
      .filter((s) => !s.startsWith('grpc.reflection.'))
    return {
      schema: merged,
      services: services.length > 0 ? services : servicesToFetch,
      protoPreview: schemaToProtoPreview(merged),
      reflectionVersion: version
    }
  } finally {
    teardown()
  }
}

export async function reflectGrpcServer(options: GrpcReflectOptions): Promise<GrpcReflectResult> {
  const parsedUrl = parseTargetUrl(options.targetUrl, options.variables)
  try {
    return await reflectViaVersion(parsedUrl, 'v1', options)
  } catch (err) {
    if (err instanceof Error && err.message === UNIMPLEMENTED_SENTINEL) {
      try {
        return await reflectViaVersion(parsedUrl, 'v1alpha', options)
      } catch (alphaErr) {
        if (alphaErr instanceof Error && alphaErr.message === UNIMPLEMENTED_SENTINEL) {
          throw new Error(
            'gRPC Server Reflection (v1 and v1alpha) is not enabled on this server.'
          )
        }
        throw alphaErr
      }
    }
    throw err
  }
}

// --- Streaming gRPC Manager (Unary, Server, Client, Bidi over HTTP/2 + Server over gRPC-Web) ---

interface ActiveGrpcStream {
  id: string
  mode: GrpcStreamMode
  schema: ProtoSchema
  method: ProtoMethod
  halfClosed: boolean
  closed: boolean
  send: (payloadJson: string) => number
  halfClose: () => void
  close: (emitCloseEvent: boolean) => void
}

export class GrpcStreamManager {
  private streams = new Map<string, ActiveGrpcStream>()
  private seq = 0
  private shuttingDown = false
  private onEvent: (ev: GrpcStreamEvent) => void

  constructor(onEvent: (ev: GrpcStreamEvent) => void) {
    this.onEvent = onEvent
  }

  private emit(ev: GrpcStreamEvent): void {
    if (this.shuttingDown) return
    this.onEvent(ev)
  }

  openStream(options: GrpcStreamOpenOptions): {
    streamId: string
    mode: GrpcStreamMode
    fullPath: string
  } {
    if (this.streams.size >= MAX_CONCURRENT_GRPC_STREAMS) {
      throw new Error(
        `Maximum concurrent gRPC streams (${MAX_CONCURRENT_GRPC_STREAMS}) reached. Close an existing stream first.`
      )
    }

    const parsedUrl = parseTargetUrl(options.targetUrl, options.variables)
    const schema = resolveSchema(options)
    const { method } = findRpcMethod(schema, options.serviceName, options.methodName)
    const mode = getStreamMode(method)
    const transport: GrpcTransport = options.transport || 'grpc'

    if ((transport === 'grpc-web' || transport === 'grpc-web-text') && method.clientStreaming) {
      throw new Error(
        'gRPC-Web does not support client-streaming or bidirectional-streaming RPCs. Use native HTTP/2 gRPC transport.'
      )
    }

    let initialFrame: Buffer | null = null
    if (options.initialPayloadJson !== undefined && options.initialPayloadJson.trim() !== '') {
      const payloadObj = parsePayloadObject(options.initialPayloadJson)
      initialFrame = frameGrpcMessage(encodeProtoMessage(schema, method.inputType, payloadObj))
    } else if (!method.clientStreaming) {
      initialFrame = frameGrpcMessage(encodeProtoMessage(schema, method.inputType, {}))
    }

    const streamId = `gstream-${Date.now().toString(36)}-${++this.seq}`

    if (transport === 'grpc-web' || transport === 'grpc-web-text') {
      return this.openGrpcWebStream(
        streamId,
        mode,
        transport,
        parsedUrl,
        schema,
        method,
        initialFrame!,
        options
      )
    }

    return this.openHttp2Stream(
      streamId,
      mode,
      parsedUrl,
      schema,
      method,
      initialFrame,
      options
    )
  }

  private openHttp2Stream(
    streamId: string,
    mode: GrpcStreamMode,
    parsedUrl: URL,
    schema: ProtoSchema,
    method: ProtoMethod,
    initialFrame: Buffer | null,
    options: GrpcStreamOpenOptions
  ): { streamId: string; mode: GrpcStreamMode; fullPath: string } {
    const connectOpts: http2.SecureClientSessionOptions = loadTlsMaterial(parsedUrl, options)
    const basePath = parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/+$/, '')
    const reqHeaders: http2.OutgoingHttpHeaders = {
      ':method': 'POST',
      ':path': `${basePath}${method.fullPath}`,
      'content-type': 'application/grpc',
      te: 'trailers',
      'grpc-accept-encoding': 'identity, gzip',
      'user-agent': 'orca-api-studio-grpc/2.0.0',
      ...buildSafeMetadata(options.metadata, options.variables)
    }

    const client = http2.connect(parsedUrl.origin, connectOpts)
    const req = client.request(reqHeaders)
    const respHeaders: Record<string, string> = {}
    const respTrailers: Record<string, string> = {}
    let buf: Buffer = Buffer.alloc(0)
    let msgCount = 0
    let streamEnded = false
    let receivedHeaders = false
    let decodeChain: Promise<void> = Promise.resolve()
    let headersTimer: ReturnType<typeof setTimeout> | null = null

    const clearHeadersTimer = () => {
      if (headersTimer) {
        clearTimeout(headersTimer)
        headersTimer = null
      }
    }

    const cleanup = () => {
      clearHeadersTimer()
      try {
        req.close()
      } catch {
        // ignore
      }
      try {
        client.destroy()
      } catch {
        // ignore
      }
    }

    let armHeadersTimer = () => {}

    const entry: ActiveGrpcStream = {
      id: streamId,
      mode,
      schema,
      method,
      halfClosed: false,
      closed: false,
      send: (payloadJson: string) => {
        if (entry.closed || entry.halfClosed) {
          throw new Error('Cannot send on a closed or half-closed gRPC stream.')
        }
        const obj = parsePayloadObject(payloadJson)
        const frame = frameGrpcMessage(encodeProtoMessage(schema, method.inputType, obj))
        req.write(frame)
        return frame.byteLength
      },
      halfClose: () => {
        if (entry.closed || entry.halfClosed) return
        entry.halfClosed = true
        req.end()
        armHeadersTimer()
      },
      close: (emitCloseEvent: boolean) => {
        if (entry.closed) return
        entry.closed = true
        entry.halfClosed = true
        this.streams.delete(streamId)
        cleanup()
        if (emitCloseEvent) {
          this.emit({
            streamId,
            kind: 'close',
            grpcStatus: 1,
            grpcStatusName: 'CANCELLED',
            timestamp: Date.now()
          })
        }
      }
    }

    this.streams.set(streamId, entry)
    this.emit({ streamId, kind: 'open', timestamp: Date.now() })

    const failStream = (code: number, msg: string) => {
      if (entry.closed) return
      entry.closed = true
      entry.halfClosed = true
      this.streams.delete(streamId)
      cleanup()
      this.emit({
        streamId,
        kind: 'error',
        grpcStatus: code,
        grpcStatusName: grpcStatusName(code),
        error: msg,
        timestamp: Date.now()
      })
      this.emit({
        streamId,
        kind: 'close',
        grpcStatus: code,
        grpcStatusName: grpcStatusName(code),
        timestamp: Date.now()
      })
    }

    armHeadersTimer = () => {
      if (headersTimer || receivedHeaders || entry.closed) return
      if (
        typeof options.timeoutMs === 'number' &&
        Number.isFinite(options.timeoutMs) &&
        options.timeoutMs > 0
      ) {
        const effectiveTimeoutMs = Math.max(200, options.timeoutMs)
        headersTimer = setTimeout(() => {
          headersTimer = null
          failStream(
            4,
            `gRPC stream timed out waiting for response headers after ${effectiveTimeoutMs}ms`
          )
        }, effectiveTimeoutMs)
      }
    }

    // For client-streaming & bidi RPCs, arm headersTimer only when halfClose() is called
    if (!method.clientStreaming) {
      armHeadersTimer()
    }

    req.on('response', (hdrs) => {
      receivedHeaders = true
      clearHeadersTimer()
      if (entry.closed) return
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) respHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v)
      }
      this.emit({
        streamId,
        kind: 'headers',
        headers: { ...respHeaders },
        timestamp: Date.now()
      })
    })

    req.on('trailers', (trls) => {
      if (entry.closed) return
      for (const [k, v] of Object.entries(trls)) {
        if (v !== undefined) respTrailers[k] = Array.isArray(v) ? v.join(', ') : String(v)
      }
      this.emit({
        streamId,
        kind: 'trailers',
        trailers: { ...respTrailers },
        timestamp: Date.now()
      })
    })

    req.on('data', (chunk: Buffer) => {
      if (entry.closed) return
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk])
      try {
        const { frames, remainder } = extractLpmFrames(buf, MAX_GRPC_STREAM_FRAME_BYTES)
        buf = remainder
        for (const f of frames) {
          if (msgCount >= MAX_GRPC_STREAM_MESSAGES) {
            failStream(
              8,
              `Stream exceeded ${MAX_GRPC_STREAM_MESSAGES} message capture limit.`
            )
            return
          }
          msgCount += 1
          decodeChain = decodeChain
            .then(async () => {
              if (entry.closed) return
              const compressed = (f.flag & 0x01) !== 0
              const payloadBuf = compressed
                ? await gunzipBounded(f.payload, MAX_GRPC_STREAM_FRAME_BYTES)
                : f.payload
              const rawPayloadJson = decodeProtoMessage(
                schema,
                method.outputType,
                new Uint8Array(payloadBuf)
              )
              const serializedPayload = JSON.stringify(rawPayloadJson)
              const serializedBytes = Buffer.byteLength(serializedPayload, 'utf8')
              const payloadJson =
                serializedBytes > 160 * 1024
                  ? {
                      _truncated: true,
                      originalBytes: serializedBytes,
                      preview: serializedPayload.slice(0, 8192)
                    }
                  : rawPayloadJson
              this.emit({
                streamId,
                kind: 'message',
                payloadJson,
                ...(payloadBuf.byteLength > 0 && payloadBuf.byteLength <= 4096
                  ? { rawHex: payloadBuf.toString('hex') }
                  : {}),
                timestamp: Date.now()
              })
            })
            .catch((err) => {
              failStream(13, err instanceof Error ? err.message : 'Failed to decode gRPC stream frame.')
            })
        }
      } catch (err) {
        failStream(13, err instanceof Error ? err.message : 'Malformed gRPC stream frame.')
      }
    })

    req.on('end', () => {
      clearHeadersTimer()
      streamEnded = true
      void decodeChain.finally(() => {
        if (entry.closed) return
        const rst = req.rstCode ?? 0
        if (rst !== 0) {
          failStream(
            rst === 8 ? 1 : 14,
            `gRPC stream reset by peer (HTTP/2 RST_STREAM code ${rst}).`
          )
          return
        }
        if (respHeaders[':status'] === undefined) {
          failStream(14, 'gRPC stream ended without HTTP/2 :status response header.')
          return
        }
        if (buf.byteLength > 0) {
          failStream(13, `Truncated trailing gRPC frame (${buf.byteLength} leftover bytes).`)
          return
        }
        entry.closed = true
        entry.halfClosed = true
        this.streams.delete(streamId)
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
        const stName = grpcStatusName(grpcStatus)
        cleanup()
        if (grpcStatus !== 0) {
          this.emit({
            streamId,
            kind: 'error',
            grpcStatus,
            grpcStatusName: stName,
            error: `gRPC ${stName} (${grpcStatus})${grpcMessage ? `: ${grpcMessage}` : ''}`,
            timestamp: Date.now()
          })
        }
        this.emit({
          streamId,
          kind: 'close',
          grpcStatus,
          grpcStatusName: stName,
          trailers: { ...respTrailers },
          timestamp: Date.now()
        })
      })
    })

    req.on('aborted', () => {
      if (!entry.closed) {
        const rst = req.rstCode ?? 0
        failStream(
          rst === 8 ? 1 : 14,
          rst !== 0
            ? `gRPC stream reset by peer (HTTP/2 RST_STREAM code ${rst}).`
            : 'gRPC stream aborted by peer.'
        )
      }
    })

    req.on('close', () => {
      if (!entry.closed && !streamEnded) {
        const rst = req.rstCode ?? 0
        if (rst !== 0) {
          failStream(
            rst === 8 ? 1 : 14,
            `gRPC stream reset by peer (HTTP/2 RST_STREAM code ${rst}).`
          )
        } else if (respHeaders[':status'] === undefined) {
          failStream(14, 'gRPC stream closed without response headers.')
        } else {
          failStream(14, 'gRPC stream closed before completing response.')
        }
      }
    })

    req.on('error', (err) => {
      if (!entry.closed && !streamEnded) failStream(14, formatNetError(err))
    })
    client.on('error', (err) => {
      if (!entry.closed && !streamEnded) failStream(14, formatNetError(err))
    })
    client.on('goaway', (errorCode, lastStreamID) => {
      if (
        !entry.closed &&
        !streamEnded &&
        (errorCode !== 0 || req.id === undefined || lastStreamID < req.id)
      ) {
        failStream(14, `HTTP/2 GOAWAY received (code ${errorCode}).`)
      }
    })
    client.on('close', () => {
      if (!entry.closed && !streamEnded) {
        failStream(14, 'gRPC HTTP/2 session closed before completing response.')
      }
    })

    if (initialFrame) {
      req.write(initialFrame)
    }
    if (!method.clientStreaming) {
      entry.halfClosed = true
      req.end()
    }

    return { streamId, mode, fullPath: method.fullPath }
  }

  private openGrpcWebStream(
    streamId: string,
    mode: GrpcStreamMode,
    transport: 'grpc-web' | 'grpc-web-text',
    parsedUrl: URL,
    schema: ProtoSchema,
    method: ProtoMethod,
    initialFrame: Buffer,
    options: GrpcStreamOpenOptions
  ): { streamId: string; mode: GrpcStreamMode; fullPath: string } {
    const isText = transport === 'grpc-web-text'
    const ct = isText ? 'application/grpc-web-text+proto' : 'application/grpc-web+proto'
    const wireBody = isText ? Buffer.from(initialFrame.toString('base64'), 'ascii') : initialFrame
    const tlsOpts = loadTlsMaterial(parsedUrl, options)
    const meta = buildSafeMetadata(options.metadata, options.variables)
    const basePath = parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/+$/, '')
    const isHttps = parsedUrl.protocol === 'https:'
    const transportMod = isHttps ? https : http

    const respHeaders: Record<string, string> = {}
    const respTrailers: Record<string, string> = {}
    const b64Decoder = new Base64StreamDecoder()
    let buf: Buffer = Buffer.alloc(0)
    let decodeAsText = isText
    let msgCount = 0
    let resEnded = false
    let decodeChain: Promise<void> = Promise.resolve()
    let headersTimer: ReturnType<typeof setTimeout> | null = null

    const clearHeadersTimer = () => {
      if (headersTimer) {
        clearTimeout(headersTimer)
        headersTimer = null
      }
    }

    const req = transportMod.request({
      hostname: parsedUrl.hostname,
      port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
      path: `${basePath}${method.fullPath}`,
      method: 'POST',
      headers: {
        'content-type': ct,
        accept: ct,
        'x-grpc-web': '1',
        'content-length': String(wireBody.byteLength),
        'user-agent': 'orca-api-studio-grpc-web/2.0.0',
        ...meta
      },
      ...(isHttps ? tlsOpts : {})
    })

    const entry: ActiveGrpcStream = {
      id: streamId,
      mode,
      schema,
      method,
      halfClosed: true,
      closed: false,
      send: () => {
        throw new Error('gRPC-Web streams are read-only after opening.')
      },
      halfClose: () => {
        // already half-closed
      },
      close: (emitCloseEvent: boolean) => {
        if (entry.closed) return
        entry.closed = true
        clearHeadersTimer()
        this.streams.delete(streamId)
        try {
          req.destroy()
        } catch {
          // ignore
        }
        if (emitCloseEvent) {
          this.emit({
            streamId,
            kind: 'close',
            grpcStatus: 1,
            grpcStatusName: 'CANCELLED',
            timestamp: Date.now()
          })
        }
      }
    }

    this.streams.set(streamId, entry)
    this.emit({ streamId, kind: 'open', timestamp: Date.now() })

    const failStream = (code: number, msg: string) => {
      if (entry.closed) return
      entry.closed = true
      clearHeadersTimer()
      this.streams.delete(streamId)
      try {
        req.destroy()
      } catch {
        // ignore
      }
      this.emit({
        streamId,
        kind: 'error',
        grpcStatus: code,
        grpcStatusName: grpcStatusName(code),
        error: msg,
        timestamp: Date.now()
      })
      this.emit({
        streamId,
        kind: 'close',
        grpcStatus: code,
        grpcStatusName: grpcStatusName(code),
        timestamp: Date.now()
      })
    }

    if (
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
    ) {
      const effectiveTimeoutMs = Math.max(200, options.timeoutMs)
      headersTimer = setTimeout(() => {
        headersTimer = null
        failStream(
          4,
          `gRPC-Web stream timed out waiting for response headers after ${effectiveTimeoutMs}ms`
        )
      }, effectiveTimeoutMs)
    }

    const processBytes = (bytes: Buffer) => {
      if (bytes.byteLength === 0 || entry.closed) return
      buf = buf.byteLength === 0 ? bytes : Buffer.concat([buf, bytes])
      try {
        const { frames, remainder } = extractLpmFrames(buf, MAX_GRPC_STREAM_FRAME_BYTES)
        buf = remainder
        for (const f of frames) {
          const isTrailer = (f.flag & 0x80) !== 0
          const isCompressed = (f.flag & 0x01) !== 0
          if (!isTrailer) {
            if (msgCount >= MAX_GRPC_STREAM_MESSAGES) {
              failStream(8, `Stream exceeded ${MAX_GRPC_STREAM_MESSAGES} message capture limit.`)
              return
            }
            msgCount += 1
          }
          decodeChain = decodeChain
            .then(async () => {
              if (entry.closed) return
              const payloadBuf = isCompressed
                ? await gunzipBounded(f.payload, MAX_GRPC_STREAM_FRAME_BYTES)
                : f.payload
              if (isTrailer) {
                Object.assign(respTrailers, parseGrpcWebTrailers(payloadBuf))
                this.emit({
                  streamId,
                  kind: 'trailers',
                  trailers: { ...respTrailers },
                  timestamp: Date.now()
                })
              } else {
                const rawPayloadJson = decodeProtoMessage(
                  schema,
                  method.outputType,
                  new Uint8Array(payloadBuf)
                )
                const serializedPayload = JSON.stringify(rawPayloadJson)
                const serializedBytes = Buffer.byteLength(serializedPayload, 'utf8')
                const payloadJson =
                  serializedBytes > 160 * 1024
                    ? {
                        _truncated: true,
                        originalBytes: serializedBytes,
                        preview: serializedPayload.slice(0, 8192)
                      }
                    : rawPayloadJson
                this.emit({
                  streamId,
                  kind: 'message',
                  payloadJson,
                  ...(payloadBuf.byteLength > 0 && payloadBuf.byteLength <= 4096
                    ? { rawHex: payloadBuf.toString('hex') }
                    : {}),
                  timestamp: Date.now()
                })
              }
            })
            .catch((err) => {
              failStream(13, err instanceof Error ? err.message : 'Failed to decode gRPC-Web frame.')
            })
        }
      } catch (err) {
        failStream(13, err instanceof Error ? err.message : 'Malformed gRPC-Web frame.')
      }
    }

    req.on('response', (res) => {
      clearHeadersTimer()
      if (entry.closed) {
        res.destroy()
        return
      }
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined) respHeaders[k] = Array.isArray(v) ? v.join(', ') : v
      }
      respHeaders[':status'] = String(res.statusCode ?? 0)
      const resCt = (respHeaders['content-type'] || '').toLowerCase()
      decodeAsText = resCt.includes('grpc-web-text') || (!resCt && isText)
      this.emit({
        streamId,
        kind: 'headers',
        headers: { ...respHeaders },
        timestamp: Date.now()
      })

      res.on('data', (chunk: Buffer) => {
        const bytes = decodeAsText ? b64Decoder.push(chunk) : chunk
        processBytes(bytes)
      })
      res.on('error', (err) => failStream(14, formatNetError(err)))
      res.on('close', () => {
        if (!resEnded && !entry.closed) {
          failStream(14, 'gRPC-Web response stream closed before completing response.')
        }
      })
      res.on('end', () => {
        resEnded = true
        if (decodeAsText) processBytes(b64Decoder.flush())
        void decodeChain.finally(() => {
          if (entry.closed) return
          const httpStatus = Number(respHeaders[':status'] || '200')
          if (buf.byteLength > 0 && (httpStatus < 400 || msgCount > 0)) {
            failStream(
              13,
              `Truncated trailing gRPC-Web frame (${buf.byteLength} leftover bytes).`
            )
            return
          }
          entry.closed = true
          this.streams.delete(streamId)
          const rawStatusStr = respTrailers['grpc-status'] ?? respHeaders['grpc-status']
          const grpcStatus =
            rawStatusStr !== undefined && /^\d+$/.test(rawStatusStr.trim())
              ? Number(rawStatusStr.trim())
              : httpStatus >= 400
                ? 13
                : 0
          const rawMsg = respTrailers['grpc-message'] ?? respHeaders['grpc-message']
          const grpcMessage = rawMsg ? safeDecodeGrpcMessage(rawMsg) : undefined
          const stName = grpcStatusName(grpcStatus)
          if (grpcStatus !== 0) {
            this.emit({
              streamId,
              kind: 'error',
              grpcStatus,
              grpcStatusName: stName,
              error: `gRPC ${stName} (${grpcStatus})${grpcMessage ? `: ${grpcMessage}` : ''}`,
              timestamp: Date.now()
            })
          }
          this.emit({
            streamId,
            kind: 'close',
            grpcStatus,
            grpcStatusName: stName,
            trailers: { ...respTrailers },
            timestamp: Date.now()
          })
        })
      })
    })

    req.on('error', (err) => failStream(14, formatNetError(err)))
    req.end(wireBody)

    return { streamId, mode, fullPath: method.fullPath }
  }

  sendMessage(streamId: string, payloadJson: string): { ok: true; byteLength: number } {
    const entry = this.streams.get(streamId)
    if (!entry) throw new Error(`gRPC stream "${streamId}" is not active.`)
    const byteLength = entry.send(payloadJson)
    return { ok: true, byteLength }
  }

  halfClose(streamId: string): { ok: true } {
    const entry = this.streams.get(streamId)
    if (!entry) throw new Error(`gRPC stream "${streamId}" is not active.`)
    entry.halfClose()
    return { ok: true }
  }

  closeStream(streamId: string): { ok: true } {
    const entry = this.streams.get(streamId)
    if (entry) entry.close(true)
    return { ok: true }
  }

  closeAll(): void {
    this.shuttingDown = true
    for (const entry of Array.from(this.streams.values())) {
      entry.close(false)
    }
    this.streams.clear()
  }
}
