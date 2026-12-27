/**
 * Zero-dependency Protobuf (.proto) parser, sample JSON builder, and binary wire codec.
 * Runs identically in browser UI frames and the Node worker (zero node:* imports).
 */

export interface ProtoField {
  name: string
  type: string
  number: number
  repeated: boolean
  mapKeyType?: string
  mapValType?: string
}

export interface ProtoMessage {
  name: string
  fullName: string
  fields: ProtoField[]
}

export interface ProtoEnum {
  name: string
  fullName: string
  valuesByName: Record<string, number>
  namesByValue: Record<number, string>
}

export interface ProtoMethod {
  name: string
  serviceName: string
  fullPath: string
  inputType: string
  outputType: string
  clientStreaming: boolean
  serverStreaming: boolean
}

export interface ProtoService {
  name: string
  fullName: string
  methods: ProtoMethod[]
}

export interface ProtoSchema {
  syntax: string
  pkg: string
  services: ProtoService[]
  messages: Record<string, ProtoMessage>
  enums: Record<string, ProtoEnum>
}

export const SAMPLE_GRPC_PROTO = `syntax = "proto3";
package greeter.v1;

service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
}

message HelloRequest {
  string name = 1;
  int32 count = 2;
  repeated string tags = 3;
}

message HelloReply {
  string message = 1;
  bool ok = 2;
}
`

function stripProtoComments(src: string): string {
  let out = ''
  let i = 0
  let inStr = false
  let strChar = ''
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (inStr) {
      out += ch
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1]
        i += 2
        continue
      }
      if (ch === strChar) inStr = false
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      inStr = true
      strChar = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function findMatchingBrace(src: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function qualifyName(prefix: string, name: string): string {
  return prefix ? `${prefix}.${name}` : name
}

export function parseProtoSchema(protoText: string): ProtoSchema {
  const clean = stripProtoComments(protoText || '')
  const syntaxMatch = clean.match(/\bsyntax\s*=\s*["']([^"']+)["']\s*;/)
  const pkgMatch = clean.match(/\bpackage\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/)
  const syntax = syntaxMatch ? syntaxMatch[1] : 'proto3'
  const pkg = pkgMatch ? pkgMatch[1] : ''

  const messages: Record<string, ProtoMessage> = {}
  const enums: Record<string, ProtoEnum> = {}
  const services: ProtoService[] = []

  const parseEnumBody = (name: string, scope: string, body: string) => {
    const fullName = qualifyName(scope, name)
    const valuesByName: Record<string, number> = {}
    const namesByValue: Record<number, string> = {}
    for (const stmt of body.split(';')) {
      const m = stmt.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+)/)
      if (m) {
        const val = Number(m[2])
        valuesByName[m[1]] = val
        if (!(val in namesByValue)) namesByValue[val] = m[1]
      }
    }
    const en: ProtoEnum = { name, fullName, valuesByName, namesByValue }
    enums[fullName] = en
    if (!enums[name]) enums[name] = en
  }

  const parseMessageBody = (name: string, scope: string, body: string, depth = 0) => {
    if (depth > 12) return
    const fullName = qualifyName(scope, name)
    const fields: ProtoField[] = []
    let cursor = 0
    while (cursor < body.length) {
      const rest = body.slice(cursor)
      const ws = rest.match(/^\s+/)
      if (ws) {
        cursor += ws[0].length
        continue
      }
      // Nested message
      const msgHdr = rest.match(/^message\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
      if (msgHdr) {
        const openIdx = cursor + msgHdr[0].length - 1
        const closeIdx = findMatchingBrace(body, openIdx)
        if (closeIdx === -1) break
        parseMessageBody(msgHdr[1], fullName, body.slice(openIdx + 1, closeIdx), depth + 1)
        cursor = closeIdx + 1
        continue
      }
      // Nested enum
      const enumHdr = rest.match(/^enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
      if (enumHdr) {
        const openIdx = cursor + enumHdr[0].length - 1
        const closeIdx = findMatchingBrace(body, openIdx)
        if (closeIdx === -1) break
        parseEnumBody(enumHdr[1], fullName, body.slice(openIdx + 1, closeIdx))
        cursor = closeIdx + 1
        continue
      }
      // Oneof block — flatten its fields into parent message
      const oneofHdr = rest.match(/^oneof\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/)
      if (oneofHdr) {
        const openIdx = cursor + oneofHdr[0].length - 1
        const closeIdx = findMatchingBrace(body, openIdx)
        if (closeIdx === -1) break
        const inner = body.slice(openIdx + 1, closeIdx)
        for (const stmt of inner.split(';')) {
          const fm = stmt
            .trim()
            .match(/^([.A-Za-z_][.A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)/)
          if (fm) {
            fields.push({ name: fm[2], type: fm[1], number: Number(fm[3]), repeated: false })
          }
        }
        cursor = closeIdx + 1
        continue
      }
      // Statement up to ';'
      const semi = body.indexOf(';', cursor)
      if (semi === -1) break
      const stmt = body.slice(cursor, semi).trim()
      cursor = semi + 1
      if (!stmt || /^(reserved|option|extensions)\b/.test(stmt)) continue

      const mapMatch = stmt.match(
        /^map\s*<\s*([A-Za-z0-9_]+)\s*,\s*([.A-Za-z_][.A-Za-z0-9_]*)\s*>\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)/
      )
      if (mapMatch) {
        fields.push({
          name: mapMatch[3],
          type: 'map',
          number: Number(mapMatch[4]),
          repeated: false,
          mapKeyType: mapMatch[1],
          mapValType: mapMatch[2]
        })
        continue
      }

      const fieldMatch = stmt.match(
        /^(?:(repeated|optional|required)\s+)?([.A-Za-z_][.A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)/
      )
      if (fieldMatch) {
        fields.push({
          name: fieldMatch[3],
          type: fieldMatch[2],
          number: Number(fieldMatch[4]),
          repeated: fieldMatch[1] === 'repeated'
        })
      }
    }

    const msg: ProtoMessage = { name, fullName, fields }
    messages[fullName] = msg
    if (!messages[name]) messages[name] = msg
  }

  const parseServiceBody = (name: string, body: string) => {
    const fullName = qualifyName(pkg, name)
    const methods: ProtoMethod[] = []
    const rpcRe =
      /\brpc\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*(stream\s+)?([.A-Za-z_][.A-Za-z0-9_]*)\s*\)\s*returns\s*\(\s*(stream\s+)?([.A-Za-z_][.A-Za-z0-9_]*)\s*\)/g
    let m: RegExpExecArray | null
    while ((m = rpcRe.exec(body)) !== null) {
      methods.push({
        name: m[1],
        serviceName: fullName,
        fullPath: `/${fullName}/${m[1]}`,
        inputType: m[3].replace(/^\./, ''),
        outputType: m[5].replace(/^\./, ''),
        clientStreaming: Boolean(m[2]),
        serverStreaming: Boolean(m[4])
      })
    }
    services.push({ name, fullName, methods })
  }

  let i = 0
  while (i < clean.length) {
    const rest = clean.slice(i)
    const ws = rest.match(/^\s+/)
    if (ws) {
      i += ws[0].length
      continue
    }
    const svcHdr = rest.match(/^service\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
    if (svcHdr) {
      const openIdx = i + svcHdr[0].length - 1
      const closeIdx = findMatchingBrace(clean, openIdx)
      if (closeIdx === -1) break
      parseServiceBody(svcHdr[1], clean.slice(openIdx + 1, closeIdx))
      i = closeIdx + 1
      continue
    }
    const msgHdr = rest.match(/^message\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
    if (msgHdr) {
      const openIdx = i + msgHdr[0].length - 1
      const closeIdx = findMatchingBrace(clean, openIdx)
      if (closeIdx === -1) break
      parseMessageBody(msgHdr[1], pkg, clean.slice(openIdx + 1, closeIdx), 0)
      i = closeIdx + 1
      continue
    }
    const enumHdr = rest.match(/^enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
    if (enumHdr) {
      const openIdx = i + enumHdr[0].length - 1
      const closeIdx = findMatchingBrace(clean, openIdx)
      if (closeIdx === -1) break
      parseEnumBody(enumHdr[1], pkg, clean.slice(openIdx + 1, closeIdx))
      i = closeIdx + 1
      continue
    }
    const nextSemi = clean.indexOf(';', i)
    const nextBrace = clean.indexOf('{', i)
    if (nextSemi === -1 && nextBrace === -1) break
    if (nextSemi !== -1 && (nextBrace === -1 || nextSemi < nextBrace)) {
      i = nextSemi + 1
    } else {
      const closeIdx = findMatchingBrace(clean, nextBrace)
      if (closeIdx === -1) break
      i = closeIdx + 1
    }
  }

  return { syntax, pkg, services, messages, enums }
}

function lookupMessage(schema: ProtoSchema, typeName: string): ProtoMessage | undefined {
  const clean = typeName.replace(/^\./, '')
  return (
    schema.messages[clean] ||
    (schema.pkg ? schema.messages[`${schema.pkg}.${clean}`] : undefined) ||
    schema.messages[clean.split('.').pop() || clean]
  )
}

function lookupEnum(schema: ProtoSchema, typeName: string): ProtoEnum | undefined {
  const clean = typeName.replace(/^\./, '')
  return (
    schema.enums[clean] ||
    (schema.pkg ? schema.enums[`${schema.pkg}.${clean}`] : undefined) ||
    schema.enums[clean.split('.').pop() || clean]
  )
}

function sampleScalarValue(schema: ProtoSchema, typeName: string, depth: number): unknown {
  if (typeName === 'string') return 'example'
  if (typeName === 'bool') return true
  if (typeName === 'bytes') return ''
  if (['float', 'double'].includes(typeName)) return 1.5
  if (
    ['int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'fixed32', 'fixed64', 'sfixed32', 'sfixed64'].includes(
      typeName
    )
  ) {
    return 1
  }
  const en = lookupEnum(schema, typeName)
  if (en) return Object.keys(en.valuesByName)[0] || 0
  if (depth < 4) {
    const msg = lookupMessage(schema, typeName)
    if (msg) return buildSampleProtoPayload(schema, msg.fullName, depth + 1)
  }
  return {}
}

export function buildSampleProtoPayload(
  schema: ProtoSchema,
  messageName: string,
  depth = 0
): Record<string, unknown> {
  const msg = lookupMessage(schema, messageName)
  if (!msg || depth > 5) return {}
  const out: Record<string, unknown> = {}
  for (const f of msg.fields) {
    if (f.type === 'map' && f.mapValType) {
      out[f.name] = { key: sampleScalarValue(schema, f.mapValType, depth + 1) }
    } else if (f.repeated) {
      out[f.name] = [sampleScalarValue(schema, f.type, depth + 1)]
    } else {
      out[f.name] = sampleScalarValue(schema, f.type, depth + 1)
    }
  }
  return out
}

// --- Pure Protobuf Binary Wire Encoder / Decoder ---

const textEnc = new TextEncoder()
const textDec = new TextDecoder()

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'))
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64')
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function pushVarintBig(out: number[], value: bigint): void {
  let v = BigInt.asUintN(64, value)
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
}

function pushTag(out: number[], fieldNumber: number, wireType: number): void {
  if (!Number.isInteger(fieldNumber) || fieldNumber <= 0) {
    throw new Error(`Invalid Protobuf field number: ${fieldNumber}`)
  }
  pushVarintBig(out, (BigInt(fieldNumber) << 3n) | BigInt(wireType & 7))
}

function pushLengthDelimited(out: number[], fieldNumber: number, payload: Uint8Array): void {
  pushTag(out, fieldNumber, 2)
  pushVarintBig(out, BigInt(payload.length))
  for (let i = 0; i < payload.length; i++) out.push(payload[i])
}

function zigzagEncode32(n: number): bigint {
  return BigInt(((n << 1) ^ (n >> 31)) >>> 0)
}

function zigzagEncode64(n: bigint): bigint {
  return BigInt.asUintN(64, (n << 1n) ^ (n >> 63n))
}

function zigzagDecode64(u: bigint): bigint {
  return (u >> 1n) ^ -(u & 1n)
}

function toBigIntSafe(val: unknown): bigint {
  if (typeof val === 'bigint') return val
  if (typeof val === 'number' && Number.isFinite(val)) return BigInt(Math.trunc(val))
  if (typeof val === 'string' && /^-?\d+$/.test(val.trim())) return BigInt(val.trim())
  if (typeof val === 'boolean') return val ? 1n : 0n
  return 0n
}

function encodeScalarField(
  out: number[],
  schema: ProtoSchema,
  fieldNumber: number,
  typeName: string,
  val: unknown,
  depth: number
): void {
  if (val === undefined || val === null) return
  if (typeName === 'string') {
    pushLengthDelimited(out, fieldNumber, textEnc.encode(String(val)))
    return
  }
  if (typeName === 'bytes') {
    const raw =
      val instanceof Uint8Array
        ? val
        : typeof val === 'string'
          ? base64ToBytes(val)
          : new Uint8Array()
    pushLengthDelimited(out, fieldNumber, raw)
    return
  }
  if (typeName === 'bool') {
    const truthy =
      typeof val === 'string'
        ? !['false', '0', ''].includes(val.trim().toLowerCase())
        : Boolean(val)
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, truthy ? 1n : 0n)
    return
  }
  if (typeName === 'int32' || typeName === 'uint32') {
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, toBigIntSafe(val))
    return
  }
  if (typeName === 'int64' || typeName === 'uint64') {
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, toBigIntSafe(val))
    return
  }
  if (typeName === 'sint32') {
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, zigzagEncode32(Number(val) | 0))
    return
  }
  if (typeName === 'sint64') {
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, zigzagEncode64(toBigIntSafe(val)))
    return
  }
  if (typeName === 'fixed32' || typeName === 'sfixed32' || typeName === 'float') {
    pushTag(out, fieldNumber, 5)
    const ab = new ArrayBuffer(4)
    const dv = new DataView(ab)
    if (typeName === 'float') dv.setFloat32(0, Number(val) || 0, true)
    else if (typeName === 'sfixed32') dv.setInt32(0, Number(val) | 0, true)
    else dv.setUint32(0, Number(val) >>> 0, true)
    const b = new Uint8Array(ab)
    out.push(b[0], b[1], b[2], b[3])
    return
  }
  if (typeName === 'fixed64' || typeName === 'sfixed64' || typeName === 'double') {
    pushTag(out, fieldNumber, 1)
    const ab = new ArrayBuffer(8)
    const dv = new DataView(ab)
    if (typeName === 'double') dv.setFloat64(0, Number(val) || 0, true)
    else if (typeName === 'sfixed64') dv.setBigInt64(0, BigInt.asIntN(64, toBigIntSafe(val)), true)
    else dv.setBigUint64(0, BigInt.asUintN(64, toBigIntSafe(val)), true)
    const b = new Uint8Array(ab)
    for (let i = 0; i < 8; i++) out.push(b[i])
    return
  }
  const en = lookupEnum(schema, typeName)
  if (en) {
    const num =
      typeof val === 'string' && Object.prototype.hasOwnProperty.call(en.valuesByName, val)
        ? en.valuesByName[val]
        : Number(val) || 0
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, BigInt(num))
    return
  }
  const subMsg = lookupMessage(schema, typeName)
  if (subMsg && typeof val === 'object' && !Array.isArray(val)) {
    const encoded = encodeProtoMessage(schema, subMsg.fullName, val as Record<string, unknown>, depth + 1)
    pushLengthDelimited(out, fieldNumber, encoded)
  }
}

export function encodeProtoMessage(
  schema: ProtoSchema,
  messageName: string,
  payload: Record<string, unknown>,
  depth = 0
): Uint8Array {
  if (depth > 16) throw new Error('Protobuf encoding exceeded maximum nesting depth (16).')
  const msg = lookupMessage(schema, messageName)
  if (!msg) throw new Error(`Unknown Protobuf message: ${messageName}`)
  const out: number[] = []
  for (const field of msg.fields) {
    if (!Object.prototype.hasOwnProperty.call(payload, field.name)) continue
    const val = payload[field.name]
    if (val === undefined || val === null) continue
    if (field.type === 'map' && field.mapKeyType && field.mapValType) {
      if (typeof val === 'object' && !Array.isArray(val)) {
        for (const [mk, mv] of Object.entries(val as Record<string, unknown>)) {
          const entryBytes: number[] = []
          encodeScalarField(entryBytes, schema, 1, field.mapKeyType, mk, depth + 1)
          encodeScalarField(entryBytes, schema, 2, field.mapValType, mv, depth + 1)
          pushLengthDelimited(out, field.number, new Uint8Array(entryBytes))
        }
      }
      continue
    }
    if (field.repeated) {
      if (Array.isArray(val)) {
        for (const item of val) {
          encodeScalarField(out, schema, field.number, field.type, item, depth)
        }
      }
      continue
    }
    encodeScalarField(out, schema, field.number, field.type, val, depth)
  }
  return new Uint8Array(out)
}

function readVarintBig(buf: Uint8Array, pos: number): { value: bigint; next: number } {
  let result = 0n
  let shift = 0n
  let i = pos
  for (let count = 0; count < 10; count++) {
    if (i >= buf.length) throw new Error('Truncated Protobuf varint.')
    const byte = buf[i++]
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: result, next: i }
    shift += 7n
  }
  throw new Error('Malformed Protobuf varint (>10 bytes).')
}

function decodeVarintScalar(schema: ProtoSchema, typeName: string, raw: bigint): unknown {
  if (typeName === 'bool') return raw !== 0n
  if (typeName === 'sint32') return Number(zigzagDecode64(raw))
  if (typeName === 'sint64') {
    const v = zigzagDecode64(raw)
    return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v.toString()
  }
  if (typeName === 'int32') return Number(BigInt.asIntN(32, raw))
  if (typeName === 'uint32') return Number(BigInt.asUintN(32, raw))
  if (typeName === 'int64') {
    const v = BigInt.asIntN(64, raw)
    return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v.toString()
  }
  if (typeName === 'uint64') {
    const v = BigInt.asUintN(64, raw)
    return v <= 9007199254740991n ? Number(v) : v.toString()
  }
  const en = lookupEnum(schema, typeName)
  if (en) {
    const n = Number(BigInt.asIntN(32, raw))
    return en.namesByValue[n] ?? n
  }
  return Number(raw)
}

function isPackableType(schema: ProtoSchema, typeName: string): boolean {
  return (
    [
      'int32',
      'int64',
      'uint32',
      'uint64',
      'sint32',
      'sint64',
      'bool',
      'fixed32',
      'sfixed32',
      'float',
      'fixed64',
      'sfixed64',
      'double'
    ].includes(typeName) || Boolean(lookupEnum(schema, typeName))
  )
}

function protoDefaultValue(schema: ProtoSchema, typeName: string): unknown {
  if (typeName === 'string' || typeName === 'bytes') return ''
  if (typeName === 'bool') return false
  if (
    [
      'int32',
      'int64',
      'uint32',
      'uint64',
      'sint32',
      'sint64',
      'fixed32',
      'fixed64',
      'sfixed32',
      'sfixed64',
      'float',
      'double'
    ].includes(typeName)
  ) {
    return 0
  }
  const en = lookupEnum(schema, typeName)
  if (en) return en.namesByValue[0] ?? 0
  return {}
}

function formatBigInt64(v: bigint, signed: boolean): number | string {
  const norm = signed ? BigInt.asIntN(64, v) : BigInt.asUintN(64, v)
  return norm >= -9007199254740991n && norm <= 9007199254740991n ? Number(norm) : norm.toString()
}

export function decodeProtoMessage(
  schema: ProtoSchema,
  messageName: string,
  buf: Uint8Array,
  depth = 0
): Record<string, unknown> {
  if (depth > 16) throw new Error('Protobuf decoding exceeded maximum nesting depth (16).')
  const msg = lookupMessage(schema, messageName)
  const fieldsByNum = new Map<number, ProtoField>()
  if (msg) {
    for (const f of msg.fields) fieldsByNum.set(f.number, f)
  }

  const out: Record<string, unknown> = {}
  const pushVal = (field: ProtoField | undefined, num: number, val: unknown) => {
    const key = field ? field.name : `field_${num}`
    if (field?.repeated) {
      if (!Array.isArray(out[key])) out[key] = []
      ;(out[key] as unknown[]).push(val)
    } else {
      Object.defineProperty(out, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true
      })
    }
  }

  let pos = 0
  while (pos < buf.length) {
    const tagRes = readVarintBig(buf, pos)
    pos = tagRes.next
    const fieldNumber = Number(tagRes.value >> 3n)
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber <= 0) {
      throw new Error(`Invalid Protobuf field number: ${fieldNumber}`)
    }
    const wireType = Number(tagRes.value & 7n)
    const field = fieldsByNum.get(fieldNumber)

    if (wireType === 0) {
      const vRes = readVarintBig(buf, pos)
      pos = vRes.next
      pushVal(field, fieldNumber, field ? decodeVarintScalar(schema, field.type, vRes.value) : Number(vRes.value))
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) throw new Error('Truncated 64-bit Protobuf field.')
      const dv = new DataView(buf.buffer, buf.byteOffset + pos, 8)
      pos += 8
      let val: unknown
      if (field?.type === 'double') val = dv.getFloat64(0, true)
      else if (field?.type === 'sfixed64') val = formatBigInt64(dv.getBigInt64(0, true), true)
      else val = formatBigInt64(dv.getBigUint64(0, true), false)
      pushVal(field, fieldNumber, val)
    } else if (wireType === 2) {
      const lenRes = readVarintBig(buf, pos)
      pos = lenRes.next
      const len = Number(lenRes.value)
      if (len < 0 || pos + len > buf.length) throw new Error('Truncated length-delimited Protobuf field.')
      const slice = buf.subarray(pos, pos + len)
      pos += len

      if (field?.type === 'map' && field.mapKeyType && field.mapValType) {
        const entrySchema: ProtoSchema = {
          ...schema,
          messages: {
            ...schema.messages,
            __MapEntry__: {
              name: '__MapEntry__',
              fullName: '__MapEntry__',
              fields: [
                { name: 'key', type: field.mapKeyType, number: 1, repeated: false },
                { name: 'value', type: field.mapValType, number: 2, repeated: false }
              ]
            }
          }
        }
        const entry = decodeProtoMessage(entrySchema, '__MapEntry__', slice, depth + 1)
        if (!out[field.name] || typeof out[field.name] !== 'object') {
          Object.defineProperty(out, field.name, {
            value: {},
            enumerable: true,
            writable: true,
            configurable: true
          })
        }
        const rawKey = Object.prototype.hasOwnProperty.call(entry, 'key')
          ? entry.key
          : protoDefaultValue(schema, field.mapKeyType)
        const rawVal = Object.prototype.hasOwnProperty.call(entry, 'value')
          ? entry.value
          : protoDefaultValue(schema, field.mapValType)
        const mk = String(rawKey ?? '')
        Object.defineProperty(out[field.name] as Record<string, unknown>, mk, {
          value: rawVal,
          enumerable: true,
          writable: true,
          configurable: true
        })
      } else if (field?.repeated && isPackableType(schema, field.type)) {
        // Packed repeated numeric/bool/enum values
        let p = 0
        while (p < slice.length) {
          if (['fixed32', 'sfixed32', 'float'].includes(field.type)) {
            if (p + 4 > slice.length) {
              throw new Error('Truncated packed 32-bit Protobuf field.')
            }
            const dv = new DataView(slice.buffer, slice.byteOffset + p, 4)
            p += 4
            pushVal(
              field,
              fieldNumber,
              field.type === 'float'
                ? dv.getFloat32(0, true)
                : field.type === 'sfixed32'
                  ? dv.getInt32(0, true)
                  : dv.getUint32(0, true)
            )
          } else if (['fixed64', 'sfixed64', 'double'].includes(field.type)) {
            if (p + 8 > slice.length) {
              throw new Error('Truncated packed 64-bit Protobuf field.')
            }
            const dv = new DataView(slice.buffer, slice.byteOffset + p, 8)
            p += 8
            pushVal(
              field,
              fieldNumber,
              field.type === 'double'
                ? dv.getFloat64(0, true)
                : field.type === 'sfixed64'
                  ? formatBigInt64(dv.getBigInt64(0, true), true)
                  : formatBigInt64(dv.getBigUint64(0, true), false)
            )
          } else {
            const vr = readVarintBig(slice, p)
            p = vr.next
            pushVal(field, fieldNumber, decodeVarintScalar(schema, field.type, vr.value))
          }
        }
      } else if (field?.type === 'string') {
        pushVal(field, fieldNumber, textDec.decode(slice))
      } else if (field?.type === 'bytes') {
        pushVal(field, fieldNumber, bytesToBase64(slice))
      } else if (field && lookupMessage(schema, field.type)) {
        pushVal(field, fieldNumber, decodeProtoMessage(schema, field.type, slice, depth + 1))
      } else {
        pushVal(field, fieldNumber, textDec.decode(slice))
      }
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) throw new Error('Truncated 32-bit Protobuf field.')
      const dv = new DataView(buf.buffer, buf.byteOffset + pos, 4)
      pos += 4
      const val =
        field?.type === 'float'
          ? dv.getFloat32(0, true)
          : field?.type === 'sfixed32'
            ? dv.getInt32(0, true)
            : dv.getUint32(0, true)
      pushVal(field, fieldNumber, val)
    } else {
      throw new Error(`Unsupported Protobuf wire type: ${wireType}`)
    }
  }
  return out
}
