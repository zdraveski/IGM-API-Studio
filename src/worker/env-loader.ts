import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseHttpDocument } from '../shared/http-parser'
import type { EnvironmentProfile, WorkspaceHttpFile } from '../shared/types'

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'out',
  'target',
  '.orca',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.turbo',
  'coverage'
])

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget)
  if (!rel) return true
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

function unescapeDoubleQuoted(val: string): string {
  return val
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
}

export function parseDotEnv(content: string): Record<string, string> {
  const vars: Record<string, string> = {}
  const lines = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = /^export[\t ]+/.test(trimmed) ? trimmed.replace(/^export[\t ]+/, '').trim() : trimmed
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) continue
    let rawVal = line.slice(eq + 1).trimStart()

    if (rawVal.startsWith('"') || rawVal.startsWith("'")) {
      const q = rawVal[0]
      let acc = ''
      let closed = false
      let cursor = 1

      while (true) {
        let escaped = false
        for (let j = cursor; j < rawVal.length; j++) {
          const ch = rawVal[j]
          if (escaped) {
            acc += '\\' + ch
            escaped = false
            continue
          }
          if (ch === '\\' && q === '"') {
            escaped = true
            continue
          }
          if (ch === q) {
            closed = true
            break
          }
          acc += ch
        }
        if (closed || i + 1 >= lines.length) break
        acc += '\n'
        i++
        rawVal = lines[i]
        cursor = 0
      }

      vars[key] = q === '"' ? unescapeDoubleQuoted(acc) : acc
    } else {
      const commentMatch = rawVal.match(/[\t ]+#/)
      const val = (commentMatch && commentMatch.index !== undefined
        ? rawVal.slice(0, commentMatch.index)
        : rawVal
      ).trim()
      vars[key] = val
    }
  }
  return vars
}

export function loadWorkspaceEnvironments(rootPath: string | null): EnvironmentProfile[] {
  const profiles: EnvironmentProfile[] = []
  if (!rootPath || !fs.existsSync(rootPath)) return profiles

  let realRoot: string
  try {
    realRoot = fs.realpathSync(rootPath)
  } catch {
    return profiles
  }

  const readSafeText = (file: string): string | null => {
    const full = path.join(realRoot, file)
    if (!fs.existsSync(full)) return null
    try {
      const realFull = fs.realpathSync(full)
      if (!isInsideRoot(realRoot, realFull)) return null
      const stat = fs.statSync(realFull)
      if (!stat.isFile() || stat.size > 512 * 1024) return null
      return fs.readFileSync(realFull, 'utf8')
    } catch {
      return null
    }
  }

  // 1. Standard .env files (.env merged with .env.local -> "default (.env)", plus .env.<stage>)
  const baseEnv: Record<string, string> = {}
  const dotEnv = readSafeText('.env')
  const dotEnvLocal = readSafeText('.env.local')
  if (dotEnv) Object.assign(baseEnv, parseDotEnv(dotEnv))
  if (dotEnvLocal) Object.assign(baseEnv, parseDotEnv(dotEnvLocal))
  if (Object.keys(baseEnv).length > 0) {
    profiles.push({ name: 'default (.env)', source: 'dotenv', variables: baseEnv })
  }

  try {
    for (const entry of fs.readdirSync(realRoot)) {
      if (
        entry.startsWith('.env.') &&
        entry !== '.env.local' &&
        entry !== '.env.example' &&
        entry !== '.env.sample' &&
        entry !== '.env.template'
      ) {
        const text = readSafeText(entry)
        if (!text) continue
        const parsed = parseDotEnv(text)
        if (Object.keys(parsed).length > 0) {
          const suffix = entry.slice(5)
          profiles.push({
            name: suffix,
            source: 'dotenv',
            variables: { ...baseEnv, ...parsed }
          })
        }
      }
    }
  } catch {
    // Ignore unreadable workspace root
  }

  // 2. http-client.env.json & http-client.private.env.json (supports $shared inheritance)
  const sharedVars: Record<string, string> = {}
  const clientEnvs = new Map<string, Record<string, string>>()

  const mergeHttpClientJson = (fileName: string) => {
    const text = readSafeText(fileName)
    if (!text) return
    try {
      const raw = JSON.parse(text) as Record<string, unknown>
      const sharedObj = raw['$shared']
      if (sharedObj && typeof sharedObj === 'object' && !Array.isArray(sharedObj)) {
        for (const [k, v] of Object.entries(sharedObj as Record<string, unknown>)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            sharedVars[k] = String(v)
          }
        }
      }
      for (const [envName, val] of Object.entries(raw)) {
        if (envName === '$shared' || envName === '$schema') continue
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue
        const existing = clientEnvs.get(envName) || {}
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            existing[k] = String(v)
          }
        }
        clientEnvs.set(envName, existing)
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  mergeHttpClientJson('http-client.env.json')
  mergeHttpClientJson('http-client.private.env.json')

  for (const [envName, vars] of clientEnvs.entries()) {
    const mergedVars = { ...baseEnv, ...sharedVars, ...vars }
    const idx = profiles.findIndex((p) => p.name === envName)
    if (idx >= 0) {
      profiles[idx] = {
        name: envName,
        source: 'http-client',
        variables: { ...profiles[idx].variables, ...sharedVars, ...vars }
      }
    } else {
      profiles.push({ name: envName, source: 'http-client', variables: mergedVars })
    }
  }

  return profiles
}

export function scanWorkspaceHttpFiles(
  rootPath: string | null,
  maxFiles = 60,
  maxDepth = 5
): WorkspaceHttpFile[] {
  if (!rootPath || !fs.existsSync(rootPath)) return []
  const results: WorkspaceHttpFile[] = []

  function walk(dir: string, depth: number) {
    if (depth > maxDepth || results.length >= maxFiles) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        walk(path.join(dir, entry.name), depth + 1)
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase()
        if (!lower.endsWith('.http') && !lower.endsWith('.rest')) continue
        const fullPath = path.join(dir, entry.name)
        const relativePath = path.relative(rootPath!, fullPath).replace(/\\/g, '/')
        try {
          const stat = fs.statSync(fullPath)
          if (stat.size > 512 * 1024) continue
          const doc = parseHttpDocument(fs.readFileSync(fullPath, 'utf8'))
          results.push({
            relativePath,
            fullPath,
            name: entry.name,
            requestCount: doc.requests.length,
            requests: doc.requests.map((r) => ({
              name: r.name,
              method: r.method,
              url: r.url
            }))
          })
        } catch {
          // Skip unreadable file
        }
      }
    }
  }

  walk(rootPath, 0)
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  return results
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

function lstatIfExists(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p)
  } catch {
    return null
  }
}

function walkWorkspaceFiles(
  rootPath: string | null,
  options: {
    extensions: readonly string[]
    maxFiles: number
    maxDepth: number
  },
  onFile: (
    info: { relativePath: string; fullPath: string; name: string },
    stat: fs.Stats
  ) => void
): void {
  if (!rootPath || !fs.existsSync(rootPath)) return
  let realRoot: string
  try {
    realRoot = fs.realpathSync(rootPath)
  } catch {
    return
  }

  let count = 0
  const visitedDirs = new Set<string>([realRoot])

  function walk(dir: string, depth: number): void {
    if (depth > options.maxDepth || count >= options.maxFiles) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (count >= options.maxFiles) break
      if (entry.isSymbolicLink()) continue
      const candidate = path.join(dir, entry.name)
      const lst = lstatIfExists(candidate)
      if (!lst || lst.isSymbolicLink()) continue

      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        let realDir: string
        try {
          realDir = fs.realpathSync(candidate)
        } catch {
          continue
        }
        if (!isInsideRoot(realRoot, realDir) || visitedDirs.has(realDir)) continue
        visitedDirs.add(realDir)
        walk(realDir, depth + 1)
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase()
        if (!options.extensions.some((ext) => lower.endsWith(ext))) continue
        let realFull: string
        try {
          realFull = fs.realpathSync(candidate)
        } catch {
          continue
        }
        if (!isInsideRoot(realRoot, realFull)) continue
        let stat: fs.Stats
        try {
          stat = fs.statSync(realFull)
          if (!stat.isFile()) continue
        } catch {
          continue
        }
        const relativePath = path.relative(realRoot, realFull).replace(/\\/g, '/')
        count += 1
        onFile({ relativePath, fullPath: realFull, name: entry.name }, stat)
      }
    }
  }

  walk(realRoot, 0)
}

export function scanWorkspaceProtoFiles(
  rootPath: string | null,
  maxFiles = 100,
  maxDepth = 6
): WorkspaceProtoFile[] {
  const results: WorkspaceProtoFile[] = []
  walkWorkspaceFiles(
    rootPath,
    { extensions: ['.proto'], maxFiles, maxDepth },
    (info) => {
      results.push(info)
    }
  )
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  return results
}

function isGqlIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

function isGqlIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return isGqlIdentStart(ch) || (code >= 48 && code <= 57)
}

function skipGqlWsAndComments(src: string, start: number): number {
  let i = start
  const len = src.length
  while (i < len) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ',' || ch === '\uFEFF') {
      i += 1
      continue
    }
    if (ch === '#') {
      while (i < len && src[i] !== '\n') i += 1
      continue
    }
    break
  }
  return i
}

function readGqlIdent(src: string, start: number): { ident: string; end: number } | null {
  if (start >= src.length || !isGqlIdentStart(src[start])) return null
  let end = start + 1
  while (end < src.length && isGqlIdentPart(src[end])) end += 1
  return { ident: src.slice(start, end), end }
}

function skipGqlStringLiteral(src: string, start: number): number {
  const len = src.length
  if (src.startsWith('"""', start)) {
    let i = start + 3
    while (i < len) {
      if (src[i] === '\\' && src.startsWith('"""', i + 1)) {
        i += 4
        continue
      }
      if (src.startsWith('"""', i)) {
        return i + 3
      }
      i += 1
    }
    return len
  }
  let i = start + 1
  while (i < len) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '"' || ch === '\n' || ch === '\r') {
      return ch === '"' ? i + 1 : i
    }
    i += 1
  }
  return len
}

const GQL_SDL_PREV_TOKENS = new Set([
  '@',
  '$',
  ':',
  'on',
  'type',
  'interface',
  'input',
  'enum',
  'union',
  'scalar',
  'fragment'
])

export function extractGraphqlOperations(content: string): WorkspaceGraphqlOperation[] {
  const ops: WorkspaceGraphqlOperation[] = []
  const seen = new Set<string>()
  const len = content.length
  let i = 0
  let braceDepth = 0
  let parenDepth = 0
  let prevToken = ''

  while (i < len) {
    i = skipGqlWsAndComments(content, i)
    if (i >= len) break
    const ch = content[i]

    if (ch === '"') {
      i = skipGqlStringLiteral(content, i)
      prevToken = '""'
      continue
    }
    if (ch === '{') {
      braceDepth += 1
      prevToken = '{'
      i += 1
      continue
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      prevToken = '}'
      i += 1
      continue
    }
    if (ch === '(') {
      parenDepth += 1
      prevToken = '('
      i += 1
      continue
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      prevToken = ')'
      i += 1
      continue
    }

    if (isGqlIdentStart(ch)) {
      const tok = readGqlIdent(content, i)
      if (tok) {
        i = tok.end
        if (
          braceDepth === 0 &&
          parenDepth === 0 &&
          !GQL_SDL_PREV_TOKENS.has(prevToken) &&
          (tok.ident === 'query' || tok.ident === 'mutation' || tok.ident === 'subscription')
        ) {
          const namePos = skipGqlWsAndComments(content, i)
          const nameTok = readGqlIdent(content, namePos)
          if (nameTok) {
            const afterName = skipGqlWsAndComments(content, nameTok.end)
            const nextCh = content[afterName]
            if (nextCh === '{' || nextCh === '(' || nextCh === '@') {
              const key = `${tok.ident}:${nameTok.ident}`
              if (!seen.has(key)) {
                seen.add(key)
                ops.push({ name: nameTok.ident, kind: tok.ident })
              }
              i = nameTok.end
              prevToken = nameTok.ident
              continue
            }
          }
        }
        prevToken = tok.ident
        continue
      }
    }

    prevToken = ch
    i += 1
  }

  return ops
}

export function scanWorkspaceGraphqlFiles(
  rootPath: string | null,
  maxFiles = 100,
  maxDepth = 6
): WorkspaceGraphqlFile[] {
  const results: WorkspaceGraphqlFile[] = []
  walkWorkspaceFiles(
    rootPath,
    { extensions: ['.graphql', '.gql'], maxFiles, maxDepth },
    (info, stat) => {
      let operations: WorkspaceGraphqlOperation[] = []
      if (stat.size <= 512 * 1024) {
        try {
          const content = fs.readFileSync(info.fullPath, 'utf8')
          operations = extractGraphqlOperations(content)
        } catch {
          // Keep entry with empty operations if unreadable
        }
      }
      results.push({ ...info, operations })
    }
  )
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  return results
}

function assertNoSymlinkSegments(realRoot: string, targetPath: string): void {
  const rel = path.relative(realRoot, targetPath)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('File path must stay inside the active workspace.')
  }
  const parts = rel.split(path.sep).filter(Boolean)
  let cur = realRoot
  for (const part of parts) {
    cur = path.join(cur, part)
    const st = lstatIfExists(cur)
    if (st && st.isSymbolicLink()) {
      throw new Error('Refusing to write through a symlink inside the workspace.')
    }
  }
}

function findExistingAncestorRealpath(targetPath: string): string {
  let cur = targetPath
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return fs.realpathSync(cur)
}

export function safeWriteWorkspaceFile(
  rootPath: string,
  fileName: string,
  content: string,
  overwrite = false
): string {
  const cleanName = fileName
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
  const lower = cleanName.toLowerCase()
  const allowedExts = [
    '.http',
    '.rest',
    '.mjs',
    '.yml',
    '.yaml',
    '.json',
    '.xml',
    '.md',
    '.html',
    '.graphql',
    '.gql'
  ]
  const finalName = allowedExts.some((ext) => lower.endsWith(ext))
    ? cleanName
    : `${cleanName || 'requests'}.http`

  const realRoot = fs.realpathSync(rootPath)
  let target = path.resolve(realRoot, finalName)
  if (!isInsideRoot(realRoot, target) || target === realRoot) {
    throw new Error('File path must stay inside the active workspace.')
  }

  // Block any existing or dangling symlink along the target path
  assertNoSymlinkSegments(realRoot, target)

  // Verify existing ancestor symlink does not escape workspace root
  const realAncestor = findExistingAncestorRealpath(target)
  if (!isInsideRoot(realRoot, realAncestor)) {
    throw new Error('File path must stay inside the active workspace.')
  }

  if (!overwrite && lstatIfExists(target)) {
    const ext = path.extname(target)
    const base = target.slice(0, target.length - ext.length)
    let suffix = 2
    while (lstatIfExists(`${base}-${suffix}${ext}`) && suffix < 500) {
      suffix += 1
    }
    target = `${base}-${suffix}${ext}`
    assertNoSymlinkSegments(realRoot, target)
  }

  fs.mkdirSync(path.dirname(target), { recursive: true })
  // Re-verify target parent realpath and target symlink state right before write
  const realDir = fs.realpathSync(path.dirname(target))
  if (!isInsideRoot(realRoot, realDir)) {
    throw new Error('File path must stay inside the active workspace.')
  }
  const finalStat = lstatIfExists(target)
  if (finalStat && finalStat.isSymbolicLink()) {
    throw new Error('Refusing to write through a symlink inside the workspace.')
  }

  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollow
  const fd = fs.openSync(target, flags, 0o644)
  try {
    fs.writeFileSync(fd, content, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
  return path.relative(realRoot, target).replace(/\\/g, '/')
}
