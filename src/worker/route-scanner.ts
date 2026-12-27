import * as fs from 'node:fs'
import * as path from 'node:path'
import { serializeHttpDocument } from '../shared/http-parser'
import { importOpenApiSpec } from '../shared/importers'
import type { DiscoveredRoute, HttpDocument, HttpMethod, HttpRequestBlock } from '../shared/types'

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
  'coverage',
  'bin',
  'obj'
])

const OPENAPI_FILE_RE = /(?:^|[-_.])(openapi|swagger)\.(json|ya?ml)$/i
const VALID_METHODS = new Set<HttpMethod>([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
])

function normalizeRoutePath(p: string): string {
  const clean = p.trim()
  if (!clean) return '/'
  return clean.startsWith('/') ? clean : `/${clean}`
}

function normalizeNextSegments(raw: string): string {
  const withoutGroups = raw
    .split('/')
    .filter((seg) => !(seg.startsWith('(') && seg.endsWith(')')))
    .join('/')
  return normalizeRoutePath(
    withoutGroups
      .replace(/\[\[\.\.\.([^\]]+)\]\]/g, '{{$1}}')
      .replace(/\[\.\.\.([^\]]+)\]/g, '{{$1}}')
      .replace(/\[([^\]]+)\]/g, '{{$1}}')
  )
}

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget)
  if (!rel) return true
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function lstatIfExists(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p)
  } catch {
    return null
  }
}

function scanNextJsRoute(relPath: string, content: string): DiscoveredRoute[] {
  const out: DiscoveredRoute[] = []
  // App Router (root or monorepo sub-app): (**/)(src/)?app/.../route.(ts|js|tsx|jsx)
  const appMatch = relPath.match(/(?:^|\/)(?:src\/)?app((?:\/[^/]+)*)\/route\.(?:[cm]?[jt]sx?)$/i)
  if (appMatch) {
    const routePath = normalizeNextSegments(appMatch[1] || '/')
    const found = new Set<HttpMethod>()
    const declRe =
      /export\s+(?:async\s+)?(?:function|const|let|var)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g
    let m: RegExpExecArray | null
    while ((m = declRe.exec(content)) !== null) {
      found.add(m[1] as HttpMethod)
    }
    const namedExportRe = /export\s*\{([^}]+)\}/g
    while ((m = namedExportRe.exec(content)) !== null) {
      for (const part of m[1].split(',')) {
        const asMatch = part.trim().match(/(?:as\s+)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/)
        if (asMatch) found.add(asMatch[1] as HttpMethod)
      }
    }
    for (const method of found) {
      out.push({
        framework: 'Next.js',
        method,
        path: routePath,
        sourceFile: relPath,
        name: `${method} ${routePath}`
      })
    }
    return out
  }
  // Pages API (root or monorepo sub-app): (**/)(src/)?pages/api(/...)?.(ts|js|tsx|jsx)
  const pagesMatch = relPath.match(
    /(?:^|\/)(?:src\/)?pages(\/api(?:\/.*?)?)(?:\/index)?\.(?:[cm]?[jt]sx?)$/i
  )
  if (pagesMatch) {
    const routePath = normalizeNextSegments(pagesMatch[1])
    out.push({
      framework: 'Next.js',
      method: 'GET',
      path: routePath,
      sourceFile: relPath,
      name: `GET ${routePath}`
    })
  }
  return out
}

function scanJsTsRoutes(relPath: string, content: string): DiscoveredRoute[] {
  const out: DiscoveredRoute[] = []
  // Require leading '/' on route string so app.get('port') / app.get('env') are ignored
  const re =
    /\b(?:app|router|fastify|server|api|hono|route|[A-Za-z_][A-Za-z0-9_]*(?:Router|Routes|App|Api))\.(get|post|put|patch|delete|head|options)\s*\(\s*['"`](\/[^'"`\n]{0,180})['"`]/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    const method = m[1].toUpperCase() as HttpMethod
    const routePath = m[2].replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{{$1}}')
    if (!VALID_METHODS.has(method) || routePath.includes(' ')) continue
    out.push({
      framework: 'Express/Hono',
      method,
      path: normalizeRoutePath(routePath),
      sourceFile: relPath,
      name: `${method} ${routePath}`
    })
  }
  return out
}

function scanPythonRoutes(relPath: string, content: string): DiscoveredRoute[] {
  const out: DiscoveredRoute[] = []
  const fastRe =
    /@[A-Za-z_][A-Za-z0-9_.]*\.(get|post|put|patch|delete|head|options)\s*\(\s*['"](\/[^'"\n]{0,180})['"]/gi
  let m: RegExpExecArray | null
  while ((m = fastRe.exec(content)) !== null) {
    const method = m[1].toUpperCase() as HttpMethod
    const routePath = m[2].replace(/\{([^}:]+)(?::[^}]+)?\}/g, '{{$1}}')
    out.push({
      framework: 'FastAPI/Flask',
      method,
      path: normalizeRoutePath(routePath),
      sourceFile: relPath,
      name: `${method} ${routePath}`
    })
  }
  const flaskRe =
    /@[A-Za-z_][A-Za-z0-9_.]*\.route\s*\(\s*['"](\/[^'"\n]{0,180})['"]([^)]*)\)/gi
  while ((m = flaskRe.exec(content)) !== null) {
    const routePath = m[1].replace(/<(?:[^:>]+:)?([^>]+)>/g, '{{$1}}')
    const opts = m[2] || ''
    const methodsMatch = opts.match(/methods\s*=\s*\[([^\]]+)\]/i)
    const methods: HttpMethod[] = []
    if (methodsMatch) {
      for (const tok of methodsMatch[1].match(/[A-Za-z]+/g) || []) {
        const up = tok.toUpperCase() as HttpMethod
        if (VALID_METHODS.has(up)) methods.push(up)
      }
    }
    if (methods.length === 0) methods.push('GET')
    for (const method of methods) {
      out.push({
        framework: 'FastAPI/Flask',
        method,
        path: normalizeRoutePath(routePath),
        sourceFile: relPath,
        name: `${method} ${routePath}`
      })
    }
  }
  return out
}

function scanGoRoutes(relPath: string, content: string): DiscoveredRoute[] {
  const out: DiscoveredRoute[] = []
  // Require leading '/' on route literal so req.Header.Get("Authorization") is never matched
  const re =
    /\b[A-Za-z_][A-Za-z0-9_]*\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\s*\(\s*"(\/[^"\n]{0,180})"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    const method = m[1].toUpperCase() as HttpMethod
    const routePath = m[2]
      .replace(/\{([^}]+)\}/g, '{{$1}}')
      .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{{$1}}')
    if (VALID_METHODS.has(method)) {
      out.push({
        framework: 'Go',
        method,
        path: normalizeRoutePath(routePath),
        sourceFile: relPath,
        name: `${method} ${routePath}`
      })
    }
  }
  const handleRe = /\.HandleFunc\s*\(\s*"(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(\/[^"\n]{0,180})"/g
  while ((m = handleRe.exec(content)) !== null) {
    const method = (m[1] || 'GET').toUpperCase() as HttpMethod
    const routePath = m[2].replace(/\{([^}]+)\}/g, '{{$1}}')
    out.push({
      framework: 'Go',
      method,
      path: normalizeRoutePath(routePath),
      sourceFile: relPath,
      name: `${method} ${routePath}`
    })
  }
  return out
}

function scanCSharpRoutes(relPath: string, content: string): DiscoveredRoute[] {
  const out: DiscoveredRoute[] = []
  const mapRe = /\bMap(Get|Post|Put|Patch|Delete)\s*\(\s*"(\/[^"\n]{0,180})"/g
  let m: RegExpExecArray | null
  while ((m = mapRe.exec(content)) !== null) {
    const method = m[1].toUpperCase() as HttpMethod
    const routePath = m[2].replace(/\{([^}:]+)(?::[^}]+)?\}/g, '{{$1}}')
    out.push({
      framework: 'ASP.NET',
      method,
      path: normalizeRoutePath(routePath),
      sourceFile: relPath,
      name: `${method} ${routePath}`
    })
  }
  const attrRe = /\[Http(Get|Post|Put|Patch|Delete)(?:\s*\(\s*"([^"\n]{1,180})"\s*\))?\]/g
  while ((m = attrRe.exec(content)) !== null) {
    const method = m[1].toUpperCase() as HttpMethod
    const routePath = (m[2] || '/').replace(/\{([^}:]+)(?::[^}]+)?\}/g, '{{$1}}')
    out.push({
      framework: 'ASP.NET',
      method,
      path: normalizeRoutePath(routePath),
      sourceFile: relPath,
      name: `${method} ${routePath}`
    })
  }
  return out
}

export function scanWorkspaceRoutes(
  rootPath: string | null,
  maxRoutes = 150,
  maxFiles = 400
): DiscoveredRoute[] {
  if (!rootPath || !fs.existsSync(rootPath)) return []
  let realRoot: string
  try {
    realRoot = fs.realpathSync(rootPath)
  } catch {
    return []
  }
  const found: DiscoveredRoute[] = []
  const seen = new Set<string>()
  const visitedDirs = new Set<string>([realRoot])
  let scannedFiles = 0

  const addRoute = (r: DiscoveredRoute) => {
    if (found.length >= maxRoutes) return
    const key = `${r.method} ${r.path}`
    if (seen.has(key)) return
    seen.add(key)
    found.push(r)
  }

  function walk(dir: string, depth: number) {
    if (depth > 6 || scannedFiles >= maxFiles || found.length >= maxRoutes) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (scannedFiles >= maxFiles || found.length >= maxRoutes) break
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
        const isOpenApi = OPENAPI_FILE_RE.test(entry.name)
        const isCode =
          /\.(?:[cm]?[jt]sx?|py|go|cs)$/i.test(lower) &&
          !lower.endsWith('.d.ts') &&
          !lower.includes('.test.') &&
          !lower.includes('.spec.')
        if (!isOpenApi && !isCode) continue

        let realFull: string
        try {
          realFull = fs.realpathSync(candidate)
        } catch {
          continue
        }
        if (!isInsideRoot(realRoot, realFull)) continue
        const rel = path.relative(realRoot, realFull).replace(/\\/g, '/')

        scannedFiles += 1
        try {
          const stat = fs.statSync(realFull)
          if (!stat.isFile() || stat.size > 512 * 1024) continue
          const text = fs.readFileSync(realFull, 'utf8')
          if (isOpenApi) {
            try {
              const doc = importOpenApiSpec(text)
              for (const req of doc.requests) {
                const p = req.url.replace(/^\{\{baseUrl\}\}/, '') || '/'
                addRoute({
                  framework: 'OpenAPI',
                  method: req.method,
                  path: normalizeRoutePath(p),
                  sourceFile: rel,
                  name: req.name,
                  ...(req.body ? { sampleBody: req.body } : {})
                })
              }
            } catch {
              // Ignore non-OpenAPI json/yaml
            }
          } else if (/\.(?:[cm]?[jt]sx?)$/i.test(lower)) {
            for (const r of scanNextJsRoute(rel, text)) addRoute(r)
            for (const r of scanJsTsRoutes(rel, text)) addRoute(r)
          } else if (lower.endsWith('.py')) {
            for (const r of scanPythonRoutes(rel, text)) addRoute(r)
          } else if (lower.endsWith('.go')) {
            for (const r of scanGoRoutes(rel, text)) addRoute(r)
          } else if (lower.endsWith('.cs')) {
            for (const r of scanCSharpRoutes(rel, text)) addRoute(r)
          }
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  walk(realRoot, 0)
  return found
}

export function discoveredRoutesToHttpText(
  routes: DiscoveredRoute[],
  baseUrl = 'http://localhost:3000'
): string {
  const requests: HttpRequestBlock[] = routes.map((r, i) => ({
    id: `disc-${i + 1}`,
    name: `${r.name} [${r.framework}]`,
    method: r.method,
    url: `{{baseUrl}}${r.path}`,
    headers: [
      { key: 'Accept', value: 'application/json', enabled: true },
      ...(r.sampleBody || ['POST', 'PUT', 'PATCH'].includes(r.method)
        ? [{ key: 'Content-Type', value: 'application/json', enabled: true }]
        : [])
    ],
    body: r.sampleBody || (['POST', 'PUT', 'PATCH'].includes(r.method) ? '{\n  \n}' : ''),
    auth: { type: 'none' },
    expects: [],
    comments: [`# Source: ${r.sourceFile}`]
  }))

  const doc: HttpDocument = {
    preamble: ['# Auto-discovered routes by Orca API Studio'],
    variables: [{ key: 'baseUrl', value: baseUrl, enabled: true }],
    requests
  }
  return serializeHttpDocument(doc)
}
