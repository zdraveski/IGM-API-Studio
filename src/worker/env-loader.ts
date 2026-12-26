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

export function parseDotEnv(content: string): Record<string, string> {
  const vars: Record<string, string> = {}
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) continue
    let val = line.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    } else {
      const commentIdx = val.indexOf(' #')
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim()
    }
    vars[key] = val
  }
  return vars
}

export function loadWorkspaceEnvironments(rootPath: string | null): EnvironmentProfile[] {
  const profiles: EnvironmentProfile[] = []
  if (!rootPath || !fs.existsSync(rootPath)) return profiles

  // 1. Standard .env files (.env merged with .env.local -> "default", plus .env.<env>)
  const baseEnv: Record<string, string> = {}
  const readEnv = (file: string): Record<string, string> | null => {
    const full = path.join(rootPath, file)
    if (!fs.existsSync(full)) return null
    try {
      const stat = fs.statSync(full)
      if (!stat.isFile() || stat.size > 512 * 1024) return null
      return parseDotEnv(fs.readFileSync(full, 'utf8'))
    } catch {
      return null
    }
  }

  const dotEnv = readEnv('.env')
  const dotEnvLocal = readEnv('.env.local')
  if (dotEnv) Object.assign(baseEnv, dotEnv)
  if (dotEnvLocal) Object.assign(baseEnv, dotEnvLocal)
  if (Object.keys(baseEnv).length > 0) {
    profiles.push({ name: 'default (.env)', source: 'dotenv', variables: baseEnv })
  }

  // Named .env.<stage> files
  try {
    for (const entry of fs.readdirSync(rootPath)) {
      if (
        entry.startsWith('.env.') &&
        entry !== '.env.local' &&
        entry !== '.env.example' &&
        entry !== '.env.sample' &&
        entry !== '.env.template'
      ) {
        const parsed = readEnv(entry)
        if (parsed && Object.keys(parsed).length > 0) {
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

  // 2. http-client.env.json & http-client.private.env.json (JetBrains / REST Client standard)
  const mergeHttpClientJson = (fileName: string, target: Map<string, Record<string, string>>) => {
    const full = path.join(rootPath, fileName)
    if (!fs.existsSync(full)) return
    try {
      const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>
      for (const [envName, val] of Object.entries(raw)) {
        if (!val || typeof val !== 'object' || Array.isArray(val)) continue
        const existing = target.get(envName) || { ...baseEnv }
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            existing[k] = String(v)
          }
        }
        target.set(envName, existing)
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  const clientEnvs = new Map<string, Record<string, string>>()
  mergeHttpClientJson('http-client.env.json', clientEnvs)
  mergeHttpClientJson('http-client.private.env.json', clientEnvs)

  for (const [envName, vars] of clientEnvs.entries()) {
    const idx = profiles.findIndex((p) => p.name === envName)
    if (idx >= 0) {
      profiles[idx] = {
        name: envName,
        source: 'http-client',
        variables: { ...profiles[idx].variables, ...vars }
      }
    } else {
      profiles.push({ name: envName, source: 'http-client', variables: vars })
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

export function safeWriteWorkspaceFile(
  rootPath: string,
  fileName: string,
  content: string
): string {
  const cleanName = fileName
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim()
  const finalName =
    cleanName.endsWith('.http') || cleanName.endsWith('.rest')
      ? cleanName
      : `${cleanName || 'requests'}.http`
  const resolvedRoot = path.resolve(rootPath)
  const target = path.resolve(resolvedRoot, finalName)
  if (!target.startsWith(resolvedRoot + path.sep) && target !== resolvedRoot) {
    throw new Error('File path must stay inside the active workspace.')
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
  return path.relative(resolvedRoot, target).replace(/\\/g, '/')
}
