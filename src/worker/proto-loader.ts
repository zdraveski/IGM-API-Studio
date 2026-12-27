import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseProtoSchema, WELL_KNOWN_PROTO_SOURCES } from '../shared/proto-parser'
import type {
  ProtoEnum,
  ProtoField,
  ProtoMessage,
  ProtoMethod,
  ProtoSchema,
  ProtoService
} from '../shared/proto-parser'
import type { GrpcLoadedProto } from '../shared/types'

export type { GrpcLoadedProto }

const MAX_PROTO_FILE_BYTES = 512 * 1024
const MAX_IMPORT_DEPTH = 8
const MAX_LOADED_FILES = 40

const PROTO_SCALAR_TYPES = new Set<string>([
  'double',
  'float',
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
  'bool',
  'string',
  'bytes',
  'map'
])

export const BUILTIN_WKT_PROTOS: Readonly<Record<string, string>> = {
  'google/protobuf/timestamp.proto': `syntax = "proto3";
package google.protobuf;

message Timestamp {
  int64 seconds = 1;
  int32 nanos = 2;
}
`,
  'google/protobuf/duration.proto': `syntax = "proto3";
package google.protobuf;

message Duration {
  int64 seconds = 1;
  int32 nanos = 2;
}
`,
  'google/protobuf/empty.proto': `syntax = "proto3";
package google.protobuf;

message Empty {}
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

message DoubleValue {
  double value = 1;
}

message FloatValue {
  float value = 1;
}

message Int64Value {
  int64 value = 1;
}

message UInt64Value {
  uint64 value = 1;
}

message Int32Value {
  int32 value = 1;
}

message UInt32Value {
  uint32 value = 1;
}

message BoolValue {
  bool value = 1;
}

message StringValue {
  string value = 1;
}

message BytesValue {
  bytes value = 1;
}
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
}

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget)
  if (!rel) return true
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function canonicalKey(realPath: string): string {
  return process.platform === 'win32' ? realPath.toLowerCase() : realPath
}

function toPosixRelative(realRoot: string, realTarget: string): string {
  return path.relative(realRoot, realTarget).replace(/\\/g, '/')
}

function isAbsoluteOrUnsafeSpecifier(rawPath: string): boolean {
  if (!rawPath || /[\0\r\n]/.test(rawPath)) return true
  if (path.isAbsolute(rawPath)) return true
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) return true
  if (/^[A-Za-z]:/.test(rawPath)) return true
  return false
}

function stripCommentsAndBodies(src: string): string {
  let out = ''
  let i = 0
  let braceDepth = 0
  let inStr = false
  let strChar = ''

  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]

    if (inStr) {
      if (braceDepth === 0) out += ch
      if (ch === '\\' && i + 1 < src.length) {
        if (braceDepth === 0) out += src[i + 1]
        i += 2
        continue
      }
      if (ch === strChar) inStr = false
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

    if (ch === '"' || ch === "'") {
      inStr = true
      strChar = ch
      if (braceDepth === 0) out += ch
      i += 1
      continue
    }

    if (ch === '{') {
      if (braceDepth === 0) out += ';'
      braceDepth += 1
      i += 1
      continue
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1
      i += 1
      continue
    }

    if (braceDepth === 0) out += ch
    i += 1
  }
  return out
}

function splitTopLevelStatements(src: string): string[] {
  const stmts: string[] = []
  let start = 0
  let inStr = false
  let strChar = ''

  for (let i = 0; i < src.length; i++) {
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
    if (ch === ';') {
      stmts.push(src.slice(start, i))
      start = i + 1
    }
  }
  if (start < src.length) {
    stmts.push(src.slice(start))
  }
  return stmts
}

export function extractProtoImports(protoText: string): string[] {
  const topLevel = stripCommentsAndBodies(protoText || '')
  const imports: string[] = []
  const seen = new Set<string>()

  for (const rawStmt of splitTopLevelStatements(topLevel)) {
    const stmt = rawStmt.trim()
    if (!stmt) continue
    const m = stmt.match(/^import\s+(?:(?:public|weak)\s+)?(["'])([^"'\r\n]+)\1$/)
    if (!m) continue
    const target = m[2].trim()
    if (!target || seen.has(target)) continue
    seen.add(target)
    imports.push(target)
  }

  return imports
}

function readContainedProtoFile(realRoot: string, candidatePath: string): {
  realPath: string
  content: string
} | null {
  if (!isInsideRoot(realRoot, candidatePath)) return null
  if (!fs.existsSync(candidatePath)) return null

  let realTarget: string
  try {
    realTarget = fs.realpathSync(candidatePath)
  } catch {
    return null
  }
  if (!isInsideRoot(realRoot, realTarget)) return null
  if (!realTarget.toLowerCase().endsWith('.proto')) return null

  let stat: fs.Stats
  try {
    stat = fs.statSync(realTarget)
  } catch {
    return null
  }
  if (!stat.isFile()) return null
  if (stat.size > MAX_PROTO_FILE_BYTES) return null

  try {
    const content = fs.readFileSync(realTarget, 'utf8')
    return { realPath: realTarget, content }
  } catch {
    return null
  }
}

function resolveEntryProto(
  workspaceRoot: string,
  relativePath: string
): { realRoot: string; realEntry: string; normalizedRelativePath: string; protoText: string } {
  if (!workspaceRoot || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw new Error('Workspace root is required to load a .proto file.')
  }
  if (!relativePath || typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new Error('Relative .proto file path is required.')
  }

  const trimmedRel = relativePath.trim()
  if (isAbsoluteOrUnsafeSpecifier(trimmedRel)) {
    throw new Error('Proto file path must be relative to the workspace root.')
  }

  const rawSegments = trimmedRel.split(/[\\/]+/).filter(Boolean)
  if (rawSegments.length === 0 || rawSegments.some((seg) => seg === '..')) {
    throw new Error('Proto file path cannot traverse outside the workspace root.')
  }

  if (!trimmedRel.toLowerCase().endsWith('.proto')) {
    throw new Error('Only .proto files can be loaded.')
  }

  let realRoot: string
  try {
    realRoot = fs.realpathSync(workspaceRoot)
  } catch {
    throw new Error('Workspace root does not exist or cannot be accessed.')
  }

  const candidate = path.resolve(realRoot, trimmedRel)
  if (!isInsideRoot(realRoot, candidate) || candidate === realRoot) {
    throw new Error('Proto file path must stay inside the active workspace.')
  }

  if (!fs.existsSync(candidate)) {
    throw new Error(`Proto file not found: ${trimmedRel.replace(/\\/g, '/')}`)
  }

  let realEntry: string
  try {
    realEntry = fs.realpathSync(candidate)
  } catch {
    throw new Error(`Unable to resolve proto file: ${trimmedRel.replace(/\\/g, '/')}`)
  }

  if (!isInsideRoot(realRoot, realEntry) || realEntry === realRoot) {
    throw new Error('Refusing to load .proto file outside the active workspace.')
  }
  if (!realEntry.toLowerCase().endsWith('.proto')) {
    throw new Error('Resolved target must be a .proto file.')
  }

  const stat = fs.statSync(realEntry)
  if (!stat.isFile()) {
    throw new Error('Target proto path is not a regular file.')
  }
  if (stat.size > MAX_PROTO_FILE_BYTES) {
    throw new Error(
      `Proto file exceeds the ${Math.round(MAX_PROTO_FILE_BYTES / 1024)} KiB size limit.`
    )
  }

  const protoText = fs.readFileSync(realEntry, 'utf8')
  const normalizedRelativePath = toPosixRelative(realRoot, realEntry)
  return { realRoot, realEntry, normalizedRelativePath, protoText }
}

interface ParsedProtoUnit {
  schema: ProtoSchema
  isRoot: boolean
}

function uniqueMessagesByFullName(schema: ProtoSchema): ProtoMessage[] {
  const seen = new Set<string>()
  const list: ProtoMessage[] = []
  for (const msg of Object.values(schema.messages)) {
    if (seen.has(msg.fullName)) continue
    seen.add(msg.fullName)
    list.push(msg)
  }
  return list
}

function uniqueEnumsByFullName(schema: ProtoSchema): ProtoEnum[] {
  const seen = new Set<string>()
  const list: ProtoEnum[] = []
  for (const en of Object.values(schema.enums)) {
    if (seen.has(en.fullName)) continue
    seen.add(en.fullName)
    list.push(en)
  }
  return list
}

function scopeChain(enclosingScope: string, pkg: string): string[] {
  const scopes: string[] = []
  const seen = new Set<string>()
  const pushScope = (s: string) => {
    if (!seen.has(s)) {
      seen.add(s)
      scopes.push(s)
    }
  }

  let cur = enclosingScope
  while (cur) {
    pushScope(cur)
    const dot = cur.lastIndexOf('.')
    cur = dot > 0 ? cur.slice(0, dot) : ''
  }
  if (pkg) {
    let p = pkg
    while (p) {
      pushScope(p)
      const dot = p.lastIndexOf('.')
      p = dot > 0 ? p.slice(0, dot) : ''
    }
  }
  pushScope('')
  return scopes
}

function mergeParsedProtoUnits(units: ParsedProtoUnit[]): ProtoSchema {
  if (units.length === 0) {
    return { syntax: 'proto3', pkg: '', services: [], messages: {}, enums: {} }
  }

  const rootUnit = units[0]

  // Build global canonical fullName tables (root definitions take priority on exact collision)
  const globalMessages = new Map<string, ProtoMessage>()
  const globalEnums = new Map<string, ProtoEnum>()
  for (const unit of units) {
    for (const msg of uniqueMessagesByFullName(unit.schema)) {
      if (!globalMessages.has(msg.fullName)) globalMessages.set(msg.fullName, msg)
    }
    for (const en of uniqueEnumsByFullName(unit.schema)) {
      if (!globalEnums.has(en.fullName)) globalEnums.set(en.fullName, en)
    }
  }

  const resolveTypeName = (
    rawType: string,
    unitSchema: ProtoSchema,
    enclosingScope: string
  ): string => {
    if (!rawType || PROTO_SCALAR_TYPES.has(rawType)) return rawType
    if (rawType.startsWith('.')) return rawType.slice(1)

    const localFullMessages = new Set(uniqueMessagesByFullName(unitSchema).map((m) => m.fullName))
    const localFullEnums = new Set(uniqueEnumsByFullName(unitSchema).map((e) => e.fullName))
    const scopes = scopeChain(enclosingScope, unitSchema.pkg)

    // 1. Prefer symbols defined within the same file along the lexical scope chain
    for (const scope of scopes) {
      const candidate = scope ? `${scope}.${rawType}` : rawType
      if (localFullMessages.has(candidate) || localFullEnums.has(candidate)) {
        return candidate
      }
    }

    // 2. Then resolve against all merged files (handles same-package & cross-package imports)
    for (const scope of scopes) {
      const candidate = scope ? `${scope}.${rawType}` : rawType
      if (globalMessages.has(candidate) || globalEnums.has(candidate)) {
        return candidate
      }
    }

    return rawType
  }

  const mergedMessages: Record<string, ProtoMessage> = {}
  const mergedEnums: Record<string, ProtoEnum> = {}
  const mergedServices: ProtoService[] = []
  const seenServices = new Set<string>()

  const insertUnit = (unit: ParsedProtoUnit) => {
    for (const en of uniqueEnumsByFullName(unit.schema)) {
      const cloned: ProtoEnum = {
        name: en.name,
        fullName: en.fullName,
        valuesByName: { ...en.valuesByName },
        namesByValue: { ...en.namesByValue }
      }
      if (unit.isRoot || !(cloned.fullName in mergedEnums)) {
        mergedEnums[cloned.fullName] = cloned
      }
      if (unit.isRoot) {
        if (!(cloned.name in mergedEnums)) mergedEnums[cloned.name] = cloned
      } else if (!(cloned.name in mergedEnums)) {
        mergedEnums[cloned.name] = cloned
      }
    }

    for (const msg of uniqueMessagesByFullName(unit.schema)) {
      const resolvedFields: ProtoField[] = msg.fields.map((f) => {
        if (f.type === 'map' && f.mapKeyType && f.mapValType) {
          return {
            ...f,
            mapValType: resolveTypeName(f.mapValType, unit.schema, msg.fullName)
          }
        }
        return {
          ...f,
          type: resolveTypeName(f.type, unit.schema, msg.fullName)
        }
      })
      const cloned: ProtoMessage = {
        name: msg.name,
        fullName: msg.fullName,
        fields: resolvedFields
      }
      if (unit.isRoot || !(cloned.fullName in mergedMessages)) {
        mergedMessages[cloned.fullName] = cloned
      }
      if (!(cloned.name in mergedMessages)) {
        mergedMessages[cloned.name] = cloned
      }
    }

    for (const svc of unit.schema.services) {
      if (seenServices.has(svc.fullName)) continue
      seenServices.add(svc.fullName)
      const resolvedMethods: ProtoMethod[] = svc.methods.map((m) => ({
        ...m,
        inputType: resolveTypeName(m.inputType, unit.schema, unit.schema.pkg),
        outputType: resolveTypeName(m.outputType, unit.schema, unit.schema.pkg)
      }))
      mergedServices.push({
        name: svc.name,
        fullName: svc.fullName,
        methods: resolvedMethods
      })
    }
  }

  // Insert root first so root's short names always take precedence over imported short names
  insertUnit(rootUnit)
  for (let i = 1; i < units.length; i++) {
    insertUnit(units[i])
  }

  return {
    syntax: rootUnit.schema.syntax,
    pkg: rootUnit.schema.pkg,
    services: mergedServices,
    messages: mergedMessages,
    enums: mergedEnums
  }
}

export function loadWorkspaceProto(
  workspaceRoot: string,
  relativePath: string
): GrpcLoadedProto {
  const { realRoot, realEntry, normalizedRelativePath, protoText } = resolveEntryProto(
    workspaceRoot,
    relativePath
  )

  const visited = new Set<string>([canonicalKey(realEntry)])
  const importedFiles: string[] = []
  const importedSeen = new Set<string>()
  const missingImports: string[] = []
  const missingSeen = new Set<string>()
  const parsedUnits: ParsedProtoUnit[] = []
  let loadedFileCount = 1

  const recordImported = (label: string) => {
    if (!importedSeen.has(label)) {
      importedSeen.add(label)
      importedFiles.push(label)
    }
  }

  const recordMissing = (spec: string) => {
    if (!missingSeen.has(spec)) {
      missingSeen.add(spec)
      missingImports.push(spec)
    }
  }

  const workspaceSearchRoots = [
    realRoot,
    path.join(realRoot, 'proto'),
    path.join(realRoot, 'protos'),
    path.join(realRoot, 'api'),
    path.join(realRoot, 'idl')
  ]

  const visitProtoSource = (sourceText: string, currentDir: string | null, depth: number, isRoot: boolean) => {
    const schema = parseProtoSchema(sourceText)
    parsedUnits.push({ schema, isRoot })

    const imports = extractProtoImports(sourceText)
    for (const rawImport of imports) {
      const normImport = rawImport.replace(/\\/g, '/').trim()
      if (!normImport) continue

      // 1. Built-in Google Well-Known Types (shared source of truth + local fallback)
      const wktSource = WELL_KNOWN_PROTO_SOURCES[normImport] ?? BUILTIN_WKT_PROTOS[normImport]
      if (wktSource) {
        const wktKey = `wkt:${normImport}`
        if (visited.has(wktKey)) continue
        if (depth >= MAX_IMPORT_DEPTH || loadedFileCount >= MAX_LOADED_FILES) {
          recordMissing(normImport)
          continue
        }
        visited.add(wktKey)
        loadedFileCount += 1
        recordImported(normImport)
        visitProtoSource(wktSource, null, depth + 1, false)
        continue
      }

      if (isAbsoluteOrUnsafeSpecifier(normImport) || !normImport.toLowerCase().endsWith('.proto')) {
        recordMissing(normImport)
        continue
      }

      // 2. Relative to the importing file's directory, then workspace search roots
      const searchDirs: string[] = []
      if (currentDir) searchDirs.push(currentDir)
      for (const dir of workspaceSearchRoots) {
        if (!searchDirs.includes(dir)) searchDirs.push(dir)
      }

      let resolved: { realPath: string; content: string } | null = null
      for (const dir of searchDirs) {
        const candidate = path.resolve(dir, normImport)
        const found = readContainedProtoFile(realRoot, candidate)
        if (found) {
          resolved = found
          break
        }
      }

      if (!resolved) {
        recordMissing(normImport)
        continue
      }

      const key = canonicalKey(resolved.realPath)
      if (visited.has(key)) {
        // Cycle or already-loaded diamond import — guard cleanly without duplicating
        continue
      }

      if (depth >= MAX_IMPORT_DEPTH || loadedFileCount >= MAX_LOADED_FILES) {
        recordMissing(normImport)
        continue
      }

      visited.add(key)
      loadedFileCount += 1
      recordImported(toPosixRelative(realRoot, resolved.realPath))
      visitProtoSource(resolved.content, path.dirname(resolved.realPath), depth + 1, false)
    }
  }

  visitProtoSource(protoText, path.dirname(realEntry), 0, true)

  const schema = mergeParsedProtoUnits(parsedUnits)

  return {
    relativePath: normalizedRelativePath,
    protoText,
    schema,
    importedFiles,
    missingImports
  }
}
