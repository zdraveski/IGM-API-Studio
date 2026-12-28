// Generated from src/shared/proto-parser.ts by scripts/build-pages-bundle.mjs (zero-dep browser ESM)
/**
 * Zero-dependency Protobuf (.proto) parser, sample JSON builder, and binary wire codec.
 * Runs identically in browser UI frames and the Node worker (zero node:* imports).
 */

                             
              
              
                
                   
                     
                     
                     
 

const FORBIDDEN_KEYS = new Set        (['__proto__', 'constructor', 'prototype'])
const MAX_PROTO_FIELD_NUMBER = 536_870_911

                               
              
                  
                      
 

                            
              
                  
                                      
                                      
 

                              
              
                     
                  
                   
                    
                          
                          
 

                               
              
                  
                        
 

                              
                
             
                          
                                        
                                  
 

export const WELL_KNOWN_PROTO_SOURCES                                   = Object.freeze({
  'google/protobuf/timestamp.proto': `syntax = "proto3";
package google.protobuf;
message Timestamp {
  int64 seconds = 1;
  int32 nanos = 2;
}
`,
  'google/protobuf/empty.proto': `syntax = "proto3";
package google.protobuf;
message Empty {}
`,
  'google/protobuf/duration.proto': `syntax = "proto3";
package google.protobuf;
message Duration {
  int64 seconds = 1;
  int32 nanos = 2;
}
`,
  'google/protobuf/struct.proto': `syntax = "proto3";
package google.protobuf;
enum NullValue {
  NULL_VALUE = 0;
}
message Struct {
  map<string, Value> fields = 1;
}
message Value {
  oneof kind {
    NullValue null_value = 1;
    double number_value = 2;
    string string_value = 3;
    bool bool_value = 4;
    Struct struct_value = 5;
    ListValue list_value = 6;
  }
}
message ListValue {
  repeated Value values = 1;
}
`,
  'google/protobuf/wrappers.proto': `syntax = "proto3";
package google.protobuf;
message DoubleValue { double value = 1; }
message FloatValue { float value = 1; }
message Int64Value { int64 value = 1; }
message UInt64Value { uint64 value = 1; }
message Int32Value { int32 value = 1; }
message UInt32Value { uint32 value = 1; }
message BoolValue { bool value = 1; }
message StringValue { string value = 1; }
message BytesValue { bytes value = 1; }
`,
  'google/protobuf/field_mask.proto': `syntax = "proto3";
package google.protobuf;
message FieldMask {
  repeated string paths = 1;
}
`,
  'google/protobuf/any.proto': `syntax = "proto3";
package google.protobuf;
message Any {
  string type_url = 1;
  bytes value = 2;
}
`
})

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

function stripProtoComments(src        )         {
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

function findMatchingBrace(src        , openIdx        )         {
  let depth = 0
  let inStr = false
  let strChar = ''
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]
    if (inStr) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === strChar) inStr = false
      continue
    }
    if (ch === '"' || ch === "'") {
      inStr = true
      strChar = ch
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function findStatementSemicolon(src        , startIdx        )         {
  let braceDepth = 0
  let bracketDepth = 0
  let inStr = false
  let strChar = ''
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i]
    if (inStr) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === strChar) inStr = false
      continue
    }
    if (ch === '"' || ch === "'") {
      inStr = true
      strChar = ch
      continue
    }
    if (ch === '{') braceDepth += 1
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1
    else if (ch === ';' && braceDepth === 0 && bracketDepth === 0) return i
  }
  return -1
}

function qualifyName(prefix        , name        )         {
  return prefix ? `${prefix}.${name}` : name
}

export function parseProtoSchema(protoText        )              {
  const clean = stripProtoComments(protoText || '')
  const syntaxMatch = clean.match(/\bsyntax\s*=\s*["']([^"']+)["']\s*;/)
  const pkgMatch = clean.match(/\bpackage\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/)
  const syntax = syntaxMatch ? syntaxMatch[1] : 'proto3'
  const pkg = pkgMatch ? pkgMatch[1] : ''

  const messages                               = Object.create(null)
  const enums                            = Object.create(null)
  const services                 = []

  const parseEnumBody = (name        , scope        , body        ) => {
    if (FORBIDDEN_KEYS.has(name)) return
    const fullName = qualifyName(scope, name)
    if (FORBIDDEN_KEYS.has(fullName)) return
    const valuesByName                         = Object.create(null)
    const namesByValue                         = {}
    for (const stmt of body.split(';')) {
      const m = stmt.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+)/)
      if (m && !FORBIDDEN_KEYS.has(m[1])) {
        const val = Number(m[2])
        valuesByName[m[1]] = val
        if (!Object.prototype.hasOwnProperty.call(namesByValue, val)) namesByValue[val] = m[1]
      }
    }
    const en            = { name, fullName, valuesByName, namesByValue }
    enums[fullName] = en
    if (!Object.prototype.hasOwnProperty.call(enums, name)) enums[name] = en
  }

  const parseMessageBody = (name        , scope        , body        , depth = 0) => {
    if (depth > 12 || FORBIDDEN_KEYS.has(name)) return
    const fullName = qualifyName(scope, name)
    if (FORBIDDEN_KEYS.has(fullName)) return
    const fields               = []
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
      // Oneof block — flatten its fields into parent message while tracking oneofGroup for last-field-wins
      const oneofHdr = rest.match(/^oneof\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/)
      if (oneofHdr) {
        const oneofName = oneofHdr[1]
        const openIdx = cursor + oneofHdr[0].length - 1
        const closeIdx = findMatchingBrace(body, openIdx)
        if (closeIdx === -1) break
        const inner = body.slice(openIdx + 1, closeIdx)
        let oCur = 0
        while (oCur < inner.length) {
          const semiIdx = findStatementSemicolon(inner, oCur)
          if (semiIdx === -1) break
          const stmt = inner.slice(oCur, semiIdx).trim()
          oCur = semiIdx + 1
          if (!stmt || /^(option|reserved|extensions|extend)\b/.test(stmt)) continue
          const fm = stmt.match(/^([.A-Za-z_][.A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)/)
          if (fm && !FORBIDDEN_KEYS.has(fm[2])) {
            fields.push({
              name: fm[2],
              type: fm[1],
              number: Number(fm[3]),
              repeated: false,
              oneofGroup: oneofName
            })
          }
        }
        cursor = closeIdx + 1
        continue
      }
      // Statement up to ';' (brace/bracket/string-aware so inline options never truncate)
      const semi = findStatementSemicolon(body, cursor)
      if (semi === -1) break
      const stmt = body.slice(cursor, semi).trim()
      cursor = semi + 1
      if (!stmt || /^(reserved|option|extensions|extend)\b/.test(stmt)) continue

      const mapMatch = stmt.match(
        /^map\s*<\s*([A-Za-z0-9_]+)\s*,\s*([.A-Za-z_][.A-Za-z0-9_]*)\s*>\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)/
      )
      if (mapMatch) {
        if (!FORBIDDEN_KEYS.has(mapMatch[3])) {
          fields.push({
            name: mapMatch[3],
            type: 'map',
            number: Number(mapMatch[4]),
            repeated: false,
            mapKeyType: mapMatch[1],
            mapValType: mapMatch[2]
          })
        }
        continue
      }

      const fieldMatch = stmt.match(
        /^(?:(repeated|optional|required)\s+)?([.A-Za-z_][.A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)/
      )
      if (fieldMatch && !FORBIDDEN_KEYS.has(fieldMatch[3])) {
        fields.push({
          name: fieldMatch[3],
          type: fieldMatch[2],
          number: Number(fieldMatch[4]),
          repeated: fieldMatch[1] === 'repeated'
        })
      }
    }

    const msg               = { name, fullName, fields }
    messages[fullName] = msg
    if (!Object.prototype.hasOwnProperty.call(messages, name)) messages[name] = msg
  }

  const parseServiceBody = (name        , body        ) => {
    const fullName = qualifyName(pkg, name)
    const methods                = []
    const rpcRe =
      /\brpc\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*(stream\s+)?([.A-Za-z_][.A-Za-z0-9_]*)\s*\)\s*returns\s*\(\s*(stream\s+)?([.A-Za-z_][.A-Za-z0-9_]*)\s*\)/g
    let m                        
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

function ownRecordGet   (map                               , key        )                {
  if (!map || !key || FORBIDDEN_KEYS.has(key)) return undefined
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined
}

function lookupMessage(
  schema             ,
  typeName        ,
  enclosingScope         
)                           {
  const isAbsolute = typeName.startsWith('.')
  const clean = isAbsolute ? typeName.slice(1) : typeName
  if (isAbsolute) {
    const exact = ownRecordGet(schema.messages, clean)
    if (exact) return exact
    const shortName = clean.split('.').pop() || clean
    return ownRecordGet(schema.messages, shortName)
  }
  if (enclosingScope) {
    let scope = enclosingScope
    while (scope) {
      const candidate = `${scope}.${clean}`
      const found = ownRecordGet(schema.messages, candidate)
      if (found) return found
      const dot = scope.lastIndexOf('.')
      scope = dot >= 0 ? scope.slice(0, dot) : ''
    }
  }
  if (schema.pkg) {
    const pkgFound = ownRecordGet(schema.messages, `${schema.pkg}.${clean}`)
    if (pkgFound) return pkgFound
  }
  const direct = ownRecordGet(schema.messages, clean)
  if (direct) return direct
  const shortName = clean.split('.').pop() || clean
  return ownRecordGet(schema.messages, shortName)
}

function lookupEnum(
  schema             ,
  typeName        ,
  enclosingScope         
)                        {
  const isAbsolute = typeName.startsWith('.')
  const clean = isAbsolute ? typeName.slice(1) : typeName
  if (isAbsolute) {
    const exact = ownRecordGet(schema.enums, clean)
    if (exact) return exact
    const shortName = clean.split('.').pop() || clean
    return ownRecordGet(schema.enums, shortName)
  }
  if (enclosingScope) {
    let scope = enclosingScope
    while (scope) {
      const candidate = `${scope}.${clean}`
      const found = ownRecordGet(schema.enums, candidate)
      if (found) return found
      const dot = scope.lastIndexOf('.')
      scope = dot >= 0 ? scope.slice(0, dot) : ''
    }
  }
  if (schema.pkg) {
    const pkgFound = ownRecordGet(schema.enums, `${schema.pkg}.${clean}`)
    if (pkgFound) return pkgFound
  }
  const direct = ownRecordGet(schema.enums, clean)
  if (direct) return direct
  const shortName = clean.split('.').pop() || clean
  return ownRecordGet(schema.enums, shortName)
}

export function mergeProtoSchemas(schemas               )              {
  if (!schemas || schemas.length === 0) {
    return {
      syntax: 'proto3',
      pkg: '',
      services: [],
      messages: Object.create(null),
      enums: Object.create(null)
    }
  }
  const primary = schemas[0]
  const messages                               = Object.create(null)
  const enums                            = Object.create(null)
  const services                 = []
  const seenServices = new Set        ()
  const uniqueMessages                 = []
  const seenMsgFull = new Set        ()
  const uniqueEnums              = []
  const seenEnumFull = new Set        ()

  for (const s of schemas) {
    for (const svc of s.services || []) {
      if (!seenServices.has(svc.fullName)) {
        seenServices.add(svc.fullName)
        services.push(svc)
      }
    }
    for (const msg of Object.values(s.messages || {})) {
      if (!msg || FORBIDDEN_KEYS.has(msg.name) || FORBIDDEN_KEYS.has(msg.fullName)) continue
      if (!seenMsgFull.has(msg.fullName)) {
        seenMsgFull.add(msg.fullName)
        uniqueMessages.push(msg)
      }
    }
    for (const en of Object.values(s.enums || {})) {
      if (!en || FORBIDDEN_KEYS.has(en.name) || FORBIDDEN_KEYS.has(en.fullName)) continue
      if (!seenEnumFull.has(en.fullName)) {
        seenEnumFull.add(en.fullName)
        uniqueEnums.push(en)
      }
    }
  }

  // Register fullNames first so short aliases never overwrite qualified types
  for (const msg of uniqueMessages) messages[msg.fullName] = msg
  for (const msg of uniqueMessages) {
    if (!Object.prototype.hasOwnProperty.call(messages, msg.name)) messages[msg.name] = msg
  }
  for (const en of uniqueEnums) enums[en.fullName] = en
  for (const en of uniqueEnums) {
    if (!Object.prototype.hasOwnProperty.call(enums, en.name)) enums[en.name] = en
  }

  return {
    syntax: primary.syntax || 'proto3',
    pkg: primary.pkg || '',
    services,
    messages,
    enums
  }
}

export function parseProtoSources(sources          )              {
  const parsed                = []
  for (const src of sources || []) {
    if (typeof src === 'string' && src.trim()) {
      parsed.push(parseProtoSchema(src))
    }
  }
  return mergeProtoSchemas(parsed)
}

export function schemaToProtoPreview(schema             )         {
  const out           = []
  out.push(`syntax = "${schema.syntax || 'proto3'}";`)
  if (schema.pkg) out.push(`package ${schema.pkg};`)
  out.push('')

  for (const svc of schema.services || []) {
    out.push(`service ${svc.name} {`)
    for (const m of svc.methods) {
      const inPart = m.clientStreaming ? `stream ${m.inputType}` : m.inputType
      const outPart = m.serverStreaming ? `stream ${m.outputType}` : m.outputType
      out.push(`  rpc ${m.name} (${inPart}) returns (${outPart});`)
    }
    out.push('}')
    out.push('')
  }

  const seenEnums = new Set        ()
  for (const en of Object.values(schema.enums || {})) {
    if (seenEnums.has(en.fullName)) continue
    seenEnums.add(en.fullName)
    out.push(`// ${en.fullName}`)
    out.push(`enum ${en.name} {`)
    for (const [valName, num] of Object.entries(en.valuesByName)) {
      out.push(`  ${valName} = ${num};`)
    }
    out.push('}')
    out.push('')
  }

  const seenMsgs = new Set        ()
  for (const msg of Object.values(schema.messages || {})) {
    if (seenMsgs.has(msg.fullName)) continue
    seenMsgs.add(msg.fullName)
    out.push(`// ${msg.fullName}`)
    out.push(`message ${msg.name} {`)
    for (const f of msg.fields) {
      if (f.type === 'map' && f.mapKeyType && f.mapValType) {
        out.push(`  map<${f.mapKeyType}, ${f.mapValType}> ${f.name} = ${f.number};`)
      } else {
        const prefix = f.repeated ? 'repeated ' : ''
        out.push(`  ${prefix}${f.type} ${f.name} = ${f.number};`)
      }
    }
    out.push('}')
    out.push('')
  }

  return out.join('\n').trimEnd() + '\n'
}

export const protoSchemaToText = schemaToProtoPreview

function sampleScalarValue(
  schema             ,
  typeName        ,
  depth        ,
  enclosingScope         
)          {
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
  const en = lookupEnum(schema, typeName, enclosingScope)
  if (en) return Object.keys(en.valuesByName)[0] || 0
  if (depth < 4) {
    const msg = lookupMessage(schema, typeName, enclosingScope)
    if (msg) return buildSampleProtoPayload(schema, msg.fullName, depth + 1)
  }
  return {}
}

export function buildSampleProtoPayload(
  schema             ,
  messageName        ,
  depth = 0
)                          {
  const msg = lookupMessage(schema, messageName)
  if (!msg || depth > 5) return {}
  const out                          = {}
  for (const f of msg.fields) {
    if (f.type === 'map' && f.mapValType) {
      out[f.name] = { key: sampleScalarValue(schema, f.mapValType, depth + 1, msg.fullName) }
    } else if (f.repeated) {
      out[f.name] = [sampleScalarValue(schema, f.type, depth + 1, msg.fullName)]
    } else {
      out[f.name] = sampleScalarValue(schema, f.type, depth + 1, msg.fullName)
    }
  }
  return out
}

// --- Pure Protobuf Binary Wire Encoder / Decoder ---

const textEnc = new TextEncoder()
const textDec = new TextDecoder()

function base64ToBytes(b64        )             {
  const clean = b64.replace(/\s+/g, '')
  if (!clean) return new Uint8Array(0)
  const padded = clean.length % 4 ? clean + '='.repeat(4 - (clean.length % 4)) : clean
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToBase64(bytes            )         {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function pushVarintBig(out          , value        )       {
  let v = BigInt.asUintN(64, value)
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
}

function pushTag(out          , fieldNumber        , wireType        )       {
  if (!Number.isInteger(fieldNumber) || fieldNumber < 1 || fieldNumber > MAX_PROTO_FIELD_NUMBER) {
    throw new Error(`Invalid Protobuf field number: ${fieldNumber}`)
  }
  pushVarintBig(out, (BigInt(fieldNumber) << 3n) | BigInt(wireType & 7))
}

function pushLengthDelimited(out          , fieldNumber        , payload            )       {
  pushTag(out, fieldNumber, 2)
  pushVarintBig(out, BigInt(payload.length))
  for (let i = 0; i < payload.length; i++) out.push(payload[i])
}

function zigzagEncode32(n        )         {
  return BigInt(((n << 1) ^ (n >> 31)) >>> 0)
}

function zigzagEncode64(n        )         {
  return BigInt.asUintN(64, (n << 1n) ^ (n >> 63n))
}

function zigzagDecode64(u        )         {
  const u64 = BigInt.asUintN(64, u)
  return (u64 >> 1n) ^ -(u64 & 1n)
}

function toBigIntSafe(val         )         {
  if (typeof val === 'bigint') return val
  if (typeof val === 'number' && Number.isFinite(val)) return BigInt(Math.trunc(val))
  if (typeof val === 'string' && /^-?\d+$/.test(val.trim())) return BigInt(val.trim())
  if (typeof val === 'boolean') return val ? 1n : 0n
  return 0n
}

function encodeScalarField(
  out          ,
  schema             ,
  fieldNumber        ,
  typeName        ,
  val         ,
  depth        ,
  enclosingScope         
)       {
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
  if (typeName === 'int32') {
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, BigInt.asIntN(32, toBigIntSafe(val)))
    return
  }
  if (typeName === 'uint32') {
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, BigInt.asUintN(32, toBigIntSafe(val)))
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
  const en = lookupEnum(schema, typeName, enclosingScope)
  if (en) {
    const num =
      typeof val === 'string' && Object.prototype.hasOwnProperty.call(en.valuesByName, val)
        ? en.valuesByName[val]
        : Number(val) || 0
    pushTag(out, fieldNumber, 0)
    pushVarintBig(out, BigInt(num))
    return
  }
  const subMsg = lookupMessage(schema, typeName, enclosingScope)
  if (subMsg && typeof val === 'object' && !Array.isArray(val)) {
    const encoded = encodeProtoMessage(schema, subMsg.fullName, val                           , depth + 1)
    pushLengthDelimited(out, fieldNumber, encoded)
  }
}

export function encodeProtoMessage(
  schema             ,
  messageName        ,
  payload                         ,
  depth = 0
)             {
  if (depth > 16) throw new Error('Protobuf encoding exceeded maximum nesting depth (16).')
  const msg = lookupMessage(schema, messageName)
  if (!msg) throw new Error(`Unknown Protobuf message: ${messageName}`)
  const out           = []
  for (const field of msg.fields) {
    if (!Object.prototype.hasOwnProperty.call(payload, field.name)) continue
    const val = payload[field.name]
    if (val === undefined || val === null) continue
    if (field.type === 'map' && field.mapKeyType && field.mapValType) {
      if (typeof val === 'object' && !Array.isArray(val)) {
        for (const [mk, mv] of Object.entries(val                           )) {
          const entryBytes           = []
          encodeScalarField(entryBytes, schema, 1, field.mapKeyType, mk, depth + 1, msg.fullName)
          encodeScalarField(entryBytes, schema, 2, field.mapValType, mv, depth + 1, msg.fullName)
          pushLengthDelimited(out, field.number, new Uint8Array(entryBytes))
        }
      }
      continue
    }
    if (field.repeated) {
      if (Array.isArray(val)) {
        for (const item of val) {
          encodeScalarField(out, schema, field.number, field.type, item, depth, msg.fullName)
        }
      }
      continue
    }
    encodeScalarField(out, schema, field.number, field.type, val, depth, msg.fullName)
  }
  return new Uint8Array(out)
}

function readVarintBig(buf            , pos        )                                  {
  let result = 0n
  let shift = 0n
  let i = pos
  for (let count = 0; count < 10; count++) {
    if (i >= buf.length) throw new Error('Truncated Protobuf varint.')
    const byte = buf[i++]
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: BigInt.asUintN(64, result), next: i }
    shift += 7n
  }
  throw new Error('Malformed Protobuf varint (>10 bytes).')
}

function decodeVarintScalar(
  schema             ,
  typeName        ,
  raw        ,
  enclosingScope         
)          {
  if (typeName === 'bool') return raw !== 0n
  if (typeName === 'sint32') {
    const u32 = Number(BigInt.asUintN(32, raw)) >>> 0
    return (u32 >>> 1) ^ -(u32 & 1)
  }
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
  const en = lookupEnum(schema, typeName, enclosingScope)
  if (en) {
    const n = Number(BigInt.asIntN(32, raw))
    return en.namesByValue[n] ?? n
  }
  return Number(raw)
}

function isPackableType(schema             , typeName        , enclosingScope         )          {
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
    ].includes(typeName) || Boolean(lookupEnum(schema, typeName, enclosingScope))
  )
}

function protoDefaultValue(schema             , typeName        , enclosingScope         )          {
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
  const en = lookupEnum(schema, typeName, enclosingScope)
  if (en) return en.namesByValue[0] ?? 0
  return {}
}

function formatBigInt64(v        , signed         )                  {
  const norm = signed ? BigInt.asIntN(64, v) : BigInt.asUintN(64, v)
  return norm >= -9007199254740991n && norm <= 9007199254740991n ? Number(norm) : norm.toString()
}

function expectedWireTypeForField(
  schema             ,
  field            ,
  enclosingScope         
)                {
  const t = field.type
  if (t === 'map' || t === 'string' || t === 'bytes') return 2
  if (t === 'double' || t === 'fixed64' || t === 'sfixed64') return 1
  if (t === 'float' || t === 'fixed32' || t === 'sfixed32') return 5
  if (
    t === 'bool' ||
    t === 'int32' ||
    t === 'int64' ||
    t === 'uint32' ||
    t === 'uint64' ||
    t === 'sint32' ||
    t === 'sint64'
  ) {
    return 0
  }
  if (lookupEnum(schema, t, enclosingScope)) return 0
  if (lookupMessage(schema, t, enclosingScope)) return 2
  return null
}

function decodeProtoMessageInto(
  schema             ,
  messageName        ,
  buf            ,
  out                         ,
  depth = 0
)                          {
  if (depth > 16) throw new Error('Protobuf decoding exceeded maximum nesting depth (16).')
  const msg = lookupMessage(schema, messageName)
  const fieldsByNum = new Map                    ()
  const oneofSiblings = new Map                  ()
  if (msg) {
    for (const f of msg.fields) {
      fieldsByNum.set(f.number, f)
      if (f.oneofGroup) {
        let group = oneofSiblings.get(f.oneofGroup)
        if (!group) {
          group = []
          oneofSiblings.set(f.oneofGroup, group)
        }
        group.push(f.name)
      }
    }
  }

  const clearOneofSiblings = (field                        ) => {
    if (!field?.oneofGroup) return
    const siblings = oneofSiblings.get(field.oneofGroup)
    if (!siblings) return
    for (const sib of siblings) {
      if (sib !== field.name && Object.prototype.hasOwnProperty.call(out, sib)) {
        delete out[sib]
      }
    }
  }

  const pushVal = (field                        , num        , val         ) => {
    const key = field ? field.name : `field_${num}`
    if (FORBIDDEN_KEYS.has(key)) return
    clearOneofSiblings(field)
    if (field?.repeated) {
      if (!Object.prototype.hasOwnProperty.call(out, key) || !Array.isArray(out[key])) {
        Object.defineProperty(out, key, {
          value: [],
          enumerable: true,
          writable: true,
          configurable: true
        })
      }
      ;(out[key]             ).push(val)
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
    const fieldNumBig = tagRes.value >> 3n
    if (fieldNumBig < 1n || fieldNumBig > BigInt(MAX_PROTO_FIELD_NUMBER)) {
      throw new Error(`Invalid Protobuf field number: ${fieldNumBig.toString()}`)
    }
    const fieldNumber = Number(fieldNumBig)
    const wireType = Number(tagRes.value & 7n)
    const field = fieldsByNum.get(fieldNumber)

    if (wireType === 4) {
      throw new Error(`Unexpected Protobuf END_GROUP wire type (4) for field ${fieldNumber}.`)
    }

    if (field) {
      const expectedWt = expectedWireTypeForField(schema, field, msg?.fullName)
      if (expectedWt !== null && wireType !== expectedWt) {
        const isValidPacked =
          wireType === 2 && field.repeated && isPackableType(schema, field.type, msg?.fullName)
        if (!isValidPacked) {
          throw new Error(
            `Wire type mismatch for field "${field.name}" (#${fieldNumber}, type ${field.type}): expected wire type ${expectedWt}, got ${wireType}.`
          )
        }
      }
    }

    if (wireType === 0) {
      const vRes = readVarintBig(buf, pos)
      pos = vRes.next
      pushVal(
        field,
        fieldNumber,
        field ? decodeVarintScalar(schema, field.type, vRes.value, msg?.fullName) : Number(vRes.value)
      )
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) throw new Error('Truncated 64-bit Protobuf field.')
      const dv = new DataView(buf.buffer, buf.byteOffset + pos, 8)
      pos += 8
      let val         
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
        if (FORBIDDEN_KEYS.has(field.name)) continue
        const mapEntryFullName = msg?.fullName ? `${msg.fullName}.__MapEntry__` : '__MapEntry__'
        const entrySchema              = {
          ...schema,
          messages: {
            ...schema.messages,
            [mapEntryFullName]: {
              name: '__MapEntry__',
              fullName: mapEntryFullName,
              fields: [
                { name: 'key', type: field.mapKeyType, number: 1, repeated: false },
                { name: 'value', type: field.mapValType, number: 2, repeated: false }
              ]
            }
          }
        }
        const entry = decodeProtoMessage(entrySchema, mapEntryFullName, slice, depth + 1)
        if (
          !Object.prototype.hasOwnProperty.call(out, field.name) ||
          !out[field.name] ||
          typeof out[field.name] !== 'object' ||
          Array.isArray(out[field.name])
        ) {
          Object.defineProperty(out, field.name, {
            value: {},
            enumerable: true,
            writable: true,
            configurable: true
          })
        }
        const rawKey = Object.prototype.hasOwnProperty.call(entry, 'key')
          ? entry.key
          : protoDefaultValue(schema, field.mapKeyType, msg?.fullName)
        const rawVal = Object.prototype.hasOwnProperty.call(entry, 'value')
          ? entry.value
          : protoDefaultValue(schema, field.mapValType, msg?.fullName)
        const mk = String(rawKey ?? '')
        Object.defineProperty(out[field.name]                           , mk, {
          value: rawVal,
          enumerable: true,
          writable: true,
          configurable: true
        })
      } else if (field?.repeated && isPackableType(schema, field.type, msg?.fullName)) {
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
            pushVal(field, fieldNumber, decodeVarintScalar(schema, field.type, vr.value, msg?.fullName))
          }
        }
      } else if (field?.type === 'string') {
        pushVal(field, fieldNumber, textDec.decode(slice))
      } else if (field?.type === 'bytes') {
        pushVal(field, fieldNumber, bytesToBase64(slice))
      } else if (field && lookupMessage(schema, field.type, msg?.fullName)) {
        const targetMsg = lookupMessage(schema, field.type, msg?.fullName) 
        if (!field.repeated) {
          if (FORBIDDEN_KEYS.has(field.name)) continue
          clearOneofSiblings(field)
          const existing = Object.prototype.hasOwnProperty.call(out, field.name)
            ? out[field.name]
            : undefined
          if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
            decodeProtoMessageInto(
              schema,
              targetMsg.fullName,
              slice,
              existing                           ,
              depth + 1
            )
          } else {
            const subObj                          = {}
            decodeProtoMessageInto(schema, targetMsg.fullName, slice, subObj, depth + 1)
            Object.defineProperty(out, field.name, {
              value: subObj,
              enumerable: true,
              writable: true,
              configurable: true
            })
          }
        } else {
          pushVal(field, fieldNumber, decodeProtoMessage(schema, targetMsg.fullName, slice, depth + 1))
        }
      } else {
        pushVal(field, fieldNumber, textDec.decode(slice))
      }
    } else if (wireType === 3) {
      pos = skipProtoGroup(buf, pos, fieldNumber, depth + 1)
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

export function decodeProtoMessage(
  schema             ,
  messageName        ,
  buf            ,
  depth = 0
)                          {
  return decodeProtoMessageInto(schema, messageName, buf, {}, depth)
}

function skipProtoGroup(
  buf            ,
  startPos        ,
  groupFieldNumber        ,
  depth        
)         {
  if (depth > 32) throw new Error('Protobuf group nesting exceeded maximum depth (32).')
  let pos = startPos
  while (pos < buf.length) {
    const tagRes = readVarintBig(buf, pos)
    pos = tagRes.next
    const fnBig = tagRes.value >> 3n
    if (fnBig < 1n || fnBig > BigInt(MAX_PROTO_FIELD_NUMBER)) {
      throw new Error(`Invalid Protobuf field number inside group: ${fnBig.toString()}`)
    }
    const fn = Number(fnBig)
    const wt = Number(tagRes.value & 7n)
    if (wt === 4) {
      if (fn === groupFieldNumber) return pos
      throw new Error(
        `Mismatched Protobuf END_GROUP field number ${fn} (expected ${groupFieldNumber}).`
      )
    }
    if (wt === 0) {
      pos = readVarintBig(buf, pos).next
    } else if (wt === 1) {
      if (pos + 8 > buf.length) throw new Error('Truncated 64-bit field inside group.')
      pos += 8
    } else if (wt === 2) {
      const lenRes = readVarintBig(buf, pos)
      const len = Number(lenRes.value)
      pos = lenRes.next + len
      if (len < 0 || pos > buf.length) throw new Error('Truncated length-delimited field inside group.')
    } else if (wt === 3) {
      pos = skipProtoGroup(buf, pos, fn, depth + 1)
    } else if (wt === 5) {
      if (pos + 4 > buf.length) throw new Error('Truncated 32-bit field inside group.')
      pos += 4
    } else {
      throw new Error(`Unsupported Protobuf wire type inside group: ${wt}`)
    }
  }
  throw new Error(`Unterminated Protobuf group for field ${groupFieldNumber}.`)
}

// --- Zero-dependency binary FileDescriptorProto decoder (for gRPC Server Reflection) ---

const FDP_TYPE_NAMES                                   = Object.freeze({
  1: 'double',
  2: 'float',
  3: 'int64',
  4: 'uint64',
  5: 'int32',
  6: 'fixed64',
  7: 'fixed32',
  8: 'bool',
  9: 'string',
  10: 'group',
  11: 'message',
  12: 'bytes',
  13: 'uint32',
  14: 'enum',
  15: 'sfixed32',
  16: 'sfixed64',
  17: 'sint32',
  18: 'sint64'
})

function walkRawWire(
  buf            ,
  onField                                                                                                 ,
  depth = 0
)       {
  if (depth > 32) throw new Error('FileDescriptorProto nesting exceeded maximum depth (32).')
  let pos = 0
  while (pos < buf.length) {
    const tagRes = readVarintBig(buf, pos)
    pos = tagRes.next
    const fieldNumBig = tagRes.value >> 3n
    if (fieldNumBig < 1n || fieldNumBig > BigInt(MAX_PROTO_FIELD_NUMBER)) {
      throw new Error(`Invalid FileDescriptorProto field number: ${fieldNumBig.toString()}`)
    }
    const fieldNumber = Number(fieldNumBig)
    const wireType = Number(tagRes.value & 7n)
    if (wireType === 0) {
      const vRes = readVarintBig(buf, pos)
      pos = vRes.next
      onField(fieldNumber, 0, vRes.value, null)
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) throw new Error('Truncated 64-bit FileDescriptorProto field.')
      const slice = buf.subarray(pos, pos + 8)
      pos += 8
      onField(fieldNumber, 1, 0n, slice)
    } else if (wireType === 2) {
      const lenRes = readVarintBig(buf, pos)
      pos = lenRes.next
      const len = Number(lenRes.value)
      if (len < 0 || pos + len > buf.length) {
        throw new Error('Truncated length-delimited FileDescriptorProto field.')
      }
      const slice = buf.subarray(pos, pos + len)
      pos += len
      onField(fieldNumber, 2, 0n, slice)
    } else if (wireType === 3) {
      pos = skipProtoGroup(buf, pos, fieldNumber, depth + 1)
    } else if (wireType === 4) {
      throw new Error(`Unexpected FileDescriptorProto END_GROUP wire type (4) for field ${fieldNumber}.`)
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) throw new Error('Truncated 32-bit FileDescriptorProto field.')
      const slice = buf.subarray(pos, pos + 4)
      pos += 4
      onField(fieldNumber, 5, 0n, slice)
    } else {
      throw new Error(`Unsupported FileDescriptorProto wire type: ${wireType}`)
    }
  }
}

function decodeEnumDescriptorProto(
  buf            ,
  scope        ,
  enums                           ,
  depth        
)       {
  let name = ''
  const valuesByName                         = Object.create(null)
  const namesByValue                         = {}

  walkRawWire(
    buf,
    (fn, wt, _v, bytes) => {
      if (fn === 1 && wt === 2 && bytes) {
        name = textDec.decode(bytes)
      } else if (fn === 2 && wt === 2 && bytes) {
        let vName = ''
        let vNum = 0
        walkRawWire(
          bytes,
          (vfn, vwt, vv, vbytes) => {
            if (vfn === 1 && vwt === 2 && vbytes) vName = textDec.decode(vbytes)
            else if (vfn === 2 && vwt === 0) vNum = Number(BigInt.asIntN(32, vv))
          },
          depth + 1
        )
        if (vName && !FORBIDDEN_KEYS.has(vName)) {
          valuesByName[vName] = vNum
          if (!Object.prototype.hasOwnProperty.call(namesByValue, vNum)) namesByValue[vNum] = vName
        }
      }
    },
    depth
  )

  if (!name || FORBIDDEN_KEYS.has(name)) return
  const fullName = qualifyName(scope, name)
  if (FORBIDDEN_KEYS.has(fullName)) return
  const en            = { name, fullName, valuesByName, namesByValue }
  enums[fullName] = en
  if (!Object.prototype.hasOwnProperty.call(enums, name)) enums[name] = en
}

                              
              
                
               
                 
                  
                     
                          
 

                           
                  
                 
                 
 

function decodeDescriptorProto(
  buf            ,
  scope        ,
  messages                              ,
  enums                           ,
  depth        
)                         {
  let name = ''
  const rawFields                       = []
  const nestedMsgBuffers               = []
  const nestedEnumBuffers               = []
  const oneofNames           = []
  let isMapEntry = false

  walkRawWire(
    buf,
    (fn, wt, _v, bytes) => {
      if (fn === 1 && wt === 2 && bytes) {
        name = textDec.decode(bytes)
      } else if (fn === 2 && wt === 2 && bytes) {
        const rf                     = { name: '', number: 0, label: 1, typeNum: 9, typeName: '' }
        walkRawWire(
          bytes,
          (ffn, fwt, fv, fbytes) => {
            if (ffn === 1 && fwt === 2 && fbytes) rf.name = textDec.decode(fbytes)
            else if (ffn === 3 && fwt === 0) rf.number = Number(BigInt.asIntN(32, fv))
            else if (ffn === 4 && fwt === 0) rf.label = Number(fv)
            else if (ffn === 5 && fwt === 0) rf.typeNum = Number(fv)
            else if (ffn === 6 && fwt === 2 && fbytes) {
              rf.typeName = textDec.decode(fbytes).replace(/^\./, '')
            } else if (ffn === 9 && fwt === 0) {
              rf.oneofIndex = Number(BigInt.asIntN(32, fv))
            } else if (ffn === 17 && fwt === 0) {
              rf.proto3Optional = fv !== 0n
            }
          },
          depth + 1
        )
        if (rf.name && rf.number > 0 && !FORBIDDEN_KEYS.has(rf.name)) rawFields.push(rf)
      } else if (fn === 3 && wt === 2 && bytes) {
        nestedMsgBuffers.push(bytes)
      } else if (fn === 4 && wt === 2 && bytes) {
        nestedEnumBuffers.push(bytes)
      } else if (fn === 7 && wt === 2 && bytes) {
        // MessageOptions: field 7 is map_entry (bool)
        walkRawWire(
          bytes,
          (ofn, owt, ov) => {
            if (ofn === 7 && owt === 0 && ov !== 0n) isMapEntry = true
          },
          depth + 1
        )
      } else if (fn === 8 && wt === 2 && bytes) {
        // OneofDescriptorProto: field 1 is name
        let oName = ''
        walkRawWire(
          bytes,
          (ofn, owt, _ov, obytes) => {
            if (ofn === 1 && owt === 2 && obytes) oName = textDec.decode(obytes)
          },
          depth + 1
        )
        oneofNames.push(oName || `oneof_${oneofNames.length}`)
      }
    },
    depth
  )

  if (!name || FORBIDDEN_KEYS.has(name)) return null
  const fullName = qualifyName(scope, name)
  if (FORBIDDEN_KEYS.has(fullName)) return null

  // Decode nested enums and messages first so map_entry synthetic messages can be resolved
  for (const eb of nestedEnumBuffers) {
    decodeEnumDescriptorProto(eb, fullName, enums, depth + 1)
  }
  const nestedMapEntries = new Map                         ()
  for (const nb of nestedMsgBuffers) {
    const me = decodeDescriptorProto(nb, fullName, messages, enums, depth + 1)
    if (me) nestedMapEntries.set(me.fullName, me)
  }

  const resolveFieldType = (rf                    )         => {
    if (rf.typeNum === 11 || rf.typeNum === 14) {
      return rf.typeName || (rf.typeNum === 14 ? 'int32' : 'message')
    }
    return FDP_TYPE_NAMES[rf.typeNum] || 'string'
  }

  if (isMapEntry) {
    const keyField = rawFields.find((f) => f.number === 1)
    const valField = rawFields.find((f) => f.number === 2)
    return {
      fullName,
      keyType: keyField ? resolveFieldType(keyField) : 'string',
      valType: valField ? resolveFieldType(valField) : 'string'
    }
  }

  const fields               = []
  for (const rf of rawFields) {
    const resolvedType = resolveFieldType(rf)
    const mapEntry =
      rf.label === 3 && rf.typeNum === 11
        ? nestedMapEntries.get(resolvedType) ||
          nestedMapEntries.get(qualifyName(fullName, resolvedType))
        : undefined
    const oneofGroup =
      rf.oneofIndex !== undefined && rf.oneofIndex >= 0 && !rf.proto3Optional
        ? oneofNames[rf.oneofIndex] || `oneof_${rf.oneofIndex}`
        : undefined
    if (mapEntry) {
      fields.push({
        name: rf.name,
        type: 'map',
        number: rf.number,
        repeated: false,
        mapKeyType: mapEntry.keyType,
        mapValType: mapEntry.valType
      })
    } else {
      fields.push({
        name: rf.name,
        type: resolvedType,
        number: rf.number,
        repeated: rf.label === 3,
        ...(oneofGroup ? { oneofGroup } : {})
      })
    }
  }

  const msg               = { name, fullName, fields }
  messages[fullName] = msg
  if (!Object.prototype.hasOwnProperty.call(messages, name)) messages[name] = msg
  return null
}

function decodeServiceDescriptorProto(
  buf            ,
  pkg        ,
  depth        
)                      {
  let name = ''
  const methods                = []
  const methodBuffers               = []

  walkRawWire(
    buf,
    (fn, wt, _v, bytes) => {
      if (fn === 1 && wt === 2 && bytes) name = textDec.decode(bytes)
      else if (fn === 2 && wt === 2 && bytes) methodBuffers.push(bytes)
    },
    depth
  )

  if (!name) return null
  const fullName = qualifyName(pkg, name)
  for (const mb of methodBuffers) {
    let mName = ''
    let inputType = ''
    let outputType = ''
    let clientStreaming = false
    let serverStreaming = false
    walkRawWire(
      mb,
      (mfn, mwt, mv, mbytes) => {
        if (mfn === 1 && mwt === 2 && mbytes) mName = textDec.decode(mbytes)
        else if (mfn === 2 && mwt === 2 && mbytes) inputType = textDec.decode(mbytes).replace(/^\./, '')
        else if (mfn === 3 && mwt === 2 && mbytes) outputType = textDec.decode(mbytes).replace(/^\./, '')
        else if (mfn === 5 && mwt === 0) clientStreaming = mv !== 0n
        else if (mfn === 6 && mwt === 0) serverStreaming = mv !== 0n
      },
      depth + 1
    )
    if (mName) {
      methods.push({
        name: mName,
        serviceName: fullName,
        fullPath: `/${fullName}/${mName}`,
        inputType,
        outputType,
        clientStreaming,
        serverStreaming
      })
    }
  }

  return { name, fullName, methods }
}

export function decodeFileDescriptorProtoWithDeps(bytes            )   
                     
              
                        
  {
  let name = ''
  let pkg = ''
  let syntax = 'proto3'
  const dependencies           = []
  const msgBuffers               = []
  const enumBuffers               = []
  const svcBuffers               = []

  walkRawWire(
    bytes,
    (fn, wt, _v, valBytes) => {
      if (!valBytes || wt !== 2) return
      if (fn === 1) name = textDec.decode(valBytes)
      else if (fn === 2) pkg = textDec.decode(valBytes)
      else if (fn === 3) dependencies.push(textDec.decode(valBytes))
      else if (fn === 4) msgBuffers.push(valBytes)
      else if (fn === 5) enumBuffers.push(valBytes)
      else if (fn === 6) svcBuffers.push(valBytes)
      else if (fn === 12) syntax = textDec.decode(valBytes) || 'proto3'
    },
    0
  )

  const messages                               = Object.create(null)
  const enums                            = Object.create(null)
  const services                 = []

  for (const eb of enumBuffers) decodeEnumDescriptorProto(eb, pkg, enums, 1)
  for (const mb of msgBuffers) decodeDescriptorProto(mb, pkg, messages, enums, 1)
  for (const sb of svcBuffers) {
    const svc = decodeServiceDescriptorProto(sb, pkg, 1)
    if (svc) services.push(svc)
  }

  return {
    schema: { syntax, pkg, services, messages, enums },
    name,
    dependencies
  }
}

export function decodeFileDescriptorProtoBytes(bytes            )              {
  return decodeFileDescriptorProtoWithDeps(bytes).schema
}
