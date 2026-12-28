#!/usr/bin/env node
/**
 * Zero-dependency cross-OS CI verification script for API Studio for Orca.
 * Runs in plain Node 22.18+ without requiring the Orca desktop binary or npm packages:
 *   1. Strips TypeScript types from every src/**\/*.ts file (syntax & erasable TS check)
 *   2. Verifies zero UI/shared modules import node:* built-ins (browser ESM safety)
 *   3. Validates orca-plugin.json manifest & all referenced entry/template/image assets
 *   4. Audits 100% RPC parity between UI frames and src/worker.ts
 *   5. Runs pure-Node integration tests across parser, sync, redaction, ci-export,
 *      llm-stream, importers, cookie-jar, env-loader, http-runner, and webhook-server
 */
import assert from 'node:assert/strict'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as mod from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

if (typeof mod.registerHooks !== 'function' || typeof mod.stripTypeScriptTypes !== 'function') {
  console.error(`scripts/ci-check.mjs requires Node 22.18+ (detected ${process.version}).`)
  process.exit(1)
}
const { registerHooks, stripTypeScriptTypes } = mod

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Register extensionless relative .ts resolver so plain Node can import plugin source modules directly
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL))
      const tsCandidate = path.resolve(parentDir, `${specifier}.ts`)
      if (fs.existsSync(tsCandidate)) {
        return { url: pathToFileURL(tsCandidate).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  }
})

function walkTs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) walkTs(p, out)
    else if (ent.name.endsWith('.ts')) out.push(p)
  }
  return out
}

// 1. TS strip + browser-ESM isolation check
const tsFiles = walkTs(path.join(ROOT, 'src'))
let stripErrors = 0
const browserNodeImports = []
for (const file of tsFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/')
  const src = fs.readFileSync(file, 'utf8')
  try {
    stripTypeScriptTypes(src, { mode: 'strip' })
  } catch (err) {
    stripErrors += 1
    console.error(`TS_STRIP_FAIL ${rel}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const isBrowserModule =
    !rel.endsWith('.test.ts') &&
    (rel.startsWith('src/editor/') ||
      rel.startsWith('src/graphql-editor/') ||
      rel.startsWith('src/panel/') ||
      rel.startsWith('src/shared/'))
  // Match only real top-level ESM imports (not template string payloads inside ci-export.ts)
  if (isBrowserModule && /^import\s+(?!type\s)[^\n]*from\s+['"]node:/m.test(src.split('return `')[0])) {
    browserNodeImports.push(rel)
  }
}
assert.equal(stripErrors, 0, `TypeScript strip failed on ${stripErrors} file(s)`)
assert.deepEqual(browserNodeImports, [], `Browser modules must not import node:*: ${browserNodeImports.join(', ')}`)
console.log(`PASS 1/5 TS_STRIP (${tsFiles.length} files, 0 browser node:* imports)`)

// 2. Manifest & asset integrity check
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
assert.equal(manifest.manifestVersion, 2)
assert.ok(/^\d+\.\d+\.\d+/.test(manifest.version), `Invalid semver: ${manifest.version}`)
const assetPaths = [
  manifest.main,
  manifest.icon,
  manifest.cover?.path,
  ...(manifest.screenshots || []).map((s) => s.path),
  ...(manifest.contributes?.panels || []).map((p) => p.entry),
  ...(manifest.contributes?.customEditors || []).map((e) => e.entry),
  ...(manifest.contributes?.newFiles || []).map((f) => f.template)
].filter(Boolean)
for (const relPath of assetPaths) {
  const full = path.join(ROOT, relPath)
  assert.ok(fs.existsSync(full), `Missing manifest asset: ${relPath}`)
  assert.ok(fs.statSync(full).size > 0, `Empty manifest asset: ${relPath}`)
}
console.log(`PASS 2/5 MANIFEST (${assetPaths.length} assets verified, v${manifest.version})`)

// 3. 100% RPC wiring parity (recursively scans all non-test .ts files across UI & shared dirs)
const workerSrc = fs.readFileSync(path.join(ROOT, 'src/worker.ts'), 'utf8')
const workerHandlers = new Set(
  [...workerSrc.matchAll(/orca\.panels\.handle\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
)
const uiRpcDirs = ['src/editor', 'src/graphql-editor', 'src/panel', 'src/shared']
const uiFiles = uiRpcDirs.flatMap((relDir) => {
  const absDir = path.join(ROOT, relDir)
  if (!fs.existsSync(absDir)) return []
  return walkTs(absDir).filter((file) => !file.endsWith('.test.ts') && !file.endsWith('.spec.ts'))
})
const uiRequests = new Set()
for (const file of uiFiles) {
  const s = fs.readFileSync(file, 'utf8')
  for (const m of s.matchAll(/orca\.plugin\.request\(\s*['"]([^'"]+)['"]/g)) uiRequests.add(m[1])
}
const missingWorker = [...uiRequests].filter((r) => !workerHandlers.has(r))
const missingUi = [...workerHandlers].filter((r) => !uiRequests.has(r))
assert.deepEqual(missingWorker, [], `UI requests missing worker handler: ${missingWorker.join(', ')}`)
assert.deepEqual(missingUi, [], `Worker handlers unused by UI: ${missingUi.join(', ')}`)
console.log(`PASS 3/5 RPC_AUDIT (${workerHandlers.size} RPCs 100% matched across ${uiFiles.length} UI/shared files)`)

// 4. Pure-module unit & security smoke checks
// Helper registry so Milestone A/B/C pure-Node unit & security checks can be added
// cleanly as named sub-checks without breaking Node 22.18+ strip-mode compatibility.
const registeredUnitChecks = []

function addUnitCheck(name, fn) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('Unit check name must be a non-empty string')
  }
  if (typeof fn !== 'function') {
    throw new Error(`Unit check "${name}" must provide a function`)
  }
  registeredUnitChecks.push({ name: name.trim(), fn })
}

async function withTempWorkspace(fn, prefix = 'api-studio-ci-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function runRegisteredUnitChecks() {
  const passed = []
  for (const check of registeredUnitChecks) {
    try {
      await check.fn()
      passed.push(check.name)
    } catch (err) {
      const detail = err instanceof Error ? err.stack || err.message : String(err)
      console.error(`UNIT_CHECK_FAIL [${check.name}]: ${detail}`)
      throw err
    }
  }
  return passed
}

const httpParser = await import('../src/shared/http-parser.ts')
const gqlSync = await import('../src/graphql-editor/sync.ts')
const llmStream = await import('../src/shared/llm-stream.ts')
const redaction = await import('../src/shared/redaction.ts')
const ciExport = await import('../src/shared/ci-export.ts')
const jsonHl = await import('../src/shared/json-highlight.ts')
const importers = await import('../src/shared/importers.ts')
const codegen = await import('../src/shared/codegen.ts')
const responseSchemaGen = await import('../src/shared/response-schema-gen.ts')
const openapiValidator = await import('../src/shared/openapi-validator.ts')
const datasetRunner = await import('../src/shared/dataset-runner.ts')
const responsePreview = await import('../src/shared/response-preview.ts')
const commandPalette = await import('../src/shared/command-palette.ts')
const runnerModal = await import('../src/editor/views/runner-modal.ts')
const envMatrix = await import('../src/editor/views/env-matrix.ts')
const historyView = await import('../src/panel/views/history-view.ts')
const cookiesView = await import('../src/panel/views/cookies-view.ts')
const grpcStudio = await import('../src/panel/views/grpc-studio.ts')
const mcpStudio = await import('../src/panel/views/mcp-studio.ts')
const gqlSubsView = await import('../src/graphql-editor/views/subscriptions-view.ts')
const authPanel = await import('../src/shared/auth-panel.ts')
const protoParser = await import('../src/shared/proto-parser.ts')
const envLoader = await import('../src/worker/env-loader.ts')
const httpRunner = await import('../src/worker/http-runner.ts')
const authSigner = await import('../src/worker/auth-signer.ts')
const scriptRunner = await import('../src/worker/script-runner.ts')
const protoLoader = await import('../src/worker/proto-loader.ts')
const grpcClient = await import('../src/worker/grpc-client.ts')
const { StreamManager } = await import('../src/worker/stream-manager.ts')
const { RecordingProxyServer } = await import('../src/worker/recording-proxy.ts')
const { WebhookCatcherServer } = await import('../src/worker/webhook-server.ts')
const { CookieJar } = await import('../src/worker/cookie-jar.ts')
const docsHighlight = await import('../docs/highlight.js')

addUnitCheck('parser+ci-export', () => {
  const parsed = httpParser.parseHttpDocument(`### Demo
# @expect status 200
# @expect json $.user["first-name"] == Ada
# @set fn = $.user["first-name"]
# @auth oauth2 {"tokenUrl":"https://auth.test/tok","grantType":"client_credentials","clientId":"id","clientSecret":"RAW_SEC"}
GET https://api.test/v1
`)
  assert.equal(parsed.requests[0].auth.type, 'oauth2')
  assert.equal(parsed.requests[0].expects[1].target, '$.user["first-name"]')

  const ciScript = ciExport.generateCiTestScript(parsed, [], { API_TOKEN: 'STRIP_ME' })
  assert.ok(!ciScript.includes('RAW_SEC') && !ciScript.includes('STRIP_ME'))

  const flowDoc = httpParser.parseHttpDocument('### Retry\n# @sleep 25ms\n# @retry 2 50ms\nGET https://a.test/z\n')
  assert.equal(flowDoc.requests[0].sleepMs, 25)
  assert.equal(flowDoc.requests[0].retryCount, 2)
})

addUnitCheck('graphql-sync', () => {
  const gBase = gqlSync.parseGraphqlDocument('# @endpoint https://gql.test\n# @auth apikey header X-Key {{K}}\n\nquery A { a }\n')
  const gOut = gqlSync.parseGraphqlDocument('# @endpoint https://gql.test\n# @auth bearer {{TOK}}\n\nquery A { a }\n')
  const gMine = { ...gBase, query: 'query A { a b }', auth: { type: 'apikey', key: 'X-Key', value: '{{K}}', in: 'header' } }
  const gMerged = gqlSync.mergeGraphqlDocuments(gBase, gOut, gMine)
  assert.equal(gMerged.auth?.type, 'bearer')
  assert.equal(gMerged.query, 'query A { a b }')
})

addUnitCheck('llm+redaction+jsonpath', () => {
  assert.deepEqual(
    llmStream.extractLlmDelta(JSON.stringify({ choices: [{ delta: { content: '', reasoning_content: 'ok' } }] })),
    { provider: 'openai', text: 'ok', done: false }
  )
  assert.equal(jsonHl.extractJsonPaths('{"a-b":1}')[0].path, '$["a-b"]')
  assert.ok(!redaction.redactUrl('https://u:pw@api.test/?api_key=SECRET').includes('SECRET'))
})

addUnitCheck('importers', () => {
  assert.ok(importers.importOpenApiToMockRoutes('openapi: 3.0.0\npaths:\n  /x/{id}:\n    get:\n      responses:\n        "200":\n          description: ok\n').length === 1)
  const harRes = importers.importHarArchive(
    JSON.stringify({ log: { entries: [{ request: { method: 'GET', url: 'https://a.test/x', headers: [{ name: 'Cookie', value: 's=1' }] } }] } })
  )
  assert.equal(harRes.requests.length, 1)
  assert.equal(harRes.requests[0].headers.length, 0)
  const insRes = importers.importInsomniaExport(
    JSON.stringify({ _type: 'export', resources: [{ _id: 'r1', _type: 'request', method: 'GET', url: 'https://a.test/y', headers: [] }] })
  )
  assert.equal(insRes.requests.length, 1)
})

addUnitCheck('cookie-jar', () => {
  const jar = new CookieJar()
  jar.storeFromSetCookie('https://api.test/a', ['s=1; Secure; Path=/'])
  assert.equal(jar.getCookieHeader('http://api.test/a'), null)
  assert.equal(jar.getCookieHeader('https://api.test/a'), 's=1')
})

addUnitCheck('proto-parser', () => {
  const pSchema = protoParser.parseProtoSchema(protoParser.SAMPLE_GRPC_PROTO)
  const pBytes = protoParser.encodeProtoMessage(pSchema, 'HelloRequest', { name: 'CI', count: 2, tags: ['ok'] })
  assert.deepEqual(protoParser.decodeProtoMessage(pSchema, 'HelloRequest', pBytes), { name: 'CI', count: 2, tags: ['ok'] })
})

addUnitCheck('docs-highlight-security-and-syntax', () => {
  const xss = docsHighlight.highlightCodeHtml('<img src=x onerror="alert(1)"> "[REDACTED]"', 'code')
  assert.ok(!xss.includes('<img') && xss.includes('&lt;img') && xss.includes('class="hl-redacted"'))

  const brief = docsHighlight.highlightCodeHtml('## Request\nAuthorization: Bearer [REDACTED]\nurl?api_key=%5BREDACTED%5D\n<script>x</script>', 'brief')
  assert.ok(!brief.includes('<script>') && brief.includes('class="hl-head"') && (brief.match(/hl-redacted/g) || []).length === 2)

  // Bounded linear runtime on 10,000 repeated unclosed [REDACTED tokens (no O(n^2) ReDoS)
  const evil = '[REDACTED '.repeat(10000)
  const t0 = performance.now()
  docsHighlight.highlightCodeHtml(evil, 'code')
  docsHighlight.highlightCodeHtml(evil, 'brief')
  assert.ok(performance.now() - t0 < 200, 'highlightCodeHtml must stay linear on repeated unclosed [REDACTED')

  // Escaped quotes inside Go / Java generated snippets must stay one intact string span
  const goLit = 'body := strings.NewReader("{\\"sku\\":\\"NX-18\\",\\"qty\\":2}")'
  const hlGo = docsHighlight.highlightCodeHtml(goLit, 'code')
  assert.equal((hlGo.match(/class="hl-str"/g) || []).length, 1)
  assert.ok(hlGo.includes('\\&quot;sku\\&quot;'))
})

addUnitCheck('env-loader-security-and-scanners', async () => {
  await withTempWorkspace(async (wsDir) => {
    await withTempWorkspace(async (outsideDir) => {
      // Expanded safeWriteWorkspaceFile extensions + containment
      for (const ext of ['.json', '.xml', '.md', '.html', '.graphql', '.gql', '.proto', '.http', '.rest', '.mjs', '.yml', '.yaml']) {
        const rel = envLoader.safeWriteWorkspaceFile(wsDir, `exports/out${ext}`, `sample ${ext}`, true)
        assert.equal(rel, `exports/out${ext}`)
      }
      // Disallowed extension falls back to .http
      const fallback = envLoader.safeWriteWorkspaceFile(wsDir, 'exports/script.sh', '# safe', true)
      assert.equal(fallback, 'exports/script.sh.http')
      // Escape traversal & symlink/junction writes blocked
      assert.throws(() => envLoader.safeWriteWorkspaceFile(wsDir, '../escape.json', '{}', true), /workspace/i)
      assert.throws(() => envLoader.safeWriteWorkspaceFile(wsDir, '../escape.graphql', 'query A { a }', true), /workspace/i)
      fs.writeFileSync(path.join(outsideDir, 'secret.proto'), 'syntax = "proto3";\n')
      fs.writeFileSync(path.join(outsideDir, 'secret.graphql'), 'query Secret { id }\n')
      const linkDir = path.join(wsDir, 'linked-out')
      fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      assert.throws(() => envLoader.safeWriteWorkspaceFile(wsDir, 'linked-out/pwn.json', '{}', true), /symlink|workspace/i)
      assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.json')), false)

      // scanWorkspaceProtoFiles: depth cap 6, IGNORED_DIRS, symlink exclusion, sorted, max 100
      fs.mkdirSync(path.join(wsDir, 'node_modules', 'pkg'), { recursive: true })
      fs.writeFileSync(path.join(wsDir, 'node_modules', 'pkg', 'ignored.proto'), 'syntax = "proto3";\n')
      fs.mkdirSync(path.join(wsDir, '.hidden'), { recursive: true })
      fs.writeFileSync(path.join(wsDir, '.hidden', 'ignored.proto'), 'syntax = "proto3";\n')
      const depth6Dir = path.join(wsDir, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6')
      const depth7Dir = path.join(depth6Dir, 'd7')
      fs.mkdirSync(depth7Dir, { recursive: true })
      fs.writeFileSync(path.join(wsDir, 'z.proto'), 'syntax = "proto3";\n')
      fs.writeFileSync(path.join(depth6Dir, 'ok6.proto'), 'syntax = "proto3";\n')
      fs.writeFileSync(path.join(depth7Dir, 'too-deep.proto'), 'syntax = "proto3";\n')

      const protos = envLoader.scanWorkspaceProtoFiles(wsDir)
      assert.deepEqual(
        protos.map((p) => p.relativePath),
        ['d1/d2/d3/d4/d5/d6/ok6.proto', 'exports/out.proto', 'z.proto']
      )
      assert.equal(protos[0].name, 'ok6.proto')
      assert.ok(path.isAbsolute(protos[0].fullPath))

      // scanWorkspaceGraphqlFiles: .graphql + .gql, named op extraction, comment/string/SDL safety
      fs.writeFileSync(path.join(wsDir, 'node_modules', 'pkg', 'ignored.graphql'), 'query Ignored { id }\n')
      fs.writeFileSync(path.join(depth7Dir, 'too-deep.gql'), 'query TooDeep { id }\n')
      fs.writeFileSync(
        path.join(wsDir, 'ops.graphql'),
        [
          '# @endpoint https://api.test/graphql',
          '# query CommentedOut { id }',
          '"""',
          'mutation InsideBlockString { id }',
          '"""',
          'schema { query: Query mutation: Mutation }',
          'type Query { query: String }',
          'query GetUser($id: ID! = "subscription FakeInString { id }") {',
          '  user(id: $id) { id }',
          '}',
          'mutation UpdateUser($name: String!) @auth { updateUser(name: $name) { id } }',
          'subscription OnTick { tick }',
          'query ($anon: ID) { node(id: $anon) { id } }',
          '{ shorthand { id } }'
        ].join('\n')
      )
      fs.writeFileSync(path.join(depth6Dir, 'sub.gql'), 'subscription LiveFeed @live { feed }\n')

      const gqlFiles = envLoader.scanWorkspaceGraphqlFiles(wsDir)
      const rels = gqlFiles.map((g) => g.relativePath)
      assert.deepEqual(rels, [
        'd1/d2/d3/d4/d5/d6/sub.gql',
        'exports/out.gql',
        'exports/out.graphql',
        'ops.graphql'
      ])
      const opsEntry = gqlFiles.find((g) => g.relativePath === 'ops.graphql')
      assert.deepEqual(opsEntry.operations, [
        { name: 'GetUser', kind: 'query' },
        { name: 'UpdateUser', kind: 'mutation' },
        { name: 'OnTick', kind: 'subscription' }
      ])
      const subEntry = gqlFiles.find((g) => g.relativePath === 'd1/d2/d3/d4/d5/d6/sub.gql')
      assert.deepEqual(subEntry.operations, [{ name: 'LiveFeed', kind: 'subscription' }])

      // Max 100 cap check for both scanners
      const bulkDir = path.join(wsDir, 'bulk')
      fs.mkdirSync(bulkDir, { recursive: true })
      for (let i = 0; i < 105; i++) {
        const tag = String(i).padStart(3, '0')
        fs.writeFileSync(path.join(bulkDir, `p${tag}.proto`), 'syntax = "proto3";\n')
        fs.writeFileSync(path.join(bulkDir, `q${tag}.graphql`), `query Q${tag} { id }\n`)
      }
      assert.equal(envLoader.scanWorkspaceProtoFiles(wsDir).length, 100)
      assert.equal(envLoader.scanWorkspaceGraphqlFiles(wsDir).length, 100)
    }, 'api-studio-ci-outside-')
  }, 'api-studio-ci-ws-unit-')
})

addUnitCheck('auth-signer-core', () => {
  // AWS SigV4: S3 single-encode vs non-S3 double-encode, UNSIGNED-PAYLOAD, stale strip
  const fixedDate = new Date('2026-01-15T12:34:56.000Z')
  const s3Res = authSigner.signAwsSigV4({
    method: 'PUT',
    url: 'https://s3.us-east-1.amazonaws.com/bkt/a%20b/f+1.txt?z=2&a=1',
    headers: { Authorization: 'Bearer STALE', 'X-Amz-Date': '19990101T000000Z' },
    body: 'payload',
    date: fixedDate,
    config: {
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      sessionToken: 'SESS1',
      region: 'us-east-1',
      service: 's3',
      unsignedPayload: true
    }
  })
  assert.equal(s3Res.payloadHash, 'UNSIGNED-PAYLOAD')
  assert.equal(s3Res.headers['X-Amz-Date'], '20260115T123456Z')
  assert.equal(s3Res.headers['X-Amz-Security-Token'], 'SESS1')
  assert.ok(s3Res.authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20260115/us-east-1/s3/aws4_request'))

  const nonS3Res = authSigner.signAwsSigV4({
    method: 'GET',
    url: 'https://api.us-east-1.amazonaws.com/v1//a%20b',
    date: fixedDate,
    config: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'SECRETEXAMPLE', region: 'us-east-1', service: 'execute-api' }
  })
  assert.equal(nonS3Res.payloadHash, authSigner.sha256Hex(''))
  assert.notEqual(nonS3Res.authorization, s3Res.authorization)

  // HTTP Digest RFC 7616: multi-scheme + quoted comma preference for SHA-256 + MD5/SHA-256 headers
  const ch = authSigner.parseDigestChallenge(
    'Basic realm="x", Digest realm="r, \\"q\\"", nonce="n1", algorithm=MD5, qop="auth", Digest realm="r, \\"q\\"", nonce="n2", algorithm=SHA-256, qop="auth, auth-int", stale=true'
  )
  assert.ok(ch)
  assert.equal(ch.algorithm, 'SHA-256')
  assert.equal(ch.nonce, 'n2')
  assert.equal(ch.stale, true)
  const digSha = authSigner.buildDigestAuthHeader({
    username: 'alice',
    password: 'pw',
    method: 'GET',
    uri: '/items?a=1',
    challenge: ch,
    cnonce: 'fixedcnonce'
  })
  assert.ok(digSha.startsWith('Digest ') && digSha.includes('algorithm=SHA-256') && digSha.includes('qop=auth'))
  const digMd5 = authSigner.buildDigestAuthHeader({
    username: 'alice',
    password: 'pw',
    method: 'GET',
    uri: '/items',
    challenge: { realm: 'r', nonce: 'n1', algorithm: 'MD5', qop: ['auth'] },
    cnonce: 'fixedcnonce'
  })
  assert.ok(digMd5.startsWith('Digest ') && digMd5.includes('algorithm=MD5'))

  // OAuth 1.0a RFC 5849 §3.4.1.1 exact vector (HMAC-SHA1) + independently verified HMAC-SHA256
  const pct = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  const rfcSha1 = authSigner.signOAuth1Header({
    method: 'POST',
    url: 'http://example.com/request?b5=%3D%253D&a3=a&c%40=&a2=r%20b',
    contentType: 'application/x-www-form-urlencoded',
    body: 'c2&a3=2+q',
    nonce: '9e36095838982124',
    timestamp: '137131201',
    config: {
      consumerKey: '9djdj82h48djs9d2',
      consumerSecret: 'j49sk3j29djd',
      token: 'kkk9d7dh3k39sjv7',
      tokenSecret: 'dh893hdasih9',
      signatureMethod: 'HMAC-SHA1'
    }
  })
  assert.ok(
    rfcSha1.startsWith('OAuth ') &&
      rfcSha1.includes('oauth_signature_method="HMAC-SHA1"') &&
      rfcSha1.includes('oauth_signature="IpqNm3Zqpg283x9lOhs8ksRcr%2BQ%3D"'),
    `RFC 5849 HMAC-SHA1 mismatch: ${rfcSha1}`
  )

  const o1Sha256 = authSigner.signOAuth1Header({
    method: 'POST',
    url: 'https://api.test/v1/items?a=1',
    contentType: 'application/x-www-form-urlencoded',
    body: 'b=two%20words',
    nonce: 'n123',
    timestamp: '1700000000',
    config: {
      consumerKey: 'ck',
      consumerSecret: 'cs',
      token: 'tk',
      tokenSecret: 'ts',
      signatureMethod: 'HMAC-SHA256'
    }
  })
  const expectedSha256Params = [
    ['a', '1'],
    ['b', 'two words'],
    ['oauth_consumer_key', 'ck'],
    ['oauth_nonce', 'n123'],
    ['oauth_signature_method', 'HMAC-SHA256'],
    ['oauth_timestamp', '1700000000'],
    ['oauth_token', 'tk'],
    ['oauth_version', '1.0']
  ]
    .map(([k, v]) => `${pct(k)}=${pct(v)}`)
    .join('&')
  const expectedSha256Base = `POST&${pct('https://api.test/v1/items')}&${pct(expectedSha256Params)}`
  const expectedSha256Sig = pct(
    crypto.createHmac('sha256', `${pct('cs')}&${pct('ts')}`).update(expectedSha256Base, 'utf8').digest('base64')
  )
  assert.ok(
    o1Sha256.startsWith('OAuth ') &&
      o1Sha256.includes('oauth_signature_method="HMAC-SHA256"') &&
      o1Sha256.includes(`oauth_signature="${expectedSha256Sig}"`),
    `Independent OAuth1 HMAC-SHA256 mismatch: ${o1Sha256}`
  )

  // JWT HS256 / RS256 / ES256 (IEEE P1363 64-byte sig) + decode + alg:"none" rejected
  const hs = authSigner.signJwtToken({
    algorithm: 'HS256',
    payload: { sub: 'ci-user' },
    header: { alg: 'none' },
    secret: 'ci-secret',
    expiresInSec: 300
  })
  assert.equal(hs.header.alg, 'HS256')
  assert.equal(authSigner.decodeJwtToken(`Bearer ${hs.token}`).payload.sub, 'ci-user')

  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const rs = authSigner.signJwtToken({
    algorithm: 'RS256',
    payload: { sub: 'ci-rsa' },
    secret: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' })
  })
  const [rh, rp, rsig] = rs.token.split('.')
  assert.equal(crypto.verify('sha256', Buffer.from(`${rh}.${rp}`), rsa.publicKey, Buffer.from(rsig, 'base64url')), true)

  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const es = authSigner.signJwtToken({
    algorithm: 'ES256',
    payload: { sub: 'ci-ec' },
    secret: ec.privateKey.export({ type: 'pkcs8', format: 'pem' })
  })
  const [eh, ep, esig] = es.token.split('.')
  const esSigBuf = Buffer.from(esig, 'base64url')
  assert.equal(esSigBuf.byteLength, 64)
  assert.equal(
    crypto.verify('sha256', Buffer.from(`${eh}.${ep}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, esSigBuf),
    true
  )
  assert.throws(
    () => authSigner.signJwtToken({ algorithm: 'none', payload: { sub: 'bad' }, secret: 'x' }),
    /Unsupported JWT algorithm/i
  )
})

addUnitCheck('script-runner-security', () => {
  const baseReq = { method: 'POST', url: 'https://api.test/v1', headers: {}, body: '{"a":1}' }

  // Default disabled gate
  const disabled = scriptRunner.runPreScript("env.set('x', '1')", baseReq, { allowScripts: false, vars: {} })
  assert.equal(disabled.ok, false)
  assert.ok(/allowScripts: false/i.test(disabled.error || ''))

  // Enabled pre/post mutations, assertions, and secret masking in console logs
  const pre = scriptRunner.runPreScript(
    "req.headers['X-Sig'] = crypto.hmacSha256(env.get('SEC'), req.body); env.set('k', 'v'); console.log('val:', env.get('SEC')); assert(true, 'ok')",
    baseReq,
    { allowScripts: true, vars: { SEC: 'CI_SECRET_999999' }, secretValues: ['CI_SECRET_999999'] }
  )
  assert.equal(pre.ok, true)
  assert.equal(pre.mutatedVars.k, 'v')
  assert.equal(pre.mutatedReq?.headers['X-Sig'], crypto.createHmac('sha256', 'CI_SECRET_999999').update('{"a":1}').digest('hex'))
  assert.ok(pre.logs[0]?.message.includes('[REDACTED]') && !pre.logs[0]?.message.includes('CI_SECRET_999999'))

  const post = scriptRunner.runPostScript(
    "const j = res.json(); assert.equal(j.ok, true, 'ok'); env.set('id', j.id)",
    baseReq,
    { status: 200, statusText: 'OK', ok: true, url: 'https://api.test/v1', headers: {}, body: '{"ok":true,"id":"9"}' },
    { allowScripts: true, vars: {} }
  )
  assert.equal(post.ok, true)
  assert.equal(post.mutatedVars.id, '9')
  assert.equal(post.assertions[0]?.passed, true)

  // Timeout (sync loop + microtask starvation) & escape blocks
  const timedOut = scriptRunner.runPreScript('while (true) {}', baseReq, { allowScripts: true, vars: {}, timeoutMs: 100 })
  assert.equal(timedOut.ok, false)
  const microTimedOut = scriptRunner.runPreScript(
    'function spin(){ Promise.resolve().then(spin); } spin();',
    baseReq,
    { allowScripts: true, vars: {}, timeoutMs: 100 }
  )
  assert.equal(microTimedOut.ok, false)
  for (const escapeCode of [
    "({}).constructor.constructor('return process')()",
    "env.get.constructor.constructor('return process')()",
    "eval('1+1')",
    "new Function('return 1')()",
    'new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]))',
    "throw new Proxy({}, { get() { while (true) {} } })",
    "req.headers['X-Bad'] = 'a\\r\\nb'"
  ]) {
    const res = scriptRunner.runPreScript(escapeCode, baseReq, { allowScripts: true, vars: {}, timeoutMs: 100 })
    assert.equal(res.ok, false, `Expected sandbox block for: ${escapeCode}`)
  }
})

addUnitCheck('milestone-a-parser-redaction-ci-scrub', () => {
  const doc = httpParser.parseHttpDocument(`# @auth-default aws-sigv4 {"accessKeyId":"AKIA_CI_RAW","secretAccessKey":"AWS_CI_SECRET_99","sessionToken":"AWS_CI_SESS_99","region":"us-east-1","service":"s3"}

### Inherited
# @path id = 42
# @pre-script
env.set('p', '1')
# @end-script
# @post-script
assert.equal(res.status, 200)
# @end-script
GET https://api.test/items/:id

### OptOut Binary
# @auth none
POST https://api.test/blob

< ./payload.bin

### Digest Req
# @auth digest {"username":"u","password":"DIGEST_CI_RAW_99","algorithm":"SHA-256"}
GET https://api.test/digest

### OAuth1 Req
# @auth oauth1 {"consumerKey":"ck","consumerSecret":"O1_CS_CI_RAW_99","token":"O1_TK_CI_RAW_99","tokenSecret":"O1_TS_CI_RAW_99"}
GET https://api.test/o1

### Device Req
# @auth oauth2 {"deviceAuthUrl":"https://auth.test/dev","tokenUrl":"https://auth.test/tok","grantType":"device_code","clientId":"cli","clientSecret":"DEV_CS_CI_RAW_99"}
GET https://api.test/dev
`)
  assert.equal(doc.defaultAuth?.type, 'aws-sigv4')
  assert.equal(doc.requests[0].auth.type, 'inherit')
  assert.equal(httpParser.resolveEffectiveAuth(doc.requests[0].auth, doc.defaultAuth).type, 'aws-sigv4')
  assert.equal(doc.requests[1].auth.type, 'none')
  assert.equal(doc.requests[1].bodyKind, 'binary')
  assert.equal(doc.requests[1].binaryFilePath, './payload.bin')
  assert.equal(httpParser.applyPathParams(doc.requests[0].url, doc.requests[0].pathParams), 'https://api.test/items/42')

  // Round-trip + 3-way merge defaultAuth preservation
  const rt = httpParser.parseHttpDocument(httpParser.serializeHttpDocument(doc))
  assert.deepEqual(rt.defaultAuth, doc.defaultAuth)
  assert.equal(rt.requests[0].preScript, "env.set('p', '1')")
  assert.equal(rt.requests[0].postScript, 'assert.equal(res.status, 200)')
  const mine = structuredClone(rt)
  mine.defaultAuth = { type: 'bearer', token: '{{NEW_TOK}}' }
  const merged = httpParser.mergeHttpDocuments(rt, rt, mine)
  assert.deepEqual(merged.defaultAuth, { type: 'bearer', token: '{{NEW_TOK}}' })

  // CI scrubbing strips all literal AWS/Digest/OAuth1/Device secrets
  const ciMjs = ciExport.generateCiTestScript(doc)
  for (const s of ['AKIA_CI_RAW', 'AWS_CI_SECRET_99', 'AWS_CI_SESS_99', 'DIGEST_CI_RAW_99', 'O1_CS_CI_RAW_99', 'O1_TK_CI_RAW_99', 'O1_TS_CI_RAW_99', 'DEV_CS_CI_RAW_99']) {
    assert.ok(!ciMjs.includes(s), `CI script leaked ${s}`)
  }
  assert.ok(ciMjs.includes('{{OAUTH_ACCESS_TOKEN}}'))

  // Redaction of sentWire & scriptResult
  const wire = redaction.redactSentWire({
    method: 'GET',
    url: 'https://api.test/x?x-amz-signature=RAW_SIG',
    headers: { Authorization: 'Digest username="a", response="abc"' },
    bodyPreview: 'oauth_signature=RAW_O1_SIG',
    bodyBytes: 26
  })
  assert.equal(wire.headers.Authorization, 'Digest [REDACTED]')
  assert.ok(!wire.url.includes('RAW_SIG') && !wire.bodyPreview.includes('RAW_O1_SIG'))
})

addUnitCheck('milestone-b-graphql-sync', () => {
  const schemes = [
    {
      type: 'oauth2',
      tokenUrl: 'https://auth.test/tok',
      deviceAuthUrl: 'https://auth.test/dev',
      grantType: 'device_code',
      clientId: 'cid',
      clientSecret: '{{SEC}}',
      scope: 'read'
    },
    {
      type: 'aws-sigv4',
      accessKeyId: '{{AK}}',
      secretAccessKey: '{{SK}}',
      sessionToken: '{{ST}}',
      region: 'us-east-1',
      service: 'appsync',
      unsignedPayload: true
    },
    { type: 'digest', username: 'alice', password: '{{PW}}', algorithm: 'SHA-256' },
    {
      type: 'oauth1',
      consumerKey: 'ck',
      consumerSecret: '{{CS}}',
      token: 'tk',
      tokenSecret: '{{TS}}',
      signatureMethod: 'HMAC-SHA256'
    }
  ]
  for (const auth of schemes) {
    const ser = gqlSync.serializeGraphqlDocument({
      endpoint: 'https://gql.test/v2',
      headers: [],
      auth,
      variables: '{}',
      query: 'query Ping { __typename }'
    })
    assert.ok(ser.includes(`# @auth ${auth.type} {`))
    assert.deepEqual(gqlSync.parseGraphqlDocument(ser).auth, auth)
  }
  const noneDoc = gqlSync.parseGraphqlDocument(
    '# @endpoint https://gql.test/v2\n# @auth bearer {{X}}\n# @auth none\n\nquery Ping { __typename }\n'
  )
  assert.equal(noneDoc.auth, undefined)

  // 3-way merge canonical key-order check
  const b = gqlSync.parseGraphqlDocument(
    gqlSync.serializeGraphqlDocument({
      endpoint: 'https://gql.test/v2',
      headers: [],
      auth: schemes[1],
      variables: '{}',
      query: 'query A { a }'
    })
  )
  const o = gqlSync.parseGraphqlDocument(
    gqlSync.serializeGraphqlDocument({
      endpoint: 'https://gql.test/v2',
      headers: [],
      auth: schemes[2],
      variables: '{}',
      query: 'query A { a }'
    })
  )
  const m = {
    ...b,
    query: 'query A { a b }',
    auth: {
      service: 'appsync',
      region: 'us-east-1',
      unsignedPayload: true,
      sessionToken: '{{ST}}',
      secretAccessKey: '{{SK}}',
      accessKeyId: '{{AK}}',
      type: 'aws-sigv4'
    }
  }
  const merged = gqlSync.mergeGraphqlDocuments(b, o, m)
  assert.deepEqual(merged.auth, schemes[2])
  assert.equal(merged.query, 'query A { a b }')

  // listGraphqlOperations ignores comments, strings, block strings, SDL, and anonymous ops
  const ops = gqlSync.listGraphqlOperations([
    '# query Commented { id }',
    '"""',
    'mutation InBlock { id }',
    '"""',
    'schema { query: Query }',
    'type Query { query: String }',
    'query ListUsers($q: String = "subscription InStr { id }") { users { id } }',
    'mutation SaveUser($id: ID!) { saveUser(id: $id) { id } }',
    'subscription OnEvent @live { event { id } }',
    'query { anon }',
    '{ shorthand }'
  ].join('\n'))
  assert.deepEqual(ops, [
    { name: 'ListUsers', kind: 'query' },
    { name: 'SaveUser', kind: 'mutation' },
    { name: 'OnEvent', kind: 'subscription' }
  ])
})

addUnitCheck('milestone-b-proto-fdp-and-wkts', () => {
  // All 7 built-in Google WKTs parse cleanly
  const wktKeys = Object.keys(protoParser.WELL_KNOWN_PROTO_SOURCES)
  assert.equal(wktKeys.length, 7)
  for (const key of wktKeys) {
    const s = protoParser.parseProtoSchema(protoParser.WELL_KNOWN_PROTO_SOURCES[key])
    assert.equal(s.pkg, 'google.protobuf')
    assert.ok(Object.keys(s.messages).length > 0)
  }

  // Build binary FileDescriptorProto wire bytes with dependencies, enum, map_entry, streaming service, and proto2 group skip
  const encVarint = (n) => {
    const out = []
    let v = BigInt(n)
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n))
      v >>= 7n
    }
    out.push(Number(v))
    return Buffer.from(out)
  }
  const fldBytes = (fn, buf) => Buffer.concat([encVarint((fn << 3) | 2), encVarint(buf.length), buf])
  const fldStr = (fn, str) => fldBytes(fn, Buffer.from(str, 'utf8'))
  const fldVar = (fn, val) => Buffer.concat([encVarint((fn << 3) | 0), encVarint(val)])

  const roleEnum = Buffer.concat([
    fldStr(1, 'Role'),
    fldBytes(2, Buffer.concat([fldStr(1, 'GUEST'), fldVar(2, 0)])),
    fldBytes(2, Buffer.concat([fldStr(1, 'ADMIN'), fldVar(2, 2)]))
  ])
  const mapEntryMsg = Buffer.concat([
    fldStr(1, 'MetaEntry'),
    fldBytes(2, Buffer.concat([fldStr(1, 'key'), fldVar(3, 1), fldVar(4, 1), fldVar(5, 9)])),
    fldBytes(2, Buffer.concat([fldStr(1, 'value'), fldVar(3, 2), fldVar(4, 1), fldVar(5, 5)])),
    fldBytes(7, fldVar(7, 1)) // MessageOptions.map_entry = true
  ])
  const itemMsg = Buffer.concat([
    fldStr(1, 'Item'),
    fldBytes(2, Buffer.concat([fldStr(1, 'id'), fldVar(3, 1), fldVar(4, 1), fldVar(5, 9)])),
    fldBytes(2, Buffer.concat([fldStr(1, 'role'), fldVar(3, 2), fldVar(4, 1), fldVar(5, 14), fldStr(6, '.demo.v1.Role')])),
    fldBytes(2, Buffer.concat([fldStr(1, 'meta'), fldVar(3, 3), fldVar(4, 3), fldVar(5, 11), fldStr(6, '.demo.v1.Item.MetaEntry')])),
    fldBytes(3, mapEntryMsg)
  ])
  const streamMethod = Buffer.concat([
    fldStr(1, 'Chat'),
    fldStr(2, '.demo.v1.Item'),
    fldStr(3, '.demo.v1.Item'),
    fldVar(5, 1),
    fldVar(6, 1)
  ])
  const svcDesc = Buffer.concat([fldStr(1, 'DemoService'), fldBytes(2, streamMethod)])
  // Unknown proto2 wire-type 3/4 group (field 99) must be skipped cleanly
  const groupSkip = Buffer.concat([encVarint((99 << 3) | 3), fldStr(1, 'ignored-group'), encVarint((99 << 3) | 4)])
  const fdpBytes = Buffer.concat([
    fldStr(1, 'demo.proto'),
    fldStr(2, 'demo.v1'),
    fldStr(3, 'google/protobuf/timestamp.proto'),
    fldBytes(4, itemMsg),
    fldBytes(5, roleEnum),
    fldBytes(6, svcDesc),
    groupSkip,
    fldStr(12, 'proto3')
  ])

  const decoded = protoParser.decodeFileDescriptorProtoWithDeps(new Uint8Array(fdpBytes))
  assert.equal(decoded.name, 'demo.proto')
  assert.deepEqual(decoded.dependencies, ['google/protobuf/timestamp.proto'])
  assert.equal(decoded.schema.pkg, 'demo.v1')
  assert.equal(decoded.schema.services[0].methods[0].clientStreaming, true)
  assert.equal(decoded.schema.services[0].methods[0].serverStreaming, true)
  const metaField = decoded.schema.messages['demo.v1.Item'].fields.find((f) => f.name === 'meta')
  assert.equal(metaField?.type, 'map')
  assert.equal(metaField?.mapKeyType, 'string')
  assert.equal(metaField?.mapValType, 'int32')

  // Wire encode/decode round-trip on decoded FileDescriptorProto schema + preview generation
  const wire = protoParser.encodeProtoMessage(decoded.schema, 'demo.v1.Item', {
    id: 'x1',
    role: 'ADMIN',
    meta: { count: 7 }
  })
  assert.deepEqual(protoParser.decodeProtoMessage(decoded.schema, 'demo.v1.Item', wire), {
    id: 'x1',
    role: 'ADMIN',
    meta: { count: 7 }
  })
  const preview = protoParser.schemaToProtoPreview(decoded.schema)
  assert.ok(preview.includes('service DemoService') && preview.includes('map<string, int32> meta = 3;'))
})

addUnitCheck('milestone-b-proto-loader-security', async () => {
  await withTempWorkspace(async (wsDir) => {
    await withTempWorkspace(async (outsideDir) => {
      fs.writeFileSync(path.join(outsideDir, 'escape.proto'), 'syntax = "proto3";\nmessage Evil { string s = 1; }\n')
      fs.symlinkSync(outsideDir, path.join(wsDir, 'linked-out'), process.platform === 'win32' ? 'junction' : 'dir')

      fs.mkdirSync(path.join(wsDir, 'protos', 'common'), { recursive: true })
      fs.writeFileSync(
        path.join(wsDir, 'protos', 'common', 'types.proto'),
        'syntax = "proto3";\npackage common.v1;\nimport "google/protobuf/timestamp.proto";\nmessage Status { int32 code = 1; google.protobuf.Timestamp at = 2; }\n'
      )
      fs.writeFileSync(
        path.join(wsDir, 'protos', 'cycle_a.proto'),
        'syntax = "proto3";\npackage cyc;\nimport "cycle_b.proto";\nmessage A { string v = 1; }\n'
      )
      fs.writeFileSync(
        path.join(wsDir, 'protos', 'cycle_b.proto'),
        'syntax = "proto3";\npackage cyc;\nimport "cycle_a.proto";\nmessage B { string v = 1; }\n'
      )
      fs.writeFileSync(
        path.join(wsDir, 'protos', 'main.proto'),
        [
          'syntax = "proto3";',
          'package app.v1;',
          'import "common/types.proto";',
          'import "cycle_a.proto";',
          'import "google/protobuf/empty.proto";',
          'import "linked-out/escape.proto";',
          'import "does/not/exist.proto";',
          'message Status { string label = 1; }',
          'message Req { Status local = 1; common.v1.Status shared = 2; }',
          'service App { rpc Run (Req) returns (google.protobuf.Empty); }'
        ].join('\n')
      )

      const loaded = protoLoader.loadWorkspaceProto(wsDir, 'protos/main.proto')
      assert.equal(loaded.relativePath, 'protos/main.proto')
      assert.ok(loaded.importedFiles.includes('protos/common/types.proto'))
      assert.ok(loaded.importedFiles.includes('protos/cycle_a.proto'))
      assert.ok(loaded.importedFiles.includes('protos/cycle_b.proto'))
      assert.ok(loaded.importedFiles.includes('google/protobuf/timestamp.proto'))
      assert.ok(loaded.importedFiles.includes('google/protobuf/empty.proto'))
      assert.ok(loaded.missingImports.includes('linked-out/escape.proto'))
      assert.ok(loaded.missingImports.includes('does/not/exist.proto'))
      assert.equal(loaded.schema.messages.Evil, undefined)

      // Cross-package Status collision round-trip
      const encoded = protoParser.encodeProtoMessage(loaded.schema, 'Req', {
        local: { label: 'ok' },
        shared: { code: 200, at: { seconds: 1700000000, nanos: 1 } }
      })
      assert.deepEqual(protoParser.decodeProtoMessage(loaded.schema, 'Req', encoded), {
        local: { label: 'ok' },
        shared: { code: 200, at: { seconds: 1700000000, nanos: 1 } }
      })

      // Depth cap (8) check
      fs.mkdirSync(path.join(wsDir, 'deep'), { recursive: true })
      for (let d = 0; d <= 9; d++) {
        const nextLine = d < 9 ? `import "d${d + 1}.proto";\n` : ''
        fs.writeFileSync(path.join(wsDir, 'deep', `d${d}.proto`), `syntax = "proto3";\n${nextLine}message D${d} { string v = 1; }\n`)
      }
      const deepLoaded = protoLoader.loadWorkspaceProto(wsDir, 'deep/d0.proto')
      assert.ok(deepLoaded.missingImports.includes('d9.proto'))

      // Entry containment blocks .., symlink/junction escape, absolute path, and non-.proto
      assert.throws(() => protoLoader.loadWorkspaceProto(wsDir, '../escape.proto'), /traverse|workspace/i)
      assert.throws(() => protoLoader.loadWorkspaceProto(wsDir, 'linked-out/escape.proto'), /outside|workspace/i)
      assert.throws(() => protoLoader.loadWorkspaceProto(wsDir, path.join(outsideDir, 'escape.proto')), /relative/i)
      fs.writeFileSync(path.join(wsDir, 'notes.txt'), 'hi')
      assert.throws(() => protoLoader.loadWorkspaceProto(wsDir, 'notes.txt'), /\.proto/i)
    }, 'api-studio-ci-proto-out-')
  }, 'api-studio-ci-proto-ws-')
})

addUnitCheck('milestone-b-recording-proxy', async () => {
  const targetSrv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' })
        res.end('console.log("static")')
        return
      }
      res.writeHead(201, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'sid=CI_PROXY_COOKIE_99; HttpOnly'
      })
      res.end(JSON.stringify({ ok: true, hop: req.headers['x-orca-proxy-hop'] || '', token: 'CI_PROXY_RESP_99' }))
    })
  })
  await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r))
  const targetPort = targetSrv.address().port
  const proxy = new RecordingProxyServer()

  try {
    const st = await proxy.start({ port: 0 })
    assert.equal(st.running, true)
    assert.ok(st.port && st.port > 0)

    const sendViaProxy = (targetPath, headers = {}, method = 'POST', body = '') =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: st.port, path: targetPath, method, headers },
          (res) => {
            const bufs = []
            res.on('data', (c) => bufs.push(c))
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(bufs).toString('utf8') }))
          }
        )
        req.on('error', reject)
        if (body) req.write(body)
        req.end()
      })

    const fwd = await sendViaProxy(
      `http://127.0.0.1:${targetPort}/orders?api_key=CI_PROXY_URL_99&page=1`,
      { Authorization: 'Bearer CI_PROXY_HDR_99', 'Content-Type': 'application/json' },
      'POST',
      '{"password":"CI_PROXY_BODY_99","sku":"A1"}'
    )
    assert.equal(fwd.status, 201)
    assert.equal(JSON.parse(fwd.body).hop, '1')

    await sendViaProxy(`http://127.0.0.1:${targetPort}/app.js`, {}, 'GET')

    // 508 Loop Detected on self-loop (HTTP + X-Orca-Proxy-Hop + CONNECT)
    const loopSelf = await sendViaProxy(`http://127.0.0.1:${st.port}/loop`, {}, 'GET')
    assert.equal(loopSelf.status, 508)
    const loopHop = await sendViaProxy(`http://127.0.0.1:${targetPort}/orders`, { 'X-Orca-Proxy-Hop': '1' }, 'GET')
    assert.equal(loopHop.status, 508)

    const netMod = await import('node:net')
    const connect508 = await new Promise((resolve, reject) => {
      const sock = netMod.connect(st.port, '127.0.0.1', () => {
        sock.write(`CONNECT 127.0.0.1:${st.port} HTTP/1.1\r\nHost: 127.0.0.1:${st.port}\r\n\r\n`)
      })
      let data = ''
      sock.on('data', (c) => {
        data += c.toString('utf8')
      })
      sock.on('end', () => resolve(data))
      sock.on('error', reject)
    })
    assert.ok(connect508.startsWith('HTTP/1.1 508'))

    // Secret scrubbing + status size cap + exportHttp static filtering
    const snap = proxy.getStatus()
    assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') < 140 * 1024)
    const snapStr = JSON.stringify(snap)
    for (const sec of ['CI_PROXY_URL_99', 'CI_PROXY_HDR_99', 'CI_PROXY_BODY_99', 'CI_PROXY_RESP_99', 'CI_PROXY_COOKIE_99']) {
      assert.ok(!snapStr.includes(sec), `Recording proxy leaked secret: ${sec}`)
    }
    const expFiltered = proxy.exportHttp()
    assert.equal(expFiltered.count, 1)
    assert.ok(expFiltered.content.includes('# @expect status 201') && !expFiltered.content.includes('/app.js'))
    const expAll = proxy.exportHttp({ excludeStatic: false })
    assert.equal(expAll.count, 2)
  } finally {
    await proxy.stop()
    targetSrv.closeAllConnections?.()
    await new Promise((r) => targetSrv.close(() => r()))
  }
})

// Milestone C pure-Node unit & security checks
addUnitCheck('milestone-c-importers-exporters', () => {
  const bruDoc = importers.importBrunoCollection(`
meta {
  name: List Items
}
get {
  url: {{baseUrl}}/items/:id
  auth: bearer
}
params:path {
  id: 42
}
auth:bearer {
  token: {{API_TOKEN}}
}
assert {
  res.status: eq 200
}
`)
  assert.equal(bruDoc.requests.length, 1)
  assert.equal(bruDoc.requests[0].pathParams?.[0].value, '42')
  assert.equal(bruDoc.requests[0].expects.length, 1)

  const hoppDoc = importers.importHoppscotchCollection(
    JSON.stringify({
      v: 3,
      name: 'Demo',
      auth: { authType: 'bearer', authActive: true, token: '<<TOK>>' },
      folders: [
        {
          name: 'Users',
          requests: [
            { name: 'Get', method: 'GET', endpoint: '<<baseUrl>>/users/<<id>>', auth: { authType: 'inherit' } }
          ]
        }
      ]
    })
  )
  assert.equal(hoppDoc.requests.length, 1)
  assert.equal(hoppDoc.requests[0].name, 'Users / Get')
  assert.equal(hoppDoc.requests[0].url, '{{baseUrl}}/users/{{id}}')

  const secDoc = httpParser.parseHttpDocument(`
@baseUrl = https://api.test
@secret_key = CI_REV_VAR_1

### Orders / Create
POST https://u:CI_REV_PW_2@api.test/orders/:id?api_key=CI_REV_Q_3
Authorization: Bearer CI_REV_HDR_4
Content-Type: application/json

{"password":"CI_REV_BODY_5","sku":"X1"}

### Orders / Keep Template
GET {{baseUrl}}/orders
Authorization: Bearer {{KEEP_TOK}}
`)
  const oa31 = importers.exportToOpenApi31(secDoc, { title: 'CI', version: '2.0.0' })
  const pm21 = importers.exportToPostmanV21(secDoc, { name: 'CI' })
  const har12 = importers.exportToHar12(secDoc)
  assert.equal(JSON.parse(oa31).openapi, '3.1.0')
  assert.ok(pm21.includes('{{KEEP_TOK}}'))
  assert.equal(importers.importPostmanCollection(pm21).requests.length, 2)
  assert.equal(JSON.parse(har12).log.version, '1.2')
  for (const out of [oa31, pm21, har12]) {
    for (const sec of ['CI_REV_VAR_1', 'CI_REV_PW_2', 'CI_REV_Q_3', 'CI_REV_HDR_4', 'CI_REV_BODY_5']) {
      assert.ok(!out.includes(sec), `Reverse exporter leaked ${sec}`)
    }
  }
})

addUnitCheck('milestone-c-codegen-and-schema-gen', () => {
  assert.equal(codegen.CODEGEN_TARGETS.length, 14)
  const req = {
    id: 'c1',
    name: 'Patch',
    method: 'PATCH',
    url: '{{base}}/items/:id',
    pathParams: [{ key: 'id', value: '99', enabled: true }],
    headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
    body: '{"ok":true}',
    auth: { type: 'inherit' },
    expects: [],
    comments: []
  }
  for (const t of codegen.CODEGEN_TARGETS) {
    const out = codegen.generateCodeSnippet(t.id, req, { base: 'https://cg.test' }, { type: 'bearer', token: 'tok' })
    assert.ok(out.includes('https://cg.test/items/99') && out.includes('Bearer tok'), `Codegen failed for ${t.id}`)
  }

  const payload = JSON.stringify({
    id: '123e4567-e89b-12d3-a456-426614174000',
    email: 'a@b.co',
    items: [{ n: 1, tag: null }, { n: 2, tag: 'x', opt: true }]
  })
  assert.ok(responseSchemaGen.generateTypeScriptInterface(payload, 'Res').includes('opt?: boolean'))
  assert.ok(responseSchemaGen.generateZodSchema(payload, 'Res').includes('z.string().uuid()'))
  const js = JSON.parse(responseSchemaGen.generateJsonSchema(payload, 'Res'))
  assert.equal(js.$schema, 'https://json-schema.org/draft/2020-12/schema')
  assert.equal(js.properties.email.format, 'email')
})

addUnitCheck('milestone-c-openapi-sync-and-validator', () => {
  const spec = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'CI API', version: '1.0' },
    servers: [{ url: 'https://ci.test/v1' }],
    components: {
      schemas: {
        Loop: { $ref: '#/components/schemas/Loop' },
        Item: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            evil: { type: 'string', pattern: '(a+)+$' }
          }
        }
      }
    },
    paths: {
      '/items/{id}': {
        get: {
          parameters: [{ name: 'expand', in: 'query', example: '1' }],
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } } }
          }
        }
      },
      '/loop': {
        get: {
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Loop' } } } }
          }
        }
      }
    }
  })

  const existing = httpParser.parseHttpDocument(`@baseUrl = https://ci.test/v1

### Get Item
# @expect status 200
# @set itemId = $.id
# @pre-script
env.set('p', '1')
# @end-script
GET {{baseUrl}}/items/{{id}}
`)
  const sync1 = openapiValidator.syncOpenApiIntoHttpDoc(existing, spec)
  assert.equal(sync1.added, 1)
  assert.equal(sync1.updated, 1)
  assert.equal(sync1.doc.requests[0].expects.length, 1)
  assert.equal(sync1.doc.requests[0].captures?.[0].varName, 'itemId')
  assert.equal(sync1.doc.requests[0].preScript, "env.set('p', '1')")
  const sync2 = openapiValidator.syncOpenApiIntoHttpDoc(sync1.doc, spec)
  assert.equal(sync2.added, 0)
  assert.equal(sync2.updated, 0)

  const t0 = performance.now()
  const val = openapiValidator.validateResponseAgainstOpenApi(
    spec,
    'GET',
    'https://ci.test/v1/items/1',
    200,
    JSON.stringify({ id: '123e4567-e89b-12d3-a456-426614174000', evil: `${'a'.repeat(35)}!` }),
    'application/json'
  )
  assert.ok(performance.now() - t0 < 100, 'ReDoS guard exceeded 100ms')
  assert.equal(val.valid, false)
  assert.equal(val.issues[0]?.keyword, 'pattern')
  assert.equal(
    openapiValidator.validateResponseAgainstOpenApi(spec, 'GET', 'https://ci.test/v1/loop', 200, '{}', 'application/json').valid,
    true
  )
  assert.equal(
    openapiValidator.matchRouteSourceForRequest(
      [
        { method: 'GET', path: '/items/{{id}}', file: 'spec.yaml', framework: 'OpenAPI' },
        { method: 'GET', path: '/items/:id', file: 'src/items.ts', framework: 'Express' }
      ],
      'GET',
      'https://ci.test/items/42'
    )?.file,
    'src/items.ts'
  )
})

addUnitCheck('milestone-c-dataset-chain-reports', () => {
  const csv = datasetRunner.parseDatasetText('\uFEFFa,b,__proto__\r\n1,"x, ""y""\nz",bad\r\n')
  assert.deepEqual(csv.columns, ['a', 'b'])
  assert.equal(csv.rows[0].b, 'x, "y"\nz')
  const big = datasetRunner.parseDatasetText(['k', ...Array.from({ length: 520 }, (_, i) => `v${i}`)].join('\n'), 900)
  assert.equal(big.rows.length, 500)
  assert.equal(big.truncated, true)

  const doc = httpParser.parseHttpDocument(`
### Login
# @set tok = $.t
POST https://ci.test/login

### Me
GET https://ci.test/me
Authorization: Bearer {{tok}}
`)
  assert.deepEqual(datasetRunner.getUpstreamChainIndices(doc, 1), [0, 1])

  const run = {
    title: 'CI <script>x</script> Bearer CI_RPT_1',
    startedAt: '2026-12-27T04:00:00Z',
    durationMs: 100,
    total: 1,
    passed: 0,
    failed: 1,
    items: [
      {
        requestName: 'Bad | <img src=x onerror=1>',
        method: 'GET',
        url: 'https://ci.test/?api_key=CI_RPT_2',
        status: 500,
        latencyMs: 100,
        passed: false,
        error: 'Bearer CI_RPT_3',
        assertions: [{ raw: 'status 200', passed: false }]
      }
    ]
  }
  const xml = datasetRunner.generateJunitXmlReport(run)
  const md = datasetRunner.generateMarkdownRunReport(run)
  const html = datasetRunner.generateHtmlRunReport(run)
  assert.ok(xml.includes('<failure ') && !xml.includes('<script>'))
  assert.ok(md.includes('## Failures'))
  assert.ok(html.includes('Content-Security-Policy') && !/<script\b/i.test(html))
  for (const r of [xml, md, html]) {
    for (const s of ['CI_RPT_1', 'CI_RPT_2', 'CI_RPT_3']) assert.ok(!r.includes(s))
  }
  assert.equal(runnerModal.computeRunSummaryStats(run.items).failed, 1)
})

addUnitCheck('milestone-c-response-preview-and-ui-logic', () => {
  const jp = responsePreview.evaluateJsonPathExpression(
    { items: [{ id: 1, p: 20 }, { id: 2, p: 5 }] },
    '$.items[?(@.p>10)].id'
  )
  assert.deepEqual(jp, { ok: true, matches: [1] })
  assert.deepEqual(responsePreview.evaluateJsonPathExpression({ a: 1 }, '$.__proto__').matches, [])

  const prev = responsePreview.parseCsvPreviewRows('a,b\n1,2\n3,4\n', 1)
  assert.ok(prev && prev.rows.length === 1 && prev.truncated)

  assert.ok(commandPalette.scoreCommandMatch({ id: '1', group: 'G', label: 'Run Suite', run: () => {} }, 'rs') > 0)
  assert.deepEqual(
    envMatrix.findUnresolvedVarsInDocument(
      httpParser.parseHttpDocument('### T\nGET {{base}}/{{MISS_VAR}}/{{$guid}}\nX-K: {{SEC}}\n'),
      { base: 'https://a.test' },
      ['SEC']
    ),
    ['MISS_VAR']
  )

  const hEntry = {
    id: 'h1',
    name: 'Test',
    method: 'POST',
    url: 'https://a.test/x?api_key=CI_HIST_1',
    resolvedUrl: 'https://a.test/x?api_key=CI_HIST_1',
    requestHeaders: { Authorization: 'Bearer CI_HIST_2', Accept: 'application/json' },
    requestBody: '{"password":"CI_HIST_3"}',
    envName: 'dev',
    workspaceName: 'ws',
    pinned: true,
    response: {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: 'https://a.test/x',
      method: 'POST',
      headers: {},
      body: '{}',
      bodyTruncated: false,
      contentType: 'application/json',
      sizeBytes: 2,
      timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 10, downloadMs: 0, totalMs: 10 },
      redirects: [],
      assertions: [],
      timestamp: 1
    }
  }
  assert.equal(
    historyView.filterHistoryEntries([hEntry], {
      searchText: '',
      methodFilter: 'POST',
      statusFilter: '2xx',
      latencyFilter: 'all',
      pinnedOnly: true
    }).length,
    1
  )
  const hTxt = historyView.buildHistoryEntryHttpText(hEntry)
  for (const s of ['CI_HIST_1', 'CI_HIST_2', 'CI_HIST_3']) assert.ok(!hTxt.includes(s))
})

addUnitCheck('milestone-c-cookie-jar-and-vm-async-lockdown', () => {
  const jar = new CookieJar()
  jar.setCookie({ domain: 'api.example.com', path: '/', name: 'a', value: '1', secure: false, httpOnly: false, hostOnly: false })
  jar.setCookie({ domain: 'sub.api.example.com', path: '/', name: 'b', value: '2', secure: false, httpOnly: false, hostOnly: true })
  jar.setCookie({ domain: 'notapi.example.com', path: '/', name: 'c', value: '3', secure: false, httpOnly: false, hostOnly: true })
  jar.setCookie(
    { domain: 'api.example.com', path: '/', name: 'a2', value: '1b', secure: false, httpOnly: false, hostOnly: false },
    { domain: 'api.example.com', name: 'a', path: '/' }
  )
  assert.throws(
    () =>
      jar.setCookie(
        { domain: 'api.example.com', path: '/', name: 'bad=n', value: 'x', secure: false, httpOnly: false, hostOnly: true },
        { domain: 'api.example.com', name: 'a2', path: '/' }
      ),
    /Cookie name/i
  )
  assert.ok(jar.list().some((c) => c.name === 'a2'))
  const left = jar.clearDomain('api.example.com')
  assert.deepEqual(left.map((c) => c.domain), ['notapi.example.com'])
  assert.equal(cookiesView.groupCookiesByDomain(left, 'notapi').length, 1)

  const baseReq = { method: 'GET', url: 'https://ci.test/', headers: {}, body: '' }
  for (const code of [
    'Promise.resolve().then(() => {})',
    'const f = async () => 1; f()',
    'for await (const x of []) {}',
    'queueMicrotask(() => {})'
  ]) {
    assert.equal(scriptRunner.runPreScript(code, baseReq, { allowScripts: true, vars: {}, timeoutMs: 100 }).ok, false)
  }
  assert.equal(
    scriptRunner.runPreScript('const o = { async: true }; env.set("ok", String(o.async))', baseReq, { allowScripts: true, vars: {}, timeoutMs: 100 }).ok,
    true
  )
})

addUnitCheck('round1-script-runner-hardening', () => {
  const baseReq = { method: 'POST', url: 'https://ci.test/v1', headers: {}, body: '{"ok":true}' }

  // Double-Proxy timeout escape blocked cleanly (#90-#1)
  const t0 = performance.now()
  const proxyRes = scriptRunner.runPreScript(
    `const inner = new Proxy({}, { getOwnPropertyDescriptor(){ const e = Date.now() + 600; while (Date.now() < e) {} } });
     throw new Proxy({}, { getPrototypeOf(){ throw inner; }, get(){ throw inner; } });`,
    baseReq,
    { allowScripts: true, vars: {}, timeoutMs: 120 }
  )
  assert.equal(proxyRes.ok, false)
  assert.ok(performance.now() - t0 < 450)

  // Async/Promise bypasses (#90-#2, #111-#1)
  for (const bad of [
    "import('node:fs')",
    'class C { async #m(){} }',
    'if (true) /`/; (async () => {})()',
    'new Promise.prototype.constructor(() => {})',
    "true ?.1 : {} / 2; (async () => { throw new Error('BOOM_TERNARY'); })(); //",
    "true ?.1 : {} / 2; import('node:fs'); //"
  ]) {
    assert.equal(
      scriptRunner.runPreScript(bad, baseReq, { allowScripts: true, vars: {}, timeoutMs: 120 }).ok,
      false,
      `Expected block for ${bad}`
    )
  }

  // Secret straddling index 500 & 2000 scrubbed BEFORE slice (#90-#4)
  const sec = 'CI_BOUNDARY_SECRET_STRADDLE_999999'
  const aRes = scriptRunner.runPreScript(
    `assert(false, '${'x'.repeat(490)}' + env.get('S') + '${'y'.repeat(20)}')`,
    baseReq,
    { allowScripts: true, vars: { S: sec }, secretValues: [sec], timeoutMs: 120 }
  )
  assert.ok(aRes.assertions[0]?.rule.includes('[REDACTED]') && !aRes.assertions[0]?.rule.includes('CI_BOUNDARY_SECRET'))
  const eRes = scriptRunner.runPreScript(
    `throw new Error('${'z'.repeat(1990)}' + env.get('S') + '${'w'.repeat(20)}')`,
    baseReq,
    { allowScripts: true, vars: { S: sec }, secretValues: [sec], timeoutMs: 120 }
  )
  assert.equal(eRes.ok, false)
  assert.ok((eRes.error || '').includes('[REDACTED]') && !(eRes.error || '').includes('CI_BOUNDARY_SECRET'))
})

addUnitCheck('round1-protocols-and-exports', async () => {
  // 1. Export & CI secret scrubbing across multipart/GraphQL/urlencoded/OpenAPI servers[0].url/CI body & formFields (#89-#2, #6)
  const leakDoc = httpParser.parseHttpDocument(`
@baseUrl = https://admin:CI_R1_BASE_PASS@api.ci.test
### MP
POST https://u:CI_R1_REQ_PASS@api.ci.test/up
Content-Type: multipart/form-data; boundary=----B

------B
Content-Disposition: form-data; name="client_secret"

CI_R1_MP_SEC
------B--
### Form
POST {{baseUrl}}/form
Content-Type: application/x-www-form-urlencoded

api_key=CI_R1_FORM_KEY&note=Bearer+CI_R1_FORM_TOK
### GQL
# @graphql
POST {{baseUrl}}/gql
Content-Type: application/json

{"query":"mutation { x(password: \\"CI_R1_GQL_INL\\") }","variables":{"password":"CI_R1_GQL_VAR"}}
### Body
POST {{baseUrl}}/body
Content-Type: application/json

{"password":"CI_R1_BODY_PASS"}
`)
  const pmOut = importers.exportToPostmanV21(leakDoc, { name: 'CI' })
  const oaOut = importers.exportToOpenApi31(leakDoc, { title: 'CI', version: '1.0' })
  const harOut = importers.exportToHar12(leakDoc)
  const ciOut = ciExport.generateCiTestScript(leakDoc)
  for (const out of [pmOut, oaOut, harOut, ciOut]) {
    for (const s of [
      'CI_R1_BASE_PASS',
      'CI_R1_REQ_PASS',
      'CI_R1_MP_SEC',
      'CI_R1_FORM_KEY',
      'CI_R1_FORM_TOK',
      'CI_R1_GQL_INL',
      'CI_R1_GQL_VAR',
      'CI_R1_BODY_PASS'
    ]) {
      assert.ok(!out.includes(s), `Export leaked ${s}`)
    }
  }
  assert.ok(ciOut.includes('applyAwsSigV4') && ciOut.includes('signOAuth1Header') && ciOut.includes('buildDigestAuthHeader'))

  // 2. ReDoS ([a-z]|a)+$, (a?a)+$, (?<x>a|aa)+$ rejected <50ms + 4 KiB cap (#89-#3)
  const rSpec = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'R', version: '1' },
    paths: {
      '/r': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      a: { type: 'string', pattern: '([a-z]|a)+$' },
                      b: { type: 'string', pattern: '(a?a)+$' },
                      c: { type: 'string', pattern: '(?<x>a|aa)+$' },
                      d: { type: 'string', pattern: '^[a-z]+$' }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  })
  const tR = performance.now()
  const rv = openapiValidator.validateResponseAgainstOpenApi(
    rSpec,
    'GET',
    'https://ci.test/r',
    200,
    JSON.stringify({ a: `${'a'.repeat(26)}!`, b: `${'a'.repeat(26)}!`, c: `${'a'.repeat(26)}!`, d: 'a'.repeat(4097) }),
    'application/json'
  )
  assert.ok(performance.now() - tR < 50)
  assert.equal(rv.valid, false)
  assert.equal(rv.issues.length, 4)

  // 3. proto-parser lexical enclosing-scope Order.Status vs Payment.Status (#89-#5)
  const scoped = protoParser.parseProtoSchema(`syntax = "proto3";
package s.v1;
message Order { enum Status { O_OPEN = 0; O_PAID = 1; } Status status = 1; }
message Payment { enum Status { P_WAIT = 0; P_FAIL = 1; } Status status = 1; }
`)
  const pEnc = protoParser.encodeProtoMessage(scoped, 's.v1.Payment', { status: 'P_FAIL' })
  assert.deepEqual(protoParser.decodeProtoMessage(scoped, 's.v1.Payment', pEnc), { status: 'P_FAIL' })

  // 4. Recording proxy IPv6-mapped [::ffff:7f00:1] -> 508 Loop Detected (#89-#4)
  const netMod = await import('node:net')
  const px = new RecordingProxyServer()
  try {
    const pst = await px.start({ port: 0 })
    const c508 = await new Promise((resolve, reject) => {
      const sock = netMod.connect(pst.port, '127.0.0.1', () => {
        sock.write(`CONNECT [::ffff:7f00:1]:${pst.port} HTTP/1.1\r\nHost: [::ffff:7f00:1]:${pst.port}\r\n\r\n`)
      })
      let d = ''
      sock.on('data', (c) => { d += c.toString('utf8') })
      sock.on('end', () => resolve(d))
      sock.on('error', reject)
    })
    assert.ok(c508.startsWith('HTTP/1.1 508'))
  } finally {
    await px.stop()
  }

  // 5. Envoy padded grpc-web-text (== boundary) + GET/HEAD empty-body SigV4 + hanging gRPC timeoutMs & HTTP/2 RST_STREAM (#89-#1,#7,#9, #90-#3,#5)
  const http2Mod = await import('node:http2')
  const frameLpm = (b) => {
    const f = Buffer.allocUnsafe(5 + b.byteLength)
    f.writeUInt8(0, 0)
    f.writeUInt32BE(b.byteLength, 1)
    b.copy(f, 5)
    return f
  }
  const frameTrl = (txt) => {
    const b = Buffer.from(txt, 'utf8')
    const f = Buffer.allocUnsafe(5 + b.byteLength)
    f.writeUInt8(0x80, 0)
    f.writeUInt32BE(b.byteLength, 1)
    b.copy(f, 5)
    return f
  }
  const gSchema = protoParser.parseProtoSchema('syntax="proto3"; package e.v1; message M { string s = 1; } service S { rpc Call (M) returns (M); rpc Watch (M) returns (stream M); }')
  const pad7B64 = frameLpm(Buffer.from([0x0a, 0x00])).toString('base64')
  const trl7B64 = frameTrl('grpc-status: 7\r\ngrpc-message: Denied\r\n').toString('base64')
  const envoyCombined = pad7B64 + trl7B64
  const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

  const srv = http.createServer((req, res) => {
    const cs = []
    req.on('data', (c) => cs.push(c))
    req.on('end', () => {
      if (req.url === '/e.v1.S/Call') {
        res.writeHead(200, { 'Content-Type': 'application/grpc-web-text+proto' })
        res.end(envoyCombined)
        return
      }
      if (req.url?.startsWith('/sigv4-get')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ len: Buffer.concat(cs).byteLength, sha: req.headers['x-amz-content-sha256'] }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const sPort = srv.address().port

  const h2Sessions = new Set()
  const h2 = http2Mod.createServer()
  h2.on('session', (sess) => { h2Sessions.add(sess); sess.on('close', () => h2Sessions.delete(sess)) })
  h2.on('stream', (stream, headers) => {
    stream.on('error', () => {})
    if (headers[':path'] === '/e.v1.S/Watch') {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
      setTimeout(() => { try { stream.close(http2Mod.constants.NGHTTP2_CANCEL) } catch {} }, 20)
    }
    // /e.v1.S/Call hangs intentionally to trigger timeoutMs
  })
  await new Promise((r) => h2.listen(0, '127.0.0.1', r))
  const h2Port = h2.address().port

  const gEvs = []
  const gMgr = new grpcClient.GrpcStreamManager((ev) => gEvs.push(ev))
  try {
    const uRes = await grpcClient.executeGrpcUnaryCall({
      targetUrl: `http://127.0.0.1:${sPort}`,
      protoSchema: gSchema,
      serviceName: 'e.v1.S',
      methodName: 'Call',
      payloadJson: '{"s":"hi"}',
      transport: 'grpc-web-text',
      variables: {},
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    assert.equal(uRes.ok, false)
    assert.equal(uRes.grpcStatus, 7)

    const getSig = await httpRunner.executeHttpRequest(
      {
        id: 'ci-get-sig',
        name: 'GET Draft',
        method: 'GET',
        url: `http://127.0.0.1:${sPort}/sigv4-get`,
        headers: [],
        body: '{"stale":1}',
        auth: { type: 'aws-sigv4', accessKeyId: 'AK', secretAccessKey: 'SK', region: 'us-east-1', service: 's3' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.deepEqual(JSON.parse(getSig.response.body), { len: 0, sha: emptySha })

    const bSec = await httpRunner.runHttpBenchmark(
      { id: 'ci-b', name: 'B', method: 'GET', url: `http://127.0.0.1:${sPort}/ping?api_key=CI_BENCH_SEC`, headers: [], body: '', auth: { type: 'none' }, expects: [], comments: [] },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true },
      2,
      1
    )
    assert.ok(!bSec.url.includes('CI_BENCH_SEC'))

    const waitEv = async (pred) => {
      const end = Date.now() + 2500
      while (Date.now() < end) {
        if (pred()) return
        await new Promise((r) => setTimeout(r, 15))
      }
      throw new Error('Timed out waiting for gRPC event')
    }

    const toStream = gMgr.openStream({
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoSchema: gSchema,
      serviceName: 'e.v1.S',
      methodName: 'Call',
      initialPayloadJson: '{}',
      transport: 'grpc',
      variables: {},
      timeoutMs: 160,
      allowInsecureLocalhost: true
    })
    await waitEv(() => gEvs.some((e) => e.streamId === toStream.streamId && e.kind === 'close'))
    assert.ok(gEvs.some((e) => e.streamId === toStream.streamId && e.kind === 'error' && e.grpcStatus === 4))

    const rstStream = gMgr.openStream({
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoSchema: gSchema,
      serviceName: 'e.v1.S',
      methodName: 'Watch',
      initialPayloadJson: '{}',
      transport: 'grpc',
      variables: {},
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    await waitEv(() => gEvs.some((e) => e.streamId === rstStream.streamId && e.kind === 'close'))
    assert.ok(gEvs.some((e) => e.streamId === rstStream.streamId && e.kind === 'error' && e.grpcStatus !== 0))
  } finally {
    gMgr.closeAll()
    srv.closeAllConnections?.()
    await new Promise((r) => srv.close(() => r()))
    for (const s of h2Sessions) s.destroy()
    await new Promise((r) => h2.close(() => r()))
  }

  // 6. 10 sequential failing GraphQL subscriptions close WS & succeed past 8-slot cap (#89-#8)
  const wsSocks = new Set()
  let wsClosed = 0
  const wsSrv = http.createServer((_req, res) => { res.writeHead(426); res.end() })
  wsSrv.on('upgrade', (req, socket) => {
    wsSocks.add(socket)
    socket.on('close', () => { wsSocks.delete(socket); wsClosed += 1 })
    socket.on('error', () => {})
    const acc = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\nSec-WebSocket-Protocol: graphql-transport-ws\r\n\r\n`)
    const sendTxt = (t) => {
      const p = Buffer.from(t, 'utf8')
      socket.write(Buffer.concat([Buffer.from([0x81, p.length]), p]))
    }
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
        const need = off + (masked ? 4 : 0) + len
        if (buf.length < need) return
        const opcode = buf[0] & 0x0f
        const mask = masked ? buf.subarray(off, off + 4) : null
        const pay = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need))
        if (mask) for (let i = 0; i < pay.length; i++) pay[i] ^= mask[i % 4]
        buf = buf.subarray(need)
        if (opcode === 0x8) { socket.end(); return }
        if (opcode === 0x1) {
          const m = JSON.parse(pay.toString('utf8'))
          if (m.type === 'connection_init') sendTxt(JSON.stringify({ type: 'connection_ack' }))
          else if (m.type === 'subscribe') sendTxt(JSON.stringify({ id: m.id || '1', type: 'error', payload: [{ message: 'fail' }] }))
        }
      }
    })
  })
  await new Promise((r) => wsSrv.listen(0, '127.0.0.1', r))
  const wsPort = wsSrv.address().port
  const subEvs = []
  const sm = new StreamManager(() => {}, () => {})
  try {
    for (let i = 0; i < 10; i++) {
      const stSub = sm.startGraphqlSubscription(
        { url: `ws://127.0.0.1:${wsPort}/gql`, query: 'subscription { x }' },
        (ev) => subEvs.push(ev)
      )
      const end = Date.now() + 2500
      while (!subEvs.some((e) => e.subscriptionId === stSub.subscriptionId && e.kind === 'error')) {
        if (Date.now() > end) throw new Error(`Timed out on gql sub ${i}`)
        await new Promise((r) => setTimeout(r, 15))
      }
    }
    const endClose = Date.now() + 2500
    while (wsClosed < 10 && Date.now() < endClose) await new Promise((r) => setTimeout(r, 15))
    assert.equal(wsClosed, 10)
  } finally {
    sm.closeAll()
    for (const s of wsSocks) s.destroy()
    await new Promise((r) => wsSrv.close(() => r()))
  }
})

addUnitCheck('round1-ui-pure-state', async () => {
  // 1. $..total on >500-node tree (#87-#8, #11)
  const big = { items: Array.from({ length: 250 }, (_, i) => ({ id: i, a: i, b: i })), meta: { total: 42 } }
  assert.deepEqual(responsePreview.evaluateJsonPathExpression(big, '$..total'), { ok: true, matches: [42] })

  // 2. buildSandboxedPreviewSrcdoc strips meta refresh, base, script (#87-#9, #109-#2)
  const sd = responsePreview.buildSandboxedPreviewSrcdoc(
    '<head><base href="https://e.test/"><meta http-equiv="refresh" content="0;url=https://e.test/"><script>x()</script></head><body>OK</body>',
    false
  )
  assert.ok(sd.includes('Content-Security-Policy') && !/<base\b/i.test(sd) && !/<script\b/i.test(sd) && !/refresh/i.test(sd))

  // 2b. DOMParser branch: RCDATA (<textarea>, <title>) escaped & raw <style> closing-tag breakout neutralized (#109-#2)
  const origDomParser = globalThis.DOMParser
  try {
    const mkText = (v) => ({ nodeType: 3, nodeValue: v })
    const mkEl = (tag, attrs = {}, children = []) => {
      const attrMap = new Map(Object.entries(attrs))
      const el = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        childNodes: [...children],
        get attributes() {
          return [...attrMap.entries()].map(([name, value]) => ({ name, value }))
        },
        getAttribute: (k) => attrMap.get(k) ?? null,
        setAttribute: (k, v) => attrMap.set(k, v),
        get firstChild() {
          return this.childNodes[0] || null
        },
        insertBefore(n, ref) {
          const idx = ref ? this.childNodes.indexOf(ref) : -1
          if (idx >= 0) this.childNodes.splice(idx, 0, n)
          else this.childNodes.push(n)
          return n
        },
        remove() {
          this._removed = true
        }
      }
      return el
    }
    globalThis.DOMParser = class {
      parseFromString() {
        const styleEl = mkEl('style', {}, [mkText('body{}</style><meta http-equiv="refresh" content="0;url=https://evil.test">')])
        const titleEl = mkEl('title', {}, [mkText('</title><meta http-equiv="refresh" content="0;url=https://evil.test">')])
        const taEl = mkEl('textarea', {}, [mkText('</textarea><meta http-equiv="refresh" content="0;url=https://evil.test">')])
        const head = mkEl('head', {}, [titleEl, styleEl])
        const body = mkEl('body', {}, [taEl])
        const docEl = mkEl('html', {}, [head, body])
        return {
          head,
          documentElement: docEl,
          createElement: (t) => mkEl(t),
          querySelectorAll: () => []
        }
      }
    }
    const domSd = responsePreview.buildSandboxedPreviewSrcdoc(
      '<textarea>&lt;/textarea&gt;&lt;meta http-equiv="refresh" content="0;url=https://evil.test"&gt;</textarea><style>body{}</style><meta http-equiv="refresh">',
      false
    )
    assert.ok(domSd.includes('Content-Security-Policy'), 'CSP meta missing in DOMParser output')
    assert.equal(domSd.includes('</textarea><meta'), false, 'textarea RCDATA must not break out into live meta')
    assert.equal(domSd.includes('&lt;/textarea&gt;&lt;meta'), true, 'textarea escaped text should be preserved')
    assert.equal(domSd.includes('</title><meta'), false, 'title RCDATA must not break out into live meta')
    assert.equal(domSd.includes('</style><meta'), false, 'nested </style inside style text must be neutralized')
    assert.equal(domSd.includes('<\\/style>'), true, 'nested </style should be neutralized to <\\/style>')
  } finally {
    globalThis.DOMParser = origDomParser
  }

  // 3. startGraphqlSubscription double-call guard + early applyGraphqlSubEvent (#87-#3, #11)
  const origOrca = globalThis.orca
  try {
    let calls = 0
    let resolveStart
    globalThis.orca = {
      plugin: {
        request: (m) => {
          if (m === 'graphql.subStart') {
            calls += 1
            return new Promise((r) => { resolveStart = r })
          }
          return Promise.resolve({ ok: true })
        }
      }
    }
    const st = gqlSubsView.createGraphqlSubscriptionState()
    const p1 = gqlSubsView.startGraphqlSubscription({ state: st, url: 'ws://127.0.0.1/gql', query: 'subscription { a }', onUpdate: () => {} })
    const p2 = gqlSubsView.startGraphqlSubscription({ state: st, url: 'ws://127.0.0.1/gql', query: 'subscription { a }', onUpdate: () => {} })
    assert.equal(calls, 1)
    gqlSubsView.applyGraphqlSubEvent(st, { subscriptionId: 'sub-ci', kind: 'connected', timestamp: 1 })
    gqlSubsView.applyGraphqlSubEvent(st, { subscriptionId: 'sub-ci', kind: 'next', data: '{}', timestamp: 2 })
    resolveStart({ subscriptionId: 'sub-ci', url: 'ws://127.0.0.1/gql' })
    await Promise.all([p1, p2])
    assert.equal(st.status, 'connected')
    assert.equal(st.events.length, 2)
  } finally {
    globalThis.orca = origOrca
  }

  // 4. cancelPendingAuthFlows aborts starting Device Code state (#87-#2, #11)
  const pkceMap = new Map()
  const devMap = new Map()
  const ac = new AbortController()
  devMap.set('s1', { sessionId: '', userCode: '', verificationUri: '', expiresAt: 0, intervalSec: 5, polling: false, starting: true, abort: ac })
  authPanel.cancelPendingAuthFlows('s1', pkceMap, devMap)
  assert.equal(ac.signal.aborted, true)
  assert.equal(devMap.has('s1'), false)

  // 5. applyGrpcStreamEvent early buffering + MCP & History redaction (#88-#1,#2,#9)
  const gs = grpcStudio.createGrpcStudioState()
  gs.openingStream = true
  grpcStudio.applyGrpcStreamEvent(gs, { streamId: 'g1', kind: 'message', payloadJson: { ok: 1 }, timestamp: 1 })
  grpcStudio.applyGrpcStreamEvent(gs, { streamId: 'g1', kind: 'close', grpcStatus: 0, timestamp: 2 })
  gs.openingStream = false
  gs.activeStreamId = 'g1'
  gs.lastStreamId = 'g1'
  for (const ev of gs.pendingStreamEvents.splice(0)) grpcStudio.applyGrpcStreamEvent(gs, ev)
  assert.equal(gs.streamFrames.length, 2)
  assert.equal(gs.activeStreamId, null)

  const mcp = mcpStudio.generateMcpSmokeHttp(
    'https://u:CI_MCP_PW@mcp.test/?api_key=CI_MCP_QK',
    'Authorization: Bearer CI_MCP_TK {{x}}\nX-Signature: CI_MCP_SIG\nX-Session-Token: {{KEEP}}',
    []
  )
  for (const s of ['CI_MCP_PW', 'CI_MCP_QK', 'CI_MCP_TK', 'CI_MCP_SIG']) assert.ok(!mcp.includes(s))
  assert.ok(mcp.includes('X-Session-Token: {{KEEP}}'))

  const hName = historyView.buildHistoryEntryHttpText({
    id: 'hn1',
    name: 'GET https://a.test/x?api_key=CI_HN_KEY Bearer CI_HN_TOK',
    method: 'GET',
    url: 'https://a.test/x',
    resolvedUrl: 'https://a.test/x',
    requestHeaders: {},
    requestBody: '',
    envName: 'dev',
    workspaceName: 'ws',
    response: { ok: true, status: 200, statusText: 'OK', url: 'https://a.test/x', method: 'GET', headers: {}, body: '{}', bodyTruncated: false, contentType: 'application/json', sizeBytes: 2, timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 1, downloadMs: 0, totalMs: 1 }, redirects: [], assertions: [], timestamp: 1 }
  })
  assert.ok(!hName.includes('CI_HN_KEY') && !hName.includes('CI_HN_TOK'))
})

addUnitCheck('bughunt-stage2-hardening', async () => {
  // T3-01: checkPatternSafety blocks overlapping char classes & chained bounded quantifiers, allows disjoint
  assert.ok(openapiValidator.checkPatternSafety('^[a-z]+[a-z0-9]+[a-z_]+[a-zA-Z]+$') !== null)
  assert.ok(openapiValidator.checkPatternSafety('^a{0,1000}a{0,1000}a{0,1000}$') !== null)
  assert.equal(openapiValidator.checkPatternSafety('^[a-z]+[0-9]+$'), null)

  // T3-02: parseExpectRule O(n) safety on newline + exact operator parsing
  const tExp0 = performance.now()
  httpParser.parseExpectRule('json ' + 'a'.repeat(40) + ' x\ny')
  assert.ok(performance.now() - tExp0 < 50, 'parseExpectRule must stay linear on non-matching input')
  assert.equal(httpParser.parseExpectRule('json $.n <= 5').operator, '<=')
  assert.equal(httpParser.parseExpectRule('json $.s == "ok"').expected, 'ok')

  // T3-03: encodePreservingTemplates / parseQueryParams O(n) on unclosed '{{'
  const tTpl0 = performance.now()
  httpParser.encodePreservingTemplates('{{'.repeat(20000))
  httpParser.parseQueryParams('http://a.test/?k=' + '{{'.repeat(20000))
  assert.ok(performance.now() - tTpl0 < 150, 'template encoding/decoding must stay linear')

  // T3-04: redactTextSecrets O(n) on repeated auth keywords without lookahead backtracking
  const tRed0 = performance.now()
  redaction.redactTextSecrets('Digest '.repeat(10000) + '=')
  redaction.redactTextSecrets('OAuth '.repeat(10000) + '=')
  redaction.redactTextSecrets('AWS4-HMAC-SHA256 '.repeat(8000) + '=')
  assert.ok(performance.now() - tRed0 < 150, 'redactTextSecrets must stay linear')
  assert.ok(redaction.redactTextSecrets('Digest username="ada", response="abc"').includes('[REDACTED]'))

  // T3-05: dataset-runner extractTemplateVars recursion depth cap
  const nestedTpl = '{{$a '.repeat(2000) + 'x' + '}}'.repeat(2000)
  const dag = datasetRunner.buildRequestDependencyGraph({
    preamble: [],
    variables: [],
    requests: [{ id: 'r1', name: 'N', method: 'GET', url: nestedTpl, headers: [], body: '', auth: { type: 'none' }, expects: [], comments: [] }]
  })
  assert.equal(dag.length, 1)

  // T3-06 & T3-16: proto-parser null-prototype maps + oneof option skip
  const protoSec = protoParser.parseProtoSchema(
    'syntax = "proto3"; message __proto__ { string x = 1; } message A { oneof u { option foo = 99; string ok = 1; } toString bad = 2; }'
  )
  assert.equal(Object.getPrototypeOf(protoSec.messages), null)
  assert.deepEqual(protoParser.buildSampleProtoPayload(protoSec, 'toString'), {})
  assert.throws(() => protoParser.encodeProtoMessage(protoSec, 'constructor', {}), /Unknown Protobuf message/)
  assert.equal(protoSec.messages.A.fields.some((f) => f.type === 'option'), false)

  // T3-07 & T3-14: codegen U+2028/U+2029 escaping & unresolved {{baseUrl}} URL preservation
  const jsSnip = codegen.generateCodeSnippet('fetch', {
    id: 'c1',
    name: 'U',
    method: 'PUT',
    url: '{{baseUrl}}/v1/orders',
    headers: [],
    body: '',
    bodyKind: 'binary',
    binaryFilePath: './f.bin\u2028BAD()',
    auth: { type: 'none' },
    expects: [],
    comments: []
  })
  assert.ok(!jsSnip.includes('\u2028') && !jsSnip.includes('http://{{baseUrl}}'))

  // T3-08: linear multi-placeholder route/OpenAPI matching
  const tSeg0 = performance.now()
  openapiValidator.matchRouteSourceForRequest(
    [{ method: 'GET', path: '/{a}x{b}x{c}x{d}x{e}x{f}x{g}y', file: 'r.ts', line: 1, framework: 'express' }],
    'GET',
    'http://a.test/' + 'ax'.repeat(60)
  )
  assert.ok(performance.now() - tSeg0 < 50)

  // T3-09: malformed JSON field types in Postman / OpenAPI / HAR importers
  assert.doesNotThrow(() =>
    importers.importPostmanCollection(
      JSON.stringify({
        variable: { notAnArray: true },
        item: [{ name: 'X', request: { method: 'POST', url: { raw: 123 }, header: [{ key: 42, value: 9 }], body: { mode: 'urlencoded', urlencoded: [{ key: 7, value: 8 }] } } }]
      })
    )
  )
  assert.doesNotThrow(() =>
    importers.importOpenApiSpec(JSON.stringify({ openapi: '3.0.0', servers: [{ url: 123 }], paths: { '/a': { get: { responses: { '200': { description: 'ok' } } } } } }))
  )
  assert.doesNotThrow(() =>
    importers.importHarArchive(JSON.stringify({ log: { entries: [{ _resourceType: 123, request: { method: 456, url: 'https://a.test/x', headers: [] }, response: { content: { mimeType: 789 } } }] } }))
  )

  // T3-10 & T3-11: multipart collision-free boundary & apikey query upsert
  const mpDoc = {
    preamble: [],
    variables: [],
    requests: [{
      id: 'm1', name: 'MP', method: 'POST', url: 'http://a.test/up?api_key=old',
      headers: [{ key: 'Content-Type', value: 'multipart/form-data; boundary=MyCustomBound', enabled: true }],
      body: '', bodyKind: 'multipart',
      formFields: [{ key: 'note', value: 'before\n------ApiStudioFormBoundary\nafter', kind: 'text', enabled: true }],
      auth: { type: 'apikey', in: 'query', key: 'api_key', value: 'fresh_key' },
      expects: [], comments: []
    }]
  }
  const mpReparsed = httpParser.parseHttpDocument(httpParser.serializeHttpDocument(mpDoc))
  assert.equal(mpReparsed.requests[0].formFields[0].value, 'before\n------ApiStudioFormBoundary\nafter')
  assert.equal(mpReparsed.requests[0].auth.type, 'apikey')
  assert.equal(mpReparsed.requests[0].auth.value, 'fresh_key')

  // T3-12 & T3-13 & T3-18: 3-way mergeHttpDocuments, mergeGraphqlDocuments & empty GraphQL auth round-trip
  const hBase = httpParser.parseHttpDocument('# Base\n@env = prod\n# @var-disabled env = staging\n\n### First\nGET https://a.test/1\n\n### Second\nGET https://a.test/2\n')
  const hOut = httpParser.parseHttpDocument('# Out\n@env = prod\n# @var-disabled env = staging\n@added = 1\n\n### First\nGET https://a.test/1\n\n### Second\nGET https://a.test/2\n')
  const hMine = httpParser.parseHttpDocument('# Mine\n@env = prod-v2\n# @var-disabled env = staging\n\n### Second\nGET https://a.test/2\n\n### First\nGET https://a.test/1\n')
  const hMerged = httpParser.mergeHttpDocuments(hBase, hOut, hMine)
  assert.equal(hMerged.preamble[0], '# Mine')
  assert.equal(hMerged.variables.find((v) => v.enabled && v.key === 'env')?.value, 'prod-v2')
  assert.equal(hMerged.requests[0].name, 'Second')

  const gBase = gqlSync.parseGraphqlDocument('# @endpoint https://g.test\n# @header X-A: 1\n\nquery Q { a }\n')
  const gOut = gqlSync.parseGraphqlDocument('# @endpoint https://g.test\n# @header X-New: out\n\nquery Q { a }\n')
  const gMine = gqlSync.parseGraphqlDocument('# @endpoint https://g.test\n# @header X-A: mine-edit\n# @header X-New: mine\n\nquery Q { a }\n')
  const gMerged = gqlSync.mergeGraphqlDocuments(gBase, gOut, gMine)
  assert.equal(gMerged.headers.find((h) => h.key === 'X-A')?.value, 'mine-edit')
  assert.equal(gMerged.headers.find((h) => h.key === 'X-New')?.value, 'mine')
  const gEmptyAuth = gqlSync.parseGraphqlDocument(
    gqlSync.serializeGraphqlDocument({ endpoint: 'https://g.test', headers: [], auth: { type: 'bearer', token: '' }, variables: '{}', query: 'query { a }' })
  )
  assert.equal(gEmptyAuth.auth?.type, 'bearer')

  // T3-15: yaml-parser indented '---' inside block scalar & lone quote scalars
  const yamlMod = await import('../src/shared/yaml-parser.ts')
  const yRes = yamlMod.parseSimpleYaml('desc: |\n  line 1\n  ---\n  line 2\na: "\nb: \'\n')
  assert.ok(String(yRes.desc).includes('line 2'))
  assert.equal(yRes.a, '"')
  assert.equal(yRes.b, "'")

  // T3-17: ci-export resolves embedded {{var}} templates in # @expect
  const ciPartial = ciExport.generateCiTestScript(
    httpParser.parseHttpDocument('### Check\n# @expect contains "id":"{{capturedId}}"\nGET https://a.test/x\n'),
    [],
    {}
  )
  assert.ok(ciPartial.includes("resolveTemplate(exp.expected || '')"))

  // T1-05 & T1-06: Webhook status < 256 KiB and CookieJar value size cap
  const whSize = new WebhookCatcherServer(() => undefined, () => undefined)
  whSize.updateReply(200, 'application/json', 'x'.repeat(300_000))
  whSize.setMockRoutes([{ id: 'm1', enabled: true, method: 'GET', pathPattern: '/big', status: 200, delayMs: 0, contentType: 'text/plain', body: 'y'.repeat(300_000) }])
  assert.ok(Buffer.byteLength(JSON.stringify(whSize.getStatus()), 'utf8') < 256 * 1024)
  assert.equal(whSize.getRawMockRoutes()[0].body.length, 300_000)
  const jarCap = new CookieJar()
  jarCap.setCookie({ domain: 'api.test', path: '/', name: 'big', value: 'z'.repeat(20_000), secure: false, httpOnly: false, hostOnly: true })
  assert.ok(Buffer.byteLength(jarCap.list()[0].value, 'utf8') <= 8192)
})

addUnitCheck('pony-round2-hardening', () => {
  // G1-5: mapOutsideTemplates preserves {{var}} after an unclosed {{ JSON prefix
  const encodedAfterUnclosed = httpParser.encodePreservingTemplates('{{"a":1},"u":"{{user}}"}')
  assert.ok(encodedAfterUnclosed.includes('{{user}}'), `Expected {{user}} preserved, got ${encodedAfterUnclosed}`)

  // G1-6: pickMultipartBoundary rejects whitespace/;/, boundaries and uses collision-safe _1 suffix
  const badBoundDoc = {
    preamble: [],
    variables: [],
    requests: [{
      id: 'mb1', name: 'BadBound', method: 'POST', url: 'https://a.test/up',
      headers: [{ key: 'Content-Type', value: 'multipart/form-data; boundary="has space;evil"', enabled: true }],
      body: '', bodyKind: 'multipart',
      formFields: [{ key: 'a', value: '------ApiStudioFormBoundary', kind: 'text', enabled: true }],
      auth: { type: 'none' }, expects: [], comments: []
    }]
  }
  const serializedMb = httpParser.serializeHttpDocument(badBoundDoc)
  const ctLine = serializedMb.split('\n').find((l) => /^Content-Type:/i.test(l)) || ''
  assert.ok(!ctLine.includes('has space'), `Invalid multipart boundary must be replaced: ${ctLine}`)
  assert.ok(ctLine.includes('boundary=----ApiStudioFormBoundary_1'), `Expected collision suffix _1 in ${ctLine}`)
  const reparsedMb = httpParser.parseHttpDocument(serializedMb)
  assert.equal(reparsedMb.requests[0].formFields[0].value, '------ApiStudioFormBoundary')

  // G1-7: mergeHttpDocuments does NOT resurrect an externally deleted request when local inserts at top
  const delBase = httpParser.parseHttpDocument('### A\nGET https://a.test/a\n\n### B\nGET https://a.test/b\n')
  const delOut = httpParser.parseHttpDocument('### B\nGET https://a.test/b\n')
  const delMine = httpParser.parseHttpDocument('### Z\nGET https://a.test/z\n\n### A\nGET https://a.test/a\n\n### B\nGET https://a.test/b\n')
  const delMerged = httpParser.mergeHttpDocuments(delBase, delOut, delMine)
  assert.deepEqual(delMerged.requests.map((r) => r.name), ['B', 'Z'])

  // G1-8: checkPatternSafety escape control masks, hex/unicode/property escapes, variable {m,n} counting, and quantified-group routing
  assert.ok(openapiValidator.checkPatternSafety('^\\s+\\t+\\s+\\t+x$') !== null)
  assert.equal(openapiValidator.checkPatternSafety('^t+\\t+$'), null)
  assert.ok(openapiValidator.checkPatternSafety('^(a){0,1000}(a){0,1000}$') !== null)
  assert.ok(openapiValidator.checkPatternSafety('^(a)+(?:a)+$') !== null)
  assert.ok(openapiValidator.checkPatternSafety('^' + 'a{1,2}'.repeat(30) + '$') !== null)
  assert.ok(openapiValidator.checkPatternSafety('^\\x61+a+\\x61+a+b$') !== null)
  assert.ok(openapiValidator.checkPatternSafety('^\\u0061+a+\\u0061+a+b$') !== null)
  assert.ok(openapiValidator.checkPatternSafety('^\\u{61}+a+\\u{61}+a+b$') !== null)

  // G1-9: Postman importer falls back to structured URL when url.raw === ""
  const pmEmptyRaw = importers.importPostmanCollection(
    JSON.stringify({
      item: [{
        name: 'StructUrl',
        request: {
          method: 'GET',
          url: { raw: '', protocol: 'https', host: ['api', 'example', 'com'], path: ['v1', 'orders'] }
        }
      }]
    })
  )
  assert.equal(pmEmptyRaw.requests[0].url, 'https://api.example.com/v1/orders')

  // G1-10: decodeFileDescriptorProtoWithDeps uses null-prototype valuesByName and ignores __proto__ enum names
  const encV = (n) => {
    const out = []
    let v = BigInt(n)
    while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n }
    out.push(Number(v))
    return Buffer.from(out)
  }
  const fldB = (fn, b) => Buffer.concat([encV((fn << 3) | 2), encV(b.length), b])
  const fldS = (fn, s) => fldB(fn, Buffer.from(s, 'utf8'))
  const fldI = (fn, val) => Buffer.concat([encV((fn << 3) | 0), encV(val)])
  const evilEnum = Buffer.concat([
    fldS(1, 'DangerEnum'),
    fldB(2, Buffer.concat([fldS(1, '__proto__'), fldI(2, 0)])),
    fldB(2, Buffer.concat([fldS(1, 'SAFE_VAL'), fldI(2, 1)]))
  ])
  const fdpEvil = Buffer.concat([fldS(1, 'e.proto'), fldS(2, 'sec'), fldB(5, evilEnum)])
  const decodedEvil = protoParser.decodeFileDescriptorProtoWithDeps(new Uint8Array(fdpEvil))
  const en = decodedEvil.schema.enums['sec.DangerEnum']
  assert.equal(Object.getPrototypeOf(en.valuesByName), null)
  assert.equal(en.valuesByName['__proto__'], undefined)
  assert.equal(en.valuesByName.SAFE_VAL, 1)

  // G1-12: CookieJar UTF-8 boundary-safe 8192-byte cap (no U+FFFD split, enforced in load() & setCookie())
  const jarUtf8 = new CookieJar()
  const boundaryVal = 'a'.repeat(8191) + '€'
  jarUtf8.setCookie({ domain: 'u.test', path: '/', name: 'c', value: boundaryVal, secure: false, httpOnly: false, hostOnly: true })
  const savedUtf8 = jarUtf8.list()[0].value
  assert.ok(Buffer.byteLength(savedUtf8, 'utf8') <= 8192)
  assert.ok(!savedUtf8.includes('\uFFFD'))
  assert.equal(savedUtf8.length, 8191)
  jarUtf8.load([{ domain: 'u.test', path: '/', name: 'loaded', value: 'b'.repeat(8191) + '€', secure: false, httpOnly: false, hostOnly: true }])
  const loadedUtf8 = jarUtf8.list()[0].value
  assert.ok(Buffer.byteLength(loadedUtf8, 'utf8') <= 8192)
  assert.ok(!loadedUtf8.includes('\uFFFD'))

  // G1-15: phpStringLiteral escapes U+2028 / U+2029 without raw line terminators or unescaped \u in single quotes
  const phpSnip = codegen.generateCodeSnippet('php', {
    id: 'p1', name: 'PHP', method: 'POST', url: 'https://api.test/x',
    headers: [{ key: 'X-Note', value: 'a\u2028b\u2029c', enabled: true }],
    body: '{"k":"v\u2028w"}', bodyKind: 'raw', auth: { type: 'none' }, expects: [], comments: []
  })
  assert.ok(!phpSnip.includes('\u2028') && !phpSnip.includes('\u2029'))
  assert.ok(phpSnip.includes('\\u{2028}') && phpSnip.includes('\\u{2029}'))

  // G1-16: matchInlineParamSegment requires >= 2 chars for consecutive /{a}{b} parameters
  const oaSpec = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'P', version: '1.0' },
    paths: { '/{a}{b}': { get: { responses: { '200': { description: 'ok' } } } } }
  })
  const oneChar = openapiValidator.validateResponseAgainstOpenApi(oaSpec, 'GET', 'https://api.test/x', 200, '{}')
  const twoChars = openapiValidator.validateResponseAgainstOpenApi(oaSpec, 'GET', 'https://api.test/xy', 200, '{}')
  assert.equal(oneChar.matched, false)
  assert.equal(twoChars.matched, true)
})

// Future Milestone A/B/C pure-Node unit & security sub-checks can be added above via addUnitCheck(name, fn)
const passedUnits = await runRegisteredUnitChecks()
console.log(`PASS 4/5 CORE_UNITS (${passedUnits.length} checks: ${passedUnits.join(', ')})`)

// 5. Live loopback HTTP runner + mock server + workspace write containment check
const wh = new WebhookCatcherServer(() => undefined, () => undefined)
wh.setMockRoutes([
  { id: 'r1', enabled: true, method: 'GET', pathPattern: '/items/:id', status: 200, delayMs: 0, contentType: 'application/json', body: '{"id":"{{params.id}}","first-name":"Ada"}' }
])
const st = await wh.start({ port: 0 })
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-ci-ws-'))
try {
  const exec = await httpRunner.executeHttpRequest(
    {
      id: 't1',
      name: 'Live Mock',
      method: 'GET',
      url: `${st.url}/items/42`,
      headers: [],
      body: '',
      auth: { type: 'none' },
      expects: [
        { raw: 'status 200', kind: 'status', operator: '==', expected: '200' },
        { raw: 'json $["first-name"] == Ada', kind: 'json', target: '$["first-name"]', operator: '==', expected: 'Ada' }
      ],
      captures: [{ raw: 'fn = $["first-name"]', varName: 'fn', jsonPath: '$["first-name"]' }],
      comments: []
    },
    { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
  )
  assert.equal(exec.response.status, 200)
  assert.ok(exec.response.assertions.every((a) => a.passed))
  assert.equal(exec.response.capturedVars?.fn, 'Ada')

  // Benchmark histogram bucket sum === totalRequests
  const bench = await httpRunner.runHttpBenchmark(
    {
      id: 'b1',
      name: 'Bench',
      method: 'GET',
      url: `${st.url}/items/1`,
      headers: [],
      body: '',
      auth: { type: 'none' },
      expects: [],
      comments: []
    },
    { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true },
    8,
    2
  )
  assert.equal(bench.totalRequests, 8)
  assert.ok(Array.isArray(bench.histogram) && bench.histogram.length >= 1)
  assert.equal(bench.histogram.reduce((s, b) => s + b.count, 0), bench.totalRequests)

  // skipTemplate keeps {{$timestamp}} intact
  const echoSrv = http.createServer((req, res) => {
    const bufs = []
    req.on('data', (c) => bufs.push(c))
    req.on('end', () => { res.end(Buffer.concat(bufs)) })
  })
  await new Promise((r) => echoSrv.listen(0, '127.0.0.1', r))
  try {
    const ePort = echoSrv.address().port
    const rawExec = await httpRunner.executeHttpRequest(
      { id: 'e1', name: 'Raw', method: 'POST', url: `http://127.0.0.1:${ePort}/`, headers: [], body: '{{$timestamp}}', auth: { type: 'none' }, expects: [], comments: [] },
      { variables: {}, skipTemplate: true, timeoutMs: 3000, followRedirects: false, allowInsecureLocalhost: true }
    )
    assert.equal(rawExec.response.body, '{{$timestamp}}')
  } finally {
    echoSrv.closeAllConnections?.()
    await new Promise((r) => echoSrv.close(() => r()))
  }

  // Containment check
  assert.throws(() => envLoader.safeWriteWorkspaceFile(tmpWs, '../escape.mjs', 'x', true), /workspace/i)
  const written = envLoader.safeWriteWorkspaceFile(tmpWs, 'ok.http', 'GET http://localhost/\n', false)
  assert.equal(written, 'ok.http')
} finally {
  fs.rmSync(tmpWs, { recursive: true, force: true })
  await wh.stop()
}
console.log('PASS 5/5 LOOPBACK_INTEGRATION (mock server, http-runner, skipTemplate, workspace containment)')
