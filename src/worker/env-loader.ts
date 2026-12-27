import * as fs from 'node:fs'
import * as path from 'node:path'
import { listGraphqlOperations } from '../graphql-editor/sync'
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

const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype'])
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*\.|$)/i
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

/**
 * Validates that a workspace-relative file path is safe across POSIX & Windows:
 * rejects empty/non-string inputs, all C0/DEL control characters, leading/trailing whitespace,
 * colons (drive letters & Windows NTFS ADS), leading slashes/backslashes, absolute paths,
 * `..` traversal segments, Windows reserved DOS device basenames (CON/PRN/AUX/NUL/COM1-9/LPT1-9),
 * and segments ending in `.` or space.
 * Returns `null` when valid, or an actionable error message string when invalid.
 */
export function validateRelativeWorkspacePath(rawRel: string): string | null {
  if (typeof rawRel !== 'string' || !rawRel.trim()) {
    return 'Path must be a non-empty relative path inside the active workspace.'
  }
  if (CONTROL_CHAR_RE.test(rawRel)) {
    return 'Path contains invalid control characters.'
  }
  if (rawRel !== rawRel.trim()) {
    return 'Path must not contain leading or trailing whitespace.'
  }
  if (rawRel.includes(':')) {
    return 'Path must be relative to the active workspace and must not contain ":" characters.'
  }
  if (
    rawRel.startsWith('/') ||
    rawRel.startsWith('\\') ||
    path.isAbsolute(rawRel) ||
    path.win32.isAbsolute(rawRel) ||
    path.posix.isAbsolute(rawRel)
  ) {
    return 'Path must be relative to the active workspace.'
  }
  const segments = rawRel.split(/[/\\]/)
  let hasTargetSegment = false
  for (const seg of segments) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      return 'Path must stay inside the active workspace (outside workspace).'
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      return 'Path segment must not end with a dot or space inside the active workspace.'
    }
    if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
      return 'Path uses a reserved device name and is not allowed inside the active workspace.'
    }
    hasTargetSegment = true
  }
  if (!hasTargetSegment) {
    return 'Path must reference a file inside the active workspace.'
  }
  return null
}

export function isInsideRoot(
  realRoot: string,
  realTarget: string,
  allowRoot = true
): boolean {
  const rel = path.relative(realRoot, realTarget)
  if (!rel) return allowRoot
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Resolves an existing workspace-relative file strictly inside `workspaceRoot`,
 * validating raw + normalized inputs before any filesystem probe and checking
 * intermediate symlinks/junctions via `fs.lstatSync` + `fs.realpathSync` to prevent
 * outside-workspace traversal or target-existence oracle leaks.
 */
export function resolveContainedWorkspaceFile(
  rawPath: string,
  workspaceRoot: string,
  label = 'File'
): { realRoot: string; realTarget: string; normalizedRel: string } {
  const formatErr = (msg: string): Error => {
    if (label === 'File') return new Error(msg)
    const lowerFirst = `${msg.charAt(0).toLowerCase()}${msg.slice(1)}`
    return new Error(`${label} ${lowerFirst}`)
  }

  const rawErr = validateRelativeWorkspacePath(rawPath)
  if (rawErr) {
    throw formatErr(rawErr)
  }
  const clean = rawPath.replace(/\\/g, '/').trim()
  const cleanErr = validateRelativeWorkspacePath(clean)
  if (cleanErr) {
    throw formatErr(cleanErr)
  }

  let realRoot: string
  try {
    realRoot = fs.realpathSync(workspaceRoot)
  } catch {
    throw new Error('Workspace root does not exist or cannot be accessed.')
  }

  const candidate = path.resolve(realRoot, clean)
  if (!isInsideRoot(realRoot, candidate, false)) {
    throw new Error(`${label} path must stay inside the active workspace (outside workspace).`)
  }

  // Inspect intermediate segments before touching the final target so symlinks/junctions
  // pointing outside the workspace fail uniformly with an outside-workspace error even
  // when the external target does not exist.
  const relParts = path.relative(realRoot, candidate).split(path.sep).filter(Boolean)
  let cur = realRoot
  for (let i = 0; i < relParts.length - 1; i++) {
    cur = path.join(cur, relParts[i])
    let segStat: fs.Stats
    try {
      segStat = fs.lstatSync(cur)
    } catch {
      throw new Error(`${label} not found: ${clean}`)
    }
    if (segStat.isSymbolicLink()) {
      let realSeg: string
      try {
        realSeg = fs.realpathSync(cur)
      } catch {
        throw new Error(`${label} path must stay inside the active workspace (outside workspace).`)
      }
      if (!isInsideRoot(realRoot, realSeg, true)) {
        throw new Error(`${label} path must stay inside the active workspace (outside workspace).`)
      }
    }
  }

  let lst: fs.Stats
  try {
    lst = fs.lstatSync(candidate)
  } catch {
    throw new Error(`${label} not found: ${clean}`)
  }
  let realTarget: string
  try {
    realTarget = fs.realpathSync(candidate)
  } catch {
    if (lst.isSymbolicLink()) {
      throw new Error(`${label} path must stay inside the active workspace (outside workspace).`)
    }
    throw new Error(`${label} not found: ${clean}`)
  }
  if (!isInsideRoot(realRoot, realTarget, false)) {
    throw new Error(`${label} path must stay inside the active workspace (outside workspace).`)
  }
  const normalizedRel = path.relative(realRoot, realTarget).replace(/\\/g, '/')
  return { realRoot, realTarget, normalizedRel }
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

export function loadWorkspaceEnvironments(
  rootPath: string | null,
  warnings?: string[]
): EnvironmentProfile[] {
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
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        warnings?.push(`${fileName} must contain a JSON object at the top level.`)
        return
      }
      const raw = parsed as Record<string, unknown>
      const sharedObj = raw['$shared']
      if (sharedObj && typeof sharedObj === 'object' && !Array.isArray(sharedObj)) {
        for (const [k, v] of Object.entries(sharedObj as Record<string, unknown>)) {
          if (FORBIDDEN_KEYS.has(k)) continue
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            sharedVars[k] = String(v)
          }
        }
      }
      for (const [envName, val] of Object.entries(raw)) {
        if (envName === '$shared' || envName === '$schema' || FORBIDDEN_KEYS.has(envName)) continue
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue
        const existing = clientEnvs.get(envName) || {}
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (FORBIDDEN_KEYS.has(k)) continue
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            existing[k] = String(v)
          }
        }
        clientEnvs.set(envName, existing)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      warnings?.push(`Failed to parse ${fileName}: ${msg}`)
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
  maxFiles = 100,
  maxDepth = 6
): WorkspaceHttpFile[] {
  const results: WorkspaceHttpFile[] = []
  walkWorkspaceFiles(
    rootPath,
    { extensions: ['.http', '.rest'], maxFiles, maxDepth },
    (info, stat) => {
      if (stat.size > 512 * 1024) return
      try {
        const doc = parseHttpDocument(fs.readFileSync(info.fullPath, 'utf8'))
        results.push({
          relativePath: info.relativePath,
          fullPath: info.fullPath,
          name: info.name,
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
  )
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

export function extractGraphqlOperations(content: string): WorkspaceGraphqlOperation[] {
  return listGraphqlOperations(content)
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
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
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
  const rawInput = typeof fileName === 'string' ? fileName : ''
  const pathErr = validateRelativeWorkspacePath(rawInput)
  if (pathErr) {
    throw new Error(pathErr)
  }
  const cleanName = rawInput.replace(/\\/g, '/').trim()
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
    '.gql',
    '.proto'
  ]
  const finalName = allowedExts.some((ext) => lower.endsWith(ext))
    ? cleanName
    : `${cleanName}.http`
  const finalErr = validateRelativeWorkspacePath(finalName)
  if (finalErr) {
    throw new Error(finalErr)
  }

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
