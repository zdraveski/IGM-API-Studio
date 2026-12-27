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

// 3. 100% RPC wiring parity
const workerSrc = fs.readFileSync(path.join(ROOT, 'src/worker.ts'), 'utf8')
const workerHandlers = new Set([...workerSrc.matchAll(/orca\.panels\.handle\(\s*'([^']+)'/g)].map((m) => m[1]))
const uiFiles = ['src/editor/main.ts', 'src/graphql-editor/main.ts', 'src/panel/main.ts']
const uiRequests = new Set()
for (const f of uiFiles) {
  const s = fs.readFileSync(path.join(ROOT, f), 'utf8')
  for (const m of s.matchAll(/orca\.plugin\.request\(\s*'([^']+)'/g)) uiRequests.add(m[1])
}
const missingWorker = [...uiRequests].filter((r) => !workerHandlers.has(r))
const missingUi = [...workerHandlers].filter((r) => !uiRequests.has(r))
assert.deepEqual(missingWorker, [], `UI requests missing worker handler: ${missingWorker.join(', ')}`)
assert.deepEqual(missingUi, [], `Worker handlers unused by UI: ${missingUi.join(', ')}`)
console.log(`PASS 3/5 RPC_AUDIT (${workerHandlers.size} RPCs 100% matched)`)

// 4. Pure-module unit & security smoke checks
const httpParser = await import('../src/shared/http-parser.ts')
const gqlSync = await import('../src/graphql-editor/sync.ts')
const llmStream = await import('../src/shared/llm-stream.ts')
const redaction = await import('../src/shared/redaction.ts')
const ciExport = await import('../src/shared/ci-export.ts')
const jsonHl = await import('../src/shared/json-highlight.ts')
const importers = await import('../src/shared/importers.ts')
const protoParser = await import('../src/shared/proto-parser.ts')
const envLoader = await import('../src/worker/env-loader.ts')
const httpRunner = await import('../src/worker/http-runner.ts')
const { WebhookCatcherServer } = await import('../src/worker/webhook-server.ts')
const { CookieJar } = await import('../src/worker/cookie-jar.ts')

// Parser + nested templates + bracket JSONPaths + GraphQL canonical merge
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

const gBase = gqlSync.parseGraphqlDocument('# @endpoint https://gql.test\n# @auth apikey header X-Key {{K}}\n\nquery A { a }\n')
const gOut = gqlSync.parseGraphqlDocument('# @endpoint https://gql.test\n# @auth bearer {{TOK}}\n\nquery A { a }\n')
const gMine = { ...gBase, query: 'query A { a b }', auth: { type: 'apikey', key: 'X-Key', value: '{{K}}', in: 'header' } }
const gMerged = gqlSync.mergeGraphqlDocuments(gBase, gOut, gMine)
assert.equal(gMerged.auth?.type, 'bearer')
assert.equal(gMerged.query, 'query A { a b }')

assert.deepEqual(
  llmStream.extractLlmDelta(JSON.stringify({ choices: [{ delta: { content: '', reasoning_content: 'ok' } }] })),
  { provider: 'openai', text: 'ok', done: false }
)
assert.equal(jsonHl.extractJsonPaths('{"a-b":1}')[0].path, '$["a-b"]')
assert.ok(!redaction.redactUrl('https://u:pw@api.test/?api_key=SECRET').includes('SECRET'))
assert.ok(importers.importOpenApiToMockRoutes('openapi: 3.0.0\npaths:\n  /x/{id}:\n    get:\n      responses:\n        "200":\n          description: ok\n').length === 1)

const jar = new CookieJar()
jar.storeFromSetCookie('https://api.test/a', ['s=1; Secure; Path=/'])
assert.equal(jar.getCookieHeader('http://api.test/a'), null)
assert.equal(jar.getCookieHeader('https://api.test/a'), 's=1')

// v1.2 smoke: HAR, Insomnia, # @sleep/# @retry, Protobuf wire round-trip
const harRes = importers.importHarArchive(
  JSON.stringify({ log: { entries: [{ request: { method: 'GET', url: 'https://a.test/x', headers: [{ name: 'Cookie', value: 's=1' }] } }] } })
)
assert.equal(harRes.requests.length, 1)
assert.equal(harRes.requests[0].headers.length, 0)
const insRes = importers.importInsomniaExport(
  JSON.stringify({ _type: 'export', resources: [{ _id: 'r1', _type: 'request', method: 'GET', url: 'https://a.test/y', headers: [] }] })
)
assert.equal(insRes.requests.length, 1)
const flowDoc = httpParser.parseHttpDocument('### Retry\n# @sleep 25ms\n# @retry 2 50ms\nGET https://a.test/z\n')
assert.equal(flowDoc.requests[0].sleepMs, 25)
assert.equal(flowDoc.requests[0].retryCount, 2)
const pSchema = protoParser.parseProtoSchema(protoParser.SAMPLE_GRPC_PROTO)
const pBytes = protoParser.encodeProtoMessage(pSchema, 'HelloRequest', { name: 'CI', count: 2, tags: ['ok'] })
assert.deepEqual(protoParser.decodeProtoMessage(pSchema, 'HelloRequest', pBytes), { name: 'CI', count: 2, tags: ['ok'] })
console.log('PASS 4/5 CORE_UNITS (parser, sync, redaction, ci-export, llm, importers, proto, cookie-jar)')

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
