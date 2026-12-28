import { execFile } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as http2 from 'node:http2'
import * as https from 'node:https'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { generateCiTestScript, generateGithubActionsWorkflow } from './shared/ci-export'
import { CODEGEN_TARGETS, generateCodeSnippet } from './shared/codegen'
import { scoreCommandMatch } from './shared/command-palette'
import { compareAgainstGolden, endpointContractKey } from './shared/contract-diff'
import {
  buildRequestDependencyGraph,
  generateHtmlRunReport,
  generateJunitXmlReport,
  generateMarkdownRunReport,
  getUpstreamChainIndices,
  parseDatasetText
} from './shared/dataset-runner'
import { diffLines } from './shared/diff'
import {
  parseHttpDocument,
  resolveTemplate,
  serializeHttpDocument,
  toCurlCommand
} from './shared/http-parser'
import {
  exportToHar12,
  exportToOpenApi31,
  exportToPostmanV21,
  importAnyToHttpText,
  importBrunoCollection,
  importCurl,
  importHarArchive,
  importHoppscotchCollection,
  importInsomniaExport,
  importOpenApiSpec,
  importOpenApiToMockRoutes,
  importPostmanCollection
} from './shared/importers'
import { extractJsonPaths } from './shared/json-highlight'
import { extractLlmDelta } from './shared/llm-stream'
import {
  checkPatternSafety,
  matchRouteSourceForRequest,
  syncOpenApiIntoHttpDoc,
  validateResponseAgainstOpenApi
} from './shared/openapi-validator'
import {
  buildSampleProtoPayload,
  decodeFileDescriptorProtoBytes,
  decodeFileDescriptorProtoWithDeps,
  decodeProtoMessage,
  encodeProtoMessage,
  parseProtoSchema,
  SAMPLE_GRPC_PROTO,
  WELL_KNOWN_PROTO_SOURCES
} from './shared/proto-parser'
import {
  buildCaptureRuleFromJsonPath,
  buildExpectRuleFromJsonLeaf,
  buildGetRequestFromUrl
} from './editor/sync'
import { findUnresolvedVarsInDocument } from './editor/views/env-matrix'
import { computeRunSummaryStats } from './editor/views/runner-modal'
import { buildGraphqlOperationSnippet } from './graphql-editor/views/schema-explorer'
import {
  applyGraphqlSubEvent,
  createGraphqlSubscriptionState,
  startGraphqlSubscription,
  stopGraphqlSubscription
} from './graphql-editor/views/subscriptions-view'
import { groupCookiesByDomain } from './panel/views/cookies-view'
import { applyGrpcStreamEvent, createGrpcStudioState } from './panel/views/grpc-studio'
import { buildHistoryEntryHttpText, filterHistoryEntries } from './panel/views/history-view'
import { generateMcpSmokeHttp } from './panel/views/mcp-studio'
import {
  cancelPendingAuthFlows,
  renderAuthPanel,
  type DevicePendingState,
  type PkcePendingState
} from './shared/auth-panel'
import {
  buildAgentBrief,
  redactBody,
  redactHeaders,
  redactHistoryEntry,
  redactScriptResult,
  redactSentWire,
  redactTextSecrets,
  redactUrl
} from './shared/redaction'
import {
  buildSandboxedPreviewSrcdoc,
  evaluateJsonPathExpression,
  parseCsvPreviewRows
} from './shared/response-preview'
import {
  generateJsonSchema,
  generateResponseSchema,
  generateTypeScriptInterface,
  generateZodSchema
} from './shared/response-schema-gen'
import { parseSimpleYaml } from './shared/yaml-parser'
import * as workerModule from './worker'
import {
  decodeJwtToken,
  sha256Hex,
  signAwsSigV4,
  signJwtToken,
  signOAuth1Header
} from './worker/auth-signer'
import { CookieJar } from './worker/cookie-jar'
import {
  loadWorkspaceEnvironments,
  parseDotEnv,
  safeWriteWorkspaceFile,
  validateRelativeWorkspacePath
} from './worker/env-loader'
import { executeGrpcUnaryCall, GrpcStreamManager, reflectGrpcServer } from './worker/grpc-client'
import { loadWorkspaceProto } from './worker/proto-loader'
import {
  buildMultipartBody,
  evaluateAssertions,
  executeHttpRequest,
  loadWorkspacePemFile,
  resolveTemplateNode,
  runHttpBenchmark
} from './worker/http-runner'
import { RecordingProxyServer } from './worker/recording-proxy'
import { discoveredRoutesToHttpText, scanWorkspaceRoutes } from './worker/route-scanner'
import { runPostScript, runPreScript } from './worker/script-runner'
import { StreamManager } from './worker/stream-manager'
import { WebhookCatcherServer } from './worker/webhook-server'

const execFileAsync = promisify(execFile)

test('parses and round-trips multi-request .http files with @vars, auth, and @expect rules', () => {
  const src = `
# Sample suite
@baseUrl = http://localhost:4000

### List Items
# @expect status 200
# @expect time < 500
# @expect json $.items[0].id == 1
GET {{baseUrl}}/items?limit=10
Authorization: Bearer {{API_TOKEN}}
Accept: application/json

### Create Item
POST {{baseUrl}}/items
Content-Type: application/json

{"name":"widget"}
`
  const doc = parseHttpDocument(src)
  assert.equal(doc.variables.length, 1)
  assert.equal(doc.variables[0].key, 'baseUrl')
  assert.equal(doc.requests.length, 2)
  assert.equal(doc.requests[0].auth.type, 'bearer')
  assert.equal(doc.requests[0].expects.length, 3)
  assert.equal(doc.requests[1].method, 'POST')
  assert.ok(doc.requests[1].body.includes('"widget"'))

  const serialized = serializeHttpDocument(doc)
  const reparsed = parseHttpDocument(serialized)
  assert.equal(reparsed.requests.length, 2)
  assert.equal(reparsed.requests[0].expects.length, 3)

  const curl = toCurlCommand(reparsed.requests[0], { baseUrl: 'http://localhost:4000', API_TOKEN: 'tok' })
  assert.ok(curl.includes('curl -X GET'))
  assert.ok(curl.includes('Bearer tok'))
})

test('resolves templates including dynamic helpers', () => {
  const out = resolveTemplate('{{host}}/{{$guid}}/{{$timestamp}}', { host: 'https://api.test' })
  assert.ok(out.startsWith('https://api.test/'))
  assert.ok(!out.includes('{{'))
})

test('imports cURL, Postman v2.1, and OpenAPI 3.0 specs cleanly', () => {
  const curlReq = importCurl(
    `curl -X POST 'https://api.example.com/v1/orders' -H 'Authorization: Bearer secret123' --json '{"sku":"A1"}'`
  )
  assert.equal(curlReq.method, 'POST')
  assert.equal(curlReq.auth.type, 'bearer')
  assert.ok(curlReq.body.includes('"sku":"A1"'))

  const pmDoc = importPostmanCollection(
    JSON.stringify({
      info: { name: 'Demo' },
      variable: [{ key: 'baseUrl', value: 'https://demo.local' }],
      item: [
        {
          name: 'Users',
          item: [
            {
              name: 'Get User',
              request: { method: 'GET', url: { raw: '{{baseUrl}}/users/1' }, header: [] }
            }
          ]
        }
      ]
    })
  )
  assert.equal(pmDoc.requests.length, 1)
  assert.equal(pmDoc.requests[0].name, 'Users / Get User')

  const oaDoc = importOpenApiSpec(
    JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Pets', version: '1.0' },
      servers: [{ url: 'https://pets.test/api' }],
      paths: {
        '/pets/{id}': {
          post: {
            summary: 'Update Pet',
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { name: { type: 'string' } } }
                }
              }
            }
          }
        }
      }
    })
  )
  assert.equal(oaDoc.requests.length, 1)
  assert.equal(oaDoc.requests[0].url, '{{baseUrl}}/pets/{{id}}')
  assert.ok(oaDoc.requests[0].body.includes('"name"'))
})

test('redacts sensitive headers, query params, and JSON keys in agent briefs', () => {
  const hdrs = redactHeaders({
    Authorization: 'Bearer super-secret-jwt',
    'X-API-Key': 'raw-key',
    Accept: 'application/json'
  })
  assert.equal(hdrs.Authorization, 'Bearer [REDACTED]')
  assert.equal(hdrs['X-API-Key'], '[REDACTED]')
  assert.equal(hdrs.Accept, 'application/json')

  const safeUrl = redactUrl('https://api.test/items?api_key=abc123&page=2')
  assert.ok(safeUrl.includes('api_key=%5BREDACTED%5D') || safeUrl.includes('api_key=[REDACTED]'))
  assert.ok(safeUrl.includes('page=2'))

  const diff = diffLines('{"a":1}\n{"b":2}', '{"a":1}\n{"b":3}')
  assert.ok(diff.some((d) => d.type === 'remove' && d.text.includes('2')))
  assert.ok(diff.some((d) => d.type === 'add' && d.text.includes('3')))
})

test('worker executes real HTTP requests, evaluates assertions, catches webhooks, and hands off to agent without host refusals', async () => {
  // Start a local test API server on an ephemeral port
  const apiServer = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/ok' })
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, token: 'do-not-leak', path: req.url, authSeen: Boolean(req.headers.authorization) }))
  })
  await new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', r))
  const apiPort = (apiServer.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'demo-repo',
        terminals: []
      },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true },
      'agent.launch': { terminalId: 'term-agent-1' },
      'notifications.show': { delivered: true }
    },
    settings: {
      defaultTimeoutMs: 10000,
      followRedirects: true,
      allowInsecureLocalhost: true,
      defaultAgent: 'claude',
      maxHistory: 50,
      webhookPort: 0
    }
  })

  const worker = await mountWorker(workerModule, { host })

  try {
    // Store an encrypted secret and send a request referencing it
    await worker.request('secret.set', { key: 'API_TOKEN', value: 'top-secret-value' })
    const doc = parseHttpDocument(
      `### Redirect Check\n# @expect status 200\n# @expect json $.ok == true\n# @expect json $.authSeen == true\nGET http://127.0.0.1:${apiPort}/redirect\nAuthorization: Bearer {{API_TOKEN}}\n`
    )
    const sendRes = await worker.request('http.send', { request: doc.requests[0] })

    assert.equal(sendRes.response.status, 200)
    assert.equal(sendRes.response.redirects.length, 1)
    assert.equal(sendRes.response.assertions.length, 3)
    assert.ok(sendRes.response.assertions.every((a) => a.passed))
    // History entry must have redacted secrets
    assert.equal(sendRes.entry.requestHeaders.Authorization, 'Bearer [REDACTED]')
    assert.ok(!sendRes.entry.response.body.includes('do-not-leak'))

    // Verify Agent Handoff launches agent with redacted brief
    const handoffRes = await worker.request('agent.handoff', {
      goal: 'debug',
      entry: sendRes.entry
    })
    assert.equal(handoffRes.launched, true)
    assert.equal(handoffRes.terminalId, 'term-agent-1')
    assert.ok(!handoffRes.prompt.includes('top-secret-value'))
    const brief = buildAgentBrief('types', sendRes.entry)
    assert.ok(brief.includes('Zod'))

    // Verify Local Webhook Catcher captures live HTTP request
    const whStart = await worker.request('webhook.start', { port: 0 })
    assert.equal(whStart.running, true)
    assert.ok(whStart.url)

    const whReq = await fetch(`${whStart.url}/stripe-hook?env=dev`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'invoice.paid' })
    })
    assert.equal(whReq.status, 200)

    const whStatus = await worker.request('webhook.status')
    assert.equal(whStatus.hits.length, 1)
    assert.equal(whStatus.hits[0].path, '/stripe-hook')
    assert.ok(whStatus.hits[0].body.includes('invoice.paid'))

    await worker.request('webhook.stop')

    // Verify # @set variable capture
    const capDoc = parseHttpDocument(
      `### Capture Path\n# @set lastPath = $.path\nGET http://127.0.0.1:${apiPort}/captured\n`
    )
    const capRes = await worker.request('http.send', { request: capDoc.requests[0] })
    assert.equal(capRes.response.capturedVars?.lastPath, '/captured')

    // Verify GraphQL schema introspection against a local mock GraphQL endpoint
    const gqlServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          data: {
            __schema: {
              queryType: { name: 'Query' },
              mutationType: { name: 'Mutation' },
              types: [
                {
                  kind: 'OBJECT',
                  name: 'Query',
                  fields: [
                    {
                      name: 'user',
                      args: [{ name: 'id', type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'ID' } } }],
                      type: { kind: 'OBJECT', name: 'User' }
                    }
                  ]
                },
                {
                  kind: 'OBJECT',
                  name: 'Mutation',
                  fields: [
                    {
                      name: 'createUser',
                      args: [{ name: 'name', type: { kind: 'SCALAR', name: 'String' } }],
                      type: { kind: 'OBJECT', name: 'User' }
                    }
                  ]
                }
              ]
            }
          }
        })
      )
    })
    await new Promise<void>((r) => gqlServer.listen(0, '127.0.0.1', r))
    const gqlPort = (gqlServer.address() as { port: number }).port
    try {
      const schema = await worker.request('graphql.introspect', {
        url: `http://127.0.0.1:${gqlPort}/graphql`
      })
      assert.equal(schema.queries.length, 1)
      assert.equal(schema.queries[0].name, 'user')
      assert.equal(schema.queries[0].args[0].type, 'ID!')
      assert.equal(schema.mutations.length, 1)
      assert.equal(schema.mutations[0].name, 'createUser')
    } finally {
      await new Promise<void>((r) => gqlServer.close(() => r()))
    }

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => apiServer.close(() => r()))
  }
})

test('parses OpenAPI YAML, generates 6-language code snippets, and detects breaking contract regressions', () => {
  const yamlSpec = `
openapi: 3.0.3
info:
  title: Billing API
  version: 2.0.0
servers:
  - url: https://billing.example.com/v2
paths:
  /invoices/{id}:
    get:
      summary: Fetch Invoice
      parameters:
        - name: expand
          in: query
          example: items
`
  const parsedYaml = parseSimpleYaml(yamlSpec) as Record<string, unknown>
  assert.equal(parsedYaml.openapi, '3.0.3')
  const doc = importOpenApiSpec(yamlSpec)
  assert.equal(doc.requests.length, 1)
  assert.equal(doc.requests[0].url, '{{baseUrl}}/invoices/{{id}}?expand=items')

  const sampleReq = doc.requests[0]
  for (const target of ['curl', 'fetch', 'axios', 'python', 'go', 'powershell'] as const) {
    const code = generateCodeSnippet(target, sampleReq, {
      baseUrl: 'https://billing.example.com/v2',
      id: 'inv_1'
    })
    assert.ok(code.includes('https://billing.example.com/v2/invoices/inv_1'))
  }

  const key = endpointContractKey('GET', 'https://billing.example.com/v2/invoices/1?expand=items')
  assert.equal(key, 'GET https://billing.example.com/v2/invoices/1')

  const report = compareAgainstGolden(
    {
      key,
      name: 'Fetch Invoice',
      method: 'GET',
      url: 'https://billing.example.com/v2/invoices/1',
      status: 200,
      body: JSON.stringify({ id: 'inv_1', amount: 1200, currency: 'USD' }),
      savedAt: 1
    },
    {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: 'https://billing.example.com/v2/invoices/1',
      method: 'GET',
      headers: {},
      body: JSON.stringify({ id: 'inv_1', amount: '1200', tax: 50 }),
      bodyTruncated: false,
      contentType: 'application/json',
      sizeBytes: 42,
      timing: { dnsMs: 0, tcpMs: 1, tlsMs: 0, ttfbMs: 2, downloadMs: 0, totalMs: 3 },
      redirects: [],
      assertions: [],
      timestamp: 2
    }
  )
  // currency removed (breaking) + amount number->string (breaking) + tax added (non-breaking)
  assert.equal(report.breakingCount, 2)
  assert.equal(report.nonBreakingCount, 1)
})

test('auto-discovers Next.js, Express, FastAPI, Go, and OpenAPI routes from a workspace', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-scan-'))
  try {
    fs.mkdirSync(path.join(tmpRoot, 'app', 'api', 'users', '[id]'), { recursive: true })
    fs.writeFileSync(
      path.join(tmpRoot, 'app', 'api', 'users', '[id]', 'route.ts'),
      'export async function GET() {}\nexport async function DELETE() {}\n'
    )
    fs.writeFileSync(
      path.join(tmpRoot, 'server.ts'),
      `app.post('/api/login', handler)\nrouter.patch('/api/profile/:slug', handler)\n`
    )
    fs.writeFileSync(
      path.join(tmpRoot, 'main.py'),
      `@app.get("/py/health")\ndef h(): pass\n`
    )
    fs.writeFileSync(
      path.join(tmpRoot, 'routes.go'),
      `r.GET("/go/items/:id", handleItem)\n`
    )

    const routes = scanWorkspaceRoutes(tmpRoot)
    const keys = new Set(routes.map((r) => `${r.method} ${r.path}`))
    assert.ok(keys.has('GET /api/users/{{id}}'))
    assert.ok(keys.has('DELETE /api/users/{{id}}'))
    assert.ok(keys.has('POST /api/login'))
    assert.ok(keys.has('PATCH /api/profile/{{slug}}'))
    assert.ok(keys.has('GET /py/health'))
    assert.ok(keys.has('GET /go/items/{{id}}'))

    const httpText = discoveredRoutesToHttpText(routes)
    assert.ok(httpText.includes('GET {{baseUrl}}/api/users/{{id}}'))
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('worker supports Cookie Jar, multipart upload, multi-route mock server, and load benchmarking', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-v2-'))
  const uploadFile = path.join(tmpDir, 'note.txt')
  fs.writeFileSync(uploadFile, 'hello multipart file')

  const testServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      if (req.url?.startsWith('/login')) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': 'sid=orca-session-42; Path=/; HttpOnly'
        })
        res.end(JSON.stringify({ loggedIn: true }))
        return
      }
      if (req.url === '/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ cookieHeader: req.headers.cookie || '' }))
        return
      }
      if (req.url === '/upload') {
        const bodyStr = Buffer.concat(chunks).toString('utf8')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            contentType: req.headers['content-type'] || '',
            hasFileContent: bodyStr.includes('hello multipart file'),
            hasFilename: bodyStr.includes('filename="note.txt"')
          })
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>((r) => testServer.listen(0, '127.0.0.1', r))
  const port = (testServer.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-2',
        branch: 'feat/v2',
        displayName: 'v2-repo',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          { id: 'ws-2', kind: 'folder', name: 'v2-repo', path: tmpDir, branch: 'feat/v2', hostId: 'local' }
        ],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: {
      defaultTimeoutMs: 10000,
      followRedirects: true,
      allowInsecureLocalhost: true,
      useCookieJar: true,
      defaultAgent: 'claude',
      maxHistory: 50,
      webhookPort: 0
    }
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    // 1. Automatic Cookie Jar: /login sets Set-Cookie -> /me automatically sends Cookie
    await worker.request('http.send', {
      request: {
        id: 'c1',
        name: 'Login',
        method: 'POST',
        url: `http://127.0.0.1:${port}/login`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    const meRes = await worker.request('http.send', {
      request: {
        id: 'c2',
        name: 'Me',
        method: 'GET',
        url: `http://127.0.0.1:${port}/me`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.ok(meRes.response.body.includes('sid=orca-session-42'))
    const cookieList = await worker.request('cookies.list')
    assert.equal(cookieList.cookies.length, 1)

    // 2. Multipart file upload
    const upRes = await worker.request('http.send', {
      request: {
        id: 'u1',
        name: 'Upload',
        method: 'POST',
        url: `http://127.0.0.1:${port}/upload`,
        headers: [],
        body: '',
        bodyKind: 'multipart',
        formFields: [
          { key: 'title', value: 'Doc', kind: 'text', enabled: true },
          { key: 'attachment', value: './note.txt', kind: 'file', enabled: true }
        ],
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    const upJson = JSON.parse(upRes.response.body)
    assert.ok(upJson.contentType.includes('multipart/form-data'))
    assert.equal(upJson.hasFileContent, true)
    assert.equal(upJson.hasFilename, true)

    // 3. Multi-route Local Mock Server with :param interpolation
    await worker.request('mock.setRoutes', {
      routes: [
        {
          id: 'r1',
          enabled: true,
          method: 'GET',
          pathPattern: '/api/users/:id',
          status: 201,
          delayMs: 0,
          contentType: 'application/json',
          body: '{"id":"{{params.id}}","mocked":true}'
        }
      ]
    })
    const mockSrv = await worker.request('webhook.start', { port: 0 })
    const mockResp = await fetch(`${mockSrv.url}/api/users/42`)
    assert.equal(mockResp.status, 201)
    assert.deepEqual(await mockResp.json(), { id: '42', mocked: true })
    await worker.request('webhook.stop')

    // 4. Mini Load Benchmark
    const bench = await worker.request('http.benchmark', {
      request: {
        id: 'b1',
        name: 'Ping',
        method: 'GET',
        url: `http://127.0.0.1:${port}/ping`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      count: 10,
      concurrency: 3
    })
    assert.equal(bench.totalRequests, 10)
    assert.equal(bench.okCount, 10)
    assert.ok(bench.rps > 0)
    assert.ok(bench.p95Ms >= bench.p50Ms)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => testServer.close(() => r()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('resolves OpenAPI 3.0 $ref, allOf, oneOf, path-level params, securitySchemes, tags, and Swagger 2.0 body', () => {
  const oa3 = importOpenApiSpec(
    JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Shop', version: '3.0' },
      servers: [{ url: 'https://shop.test/api' }],
      security: [{ bearerAuth: [] }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
          apiKeyAuth: { type: 'apiKey', name: 'X-Shop-Key', in: 'header' }
        },
        parameters: {
          TenantHeader: { name: 'X-Tenant', in: 'header', example: 'acme' }
        },
        requestBodies: {
          CreateOrderBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/OrderInput' }
              }
            }
          }
        },
        schemas: {
          BaseMeta: { type: 'object', properties: { requestId: { type: 'string', format: 'uuid' } } },
          OrderFields: {
            type: 'object',
            properties: {
              sku: { type: 'string', example: 'PRO-1' },
              choice: { oneOf: [{ type: 'integer', example: 7 }, { type: 'string' }] }
            }
          },
          OrderInput: {
            allOf: [
              { $ref: '#/components/schemas/BaseMeta' },
              { $ref: '#/components/schemas/OrderFields' }
            ]
          }
        }
      },
      paths: {
        '/orders/{id}': {
          parameters: [{ $ref: '#/components/parameters/TenantHeader' }],
          post: {
            tags: ['Orders'],
            summary: 'Place Order',
            requestBody: { $ref: '#/components/requestBodies/CreateOrderBody' }
          },
          get: {
            tags: ['Orders'],
            summary: 'Read Order',
            security: [{ apiKeyAuth: [] }]
          }
        }
      }
    })
  )

  assert.equal(oa3.requests.length, 2)
  const postReq = oa3.requests.find((r) => r.method === 'POST')!
  assert.equal(postReq.name, 'Orders / Place Order')
  assert.equal(postReq.auth.type, 'bearer')
  assert.ok(postReq.headers.some((h) => h.key === 'X-Tenant' && h.value === 'acme'))
  const parsedBody = JSON.parse(postReq.body)
  assert.equal(parsedBody.requestId, '{{$guid}}')
  assert.equal(parsedBody.sku, 'PRO-1')
  assert.equal(parsedBody.choice, 7)

  const getReq = oa3.requests.find((r) => r.method === 'GET')!
  assert.equal(getReq.auth.type, 'apikey')
  if (getReq.auth.type === 'apikey') assert.equal(getReq.auth.key, 'X-Shop-Key')

  // Swagger 2.0 body parameter + definitions $ref
  const sw2 = importOpenApiSpec(
    JSON.stringify({
      swagger: '2.0',
      info: { title: 'Legacy', version: '1.0' },
      host: 'legacy.test',
      basePath: '/v1',
      schemes: ['https'],
      definitions: {
        Note: { type: 'object', properties: { title: { type: 'string', example: 'hi' } } }
      },
      paths: {
        '/notes': {
          post: {
            summary: 'Add Note',
            parameters: [{ name: 'body', in: 'body', schema: { $ref: '#/definitions/Note' } }]
          }
        }
      }
    })
  )
  assert.equal(sw2.requests.length, 1)
  assert.equal(JSON.parse(sw2.requests[0].body).title, 'hi')
})

test('handles binary image preview (stripped in history storage) and >512 KiB response truncation', async () => {
  // 1x1 transparent PNG
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  )
  const bigBody = 'A'.repeat(600 * 1024)

  const binServer = http.createServer((req, res) => {
    if (req.url === '/pixel.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(pngBytes.byteLength) })
      res.end(pngBytes)
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end(bigBody)
  })
  await new Promise<void>((r) => binServer.listen(0, '127.0.0.1', r))
  const port = (binServer.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-bin', branch: 'main', displayName: 'bin', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 10000, followRedirects: true, allowInsecureLocalhost: true, maxHistory: 20 }
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    const imgRes = await worker.request('http.send', {
      request: {
        id: 'img-1',
        name: 'Get Pixel',
        method: 'GET',
        url: `http://127.0.0.1:${port}/pixel.png`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(imgRes.response.isBinary, true)
    assert.equal(imgRes.response.bodyBase64, pngBytes.toString('base64'))
    // History entry returned & stored must NOT persist heavy base64 blobs
    assert.equal(imgRes.entry.response.bodyBase64, undefined)
    const hist = await worker.request('history.list', { limit: 10 })
    assert.equal(hist.entries[0].response.bodyBase64, undefined)

    const bigRes = await worker.request('http.send', {
      request: {
        id: 'big-1',
        name: 'Huge Payload',
        method: 'GET',
        url: `http://127.0.0.1:${port}/huge`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(bigRes.response.bodyTruncated, true)
    assert.equal(bigRes.response.sizeBytes, 600 * 1024)
    assert.ok(bigRes.response.body.length <= 512 * 1024)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => binServer.close(() => r()))
  }
})

test('produces actionable ECONNREFUSED hints and aborts slow requests promptly via AbortSignal', async () => {
  // Reserve an unused ephemeral port then immediately close it so ECONNREFUSED is guaranteed
  const tmpSrv = http.createServer()
  await new Promise<void>((r) => tmpSrv.listen(0, '127.0.0.1', r))
  const closedPort = (tmpSrv.address() as { port: number }).port
  await new Promise<void>((r) => tmpSrv.close(() => r()))

  const refused = await executeHttpRequest(
    {
      id: 'refused-1',
      name: 'Closed Port',
      method: 'GET',
      url: `http://127.0.0.1:${closedPort}/dead`,
      headers: [],
      body: '',
      auth: { type: 'none' },
      expects: [],
      comments: []
    },
    { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
  )
  assert.equal(refused.response.status, 0)
  assert.ok((refused.response.errorHint || '').includes('Connection refused'))

  // Slow hanging server cancelled mid-flight by AbortController
  const slowTimers: ReturnType<typeof setTimeout>[] = []
  const slowServer = http.createServer((_req, res) => {
    const t = setTimeout(() => {
      res.writeHead(200)
      res.end('too late')
    }, 5000)
    slowTimers.push(t)
  })
  await new Promise<void>((r) => slowServer.listen(0, '127.0.0.1', r))
  const slowPort = (slowServer.address() as { port: number }).port

  try {
    const ac = new AbortController()
    const t0 = Date.now()
    setTimeout(() => ac.abort(), 60)
    const cancelled = await executeHttpRequest(
      {
        id: 'cancel-1',
        name: 'Slow',
        method: 'GET',
        url: `http://127.0.0.1:${slowPort}/hang`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        timeoutMs: 5000,
        followRedirects: true,
        allowInsecureLocalhost: true,
        signal: ac.signal
      }
    )
    const elapsed = Date.now() - t0
    assert.equal(cancelled.response.status, 0)
    assert.equal(cancelled.response.error, 'Request cancelled')
    assert.equal(cancelled.response.errorHint, 'Request was cancelled.')
    assert.ok(elapsed < 1000, `Expected fast abort (<1000ms), got ${elapsed}ms`)
  } finally {
    for (const t of slowTimers) clearTimeout(t)
    slowServer.closeAllConnections?.()
    await new Promise<void>((r) => slowServer.close(() => r()))
  }
})

test('CookieJar prunes Max-Age=0 cookies and never sends Secure cookies over plain HTTP', () => {
  const jar = new CookieJar()
  jar.storeFromSetCookie('https://api.example.com/auth', [
    'session=abc123; Path=/; Secure; HttpOnly',
    'theme=dark; Path=/'
  ])
  // Over plain http://, Secure cookie must be withheld while non-Secure is sent
  assert.equal(jar.getCookieHeader('http://api.example.com/v1'), 'theme=dark')
  // Over https://, both cookies match
  const httpsHdr = jar.getCookieHeader('https://api.example.com/v1') || ''
  assert.ok(httpsHdr.includes('session=abc123'))
  assert.ok(httpsHdr.includes('theme=dark'))

  // Max-Age=0 deletes cookie immediately
  jar.storeFromSetCookie('https://api.example.com/logout', ['session=; Path=/; Max-Age=0'])
  assert.equal(jar.getCookieHeader('https://api.example.com/v1'), 'theme=dark')
  assert.equal(jar.list().length, 1)
})

test('supports Custom Environment CRUD and per-item history.delete', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ url: req.url, envHeader: req.headers['x-stage'] || '' }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-env', branch: 'main', displayName: 'env', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true, maxHistory: 20 }
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('env.saveCustom', {
      name: 'qa-staging',
      variables: { baseUrl: `http://127.0.0.1:${port}`, STAGE: 'qa' }
    })
    const sel = await worker.request('env.select', { name: 'qa-staging' })
    assert.equal(sel.activeEnv, 'qa-staging')

    const r1 = await worker.request('http.send', {
      request: {
        id: 'e1',
        name: 'Env Check 1',
        method: 'GET',
        url: '{{baseUrl}}/one',
        headers: [{ key: 'X-Stage', value: '{{STAGE}}', enabled: true }],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.deepEqual(JSON.parse(r1.response.body), { url: '/one', envHeader: 'qa' })

    const r2 = await worker.request('http.send', {
      request: {
        id: 'e2',
        name: 'Env Check 2',
        method: 'GET',
        url: '{{baseUrl}}/two',
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })

    // Delete only first history entry
    await worker.request('history.delete', { id: r1.entry.id })
    const histAfter = await worker.request('history.list', { limit: 10 })
    assert.equal(histAfter.entries.length, 1)
    assert.equal(histAfter.entries[0].id, r2.entry.id)

    await worker.request('env.deleteCustom', { name: 'qa-staging' })
    const snap = await worker.request('workspace.snapshot', { refresh: true })
    assert.ok(!snap.environments.some((e) => e.name === 'qa-staging'))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('resiliently handles malformed .http text and malformed YAML without unhandled crashes', () => {
  const weirdHttp = parseHttpDocument(`###\n\n### Broken\nNOT_A_METHOD\n: missing header name\n\n{{unclosed`)
  assert.ok(Array.isArray(weirdHttp.requests))

  const emptyDoc = parseHttpDocument('')
  assert.equal(emptyDoc.requests.length, 0)

  const weirdYaml = parseSimpleYaml(':::broken\n\t- [unclosed\n  key: "unterminated')
  assert.ok(weirdYaml !== undefined)

  let threwFriendly = false
  try {
    importOpenApiSpec('not valid openapi at all')
  } catch (err) {
    threwFriendly = err instanceof Error && err.message.includes('OpenAPI')
  }
  assert.equal(threwFriendly, true)
})


test('blocks cross-origin redirect credential/cookie leaks, strips 302 POST->GET body headers, and detects redirect loops', async () => {
  let receivedAtB: Record<string, string | string[] | undefined> = {}
  const serverB = http.createServer((req, res) => {
    receivedAtB = { ...req.headers }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ at: 'B', method: req.method }))
  })
  await new Promise<void>((r) => serverB.listen(0, '127.0.0.1', r))
  const portB = (serverB.address() as { port: number }).port

  const serverA = http.createServer((req, res) => {
    if (req.url === '/xorigin') {
      res.writeHead(302, {
        Location: `http://localhost:${portB}/dest`,
        'Set-Cookie': 'originA=1; Path=/'
      })
      res.end()
      return
    }
    if (req.url === '/post-redir') {
      res.writeHead(302, { Location: '/final-get' })
      res.end()
      return
    }
    if (req.url === '/final-get') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          method: req.method,
          hasCL: Boolean(req.headers['content-length']),
          hasCT: Boolean(req.headers['content-type'])
        })
      )
      return
    }
    if (req.url === '/loop') {
      res.writeHead(302, { Location: '/loop' })
      res.end()
      return
    }
    res.writeHead(200)
    res.end('ok')
  })
  await new Promise<void>((r) => serverA.listen(0, '127.0.0.1', r))
  const portA = (serverA.address() as { port: number }).port

  try {
    const jar = new CookieJar()
    const xRes = await executeHttpRequest(
      {
        id: 'xo-1',
        name: 'Cross Origin',
        method: 'GET',
        url: `http://127.0.0.1:${portA}/xorigin`,
        headers: [
          { key: 'Proxy-Authorization', value: 'Basic c2Vj', enabled: true },
          { key: 'Cookie', value: 'manual=secret', enabled: true }
        ],
        body: '',
        auth: { type: 'bearer', token: 'SUPER_SECRET' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        timeoutMs: 3000,
        followRedirects: true,
        allowInsecureLocalhost: true,
        getCookieHeader: (u) => jar.getCookieHeader(u),
        storeSetCookies: (u, s) => jar.storeFromSetCookie(u, s)
      }
    )
    assert.equal(xRes.response.status, 200)
    assert.equal(receivedAtB['authorization'], undefined)
    assert.equal(receivedAtB['proxy-authorization'], undefined)
    assert.equal(receivedAtB['cookie'], undefined)

    const postRedir = await executeHttpRequest(
      {
        id: 'pr-1',
        name: 'POST 302',
        method: 'POST',
        url: `http://127.0.0.1:${portA}/post-redir`,
        headers: [
          { key: 'Content-Type', value: 'application/json', enabled: true },
          { key: 'Content-Length', value: '15', enabled: true }
        ],
        body: '{"hello":"302"}',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(postRedir.response.status, 200)
    assert.deepEqual(JSON.parse(postRedir.response.body), {
      method: 'GET',
      hasCL: false,
      hasCT: false
    })

    const loopRes = await executeHttpRequest(
      {
        id: 'lp-1',
        name: 'Loop',
        method: 'GET',
        url: `http://127.0.0.1:${portA}/loop`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(loopRes.response.ok, false)
    assert.ok((loopRes.response.error || '').includes('Redirect loop'))
  } finally {
    await new Promise<void>((r) => serverA.close(() => r()))
    await new Promise<void>((r) => serverB.close(() => r()))
  }
})

test('blocks multipart path traversal, sibling-prefix http.sendFromFile escape, and silent file overwrites', async () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-sec-'))
  const wsDir = path.join(baseTmp, 'app')
  const siblingDir = path.join(baseTmp, 'app-evil')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.mkdirSync(siblingDir, { recursive: true })
  fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'TOP_SECRET_FILE')
  fs.writeFileSync(path.join(siblingDir, 'pwn.http'), 'GET http://127.0.0.1:1/pwn\n')

  try {
    // 1. Multipart upload rejects both ../ traversal and absolute paths
    const relRes = await executeHttpRequest(
      {
        id: 'mp-rel',
        name: 'Traversal',
        method: 'POST',
        url: 'http://127.0.0.1:1/upload',
        headers: [],
        body: '',
        bodyKind: 'multipart',
        formFields: [{ key: 'f', value: '../app-evil/secret.txt', kind: 'file', enabled: true }],
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        timeoutMs: 2000,
        followRedirects: true,
        allowInsecureLocalhost: true,
        workspaceRoot: wsDir
      }
    )
    assert.ok((relRes.response.error || '').includes('inside the active workspace'))

    const absRes = await executeHttpRequest(
      {
        id: 'mp-abs',
        name: 'Abs',
        method: 'POST',
        url: 'http://127.0.0.1:1/upload',
        headers: [],
        body: '',
        bodyKind: 'multipart',
        formFields: [
          { key: 'f', value: path.join(siblingDir, 'secret.txt'), kind: 'file', enabled: true }
        ],
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        timeoutMs: 2000,
        followRedirects: true,
        allowInsecureLocalhost: true,
        workspaceRoot: wsDir
      }
    )
    assert.ok((absRes.response.error || '').includes('relative to the active workspace'))

    // 2. safeWriteWorkspaceFile auto-deduplicates when overwrite=false
    const f1 = safeWriteWorkspaceFile(wsDir, 'api-requests.http', '# one', false)
    const f2 = safeWriteWorkspaceFile(wsDir, 'api-requests.http', '# two', false)
    assert.equal(f1, 'api-requests.http')
    assert.equal(f2, 'api-requests-2.http')
    assert.equal(fs.readFileSync(path.join(wsDir, f1), 'utf8'), '# one')

    // 3. http.sendFromFile rejects sibling prefix ../app-evil/pwn.http
    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-sec', branch: 'main', displayName: 'app', terminals: [] },
        'workspace.list': {
          workspaces: [
            { id: 'ws-sec', kind: 'folder', name: 'app', path: wsDir, branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'secrets.protection': { status: 'os-keyring' },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      let errMsg = ''
      try {
        await worker.request('http.sendFromFile', {
          relativePath: '../app-evil/pwn.http',
          requestIndex: 0
        })
      } catch (err) {
        errMsg = err instanceof Error ? err.message : JSON.stringify(err)
      }
      assert.ok(errMsg.includes('outside workspace'), `Unexpected error: ${errMsg}`)
    } finally {
      await worker.deactivate()
    }
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true })
  }
})

test('CookieJar enforces RFC 6265 domain/host-only/path isolation and blocks TLD supercookies', () => {
  const jar = new CookieJar()
  // Reject cross-domain injection & TLD supercookie
  jar.storeFromSetCookie('https://evil.test/login', [
    'sid=pwn; Domain=bank.com; Path=/',
    'tld=bad; Domain=com; Path=/'
  ])
  assert.equal(jar.getCookieHeader('https://bank.com/'), null)
  assert.equal(jar.getCookieHeader('https://anything.com/'), null)

  // Host-only cookie must not leak to subdomain
  jar.storeFromSetCookie('https://example.com/api/login', [
    'hostOnly=secret',
    'scoped=ok; Path=/api'
  ])
  assert.equal(jar.getCookieHeader('https://sub.example.com/api'), null)
  // Default path /api matches /api, while /api must NOT match /apiv2
  assert.ok((jar.getCookieHeader('https://example.com/api') || '').includes('hostOnly=secret'))
  assert.equal(jar.getCookieHeader('https://example.com/apiv2'), null)
})

test('WebhookCatcherServer survives malformed %ZZ URI, clamps bad status, deduplicates concurrent start(), and clears timers', async () => {
  const wh = new WebhookCatcherServer(
    () => undefined,
    () => undefined
  )
  wh.setMockRoutes([
    {
      id: 'm1',
      enabled: true,
      method: 'GET',
      pathPattern: '/api/users/:id',
      status: 200,
      delayMs: 0,
      contentType: 'application/json',
      body: '{"id":"{{params.id}}"}'
    }
  ])
  const [s1, s2] = await Promise.all([
    wh.start({ port: 0, replyStatus: 9999 }),
    wh.start({ port: 0 })
  ])
  assert.equal(s1.port, s2.port)
  assert.equal(s1.replyStatus, 599)

  try {
    const r1 = await fetch(`${s1.url}/api/users/%ZZ`)
    assert.equal(r1.status, 200)
    assert.deepEqual(await r1.json(), { id: '%ZZ' })

    const r2 = await fetch(`${s1.url}/fallback`)
    assert.equal(r2.status, 599)
  } finally {
    await wh.stop()
  }
})

test('caps gzip decompression bombs, decodes gzipped PNGs, and cleans up SSE TCP RST connections', async () => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  )
  const gzBomb = zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024, 0x41))
  const gzPng = zlib.gzipSync(pngBytes)

  const srv = http.createServer((req, res) => {
    if (req.url === '/bomb') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' })
      res.end(gzBomb)
      return
    }
    if (req.url === '/gz-png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' })
      res.end(gzPng)
      return
    }
    if (req.url === '/sse-rst') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: hello\n\n')
      setTimeout(() => req.socket.destroy(), 30)
      return
    }
    res.end('ok')
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  try {
    const bombRes = await executeHttpRequest(
      {
        id: 'b1',
        name: 'Bomb',
        method: 'GET',
        url: `http://127.0.0.1:${port}/bomb`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(bombRes.response.bodyTruncated, true)
    assert.ok(bombRes.response.body.length <= 512 * 1024)

    const pngRes = await executeHttpRequest(
      {
        id: 'p1',
        name: 'Gz PNG',
        method: 'GET',
        url: `http://127.0.0.1:${port}/gz-png`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(pngRes.response.isBinary, true)
    assert.equal(pngRes.response.bodyBase64, pngBytes.toString('base64'))

    // SSE TCP reset must close & remove connection cleanly (no zombie leak)
    const states: string[] = []
    const sm = new StreamManager(
      (st) => states.push(st.state),
      () => undefined
    )
    sm.connect({ kind: 'sse', url: `http://127.0.0.1:${port}/sse-rst` })
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(sm.list().length, 0)
    assert.ok(states.includes('closed') || states.includes('error'))
    sm.closeAll()
  } finally {
    srv.closeAllConnections?.()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('serializes concurrent history writes, hardens JSONPath/Benchmark/Null RPCs, and formats localhost AggregateError', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, count: 10, url: req.url }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-conc', branch: 'main', displayName: 'conc', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true, maxHistory: 50 }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 6 concurrent http.send calls must persist all 6 entries without race loss
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        worker.request('http.send', {
          request: {
            id: `race-${i}`,
            name: `Race #${i}`,
            method: 'GET',
            url: `http://127.0.0.1:${port}/r/${i}`,
            headers: [],
            body: '',
            auth: { type: 'none' },
            expects: [
              { raw: 'json $.constructor exists', kind: 'json', target: '$.constructor', operator: 'exists', expected: '' },
              { raw: 'json $.count <= 10', kind: 'json', target: '$.count', operator: '<=', expected: '10' }
            ],
            comments: []
          }
        })
      )
    )
    const hist = await worker.request('history.list', { limit: 20 })
    assert.equal(hist.entries.length, 6)
    // Prototype key $.constructor must NOT pass and actual must be defined string
    assert.equal(hist.entries[0].response.assertions[0].passed, false)
    assert.equal(hist.entries[0].response.assertions[0].actual, '(missing)')
    assert.equal(hist.entries[0].response.assertions[1].passed, true)

    // Benchmark with NaN must return valid finite JSON
    const bRes = await worker.request('http.benchmark', {
      request: {
        id: 'b-nan',
        name: 'NaN',
        method: 'GET',
        url: `http://127.0.0.1:${port}/r/nan`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      count: Number.NaN,
      concurrency: Number.NaN
    })
    assert.equal(bRes.totalRequests, 1)
    assert.equal(bRes.concurrency, 1)

    // localhost AggregateError formatting on closed ephemeral port
    const tmp = http.createServer()
    await new Promise<void>((r) => tmp.listen(0, '127.0.0.1', r))
    const closedPort = (tmp.address() as { port: number }).port
    await new Promise<void>((r) => tmp.close(() => r()))
    const localFail = await executeHttpRequest(
      {
        id: 'loc-err',
        name: 'Localhost Dead',
        method: 'GET',
        url: `http://localhost:${closedPort}/nope`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 2000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.ok((localFail.response.error || '').length > 0)
    assert.ok((localFail.response.errorHint || '').includes('Connection refused'))
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('hardens redaction, YAML |- / BOM, OpenAPI 3.1, cURL -F, Python/Form codegen, .env/$shared, contract prototype keys, and Go route scanner', () => {
  // 1. Redaction: camelCase tokens, form secrets, passwordless URL token, capturedVars
  const bodyRed = redactBody('{"accessToken":"SEC1","nested":{"refreshToken":"SEC2"}}')
  assert.ok(!bodyRed.includes('SEC1') && !bodyRed.includes('SEC2'))
  const formRed = redactBody('user=a&password=PASS1&client_secret=SEC3')
  assert.ok(!formRed.includes('PASS1') && !formRed.includes('SEC3'))
  const urlRed = redactUrl('https://sk_live_SECRET:@api.stripe.com/v1?client_secret=CS1#frag')
  assert.ok(!urlRed.includes('sk_live_SECRET') && !urlRed.includes('CS1') && urlRed.includes('#frag'))
  const histRed = redactHistoryEntry({
    id: 'h1',
    name: 'Login',
    method: 'POST',
    url: 'https://alice:PASS@{{host}}/login',
    resolvedUrl: 'https://alice:PASS@api.test/login',
    requestHeaders: { 'X-Stripe-Signature': 'sig123' },
    requestBody: 'password=PW',
    envName: 'prod',
    response: {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: 'https://api.test/login',
      method: 'POST',
      headers: {},
      body: '{}',
      bodyTruncated: false,
      contentType: 'application/json',
      sizeBytes: 2,
      timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 1 },
      redirects: [{ status: 302, from: 'https://a.test/?access_token=TOK', to: 'https://b.test/' }],
      assertions: [{ rule: 'x', passed: true, actual: 'Bearer MY_JWT_TOK' }],
      capturedVars: { authToken: 'CAPTURED_SEC', userId: '42' },
      timestamp: 1
    }
  })
  assert.ok(!histRed.url.includes('PASS'))
  assert.equal(histRed.requestHeaders['X-Stripe-Signature'], '[REDACTED]')
  assert.equal(histRed.response.capturedVars?.authToken, '[REDACTED]')
  assert.equal(histRed.response.capturedVars?.userId, '42')
  assert.ok(!histRed.response.redirects[0].from.includes('TOK'))
  assert.ok(!histRed.response.assertions[0].actual.includes('MY_JWT_TOK'))

  // 2. YAML |- chomped block scalar + BOM + OpenAPI 3.1 nullable type array
  const oa31Yaml = `\uFEFFopenapi: 3.1.0\ninfo:\n  title: Notes\n  description: |-\n    # Heading kept\n    Line two\nservers:\n  - url: https://notes.test\npaths:\n  /notes:\n    post:\n      requestBody:\n        content:\n          application/json:\n            schema:\n              type: object\n              properties:\n                title:\n                  type: ["string", "null"]\n`
  const oaDoc = importOpenApiSpec(oa31Yaml)
  assert.equal(oaDoc.requests.length, 1)
  assert.equal(JSON.parse(oaDoc.requests[0].body).title, 'string')

  // 3. cURL -F multipart + proxy skip + Python codegen string safety + Form codegen
  const curlMp = importCurl(`curl -x http://proxy.local:8080 -F 'file=@./a.png' -F 'title=hi' https://real.test/up`)
  assert.equal(curlMp.url, 'https://real.test/up')
  assert.equal(curlMp.method, 'POST')
  assert.equal(curlMp.bodyKind, 'multipart')
  assert.equal(curlMp.formFields?.length, 2)

  const pyCode = generateCodeSnippet('python', {
    id: 'py1',
    name: 'Py',
    method: 'POST',
    url: 'https://api.test/x',
    headers: [],
    body: '{"msg":"true and false and null","ok":true}',
    bodyKind: 'raw',
    auth: { type: 'none' },
    expects: [],
    comments: []
  })
  assert.ok(pyCode.includes('"true and false and null"'))
  assert.ok(pyCode.includes('"ok": True'))

  const fetchForm = generateCodeSnippet('fetch', {
    id: 'fm1',
    name: 'Form',
    method: 'POST',
    url: 'https://api.test/form',
    headers: [],
    body: '',
    bodyKind: 'form',
    formFields: [{ key: 'a', value: '1', kind: 'text', enabled: true }],
    auth: { type: 'none' },
    expects: [],
    comments: []
  })
  assert.ok(fetchForm.includes('new URLSearchParams()'))

  // 4. .env quoted inline comment & http-client.env.json $shared inheritance
  const parsedEnv = parseDotEnv(`export API_KEY="abc123" # prod\nPLAIN=hello\t# note\n`)
  assert.equal(parsedEnv.API_KEY, 'abc123')
  assert.equal(parsedEnv.PLAIN, 'hello')

  const envTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-env-'))
  try {
    fs.writeFileSync(
      path.join(envTmp, 'http-client.env.json'),
      JSON.stringify({ $shared: { sharedKey: 'YES' }, dev: { baseUrl: 'http://dev.local' } })
    )
    const profiles = loadWorkspaceEnvironments(envTmp)
    assert.ok(!profiles.some((p) => p.name === '$shared'))
    const dev = profiles.find((p) => p.name === 'dev')!
    assert.equal(dev.variables.sharedKey, 'YES')
  } finally {
    fs.rmSync(envTmp, { recursive: true, force: true })
  }

  // 5. Contract diff prototype keys (constructor/toString) & non-JSON -> JSON
  const cRep = compareAgainstGolden(
    {
      key: 'GET https://a.test/x',
      name: 'x',
      method: 'GET',
      url: 'https://a.test/x',
      status: 200,
      body: JSON.stringify({ constructor: 'foo', id: 1 }),
      savedAt: 1
    },
    {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: 'https://a.test/x',
      method: 'GET',
      headers: {},
      body: JSON.stringify({ id: 1 }),
      bodyTruncated: false,
      contentType: 'application/json',
      sizeBytes: 8,
      timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 1 },
      redirects: [],
      assertions: [],
      timestamp: 2
    }
  )
  assert.equal(cRep.changes[0].kind, 'removed')
  assert.equal(cRep.changes[0].path, '$.constructor')

  // 6. Go route scanner ignores req.Header.Get("Authorization")
  const scanTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-go-'))
  try {
    fs.writeFileSync(
      path.join(scanTmp, 'main.go'),
      `auth := req.Header.Get("Authorization")\nr.GET("/real/path", h)\n`
    )
    const routes = scanWorkspaceRoutes(scanTmp)
    assert.equal(routes.length, 1)
    assert.equal(routes[0].path, '/real/path')
  } finally {
    fs.rmSync(scanTmp, { recursive: true, force: true })
  }
})

test('extracts interactive JSONPaths, parses multi-provider LLM SSE deltas, and generates OpenAPI mock routes', async () => {
  // 1. extractJsonPaths
  const leaves = extractJsonPaths(
    JSON.stringify({
      user: { id: 42, 'first-name': 'Ada' },
      items: [{ sku: 'A-1', active: true }]
    })
  )
  assert.ok(leaves.some((l) => l.path === '$.user.id' && l.suggestedVar === 'id' && l.displayValue === '42'))
  assert.ok(leaves.some((l) => l.path === '$.user["first-name"]' && l.displayValue === 'Ada'))
  assert.ok(leaves.some((l) => l.path === '$.items[0].sku' && l.suggestedVar === 'sku'))
  assert.equal(extractJsonPaths('not json').length, 0)

  // 2. extractLlmDelta across OpenAI Chat, OpenAI Responses, Anthropic, Gemini, [DONE]
  assert.deepEqual(extractLlmDelta('[DONE]'), { provider: 'openai', text: '', done: true })
  assert.deepEqual(
    extractLlmDelta(JSON.stringify({ choices: [{ delta: { content: 'Hello' }, finish_reason: null }] })),
    { provider: 'openai', text: 'Hello', done: false }
  )
  assert.deepEqual(
    extractLlmDelta(
      JSON.stringify({ choices: [{ delta: { content: '', reasoning_content: 'step 1' }, finish_reason: null }] })
    ),
    { provider: 'openai', text: 'step 1', done: false }
  )
  assert.deepEqual(
    extractLlmDelta(JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })),
    { provider: 'openai', text: '', done: true }
  )
  assert.deepEqual(
    extractLlmDelta(JSON.stringify({ type: 'response.output_text.delta', delta: ' world' })),
    { provider: 'openai', text: ' world' }
  )
  assert.deepEqual(
    extractLlmDelta(
      JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude' } })
    ),
    { provider: 'anthropic', text: 'Claude' }
  )
  assert.deepEqual(
    extractLlmDelta(JSON.stringify({ type: 'message_stop' })),
    { provider: 'anthropic', text: '', done: true }
  )
  assert.deepEqual(
    extractLlmDelta(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Gemini!' }] }, finishReason: 'STOP' }]
      })
    ),
    { provider: 'gemini', text: 'Gemini!', done: true }
  )
  assert.equal(extractLlmDelta('{"unrelated":true}'), null)

  // 3. importOpenApiToMockRoutes + live WebhookCatcherServer playback
  const oaYaml = `openapi: 3.0.3
info:
  title: Books
  version: 1.0.0
components:
  schemas:
    Book:
      type: object
      properties:
        id:
          type: string
        title:
          type: string
paths:
  /api/books/{id}:
    get:
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Book'
    delete:
      responses:
        '204':
          description: deleted
`
  const mockRoutes = importOpenApiToMockRoutes(oaYaml)
  assert.equal(mockRoutes.length, 2)
  const getRoute = mockRoutes.find((r) => r.method === 'GET')!
  assert.equal(getRoute.pathPattern, '/api/books/:id')
  assert.equal(JSON.parse(getRoute.body).id, '{{params.id}}')
  const delRoute = mockRoutes.find((r) => r.method === 'DELETE')!
  assert.equal(delRoute.status, 204)
  assert.equal(delRoute.body, '')

  const wh = new WebhookCatcherServer(
    () => undefined,
    () => undefined
  )
  wh.setMockRoutes(mockRoutes)
  const st = await wh.start({ port: 0 })
  try {
    const res = await fetch(`${st.url}/api/books/bk-99`)
    assert.equal(res.status, 200)
    const body = (await res.json()) as { id: string; title: string }
    assert.equal(body.id, 'bk-99')

    const delRes = await fetch(`${st.url}/api/books/bk-99`, { method: 'DELETE' })
    assert.equal(delRes.status, 204)
  } finally {
    await wh.stop()
  }
})

test('generates runnable zero-dependency CI .mjs test suites with # @set, # @expect, HMAC, OAuth2, bracket JSONPath, Golden checks, and secret scrubbing', async () => {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      if (req.url === '/oauth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'ci-oauth-tok', token_type: 'Bearer', expires_in: 3600 }))
        return
      }
      if (req.url?.startsWith('/login')) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Csrf-Token': 'csrf-abc',
          'Set-Cookie': ['sid=cookie-old; Path=/', 'sid=cookie-999; Path=/; HttpOnly']
        })
        res.end(
          JSON.stringify({
            token: 'tok-live',
            user: { id: 7, 'first-name': 'Ada' },
            'user name': 'Ada Lovelace'
          })
        )
        return
      }
      if (req.url === '/upload') {
        const bodyStr = Buffer.concat(chunks).toString('utf8')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            isMultipart: String(req.headers['content-type'] || '').includes('multipart/form-data'),
            hasText: bodyStr.includes('ci-upload-title'),
            hasFile: bodyStr.includes('HELLO_CI_FILE')
          })
        )
        return
      }
      if (req.url?.startsWith('/profile')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            csrf: req.headers['x-csrf-token'],
            sid: req.headers['x-sid'],
            sig: req.headers['x-sig'],
            firstName: req.headers['x-first'],
            fullName: req.headers['x-full'],
            statusWas: req.headers['x-prev-status'],
            auth: req.headers['authorization']
          })
        )
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-ci-'))

  try {
    const httpSrc = `@baseUrl = http://127.0.0.1:${port}
@API_SECRET = DO_NOT_EMBED_ME
@payload = hello-world

### Login
# @expect status 200
# @expect json $.user["first-name"] == Ada
# @expect json $["user name"] == "Ada Lovelace"
# @set authToken = $.token
# @set firstName = $.user["first-name"]
# @set fullName = $["user name"]
# @set csrf = header.x-csrf-token
# @set sid = cookie.sid
# @set prevStatus = STATUS
POST {{baseUrl}}/login?api_key=RAW_QUERY_SECRET
X-Custom-Secret: RAW_HDR_SECRET

### Profile
# @auth oauth2 {"tokenUrl":"http://127.0.0.1:${port}/oauth/token","grantType":"client_credentials","clientId":"cid","clientSecret":"RAW_OAUTH_SECRET"}
# @expect status 200
# @expect json $.csrf == csrf-abc
# @expect json $.sid == cookie-999
# @expect json $.firstName == Ada
# @expect json $.fullName == "Ada Lovelace"
# @expect json $.statusWas == 200
# @expect json $.auth == "Bearer ci-oauth-tok"
GET {{baseUrl}}/profile
X-Csrf-Token: {{csrf}}
X-Sid: {{sid}}
X-First: {{firstName}}
X-Full: {{fullName}}
X-Prev-Status: {{prevStatus}}
X-Sig: {{$hmac sha256 SIGN_KEY {{payload}}}}

### Multipart Upload
# @expect status 200
# @expect json $.isMultipart == true
# @expect json $.hasText == true
# @expect json $.hasFile == true
POST {{baseUrl}}/upload
Content-Type: multipart/form-data; boundary=----ApiStudioFormBoundary

------ApiStudioFormBoundary
Content-Disposition: form-data; name="title"

ci-upload-title
------ApiStudioFormBoundary
Content-Disposition: form-data; name="file"; filename="note.txt"

< ./note.txt
------ApiStudioFormBoundary--
`
    fs.writeFileSync(path.join(tmpDir, 'note.txt'), 'HELLO_CI_FILE', 'utf8')
    const doc = parseHttpDocument(httpSrc)
    const golden = {
      key: endpointContractKey('GET', '{{baseUrl}}/profile'),
      name: 'Profile',
      method: 'GET' as const,
      url: '{{baseUrl}}/profile',
      status: 200,
      body: JSON.stringify({
        csrf: 'x',
        sid: 'y',
        sig: 'z',
        firstName: 'x',
        fullName: 'x',
        statusWas: '200',
        auth: 'Bearer x'
      }),
      savedAt: Date.now()
    }
    const script = generateCiTestScript(doc, [golden], { API_TOKEN: 'SHOULD_STRIP' })
    assert.ok(!script.includes('DO_NOT_EMBED_ME'))
    assert.ok(!script.includes('SHOULD_STRIP'))
    assert.ok(!script.includes('RAW_OAUTH_SECRET'))
    assert.ok(!script.includes('RAW_HDR_SECRET'))
    assert.ok(!script.includes('RAW_QUERY_SECRET'))

    const wf = generateGithubActionsWorkflow('tests/my suite.test.mjs\necho pwned')
    assert.ok(wf.includes("node --test 'tests/my suite.test.mjsecho pwned'"))
    assert.ok(!wf.includes('\necho pwned'))

    const scriptPath = path.join(tmpDir, 'api-studio.test.mjs')
    fs.writeFileSync(scriptPath, script, 'utf8')

    // Isolated allowlisted env + fixture HOME/USERPROFILE + cwd=tmpDir (never leaks real user home/env)
    const isolatedEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH || '',
      HOME: tmpDir,
      USERPROFILE: tmpDir,
      TEMP: tmpDir,
      TMP: tmpDir,
      SIGN_KEY: 'my-hmac-key',
      OAUTH_CLIENT_SECRET: 'env-client-secret'
    }
    if (process.env.SYSTEMROOT) isolatedEnv.SYSTEMROOT = process.env.SYSTEMROOT
    if (process.env.COMSPEC) isolatedEnv.COMSPEC = process.env.COMSPEC
    if (process.env.WINDIR) isolatedEnv.WINDIR = process.env.WINDIR
    if (process.env.PATHEXT) isolatedEnv.PATHEXT = process.env.PATHEXT

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--test', '--test-reporter=tap', scriptPath],
      { env: isolatedEnv, cwd: tmpDir, timeout: 15000 }
    )
    const combined = `${stdout}\n${stderr}`
    assert.ok(combined.includes('ok ') && combined.includes('Login'), combined)

    // Generated CI multipart upload must reject ../ traversal outside cwd
    const outsideSecret = path.join(os.tmpdir(), `ci-escape-${Date.now()}.txt`)
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE', 'utf8')
    try {
      const escDoc = parseHttpDocument(`### Escape Upload
POST http://127.0.0.1:${port}/upload
Content-Type: multipart/form-data; boundary=----ApiStudioFormBoundary

------ApiStudioFormBoundary
Content-Disposition: form-data; name="file"; filename="esc.txt"

< ${path.relative(tmpDir, outsideSecret).replace(/\\/g, '/')}
------ApiStudioFormBoundary--
`)
      const escScript = path.join(tmpDir, 'escape.test.mjs')
      fs.writeFileSync(escScript, generateCiTestScript(escDoc), 'utf8')
      let failed = false
      try {
        await execFileAsync(process.execPath, ['--test', '--test-reporter=tap', escScript], {
          env: isolatedEnv,
          cwd: tmpDir,
          timeout: 15000
        })
      } catch (err) {
        failed = true
        const errOut = `${(err as { stdout?: string }).stdout || ''}${(err as { stderr?: string }).stderr || ''}`
        assert.ok(errOut.includes('Upload path outside cwd'), errOut)
      }
      assert.equal(failed, true)
    } finally {
      fs.rmSync(outsideSecret, { force: true })
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    srv.closeAllConnections?.()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('supports header/cookie/status # @set captures, dynamic $base64/$env/$hmac/$randomInt helpers, HTTP proxy, and CA path containment', async () => {
  // 1. Dynamic template helpers
  const expectedHmac = crypto.createHmac('sha256', 's3cr3t').update('msg-1', 'utf8').digest('hex')
  const resolved = resolveTemplateNode(
    '{{$base64 user:pass}}|{{$env STAGE}}|{{$hmac sha256 SECRET msg-1}}|{{$randomInt 10 20}}',
    { STAGE: 'prod', SECRET: 's3cr3t' }
  )
  const parts = resolved.split('|')
  assert.equal(parts[0], Buffer.from('user:pass', 'utf8').toString('base64'))
  assert.equal(parts[1], 'prod')
  assert.equal(parts[2], expectedHmac)
  const rnd = Number(parts[3])
  assert.ok(rnd >= 10 && rnd <= 20)

  // 2. Header/Cookie/Status captures + HTTP forward proxy server
  const proxyLog: { url?: string; proxyAuth?: string; host?: string }[] = []
  const proxySrv = http.createServer((req, res) => {
    proxyLog.push({
      url: req.url,
      proxyAuth: typeof req.headers['proxy-authorization'] === 'string' ? req.headers['proxy-authorization'] : undefined,
      host: req.headers.host
    })
    res.writeHead(201, {
      'Content-Type': 'application/json',
      'X-Trace-Id': 'trace-42',
      'Set-Cookie': ['session=abc123; Path=/', 'session=xyz789; Path=/']
    })
    res.end(JSON.stringify({ ok: true, id: 55 }))
  })
  await new Promise<void>((r) => proxySrv.listen(0, '127.0.0.1', r))
  const proxyPort = (proxySrv.address() as { port: number }).port

  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-ca-'))
  try {
    const exec = await executeHttpRequest(
      {
        id: 'cap-1',
        name: 'Capture via Proxy',
        method: 'POST',
        url: 'http://upstream.example.test/v1/orders',
        headers: [{ key: 'X-Sig', value: '{{$hmac sha256 API_SEC payload}}', enabled: true }],
        body: '',
        auth: { type: 'none' },
        expects: [{ raw: 'status 201', kind: 'status', operator: '==', expected: '201' }],
        captures: [
          { varName: 'traceId', jsonPath: 'header.x-trace-id', raw: 'traceId = header.x-trace-id' },
          { varName: 'sess', jsonPath: 'cookie.session', raw: 'sess = cookie.session' },
          { varName: 'code', jsonPath: 'status', raw: 'code = status' },
          { varName: 'orderId', jsonPath: '$.id', raw: 'orderId = $.id' }
        ],
        comments: []
      },
      {
        variables: { API_SEC: 'k1' },
        timeoutMs: 3000,
        followRedirects: true,
        allowInsecureLocalhost: true,
        proxyUrl: `http://puser:ppass@127.0.0.1:${proxyPort}`
      }
    )
    assert.equal(exec.response.status, 201)
    assert.equal(proxyLog.length, 1)
    assert.equal(proxyLog[0].url, 'http://upstream.example.test/v1/orders')
    assert.equal(
      proxyLog[0].proxyAuth,
      `Basic ${Buffer.from('puser:ppass', 'utf8').toString('base64')}`
    )
    assert.equal(exec.response.capturedVars?.traceId, 'trace-42')
    assert.equal(exec.response.capturedVars?.sess, 'xyz789')
    assert.equal(exec.response.capturedVars?.code, '201')
    assert.equal(exec.response.capturedVars?.orderId, '55')

    // 3. Workspace containment blocks CA file traversal outside workspace
    const outsideFile = path.join(os.tmpdir(), `outside-ca-${Date.now()}.pem`)
    fs.writeFileSync(outsideFile, '-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n')
    try {
      const escaped = await executeHttpRequest(
        {
          id: 'ca-esc',
          name: 'CA Escape',
          method: 'GET',
          url: `http://127.0.0.1:${proxyPort}/x`,
          headers: [],
          body: '',
          auth: { type: 'none' },
          expects: [],
          comments: []
        },
        {
          variables: {},
          timeoutMs: 2000,
          followRedirects: true,
          allowInsecureLocalhost: true,
          workspaceRoot: wsDir,
          customCaPath: path.relative(wsDir, outsideFile)
        }
      )
      assert.ok(
        (escaped.response.error || '').includes('path must stay inside the active workspace')
      )
    } finally {
      fs.rmSync(outsideFile, { force: true })
    }
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true })
    await new Promise<void>((r) => proxySrv.close(() => r()))
  }
})

test('worker executes OAuth 2.0 token caching/isolation/invalidation, .http # @auth oauth2 round-trip, and hardened MCP Streamable HTTP RPCs', async () => {
  let tokenFetches = 0
  let lastSeenAuth = ''
  let lastMcpSession = ''
  let lastMcpBody = ''

  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')

      if (req.url === '/oauth/token') {
        tokenFetches += 1
        const params = new URLSearchParams(bodyStr)
        const grant = params.get('grant_type')
        const rt = params.get('refresh_token') || ''
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token:
              grant === 'refresh_token' ? `refreshed-${rt}-${tokenFetches}` : `cc-tok-${tokenFetches}`,
            token_type: 'Bearer',
            expires_in: 3600,
            ...(grant === 'refresh_token' ? { refresh_token: `rotated-${rt}-${tokenFetches}` } : {}),
            scope: params.get('scope') || 'read'
          })
        )
        return
      }

      if (req.url === '/protected') {
        lastSeenAuth = String(req.headers.authorization || '')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ auth: lastSeenAuth }))
        return
      }

      if (req.url === '/mcp-html') {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end('<html><body>Login required</body></html>')
        return
      }

      if (req.url === '/mcp') {
        lastMcpSession = String(req.headers['mcp-session-id'] || '')
        lastMcpBody = bodyStr
        const rpc = JSON.parse(bodyStr) as { id: number; method: string; params?: Record<string, unknown> }
        if (rpc.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'mcp-sess-1'
          })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { protocolVersion: '2025-03-26', serverInfo: { name: 'demo-mcp', version: '1.0' } }
            })
          )
          return
        }
        if (rpc.method === 'tools/call') {
          // Respond using multi-line Streamable HTTP text/event-stream envelope
          const pretty = JSON.stringify(
            {
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `ran ${(rpc.params as { name?: string })?.name}`
                  }
                ]
              }
            },
            null,
            2
          )
          const sse = pretty
            .split('\n')
            .map((line) => `data: ${line}`)
            .join('\n')
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Mcp-Session-Id': 'mcp-sess-1'
          })
          res.end(`event: message\n${sse}\n\n`)
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            error: { code: -32601, message: 'Method not found' }
          })
        )
        return
      }

      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  // Verify # @auth oauth2 round-trip both before AND after the request line
  const oauthDoc = parseHttpDocument(`### Protected API
# @auth oauth2 {"tokenUrl":"http://127.0.0.1:${port}/oauth/token","grantType":"client_credentials","clientId":"cid","clientSecret":"csec","scope":"api.read"}
GET http://127.0.0.1:${port}/protected

### After Request Line
GET http://127.0.0.1:${port}/protected
# @auth oauth2 {"tokenUrl":"http://127.0.0.1:${port}/oauth/token","grantType":"client_credentials","clientId":"cid2","clientSecret":"csec2"}
`)
  assert.equal(oauthDoc.requests[0].auth.type, 'oauth2')
  assert.equal(oauthDoc.requests[1].auth.type, 'oauth2')
  const reserialized = serializeHttpDocument(oauthDoc)
  assert.ok(reserialized.includes('# @auth oauth2'))
  const curlOauth = toCurlCommand(oauthDoc.requests[0], {})
  assert.ok(curlOauth.includes('Bearer <OAUTH2_ACCESS_TOKEN>'))

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-t3', branch: 'main', displayName: 't3', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // Store a secret so we can prove MCP tool arguments never expand worker secrets
    await worker.request('secret.set', { key: 'TOP_SECRET', value: 'ULTRA_PRIVATE_999' })

    // 1. Two http.send calls with same oauth2 config must cache token (only 1 token endpoint hit)
    // Also verify skipTemplate: true preserves {{$timestamp}} literally in form bodies (e.g. OAuth2 secrets)
    const rawFormRes = await executeHttpRequest(
      {
        id: 'form-skip',
        name: 'Form Skip',
        method: 'POST',
        url: `http://127.0.0.1:${port}/oauth/token`,
        headers: [],
        body: '',
        bodyKind: 'form',
        formFields: [
          { key: 'grant_type', value: 'client_credentials', kind: 'text', enabled: true },
          { key: 'client_secret', value: 'sec-{{$timestamp}}-end', kind: 'text', enabled: true }
        ],
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, skipTemplate: true, timeoutMs: 3000, followRedirects: false, allowInsecureLocalhost: true }
    )
    assert.ok(rawFormRes.resolvedBody.includes(encodeURIComponent('sec-{{$timestamp}}-end')))
    tokenFetches = 0

    const r1 = await worker.request('http.send', { request: oauthDoc.requests[0] })
    const r2 = await worker.request('http.send', { request: oauthDoc.requests[0] })
    assert.equal(r1.response.status, 200)
    assert.equal(r2.response.status, 200)
    assert.equal(lastSeenAuth, 'Bearer cc-tok-1')
    assert.equal(tokenFetches, 1)

    // 2. Two refresh_token users sharing same clientId must NOT share cached tokens
    const rtReqA = {
      ...oauthDoc.requests[0],
      auth: {
        type: 'oauth2' as const,
        tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
        grantType: 'refresh_token' as const,
        clientId: 'pub-client',
        clientSecret: '',
        refreshToken: 'userA'
      }
    }
    const rtReqB = {
      ...rtReqA,
      auth: { ...rtReqA.auth, refreshToken: 'userB' }
    }
    await worker.request('http.send', { request: rtReqA })
    assert.equal(lastSeenAuth, 'Bearer refreshed-userA-2')
    await worker.request('http.send', { request: rtReqB })
    assert.equal(lastSeenAuth, 'Bearer refreshed-userB-3')

    // 3. secret.set invalidates oauthCache
    await worker.request('secret.set', { key: 'ROTATED', value: 'v2' })
    await worker.request('http.send', { request: oauthDoc.requests[0] })
    assert.equal(tokenFetches, 4)

    // 4. auth.fetchOAuthToken never leaks raw accessToken or refreshToken across IPC
    const meta = await worker.request('auth.fetchOAuthToken', {
      tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
      grantType: 'refresh_token',
      clientId: 'cid',
      refreshToken: 'rt-1'
    })
    assert.equal(meta.ok, true)
    assert.equal(meta.tokenType, 'Bearer')
    assert.ok(typeof meta.tokenPreview === 'string' && meta.tokenPreview.includes('…'))
    assert.equal('accessToken' in meta, false)
    assert.equal('refreshToken' in meta, false)

    // 5. MCP initialize (JSON) + multi-line SSE tools/call + literal {{TOP_SECRET}} + HTML 200 error
    const initRes = await worker.request('mcp.call', {
      url: `http://127.0.0.1:${port}/mcp`,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    })
    assert.equal(initRes.ok, true)
    assert.equal(initRes.sessionId, 'mcp-sess-1')
    assert.equal((initRes.result as { serverInfo: { name: string } }).serverInfo.name, 'demo-mcp')

    const callRes = await worker.request('mcp.call', {
      url: `http://127.0.0.1:${port}/mcp`,
      method: 'tools/call',
      sessionId: initRes.sessionId,
      params: { name: 'search_docs', arguments: { q: '{{TOP_SECRET}}', sample: '{{$timestamp}} {{$guid}}' } }
    })
    assert.equal(callRes.ok, true)
    assert.equal(lastMcpSession, 'mcp-sess-1')
    assert.ok(lastMcpBody.includes('{{TOP_SECRET}}'))
    assert.ok(lastMcpBody.includes('{{$timestamp}} {{$guid}}'))
    assert.ok(!lastMcpBody.includes('ULTRA_PRIVATE_999'))
    assert.equal(
      (callRes.result as { content: { text: string }[] }).content[0].text,
      'ran search_docs'
    )

    const htmlRes = await worker.request('mcp.call', {
      url: `http://127.0.0.1:${port}/mcp-html`,
      method: 'tools/list'
    })
    assert.equal(htmlRes.ok, false)
    assert.ok((htmlRes.error?.message || '').includes('non-JSON-RPC'))

    const errRes = await worker.request('mcp.call', {
      url: `http://127.0.0.1:${port}/mcp`,
      method: 'unknown/method'
    })
    assert.equal(errRes.ok, false)
    assert.equal(errRes.error?.code, -32601)
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

// Pure-Node minimal self-signed ECDSA P-256 X.509 v3 certificate for 127.0.0.1 (zero external tools)
function generateLocalhostSelfSignedPem(): { certPem: string; keyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string

  const derLen = (n: number): Buffer => {
    if (n < 128) return Buffer.from([n])
    const bytes: number[] = []
    let x = n
    while (x > 0) {
      bytes.unshift(x & 0xff)
      x >>= 8
    }
    return Buffer.from([0x80 | bytes.length, ...bytes])
  }
  const tlv = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
  const seq = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts))
  const set = (...parts: Buffer[]) => tlv(0x31, Buffer.concat(parts))
  const oid = (nums: number[]) => {
    const out = [nums[0] * 40 + nums[1]]
    for (let i = 2; i < nums.length; i++) {
      let v = nums[i]
      const seg = [v & 0x7f]
      v >>= 7
      while (v > 0) {
        seg.unshift((v & 0x7f) | 0x80)
        v >>= 7
      }
      out.push(...seg)
    }
    return tlv(0x06, Buffer.from(out))
  }
  const intBuf = (buf: Buffer) => {
    const padded = buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf
    return tlv(0x02, padded)
  }
  const utc = (d: Date) => {
    const p = (n: number) => String(n).padStart(2, '0')
    const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
    return tlv(0x17, Buffer.from(s, 'ascii'))
  }
  const algId = seq(oid([1, 2, 840, 10045, 4, 3, 2])) // ecdsa-with-SHA256
  const name = seq(set(seq(oid([2, 5, 4, 3]), tlv(0x0c, Buffer.from('localhost', 'utf8')))))
  const now = new Date()
  const validity = seq(
    utc(new Date(now.getTime() - 3600_000)),
    utc(new Date(now.getTime() + 24 * 3600_000))
  )
  // Extensions: basicConstraints CA:TRUE + subjectAltName IP:127.0.0.1, DNS:localhost
  const basicConstraints = seq(oid([2, 5, 29, 19]), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([0xff])))))
  const sanVal = seq(tlv(0x87, Buffer.from([127, 0, 0, 1])), tlv(0x82, Buffer.from('localhost', 'ascii')))
  const sanExt = seq(oid([2, 5, 29, 17]), tlv(0x04, sanVal))
  const exts = tlv(0xa3, seq(basicConstraints, sanExt))

  const tbs = seq(
    tlv(0xa0, intBuf(Buffer.from([2]))), // v3
    intBuf(crypto.randomBytes(8)),
    algId,
    name,
    validity,
    name,
    spki,
    exts
  )
  const sig = crypto.sign('sha256', tbs, privateKey)
  const certDer = seq(tbs, algId, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])))
  const b64 = certDer.toString('base64').match(/.{1,64}/g)!.join('\n')
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    keyPem
  }
}

test('performs real TLS handshake over HTTPS CONNECT proxy with custom CA, cleans up aborted tunnels, blocks symlink writes, and handles nested templates + bracket JSONPaths', async () => {
  // 1. Nested {{...}} inside $hmac and $base64 + $hmac in Basic Auth + bracket JSONPath round-trip
  const nestedOut = resolveTemplateNode(
    '{{$base64 {{u}}:{{p}}}}|{{$hmac sha256 SEC {{msg}}}}',
    { u: 'ada', p: 'pw', SEC: 'k9', msg: 'hello' }
  )
  const [b64Part, hmacPart] = nestedOut.split('|')
  assert.equal(b64Part, Buffer.from('ada:pw', 'utf8').toString('base64'))
  assert.equal(hmacPart, crypto.createHmac('sha256', 'k9').update('hello', 'utf8').digest('hex'))

  // Extra instruction redaction in buildAgentBrief
  const brief = buildAgentBrief(
    'debug',
    {
      id: 'b1',
      name: 'Fail',
      method: 'GET',
      url: 'https://api.test/x',
      resolvedUrl: 'https://api.test/x',
      requestHeaders: {},
      requestBody: '',
      envName: 'dev',
      response: {
        ok: false,
        status: 500,
        statusText: 'ERR',
        url: 'https://api.test/x',
        method: 'GET',
        headers: {},
        body: '{}',
        bodyTruncated: false,
        contentType: 'application/json',
        sizeBytes: 2,
        timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 1 },
        redirects: [],
        assertions: [],
        timestamp: 1
      }
    },
    'Check https://api.test/x?api_key=LEAK_ME with Bearer TOK_LEAK_99'
  )
  assert.ok(!brief.includes('LEAK_ME') && !brief.includes('TOK_LEAK_99'))

  // 2. Real HTTPS server behind a real HTTP CONNECT proxy
  const { certPem, keyPem } = generateLocalhostSelfSignedPem()
  let seenAuthHeader = ''
  const httpsSrv = https.createServer({ cert: certPem, key: keyPem }, (req, res) => {
    seenAuthHeader = String(req.headers.authorization || '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ 'first-name': 'Ada', 'user name': 'Ada L', 'a.b': 9 }))
  })
  await new Promise<void>((r) => httpsSrv.listen(0, '127.0.0.1', r))
  const httpsPort = (httpsSrv.address() as { port: number }).port

  let connectCalls = 0
  let holdConnect = false
  const openSockets = new Set<{ destroy(): void }>()
  const proxySrv = http.createServer((_req, res) => {
    res.writeHead(405)
    res.end()
  })
  proxySrv.on('connect', (req, clientSocket, head) => {
    connectCalls += 1
    openSockets.add(clientSocket)
    clientSocket.on('close', () => openSockets.delete(clientSocket))
    if (holdConnect) return // intentionally hang to test abort cleanup
    const [host, portStr] = (req.url || '').split(':')
    const upstream = net.connect(Number(portStr), host, () => {
      openSockets.add(upstream)
      upstream.on('close', () => openSockets.delete(upstream))
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    openSockets.add(upstream)
    upstream.on('close', () => openSockets.delete(upstream))
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  await new Promise<void>((r) => proxySrv.listen(0, '127.0.0.1', r))
  const proxyPort = (proxySrv.address() as { port: number }).port

  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-tls-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-out-'))
  try {
    fs.writeFileSync(path.join(wsDir, 'ca.pem'), certPem, 'utf8')

    // Feed extractJsonPaths bracket paths directly into # @expect & # @set
    const sampleJson = JSON.stringify({ 'first-name': 'Ada', 'user name': 'Ada L', 'a.b': 9 })
    const leaves = extractJsonPaths(sampleJson)
    const firstLeaf = leaves.find((l) => l.displayValue === 'Ada')!
    const spaceLeaf = leaves.find((l) => l.displayValue === 'Ada L')!
    const dotLeaf = leaves.find((l) => l.displayValue === '9')!
    const parsedDoc = parseHttpDocument(`### HTTPS via Proxy
# @expect status 200
# @expect json ${firstLeaf.path} == Ada
# @expect json ${spaceLeaf.path} == "Ada L"
# @expect json ${dotLeaf.path} == 9
# @set fn = ${firstLeaf.path}
# @set un = ${spaceLeaf.path}
GET https://127.0.0.1:${httpsPort}/secret
Authorization: Basic user:{{$hmac sha256 SEC ok}}
`)

    // 2a. Valid custom CA over CONNECT proxy succeeds with REAL TLS + Basic $hmac + bracket assertions
    const okRes = await executeHttpRequest(parsedDoc.requests[0], {
      variables: { SEC: 'k1' },
      timeoutMs: 5000,
      followRedirects: true,
      allowInsecureLocalhost: false,
      workspaceRoot: wsDir,
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      customCaPath: 'ca.pem'
    })
    assert.equal(okRes.response.status, 200, okRes.response.error || 'expected 200')
    assert.equal(connectCalls, 1)
    assert.ok(okRes.response.assertions.every((a) => a.passed), JSON.stringify(okRes.response.assertions))
    assert.equal(okRes.response.capturedVars?.fn, 'Ada')
    assert.equal(okRes.response.capturedVars?.un, 'Ada L')
    const expectedBasic = Buffer.from(
      `user:${crypto.createHmac('sha256', 'k1').update('ok', 'utf8').digest('hex')}`,
      'utf8'
    ).toString('base64')
    assert.equal(seenAuthHeader, `Basic ${expectedBasic}`)

    // 2b. Without custom CA and allowInsecureLocalhost=false, TLS verification MUST fail (proves real TLS)
    const untrusted = await executeHttpRequest(parsedDoc.requests[0], {
      variables: { SEC: 'k1' },
      timeoutMs: 5000,
      followRedirects: true,
      allowInsecureLocalhost: false,
      proxyUrl: `http://127.0.0.1:${proxyPort}`
    })
    assert.equal(untrusted.response.status, 0)
    assert.ok((untrusted.response.error || '').length > 0)

    // 2c. Aborting during a hanging CONNECT tunnel fails cleanly without hanging
    holdConnect = true
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 60)
    const aborted = await executeHttpRequest(parsedDoc.requests[0], {
      variables: { SEC: 'k1' },
      timeoutMs: 5000,
      followRedirects: true,
      allowInsecureLocalhost: false,
      workspaceRoot: wsDir,
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      customCaPath: 'ca.pem',
      signal: ac.signal
    })
    assert.equal(aborted.response.status, 0)
    assert.ok(/cancel/i.test(aborted.response.error || ''))

    // 3. safeWriteWorkspaceFile blocks symlink/junction segments pointing outside workspace
    const linkDir = path.join(wsDir, 'linked-out')
    fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    assert.throws(
      () => safeWriteWorkspaceFile(wsDir, 'linked-out/escape.mjs', 'export {}', true),
      /symlink|workspace/i
    )
    assert.equal(fs.existsSync(path.join(outsideDir, 'escape.mjs')), false)
  } finally {
    for (const s of openSockets) s.destroy()
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
    httpsSrv.closeAllConnections?.()
    proxySrv.closeAllConnections?.()
    await new Promise<void>((r) => httpsSrv.close(() => r()))
    await new Promise<void>((r) => proxySrv.close(() => r()))
  }
})

test('imports HAR 1.2 (filtering static assets & cookies) and Insomnia v4 collections cleanly', () => {
  const harJson = JSON.stringify({
    log: {
      version: '1.2',
      entries: [
        {
          _resourceType: 'image',
          request: { method: 'GET', url: 'https://app.test/logo.png', headers: [] },
          response: { content: { mimeType: 'image/png' } }
        },
        {
          request: { method: 'OPTIONS', url: 'https://api.test/v1/orders', headers: [] },
          response: { content: { mimeType: 'text/plain' } }
        },
        {
          _resourceType: 'fetch',
          request: {
            method: 'GET',
            url: 'https://api.test/v1/orders',
            headers: [
              { name: ':method', value: 'GET' },
              { name: 'Cookie', value: 'sid=SECRET_COOKIE' },
              { name: 'sec-fetch-mode', value: 'cors' },
              { name: 'Authorization', value: 'Bearer RAW_BROWSER_JWT' },
              { name: 'Accept', value: 'application/json' }
            ]
          },
          response: { content: { mimeType: 'application/json' } }
        },
        {
          _resourceType: 'xhr',
          request: {
            method: 'POST',
            url: 'https://api.test/v1/orders',
            headers: [{ name: 'Content-Type', value: 'application/json' }],
            postData: { mimeType: 'application/json', text: '{"sku":"A1"}' }
          },
          response: { content: { mimeType: 'application/json' } }
        }
      ]
    }
  })

  const harDoc = importHarArchive(harJson)
  assert.equal(harDoc.requests.length, 2)
  assert.equal(harDoc.variables[0]?.key, 'baseUrl')
  assert.equal(harDoc.variables[0]?.value, 'https://api.test')
  assert.equal(harDoc.requests[0].url, '{{baseUrl}}/v1/orders')
  assert.deepEqual(harDoc.requests[0].auth, { type: 'bearer', token: '{{API_TOKEN}}' })
  assert.ok(!harDoc.requests[0].headers.some((h) => /cookie|sec-fetch|:method/i.test(h.key)))
  assert.ok(harDoc.requests[1].body.includes('"sku": "A1"'))

  const insomniaJson = JSON.stringify({
    _type: 'export',
    __export_format: 4,
    resources: [
      { _id: 'env_1', _type: 'environment', data: { baseUrl: 'https://ins.test', apiKey: '{{KEY}}' } },
      { _id: 'fld_1', _type: 'request_group', name: 'Billing' },
      {
        _id: 'req_1',
        _type: 'request',
        parentId: 'fld_1',
        name: 'Create Invoice',
        method: 'POST',
        url: '{{ _.baseUrl }}/invoices',
        parameters: [{ name: 'dry', value: 'true' }],
        headers: [{ name: 'X-Trace', value: '1' }],
        authentication: { type: 'apikey', addTo: 'header', key: 'X-Api-Key', value: '{{ _.apiKey }}' },
        body: { mimeType: 'application/json', text: '{"amount":42}' }
      }
    ]
  })
  const insDoc = importInsomniaExport(insomniaJson)
  assert.equal(insDoc.variables.length, 2)
  assert.equal(insDoc.requests.length, 1)
  assert.equal(insDoc.requests[0].name, 'Billing / Create Invoice')
  assert.equal(insDoc.requests[0].url, '{{baseUrl}}/invoices?dry=true')
  assert.deepEqual(insDoc.requests[0].auth, {
    type: 'apikey',
    in: 'header',
    key: 'X-Api-Key',
    value: '{{apiKey}}'
  })

  // Hardening: HAR scrubs non-Bearer Auth, Proxy-Authorization, X-Api-Key/X-CSRF-Token,
  // sensitive query params, keeps sibling origins intact, normalizes uppercase/default-port origin,
  // strips CR/LF, tolerates null array entries, and bounds huge postData bodies.
  const hostileHar = JSON.stringify({
    log: {
      entries: [
        null,
        {
          _resourceType: 'fetch',
          request: {
            method: 'POST',
            url: 'https://API.TEST:443/v1/items?api_key=RAW_Q_SECRET&page=2',
            headers: [
              null,
              { name: 'Authorization', value: 'Token ghp_RAW_TOKEN' },
              { name: 'Proxy-Authorization', value: 'Basic RAW_PROXY_CREDS' },
              { name: 'X-Api-Key', value: 'RAW_API_KEY_99' },
              { name: 'X-CSRF-Token', value: 'RAW_CSRF_99' },
              { name: 'X-Custom', value: 'ok\r\nInjected: bad' }
            ],
            postData: { mimeType: 'text/plain', text: 'A'.repeat(250_000) }
          },
          response: { content: { mimeType: 'application/json' } }
        },
        {
          _resourceType: 'fetch',
          request: {
            method: 'GET',
            url: 'https://api.test/v1/orders',
            headers: []
          },
          response: { content: { mimeType: 'application/json' } }
        },
        {
          _resourceType: 'fetch',
          request: {
            method: 'GET',
            url: 'https://api.test.evil.net/v1/leak',
            headers: []
          },
          response: { content: { mimeType: 'application/json' } }
        }
      ]
    }
  })
  const hostileHarDoc = importHarArchive(hostileHar)
  assert.equal(hostileHarDoc.requests.length, 3)
  assert.equal(hostileHarDoc.requests[0].url, '{{baseUrl}}/v1/items?api_key={{PARAM_API_KEY}}&page=2')
  assert.equal(hostileHarDoc.requests[2].url, 'https://api.test.evil.net/v1/leak')
  const hMap = new Map(hostileHarDoc.requests[0].headers.map((h) => [h.key.toLowerCase(), h.value]))
  assert.equal(hMap.get('authorization'), 'Token {{API_TOKEN}}')
  assert.equal(hMap.get('proxy-authorization'), 'Basic {{API_TOKEN}}')
  assert.equal(hMap.get('x-api-key'), '{{HEADER_X_API_KEY}}')
  assert.equal(hMap.get('x-csrf-token'), '{{HEADER_X_CSRF_TOKEN}}')
  assert.equal(hMap.get('x-custom'), 'ok Injected: bad')
  const serializedHar = serializeHttpDocument(hostileHarDoc)
  for (const secret of ['RAW_Q_SECRET', 'ghp_RAW_TOKEN', 'RAW_PROXY_CREDS', 'RAW_API_KEY_99', 'RAW_CSRF_99']) {
    assert.ok(!serializedHar.includes(secret), `HAR import leaked ${secret}`)
  }
  assert.ok(hostileHarDoc.requests[0].body.length <= 200_100)

  // Hardening: Insomnia preserves #fragment when appending query params, strips OS paths from multipart
  // file names, strips CR/LF from env/header values, and tolerates null items.
  const hostileInsomnia = JSON.stringify({
    _type: 'export',
    __export_format: 4,
    resources: [
      null,
      { _id: 'env_1', _type: 'environment', data: { baseUrl: 'https://ins.test\r\n@evil = 1' } },
      {
        _id: 'req_2',
        _type: 'request',
        name: 'Upload\nDoc',
        method: 'POST',
        url: '{{ _.baseUrl }}/upload#sec',
        parameters: [null, { name: 'mode', value: 'fast' }],
        headers: [null, { name: 'X-Note', value: 'line1\r\nline2' }],
        body: {
          mimeType: 'multipart/form-data',
          params: [
            null,
            { name: 'doc', type: 'file', fileName: 'C:\\Users\\alice\\secrets\\report.pdf' }
          ]
        }
      }
    ]
  })
  const hostileInsDoc = importInsomniaExport(hostileInsomnia)
  assert.equal(hostileInsDoc.variables[0]?.value, 'https://ins.test @evil = 1')
  assert.equal(hostileInsDoc.requests[0].name, 'Upload Doc')
  assert.equal(hostileInsDoc.requests[0].url, '{{baseUrl}}/upload?mode=fast#sec')
  assert.equal(hostileInsDoc.requests[0].headers[0]?.value, 'line1 line2')
  assert.equal(hostileInsDoc.requests[0].bodyKind, 'multipart')
  assert.equal(hostileInsDoc.requests[0].formFields?.[0]?.value, './report.pdf')
})

test('supports # @sleep and # @retry flow directives with backoff, abort cancellation, and CI export parity', async () => {
  let hits = 0
  const srv = http.createServer((_req, res) => {
    hits += 1
    if (hits < 3) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end('{"ok":false}')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"ok":true}')
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  try {
    const src = `### Flaky Endpoint
# @sleep 40ms
# @retry 3 50ms
# @expect status 200
GET http://127.0.0.1:${port}/flaky
`
    const doc = parseHttpDocument(src)
    assert.equal(doc.requests[0].sleepMs, 40)
    assert.equal(doc.requests[0].retryCount, 3)
    assert.equal(doc.requests[0].retryDelayMs, 50)
    const rt = serializeHttpDocument(doc)
    assert.ok(rt.includes('# @sleep 40ms'))
    assert.ok(rt.includes('# @retry 3 50ms'))

    const t0 = Date.now()
    const res = await executeHttpRequest(doc.requests[0], {
      variables: {},
      timeoutMs: 5000,
      followRedirects: false,
      allowInsecureLocalhost: true
    })
    assert.equal(res.response.status, 200)
    assert.equal(res.response.attempts, 3)
    assert.ok(Date.now() - t0 >= 30)

    // Abort during # @sleep 5000ms must cancel promptly
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 50)
    const cancelStart = Date.now()
    const cancelled = await executeHttpRequest(
      { ...doc.requests[0], sleepMs: 5000 },
      { variables: {}, timeoutMs: 5000, followRedirects: false, allowInsecureLocalhost: true, signal: ac.signal }
    )
    assert.equal(cancelled.response.status, 0)
    assert.ok(/cancel/i.test(cancelled.response.error || ''))
    assert.ok(Date.now() - cancelStart < 1000)

    // CI export preserves sleep & retry and succeeds on flaky server — including WITHOUT # @expect status
    const noExpectDoc = parseHttpDocument(`### Flaky No Expect\n# @retry 3 30ms\nGET http://127.0.0.1:${port}/flaky\n`)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-retry-ci-'))
    try {
      const isoEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH || '',
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        TEMP: tmpDir,
        TMP: tmpDir
      }
      if (process.env.SYSTEMROOT) isoEnv.SYSTEMROOT = process.env.SYSTEMROOT
      if (process.env.COMSPEC) isoEnv.COMSPEC = process.env.COMSPEC

      hits = 0
      const sp = path.join(tmpDir, 'retry.test.mjs')
      fs.writeFileSync(sp, generateCiTestScript(doc), 'utf8')
      const { stdout } = await execFileAsync(process.execPath, ['--test', '--test-reporter=tap', sp], {
        env: isoEnv,
        cwd: tmpDir,
        timeout: 15000
      })
      assert.ok(stdout.includes('ok ') && hits === 3)

      hits = 0
      const spNoExp = path.join(tmpDir, 'retry-no-expect.test.mjs')
      fs.writeFileSync(spNoExp, generateCiTestScript(noExpectDoc), 'utf8')
      const { stdout: stdout2 } = await execFileAsync(
        process.execPath,
        ['--test', '--test-reporter=tap', spNoExp],
        { env: isoEnv, cwd: tmpDir, timeout: 15000 }
      )
      assert.ok(stdout2.includes('ok ') && hits === 3)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }

    // Worker RPC http.send preserves sleepMs/retryCount/retryDelayMs while http.benchmark zeroes them
    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-flow', branch: 'main', displayName: 'flow', terminals: [] },
        'workspace.list': { workspaces: [], truncated: false },
        'secrets.protection': { status: 'os-keyring' },
        'statusBar.update': { ok: true }
      },
      settings: { defaultTimeoutMs: 5000, followRedirects: false, allowInsecureLocalhost: true }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      hits = 0
      const rpcRes = await worker.request('http.send', { request: doc.requests[0] })
      assert.equal(rpcRes.response.status, 200)
      assert.equal(rpcRes.response.attempts, 3)

      const b0 = Date.now()
      const benchRes = await worker.request('http.benchmark', {
        request: { ...doc.requests[0], sleepMs: 10_000, retryCount: 5, retryDelayMs: 5000 },
        count: 2,
        concurrency: 1
      })
      assert.equal(benchRes.totalRequests, 2)
      assert.ok(Date.now() - b0 < 2000, 'http.benchmark must not sleep or retry')
    } finally {
      await worker.deactivate()
    }
  } finally {
    srv.closeAllConnections?.()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('executes OAuth 2.0 Authorization Code + PKCE end-to-end with state verification, S256 verifier check, and cached token reuse', async () => {
  let expectedChallenge = ''
  let lastSeenAuth = ''
  let tokenHits = 0

  const oauthSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      if (req.url === '/oauth/token') {
        tokenHits += 1
        const p = new URLSearchParams(bodyStr)
        assert.equal(p.get('grant_type'), 'authorization_code')
        assert.equal(p.get('code'), 'good-auth-code')
        const verifier = p.get('code_verifier') || ''
        const computed = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url')
        assert.equal(computed, expectedChallenge)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: 'pkce-live-access-token',
            refresh_token: 'pkce-live-refresh-token',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'openid profile'
          })
        )
        return
      }
      if (req.url === '/me') {
        lastSeenAuth = String(req.headers.authorization || '')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => oauthSrv.listen(0, '127.0.0.1', r))
  const port = (oauthSrv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-pkce', branch: 'main', displayName: 'pkce', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Rejects unsafe protocols and non-loopback redirect URI
    await assert.rejects(
      () =>
        worker.request('auth.startOAuthPkce', {
          authUrl: 'javascript:alert(1)',
          tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
          clientId: 'cli'
        }),
      /protocol/i
    )
    await assert.rejects(
      () =>
        worker.request('auth.startOAuthPkce', {
          authUrl: `http://127.0.0.1:${port}/authorize`,
          tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
          clientId: 'cli',
          redirectUri: 'https://evil.example/cb'
        }),
      /127\.0\.0\.1|localhost/i
    )

    // 2. Tampered state must be rejected with HTTP 400
    const badStart = await worker.request('auth.startOAuthPkce', {
      authUrl: `http://127.0.0.1:${port}/authorize`,
      tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
      clientId: 'cli'
    })
    const [badCb] = await Promise.all([
      fetch(`${badStart.callbackUrl}?code=good-auth-code&state=WRONG_STATE`),
      assert.rejects(
        () => worker.request('auth.awaitOAuthPkce', { sessionId: badStart.sessionId }),
        /state mismatch/i
      )
    ])
    assert.equal(badCb.status, 400)

    // 3. Full happy path: valid state + S256 verifier exchange + masked return + cached http.send
    const started = await worker.request('auth.startOAuthPkce', {
      authUrl: `http://127.0.0.1:${port}/authorize`,
      tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
      clientId: 'spa-client',
      scope: 'openid profile'
    })
    const authParsed = new URL(started.authorizeUrl)
    assert.equal(authParsed.searchParams.get('code_challenge_method'), 'S256')
    expectedChallenge = authParsed.searchParams.get('code_challenge') || ''
    const validState = authParsed.searchParams.get('state') || ''

    const awaitPromise = worker.request('auth.awaitOAuthPkce', { sessionId: started.sessionId })
    const cbRes = await fetch(
      `${started.callbackUrl}?code=good-auth-code&state=${encodeURIComponent(validState)}`
    )
    assert.equal(cbRes.status, 200)
    assert.ok((cbRes.headers.get('content-type') || '').includes('text/plain'))

    const tokMeta = await awaitPromise
    assert.equal(tokMeta.ok, true)
    assert.equal(tokMeta.scope, 'openid profile')
    assert.equal('accessToken' in tokMeta, false)
    assert.equal('refreshToken' in tokMeta, false)
    assert.equal(tokenHits, 1)

    // Subsequent http.send uses cached PKCE token without re-fetching
    const apiRes = await worker.request('http.send', {
      request: {
        id: 'pkce-api',
        name: 'Me',
        method: 'GET',
        url: `http://127.0.0.1:${port}/me`,
        headers: [],
        body: '',
        auth: {
          type: 'oauth2',
          authUrl: `http://127.0.0.1:${port}/authorize`,
          tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
          grantType: 'authorization_code',
          clientId: 'spa-client',
          clientSecret: '',
          scope: 'openid profile'
        },
        expects: [],
        comments: []
      }
    })
    assert.equal(apiRes.response.status, 200)
    assert.equal(lastSeenAuth, 'Bearer pkce-live-access-token')
    assert.equal(tokenHits, 1)

    // 4. Malformed callback request-target returns HTTP 400 without crashing callback listener
    const malStart = await worker.request('auth.startOAuthPkce', {
      authUrl: `http://127.0.0.1:${port}/authorize`,
      tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
      clientId: 'mal-client'
    })
    const malPort = Number(new URL(malStart.callbackUrl).port)
    const rawResp = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(malPort, '127.0.0.1', () => {
        sock.write('GET http://[bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
      })
      let data = ''
      sock.setEncoding('utf8')
      sock.on('data', (c) => {
        data += c
      })
      sock.on('end', () => resolve(data))
      sock.on('error', reject)
    })
    assert.ok(rawResp.startsWith('HTTP/1.1 400'), `expected HTTP 400, got: ${rawResp.slice(0, 60)}`)
  } finally {
    await worker.deactivate()
    oauthSrv.closeAllConnections?.()
    await new Promise<void>((r) => oauthSrv.close(() => r()))
  }

  // 5. Cancelling (via worker.deactivate) during a slow post-callback token exchange aborts POST promptly
  let slowTokenReceived!: () => void
  const slowTokenArrived = new Promise<void>((r) => {
    slowTokenReceived = r
  })
  const slowTimers: ReturnType<typeof setTimeout>[] = []
  const slowOAuthSrv = http.createServer((req, res) => {
    if (req.url === '/slow-token') {
      slowTokenReceived()
      const t = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: 'late-token', expires_in: 60 }))
        }
      }, 15_000)
      slowTimers.push(t)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => slowOAuthSrv.listen(0, '127.0.0.1', r))
  const slowPort = (slowOAuthSrv.address() as { port: number }).port
  const slowHost = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-pkce2', branch: 'main', displayName: 'pkce2', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 15_000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const slowWorker = await mountWorker(workerModule, { host: slowHost })
  try {
    const started = await slowWorker.request('auth.startOAuthPkce', {
      authUrl: `http://127.0.0.1:${slowPort}/authorize`,
      tokenUrl: `http://127.0.0.1:${slowPort}/slow-token`,
      clientId: 'slow-client'
    })
    const st = new URL(started.authorizeUrl).searchParams.get('state') || ''
    const awaitP = slowWorker.request('auth.awaitOAuthPkce', { sessionId: started.sessionId })
    awaitP.catch(() => undefined)
    const cbRes = await fetch(`${started.callbackUrl}?code=slow-code&state=${encodeURIComponent(st)}`)
    assert.equal(cbRes.status, 200)
    await slowTokenArrived
    const tCancel = Date.now()
    await slowWorker.deactivate()
    await assert.rejects(() => awaitP, /cancel/i)
    assert.ok(Date.now() - tCancel < 2000, 'Slow PKCE token POST must abort promptly on cancel')
  } finally {
    for (const t of slowTimers) clearTimeout(t)
    slowOAuthSrv.closeAllConnections?.()
    await new Promise<void>((r) => slowOAuthSrv.close(() => r()))
  }
})

test('encodes/decodes Protobuf schemas and executes live HTTP/2 unary gRPC calls (plain, gzip, and error trailers)', async () => {
  // 1. Protobuf schema parser + binary wire codec round-trip
  const richProto = `syntax = "proto3";
package acme.v1;

enum Role {
  GUEST = 0;
  ADMIN = 2;
}

message Meta {
  string region = 1;
  sint32 delta = 2;
}

message Complex {
  string name = 1;
  int64 big = 2;
  bool active = 3;
  double score = 4;
  Role role = 5;
  Meta meta = 6;
  repeated string tags = 7;
  map<string, int32> counts = 8;
  map<bool, string> flags = 9;
  repeated fixed64 bigIds = 10;
}
`
  const richSchema = parseProtoSchema(richProto)
  const sample = buildSampleProtoPayload(richSchema, 'Complex')
  assert.equal(typeof sample.name, 'string')
  const orig = {
    name: 'Ada',
    big: 900719925474000,
    active: true,
    score: 98.5,
    role: 'ADMIN',
    meta: { region: 'eu', delta: -42 },
    tags: ['alpha', 'beta'],
    counts: { a: 1, b: 7 },
    flags: { false: 'no', true: 'yes' },
    bigIds: ['9223372036854775807']
  }
  const wire = encodeProtoMessage(richSchema, 'Complex', orig)
  const decoded = decodeProtoMessage(richSchema, 'Complex', wire)
  assert.deepEqual(decoded, orig)

  // Protobuf wire hardening: omitted proto3 map value defaults to 0 (not ""), __proto__ map key
  // does not pollute prototype, packed fixed64 preserves >MAX_SAFE_INTEGER and rejects truncated
  // tails, and invalid fieldNumber 0 throws.
  // Field 8 (counts: map<string,int32>) entry with only key "zero" (tag 0x0a len 4 "zero"), no value field 2
  const omittedMapValWire = new Uint8Array([0x42, 0x06, 0x0a, 0x04, 0x7a, 0x65, 0x72, 0x6f])
  const decOmitted = decodeProtoMessage(richSchema, 'Complex', omittedMapValWire)
  assert.deepEqual(decOmitted.counts, { zero: 0 })

  // Field 8 entry with key "__proto__" and value 42
  const protoKeyBytes = Buffer.from('__proto__', 'utf8')
  const entryBuf = Buffer.concat([
    Buffer.from([0x0a, protoKeyBytes.length]),
    protoKeyBytes,
    Buffer.from([0x10, 42])
  ])
  const protoMapWire = Uint8Array.from([0x42, entryBuf.length, ...entryBuf])
  const decProtoKey = decodeProtoMessage(richSchema, 'Complex', protoMapWire)
  const countsObj = decProtoKey.counts as Record<string, unknown>
  assert.equal(Object.getPrototypeOf(countsObj), Object.prototype)
  assert.equal(Object.prototype.hasOwnProperty.call(countsObj, '__proto__'), true)
  assert.equal(countsObj['__proto__'], 42)

  // Packed fixed64 field 10 (tag (10<<3)|2 = 0x52) with 9223372036854775807n (0x7fffffffffffffff LE)
  const packedF64 = Buffer.alloc(10)
  packedF64[0] = 0x52
  packedF64[1] = 8
  packedF64.writeBigUInt64LE(9223372036854775807n, 2)
  const decPacked = decodeProtoMessage(richSchema, 'Complex', new Uint8Array(packedF64))
  assert.deepEqual(decPacked.bigIds, ['9223372036854775807'])

  // Truncated packed fixed64 (5 bytes instead of multiple of 8) must throw
  assert.throws(
    () => decodeProtoMessage(richSchema, 'Complex', new Uint8Array([0x52, 5, 1, 2, 3, 4, 5])),
    /truncated/i
  )
  // Field number 0 on wire must throw
  assert.throws(
    () => decodeProtoMessage(richSchema, 'Complex', new Uint8Array([0x00, 0x01])),
    /field number/i
  )

  // 2. Real HTTP/2 gRPC server testing unary OK, gzipped reply + immediate GOAWAY(0), UNAUTHENTICATED,
  //    RST_STREAM abort before headers, truncated LPM frame, and unsupported compression flag
  const sampleSchema = parseProtoSchema(SAMPLE_GRPC_PROTO)
  let seenAuth = ''
  let mode: 'ok' | 'gzip-goaway' | 'auth-err' | 'rst-cancel' | 'truncated-lpm' | 'bad-comp' = 'ok'

  const h2Srv = http2.createServer()
  h2Srv.on('stream', (stream, headers) => {
    seenAuth = String(headers.authorization || '')
    const pathHdr = String(headers[':path'] || '')
    const bufs: Buffer[] = []
    stream.on('data', (c: Buffer) => bufs.push(c))
    stream.on('end', () => {
      if (mode === 'rst-cancel') {
        stream.close(http2.constants.NGHTTP2_CANCEL)
        return
      }
      if (mode === 'truncated-lpm') {
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true }
        )
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }))
        // Declares 999 bytes but sends 0 payload bytes
        const badFrame = Buffer.from([0, 0, 0, 3, 231])
        stream.end(badFrame)
        return
      }
      if (mode === 'bad-comp') {
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true }
        )
        stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }))
        stream.end(Buffer.from([2, 0, 0, 0, 0]))
        return
      }
      if (mode === 'auth-err') {
        stream.respond(
          {
            ':status': 200,
            'content-type': 'application/grpc',
            'grpc-status': '16',
            'grpc-message': 'bad%20token'
          },
          { endStream: true }
        )
        return
      }
      assert.equal(pathHdr, '/greeter.v1.Greeter/SayHello')
      const raw = Buffer.concat(bufs)
      const msgLen = raw.readUInt32BE(1)
      const reqObj = decodeProtoMessage(
        sampleSchema,
        'HelloRequest',
        new Uint8Array(raw.subarray(5, 5 + msgLen))
      )
      const replyBytes = encodeProtoMessage(sampleSchema, 'HelloReply', {
        message: `Hello ${reqObj.name} x${reqObj.count} [${((reqObj.tags as string[]) || []).join(',')}]`,
        ok: true
      })
      const useGzip = mode === 'gzip-goaway'
      const payloadBuf = useGzip ? zlib.gzipSync(Buffer.from(replyBytes)) : Buffer.from(replyBytes)
      const frame = Buffer.allocUnsafe(5 + payloadBuf.byteLength)
      frame.writeUInt8(useGzip ? 1 : 0, 0)
      frame.writeUInt32BE(payloadBuf.byteLength, 1)
      payloadBuf.copy(frame, 5)

      stream.respond(
        { ':status': 200, 'content-type': 'application/grpc' },
        { waitForTrailers: true }
      )
      stream.on('wantTrailers', () => {
        stream.sendTrailers({ 'grpc-status': '0', 'x-rpc-server': 'test-h2' })
        if (useGzip) {
          stream.session?.close()
        }
      })
      stream.end(frame)
    })
  })
  await new Promise<void>((r) => h2Srv.listen(0, '127.0.0.1', r))
  const port = (h2Srv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-grpc', branch: 'main', displayName: 'grpc', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    await worker.request('secret.set', { key: 'GRPC_TOK', value: 'tok-999' })

    const r1 = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${port}`,
      protoText: SAMPLE_GRPC_PROTO,
      serviceName: 'greeter.v1.Greeter',
      methodName: 'SayHello',
      payloadJson: JSON.stringify({ name: 'Orca', count: 3, tags: ['fast', 'native'] }),
      metadata: { authorization: 'Bearer {{GRPC_TOK}}' }
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.grpcStatus, 0)
    assert.equal(r1.grpcStatusName, 'OK')
    assert.equal(seenAuth, 'Bearer tok-999')
    assert.deepEqual(r1.responseJson, { message: 'Hello Orca x3 [fast,native]', ok: true })
    assert.equal(r1.trailers['x-rpc-server'], 'test-h2')

    mode = 'gzip-goaway'
    const r2 = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${port}`,
      protoText: SAMPLE_GRPC_PROTO,
      serviceName: 'greeter.v1.Greeter',
      methodName: 'SayHello',
      payloadJson: JSON.stringify({ name: 'Gzip', count: 1, tags: [] })
    })
    assert.equal(r2.ok, true)
    assert.deepEqual(r2.responseJson, { message: 'Hello Gzip x1 []', ok: true })

    mode = 'auth-err'
    const r3 = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${port}`,
      protoText: SAMPLE_GRPC_PROTO,
      serviceName: 'greeter.v1.Greeter',
      methodName: 'SayHello',
      payloadJson: '{}'
    })
    assert.equal(r3.ok, false)
    assert.equal(r3.grpcStatus, 16)
    assert.equal(r3.grpcStatusName, 'UNAUTHENTICATED')
    assert.equal(r3.grpcMessage, 'bad token')

    mode = 'rst-cancel'
    const r4 = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${port}`,
      protoText: SAMPLE_GRPC_PROTO,
      serviceName: 'greeter.v1.Greeter',
      methodName: 'SayHello',
      payloadJson: '{}'
    })
    assert.equal(r4.ok, false)
    assert.notEqual(r4.grpcStatus, 0)

    mode = 'truncated-lpm'
    const r5 = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${port}`,
      protoText: SAMPLE_GRPC_PROTO,
      serviceName: 'greeter.v1.Greeter',
      methodName: 'SayHello',
      payloadJson: '{}'
    })
    assert.equal(r5.ok, false)
    assert.equal(r5.grpcStatus, 13)
    assert.ok(/truncated/i.test(r5.error || ''))

    mode = 'bad-comp'
    const r6 = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${port}`,
      protoText: SAMPLE_GRPC_PROTO,
      serviceName: 'greeter.v1.Greeter',
      methodName: 'SayHello',
      payloadJson: '{}'
    })
    assert.equal(r6.ok, false)
    assert.equal(r6.grpcStatus, 13)
    assert.ok(/compression/i.test(r6.error || ''))
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => h2Srv.close(() => r()))
  }
})

test('executes live loopback AWS SigV4, RFC 7616 HTTP Digest (MD5/SHA-256/stale), and OAuth 1.0a with cross-origin stripping and sentWire redaction', async () => {
  // 1. Unit verification of AWS SigV4 S3 single-encode vs non-S3 double-encode, UNSIGNED-PAYLOAD, and stale header stripping
  const fixedDate = new Date('2026-01-15T12:34:56.000Z')
  const s3Signed = signAwsSigV4({
    method: 'PUT',
    url: 'https://s3.us-east-1.amazonaws.com/my-bucket/a%20b/file+1.txt?b=2&a=1',
    headers: {
      Authorization: 'Bearer STALE_SHOULD_STRIP',
      'X-Amz-Date': '19990101T000000Z',
      'X-Amz-Content-Sha256': 'stale',
      'X-Amz-Security-Token': 'stale-tok',
      'Content-Type': 'application/octet-stream'
    },
    body: Buffer.from('s3-payload'),
    date: fixedDate,
    config: {
      accessKeyId: 'AKIAEXAMPLE123',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      sessionToken: 'FwoGZXIvYXdzEBY_SESSION',
      region: 'us-east-1',
      service: 's3',
      unsignedPayload: true
    }
  })
  assert.equal(s3Signed.payloadHash, 'UNSIGNED-PAYLOAD')
  assert.equal(s3Signed.headers['X-Amz-Content-Sha256'], 'UNSIGNED-PAYLOAD')
  assert.equal(s3Signed.headers['X-Amz-Security-Token'], 'FwoGZXIvYXdzEBY_SESSION')
  assert.equal(s3Signed.headers['X-Amz-Date'], '20260115T123456Z')
  assert.ok(s3Signed.authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE123/20260115/us-east-1/s3/aws4_request'))

  // Recompute expected canonical request for S3 (single-encode) vs execute-api (double-encode + slash collapse)
  const expectedS3Canonical = [
    'PUT',
    '/my-bucket/a%20b/file%2B1.txt',
    'a=1&b=2',
    'content-type:application/octet-stream\nhost:s3.us-east-1.amazonaws.com\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:20260115T123456Z\nx-amz-security-token:FwoGZXIvYXdzEBY_SESSION\n',
    'content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token',
    'UNSIGNED-PAYLOAD'
  ].join('\n')
  const kDate = crypto.createHmac('sha256', 'AWS4wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY').update('20260115').digest()
  const kReg = crypto.createHmac('sha256', kDate).update('us-east-1').digest()
  const kSvc = crypto.createHmac('sha256', kReg).update('s3').digest()
  const kSig = crypto.createHmac('sha256', kSvc).update('aws4_request').digest()
  const expectedS3Sig = crypto
    .createHmac('sha256', kSig)
    .update(`AWS4-HMAC-SHA256\n20260115T123456Z\n20260115/us-east-1/s3/aws4_request\n${sha256Hex(expectedS3Canonical)}`)
    .digest('hex')
  assert.ok(s3Signed.authorization.endsWith(`Signature=${expectedS3Sig}`))

  const apiGwSigned = signAwsSigV4({
    method: 'GET',
    url: 'https://abc.execute-api.us-east-1.amazonaws.com/v1//a%20b/items',
    date: fixedDate,
    config: {
      accessKeyId: 'AKIAEXAMPLE123',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      service: 'execute-api'
    }
  })
  const expectedApiGwCanonical = [
    'GET',
    '/v1/a%2520b/items',
    '',
    'host:abc.execute-api.us-east-1.amazonaws.com\nx-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nx-amz-date:20260115T123456Z\n',
    'host;x-amz-content-sha256;x-amz-date',
    sha256Hex('')
  ].join('\n')
  const kSvcApi = crypto.createHmac('sha256', kReg).update('execute-api').digest()
  const kSigApi = crypto.createHmac('sha256', kSvcApi).update('aws4_request').digest()
  const expectedApiGwSig = crypto
    .createHmac('sha256', kSigApi)
    .update(`AWS4-HMAC-SHA256\n20260115T123456Z\n20260115/us-east-1/execute-api/aws4_request\n${sha256Hex(expectedApiGwCanonical)}`)
    .digest('hex')
  assert.ok(apiGwSigned.authorization.endsWith(`Signature=${expectedApiGwSig}`))

  // 2. OAuth 1.0a RFC 5849 §3.4.1.1 exact vector + independently verified HMAC-SHA1 & HMAC-SHA256
  const oauthPctEncode = (s: string): string =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  const computeIndependentOAuth1Sig = (params: {
    method: string
    url: string
    contentType?: string
    body?: string
    consumerKey: string
    consumerSecret: string
    token?: string
    tokenSecret?: string
    nonce: string
    timestamp: string
    signatureMethod: 'HMAC-SHA1' | 'HMAC-SHA256'
  }): string => {
    const parsed = new URL(params.url)
    const pairs: [string, string][] = []
    const parseFormOrQuery = (raw: string, plusAsSpace: boolean) => {
      if (!raw) return
      for (const seg of raw.split('&')) {
        if (!seg) continue
        const eq = seg.indexOf('=')
        const rawK = eq >= 0 ? seg.slice(0, eq) : seg
        const rawV = eq >= 0 ? seg.slice(eq + 1) : ''
        const dec = (x: string) => decodeURIComponent(plusAsSpace ? x.replace(/\+/g, ' ') : x)
        pairs.push([dec(rawK), dec(rawV)])
      }
    }
    parseFormOrQuery(parsed.search.replace(/^\?/, ''), false)
    if (
      params.body &&
      (params.contentType || '').toLowerCase().split(';')[0].trim() === 'application/x-www-form-urlencoded'
    ) {
      parseFormOrQuery(params.body, true)
    }
    pairs.push(
      ['oauth_consumer_key', params.consumerKey],
      ['oauth_nonce', params.nonce],
      ['oauth_signature_method', params.signatureMethod],
      ['oauth_timestamp', params.timestamp],
      ['oauth_version', '1.0']
    )
    if (params.token) pairs.push(['oauth_token', params.token])
    const encoded = pairs
      .map(([k, v]) => [oauthPctEncode(k), oauthPctEncode(v)] as [string, string])
      .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    const normParams = encoded.map(([k, v]) => `${k}=${v}`).join('&')
    const defaultPort =
      (parsed.protocol === 'http:' && parsed.port === '80') ||
      (parsed.protocol === 'https:' && parsed.port === '443')
    const hostPort = parsed.port && !defaultPort ? `${parsed.hostname.toLowerCase()}:${parsed.port}` : parsed.hostname.toLowerCase()
    const baseUrl = `${parsed.protocol.toLowerCase()}//${hostPort}${parsed.pathname || '/'}`
    const baseString = `${params.method.toUpperCase()}&${oauthPctEncode(baseUrl)}&${oauthPctEncode(normParams)}`
    const signingKey = `${oauthPctEncode(params.consumerSecret)}&${oauthPctEncode(params.tokenSecret || '')}`
    const alg = params.signatureMethod === 'HMAC-SHA256' ? 'sha256' : 'sha1'
    return oauthPctEncode(crypto.createHmac(alg, signingKey).update(baseString, 'utf8').digest('base64'))
  }

  const rfcOauth1 = signOAuth1Header({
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
  assert.ok(rfcOauth1.startsWith('OAuth '))
  assert.ok(rfcOauth1.includes('oauth_signature_method="HMAC-SHA1"'))
  assert.ok(
    rfcOauth1.includes('oauth_signature="IpqNm3Zqpg283x9lOhs8ksRcr%2BQ%3D"'),
    `Expected exact RFC 5849 §3.4.1.1 HMAC-SHA1 signature, got: ${rfcOauth1}`
  )

  const rfcOauth1Sha256 = signOAuth1Header({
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
      signatureMethod: 'HMAC-SHA256'
    }
  })
  const expectedSha256Sig = computeIndependentOAuth1Sig({
    method: 'POST',
    url: 'http://example.com/request?b5=%3D%253D&a3=a&c%40=&a2=r%20b',
    contentType: 'application/x-www-form-urlencoded',
    body: 'c2&a3=2+q',
    nonce: '9e36095838982124',
    timestamp: '137131201',
    consumerKey: '9djdj82h48djs9d2',
    consumerSecret: 'j49sk3j29djd',
    token: 'kkk9d7dh3k39sjv7',
    tokenSecret: 'dh893hdasih9',
    signatureMethod: 'HMAC-SHA256'
  })
  assert.ok(
    rfcOauth1Sha256.includes(`oauth_signature="${expectedSha256Sig}"`),
    `Expected independently computed HMAC-SHA256 signature ${expectedSha256Sig}, got: ${rfcOauth1Sha256}`
  )

  // 3. Live loopback servers: Server A (primary) & Server B (cross-origin target)
  let serverBSeenHeaders: http.IncomingHttpHeaders = {}
  let serverBDigestHits = 0
  const serverB = http.createServer((req, res) => {
    serverBSeenHeaders = { ...req.headers }
    if (req.url === '/digest-trap') {
      serverBDigestHits += 1
      res.writeHead(401, {
        'WWW-Authenticate': 'Digest realm="evil", nonce="evil-nonce", qop="auth", algorithm=SHA-256'
      })
      res.end('unauthorized')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ arrivedAt: 'B', auth: req.headers.authorization || null }))
  })
  await new Promise<void>((r) => serverB.listen(0, '127.0.0.1', r))
  const portB = (serverB.address() as { port: number }).port

  const parseAuthKv = (header: string): Record<string, string> => {
    const out: Record<string, string> = {}
    const body = header.replace(/^(Digest|OAuth)\s+/i, '')
    for (const m of body.matchAll(/([A-Za-z0-9_]+)=(?:"((?:\\.|[^"\\])*)"|([^,\s]+))/g)) {
      out[m[1]] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3]
    }
    return out
  }
  const verifyDigestResponse = (
    authHdr: string,
    method: string,
    uri: string,
    user: string,
    pass: string,
    realm: string,
    expectedNonce: string,
    alg: 'md5' | 'sha256'
  ): boolean => {
    if (!authHdr.startsWith('Digest ')) return false
    const kv = parseAuthKv(authHdr)
    if (kv.nonce !== expectedNonce || kv.username !== user || kv.realm !== realm) return false
    const h = (s: string) => crypto.createHash(alg).update(s, 'utf8').digest('hex')
    const ha1 = h(`${user}:${realm}:${pass}`)
    const ha2 = h(`${method}:${uri}`)
    const expected = h(`${ha1}:${expectedNonce}:${kv.nc}:${kv.cnonce}:${kv.qop}:${ha2}`)
    return kv.response === expected
  }

  let staleStage = 0
  let loop401Hits = 0
  const serverA = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      const auth = String(req.headers.authorization || '')

      if (req.url === '/sigv4-ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            hasAwsAuth: auth.startsWith('AWS4-HMAC-SHA256 '),
            amzDate: req.headers['x-amz-date'] || '',
            payloadHash: req.headers['x-amz-content-sha256'] || '',
            secToken: req.headers['x-amz-security-token'] || ''
          })
        )
        return
      }
      if (req.url === '/sigv4-redirect') {
        res.writeHead(302, { Location: `http://127.0.0.1:${portB}/landed` })
        res.end()
        return
      }
      if (req.url === '/digest-redirect-trap') {
        res.writeHead(302, { Location: `http://127.0.0.1:${portB}/digest-trap` })
        res.end()
        return
      }
      if (req.url === '/digest-md5') {
        if (!verifyDigestResponse(auth, 'GET', '/digest-md5', 'alice', 'digest-secret-99', 'md5-realm', 'nonce-md5-1', 'md5')) {
          res.writeHead(401, {
            'WWW-Authenticate': 'Digest realm="md5-realm", nonce="nonce-md5-1", qop="auth", algorithm=MD5, opaque="op1"'
          })
          res.end('challenge')
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ digest: 'md5-ok' }))
        return
      }
      if (req.url === '/digest-sha256') {
        if (!verifyDigestResponse(auth, 'GET', '/digest-sha256', 'alice', 'digest-secret-99', 'api, "quoted"', 'nonce-sha-1', 'sha256')) {
          res.writeHead(401, {
            'WWW-Authenticate':
              'Basic realm="ignore", Digest realm="api, \\"quoted\\"", nonce="nonce-md5-weak", qop="auth", algorithm=MD5, Digest realm="api, \\"quoted\\"", nonce="nonce-sha-1", qop="auth", algorithm=SHA-256'
          })
          res.end('challenge')
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ digest: 'sha256-ok' }))
        return
      }
      if (req.url === '/digest-stale') {
        staleStage += 1
        if (staleStage === 1) {
          res.writeHead(401, {
            'WWW-Authenticate': 'Digest realm="stale-realm", nonce="old-nonce", qop="auth", algorithm=SHA-256'
          })
          res.end('first challenge')
          return
        }
        if (staleStage === 2 && verifyDigestResponse(auth, 'GET', '/digest-stale', 'alice', 'digest-secret-99', 'stale-realm', 'old-nonce', 'sha256')) {
          res.writeHead(401, {
            'WWW-Authenticate': 'Digest realm="stale-realm", nonce="fresh-nonce", qop="auth", algorithm=SHA-256, stale=true'
          })
          res.end('stale nonce')
          return
        }
        if (verifyDigestResponse(auth, 'GET', '/digest-stale', 'alice', 'digest-secret-99', 'stale-realm', 'fresh-nonce', 'sha256')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ digest: 'stale-rotated-ok' }))
          return
        }
        res.writeHead(403)
        res.end('bad digest')
        return
      }
      if (req.url === '/digest-always-401') {
        loop401Hits += 1
        res.writeHead(401, {
          'WWW-Authenticate': `Digest realm="loop", nonce="n-${loop401Hits}", qop="auth", algorithm=SHA-256, stale=true`
        })
        res.end('forever 401')
        return
      }
      if (req.url?.startsWith('/oauth1-check')) {
        const kv = parseAuthKv(auth)
        const expectedSig = computeIndependentOAuth1Sig({
          method: req.method || 'POST',
          url: `http://127.0.0.1:${(serverA.address() as { port: number }).port}${req.url}`,
          contentType: String(req.headers['content-type'] || ''),
          body: bodyStr,
          nonce: decodeURIComponent(kv.oauth_nonce || ''),
          timestamp: decodeURIComponent(kv.oauth_timestamp || ''),
          consumerKey: 'ck-live',
          consumerSecret: 'cs-live-secret',
          token: 'tk-live',
          tokenSecret: 'ts-live-secret',
          signatureMethod: (kv.oauth_signature_method as 'HMAC-SHA1' | 'HMAC-SHA256') || 'HMAC-SHA1'
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            method: kv.oauth_signature_method,
            verified: kv.oauth_signature === expectedSig
          })
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => serverA.listen(0, '127.0.0.1', r))
  const portA = (serverA.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-auth', branch: 'main', displayName: 'auth', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 3a. AWS SigV4 live request + sentWire redaction
    const sigRes = await worker.request('http.send', {
      request: {
        id: 'aws-1',
        name: 'SigV4 Put',
        method: 'POST',
        url: `http://127.0.0.1:${portA}/sigv4-ok`,
        headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
        body: '{"hello":"aws"}',
        auth: {
          type: 'aws-sigv4',
          accessKeyId: 'AKIALIVE123',
          secretAccessKey: 'SECRET_AWS_KEY_DO_NOT_LEAK',
          sessionToken: 'SESS_AWS_TOKEN_DO_NOT_LEAK',
          region: 'us-east-1',
          service: 's3',
          unsignedPayload: true
        },
        expects: [],
        comments: []
      }
    })
    assert.equal(sigRes.response.status, 200)
    const sigBody = JSON.parse(sigRes.response.body)
    assert.equal(sigBody.hasAwsAuth, true)
    assert.equal(sigBody.payloadHash, 'UNSIGNED-PAYLOAD')
    assert.equal(sigBody.secToken, 'SESS_AWS_TOKEN_DO_NOT_LEAK')
    // sentWire redacts Authorization (preserving scheme) and X-Amz-Security-Token
    assert.equal(sigRes.response.sentWire?.headers.Authorization, 'AWS4-HMAC-SHA256 [REDACTED]')
    assert.equal(sigRes.response.sentWire?.headers['X-Amz-Security-Token'], '[REDACTED]')
    assert.ok(!JSON.stringify(sigRes.response.sentWire).includes('SESS_AWS_TOKEN_DO_NOT_LEAK'))

    // 3b. AWS SigV4 cross-origin redirect strips Authorization and all x-amz-* signing headers + records latencyMs
    serverBSeenHeaders = {}
    const redirRes = await worker.request('http.send', {
      request: {
        id: 'aws-redir',
        name: 'SigV4 Cross-Origin Redirect',
        method: 'GET',
        url: `http://127.0.0.1:${portA}/sigv4-redirect`,
        headers: [],
        body: '',
        auth: {
          type: 'aws-sigv4',
          accessKeyId: 'AKIALIVE123',
          secretAccessKey: 'SECRET_AWS_KEY_DO_NOT_LEAK',
          sessionToken: 'SESS_AWS_TOKEN_DO_NOT_LEAK',
          region: 'us-east-1',
          service: 's3'
        },
        expects: [],
        comments: []
      }
    })
    assert.equal(redirRes.response.status, 200)
    assert.equal(redirRes.response.redirects.length, 1)
    assert.equal(typeof redirRes.response.redirects[0].latencyMs, 'number')
    assert.ok((redirRes.response.redirects[0].latencyMs ?? -1) >= 0)
    assert.equal(serverBSeenHeaders.authorization, undefined)
    assert.equal(serverBSeenHeaders['x-amz-security-token'], undefined)
    assert.equal(serverBSeenHeaders['x-amz-date'], undefined)
    assert.equal(serverBSeenHeaders['x-amz-content-sha256'], undefined)

    // 3c. HTTP Digest RFC 7616 MD5, SHA-256 (multi-challenge preference + quoted comma), stale=true, loop cap, and cross-origin block
    const digMd5 = await worker.request('http.send', {
      request: {
        id: 'dig-md5',
        name: 'Digest MD5',
        method: 'GET',
        url: `http://127.0.0.1:${portA}/digest-md5`,
        headers: [],
        body: '',
        auth: { type: 'digest', username: 'alice', password: 'digest-secret-99', algorithm: 'MD5' },
        expects: [],
        comments: []
      }
    })
    assert.equal(digMd5.response.status, 200)
    assert.deepEqual(JSON.parse(digMd5.response.body), { digest: 'md5-ok' })
    assert.equal(digMd5.response.sentWire?.headers.Authorization, 'Digest [REDACTED]')

    const digSha = await worker.request('http.send', {
      request: {
        id: 'dig-sha',
        name: 'Digest SHA-256',
        method: 'GET',
        url: `http://127.0.0.1:${portA}/digest-sha256`,
        headers: [],
        body: '',
        auth: { type: 'digest', username: 'alice', password: 'digest-secret-99', algorithm: 'SHA-256' },
        expects: [],
        comments: []
      }
    })
    assert.equal(digSha.response.status, 200)
    assert.deepEqual(JSON.parse(digSha.response.body), { digest: 'sha256-ok' })

    staleStage = 0
    const digStale = await worker.request('http.send', {
      request: {
        id: 'dig-stale',
        name: 'Digest Stale Rotate',
        method: 'GET',
        url: `http://127.0.0.1:${portA}/digest-stale`,
        headers: [],
        body: '',
        auth: { type: 'digest', username: 'alice', password: 'digest-secret-99', algorithm: 'SHA-256' },
        expects: [],
        comments: []
      }
    })
    assert.equal(digStale.response.status, 200)
    assert.deepEqual(JSON.parse(digStale.response.body), { digest: 'stale-rotated-ok' })
    assert.equal(staleStage, 3)

    // Forever-401 stale=true stops cleanly at 3 hits (initial + 1 retry + 1 stale retry)
    loop401Hits = 0
    const digLoop = await worker.request('http.send', {
      request: {
        id: 'dig-loop',
        name: 'Digest Bounded',
        method: 'GET',
        url: `http://127.0.0.1:${portA}/digest-always-401`,
        headers: [],
        body: '',
        auth: { type: 'digest', username: 'alice', password: 'digest-secret-99' },
        expects: [],
        comments: []
      }
    })
    assert.equal(digLoop.response.status, 401)
    assert.equal(loop401Hits, 3)

    // Cross-origin 401 Digest challenge after redirect MUST NOT send credentials to origin B
    serverBDigestHits = 0
    serverBSeenHeaders = {}
    const digCross = await worker.request('http.send', {
      request: {
        id: 'dig-cross',
        name: 'Digest No Cross-Origin Leak',
        method: 'GET',
        url: `http://127.0.0.1:${portA}/digest-redirect-trap`,
        headers: [],
        body: '',
        auth: { type: 'digest', username: 'alice', password: 'digest-secret-99' },
        expects: [],
        comments: []
      }
    })
    assert.equal(digCross.response.status, 401)
    assert.equal(serverBDigestHits, 1)
    assert.equal(serverBSeenHeaders.authorization, undefined)

    // 3d. OAuth 1.0a live loopback HMAC-SHA1 and HMAC-SHA256 with form body params
    for (const sigMethod of ['HMAC-SHA1', 'HMAC-SHA256'] as const) {
      const o1Res = await worker.request('http.send', {
        request: {
          id: `o1-${sigMethod}`,
          name: `OAuth1 ${sigMethod}`,
          method: 'POST',
          url: `http://127.0.0.1:${portA}/oauth1-check?q=hello%20world`,
          headers: [],
          body: '',
          bodyKind: 'form',
          formFields: [{ key: 'note', value: 'test value!', kind: 'text', enabled: true }],
          auth: {
            type: 'oauth1',
            consumerKey: 'ck-live',
            consumerSecret: 'cs-live-secret',
            token: 'tk-live',
            tokenSecret: 'ts-live-secret',
            signatureMethod: sigMethod
          },
          expects: [],
          comments: []
        }
      })
      assert.equal(o1Res.response.status, 200)
      assert.deepEqual(JSON.parse(o1Res.response.body), { method: sigMethod, verified: true })
      assert.equal(o1Res.response.sentWire?.headers.Authorization, 'OAuth [REDACTED]')
    }

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    serverA.closeAllConnections?.()
    serverB.closeAllConnections?.()
    await new Promise<void>((r) => serverA.close(() => r()))
    await new Promise<void>((r) => serverB.close(() => r()))
  }
})

test('executes OAuth 2.0 Device Code (RFC 8628) flow and JWT signing (HS256/RS256/ES256, alg:none rejected, workspace PEM containment)', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-jwt-ws-'))
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-jwt-out-'))

  // Generate ephemeral RSA & EC P-256 keypairs for RS256 and ES256 signing/verification
  const rsaPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const rsaPrivPem = rsaPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const ecPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const ecPrivPem = ecPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string

  fs.writeFileSync(path.join(wsDir, 'es256.pem'), ecPrivPem, 'utf8')
  fs.writeFileSync(path.join(outDir, 'outside.pem'), ecPrivPem, 'utf8')
  fs.symlinkSync(
    outDir,
    path.join(wsDir, 'linked-out'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )

  let pollCount = 0
  let tokenIssuanceCount = 0
  let lastApiAuth = ''
  let deviceMode: 'normal' | 'bad-verify-uri' | 'deny' = 'normal'

  const oauthSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      if (req.url === '/oauth/device/code') {
        const p = new URLSearchParams(bodyStr)
        assert.equal(p.get('client_id'), 'dev-cli')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            device_code: 'RAW_DEVICE_CODE_SECRET_999',
            user_code: 'WDJB-MJHT',
            verification_uri:
              deviceMode === 'bad-verify-uri'
                ? 'javascript:alert(1)'
                : `http://127.0.0.1:${(oauthSrv.address() as { port: number }).port}/verify`,
            verification_uri_complete: `http://127.0.0.1:${(oauthSrv.address() as { port: number }).port}/verify?user_code=WDJB-MJHT`,
            expires_in: 300,
            interval: 5
          })
        )
        return
      }
      if (req.url === '/oauth/token') {
        const p = new URLSearchParams(bodyStr)
        assert.equal(p.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code')
        assert.equal(p.get('device_code'), 'RAW_DEVICE_CODE_SECRET_999')
        if (deviceMode === 'deny') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'access_denied', error_description: 'User rejected' }))
          return
        }
        pollCount += 1
        if (pollCount === 1) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'authorization_pending' }))
          return
        }
        if (pollCount === 2) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'slow_down' }))
          return
        }
        tokenIssuanceCount += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: 'device-live-access-token-XYZ',
            refresh_token: 'device-live-refresh-token-XYZ',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'repo read:user'
          })
        )
        return
      }
      if (req.url === '/api/me') {
        lastApiAuth = String(req.headers.authorization || '')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => oauthSrv.listen(0, '127.0.0.1', r))
  const port = (oauthSrv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-jwt', branch: 'main', displayName: 'jwt', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-jwt', kind: 'folder', name: 'jwt', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. OAuth 2.0 Device Code security rejections
    await assert.rejects(
      () =>
        worker.request('auth.startOAuthDevice', {
          deviceAuthUrl: 'javascript:alert(1)',
          tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
          clientId: 'dev-cli'
        }),
      /protocol/i
    )
    deviceMode = 'bad-verify-uri'
    await assert.rejects(
      () =>
        worker.request('auth.startOAuthDevice', {
          deviceAuthUrl: `http://127.0.0.1:${port}/oauth/device/code`,
          tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
          clientId: 'dev-cli'
        }),
      /protocol/i
    )

    // 2. Full Device Code flow: pending -> slow_down (+5s) -> authorized -> cached http.send (via defaultAuth!)
    deviceMode = 'normal'
    const started = await worker.request('auth.startOAuthDevice', {
      deviceAuthUrl: `http://127.0.0.1:${port}/oauth/device/code`,
      tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
      clientId: 'dev-cli',
      scope: 'repo read:user'
    })
    assert.equal(started.userCode, 'WDJB-MJHT')
    assert.equal(started.intervalSec, 5)
    assert.ok(!JSON.stringify(started).includes('RAW_DEVICE_CODE_SECRET_999'))

    const p1 = await worker.request('auth.pollOAuthDevice', { sessionId: started.sessionId })
    assert.equal(p1.status, 'pending')
    assert.equal(p1.intervalSec, 5)

    const p2 = await worker.request('auth.pollOAuthDevice', { sessionId: started.sessionId })
    assert.equal(p2.status, 'slow_down')
    assert.equal(p2.intervalSec, 10)

    const p3 = await worker.request('auth.pollOAuthDevice', { sessionId: started.sessionId })
    assert.equal(p3.status, 'authorized')
    assert.equal(p3.tokenType, 'Bearer')
    assert.equal(p3.scope, 'repo read:user')
    assert.ok(typeof p3.tokenPreview === 'string' && p3.tokenPreview.includes('…'))
    assert.equal('accessToken' in p3, false)
    assert.equal('refreshToken' in p3, false)
    assert.ok(!JSON.stringify(p3).includes('device-live-access-token-XYZ'))
    assert.ok(!JSON.stringify(p3).includes('device-live-refresh-token-XYZ'))

    // Subsequent http.send inheriting defaultAuth uses cached Device token without re-fetching
    const apiRes = await worker.request('http.send', {
      defaultAuth: {
        type: 'oauth2',
        deviceAuthUrl: `http://127.0.0.1:${port}/oauth/device/code`,
        tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
        grantType: 'device_code',
        clientId: 'dev-cli',
        clientSecret: '',
        scope: 'repo read:user'
      },
      request: {
        id: 'dev-api-1',
        name: 'Device Protected',
        method: 'GET',
        url: `http://127.0.0.1:${port}/api/me`,
        headers: [],
        body: '',
        auth: { type: 'inherit' },
        expects: [],
        comments: []
      }
    })
    assert.equal(apiRes.response.status, 200)
    assert.equal(lastApiAuth, 'Bearer device-live-access-token-XYZ')
    assert.equal(tokenIssuanceCount, 1)

    // access_denied cleans up session
    deviceMode = 'deny'
    const denyStart = await worker.request('auth.startOAuthDevice', {
      deviceAuthUrl: `http://127.0.0.1:${port}/oauth/device/code`,
      tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
      clientId: 'dev-cli'
    })
    const denyPoll = await worker.request('auth.pollOAuthDevice', { sessionId: denyStart.sessionId })
    assert.equal(denyPoll.status, 'denied')
    const afterDeny = await worker.request('auth.pollOAuthDevice', { sessionId: denyStart.sessionId })
    assert.equal(afterDeny.status, 'expired')

    // 3. JWT signing via auth.signJwt: HS256 (with {{SECRET}}), RS256 (inline PEM), ES256 (workspace PEM)
    await worker.request('secret.set', { key: 'JWT_HMAC_SEC', value: 'super-hmac-secret-2026' })

    const hs = await worker.request('auth.signJwt', {
      algorithm: 'HS256',
      payload: { sub: 'usr_1', role: 'admin' },
      header: { alg: 'none', kid: 'k1' }, // header.alg override must be neutralized!
      secret: '{{JWT_HMAC_SEC}}',
      expiresInSec: 600
    })
    assert.equal(hs.header.alg, 'HS256')
    assert.equal(hs.header.kid, 'k1')
    const hsParts = hs.token.split('.')
    assert.equal(hsParts.length, 3)
    const expectedHsSig = crypto
      .createHmac('sha256', 'super-hmac-secret-2026')
      .update(`${hsParts[0]}.${hsParts[1]}`, 'utf8')
      .digest('base64url')
    assert.equal(hsParts[2], expectedHsSig)
    const decodedHs = decodeJwtToken(`Bearer ${hs.token}`)
    assert.equal(decodedHs.payload.sub, 'usr_1')
    assert.equal(decodedHs.expired, false)

    const rs = await worker.request('auth.signJwt', {
      algorithm: 'RS256',
      payload: { sub: 'svc_rsa' },
      secret: rsaPrivPem,
      expiresInSec: 300
    })
    const rsParts = rs.token.split('.')
    assert.equal(
      crypto.verify('sha256', Buffer.from(`${rsParts[0]}.${rsParts[1]}`, 'utf8'), rsaPair.publicKey, Buffer.from(rsParts[2], 'base64url')),
      true
    )

    // ES256 loaded from workspace-relative .pem file and verified as raw 64-byte IEEE-P1363
    const es = await worker.request('auth.signJwt', {
      algorithm: 'ES256',
      payload: { sub: 'svc_ec' },
      secret: 'es256.pem',
      expiresInSec: 300
    })
    const esParts = es.token.split('.')
    const esSigBuf = Buffer.from(esParts[2], 'base64url')
    assert.equal(esSigBuf.byteLength, 64)
    assert.equal(
      crypto.verify(
        'sha256',
        Buffer.from(`${esParts[0]}.${esParts[1]}`, 'utf8'),
        { key: ecPair.publicKey, dsaEncoding: 'ieee-p1363' },
        esSigBuf
      ),
      true
    )

    // 4. Security: alg:"none" rejected AND PEM path traversal/absolute/symlink blocked
    await assert.rejects(
      () =>
        worker.request('auth.signJwt', {
          algorithm: 'none' as unknown as 'HS256',
          payload: { sub: 'evil' },
          secret: 'any'
        }),
      /Unsupported JWT algorithm/i
    )
    assert.throws(
      () =>
        signJwtToken({
          algorithm: 'none' as unknown as 'HS256',
          payload: { sub: 'evil' },
          secret: 'any'
        }),
      /Unsupported JWT algorithm/i
    )
    await assert.rejects(
      () =>
        worker.request('auth.signJwt', {
          algorithm: 'ES256',
          payload: { sub: 'evil' },
          secret: '../outside.pem'
        }),
      /not found|workspace/i
    )
    await assert.rejects(
      () =>
        worker.request('auth.signJwt', {
          algorithm: 'ES256',
          payload: { sub: 'evil' },
          secret: path.join(outDir, 'outside.pem')
        }),
      /relative to the active workspace/i
    )
    await assert.rejects(
      () =>
        worker.request('auth.signJwt', {
          algorithm: 'ES256',
          payload: { sub: 'evil' },
          secret: 'linked-out/outside.pem'
        }),
      /inside the active workspace/i
    )

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    oauthSrv.closeAllConnections?.()
    await new Promise<void>((r) => oauthSrv.close(() => r()))
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('enforces hardened node:vm pre/post script gate, mutations, assertions, secret masking, timeouts, and escape blocking', async () => {
  let serverHits = 0
  let lastSigHeader = ''
  let lastBodySeen = ''

  const apiSrv = http.createServer((req, res) => {
    serverHits += 1
    lastSigHeader = String(req.headers['x-script-sig'] || '')
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      lastBodySeen = Buffer.concat(chunks).toString('utf8')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, id: 'order-42', echoSig: lastSigHeader }))
    })
  })
  await new Promise<void>((r) => apiSrv.listen(0, '127.0.0.1', r))
  const port = (apiSrv.address() as { port: number }).port

  const baseHostResults = {
    'workspace.readContext': { workspaceId: 'ws-vm', branch: 'main', displayName: 'vm', terminals: [] },
    'workspace.list': { workspaces: [], truncated: false },
    'secrets.protection': { status: 'os-keyring' },
    'statusBar.update': { ok: true }
  }

  // 1. Default disabled gate (allowScripts: false) fails fast with "Scripts Disabled", 0 server hits, no retries
  const disabledWorker = await mountWorker(workerModule, {
    host: mockHost({
      results: baseHostResults,
      settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true, allowScripts: false }
    })
  })
  try {
    const snap = await disabledWorker.request('workspace.snapshot', { refresh: true })
    assert.equal(snap.allowScripts, false)

    const blocked = await disabledWorker.request('http.send', {
      request: {
        id: 'vm-disabled',
        name: 'Blocked Script',
        method: 'POST',
        url: `http://127.0.0.1:${port}/orders`,
        headers: [],
        body: '{}',
        auth: { type: 'none' },
        expects: [],
        preScript: "env.set('shouldNotRun', '1')",
        retryCount: 3,
        retryDelayMs: 50,
        comments: []
      }
    })
    assert.equal(blocked.response.status, 0)
    assert.equal(blocked.response.statusText, 'Scripts Disabled')
    assert.equal(blocked.response.scriptResult?.skipped, true)
    assert.ok((blocked.response.scriptResult?.preError || '').includes('allowScripts: false'))
    assert.equal(serverHits, 0)

    // Post-script only with allowScripts: false executes HTTP call but skips VM cleanly
    const postSkipped = await disabledWorker.request('http.send', {
      request: {
        id: 'vm-post-skip',
        name: 'Post Skipped',
        method: 'GET',
        url: `http://127.0.0.1:${port}/orders`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        postScript: "assert.equal(res.status, 200)",
        comments: []
      }
    })
    assert.equal(postSkipped.response.status, 200)
    assert.equal(postSkipped.response.scriptResult?.skipped, true)
    assert.equal(serverHits, 1)
  } finally {
    await disabledWorker.deactivate()
  }

  // 2. Enabled (allowScripts: true): live pre/post mutations, assertions, secret masking in logs, benchmark bypass
  const enabledWorker = await mountWorker(workerModule, {
    host: mockHost({
      results: baseHostResults,
      settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true, allowScripts: true }
    })
  })
  try {
    await enabledWorker.request('secret.set', { key: 'SIGN_SECRET', value: 'TOP_SIGN_SECRET_VALUE_99' })

    const res = await enabledWorker.request('http.send', {
      request: {
        id: 'vm-live',
        name: 'Scripted Order',
        method: 'POST',
        url: `http://127.0.0.1:${port}/orders`,
        headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
        body: '{"item":"gpu"}',
        auth: { type: 'none' },
        expects: [{ raw: 'status 200', kind: 'status', operator: '==', expected: '200' }],
        preScript: `
          const sec = env.get('SIGN_SECRET')
          const sig = crypto.hmacSha256(sec, req.body)
          req.headers['X-Script-Sig'] = sig
          env.set('reqTrace', 'trace-abc')
          console.log('pre-log secret:', sec, 'Bearer LIVE_BEARER_TOK_88')
          assert(sig.length === 64, 'hmac hex len 64')
        `,
        postScript: `
          const parsed = res.json()
          assert.equal(parsed.ok, true, 'response ok')
          assert.equal(parsed.id, 'order-42', 'order id')
          env.set('capturedOrderId', parsed.id)
          console.info('post-log order:', parsed.id)
        `,
        comments: []
      }
    })

    const expectedSig = crypto
      .createHmac('sha256', 'TOP_SIGN_SECRET_VALUE_99')
      .update('{"item":"gpu"}', 'utf8')
      .digest('hex')
    assert.equal(res.response.status, 200)
    assert.equal(lastSigHeader, expectedSig)
    assert.equal(lastBodySeen, '{"item":"gpu"}')
    assert.equal(res.response.capturedVars?.reqTrace, 'trace-abc')
    assert.equal(res.response.capturedVars?.capturedOrderId, 'order-42')
    assert.equal(res.response.assertions.length, 4)
    assert.ok(res.response.assertions.every((a) => a.passed))

    // Secret masking in scriptResult.logs and persisted history
    const logsText = (res.response.scriptResult?.logs || []).map((l) => l.message).join('\n')
    assert.ok(logsText.includes('[REDACTED]'))
    assert.ok(!logsText.includes('TOP_SIGN_SECRET_VALUE_99'))
    assert.ok(!logsText.includes('LIVE_BEARER_TOK_88'))
    assert.ok(!JSON.stringify(res.entry).includes('TOP_SIGN_SECRET_VALUE_99'))

    // Benchmark MUST never run VM scripts even when allowScripts: true
    const benchStart = Date.now()
    const bench = await enabledWorker.request('http.benchmark', {
      request: {
        id: 'vm-bench',
        name: 'Bench No VM',
        method: 'GET',
        url: `http://127.0.0.1:${port}/orders`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        preScript: 'while (true) {}',
        postScript: 'while (true) {}',
        comments: []
      },
      count: 2,
      concurrency: 1
    })
    assert.equal(bench.okCount, 2)
    assert.ok(Date.now() - benchStart < 2000)

    assert.deepEqual(enabledWorker.refusals, [])
  } finally {
    await enabledWorker.deactivate()
    apiSrv.closeAllConnections?.()
    await new Promise<void>((r) => apiSrv.close(() => r()))
  }

  // 3. Direct hardened sandbox timeout + adversarial escape suite
  const baseReq = { method: 'GET', url: 'https://api.test/v1', headers: {}, body: '' }

  // 3a. Infinite loop timeout cleanly (microtask starvation is tested in scripts/ci-check.mjs outside node:test AsyncLocalStorage)
  const t0 = Date.now()
  const loopOut = runPreScript('while (true) {}', baseReq, { allowScripts: true, vars: {}, timeoutMs: 120 })
  assert.equal(loopOut.ok, false)
  assert.ok(/timed out|timeout/i.test(loopOut.error || ''), `Unexpected loop error: ${loopOut.error}`)
  assert.ok(Date.now() - t0 < 2000)

  // 3b. Escape vectors ALL blocked cleanly without host leak
  const escapePayloads = [
    "({}).constructor.constructor('return process')()",
    "this.constructor.constructor('return process')()",
    "env.get.constructor.constructor('return process')()",
    "console.log.constructor.constructor('return process')()",
    "crypto.sha256.constructor.constructor('return process')()",
    "assert.constructor.constructor('return process')()",
    "eval('1 + 1')",
    "new Function('return 1')()",
    'new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]))',
    "try { env.set('bad key!', '1') } catch (e) { e.constructor.constructor('return process')() }",
    "throw new Proxy({}, { get() { throw new Error('proxy-get-trap') }, getPrototypeOf() { throw new Error('proxy-proto-trap') } })",
    "throw new Proxy({}, { get() { while (true) {} } })",
    "req.headers['X-Bad'] = 'ok\\r\\nInjected: evil'"
  ]
  for (const payload of escapePayloads) {
    const out = runPreScript(payload, baseReq, {
      allowScripts: true,
      vars: { SEC: 'SUPER_SECRET_123456' },
      secretValues: ['SUPER_SECRET_123456'],
      timeoutMs: 150
    })
    assert.equal(out.ok, false, `Escape payload unexpectedly succeeded: ${payload}`)
    assert.ok(out.error && out.error.length > 0, `Escape payload missing error: ${payload}`)
  }

  // 3c. Post-script req & res are frozen (strict mode throws on mutation)
  const frozenOut = runPostScript(
    "res.status = 999",
    baseReq,
    { status: 200, statusText: 'OK', ok: true, url: 'https://api.test/v1', headers: {}, body: '{}' },
    { allowScripts: true, vars: {} }
  )
  assert.equal(frozenOut.ok, false)
})

test('supports raw binary upload + symlink block, path params, new templates, live HTTPS tlsInfo (fresh + reused keep-alive), per-env proxy override, multi-tab openRequest, and CI auth scrubbing', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-ma-ws-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-ma-out-'))

  // Binary payload (non-UTF8 bytes) + symlink escape target
  const rawBytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x89, 0x50, 0x4e, 0x47])
  fs.writeFileSync(path.join(wsDir, 'payload.bin'), rawBytes)
  fs.writeFileSync(path.join(outsideDir, 'secret.bin'), Buffer.from('OUTSIDE_SECRET_BYTES'))
  fs.symlinkSync(
    outsideDir,
    path.join(wsDir, 'linked-out'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )

  // Two .http files for multi-tab workspace.openRequest / editor.consumePendingFocus tests
  fs.writeFileSync(
    path.join(wsDir, 'tab-a.http'),
    '### First A\nGET http://localhost/a1\n\n### Second A\nPOST http://localhost/a2\n',
    'utf8'
  )
  fs.writeFileSync(
    path.join(wsDir, 'tab-b.http'),
    '### Only B\nGET http://localhost/b1\n',
    'utf8'
  )
  fs.writeFileSync(path.join(wsDir, 'notes.txt'), 'not http', 'utf8')
  fs.writeFileSync(path.join(outsideDir, 'outside.http'), '### Evil\nGET http://localhost/evil\n', 'utf8')

  let receivedBinary: Buffer | null = null
  let lastPathSeen = ''
  let lastTemplateBody = ''
  let lastTemplateAuth = ''
  const httpSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      lastPathSeen = req.url || ''
      if (req.url === '/upload-bin') {
        receivedBinary = buf
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ byteLength: buf.byteLength, ct: req.headers['content-type'] || '' }))
        return
      }
      if (req.url === '/tpl-echo') {
        lastTemplateBody = buf.toString('utf8')
        lastTemplateAuth = String(req.headers.authorization || '')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ url: req.url, viaProxyHeader: req.headers['x-via-proxy'] || null }))
    })
  })
  await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r))
  const httpPort = (httpSrv.address() as { port: number }).port

  // Forward HTTP proxy to verify env.saveNetworkOverride proxy routing
  let proxyHits = 0
  const proxySrv = http.createServer((req, res) => {
    proxyHits += 1
    const target = new URL(req.url || `http://127.0.0.1:${httpPort}/`)
    const upstream = http.request(
      target,
      {
        method: req.method,
        headers: { ...req.headers, 'x-via-proxy': 'env-override-1' }
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers)
        upRes.pipe(res)
      }
    )
    req.pipe(upstream)
  })
  await new Promise<void>((r) => proxySrv.listen(0, '127.0.0.1', r))
  const proxyPort = (proxySrv.address() as { port: number }).port

  // Live HTTPS server with keep-alive enabled to test fresh + reused socket tlsInfo extraction
  const { certPem, keyPem } = generateLocalhostSelfSignedPem()
  let tlsHandshakes = 0
  const httpsSrv = https.createServer({ cert: certPem, key: keyPem }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'keep-alive' })
    res.end(JSON.stringify({ tls: true }))
  })
  httpsSrv.keepAliveTimeout = 10_000
  httpsSrv.on('secureConnection', () => {
    tlsHandshakes += 1
  })
  await new Promise<void>((r) => httpsSrv.listen(0, '127.0.0.1', r))
  const httpsPort = (httpsSrv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-ma', branch: 'main', displayName: 'ma', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-ma', kind: 'folder', name: 'ma', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true },
      'editor.open': { opened: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Raw binary upload (< ./payload.bin) + symlink / traversal escape blocked
    const binRes = await worker.request('http.send', {
      request: {
        id: 'bin-ok',
        name: 'Binary Upload',
        method: 'POST',
        url: `http://127.0.0.1:${httpPort}/upload-bin`,
        headers: [],
        body: '',
        bodyKind: 'binary',
        binaryFilePath: './payload.bin',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(binRes.response.status, 200)
    assert.ok(receivedBinary && Buffer.compare(receivedBinary, rawBytes) === 0)
    assert.equal(binRes.response.sentWire?.bodyBytes, rawBytes.byteLength)
    assert.ok((binRes.response.sentWire?.bodyPreview || '').includes('[Binary file: payload.bin (10 bytes)]'))

    for (const badPath of ['./linked-out/secret.bin', '../outside.bin', path.join(outsideDir, 'secret.bin')]) {
      const badBin = await worker.request('http.send', {
        request: {
          id: 'bin-bad',
          name: 'Blocked Binary',
          method: 'POST',
          url: `http://127.0.0.1:${httpPort}/upload-bin`,
          headers: [],
          body: '',
          bodyKind: 'binary',
          binaryFilePath: badPath,
          auth: { type: 'none' },
          expects: [],
          comments: []
        }
      })
      assert.equal(badBin.response.status, 0)
      assert.ok(/workspace|not found/i.test(badBin.response.error || ''), `Expected containment error for ${badPath}, got: ${badBin.response.error}`)
    }

    // 2. :param & {param} path substitution with percent-encoding + nested template variable
    const ppRes = await worker.request('http.send', {
      fileVariables: { itemVar: 'widget-77', qVal: 'ok' },
      request: {
        id: 'pp-1',
        name: 'Path Params',
        method: 'GET',
        url: `http://127.0.0.1:${httpPort}/orgs/:orgId/items/{itemId}?q={{qVal}}`,
        headers: [],
        pathParams: [
          { key: 'orgId', value: 'acme/corp', enabled: true },
          { key: 'itemId', value: '{{itemVar}}', enabled: true }
        ],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(ppRes.response.status, 200)
    assert.equal(lastPathSeen, '/orgs/acme%2Fcorp/items/widget-77?q=ok')

    // 3. Dynamic templates: $randomEmail, $randomName, $randomFloat, $sha256, $jwt (with nested braces)
    await worker.request('secret.set', { key: 'TPL_JWT_SEC', value: 'tpl-jwt-secret-999' })
    const tplRes = await worker.request('http.send', {
      fileVariables: { uid: 'u-9' },
      request: {
        id: 'tpl-1',
        name: 'New Templates',
        method: 'POST',
        url: `http://127.0.0.1:${httpPort}/tpl-echo`,
        headers: [
          { key: 'Content-Type', value: 'application/json', enabled: true },
          {
            key: 'Authorization',
            value: 'Bearer {{$jwt HS256 TPL_JWT_SEC {"sub":"{{uid}}","meta":{"n":1}}}}',
            enabled: true
          }
        ],
        body: JSON.stringify({
          email: '{{$randomEmail}}',
          name: '{{$randomName}}',
          score: '{{$randomFloat 10 20 2}}',
          hash: '{{$sha256 hello}}'
        }),
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(tplRes.response.status, 200)
    const tplParsed = JSON.parse(lastTemplateBody) as Record<string, string>
    assert.match(tplParsed.email, /^[^@\s]+@example\.com$/)
    assert.match(tplParsed.name, /^[A-Za-z]+ [A-Za-z]+$/)
    const scoreNum = Number(tplParsed.score)
    assert.ok(scoreNum >= 10 && scoreNum <= 20 && /^\d+\.\d{2}$/.test(tplParsed.score))
    assert.equal(tplParsed.hash, sha256Hex('hello'))
    assert.ok(lastTemplateAuth.startsWith('Bearer '))
    const tplJwt = lastTemplateAuth.slice('Bearer '.length)
    const decodedTplJwt = decodeJwtToken(tplJwt)
    assert.equal(decodedTplJwt.header.alg, 'HS256')
    assert.equal(decodedTplJwt.payload.sub, 'u-9')
    assert.deepEqual(decodedTplJwt.payload.meta, { n: 1 })
    const [jh, jp, js] = tplJwt.split('.')
    assert.equal(
      js,
      crypto.createHmac('sha256', 'tpl-jwt-secret-999').update(`${jh}.${jp}`, 'utf8').digest('base64url')
    )
    // sentWire must redact the dynamically signed JWT Authorization header
    assert.equal(tplRes.response.sentWire?.headers.Authorization, 'Bearer [REDACTED]')

    // 4. Live HTTPS tlsInfo certificate inspection on BOTH fresh handshake and reused keep-alive socket
    const tlsReq = {
      id: 'tls-inspect',
      name: 'HTTPS TLS Check',
      method: 'GET' as const,
      url: `https://127.0.0.1:${httpsPort}/tls`,
      headers: [{ key: 'Connection', value: 'keep-alive', enabled: true }],
      body: '',
      auth: { type: 'none' as const },
      expects: [],
      comments: []
    }
    const tls1 = await executeHttpRequest(tlsReq, {
      variables: {},
      timeoutMs: 5000,
      followRedirects: false,
      allowInsecureLocalhost: true
    })
    const tls2 = await executeHttpRequest(tlsReq, {
      variables: {},
      timeoutMs: 5000,
      followRedirects: false,
      allowInsecureLocalhost: true
    })
    assert.equal(tls1.response.status, 200)
    assert.equal(tls2.response.status, 200)
    assert.equal(tlsHandshakes, 1, 'Expected 2nd HTTPS call to reuse keep-alive TLS socket')
    for (const r of [tls1.response, tls2.response]) {
      assert.ok(r.tlsInfo, 'Expected tlsInfo to be populated')
      assert.ok(r.tlsInfo!.subject.includes('CN=localhost'))
      assert.ok(r.tlsInfo!.issuer.includes('CN=localhost'))
      assert.ok(r.tlsInfo!.protocol.startsWith('TLS'))
      assert.ok(r.tlsInfo!.cipher.length > 0)
      assert.ok(r.tlsInfo!.daysRemaining >= 0)
      assert.ok(r.tlsInfo!.sans.some((s) => s.includes('127.0.0.1') || s.includes('localhost')))
    }

    // 5. env.saveNetworkOverride per-env proxy routing + protocol rejection + clear
    await assert.rejects(
      () =>
        worker.request('env.saveNetworkOverride', {
          name: 'staging',
          override: { proxyUrl: 'ftp://127.0.0.1:21' }
        }),
      /http|https|protocol/i
    )
    await worker.request('env.saveCustom', { name: 'staging', variables: { ENV_TAG: 'stg' } })
    await worker.request('env.saveNetworkOverride', {
      name: 'staging',
      override: { proxyUrl: `http://127.0.0.1:${proxyPort}` }
    })
    const snapWithOv = await worker.request('workspace.snapshot', { refresh: true })
    assert.equal(snapWithOv.envNetworkOverrides?.staging?.proxyUrl, `http://127.0.0.1:${proxyPort}`)
    assert.equal(
      snapWithOv.environments.find((e) => e.name === 'staging')?.network?.proxyUrl,
      `http://127.0.0.1:${proxyPort}`
    )

    proxyHits = 0
    const proxiedRes = await worker.request('http.send', {
      envName: 'staging',
      request: {
        id: 'proxy-ov',
        name: 'Via Env Proxy',
        method: 'GET',
        url: `http://127.0.0.1:${httpPort}/proxied`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(proxiedRes.response.status, 200)
    assert.equal(proxyHits, 1)
    assert.equal(JSON.parse(proxiedRes.response.body).viaProxyHeader, 'env-override-1')

    // Clearing override routes directly again
    await worker.request('env.saveNetworkOverride', { name: 'staging', override: null })
    const directRes = await worker.request('http.send', {
      envName: 'staging',
      request: {
        id: 'proxy-cleared',
        name: 'Direct Again',
        method: 'GET',
        url: `http://127.0.0.1:${httpPort}/direct`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(directRes.response.status, 200)
    assert.equal(proxyHits, 1)
    assert.equal(JSON.parse(directRes.response.body).viaProxyHeader, null)

    // 6. workspace.openRequest + editor.consumePendingFocus multi-tab signature disambiguation + security
    await assert.rejects(
      () => worker.request('workspace.openRequest', { relativePath: '../outside.http', requestIndex: 0 }),
      /not found|outside workspace/i
    )
    await assert.rejects(
      () => worker.request('workspace.openRequest', { relativePath: 'notes.txt', requestIndex: 0 }),
      /\.http|\.rest/i
    )

    const docA = parseHttpDocument(fs.readFileSync(path.join(wsDir, 'tab-a.http'), 'utf8'))
    const docB = parseHttpDocument(fs.readFileSync(path.join(wsDir, 'tab-b.http'), 'utf8'))
    const opened = await worker.request('workspace.openRequest', {
      relativePath: 'tab-a.http',
      requestIndex: 1
    })
    assert.equal(
      opened.opened,
      true,
      `openRequest failed: refusals=${JSON.stringify(worker.refusals)} calls=${JSON.stringify(host.callsOf('editor.open'))}`
    )
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'ws-ma', path: 'tab-a.http' }])
    assert.ok(
      worker.posts.some(
        (p) =>
          p.event === 'editor.focusRequest' &&
          (p.payload as { relativePath?: string; requestIndex?: number })?.relativePath === 'tab-a.http' &&
          (p.payload as { relativePath?: string; requestIndex?: number })?.requestIndex === 1
      )
    )

    // Tab B has non-matching signatures -> MUST NOT steal Tab A's pending focus!
    const tabBAttempt = await worker.request('editor.consumePendingFocus', {
      signatures: docB.requests.map((r) => ({ id: r.id, name: r.name, method: r.method, url: r.url }))
    })
    assert.equal(tabBAttempt.focus, null)

    // Tab A matches -> consumes pending focus cleanly
    const tabAMatch = await worker.request('editor.consumePendingFocus', {
      signatures: docA.requests.map((r) => ({ id: r.id, name: r.name, method: r.method, url: r.url }))
    })
    assert.ok(tabAMatch.focus)
    assert.equal(tabAMatch.focus?.relativePath, 'tab-a.http')
    assert.equal(tabAMatch.focus?.requestIndex, 1)
    assert.equal(tabAMatch.focus?.requestName, 'Second A')

    // Already consumed -> subsequent call returns null
    const secondConsume = await worker.request('editor.consumePendingFocus', {})
    assert.equal(secondConsume.focus, null)

    // 7. CI .mjs export scrubs AWS SigV4, Digest, OAuth1, Device Code, and # @auth-default secrets
    const ciDoc = parseHttpDocument(`# @auth-default aws-sigv4 {"accessKeyId":"AKIA_DEF_LITERAL","secretAccessKey":"AWS_DEF_SECRET_99","sessionToken":"AWS_DEF_SESS_99","region":"us-east-1","service":"s3"}

### Inherited AWS
GET https://s3.amazonaws.com/bucket/key

### Explicit Digest
# @auth digest {"username":"alice","password":"DIGEST_PASS_LITERAL_99","algorithm":"SHA-256"}
GET https://api.example.com/digest

### Explicit OAuth1
# @auth oauth1 {"consumerKey":"ck-pub","consumerSecret":"O1_CSEC_LITERAL_99","token":"O1_TOK_LITERAL_99","tokenSecret":"O1_TSEC_LITERAL_99","signatureMethod":"HMAC-SHA256"}
POST https://api.example.com/oauth1

### Explicit Device Code
# @auth oauth2 {"deviceAuthUrl":"https://auth.example.com/device","tokenUrl":"https://auth.example.com/token","grantType":"device_code","clientId":"cli-1","clientSecret":"DEV_CSEC_LITERAL_99"}
GET https://api.example.com/device
`)
    const ciScript = generateCiTestScript(ciDoc)
    for (const rawSecret of [
      'AKIA_DEF_LITERAL',
      'AWS_DEF_SECRET_99',
      'AWS_DEF_SESS_99',
      'DIGEST_PASS_LITERAL_99',
      'O1_CSEC_LITERAL_99',
      'O1_TOK_LITERAL_99',
      'O1_TSEC_LITERAL_99',
      'DEV_CSEC_LITERAL_99'
    ]) {
      assert.ok(!ciScript.includes(rawSecret), `CI script leaked literal secret: ${rawSecret}`)
    }
    assert.ok(ciScript.includes('{{AWS_ACCESS_KEY_ID}}'))
    assert.ok(ciScript.includes('{{AWS_SECRET_ACCESS_KEY}}'))
    assert.ok(ciScript.includes('{{AWS_SESSION_TOKEN}}'))
    assert.ok(ciScript.includes('{{DIGEST_PASSWORD}}'))
    assert.ok(ciScript.includes('{{OAUTH1_CONSUMER_SECRET}}'))
    assert.ok(ciScript.includes('{{OAUTH1_TOKEN_SECRET}}'))
    assert.ok(ciScript.includes('{{OAUTH_ACCESS_TOKEN}}'))

    // Redaction helpers spot-check for Milestone A auth schemes & scriptResult
    const safeWire = redactSentWire({
      method: 'GET',
      url: 'https://api.test/x?x-amz-signature=RAW_SIG&oauth_token=RAW_O1&ok=1',
      headers: {
        Authorization: 'AWS4-HMAC-SHA256 Credential=AKIA/2026, Signature=abc123',
        'X-Amz-Security-Token': 'RAW_SESS'
      },
      bodyPreview: 'device_code=RAW_DEV_CODE&note=hi',
      bodyBytes: 32
    })
    assert.equal(safeWire.headers.Authorization, 'AWS4-HMAC-SHA256 [REDACTED]')
    assert.equal(safeWire.headers['X-Amz-Security-Token'], '[REDACTED]')
    assert.ok(!safeWire.url.includes('RAW_SIG') && !safeWire.url.includes('RAW_O1'))
    assert.ok(!safeWire.bodyPreview.includes('RAW_DEV_CODE'))

    const safeScript = redactScriptResult({
      preError: 'Failed at https://api.test/?device_code=RAW_DEV with Digest username="a", response="b"',
      logs: [{ level: 'log', phase: 'pre', message: 'OAuth oauth_signature="RAW_SIG"', timestamp: 1 }]
    })
    assert.ok(!safeScript.preError?.includes('RAW_DEV'))
    assert.ok(!safeScript.preError?.includes('response="b"'))
    assert.ok(!safeScript.logs[0].message.includes('RAW_SIG'))

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    httpSrv.closeAllConnections?.()
    proxySrv.closeAllConnections?.()
    httpsSrv.closeAllConnections?.()
    https.globalAgent.destroy()
    await new Promise<void>((r) => httpSrv.close(() => r()))
    await new Promise<void>((r) => proxySrv.close(() => r()))
    await new Promise<void>((r) => httpsSrv.close(() => r()))
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  }
})

// --- Milestone B Permanent E2E & Security Regression Tests ---

function encodeTestVarint(n: number | bigint): Buffer {
  const out: number[] = []
  let v = BigInt(n)
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
  return Buffer.from(out)
}

function fdpBytesField(fieldNumber: number, payload: Buffer): Buffer {
  return Buffer.concat([
    encodeTestVarint((fieldNumber << 3) | 2),
    encodeTestVarint(payload.byteLength),
    payload
  ])
}

function fdpStringField(fieldNumber: number, value: string): Buffer {
  return fdpBytesField(fieldNumber, Buffer.from(value, 'utf8'))
}

function fdpVarintField(fieldNumber: number, value: number): Buffer {
  return Buffer.concat([encodeTestVarint((fieldNumber << 3) | 0), encodeTestVarint(value)])
}

function frameGrpcPayload(payload: Buffer | Uint8Array, compressed = false): Buffer {
  const body = compressed ? zlib.gzipSync(Buffer.from(payload)) : Buffer.from(payload)
  const frame = Buffer.allocUnsafe(5 + body.byteLength)
  frame.writeUInt8(compressed ? 1 : 0, 0)
  frame.writeUInt32BE(body.byteLength, 1)
  body.copy(frame, 5)
  return frame
}

function frameGrpcWebTrailers(trailers: Record<string, string>): Buffer {
  const text = Object.entries(trailers)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('')
  const body = Buffer.from(text, 'utf8')
  const frame = Buffer.allocUnsafe(5 + body.byteLength)
  frame.writeUInt8(0x80, 0)
  frame.writeUInt32BE(body.byteLength, 1)
  body.copy(frame, 5)
  return frame
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

// Minimal zero-dep RFC 6455 WebSocket upgrade server helper for loopback GraphQL WS & subprotocol tests
function createMinimalWsServer(
  onClient: (client: {
    req: http.IncomingMessage
    sendText: (text: string) => void
    close: (code?: number) => void
    onMessage: (cb: (text: string) => void) => void
    onClose: (cb: () => void) => void
  }) => { protocol?: string } | void
): { server: http.Server; closeAll: () => Promise<void> } {
  const sockets = new Set<net.Socket>()
  const server = http.createServer((_req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain' })
    res.end('Upgrade Required')
  })

  server.on('upgrade', (req, socket) => {
    const netSock = socket as net.Socket
    sockets.add(netSock)
    netSock.on('close', () => sockets.delete(netSock))
    netSock.on('error', () => {
      // ignore client disconnect
    })

    const key = String(req.headers['sec-websocket-key'] || '')
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')

    const msgListeners: ((text: string) => void)[] = []
    const closeListeners: (() => void)[] = []

    const writeFrame = (opcode: number, payload: Buffer) => {
      if (netSock.destroyed || !netSock.writable) return
      let header: Buffer
      if (payload.byteLength < 126) {
        header = Buffer.from([0x80 | opcode, payload.byteLength])
      } else if (payload.byteLength < 65536) {
        header = Buffer.alloc(4)
        header[0] = 0x80 | opcode
        header[1] = 126
        header.writeUInt16BE(payload.byteLength, 2)
      } else {
        header = Buffer.alloc(10)
        header[0] = 0x80 | opcode
        header[1] = 127
        header.writeBigUInt64BE(BigInt(payload.byteLength), 2)
      }
      netSock.write(Buffer.concat([header, payload]))
    }

    const clientApi = {
      req,
      sendText: (text: string) => writeFrame(0x1, Buffer.from(text, 'utf8')),
      close: (code = 1000) => {
        const b = Buffer.alloc(2)
        b.writeUInt16BE(code, 0)
        writeFrame(0x8, b)
        netSock.end()
      },
      onMessage: (cb: (text: string) => void) => msgListeners.push(cb),
      onClose: (cb: () => void) => closeListeners.push(cb)
    }

    const negotiated = onClient(clientApi)
    const respLines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`
    ]
    if (negotiated && negotiated.protocol) {
      respLines.push(`Sec-WebSocket-Protocol: ${negotiated.protocol}`)
    }
    netSock.write(`${respLines.join('\r\n')}\r\n\r\n`)

    let rx: Buffer = Buffer.alloc(0)
    netSock.on('data', (chunk: Buffer) => {
      rx = rx.byteLength === 0 ? chunk : Buffer.concat([rx, chunk])
      while (rx.byteLength >= 2) {
        const opcode = rx[0] & 0x0f
        const masked = (rx[1] & 0x80) !== 0
        let len = rx[1] & 0x7f
        let offset = 2
        if (len === 126) {
          if (rx.byteLength < 4) return
          len = rx.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (rx.byteLength < 10) return
          len = Number(rx.readBigUInt64BE(2))
          offset = 10
        }
        const maskLen = masked ? 4 : 0
        if (rx.byteLength < offset + maskLen + len) return
        const mask = masked ? rx.subarray(offset, offset + 4) : null
        const payload = Buffer.from(rx.subarray(offset + maskLen, offset + maskLen + len))
        if (mask) {
          for (let i = 0; i < payload.byteLength; i++) {
            payload[i] ^= mask[i & 3]
          }
        }
        rx = rx.subarray(offset + maskLen + len)
        if (opcode === 0x8) {
          for (const cb of closeListeners) cb()
          netSock.end()
          return
        }
        if (opcode === 0x9) {
          writeFrame(0x0a, payload)
          continue
        }
        if (opcode === 0x1) {
          const txt = payload.toString('utf8')
          for (const cb of msgListeners) cb(txt)
        }
      }
    })
    netSock.on('close', () => {
      for (const cb of closeListeners) cb()
    })
  })

  return {
    server,
    closeAll: async () => {
      for (const s of sockets) {
        try {
          s.destroy()
        } catch {
          // ignore
        }
      }
      sockets.clear()
      server.closeAllConnections?.()
      await new Promise<void>((r) => server.close(() => r()))
    }
  }
}

test('grpc.loadWorkspaceProto resolves multi-file imports, Google WKTs, cycles, depth caps, and blocks traversal & symlink escapes', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-proto-ws-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-proto-out-'))

  fs.writeFileSync(
    path.join(outsideDir, 'escape.proto'),
    'syntax = "proto3";\npackage evil;\nmessage Secret { string leak = 1; }\n',
    'utf8'
  )
  fs.symlinkSync(
    outsideDir,
    path.join(wsDir, 'linked-out'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )

  fs.mkdirSync(path.join(wsDir, 'protos', 'common'), { recursive: true })
  fs.writeFileSync(
    path.join(wsDir, 'protos', 'common', 'types.proto'),
    `syntax = "proto3";
package common.v1;
import "google/protobuf/timestamp.proto";
import "google/protobuf/wrappers.proto";
message Status {
  int32 code = 1;
  string detail = 2;
  google.protobuf.Timestamp at = 3;
  google.protobuf.StringValue note = 4;
}
`,
    'utf8'
  )
  fs.writeFileSync(
    path.join(wsDir, 'protos', 'cycle_a.proto'),
    `syntax = "proto3";
package cycle.v1;
import "cycle_b.proto";
import "google/protobuf/empty.proto";
message NodeA { string label = 1; }
`,
    'utf8'
  )
  fs.writeFileSync(
    path.join(wsDir, 'protos', 'cycle_b.proto'),
    `syntax = "proto3";
package cycle.v1;
import "cycle_a.proto";
message NodeB { string label = 1; }
`,
    'utf8'
  )
  fs.writeFileSync(
    path.join(wsDir, 'protos', 'orders.proto'),
    `syntax = "proto3";
package orders.v1;
import "common/types.proto";
import "cycle_a.proto";
import "google/protobuf/duration.proto";
import "google/protobuf/struct.proto";
import "google/protobuf/field_mask.proto";
import "google/protobuf/any.proto";
import "missing/nope.proto";
import "linked-out/escape.proto";

message Status {
  string order_state = 1;
}

message Order {
  Status local_status = 1;
  common.v1.Status shared_status = 2;
  google.protobuf.Duration ttl = 3;
  google.protobuf.FieldMask mask = 4;
}

service OrderApi {
  rpc GetOrder (Order) returns (Order);
}
`,
    'utf8'
  )
  fs.writeFileSync(path.join(wsDir, 'notes.txt'), 'not a proto file', 'utf8')

  // Depth chain d0 -> d1 -> ... -> d9 (exceeds MAX_IMPORT_DEPTH = 8)
  fs.mkdirSync(path.join(wsDir, 'deep'), { recursive: true })
  for (let d = 0; d <= 9; d++) {
    const imp = d < 9 ? `import "d${d + 1}.proto";\n` : ''
    fs.writeFileSync(
      path.join(wsDir, 'deep', `d${d}.proto`),
      `syntax = "proto3";\n${imp}message Level${d} { string v = 1; }\n`,
      'utf8'
    )
  }

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-proto', branch: 'main', displayName: 'proto', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-proto', kind: 'folder', name: 'proto', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    const loaded = await worker.request('grpc.loadWorkspaceProto', {
      relativePath: 'protos/orders.proto'
    })
    assert.equal(loaded.relativePath, 'protos/orders.proto')
    assert.ok(loaded.importedFiles.includes('protos/common/types.proto'))
    assert.ok(loaded.importedFiles.includes('protos/cycle_a.proto'))
    assert.ok(loaded.importedFiles.includes('protos/cycle_b.proto'))
    for (const wkt of Object.keys(WELL_KNOWN_PROTO_SOURCES)) {
      assert.ok(loaded.importedFiles.includes(wkt), `Expected built-in WKT ${wkt} to load`)
    }
    assert.ok(loaded.missingImports.includes('missing/nope.proto'))
    assert.ok(loaded.missingImports.includes('linked-out/escape.proto'))
    assert.equal(loaded.schema.messages['evil.Secret'], undefined)
    assert.equal(loaded.schema.messages.Secret, undefined)

    // Cross-package Status short-name collision must encode/decode cleanly
    const orderPayload = {
      local_status: { order_state: 'SHIPPED' },
      shared_status: {
        code: 200,
        detail: 'ok',
        at: { seconds: 1700000000, nanos: 123 },
        note: { value: 'verified' }
      },
      ttl: { seconds: 60, nanos: 0 },
      mask: { paths: ['local_status', 'ttl'] }
    }
    const wire = encodeProtoMessage(loaded.schema, 'Order', orderPayload)
    assert.deepEqual(decodeProtoMessage(loaded.schema, 'Order', wire), orderPayload)

    // Depth cap test
    const deep = await worker.request('grpc.loadWorkspaceProto', { relativePath: 'deep/d0.proto' })
    assert.ok(deep.importedFiles.includes('deep/d8.proto'))
    assert.ok(deep.missingImports.includes('d9.proto'))

    // Security containment blocks .., symlink/junction escape, absolute path, and non-.proto
    await assert.rejects(
      () => worker.request('grpc.loadWorkspaceProto', { relativePath: '../escape.proto' }),
      /traverse|workspace/i
    )
    await assert.rejects(
      () => worker.request('grpc.loadWorkspaceProto', { relativePath: 'linked-out/escape.proto' }),
      /outside|workspace/i
    )
    await assert.rejects(
      () =>
        worker.request('grpc.loadWorkspaceProto', {
          relativePath: path.join(outsideDir, 'escape.proto')
        }),
      /relative/i
    )
    await assert.rejects(
      () => worker.request('grpc.loadWorkspaceProto', { relativePath: 'notes.txt' }),
      /\.proto/i
    )

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(wsDir, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('grpc.reflect executes zero-dep HTTP/2 Server Reflection v1 with transitive file_by_filename + WKT fallback and auto-falls back to v1alpha on UNIMPLEMENTED (12)', async () => {
  // Construct real binary FileDescriptorProto payloads for common.proto and orders.proto
  const commonTagMsg = Buffer.concat([
    fdpStringField(1, 'Tag'),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'key'), fdpVarintField(3, 1), fdpVarintField(4, 1), fdpVarintField(5, 9)])),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'val'), fdpVarintField(3, 2), fdpVarintField(4, 1), fdpVarintField(5, 9)]))
  ])
  const commonKindEnum = Buffer.concat([
    fdpStringField(1, 'Kind'),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'STANDARD'), fdpVarintField(2, 0)])),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'EXPRESS'), fdpVarintField(2, 1)]))
  ])
  const commonFdp = Buffer.concat([
    fdpStringField(1, 'common.proto'),
    fdpStringField(2, 'acme.common'),
    fdpBytesField(4, commonTagMsg),
    fdpBytesField(5, commonKindEnum),
    fdpStringField(12, 'proto3')
  ])

  const labelsMapEntry = Buffer.concat([
    fdpStringField(1, 'LabelsEntry'),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'key'), fdpVarintField(3, 1), fdpVarintField(4, 1), fdpVarintField(5, 9)])),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'value'), fdpVarintField(3, 2), fdpVarintField(4, 1), fdpVarintField(5, 9)])),
    fdpBytesField(7, fdpVarintField(7, 1)) // MessageOptions.map_entry = true
  ])
  const orderReqMsg = Buffer.concat([
    fdpStringField(1, 'OrderReq'),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'id'), fdpVarintField(3, 1), fdpVarintField(4, 1), fdpVarintField(5, 9)])),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'tag'), fdpVarintField(3, 2), fdpVarintField(4, 1), fdpVarintField(5, 11), fdpStringField(6, '.acme.common.Tag')])),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'kind'), fdpVarintField(3, 3), fdpVarintField(4, 1), fdpVarintField(5, 14), fdpStringField(6, '.acme.common.Kind')])),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'labels'), fdpVarintField(3, 4), fdpVarintField(4, 3), fdpVarintField(5, 11), fdpStringField(6, '.acme.orders.OrderReq.LabelsEntry')])),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'created_at'), fdpVarintField(3, 5), fdpVarintField(4, 1), fdpVarintField(5, 11), fdpStringField(6, '.google.protobuf.Timestamp')])),
    fdpBytesField(3, labelsMapEntry)
  ])
  const orderResMsg = Buffer.concat([
    fdpStringField(1, 'OrderRes'),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'accepted'), fdpVarintField(3, 1), fdpVarintField(4, 1), fdpVarintField(5, 8)]))
  ])
  const orderSvc = Buffer.concat([
    fdpStringField(1, 'OrderService'),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'Create'), fdpStringField(2, '.acme.orders.OrderReq'), fdpStringField(3, '.acme.orders.OrderRes')])),
    fdpBytesField(2, Buffer.concat([fdpStringField(1, 'Watch'), fdpStringField(2, '.acme.orders.OrderReq'), fdpStringField(3, '.acme.orders.OrderRes'), fdpVarintField(6, 1)]))
  ])
  const unknownGroup = Buffer.concat([
    encodeTestVarint((77 << 3) | 3),
    fdpStringField(1, 'proto2-group-skip'),
    encodeTestVarint((77 << 3) | 4)
  ])
  const ordersFdp = Buffer.concat([
    fdpStringField(1, 'orders.proto'),
    fdpStringField(2, 'acme.orders'),
    fdpStringField(3, 'common.proto'),
    fdpStringField(3, 'google/protobuf/timestamp.proto'),
    fdpBytesField(4, orderReqMsg),
    fdpBytesField(4, orderResMsg),
    fdpBytesField(6, orderSvc),
    unknownGroup,
    fdpStringField(12, 'proto3')
  ])

  // Direct FileDescriptorProto unit spot check
  const directDecoded = decodeFileDescriptorProtoWithDeps(new Uint8Array(ordersFdp))
  assert.equal(directDecoded.name, 'orders.proto')
  assert.deepEqual(directDecoded.dependencies, ['common.proto', 'google/protobuf/timestamp.proto'])
  assert.equal(decodeFileDescriptorProtoBytes(new Uint8Array(commonFdp)).pkg, 'acme.common')

  const reflectionSchema = parseProtoSchema(`syntax = "proto3";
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
message FileDescriptorResponse { repeated bytes file_descriptor_proto = 1; }
message ListServiceResponse { repeated ServiceResponse service = 1; }
message ServiceResponse { string name = 1; }
message ErrorResponse { int32 error_code = 1; string error_message = 2; }
`)

  let v1Enabled = true
  const seenPaths: string[] = []
  const seenFilenames: string[] = []
  let seenAuthMeta = ''

  const h2Srv = http2.createServer()
  h2Srv.on('stream', (stream, headers) => {
    const reqPath = String(headers[':path'] || '')
    seenPaths.push(reqPath)
    seenAuthMeta = String(headers.authorization || '')

    if (reqPath.includes('.v1.') && !v1Enabled) {
      stream.respond(
        {
          ':status': 200,
          'content-type': 'application/grpc',
          'grpc-status': '12',
          'grpc-message': 'v1%20unimplemented'
        },
        { endStream: true }
      )
      return
    }

    stream.respond(
      { ':status': 200, 'content-type': 'application/grpc' },
      { waitForTrailers: true }
    )
    stream.on('wantTrailers', () => {
      stream.sendTrailers({ 'grpc-status': '0' })
    })

    let rx: Buffer = Buffer.alloc(0)
    stream.on('data', (chunk: Buffer) => {
      rx = rx.byteLength === 0 ? chunk : Buffer.concat([rx, chunk])
      while (rx.byteLength >= 5) {
        const len = rx.readUInt32BE(1)
        if (rx.byteLength < 5 + len) break
        const msgBuf = rx.subarray(5, 5 + len)
        rx = rx.subarray(5 + len)

        const reqMsg = decodeProtoMessage(
          reflectionSchema,
          'ServerReflectionRequest',
          new Uint8Array(msgBuf)
        )
        let respObj: Record<string, unknown>
        if (reqMsg.list_services) {
          respObj = {
            valid_host: '127.0.0.1',
            list_services_response: {
              service: [
                { name: 'grpc.reflection.v1.ServerReflection' },
                { name: 'acme.orders.OrderService' }
              ]
            }
          }
        } else if (reqMsg.file_containing_symbol === 'acme.orders.OrderService') {
          respObj = {
            valid_host: '127.0.0.1',
            file_descriptor_response: {
              file_descriptor_proto: [ordersFdp.toString('base64')]
            }
          }
        } else if (typeof reqMsg.file_by_filename === 'string') {
          seenFilenames.push(reqMsg.file_by_filename)
          if (reqMsg.file_by_filename === 'common.proto') {
            respObj = {
              valid_host: '127.0.0.1',
              file_descriptor_response: {
                file_descriptor_proto: [commonFdp.toString('base64')]
              }
            }
          } else {
            // Simulate server omitting built-in WKT so client falls back to WELL_KNOWN_PROTO_SOURCES
            respObj = {
              valid_host: '127.0.0.1',
              error_response: { error_code: 5, error_message: 'File not found' }
            }
          }
        } else {
          respObj = {
            valid_host: '127.0.0.1',
            error_response: { error_code: 5, error_message: 'Unknown reflection request' }
          }
        }

        const encodedResp = encodeProtoMessage(
          reflectionSchema,
          'ServerReflectionResponse',
          respObj
        )
        stream.write(frameGrpcPayload(encodedResp))
      }
    })
    stream.on('end', () => {
      stream.end()
    })
  })

  await new Promise<void>((r) => h2Srv.listen(0, '127.0.0.1', r))
  const port = (h2Srv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-refl', branch: 'main', displayName: 'refl', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    await worker.request('secret.set', { key: 'REFL_TOK', value: 'refl-secret-7' })

    // 1. Reflection v1 + transitive file_by_filename + built-in WKT fallback
    const v1Res = await worker.request('grpc.reflect', {
      targetUrl: `http://127.0.0.1:${port}`,
      metadata: { authorization: 'Bearer {{REFL_TOK}}' }
    })
    assert.equal(v1Res.reflectionVersion, 'v1')
    assert.equal(seenAuthMeta, 'Bearer refl-secret-7')
    assert.deepEqual(v1Res.services, ['acme.orders.OrderService'])
    assert.ok(seenFilenames.includes('common.proto'))
    assert.ok(seenFilenames.includes('google/protobuf/timestamp.proto'))
    assert.ok(v1Res.schema.messages['acme.common.Tag'])
    assert.ok(v1Res.schema.enums['acme.common.Kind'])
    assert.ok(v1Res.schema.messages['google.protobuf.Timestamp'])
    const labelsField = v1Res.schema.messages['acme.orders.OrderReq'].fields.find(
      (f) => f.name === 'labels'
    )
    assert.equal(labelsField?.type, 'map')
    assert.equal(labelsField?.mapKeyType, 'string')
    assert.equal(labelsField?.mapValType, 'string')
    assert.ok(v1Res.protoPreview.includes('service OrderService'))
    assert.ok(v1Res.protoPreview.includes('stream acme.orders.OrderRes'))

    // Reflected schema must encode & decode messages including transitive deps + WKT + map
    const reqObj = {
      id: 'ord-9',
      tag: { key: 'tier', val: 'gold' },
      kind: 'EXPRESS',
      labels: { env: 'prod', region: 'us' },
      created_at: { seconds: 1700000100, nanos: 9 }
    }
    const reqWire = encodeProtoMessage(v1Res.schema, 'acme.orders.OrderReq', reqObj)
    assert.deepEqual(decodeProtoMessage(v1Res.schema, 'acme.orders.OrderReq', reqWire), reqObj)

    // 2. Automatic v1alpha fallback when v1 returns UNIMPLEMENTED (12)
    v1Enabled = false
    seenPaths.length = 0
    const alphaRes = await worker.request('grpc.reflect', {
      targetUrl: `http://127.0.0.1:${port}`
    })
    assert.equal(alphaRes.reflectionVersion, 'v1alpha')
    assert.equal(seenPaths[0], '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo')
    assert.equal(seenPaths[1], '/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo')
    assert.deepEqual(alphaRes.services, ['acme.orders.OrderService'])

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => h2Srv.close(() => r()))
  }
})

test('supports all 4 gRPC streaming modes over HTTP/2 (incl. gzip), gRPC-Web binary & base64 text with 0x80 trailers, client/bidi rejection, and gRPC TLS/Custom CA', async () => {
  const streamProto = `syntax = "proto3";
package chat.v1;

message Msg {
  string text = 1;
  int32 seq = 2;
}

service Chat {
  rpc Echo (Msg) returns (Msg);
  rpc Watch (Msg) returns (stream Msg);
  rpc Upload (stream Msg) returns (Msg);
  rpc Talk (stream Msg) returns (stream Msg);
}
`
  const chatSchema = parseProtoSchema(streamProto)

  // 1. Live HTTP/2 server supporting Unary, ServerStream (incl. gzip + split TCP chunk), ClientStream, BidiStream
  const h2Srv = http2.createServer()
  h2Srv.on('stream', (stream, headers) => {
    const rpcPath = String(headers[':path'] || '')
    stream.respond(
      { ':status': 200, 'content-type': 'application/grpc', 'x-srv': 'h2-chat' },
      { waitForTrailers: true }
    )
    stream.on('wantTrailers', () => {
      stream.sendTrailers({ 'grpc-status': '0', 'x-done': 'yes' })
    })

    let rx: Buffer = Buffer.alloc(0)
    const received: Record<string, unknown>[] = []

    const consumeFrames = (onMsg: (m: Record<string, unknown>) => void) => {
      while (rx.byteLength >= 5) {
        const len = rx.readUInt32BE(1)
        if (rx.byteLength < 5 + len) break
        const payload = rx.subarray(5, 5 + len)
        rx = rx.subarray(5 + len)
        onMsg(decodeProtoMessage(chatSchema, 'Msg', new Uint8Array(payload)))
      }
    }

    stream.on('data', (chunk: Buffer) => {
      rx = rx.byteLength === 0 ? chunk : Buffer.concat([rx, chunk])
      if (rpcPath === '/chat.v1.Chat/Talk') {
        consumeFrames((m) => {
          const reply = encodeProtoMessage(chatSchema, 'Msg', {
            text: `bidi:${m.text}`,
            seq: Number(m.seq || 0) * 10
          })
          stream.write(frameGrpcPayload(reply))
        })
      } else {
        consumeFrames((m) => received.push(m))
      }
    })

    stream.on('end', () => {
      if (rpcPath === '/chat.v1.Chat/Watch') {
        const seed = String(received[0]?.text || 'watch')
        const f1 = frameGrpcPayload(encodeProtoMessage(chatSchema, 'Msg', { text: `${seed}-1`, seq: 1 }), false)
        const f2 = frameGrpcPayload(encodeProtoMessage(chatSchema, 'Msg', { text: `${seed}-2-gz`, seq: 2 }), true)
        const f3 = frameGrpcPayload(encodeProtoMessage(chatSchema, 'Msg', { text: `${seed}-3`, seq: 3 }), false)
        // Split frame 1 across chunks to prove incremental LPM framing
        stream.write(f1.subarray(0, 3))
        stream.write(f1.subarray(3))
        stream.write(f2)
        stream.end(f3)
        return
      }
      if (rpcPath === '/chat.v1.Chat/Upload') {
        const joined = received.map((m) => String(m.text || '')).join('+')
        const reply = encodeProtoMessage(chatSchema, 'Msg', { text: joined, seq: received.length })
        stream.end(frameGrpcPayload(reply))
        return
      }
      if (rpcPath === '/chat.v1.Chat/Talk') {
        const done = encodeProtoMessage(chatSchema, 'Msg', { text: 'bidi:fin', seq: 999 })
        stream.end(frameGrpcPayload(done))
        return
      }
      const first = received[0] || {}
      const reply = encodeProtoMessage(chatSchema, 'Msg', {
        text: `unary:${first.text || ''}`,
        seq: Number(first.seq || 0)
      })
      stream.end(frameGrpcPayload(reply))
    })
  })
  await new Promise<void>((r) => h2Srv.listen(0, '127.0.0.1', r))
  const h2Port = (h2Srv.address() as { port: number }).port

  // 2. Live HTTP/1.1 gRPC-Web server (binary `grpc-web` + base64 `grpc-web-text` w/ 0x80 trailer frame)
  const webSrv = http.createServer((req, res) => {
    const bufs: Buffer[] = []
    req.on('data', (c: Buffer) => bufs.push(c))
    req.on('end', () => {
      assert.equal(req.headers['x-grpc-web'], '1')
      const reqCt = String(req.headers['content-type'] || '')
      const isText = reqCt.includes('grpc-web-text')
      const raw = Buffer.concat(bufs)
      const bin = isText ? Buffer.from(raw.toString('ascii'), 'base64') : raw
      const msgLen = bin.readUInt32BE(1)
      const inObj = decodeProtoMessage(chatSchema, 'Msg', new Uint8Array(bin.subarray(5, 5 + msgLen)))

      if (req.url === '/chat.v1.Chat/Watch') {
        const outBin = Buffer.concat([
          frameGrpcPayload(encodeProtoMessage(chatSchema, 'Msg', { text: `web:${inObj.text}:1`, seq: 1 })),
          frameGrpcPayload(encodeProtoMessage(chatSchema, 'Msg', { text: `web:${inObj.text}:2`, seq: 2 }), true),
          frameGrpcWebTrailers({ 'grpc-status': '0', 'x-web-stream': 'ok' })
        ])
        res.writeHead(200, {
          'Content-Type': isText ? 'application/grpc-web-text+proto' : 'application/grpc-web+proto'
        })
        if (isText) {
          // Deliberately split base64 across non-4-byte boundaries (3 chars, 5 chars, remainder)
          const b64 = outBin.toString('base64')
          res.write(b64.slice(0, 3))
          res.write(b64.slice(3, 8))
          res.end(b64.slice(8))
        } else {
          res.end(outBin)
        }
        return
      }

      const respBin = Buffer.concat([
        frameGrpcPayload(
          encodeProtoMessage(chatSchema, 'Msg', {
            text: `${isText ? 'webtext' : 'webbin'}:${inObj.text}`,
            seq: Number(inObj.seq || 0) + 1
          })
        ),
        frameGrpcWebTrailers({
          'grpc-status': '0',
          'x-web-mode': isText ? 'text' : 'binary'
        })
      ])
      res.writeHead(200, {
        'Content-Type': isText ? 'application/grpc-web-text+proto' : 'application/grpc-web+proto'
      })
      res.end(isText ? respBin.toString('base64') : respBin)
    })
  })
  await new Promise<void>((r) => webSrv.listen(0, '127.0.0.1', r))
  const webPort = (webSrv.address() as { port: number }).port

  // 3. Live HTTPS/HTTP2 TLS gRPC server requiring Custom CA when allowInsecureLocalhost=false
  const { certPem, keyPem } = generateLocalhostSelfSignedPem()
  const tlsH2Srv = http2.createSecureServer({ cert: certPem, key: keyPem })
  tlsH2Srv.on('stream', (stream) => {
    const bufs: Buffer[] = []
    stream.on('data', (c: Buffer) => bufs.push(c))
    stream.on('end', () => {
      const raw = Buffer.concat(bufs)
      const len = raw.readUInt32BE(1)
      const inObj = decodeProtoMessage(chatSchema, 'Msg', new Uint8Array(raw.subarray(5, 5 + len)))
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0', 'x-tls': 'verified' }))
      stream.end(
        frameGrpcPayload(encodeProtoMessage(chatSchema, 'Msg', { text: `tls:${inObj.text}`, seq: 7 }))
      )
    })
  })
  await new Promise<void>((r) => tlsH2Srv.listen(0, '127.0.0.1', r))
  const tlsPort = (tlsH2Srv.address() as { port: number }).port

  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-grpc-tls-'))
  fs.writeFileSync(path.join(wsDir, 'ca.pem'), certPem, 'utf8')
  fs.writeFileSync(path.join(wsDir, 'chat.proto'), streamProto, 'utf8')

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-gstream', branch: 'main', displayName: 'gstream', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-gstream', kind: 'folder', name: 'gstream', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: false }
  })
  const worker = await mountWorker(workerModule, { host })

  const eventsFor = (streamId: string) =>
    worker.posts
      .filter((p) => p.event === 'grpc.event' && (p.payload as { streamId?: string })?.streamId === streamId)
      .map((p) => p.payload as { kind: string; payloadJson?: Record<string, unknown>; grpcStatus?: number; trailers?: Record<string, string> })

  try {
    // A. HTTP/2 Server-Streaming (incl. split chunk + gzipped frame)
    const srvOpen = await worker.request('grpc.streamOpen', {
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoText: streamProto,
      serviceName: 'chat.v1.Chat',
      methodName: 'Watch',
      initialPayloadJson: JSON.stringify({ text: 'alpha', seq: 0 })
    })
    assert.equal(srvOpen.mode, 'server')
    await waitForCondition(
      () => eventsFor(srvOpen.streamId).some((e) => e.kind === 'close'),
      3000,
      'server-stream close'
    )
    const srvEvs = eventsFor(srvOpen.streamId)
    const srvMsgs = srvEvs.filter((e) => e.kind === 'message').map((e) => e.payloadJson)
    assert.deepEqual(srvMsgs, [
      { text: 'alpha-1', seq: 1 },
      { text: 'alpha-2-gz', seq: 2 },
      { text: 'alpha-3', seq: 3 }
    ])
    assert.equal(srvEvs.find((e) => e.kind === 'close')?.grpcStatus, 0)
    assert.equal(srvEvs.find((e) => e.kind === 'trailers')?.trailers?.['x-done'], 'yes')

    // B. HTTP/2 Client-Streaming
    const cliOpen = await worker.request('grpc.streamOpen', {
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoText: streamProto,
      serviceName: 'chat.v1.Chat',
      methodName: 'Upload'
    })
    assert.equal(cliOpen.mode, 'client')
    await worker.request('grpc.streamSend', { streamId: cliOpen.streamId, payloadJson: JSON.stringify({ text: 'a', seq: 1 }) })
    await worker.request('grpc.streamSend', { streamId: cliOpen.streamId, payloadJson: JSON.stringify({ text: 'b', seq: 2 }) })
    await worker.request('grpc.streamSend', { streamId: cliOpen.streamId, payloadJson: JSON.stringify({ text: 'c', seq: 3 }) })
    await worker.request('grpc.streamHalfClose', { streamId: cliOpen.streamId })
    await waitForCondition(
      () => eventsFor(cliOpen.streamId).some((e) => e.kind === 'close'),
      3000,
      'client-stream close'
    )
    const cliEvs = eventsFor(cliOpen.streamId)
    assert.deepEqual(cliEvs.find((e) => e.kind === 'message')?.payloadJson, { text: 'a+b+c', seq: 3 })
    assert.equal(cliEvs.find((e) => e.kind === 'close')?.grpcStatus, 0)

    // C. HTTP/2 Bidi-Streaming + interactive send/receive + halfClose
    const bidiOpen = await worker.request('grpc.streamOpen', {
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoText: streamProto,
      serviceName: 'chat.v1.Chat',
      methodName: 'Talk'
    })
    assert.equal(bidiOpen.mode, 'bidi')
    await worker.request('grpc.streamSend', { streamId: bidiOpen.streamId, payloadJson: JSON.stringify({ text: 'one', seq: 1 }) })
    await waitForCondition(
      () => eventsFor(bidiOpen.streamId).filter((e) => e.kind === 'message').length >= 1,
      3000,
      'bidi first echo'
    )
    await worker.request('grpc.streamSend', { streamId: bidiOpen.streamId, payloadJson: JSON.stringify({ text: 'two', seq: 2 }) })
    await waitForCondition(
      () => eventsFor(bidiOpen.streamId).filter((e) => e.kind === 'message').length >= 2,
      3000,
      'bidi second echo'
    )
    await worker.request('grpc.streamHalfClose', { streamId: bidiOpen.streamId })
    await waitForCondition(
      () => eventsFor(bidiOpen.streamId).some((e) => e.kind === 'close'),
      3000,
      'bidi close'
    )
    const bidiMsgs = eventsFor(bidiOpen.streamId)
      .filter((e) => e.kind === 'message')
      .map((e) => e.payloadJson)
    assert.deepEqual(bidiMsgs, [
      { text: 'bidi:one', seq: 10 },
      { text: 'bidi:two', seq: 20 },
      { text: 'bidi:fin', seq: 999 }
    ])

    // Explicit streamClose emits CANCELLED (1)
    const cancelOpen = await worker.request('grpc.streamOpen', {
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoText: streamProto,
      serviceName: 'chat.v1.Chat',
      methodName: 'Talk'
    })
    await worker.request('grpc.streamClose', { streamId: cancelOpen.streamId })
    assert.equal(eventsFor(cancelOpen.streamId).find((e) => e.kind === 'close')?.grpcStatus, 1)

    // D. gRPC-Web binary + gRPC-Web text (base64 + 0x80 trailer frame) + server-streaming + client/bidi rejection
    const webBin = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${webPort}`,
      protoText: streamProto,
      serviceName: 'chat.v1.Chat',
      methodName: 'Echo',
      payloadJson: JSON.stringify({ text: 'hi', seq: 4 }),
      transport: 'grpc-web'
    })
    assert.equal(webBin.ok, true)
    assert.deepEqual(webBin.responseJson, { text: 'webbin:hi', seq: 5 })
    assert.equal(webBin.trailers['x-web-mode'], 'binary')

    const webText = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${webPort}`,
      protoText: streamProto,
      serviceName: 'chat.v1.Chat',
      methodName: 'Echo',
      payloadJson: JSON.stringify({ text: 'hello', seq: 9 }),
      transport: 'grpc-web-text'
    })
    assert.equal(webText.ok, true)
    assert.deepEqual(webText.responseJson, { text: 'webtext:hello', seq: 10 })
    assert.equal(webText.trailers['x-web-mode'], 'text')

    const webStream = await worker.request('grpc.streamOpen', {
      targetUrl: `http://127.0.0.1:${webPort}`,
      protoText: streamProto,
      serviceName: 'chat.v1.Chat',
      methodName: 'Watch',
      initialPayloadJson: JSON.stringify({ text: 'b64', seq: 0 }),
      transport: 'grpc-web-text'
    })
    await waitForCondition(
      () => eventsFor(webStream.streamId).some((e) => e.kind === 'close'),
      3000,
      'grpc-web-text server-stream close'
    )
    const webStreamEvs = eventsFor(webStream.streamId)
    assert.deepEqual(
      webStreamEvs.filter((e) => e.kind === 'message').map((e) => e.payloadJson),
      [
        { text: 'web:b64:1', seq: 1 },
        { text: 'web:b64:2', seq: 2 }
      ]
    )
    assert.equal(webStreamEvs.find((e) => e.kind === 'trailers')?.trailers?.['x-web-stream'], 'ok')

    for (const transport of ['grpc-web', 'grpc-web-text'] as const) {
      for (const methodName of ['Upload', 'Talk']) {
        await assert.rejects(
          () =>
            worker.request('grpc.streamOpen', {
              targetUrl: `http://127.0.0.1:${webPort}`,
              protoText: streamProto,
              serviceName: 'chat.v1.Chat',
              methodName,
              transport
            }),
          /client-streaming|bidirectional-streaming/i
        )
      }
    }

    // E. gRPC TLS with Custom CA + protoFilePath
    const tlsUntrusted = await worker.request('grpc.call', {
      targetUrl: `https://127.0.0.1:${tlsPort}`,
      protoFilePath: 'chat.proto',
      serviceName: 'chat.v1.Chat',
      methodName: 'Echo',
      payloadJson: JSON.stringify({ text: 'untrusted', seq: 1 })
    })
    assert.equal(tlsUntrusted.ok, false)

    await worker.request('env.saveCustom', { name: 'tls-env', variables: {} })
    await worker.request('env.saveNetworkOverride', {
      name: 'tls-env',
      override: { customCaPath: 'ca.pem' }
    })
    const tlsVerified = await worker.request('grpc.call', {
      targetUrl: `https://127.0.0.1:${tlsPort}`,
      protoFilePath: 'chat.proto',
      serviceName: 'chat.v1.Chat',
      methodName: 'Echo',
      payloadJson: JSON.stringify({ text: 'trusted', seq: 1 }),
      envName: 'tls-env'
    })
    assert.equal(tlsVerified.ok, true, tlsVerified.error || 'Expected custom CA TLS call to succeed')
    assert.deepEqual(tlsVerified.responseJson, { text: 'tls:trusted', seq: 7 })
    assert.equal(tlsVerified.trailers['x-tls'], 'verified')

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    webSrv.closeAllConnections?.()
    await new Promise<void>((r) => webSrv.close(() => r()))
    await new Promise<void>((r) => h2Srv.close(() => r()))
    await new Promise<void>((r) => tlsH2Srv.close(() => r()))
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})

test('supports GraphQL introspect subscriptions + graphql-transport-ws lifecycle, WS subprotocols, SSE Last-Event-ID, MCP 202 notifications, and MCP smoke export scrubbing', async () => {
  // 1. HTTP server for GraphQL introspection (with Subscription root), SSE id:/Last-Event-ID, and MCP 202 notification
  let seenLastEventId = ''
  let seenMcpNotificationHasId: boolean | null = null
  const httpSrv = http.createServer((req, res) => {
    const bufs: Buffer[] = []
    req.on('data', (c: Buffer) => bufs.push(c))
    req.on('end', () => {
      if (req.url === '/graphql') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            data: {
              __schema: {
                queryType: { name: 'Query' },
                mutationType: { name: 'Mutation' },
                subscriptionType: { name: 'Subscription' },
                types: [
                  {
                    kind: 'OBJECT',
                    name: 'Query',
                    fields: [{ name: 'ping', args: [], type: { kind: 'SCALAR', name: 'String' } }]
                  },
                  {
                    kind: 'OBJECT',
                    name: 'Mutation',
                    fields: []
                  },
                  {
                    kind: 'OBJECT',
                    name: 'Subscription',
                    fields: [
                      {
                        name: 'onMessage',
                        description: 'Live messages',
                        args: [{ name: 'channel', type: { kind: 'NON_NULL', ofType: { kind: 'SCALAR', name: 'String' } } }],
                        type: { kind: 'OBJECT', name: 'ChatMessage' }
                      }
                    ]
                  },
                  {
                    kind: 'OBJECT',
                    name: 'ChatMessage',
                    fields: [{ name: 'text', args: [], type: { kind: 'SCALAR', name: 'String' } }]
                  }
                ]
              }
            }
          })
        )
        return
      }
      if (req.url === '/sse') {
        seenLastEventId = String(req.headers['last-event-id'] || '')
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('event: tick\nid: evt-10\ndata: first\n\n')
        res.write('event: tick\nid: bad\0null\ndata: ignore-null-id\n\n')
        res.write('event: tick\nid: evt-11\ndata: second\n\n')
        res.end()
        return
      }
      if (req.url === '/mcp') {
        const rpc = JSON.parse(Buffer.concat(bufs).toString('utf8')) as Record<string, unknown>
        if (rpc.method === 'notifications/initialized') {
          seenMcpNotificationHasId = 'id' in rpc
          res.writeHead(202, { 'Mcp-Session-Id': 'sess-202' })
          res.end()
          return
        }
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => httpSrv.listen(0, '127.0.0.1', r))
  const httpPort = (httpSrv.address() as { port: number }).port

  // 2. Live WebSocket server supporting BOTH graphql-transport-ws and custom subprotocol negotiation
  let seenGqlWsProto = ''
  let seenGqlWsAuth = ''
  let seenGqlConnParams: unknown = null
  let seenGqlSubscribe: Record<string, unknown> | null = null
  let seenGqlPongPayload: unknown = null
  let seenClientComplete = false
  let gqlSubMode: 'complete' | 'hold' = 'complete'

  const wsSrv = createMinimalWsServer((client) => {
    const reqUrl = client.req.url || ''
    const reqProto = String(client.req.headers['sec-websocket-protocol'] || '')
    if (reqUrl.startsWith('/gql-ws')) {
      seenGqlWsProto = reqProto
      seenGqlWsAuth = String(client.req.headers.authorization || '')
      client.onMessage((raw) => {
        const msg = JSON.parse(raw) as { id?: string; type?: string; payload?: unknown }
        if (msg.type === 'connection_init') {
          seenGqlConnParams = msg.payload
          client.sendText(JSON.stringify({ type: 'connection_ack' }))
        } else if (msg.type === 'subscribe') {
          seenGqlSubscribe = (msg.payload || {}) as Record<string, unknown>
          client.sendText(JSON.stringify({ type: 'ping', payload: { beat: 42 } }))
        } else if (msg.type === 'pong') {
          seenGqlPongPayload = msg.payload
          client.sendText(
            JSON.stringify({
              id: '1',
              type: 'next',
              payload: { data: { onMessage: { text: 'hello-gql-sub' } } }
            })
          )
          if (gqlSubMode === 'complete') {
            client.sendText(JSON.stringify({ id: '1', type: 'complete' }))
          }
        } else if (msg.type === 'complete') {
          seenClientComplete = true
        }
      })
      return { protocol: 'graphql-transport-ws' }
    }

    const offered = reqProto.split(',').map((s) => s.trim())
    const chosen = offered.includes('chat.v2') ? 'chat.v2' : offered[0]
    client.onMessage((txt) => client.sendText(`echo:${txt}`))
    return chosen ? { protocol: chosen } : undefined
  })
  await new Promise<void>((r) => wsSrv.server.listen(0, '127.0.0.1', r))
  const wsPort = (wsSrv.server.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-sub', branch: 'main', displayName: 'sub', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    await worker.request('secret.set', { key: 'GQL_SUB_TOK', value: 'sub-secret-88' })

    // A. graphql.introspect populates subscriptions and omits Subscription from types
    const schema = await worker.request('graphql.introspect', {
      url: `http://127.0.0.1:${httpPort}/graphql`
    })
    assert.equal(schema.subscriptions?.length, 1)
    assert.equal(schema.subscriptions?.[0].name, 'onMessage')
    assert.deepEqual(schema.subscriptions?.[0].args, [{ name: 'channel', type: 'String!' }])
    assert.equal(schema.subscriptions?.[0].returnType, 'ChatMessage')
    assert.ok(!schema.types.some((t) => t.name === 'Subscription'))
    assert.ok(schema.types.some((t) => t.name === 'ChatMessage'))

    // B. GraphQL graphql-transport-ws full handshake: init -> ack -> subscribe -> ping/pong -> next -> complete
    const started = await worker.request('graphql.subStart', {
      url: `http://127.0.0.1:${wsPort}/gql-ws`,
      query: 'subscription OnMsg($ch: String!) { onMessage(channel: $ch) { text } }',
      variables: { ch: 'general' },
      operationName: 'OnMsg',
      auth: { type: 'bearer', token: '{{GQL_SUB_TOK}}' },
      connectionParams: { apiToken: '{{GQL_SUB_TOK}}' }
    })
    const subEvents = () =>
      worker.posts
        .filter(
          (p) =>
            p.event === 'graphql.subEvent' &&
            (p.payload as { subscriptionId?: string })?.subscriptionId === started.subscriptionId
        )
        .map((p) => p.payload as { kind: string; data?: string })

    await waitForCondition(
      () => subEvents().some((e) => e.kind === 'complete'),
      3000,
      'graphql subscription complete'
    )
    assert.equal(seenGqlWsProto, 'graphql-transport-ws')
    assert.equal(seenGqlWsAuth, 'Bearer sub-secret-88')
    assert.deepEqual(seenGqlConnParams, { apiToken: 'sub-secret-88' })
    assert.equal((seenGqlSubscribe as unknown as { operationName?: string } | null)?.operationName, 'OnMsg')
    assert.deepEqual(seenGqlPongPayload, { beat: 42 })
    assert.deepEqual(
      subEvents().map((e) => e.kind).filter((k) => k !== 'closed'),
      ['connecting', 'connected', 'next', 'complete']
    )
    assert.ok((subEvents().find((e) => e.kind === 'next')?.data || '').includes('hello-gql-sub'))

    // Verify graphql.subStop sends client { id: '1', type: 'complete' }
    gqlSubMode = 'hold'
    const held = await worker.request('graphql.subStart', {
      url: `http://127.0.0.1:${wsPort}/gql-ws`,
      query: 'subscription Hold { onMessage(channel: "x") { text } }'
    })
    await waitForCondition(
      () =>
        worker.posts.some(
          (p) =>
            p.event === 'graphql.subEvent' &&
            (p.payload as { subscriptionId?: string; kind?: string })?.subscriptionId === held.subscriptionId &&
            (p.payload as { kind?: string })?.kind === 'next'
        ),
      3000,
      'held subscription next'
    )
    await worker.request('graphql.subStop', { subscriptionId: held.subscriptionId })
    await waitForCondition(() => seenClientComplete, 2000, 'client complete frame on subStop')

    // C. WS subprotocol negotiation via stream.connect
    const wsConn = await worker.request('stream.connect', {
      kind: 'ws',
      url: `ws://127.0.0.1:${wsPort}/chat`,
      protocols: ['chat.v1', 'chat.v2']
    })
    await waitForCondition(
      () =>
        worker.posts.some(
          (p) =>
            p.event === 'stream.status' &&
            (p.payload as { connectionId?: string; state?: string })?.connectionId === wsConn.connectionId &&
            (p.payload as { state?: string })?.state === 'open'
        ),
      3000,
      'ws subprotocol open'
    )
    const openStatus = worker.posts.find(
      (p) =>
        p.event === 'stream.status' &&
        (p.payload as { connectionId?: string; state?: string })?.connectionId === wsConn.connectionId &&
        (p.payload as { state?: string })?.state === 'open'
    )?.payload as { protocol?: string }
    assert.equal(openStatus.protocol, 'chat.v2')
    await worker.request('stream.disconnect', { connectionId: wsConn.connectionId })

    // D. SSE id: tracking, null-byte id ignore, and Last-Event-ID resume header
    const sseConn = await worker.request('stream.connect', {
      kind: 'sse',
      url: `http://127.0.0.1:${httpPort}/sse`,
      lastEventId: 'evt-9'
    })
    await waitForCondition(
      () =>
        worker.posts.some(
          (p) =>
            p.event === 'stream.status' &&
            (p.payload as { connectionId?: string; state?: string })?.connectionId === sseConn.connectionId &&
            (p.payload as { state?: string })?.state === 'closed'
        ),
      3000,
      'sse closed'
    )
    assert.equal(seenLastEventId, 'evt-9')
    const sseMsgs = worker.posts
      .filter(
        (p) =>
          p.event === 'stream.message' &&
          (p.payload as { connectionId?: string; direction?: string })?.connectionId === sseConn.connectionId &&
          (p.payload as { direction?: string })?.direction === 'in'
      )
      .map((p) => p.payload as { data: string; eventId?: string })
    assert.deepEqual(
      sseMsgs.map((m) => ({ data: m.data, eventId: m.eventId })),
      [
        { data: 'first', eventId: 'evt-10' },
        { data: 'ignore-null-id', eventId: 'evt-10' },
        { data: 'second', eventId: 'evt-11' }
      ]
    )
    const sseClosed = worker.posts
      .filter(
        (p) =>
          p.event === 'stream.status' &&
          (p.payload as { connectionId?: string })?.connectionId === sseConn.connectionId
      )
      .pop()?.payload as { lastEventId?: string }
    assert.equal(sseClosed.lastEventId, 'evt-11')

    // E. MCP 202 notification (omits id) + generateMcpSmokeHttp secret scrubbing
    const notifRes = await worker.request('mcp.call', {
      url: `http://127.0.0.1:${httpPort}/mcp`,
      method: 'notifications/initialized',
      sessionId: 'sess-202'
    })
    assert.equal(notifRes.ok, true)
    assert.equal(notifRes.status, 202)
    assert.equal(notifRes.result, null)
    assert.equal(notifRes.sessionId, 'sess-202')
    assert.equal(seenMcpNotificationHasId, false)

    const smokeHttp = generateMcpSmokeHttp(
      'https://mcp.example.com/mcp',
      'Authorization: Bearer RAW_MCP_BEARER_99\nX-Api-Key: RAW_MCP_KEY_88\nX-Tenant: acme',
      [
        {
          name: 'search_docs',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              limit: { type: 'integer', minimum: 5 }
            }
          }
        }
      ],
      'DemoMCP 1.0'
    )
    assert.ok(smokeHttp.includes('### 1. MCP Initialize'))
    assert.ok(smokeHttp.includes('### 2. MCP List Tools'))
    assert.ok(smokeHttp.includes('### 3. MCP Call Tool: search_docs'))
    assert.ok(smokeHttp.includes('Authorization: Bearer {{MCP_TOKEN}}'))
    assert.ok(smokeHttp.includes('X-Api-Key: {{MCP_TOKEN}}'))
    assert.ok(smokeHttp.includes('X-Tenant: acme'))
    assert.ok(!smokeHttp.includes('RAW_MCP_BEARER_99'))
    assert.ok(!smokeHttp.includes('RAW_MCP_KEY_88'))

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await wsSrv.closeAll()
    httpSrv.closeAllConnections?.()
    await new Promise<void>((r) => httpSrv.close(() => r()))
  }
})

test('Local Recording Proxy captures and scrubs HTTP traffic, blocks 508 self-loops, tunnels HTTPS CONNECT, caps status <140KiB, exports filtered .http, and tears down cleanly on deactivate()', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-recproxy-'))
  const { certPem, keyPem } = generateLocalhostSelfSignedPem()
  fs.writeFileSync(path.join(wsDir, 'ca.pem'), certPem, 'utf8')

  let seenHopHeader = ''
  const targetHttp = http.createServer((req, res) => {
    const bufs: Buffer[] = []
    req.on('data', (c: Buffer) => bufs.push(c))
    req.on('end', () => {
      seenHopHeader = String(req.headers['x-orca-proxy-hop'] || '')
      if (req.url === '/static/bundle.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' })
        res.end('window.boot = true;')
        return
      }
      if (req.url === '/assets/logo.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
        return
      }
      if (req.url?.startsWith('/big/')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('X'.repeat(16 * 1024))
        return
      }
      res.writeHead(201, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'sid=RAW_PROXY_COOKIE_3; Path=/; HttpOnly'
      })
      res.end(
        JSON.stringify({
          created: true,
          access_token: 'RAW_PROXY_RESP_TOK_2',
          item: JSON.parse(Buffer.concat(bufs).toString('utf8') || '{}').item || ''
        })
      )
    })
  })
  await new Promise<void>((r) => targetHttp.listen(0, '127.0.0.1', r))
  const targetHttpPort = (targetHttp.address() as { port: number }).port

  const targetHttps = https.createServer({ cert: certPem, key: keyPem }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ tunneled: true }))
  })
  await new Promise<void>((r) => targetHttps.listen(0, '127.0.0.1', r))
  const targetHttpsPort = (targetHttps.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-px', branch: 'main', displayName: 'px', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-px', kind: 'folder', name: 'px', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true },
      'editor.open': { opened: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: false }
  })
  const worker = await mountWorker(workerModule, { host })

  const sendViaProxy = (
    proxyPort: number,
    targetUrl: string,
    method = 'GET',
    headers: Record<string, string> = {},
    body = ''
  ) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: proxyPort, path: targetUrl, method, headers },
        (res) => {
          const bufs: Buffer[] = []
          res.on('data', (c: Buffer) => bufs.push(c))
          res.on('end', () =>
            resolve({ status: res.statusCode || 0, body: Buffer.concat(bufs).toString('utf8') })
          )
        }
      )
      req.on('error', reject)
      if (body) req.write(body)
      req.end()
    })

  const sendRawConnect = (proxyPort: number, target: string, extraHeaders = '') =>
    new Promise<string>((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${extraHeaders}\r\n`)
      })
      let out = ''
      sock.on('data', (c: Buffer) => {
        out += c.toString('utf8')
      })
      sock.on('end', () => resolve(out))
      sock.on('error', reject)
    })

  try {
    // 1. Start recording proxy
    const started = await worker.request('proxy.start', { port: 0 })
    assert.equal(started.running, true)
    assert.ok(started.port && started.port > 0)
    assert.equal(started.url, `http://127.0.0.1:${started.port}`)
    const proxyPort = started.port!

    // 2. HTTP forward capture + secret scrubbing across URL, headers, and bodies
    const fwd = await sendViaProxy(
      proxyPort,
      `http://127.0.0.1:${targetHttpPort}/api/orders?api_key=RAW_PROXY_URL_1&page=2`,
      'POST',
      {
        Authorization: 'Bearer RAW_PROXY_HDR_4',
        'Content-Type': 'application/json'
      },
      JSON.stringify({ password: 'RAW_PROXY_BODY_5', item: 'gpu' })
    )
    assert.equal(fwd.status, 201)
    assert.equal(seenHopHeader, '1')
    assert.equal(JSON.parse(fwd.body).item, 'gpu')

    await waitForCondition(
      () => worker.posts.some((p) => p.event === 'proxy.hit'),
      2000,
      'proxy.hit event'
    )
    const statusAfterApi = await worker.request('proxy.status')
    assert.equal(statusAfterApi.entries.length, 1)
    const apiEntry = statusAfterApi.entries[0]
    assert.equal(apiEntry.kind, 'http')
    assert.equal(apiEntry.status, 201)
    assert.ok(apiEntry.url.includes('page=2'))
    const entryBlob = JSON.stringify(apiEntry)
    for (const secret of [
      'RAW_PROXY_URL_1',
      'RAW_PROXY_RESP_TOK_2',
      'RAW_PROXY_COOKIE_3',
      'RAW_PROXY_HDR_4',
      'RAW_PROXY_BODY_5'
    ]) {
      assert.ok(!entryBlob.includes(secret), `Recording proxy leaked secret: ${secret}`)
    }

    // 3. 508 Loop Detected on HTTP self-loop, X-Orca-Proxy-Hop, and CONNECT self-loop
    assert.equal((await sendViaProxy(proxyPort, `http://127.0.0.1:${proxyPort}/self`)).status, 508)
    assert.equal((await sendViaProxy(proxyPort, `http://localhost:${proxyPort}/self`)).status, 508)
    assert.equal(
      (
        await sendViaProxy(proxyPort, `http://127.0.0.1:${targetHttpPort}/api/orders`, 'GET', {
          'X-Orca-Proxy-Hop': '1'
        })
      ).status,
      508
    )
    assert.ok((await sendRawConnect(proxyPort, `127.0.0.1:${proxyPort}`)).startsWith('HTTP/1.1 508'))
    assert.ok((await sendRawConnect(proxyPort, `localhost:${proxyPort}`)).startsWith('HTTP/1.1 508'))
    assert.ok(
      (
        await sendRawConnect(
          proxyPort,
          `127.0.0.1:${targetHttpsPort}`,
          'X-Orca-Proxy-Hop: 1\r\n'
        )
      ).startsWith('HTTP/1.1 508')
    )

    // 4. Transparent HTTPS CONNECT tunneling through recording proxy
    const tunnelRes = await executeHttpRequest(
      {
        id: 'px-https',
        name: 'Tunnel HTTPS',
        method: 'GET',
        url: `https://127.0.0.1:${targetHttpsPort}/secure`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        timeoutMs: 5000,
        followRedirects: false,
        allowInsecureLocalhost: false,
        workspaceRoot: wsDir,
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        customCaPath: 'ca.pem'
      }
    )
    assert.equal(tunnelRes.response.status, 200, tunnelRes.response.error || 'CONNECT tunnel failed')
    assert.deepEqual(JSON.parse(tunnelRes.response.body), { tunneled: true })

    // 5. Static asset filtering + # @expect status in proxy.exportHttp
    assert.equal((await sendViaProxy(proxyPort, `http://127.0.0.1:${targetHttpPort}/static/bundle.js`)).status, 200)
    assert.equal((await sendViaProxy(proxyPort, `http://127.0.0.1:${targetHttpPort}/assets/logo.png`)).status, 200)

    const expFiltered = await worker.request('proxy.exportHttp', {
      fileName: 'captured-api.http',
      overwrite: true
    })
    assert.equal(expFiltered.count, 1)
    assert.equal(expFiltered.relativePath, 'captured-api.http')
    assert.equal(expFiltered.opened, true)
    const exportedText = fs.readFileSync(path.join(wsDir, 'captured-api.http'), 'utf8')
    assert.ok(exportedText.includes('# @expect status 201'))
    assert.ok(exportedText.includes('POST http://127.0.0.1:'))
    assert.ok(!exportedText.includes('bundle.js'))
    assert.ok(!exportedText.includes('logo.png'))
    assert.ok(!exportedText.includes('CONNECT '))
    assert.ok(!exportedText.includes('RAW_PROXY_HDR_4'))

    const expAll = await worker.request('proxy.exportHttp', {
      fileName: 'captured-all.http',
      excludeStatic: false,
      overwrite: true
    })
    assert.equal(expAll.count, 3)

    // 6. getStatus() strictly stays < 140 KiB even under heavy response volume
    const capProxy = new RecordingProxyServer()
    const capSt = await capProxy.start({ port: 0 })
    try {
      for (let i = 0; i < 14; i++) {
        const r = await sendViaProxy(capSt.port!, `http://127.0.0.1:${targetHttpPort}/big/${i}`)
        assert.equal(r.status, 200)
      }
      const heavyStatus = capProxy.getStatus()
      assert.equal(heavyStatus.totalCaptured, 14)
      assert.ok(heavyStatus.entries.length > 0)
      assert.ok(Buffer.byteLength(JSON.stringify(heavyStatus), 'utf8') < 140 * 1024)
    } finally {
      await capProxy.stop()
    }

    // 7. proxy.clear + proxy.stop
    const cleared = await worker.request('proxy.clear')
    assert.equal(cleared.entries.length, 0)
    assert.equal(cleared.totalCaptured, 0)

    const stopped = await worker.request('proxy.stop')
    assert.equal(stopped.running, false)
    assert.equal(stopped.port, null)

    // 8. Clean deactivate() teardown releases listening socket immediately
    const restarted = await worker.request('proxy.start', { port: 0 })
    const livePort = restarted.port!
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    let connectFailed = false
    try {
      await sendViaProxy(livePort, `http://127.0.0.1:${targetHttpPort}/after-deactivate`)
    } catch {
      connectFailed = true
    }
    assert.equal(connectFailed, true, 'Recording proxy port must be closed after worker.deactivate()')
  } finally {
    await worker.deactivate()
    targetHttp.closeAllConnections?.()
    targetHttps.closeAllConnections?.()
    https.globalAgent.destroy()
    await new Promise<void>((r) => targetHttp.close(() => r()))
    await new Promise<void>((r) => targetHttps.close(() => r()))
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})

test('OpenAPI 2-way URL fetch/sync, live schema validation (OA 3.0/3.1, Swagger 2.0, $ref cycle, ReDoS guard), route source matching, and 1-click mock', async () => {
  const oa3JsonSpec = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Catalog API', version: '2.1.0' },
    servers: [{ url: 'https://catalog.example.com/v1' }],
    components: {
      schemas: {
        Item: {
          type: 'object',
          required: ['id', 'email', 'price'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', format: 'uuid' },
            email: { type: 'string', format: 'email' },
            price: { type: 'number', minimum: 0 },
            note: { type: 'string', nullable: true },
            sku: { type: 'string', pattern: '^[a-z]+[0-9]+$' },
            createdAt: { type: 'string', format: 'date-time' },
            homepage: { type: 'string', format: 'uri' },
            ip: { type: 'string', format: 'ipv4' }
          }
        }
      }
    },
    paths: {
      '/items/{id}': {
        get: {
          summary: 'Get Item',
          parameters: [
            { name: 'expand', in: 'query', example: 'details' },
            { name: 'X-Spec-Ver', in: 'header', example: '2' }
          ],
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Item' }
                }
              }
            }
          }
        }
      },
      '/items': {
        post: {
          summary: 'Create Item',
          requestBody: {
            content: {
              'application/json': {
                schema: { type: 'object', properties: { name: { type: 'string', example: 'Widget' } } }
              }
            }
          },
          responses: {
            '201': {
              description: 'Created',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }
                }
              }
            }
          }
        }
      }
    }
  })

  const oa3YamlSpec = [
    'openapi: 3.0.3',
    'info:',
    '  title: YAML Store',
    '  version: 3.0.1',
    'servers:',
    '  - url: https://yaml.example.com/api',
    'paths:',
    '  /ping:',
    '    get:',
    '      summary: Ping',
    '      responses:',
    '        "200":',
    '          description: ok',
    '          content:',
    '            application/json:',
    '              schema:',
    '                type: object',
    '                properties:',
    '                  pong:',
    '                    type: boolean',
    '                    example: true'
  ].join('\n')

  const oversizedSpec = `{"openapi":"3.0.3","info":{"title":"Huge","version":"1.0"},"paths":{},"x-pad":"${'A'.repeat(2_200_000)}"}`

  let seenAuthHeader = ''
  const specServer = http.createServer((req, res) => {
    seenAuthHeader = String(req.headers.authorization || '')
    if (req.url === '/openapi.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(oa3JsonSpec)
      return
    }
    if (req.url === '/openapi.yaml') {
      res.writeHead(200, { 'Content-Type': 'application/yaml' })
      res.end(oa3YamlSpec)
      return
    }
    if (req.url === '/huge.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(oversizedSpec)
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not Found')
  })
  await new Promise<void>((r) => specServer.listen(0, '127.0.0.1', r))
  const specPort = (specServer.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-oa', branch: 'main', displayName: 'oa', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true, webhookPort: 0 }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Live loopback openapi.fetchUrl: JSON + YAML + auth + 1-click mockRoutes
    const fetchedJson = await worker.request('openapi.fetchUrl', {
      url: `http://127.0.0.1:${specPort}/{{specFile}}`,
      fileVariables: { specFile: 'openapi.json' },
      auth: { type: 'bearer', token: 'spec-token-1' }
    })
    assert.equal(seenAuthHeader, 'Bearer spec-token-1')
    assert.equal(fetchedJson.title, 'Catalog API')
    assert.equal(fetchedJson.version, '2.1.0')
    assert.equal(fetchedJson.endpointCount, 2)
    assert.equal(fetchedJson.mockRoutes.length, 2)
    assert.ok(fetchedJson.httpText.includes('GET {{baseUrl}}/items/{{id}}'))

    // Spin up 1-click mock from fetched mockRoutes and verify live response
    await worker.request('mock.setRoutes', { routes: fetchedJson.mockRoutes })
    const mockSrv = await worker.request('webhook.start', { port: 0 })
    const liveMockRes = await fetch(`${mockSrv.url}/items/abc-123`)
    assert.equal(liveMockRes.status, 200)
    const liveMockJson = (await liveMockRes.json()) as { id?: string }
    assert.equal(liveMockJson.id, 'abc-123')
    await worker.request('webhook.stop')

    const fetchedYaml = await worker.request('openapi.fetchUrl', {
      url: `http://127.0.0.1:${specPort}/openapi.yaml`
    })
    assert.equal(fetchedYaml.title, 'YAML Store')
    assert.equal(fetchedYaml.version, '3.0.1')
    assert.equal(fetchedYaml.endpointCount, 1)
    assert.equal(fetchedYaml.mockRoutes.length, 1)

    // >2 MiB truncation rejection
    await assert.rejects(
      () => worker.request('openapi.fetchUrl', { url: `http://127.0.0.1:${specPort}/huge.json` }),
      /2 MiB/i
    )
    // HTTP 404 rejection
    await assert.rejects(
      () => worker.request('openapi.fetchUrl', { url: `http://127.0.0.1:${specPort}/missing.json` }),
      /404/
    )
    // Bad protocol rejection
    for (const badUrl of ['file:///etc/passwd', 'ftp://127.0.0.1/spec.json', 'javascript:alert(1)']) {
      await assert.rejects(
        () => worker.request('openapi.fetchUrl', { url: badUrl }),
        /Unsupported OpenAPI URL protocol|Invalid OpenAPI spec URL/i
      )
    }

    // 2. syncOpenApiIntoHttpDoc preserves manual directives & is strictly idempotent
    const existingDoc = parseHttpDocument(`@baseUrl = https://catalog.example.com/v1

### Get Item Manual
# Custom manual comment
# @expect status 200
# @expect json $.price >= 0
# @set itemId = $.id
# @sleep 100ms
# @retry 2 250ms
# @path id = 42
# @pre-script
env.set('preRan', 'yes')
# @end-script
# @post-script
assert.equal(res.status, 200)
# @end-script
GET {{baseUrl}}/items/{{id}}
Authorization: Bearer {{MY_TOKEN}}
X-Custom: keep-me

### Orphaned Health Check
# @expect status 200
GET {{baseUrl}}/internal/health
`)
    const firstSync = syncOpenApiIntoHttpDoc(existingDoc, oa3JsonSpec)
    assert.equal(firstSync.added, 1)
    assert.equal(firstSync.updated, 1)
    assert.equal(firstSync.preserved, 1)
    assert.equal(firstSync.doc.requests.length, 3)

    const syncedGet = firstSync.doc.requests[0]
    assert.ok(syncedGet.url.includes('expand=details'))
    assert.ok(syncedGet.headers.some((h) => h.key === 'X-Spec-Ver' && h.value === '2'))
    assert.ok(syncedGet.headers.some((h) => h.key === 'X-Custom' && h.value === 'keep-me'))
    assert.equal(syncedGet.auth.type, 'bearer')
    assert.equal(syncedGet.expects.length, 2)
    assert.equal(syncedGet.captures?.length, 1)
    assert.equal(syncedGet.captures?.[0].varName, 'itemId')
    assert.equal(syncedGet.preScript, "env.set('preRan', 'yes')")
    assert.equal(syncedGet.postScript, 'assert.equal(res.status, 200)')
    assert.equal(syncedGet.sleepMs, 100)
    assert.equal(syncedGet.retryCount, 2)
    assert.equal(syncedGet.pathParams?.[0].key, 'id')
    assert.ok(syncedGet.comments.some((c) => c.includes('Custom manual comment')))
    // Orphaned manual endpoint untouched
    assert.equal(firstSync.doc.requests[1].url, '{{baseUrl}}/internal/health')

    // Re-syncing is strictly idempotent
    const secondSync = syncOpenApiIntoHttpDoc(firstSync.doc, oa3JsonSpec)
    assert.equal(secondSync.added, 0)
    assert.equal(secondSync.updated, 0)
    assert.equal(secondSync.preserved, 3)
    assert.equal(secondSync.httpText, firstSync.httpText)

    // 3. validateResponseAgainstOpenApi: OA 3.0, OA 3.1, Swagger 2.0, $ref cycles, ReDoS <100ms
    const oa3Valid = validateResponseAgainstOpenApi(
      oa3JsonSpec,
      'GET',
      'https://catalog.example.com/v1/items/99?expand=details',
      200,
      JSON.stringify({
        id: '123e4567-e89b-12d3-a456-426614174000',
        email: 'ada@example.com',
        price: 19.5,
        note: null,
        sku: 'abc123',
        createdAt: '2026-12-27T10:00:00Z',
        homepage: 'https://example.com/item',
        ip: '127.0.0.1'
      }),
      'application/json'
    )
    assert.equal(oa3Valid.matched, true)
    assert.equal(oa3Valid.valid, true)
    assert.equal(oa3Valid.issues.length, 0)

    const oa3Drift = validateResponseAgainstOpenApi(
      oa3JsonSpec,
      'GET',
      'https://catalog.example.com/v1/items/99',
      200,
      JSON.stringify({
        id: 'not-a-uuid',
        price: -5,
        sku: 'BAD_SKU',
        extraProp: true
      }),
      'application/json'
    )
    assert.equal(oa3Drift.matched, true)
    assert.equal(oa3Drift.valid, false)
    assert.ok(oa3Drift.issues.some((i) => i.keyword === 'required' && i.path === '$.email'))
    assert.ok(oa3Drift.issues.some((i) => i.keyword === 'format' && i.path === '$.id'))
    assert.ok(oa3Drift.issues.some((i) => i.keyword === 'minimum' && i.path === '$.price'))
    assert.ok(oa3Drift.issues.some((i) => i.keyword === 'pattern' && i.path === '$.sku'))
    assert.ok(oa3Drift.issues.some((i) => i.keyword === 'additionalProperties' && i.path === '$.extraProp'))

    // OpenAPI 3.1 (type arrays, const, numeric exclusiveMinimum)
    const oa31Spec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'OA31', version: '1.0' },
      paths: {
        '/accounts/{id}': {
          get: {
            responses: {
              '2XX': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['kind', 'balance', 'nickname'],
                      properties: {
                        kind: { const: 'checking' },
                        balance: { type: 'number', exclusiveMinimum: 0 },
                        nickname: { type: ['string', 'null'] }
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
    assert.equal(
      validateResponseAgainstOpenApi(
        oa31Spec,
        'GET',
        'https://bank.test/accounts/1',
        200,
        JSON.stringify({ kind: 'checking', balance: 10, nickname: null }),
        'application/json'
      ).valid,
      true
    )
    const oa31Bad = validateResponseAgainstOpenApi(
      oa31Spec,
      'GET',
      'https://bank.test/accounts/1',
      200,
      JSON.stringify({ kind: 'savings', balance: 0, nickname: 42 }),
      'application/json'
    )
    assert.equal(oa31Bad.valid, false)
    assert.ok(oa31Bad.issues.some((i) => i.keyword === 'const'))
    assert.ok(oa31Bad.issues.some((i) => i.keyword === 'exclusiveMinimum'))
    assert.ok(oa31Bad.issues.some((i) => i.keyword === 'type' && i.path === '$.nickname'))

    // Swagger 2.0 (basePath + definitions $ref + responses[200].schema)
    const swagger2Spec = JSON.stringify({
      swagger: '2.0',
      info: { title: 'Legacy', version: '1.0' },
      basePath: '/api/v2',
      definitions: {
        Book: {
          type: 'object',
          required: ['isbn'],
          properties: { isbn: { type: 'string' }, pages: { type: 'integer' } }
        }
      },
      paths: {
        '/books/{isbn}': {
          get: {
            responses: {
              '200': { description: 'ok', schema: { $ref: '#/definitions/Book' } }
            }
          }
        }
      }
    })
    assert.equal(
      validateResponseAgainstOpenApi(
        swagger2Spec,
        'GET',
        'https://lib.test/api/v2/books/123',
        200,
        JSON.stringify({ isbn: '123', pages: 320 }),
        'application/json'
      ).valid,
      true
    )
    assert.equal(
      validateResponseAgainstOpenApi(
        swagger2Spec,
        'GET',
        'https://lib.test/api/v2/books/123',
        200,
        JSON.stringify({ pages: 3.14 }),
        'application/json'
      ).valid,
      false
    )

    // $ref cycle + ReDoS adversarial patterns rejected cleanly in <100ms
    const cyclicAndRedosSpec = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Adversarial', version: '1.0' },
      components: {
        schemas: {
          DirectCycle: { $ref: '#/components/schemas/DirectCycle' },
          TreeNode: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              child: { $ref: '#/components/schemas/TreeNode' }
            }
          },
          RedosPayload: {
            type: 'object',
            properties: {
              evil1: { type: 'string', pattern: '(a+)+$' },
              evil2: { type: 'string', pattern: '(a|aa)+$' },
              evil3: { type: 'string', pattern: 'a{1,5000}' },
              evil4: { type: 'string', pattern: '(a)\\1' },
              evil5: { type: 'string', pattern: 'a'.repeat(205) }
            }
          }
        }
      },
      paths: {
        '/cycle': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/DirectCycle' } } }
              }
            }
          }
        },
        '/tree': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/TreeNode' } } }
              }
            }
          }
        },
        '/redos': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/RedosPayload' } } }
              }
            }
          }
        }
      }
    })
    const cycleRes = validateResponseAgainstOpenApi(
      cyclicAndRedosSpec,
      'GET',
      'https://sec.test/cycle',
      200,
      '{"anything":1}',
      'application/json'
    )
    assert.equal(cycleRes.matched, true)
    assert.equal(cycleRes.valid, true)

    // Deep nested tree exceeding depth 16 terminates safely
    let deepTree: Record<string, unknown> = { id: 'leaf' }
    for (let d = 0; d < 22; d++) deepTree = { id: `n${d}`, child: deepTree }
    const deepRes = validateResponseAgainstOpenApi(
      cyclicAndRedosSpec,
      'GET',
      'https://sec.test/tree',
      200,
      JSON.stringify(deepTree),
      'application/json'
    )
    assert.equal(deepRes.matched, true)
    assert.equal(deepRes.valid, true)

    const evilInput = `${'a'.repeat(35)}!`
    const t0 = performance.now()
    const redosRes = validateResponseAgainstOpenApi(
      cyclicAndRedosSpec,
      'GET',
      'https://sec.test/redos',
      200,
      JSON.stringify({
        evil1: evilInput,
        evil2: evilInput,
        evil3: 'aaa',
        evil4: 'aa',
        evil5: 'a'
      }),
      'application/json'
    )
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 100, `ReDoS check took ${elapsedMs.toFixed(1)}ms (expected <100ms)`)
    assert.equal(redosRes.valid, false)
    assert.equal(redosRes.issues.length, 5)
    assert.ok(redosRes.issues.every((i) => i.keyword === 'pattern'))

    // 4. matchRouteSourceForRequest: static priority + handler-over-OpenAPI + catch-all
    const routes = [
      { method: 'GET' as const, path: '/api/users/{{id}}', sourceFile: 'openapi.yaml', name: 'GET /api/users/{{id}}', framework: 'OpenAPI' as const },
      { method: 'GET' as const, path: '/api/users/:id', sourceFile: 'src/routes/users.ts', name: 'GET /api/users/:id', framework: 'Express/Hono' as const },
      { method: 'GET' as const, path: '/api/users/me', sourceFile: 'src/routes/me.ts', name: 'GET /api/users/me', framework: 'Express/Hono' as const },
      { method: 'GET' as const, path: '/docs/[[...slug]]', sourceFile: 'app/docs/[[...slug]]/route.ts', name: 'GET /docs/[[...slug]]', framework: 'Next.js' as const }
    ]
    assert.equal(matchRouteSourceForRequest(routes, 'GET', 'https://app.test/api/users/42')?.sourceFile, 'src/routes/users.ts')
    assert.equal(matchRouteSourceForRequest(routes, 'GET', 'https://app.test/api/users/me')?.sourceFile, 'src/routes/me.ts')
    assert.equal(matchRouteSourceForRequest(routes, 'GET', 'https://app.test/docs')?.sourceFile, 'app/docs/[[...slug]]/route.ts')
    assert.equal(matchRouteSourceForRequest(routes, 'GET', 'https://app.test/docs/a/b')?.sourceFile, 'app/docs/[[...slug]]/route.ts')
    assert.equal(matchRouteSourceForRequest(routes, 'POST', 'https://app.test/api/users/42'), null)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    specServer.closeAllConnections?.()
    await new Promise<void>((r) => specServer.close(() => r()))
  }
})

test('Ecosystem importers (Bruno/Hoppscotch), secret-scrubbed reverse exporters (OpenAPI 3.1/Postman v2.1/HAR 1.2), all 14 codegen targets, and TS/Zod/JSON Schema generators', () => {
  // 1. Bruno single .bru + JSON bundle
  const singleBru = `
meta {
  name: Update Order
  type: http
  seq: 1
}

post {
  url: {{baseUrl}}/orders/:id
  body: json
  auth: bearer
}

params:query {
  dryRun: true
}

params:path {
  id: ord-99
}

headers {
  X-Tenant: acme
  ~X-Disabled: off
}

auth:bearer {
  token: {{API_TOKEN}}
}

vars:pre-request {
  baseUrl: https://shop.test
}

body:json {
  {
    "status": "shipped"
  }
}

assert {
  res.status: eq 200
  res.responseTime: lt 400
  res.body.ok: eq true
}
`
  const bruSingleDoc = importBrunoCollection(singleBru)
  assert.equal(bruSingleDoc.requests.length, 1)
  assert.equal(bruSingleDoc.variables.find((v) => v.key === 'baseUrl')?.value, 'https://shop.test')
  const bruReq = bruSingleDoc.requests[0]
  assert.equal(bruReq.name, 'Update Order')
  assert.equal(bruReq.method, 'POST')
  assert.ok(bruReq.url.includes('/orders/:id?dryRun=true'))
  assert.equal(bruReq.pathParams?.[0].key, 'id')
  assert.equal(bruReq.pathParams?.[0].value, 'ord-99')
  assert.equal(bruReq.auth.type, 'bearer')
  assert.ok(bruReq.headers.some((h) => h.key === 'X-Tenant' && h.enabled))
  assert.ok(bruReq.headers.some((h) => h.key === 'X-Disabled' && !h.enabled))
  assert.equal(bruReq.expects.length, 3)

  const bruBundleDoc = importBrunoCollection(
    JSON.stringify({
      name: 'Payments',
      variables: { env: 'staging' },
      files: [
        { path: 'charges/list.bru', content: 'meta {\n  name: List Charges\n}\nget {\n  url: https://pay.test/charges\n}\n' },
        { path: 'charges/create.bru', content: 'meta {\n  name: Create Charge\n}\npost {\n  url: https://pay.test/charges\n  body: formUrlEncoded\n}\nbody:form-urlencoded {\n  amount: 500\n}\n' }
      ]
    })
  )
  assert.equal(bruBundleDoc.requests.length, 2)
  assert.equal(bruBundleDoc.requests[0].name, 'charges / List Charges')
  assert.equal(bruBundleDoc.requests[1].bodyKind, 'form')
  assert.equal(importAnyToHttpText('bruno', singleBru).count, 1)

  // 2. Hoppscotch nested folders + <<var>> -> {{var}} + auth/header inheritance
  const hoppJson = JSON.stringify({
    v: 3,
    name: 'Acme API',
    auth: { authType: 'bearer', authActive: true, token: '<<GLOBAL_TOKEN>>' },
    headers: [{ key: 'X-Org', value: '<<ORG_ID>>', active: true }],
    requests: [],
    folders: [
      {
        name: 'Users',
        auth: { authType: 'inherit', authActive: true },
        headers: [{ key: 'X-Scope', value: 'users', active: true }],
        requests: [
          {
            name: 'Get Profile',
            method: 'GET',
            endpoint: '<<baseUrl>>/users/<<userId>>',
            params: [{ key: 'include', value: '<<fields>>', active: true }],
            headers: [],
            auth: { authType: 'inherit', authActive: true }
          },
          {
            name: 'Sign S3',
            method: 'PUT',
            endpoint: '<<baseUrl>>/bucket/obj',
            auth: {
              authType: 'aws-signature',
              authActive: true,
              accessKey: '<<AWS_AK>>',
              secretKey: '<<AWS_SK>>',
              region: 'us-east-1',
              serviceName: 's3'
            },
            body: { contentType: 'application/json', body: '{"owner":"<<userId>>"}' }
          }
        ],
        folders: []
      }
    ]
  })
  const hoppDoc = importHoppscotchCollection(hoppJson)
  assert.equal(hoppDoc.requests.length, 2)
  assert.equal(hoppDoc.requests[0].name, 'Users / Get Profile')
  assert.equal(hoppDoc.requests[0].url, '{{baseUrl}}/users/{{userId}}?include={{fields}}')
  assert.equal(hoppDoc.requests[0].auth.type, 'bearer')
  if (hoppDoc.requests[0].auth.type === 'bearer') {
    assert.equal(hoppDoc.requests[0].auth.token, '{{GLOBAL_TOKEN}}')
  }
  assert.ok(hoppDoc.requests[0].headers.some((h) => h.key === 'X-Org' && h.value === '{{ORG_ID}}'))
  assert.ok(hoppDoc.requests[0].headers.some((h) => h.key === 'X-Scope' && h.value === 'users'))
  assert.equal(hoppDoc.requests[1].auth.type, 'aws-sigv4')
  assert.ok(hoppDoc.requests[1].body.includes('{{userId}}'))
  assert.equal(importAnyToHttpText('hoppscotch', hoppJson).count, 2)

  // 3. Reverse Exporters (OpenAPI 3.1 / Postman v2.1 / HAR 1.2) — ZERO literal secret leaks
  const secretDoc = parseHttpDocument(`
@baseUrl = https://api.secure.test
@api_secret = RAW_FILE_VAR_SECRET_1

### Auth / Bearer Literal
# @expect status 200
POST https://user:RAW_URL_PASS_2@api.secure.test/v1/orders/:orderId?api_key=RAW_QUERY_KEY_3&page=1
Authorization: Bearer RAW_BEARER_SECRET_4
X-API-Key: RAW_HDR_KEY_5
Content-Type: application/json

{"password":"RAW_BODY_PASS_6","sku":"PRO-1"}

### Auth / Preserved Template
GET {{baseUrl}}/v1/profile
Authorization: Bearer {{KEEP_ME_TOKEN}}

### Auth / AWS SigV4 Literal
# @auth aws-sigv4 {"accessKeyId":"AKIA_RAW_7","secretAccessKey":"RAW_AWS_SK_8","sessionToken":"RAW_AWS_ST_9","region":"us-east-1","service":"s3"}
GET {{baseUrl}}/v1/s3

### Auth / Digest & OAuth1 Literals
# @auth digest {"username":"alice","password":"RAW_DIGEST_PW_10","algorithm":"SHA-256"}
GET {{baseUrl}}/v1/digest

### Auth / OAuth1
# @auth oauth1 {"consumerKey":"ck","consumerSecret":"RAW_O1_CS_11","token":"RAW_O1_TK_12","tokenSecret":"RAW_O1_TS_13"}
GET {{baseUrl}}/v1/o1
`)

  const forbiddenLiterals = [
    'RAW_FILE_VAR_SECRET_1',
    'RAW_URL_PASS_2',
    'RAW_QUERY_KEY_3',
    'RAW_BEARER_SECRET_4',
    'RAW_HDR_KEY_5',
    'RAW_BODY_PASS_6',
    'AKIA_RAW_7',
    'RAW_AWS_SK_8',
    'RAW_AWS_ST_9',
    'RAW_DIGEST_PW_10',
    'RAW_O1_CS_11',
    'RAW_O1_TK_12',
    'RAW_O1_TS_13',
    'RAW_RESP_SECRET_14'
  ]

  const oa31Out = exportToOpenApi31(secretDoc, { title: 'Secure API', version: '2.0.0' })
  const oa31Parsed = JSON.parse(oa31Out) as { openapi: string; paths: Record<string, unknown> }
  assert.equal(oa31Parsed.openapi, '3.1.0')
  assert.ok('/v1/orders/{orderId}' in oa31Parsed.paths)

  const pmOut = exportToPostmanV21(secretDoc, { name: 'Secure Collection' })
  assert.ok(pmOut.includes('{{KEEP_ME_TOKEN}}'))
  const pmRoundTrip = importPostmanCollection(pmOut)
  assert.equal(pmRoundTrip.requests.length, secretDoc.requests.length)

  const histMap = new Map([
    [
      secretDoc.requests[0].id,
      {
        id: 'h-exp',
        name: 'Order',
        method: 'POST',
        url: secretDoc.requests[0].url,
        resolvedUrl: 'https://api.secure.test/v1/orders/42?api_key=RAW_QUERY_KEY_3',
        requestHeaders: { Authorization: 'Bearer RAW_BEARER_SECRET_4', 'Content-Type': 'application/json' },
        requestBody: '{"password":"RAW_BODY_PASS_6"}',
        envName: 'default',
        workspaceName: 'ws',
        response: {
          ok: true,
          status: 200,
          statusText: 'OK',
          url: 'https://api.secure.test/v1/orders/42',
          method: 'POST',
          headers: { 'Set-Cookie': 'sid=RAW_RESP_SECRET_14' },
          body: '{"access_token":"RAW_RESP_SECRET_14"}',
          bodyTruncated: false,
          contentType: 'application/json',
          sizeBytes: 38,
          timing: { dnsMs: 1, tcpMs: 2, tlsMs: 3, ttfbMs: 4, downloadMs: 1, totalMs: 11 },
          redirects: [],
          assertions: [],
          timestamp: Date.now()
        }
      }
    ]
  ])
  const harOut = exportToHar12(secretDoc, histMap)
  const harParsed = JSON.parse(harOut) as { log: { version: string; entries: unknown[] } }
  assert.equal(harParsed.log.version, '1.2')
  assert.equal(harParsed.log.entries.length, secretDoc.requests.length)

  for (const [label, blob] of [
    ['OpenAPI 3.1', oa31Out],
    ['Postman v2.1', pmOut],
    ['HAR 1.2', harOut]
  ]) {
    for (const secret of forbiddenLiterals) {
      assert.ok(!blob.includes(secret), `${label} export leaked literal secret: ${secret}`)
    }
  }

  // 4. All 14 CODEGEN_TARGETS with pathParams, defaultAuth inheritance, and binary body
  assert.equal(CODEGEN_TARGETS.length, 14)
  const codegenReq = {
    id: 'cg-1',
    name: 'Patch User',
    method: 'PATCH' as const,
    url: '{{baseUrl}}/users/:id',
    pathParams: [{ key: 'id', value: 'u-42', enabled: true }],
    headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
    body: '{"active":true}',
    auth: { type: 'inherit' as const },
    expects: [],
    comments: []
  }
  for (const target of CODEGEN_TARGETS) {
    const snippet = generateCodeSnippet(
      target.id,
      codegenReq,
      { baseUrl: 'https://api.codegen.test' },
      { type: 'bearer', token: 'tok-abc' }
    )
    assert.ok(snippet.length > 20, `Empty codegen snippet for ${target.id}`)
    assert.ok(
      snippet.includes('https://api.codegen.test/users/u-42'),
      `Codegen target ${target.id} did not resolve path param URL`
    )
    assert.ok(
      snippet.includes('Bearer tok-abc'),
      `Codegen target ${target.id} did not inherit defaultAuth Bearer token`
    )
  }
  const binarySnippet = generateCodeSnippet('curl', {
    ...codegenReq,
    method: 'POST',
    body: '',
    bodyKind: 'binary',
    binaryFilePath: './upload.bin'
  }, { baseUrl: 'https://api.codegen.test' })
  assert.ok(binarySnippet.includes('--data-binary') && binarySnippet.includes('./upload.bin'))

  // 5. Response Schema Generators (TS Interface, Zod, JSON Schema Draft 2020-12)
  const samplePayload = JSON.stringify({
    id: '123e4567-e89b-12d3-a456-426614174000',
    email: 'dev@orca.so',
    website: 'https://orca.so',
    createdAt: '2026-12-27T04:00:00Z',
    'first-name': 'Ada',
    count: 5,
    score: 99.5,
    items: [
      { sku: 'A1', note: null },
      { sku: 'A2', note: 'express', gift: true }
    ]
  })
  const tsOut = generateTypeScriptInterface(samplePayload, 'OrderResponse')
  assert.ok(tsOut.includes('export interface OrderResponse'))
  assert.ok(tsOut.includes('"first-name": string'))
  assert.ok(tsOut.includes('note: null | string') || tsOut.includes('note: string | null'))
  assert.ok(tsOut.includes('gift?: boolean'))

  const zodOut = generateZodSchema(samplePayload, 'OrderResponse')
  assert.ok(zodOut.includes('export const OrderResponseSchema = z.object('))
  assert.ok(zodOut.includes('z.string().uuid()'))
  assert.ok(zodOut.includes('z.string().email()'))
  assert.ok(zodOut.includes('z.string().url()'))
  assert.ok(zodOut.includes('z.string().datetime()'))
  assert.ok(zodOut.includes('z.number().int()'))
  assert.ok(zodOut.includes('.nullable()'))
  assert.ok(zodOut.includes('.optional()'))
  assert.ok(zodOut.includes('export type OrderResponse = z.infer<typeof OrderResponseSchema>'))

  const jsOut = JSON.parse(generateJsonSchema(samplePayload, 'OrderResponse')) as {
    $schema: string
    properties: Record<string, Record<string, unknown>>
    required: string[]
  }
  assert.equal(jsOut.$schema, 'https://json-schema.org/draft/2020-12/schema')
  assert.equal(jsOut.properties.id.format, 'uuid')
  assert.equal(jsOut.properties.count.type, 'integer')
  assert.equal(jsOut.properties.score.type, 'number')
  assert.equal(generateResponseSchema('zod', samplePayload, 'OrderResponse'), zodOut)
})

test('Data-driven runner (RFC 4180 CSV/JSON + 500-row cap), dependency graph + cycle guard, XSS/secret-safe JUnit/MD/HTML reports, live http.sendFromFile runtimeVars chaining, benchmark histogram, and summary stats', async () => {
  // 1. parseDatasetText: RFC 4180 CSV (BOM, quoted commas, "", embedded newlines) + JSON + __proto__ guard + 500-row cap
  const csvText = '\uFEFFid,name,notes,__proto__,constructor\r\n1,"Ada, ""The Count""","line1\nline2",evil,bad\r\n2,Grace,clean,x,y\r\n\r\n'
  const parsedCsv = parseDatasetText(csvText)
  assert.equal(parsedCsv.format, 'csv')
  assert.deepEqual(parsedCsv.columns, ['id', 'name', 'notes'])
  assert.equal(parsedCsv.rows.length, 2)
  assert.equal(parsedCsv.rows[0].name, 'Ada, "The Count"')
  assert.equal(parsedCsv.rows[0].notes, 'line1\nline2')
  assert.equal(({} as Record<string, unknown>).polluted, undefined)

  const parsedJson = parseDatasetText(
    '{"rows":[{"sku":"A1","__proto__":{"polluted":true},"qty":2},{"sku":"B2","prototype":"no"}]}'
  )
  assert.equal(parsedJson.format, 'json')
  assert.deepEqual(parsedJson.columns, ['sku', 'qty'])
  assert.equal(parsedJson.rows[0].qty, '2')
  assert.equal(parsedJson.rows[1].qty, '')

  // Hard 500-row cap even when maxRows > 500 is passed
  const bigCsv = ['k,v', ...Array.from({ length: 520 }, (_, i) => `k${i},v${i}`)].join('\n')
  const cappedCsv = parseDatasetText(bigCsv, 999)
  assert.equal(cappedCsv.rows.length, 500)
  assert.equal(cappedCsv.truncated, true)

  const bigJson = JSON.stringify(Array.from({ length: 515 }, (_, i) => ({ n: i })))
  const cappedJson = parseDatasetText(bigJson, 999)
  assert.equal(cappedJson.rows.length, 500)
  assert.equal(cappedJson.truncated, true)

  // 2. buildRequestDependencyGraph + getUpstreamChainIndices + cycle guard
  const chainDoc = parseHttpDocument(`
@orderEndpoint = {{baseUrl}}/orders/{{orderId}}

### 1. Login
# @set authToken = $.token
# @post-script
// env.set('commentedOut', 'no')
/* env.set('blockCommented', 'no') */
env.set('tenantId', 'acme')
# @end-script
POST {{baseUrl}}/login

### 2. Create Order
# @set orderId = $.id
# @pre-script
const t = env.get('tenantId')
# @end-script
POST {{baseUrl}}/orders
Authorization: Bearer {{authToken}}

### 3. Fetch Order
GET {{orderEndpoint}}
Authorization: Bearer {{authToken}}

### 4. Health
GET {{baseUrl}}/health
`)
  const graph = buildRequestDependencyGraph(chainDoc)
  assert.deepEqual(graph[0].produces.sort(), ['authToken', 'tenantId'])
  assert.ok(!graph[0].produces.includes('commentedOut'))
  assert.ok(!graph[0].produces.includes('blockCommented'))
  assert.deepEqual(getUpstreamChainIndices(chainDoc, 2), [0, 1, 2])
  assert.deepEqual(getUpstreamChainIndices(chainDoc, 3), [3])

  const cycleDoc = parseHttpDocument(`
### Step A
# @set x = $.x
GET https://cyc.test/a?y={{y}}

### Step B
# @set y = $.y
GET https://cyc.test/b?x={{x}}
`)
  assert.deepEqual(getUpstreamChainIndices(cycleDoc, 1), [0, 1])
  assert.deepEqual(getUpstreamChainIndices(cycleDoc, 0), [1, 0])

  // 3. JUnit XML / Markdown / HTML Reports — strict XSS/XML escaping + secret redaction + zero <script>
  const adversarialRun = {
    title: 'Suite <script>alert(1)</script> & "Quotes" | Bearer RAW_TITLE_TOK_99',
    startedAt: '2026-12-27T04:00:00.000Z',
    durationMs: 250,
    total: 2,
    passed: 1,
    failed: 1,
    items: [
      {
        rowIndex: 0,
        rowLabel: '<img src=x onerror=alert(1)>',
        requestName: 'Login | `backtick`',
        method: 'POST',
        url: 'https://api.test/login?api_key=RAW_REP_QUERY_1&mode=fast',
        status: 200,
        latencyMs: 50,
        passed: true,
        assertions: [{ raw: 'status 200', passed: true }]
      },
      {
        rowIndex: 1,
        requestName: 'Checkout "><svg onload=alert(1)>',
        method: 'POST',
        url: 'https://api.test/checkout?token=RAW_REP_QUERY_2',
        status: 500,
        latencyMs: 200,
        passed: false,
        error: 'Failed with Bearer RAW_REP_ERR_3 <script>evil()</script>',
        assertions: [
          {
            raw: 'status 200',
            passed: false,
            message: 'expected 200 got 500\npassword=RAW_REP_ASSERT_4&token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.RAW_JWT_SIG_5'
          }
        ]
      }
    ]
  }
  const junitXml = generateJunitXmlReport(adversarialRun)
  assert.ok(junitXml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'))
  assert.ok(junitXml.includes('<testsuites ') && junitXml.includes('<failure '))
  assert.ok(!junitXml.includes('<script>') && !junitXml.includes('<svg'))

  const mdReport = generateMarkdownRunReport(adversarialRun)
  assert.ok(mdReport.includes('1/2 passed') && mdReport.includes('## Failures'))
  assert.ok(mdReport.includes('Login \\| \\`backtick\\`'))

  const htmlReport = generateHtmlRunReport(adversarialRun)
  assert.ok(htmlReport.includes('Content-Security-Policy'))
  assert.ok(!/<script\b/i.test(htmlReport), 'HTML run report must contain zero <script> tags')
  assert.ok(!htmlReport.includes('<img src=x'))
  assert.ok(!htmlReport.includes('<svg onload='))
  assert.ok(htmlReport.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))

  for (const [label, rep] of [
    ['JUnit XML', junitXml],
    ['Markdown', mdReport],
    ['HTML', htmlReport]
  ]) {
    for (const sec of [
      'RAW_TITLE_TOK_99',
      'RAW_REP_QUERY_1',
      'RAW_REP_QUERY_2',
      'RAW_REP_ERR_3',
      'RAW_REP_ASSERT_4',
      'RAW_JWT_SIG_5'
    ]) {
      assert.ok(!rep.includes(sec), `${label} report leaked secret: ${sec}`)
    }
  }

  // 4. computeRunSummaryStats
  assert.deepEqual(computeRunSummaryStats([]), {
    total: 0,
    passed: 0,
    failed: 0,
    p50Ms: 0,
    p95Ms: 0,
    avgMs: 0
  })
  const stats = computeRunSummaryStats([
    { requestName: 'a', method: 'GET', url: 'https://t/1', status: 200, latencyMs: 10, passed: true, assertions: [] },
    { requestName: 'b', method: 'GET', url: 'https://t/2', status: 200, latencyMs: 20, passed: true, assertions: [] },
    { requestName: 'c', method: 'GET', url: 'https://t/3', status: 200, latencyMs: 30, passed: true, assertions: [] },
    { requestName: 'd', method: 'GET', url: 'https://t/4', status: 500, latencyMs: 40, passed: false, assertions: [] },
    { requestName: 'e', method: 'GET', url: 'https://t/5', status: 500, latencyMs: 100, passed: false, assertions: [] }
  ])
  assert.deepEqual(stats, { total: 5, passed: 3, failed: 2, p50Ms: 30, p95Ms: 100, avgMs: 40 })

  // 5. Live loopback http.sendFromFile({ runtimeVars }) chaining + BenchmarkResult.histogram
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-runner-'))
  let seenAuth = ''
  let seenOrderHeader = ''
  const srv = http.createServer((req, res) => {
    if (req.url === '/auth') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ token: 'chained-tok-77' }))
      return
    }
    if (req.url === '/orders/ord-9') {
      seenAuth = String(req.headers.authorization || '')
      seenOrderHeader = String(req.headers['x-order'] || '')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"pong":true}')
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  fs.writeFileSync(
    path.join(wsDir, 'chain.http'),
    [
      `@baseUrl = http://127.0.0.1:${port}`,
      '',
      '### 1. Auth',
      '# @set authToken = $.token',
      'POST {{baseUrl}}/auth',
      '',
      '### 2. Get Order',
      '# @expect status 200',
      'GET {{baseUrl}}/orders/{{orderId}}',
      'Authorization: Bearer {{authToken}}',
      'X-Order: {{orderId}}',
      ''
    ].join('\n'),
    'utf8'
  )

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-run', branch: 'main', displayName: 'run', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-run', kind: 'folder', name: 'run', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    const step1 = await worker.request('http.sendFromFile', {
      relativePath: 'chain.http',
      requestIndex: 0
    })
    assert.equal(step1.response.capturedVars?.authToken, 'chained-tok-77')

    const runtimeVars = JSON.parse(
      `{"authToken":${JSON.stringify(step1.response.capturedVars!.authToken)},"orderId":"ord-9","__proto__":{"polluted":true}}`
    ) as Record<string, string>
    assert.equal(Object.prototype.hasOwnProperty.call(runtimeVars, '__proto__'), true)

    const step2 = await worker.request('http.sendFromFile', {
      relativePath: 'chain.http',
      requestIndex: 1,
      runtimeVars
    })
    assert.equal(step2.response.status, 200)
    assert.equal(seenAuth, 'Bearer chained-tok-77')
    assert.equal(seenOrderHeader, 'ord-9')
    assert.equal(({} as Record<string, unknown>).polluted, undefined)

    const bench = await worker.request('http.benchmark', {
      request: {
        id: 'hist-1',
        name: 'Ping',
        method: 'GET',
        url: `http://127.0.0.1:${port}/ping`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      count: 15,
      concurrency: 3
    })
    assert.equal(bench.totalRequests, 15)
    assert.ok(Array.isArray(bench.histogram) && bench.histogram.length >= 1 && bench.histogram.length <= 6)
    const bucketSum = bench.histogram!.reduce((acc, b) => acc + b.count, 0)
    assert.equal(bucketSum, bench.totalRequests)
    for (const b of bench.histogram!) {
      assert.ok(b.bucketLabel.length > 0 && b.minMs <= b.maxMs && b.count >= 0)
    }

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    srv.closeAllConnections?.()
    await new Promise<void>((r) => srv.close(() => r()))
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})

test('Cookie Jar CRUD + domain suffix isolation, History Pro pin/FIFO/keepPinned clear, and Response Studio / Mod+K / Env Matrix pure logic', async () => {
  let reqCounter = 0
  const srv = http.createServer((_req, res) => {
    reqCounter += 1
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ seq: reqCounter }))
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-pro', branch: 'main', displayName: 'pro', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: true, allowInsecureLocalhost: true, maxHistory: 10 }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Cookie Jar CRUD (atomic add/rename/invalid-guard + clearDomain suffix isolation)
    await worker.request('cookies.set', {
      cookie: { domain: 'api.example.com', path: '/', name: 'sid', value: 'v1', secure: true, httpOnly: true, hostOnly: false }
    })
    await worker.request('cookies.set', {
      cookie: { domain: 'sub.api.example.com', path: '/v1', name: 'sub', value: 'v2', secure: false, httpOnly: false, hostOnly: true }
    })
    await worker.request('cookies.set', {
      cookie: { domain: 'notapi.example.com', path: '/', name: 'iso', value: 'safe', secure: false, httpOnly: false, hostOnly: true }
    })

    // Atomic rename of sid -> sid_v2
    const renamed = await worker.request('cookies.set', {
      cookie: { domain: 'api.example.com', path: '/', name: 'sid_v2', value: 'v1-new', secure: true, httpOnly: true, hostOnly: false },
      previous: { domain: 'api.example.com', name: 'sid', path: '/' }
    })
    assert.equal(renamed.cookies.length, 3)
    assert.ok(renamed.cookies.some((c) => c.name === 'sid_v2' && c.value === 'v1-new'))
    assert.ok(!renamed.cookies.some((c) => c.name === 'sid'))

    // Invalid name rejects atomically without deleting previous cookie
    await assert.rejects(
      () =>
        worker.request('cookies.set', {
          cookie: { domain: 'api.example.com', path: '/', name: 'bad=name', value: 'x', secure: false, httpOnly: false, hostOnly: true },
          previous: { domain: 'api.example.com', name: 'sid_v2', path: '/' }
        }),
      /Cookie name/i
    )
    assert.ok((await worker.request('cookies.list')).cookies.some((c) => c.name === 'sid_v2'))

    // Domain-scoped clear removes api.example.com + sub.api.example.com, preserves notapi.example.com
    const afterDomClear = await worker.request('cookies.clear', { domain: 'api.example.com' })
    assert.deepEqual(
      afterDomClear.cookies.map((c) => c.domain),
      ['notapi.example.com']
    )
    assert.equal(groupCookiesByDomain(afterDomClear.cookies, 'notapi').length, 1)
    assert.equal((await worker.request('cookies.clear', {})).cookies.length, 0)

    // 2. History Pro: togglePin + pinned-safe FIFO eviction at maxHistory (10) + keepPinned clear
    const sendNamed = (name: string) =>
      worker.request('http.send', {
        request: {
          id: `h-${name}`,
          name,
          method: 'GET',
          url: `http://127.0.0.1:${port}/${name}`,
          headers: [],
          body: '',
          auth: { type: 'none' },
          expects: [],
          comments: []
        }
      })

    const r1 = await sendNamed('pin-one')
    const r2 = await sendNamed('pin-two')
    const p1 = await worker.request('history.togglePin', { id: r1.entry.id, pinned: true })
    assert.equal(p1.entry?.pinned, true)
    // Implicit toggle (undefined -> flips to true)
    const p2 = await worker.request('history.togglePin', { id: r2.entry.id })
    assert.equal(p2.entry?.pinned, true)

    // Send 12 more requests (total 14 > maxHistory 10)
    for (let i = 1; i <= 12; i++) {
      await sendNamed(`run-${i}`)
    }
    const histAfterEvict = await worker.request('history.list', { limit: 50 })
    assert.equal(histAfterEvict.entries.length, 10)
    assert.ok(histAfterEvict.entries.some((e) => e.id === r1.entry.id && e.pinned))
    assert.ok(histAfterEvict.entries.some((e) => e.id === r2.entry.id && e.pinned))
    assert.ok(histAfterEvict.entries.some((e) => e.name === 'run-12'))
    assert.ok(!histAfterEvict.entries.some((e) => e.name === 'run-1'))

    // Clear keeping pinned retains ONLY the 2 pinned entries and does NOT emit history.cleared
    const clearedBefore = worker.posts.filter((p) => p.event === 'history.cleared').length
    await worker.request('history.clear', { keepPinned: true })
    const kept = await worker.request('history.list', { limit: 50 })
    assert.equal(kept.entries.length, 2)
    assert.ok(kept.entries.every((e) => e.pinned === true))
    assert.equal(worker.posts.filter((p) => p.event === 'history.cleared').length, clearedBefore)

    // Full clear removes everything and broadcasts history.cleared
    await worker.request('history.clear', { keepPinned: false })
    assert.equal((await worker.request('history.list', { limit: 50 })).entries.length, 0)
    assert.equal(worker.posts.filter((p) => p.event === 'history.cleared').length, clearedBefore + 1)

    // 3. Response Studio pure logic: evaluateJsonPathExpression + parseCsvPreviewRows
    const sampleData = {
      'meta-info': { version: 2 },
      items: [
        { id: 1, name: 'Alpha', price: 12, active: true },
        { id: 2, name: 'Beta', price: 5, active: true },
        { id: 3, name: 'Gamma', price: 25, active: false }
      ]
    }
    assert.deepEqual(evaluateJsonPathExpression(sampleData, "$['meta-info'].version"), { ok: true, matches: [2] })
    assert.deepEqual(evaluateJsonPathExpression(sampleData, '$.items[-1].name'), { ok: true, matches: ['Gamma'] })
    assert.deepEqual(evaluateJsonPathExpression(sampleData, '$.items[0:2].id'), { ok: true, matches: [1, 2] })
    assert.deepEqual(evaluateJsonPathExpression(sampleData, '$..price'), { ok: true, matches: [12, 5, 25] })
    assert.deepEqual(
      evaluateJsonPathExpression(sampleData, '$.items[?(@.price>10 && @.active==true)].name'),
      { ok: true, matches: ['Alpha'] }
    )
    // Prototype-key guard
    for (const badPath of ['$.__proto__', '$.constructor', '$.items[0].prototype', '$..constructor']) {
      const res = evaluateJsonPathExpression(sampleData, badPath)
      assert.equal(res.ok, true)
      assert.deepEqual(res.matches, [], `Expected empty match for prototype path ${badPath}`)
    }
    assert.equal(evaluateJsonPathExpression(sampleData, '$.items[').ok, false)

    const csvPrev = parseCsvPreviewRows('\uFEFFid,label\r\n1,"a, ""b""\nc"\r\n2,d\r\n3,e\r\n', 2)
    assert.ok(csvPrev)
    assert.deepEqual(csvPrev!.headers, ['id', 'label'])
    assert.equal(csvPrev!.rows.length, 2)
    assert.equal(csvPrev!.rows[0][1], 'a, "b"\nc')
    assert.equal(csvPrev!.truncated, true)

    const jsonPrev = parseCsvPreviewRows('[{"a":1,"__proto__":{"x":1}},{"a":2,"b":"hi"}]')
    assert.ok(jsonPrev)
    assert.deepEqual(jsonPrev!.headers, ['a', 'b'])
    assert.deepEqual(jsonPrev!.rows, [
      ['1', ''],
      ['2', 'hi']
    ])

    // 4. scoreCommandMatch
    const mkItem = (label: string, badge = '') => ({
      id: label,
      group: 'Requests',
      label,
      badge,
      run: () => undefined
    })
    assert.equal(scoreCommandMatch(mkItem('Get Users'), ''), 0)
    assert.ok(scoreCommandMatch(mkItem('Get Users'), 'get users') > scoreCommandMatch(mkItem('Get Users List'), 'get users'))
    assert.ok(scoreCommandMatch(mkItem('List Orders', 'GET'), 'get orders') > 0)
    assert.ok(scoreCommandMatch(mkItem('Open Environment Matrix'), 'oem') > 0)
    assert.equal(scoreCommandMatch(mkItem('Get Users'), 'zzzzz'), -1)

    // 5. findUnresolvedVarsInDocument
    const envDoc = parseHttpDocument(`
@definedFileVar = ok
@nested = {{MISSING_FROM_FILE_VAR}}

### Check Vars
# @path itemId = 7
GET {{baseUrl}}/items/{{itemId}}/{{$guid}}/{{MISSING_URL_VAR}}
X-Key: {{SECRET_KEY}}
X-Env: {{DEFINED_ENV_VAR}}
X-Miss: {{MISSING_HDR_VAR}}
`)
    assert.deepEqual(
      findUnresolvedVarsInDocument(envDoc, { baseUrl: 'https://a.test', DEFINED_ENV_VAR: '1' }, ['SECRET_KEY']),
      ['MISSING_FROM_FILE_VAR', 'MISSING_HDR_VAR', 'MISSING_URL_VAR']
    )

    // 6. filterHistoryEntries & buildHistoryEntryHttpText secret scrubbing
    const mkHist = (
      id: string,
      method: string,
      status: number,
      totalMs: number,
      pinned: boolean,
      timestamp: number
    ) => ({
      id,
      name: `Req ${id}`,
      method,
      url: `https://api.test/${id}?api_key=RAW_HIST_Q_99&ok=1`,
      resolvedUrl: `https://api.test/${id}?api_key=RAW_HIST_Q_99&ok=1`,
      requestHeaders: {
        Host: 'api.test',
        Authorization: 'Bearer RAW_HIST_TOK_99',
        'X-API-Key': 'RAW_HIST_KEY_99',
        Accept: 'application/json'
      },
      requestBody: '{"password":"RAW_HIST_PASS_99","name":"ada"}',
      envName: 'dev',
      workspaceName: 'ws',
      ...(pinned ? { pinned: true } : {}),
      response: {
        ok: status >= 200 && status < 300,
        status,
        statusText: 'OK',
        url: `https://api.test/${id}`,
        method,
        headers: {},
        body: '{}',
        bodyTruncated: false,
        contentType: 'application/json',
        sizeBytes: 2,
        timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: totalMs, downloadMs: 0, totalMs },
        redirects: [],
        assertions: [],
        timestamp
      }
    })
    const entries = [
      mkHist('a', 'GET', 200, 50, false, 300),
      mkHist('b', 'POST', 500, 1200, true, 100),
      mkHist('c', 'POST', 201, 400, false, 200)
    ]
    const sorted = filterHistoryEntries(entries, {
      searchText: '',
      methodFilter: 'ALL',
      statusFilter: 'all',
      latencyFilter: 'all',
      pinnedOnly: false
    })
    assert.deepEqual(
      sorted.map((e) => e.id),
      ['b', 'a', 'c']
    )
    assert.deepEqual(
      filterHistoryEntries(entries, {
        searchText: '',
        methodFilter: 'POST',
        statusFilter: '5xx',
        latencyFilter: 'slow1000',
        pinnedOnly: true
      }).map((e) => e.id),
      ['b']
    )

    const savedHttp = buildHistoryEntryHttpText(entries[1])
    assert.ok(savedHttp.includes('# @expect status == 500'))
    assert.ok(savedHttp.includes('Accept: application/json'))
    assert.ok(!savedHttp.includes('Host: api.test'))
    for (const sec of ['RAW_HIST_Q_99', 'RAW_HIST_TOK_99', 'RAW_HIST_KEY_99', 'RAW_HIST_PASS_99']) {
      assert.ok(!savedHttp.includes(sec), `buildHistoryEntryHttpText leaked secret: ${sec}`)
    }

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    srv.closeAllConnections?.()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('VM script runner async/Promise/queueMicrotask lockdown inside async node:test with zero crash', async () => {
  // Yield once to ensure async hook / AsyncLocalStorage context is active inside node:test
  await Promise.resolve()

  const baseReq = {
    method: 'POST',
    url: 'https://api.test/v1/items',
    headers: { 'Content-Type': 'application/json' },
    body: '{"ok":true}'
  }
  const baseRes = {
    status: 200,
    statusText: 'OK',
    ok: true,
    url: 'https://api.test/v1/items',
    headers: {},
    body: '{"ok":true}'
  }

  const disallowedPayloads = [
    'Promise.resolve(1).then(() => env.set("bad", "1"))',
    'new Promise((resolve) => resolve(42))',
    'Promise.all([])',
    'Promise.withResolvers()',
    'Promise.prototype.then.call({}, () => {})',
    'queueMicrotask(() => env.set("bad", "1"))',
    'async function f() { return 1 }; f()',
    'const f = async () => 1; f()',
    'const f = async x => x; f(1)',
    'const o = { async m() { return 1 } }; o.m()',
    'async function* gen() { yield 1 }',
    'for await (const x of []) {}',
    'const s = `${(async () => 1)()}`'
  ]

  for (const code of disallowedPayloads) {
    const pre = runPreScript(code, baseReq, { allowScripts: true, vars: {}, timeoutMs: 250 })
    assert.equal(pre.ok, false, `runPreScript must block async/Promise payload: ${code}`)
    assert.ok(pre.error && pre.error.length > 0)

    const post = runPostScript(code, baseReq, baseRes, { allowScripts: true, vars: {}, timeoutMs: 250 })
    assert.equal(post.ok, false, `runPostScript must block async/Promise payload: ${code}`)
    assert.ok(post.error && post.error.length > 0)
  }

  // Benign uses of the word "async" inside strings, comments, regexes, and property names remain allowed
  const benignCode = `
    // async () => {}
    /* async function ignored() {} */
    const s = "async function() {} for await";
    const re = /async/;
    const obj = { async: true };
    env.set('benignOk', String(obj.async && re.test(s)));
  `
  const benignPre = runPreScript(benignCode, baseReq, { allowScripts: true, vars: {}, timeoutMs: 250 })
  assert.equal(benignPre.ok, true, benignPre.error || 'Benign script using "async" identifier failed')
  assert.equal(benignPre.mutatedVars.benignOk, 'true')

  const benignPost = runPostScript(benignCode, baseReq, baseRes, { allowScripts: true, vars: {}, timeoutMs: 250 })
  assert.equal(benignPost.ok, true, benignPost.error || 'Benign post-script failed')
  assert.equal(benignPost.mutatedVars.benignOk, 'true')
})

test('Round 1 regression: script-runner double-Proxy timeout escape, async/Promise bypasses, and boundary secret scrubbing', async () => {
  const baseReq = {
    method: 'POST',
    url: 'https://api.test/v1/items',
    headers: { 'Content-Type': 'application/json' },
    body: '{"ok":true}'
  }

  // 1. Double-Proxy thrown error cannot spin in host past timeoutMs or throw uncaught (#90-#1)
  const spinProxyCode = `
    const inner = new Proxy({}, {
      getOwnPropertyDescriptor() {
        const end = Date.now() + 600;
        while (Date.now() < end) {}
        return undefined;
      },
      get() {
        const end = Date.now() + 600;
        while (Date.now() < end) {}
        return 'spin';
      }
    });
    const outer = new Proxy({}, {
      getPrototypeOf() { throw inner; },
      get() { throw inner; }
    });
    throw outer;
  `
  const tProxy0 = performance.now()
  const spinRes = runPreScript(spinProxyCode, baseReq, { allowScripts: true, vars: {}, timeoutMs: 120 })
  const proxyElapsed = performance.now() - tProxy0
  assert.equal(spinRes.ok, false)
  assert.ok(proxyElapsed < 450, `Double-Proxy escaped VM timeout (${proxyElapsed.toFixed(1)}ms)`)

  const throwInDescCode = `
    const inner = new Proxy({}, {
      getOwnPropertyDescriptor() { throw new Error('host-trap'); }
    });
    throw new Proxy({}, { getPrototypeOf() { throw inner; }, get() { throw inner; } });
  `
  const trapRes = runPreScript(throwInDescCode, baseReq, { allowScripts: true, vars: {}, timeoutMs: 120 })
  assert.equal(trapRes.ok, false)
  assert.ok(trapRes.error && trapRes.error.length > 0)

  // 2. Async/Promise lockdown bypasses blocked cleanly with zero unhandledRejection (#90-#2)
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    const bypassPayloads = [
      "import('node:fs')",
      'class C { async #m() { throw new Error("boom") } } new C()',
      'if (true) /`/; (async () => { throw new Error("boom") })()',
      '{ } /`/; (async () => { throw new Error("boom") })()',
      'new Promise.prototype.constructor(() => {})',
      'Promise.prototype.constructor.reject(new Error("boom"))',
      "true ?.1 : {} / 2; (async () => { throw new Error('BOOM_TERNARY'); })(); //",
      "true ?.1 : {} / 2; import('node:fs'); //",
      'const a = `unterminated',
      'const s = "unterminated'
    ]
    for (const code of bypassPayloads) {
      const res = runPreScript(code, baseReq, { allowScripts: true, vars: {}, timeoutMs: 150 })
      assert.equal(res.ok, false, `Expected async/Promise bypass to be blocked: ${code}`)
    }
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(unhandled, [], 'Blocked async payloads must not trigger unhandledRejection')

    // Legitimate sync regex after if(...) and division after (...) / {...} continue to pass
    const syncOk = runPreScript(
      `
        let hit = false;
        if (true) /abc/.test('abc') && (hit = true);
        const div = (10 + 2) / 3;
        env.set('ok', String(hit && div === 4));
      `,
      baseReq,
      { allowScripts: true, vars: {}, timeoutMs: 150 }
    )
    assert.equal(syncOk.ok, true, syncOk.error || 'Sync regex/division failed')
    assert.equal(syncOk.mutatedVars.ok, 'true')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }

  // 3. Secret straddling index 500 (assert) & 2000 (thrown error) scrubbed BEFORE slice (#90-#4)
  const sec = 'SECRET_STRADDLE_BOUNDARY_TOKEN_999'
  const assertBoundaryRes = runPreScript(
    `assert(false, '${'x'.repeat(490)}' + env.get('SEC') + '${'y'.repeat(20)}')`,
    baseReq,
    { allowScripts: true, vars: { SEC: sec }, secretValues: [sec], timeoutMs: 150 }
  )
  assert.equal(assertBoundaryRes.ok, true)
  assert.equal(assertBoundaryRes.assertions.length, 1)
  assert.equal(assertBoundaryRes.assertions[0].passed, false)
  assert.ok(assertBoundaryRes.assertions[0].rule.includes('[REDACTED]'))
  assert.ok(!assertBoundaryRes.assertions[0].rule.includes('SECRET_STRADDLE'))

  const errBoundaryRes = runPreScript(
    `throw new Error('${'z'.repeat(1990)}' + env.get('SEC') + '${'w'.repeat(20)}')`,
    baseReq,
    { allowScripts: true, vars: { SEC: sec }, secretValues: [sec], timeoutMs: 150 }
  )
  assert.equal(errBoundaryRes.ok, false)
  assert.ok((errBoundaryRes.error || '').includes('[REDACTED]'))
  assert.ok(!(errBoundaryRes.error || '').includes('SECRET_STRADDLE'))
})

test('Round 1 regression: GET/HEAD empty-body signing, RPC URL secret redaction, allowScripts:false OAuth short-circuit, full-pinned history, and env.deleteCustom override cleanup', async () => {
  const emptySha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  const oauthPct = (s: string): string =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  const parseKv = (header: string): Record<string, string> => {
    const out: Record<string, string> = {}
    const body = header.replace(/^(Digest|OAuth)\s+/i, '')
    for (const m of body.matchAll(/([A-Za-z0-9_]+)=(?:"((?:\\.|[^"\\])*)"|([^,\s]+))/g)) {
      out[m[1]] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3]
    }
    return out
  }

  let oauthTokenHits = 0
  let headSigPayloadHash = ''
  let headWireBytes = -1
  let digestAuthIntVerified = false

  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const wireBuf = Buffer.concat(chunks)
      const urlPath = (req.url || '/').split('?')[0]
      if (urlPath === '/oauth/token') {
        oauthTokenHits += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'tok-live', expires_in: 300 }))
        return
      }
      if (urlPath === '/sigv4-empty') {
        const amzSha = String(req.headers['x-amz-content-sha256'] || '')
        if (req.method === 'HEAD') {
          headSigPayloadHash = amzSha
          headWireBytes = wireBuf.byteLength
          res.writeHead(200, { 'X-Payload-Hash': amzSha })
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ wireBytes: wireBuf.byteLength, payloadHash: amzSha }))
        return
      }
      if (urlPath === '/oauth1-empty') {
        const kv = parseKv(String(req.headers.authorization || ''))
        const portNow = (srv.address() as { port: number }).port
        const baseUrl = `http://127.0.0.1:${portNow}/oauth1-empty`
        const pairs: [string, string][] = [
          ['a', '1'],
          ['oauth_consumer_key', 'ck-get'],
          ['oauth_nonce', decodeURIComponent(kv.oauth_nonce || '')],
          ['oauth_signature_method', 'HMAC-SHA256'],
          ['oauth_timestamp', decodeURIComponent(kv.oauth_timestamp || '')],
          ['oauth_token', 'tk-get'],
          ['oauth_version', '1.0']
        ]
        pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        const norm = pairs.map(([k, v]) => `${oauthPct(k)}=${oauthPct(v)}`).join('&')
        const base = `GET&${oauthPct(baseUrl)}&${oauthPct(norm)}`
        const expected = oauthPct(
          crypto
            .createHmac('sha256', `${oauthPct('cs-get')}&${oauthPct('ts-get')}`)
            .update(base, 'utf8')
            .digest('base64')
        )
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ wireBytes: wireBuf.byteLength, verifiedEmptyBody: kv.oauth_signature === expected }))
        return
      }
      if (urlPath === '/digest-int') {
        const auth = String(req.headers.authorization || '')
        if (!auth.startsWith('Digest ')) {
          res.writeHead(401, {
            'WWW-Authenticate': 'Digest realm="int-realm", nonce="nonce-int-1", qop="auth-int", algorithm=SHA-256'
          })
          res.end('challenge')
          return
        }
        const kv = parseKv(auth)
        const h = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
        const ha1 = h('alice:int-realm:pw-int')
        const ha2 = h(`GET:/digest-int:${emptySha256}`)
        const expected = h(`${ha1}:nonce-int-1:${kv.nc}:${kv.cnonce}:auth-int:${ha2}`)
        digestAuthIntVerified = kv.response === expected && wireBuf.byteLength === 0
        res.writeHead(digestAuthIntVerified ? 200 : 403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: digestAuthIntVerified }))
        return
      }
      if (urlPath === '/openapi.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            openapi: '3.0.3',
            info: { title: 'Redacted OA', version: '1.0' },
            paths: { '/ping': { get: { responses: { '200': { description: 'ok' } } } } }
          })
        )
        return
      }
      if (urlPath === '/graphql') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            data: {
              __schema: {
                queryType: { name: 'Query' },
                mutationType: null,
                subscriptionType: null,
                types: [{ kind: 'OBJECT', name: 'Query', fields: [{ name: 'ok', args: [], type: { kind: 'SCALAR', name: 'Boolean' } }] }]
              }
            }
          })
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-r1-worker-'))
  fs.writeFileSync(path.join(wsDir, '.env.diskenv'), 'DISK_VAR=1\n', 'utf8')
  fs.writeFileSync(
    path.join(wsDir, 'blocked-oauth.http'),
    [
      '### Blocked Script + OAuth',
      `# @auth oauth2 {"tokenUrl":"http://127.0.0.1:${port}/oauth/token","grantType":"client_credentials","clientId":"cid","clientSecret":"csec"}`,
      '# @pre-script',
      "env.set('x', '1')",
      '# @end-script',
      `GET http://127.0.0.1:${port}/ping`,
      ''
    ].join('\n'),
    'utf8'
  )

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-r1', branch: 'main', displayName: 'r1', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-r1', kind: 'folder', name: 'r1', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: {
      defaultTimeoutMs: 5000,
      followRedirects: true,
      allowInsecureLocalhost: true,
      allowScripts: false,
      maxHistory: 10
    }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. GET & HEAD with draft body sign empty SHA-256 in AWS SigV4 / ignore form body in OAuth1 / hash '' in Digest auth-int (#90-#3)
    const getSig = await executeHttpRequest(
      {
        id: 'r1-sig-get',
        name: 'GET Draft Body SigV4',
        method: 'GET',
        url: `http://127.0.0.1:${port}/sigv4-empty`,
        headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
        body: '{"stale":"draft"}',
        auth: {
          type: 'aws-sigv4',
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 'SECRETEXAMPLE',
          region: 'us-east-1',
          service: 'execute-api'
        },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(getSig.response.status, 200)
    assert.deepEqual(JSON.parse(getSig.response.body), { wireBytes: 0, payloadHash: emptySha256 })

    const headSig = await executeHttpRequest(
      {
        id: 'r1-sig-head',
        name: 'HEAD Draft Body SigV4',
        method: 'HEAD',
        url: `http://127.0.0.1:${port}/sigv4-empty`,
        headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
        body: '{"stale":"draft"}',
        auth: {
          type: 'aws-sigv4',
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 'SECRETEXAMPLE',
          region: 'us-east-1',
          service: 'execute-api'
        },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(headSig.response.status, 200)
    assert.equal(headWireBytes, 0)
    assert.equal(headSigPayloadHash, emptySha256)

    const getOauth1 = await executeHttpRequest(
      {
        id: 'r1-o1-get',
        name: 'GET Draft Form OAuth1',
        method: 'GET',
        url: `http://127.0.0.1:${port}/oauth1-empty?a=1`,
        headers: [{ key: 'Content-Type', value: 'application/x-www-form-urlencoded', enabled: true }],
        body: 'stale_draft=should_be_ignored',
        auth: {
          type: 'oauth1',
          consumerKey: 'ck-get',
          consumerSecret: 'cs-get',
          token: 'tk-get',
          tokenSecret: 'ts-get',
          signatureMethod: 'HMAC-SHA256'
        },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(getOauth1.response.status, 200)
    assert.deepEqual(JSON.parse(getOauth1.response.body), { wireBytes: 0, verifiedEmptyBody: true })

    const getDigestInt = await executeHttpRequest(
      {
        id: 'r1-dig-int',
        name: 'GET Draft Digest auth-int',
        method: 'GET',
        url: `http://127.0.0.1:${port}/digest-int`,
        headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
        body: '{"stale":"draft"}',
        auth: { type: 'digest', username: 'alice', password: 'pw-int', algorithm: 'SHA-256' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(getDigestInt.response.status, 200)
    assert.equal(digestAuthIntVerified, true)

    // 2. openapi.fetchUrl / graphql.introspect / runHttpBenchmark redact URL secrets (#90-#5)
    const oaFetched = await worker.request('openapi.fetchUrl', {
      url: `http://127.0.0.1:${port}/openapi.json?api_key=RAW_OA_SECRET_11&ver=1`
    })
    assert.ok(!oaFetched.url.includes('RAW_OA_SECRET_11'), `openapi.fetchUrl leaked URL secret: ${oaFetched.url}`)

    const gqlIntro = await worker.request('graphql.introspect', {
      url: `http://127.0.0.1:${port}/graphql?token=RAW_GQL_SECRET_22&op=1`
    })
    assert.ok(!gqlIntro.url.includes('RAW_GQL_SECRET_22'), `graphql.introspect leaked URL secret: ${gqlIntro.url}`)

    const benchRes = await runHttpBenchmark(
      {
        id: 'r1-bench',
        name: 'Bench Secret',
        method: 'GET',
        url: `http://127.0.0.1:${port}/ping?api_key=RAW_BENCH_SECRET_33`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true },
      2,
      1
    )
    assert.ok(!benchRes.url.includes('RAW_BENCH_SECRET_33'), `runHttpBenchmark leaked URL secret: ${benchRes.url}`)

    // 3. allowScripts: false + preScript skips OAuth token fetch in BOTH http.send and http.sendFromFile (#90-#6)
    oauthTokenHits = 0
    const blockedSend = await worker.request('http.send', {
      request: {
        id: 'r1-blocked-send',
        name: 'Blocked Send',
        method: 'GET',
        url: `http://127.0.0.1:${port}/ping`,
        headers: [],
        body: '',
        preScript: "env.set('x', '1')",
        auth: {
          type: 'oauth2',
          tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
          grantType: 'client_credentials',
          clientId: 'cid',
          clientSecret: 'csec'
        },
        expects: [],
        comments: []
      }
    })
    assert.equal(blockedSend.response.ok, false)
    assert.ok(/allowScripts|Scripts Disabled/i.test(`${blockedSend.response.statusText} ${blockedSend.response.error || ''}`))
    assert.equal(oauthTokenHits, 0, 'http.send must not fetch OAuth token when preScript is blocked')

    const blockedFile = await worker.request('http.sendFromFile', {
      relativePath: 'blocked-oauth.http',
      requestIndex: 0
    })
    assert.equal(blockedFile.response.ok, false)
    assert.ok(/allowScripts|Scripts Disabled/i.test(`${blockedFile.response.statusText} ${blockedFile.response.error || ''}`))
    assert.equal(oauthTokenHits, 0, 'http.sendFromFile must not fetch OAuth token when preScript is blocked')

    // 4. appendHistory does not broadcast an evicted entry when all maxHistory slots are pinned (#90-#9)
    for (let i = 0; i < 10; i++) {
      const pEntry = await worker.request('http.send', {
        request: { id: `pin-${i}`, name: `Pin ${i}`, method: 'GET', url: `http://127.0.0.1:${port}/ping`, headers: [], body: '', auth: { type: 'none' }, expects: [], comments: [] }
      })
      await worker.request('history.togglePin', { id: pEntry.entry.id, pinned: true })
    }
    const postsBeforeEvict = worker.posts.filter((p) => p.event === 'history.updated').length
    await worker.request('http.send', {
      request: { id: 'evicted-c', name: 'Evicted C', method: 'GET', url: `http://127.0.0.1:${port}/ping`, headers: [], body: '', auth: { type: 'none' }, expects: [], comments: [] }
    })
    assert.equal(
      worker.posts.filter((p) => p.event === 'history.updated').length,
      postsBeforeEvict,
      'appendHistory must not emit history.updated for an immediately evicted entry'
    )

    // 5. env.deleteCustom cleans orphaned network override while keeping disk-backed env override (#90-#10)
    await worker.request('env.saveCustom', { name: 'ephemeral', variables: { A: '1' } })
    await worker.request('env.saveNetworkOverride', {
      name: 'ephemeral',
      override: { proxyUrl: 'http://127.0.0.1:8888' }
    })
    await worker.request('env.saveCustom', { name: 'diskenv', variables: { B: '2' } })
    await worker.request('env.saveNetworkOverride', {
      name: 'diskenv',
      override: { proxyUrl: 'http://127.0.0.1:9999' }
    })

    await worker.request('env.deleteCustom', { name: 'ephemeral' })
    await worker.request('env.deleteCustom', { name: 'diskenv' })
    const snapAfterDel = await worker.request('workspace.snapshot', { refresh: true })
    assert.equal(snapAfterDel.envNetworkOverrides?.ephemeral, undefined)
    assert.equal(snapAfterDel.envNetworkOverrides?.diskenv?.proxyUrl, 'http://127.0.0.1:9999')

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    srv.closeAllConnections?.()
    await new Promise<void>((r) => srv.close(() => r()))
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})

test('Round 1 regression: Envoy padded grpc-web-text trailers, export/CI scrubbing + live SigV4/OAuth1/Digest CI execution, ReDoS + 4KiB cap, IPv6 proxy 508, proto lexical scope, GraphQL sub error cleanup, gRPC timeoutMs & RST_STREAM', async () => {
  // 1. Envoy-style padded grpc-web-text (= / == boundary) decodes 0x80 trailer status 7 in unary + chunk-split stream (#89-#1)
  const chatProto = `syntax = "proto3";
package envoy.v1;
message Msg { string text = 1; }
service Echo {
  rpc Say (Msg) returns (Msg);
  rpc Watch (Msg) returns (stream Msg);
  rpc Hang (Msg) returns (stream Msg);
}
`
  const chatSchema = parseProtoSchema(chatProto)
  // 2-byte payload (0x0a 0x00 or text="x" -> 3 bytes; empty string -> 0 bytes -> 5+2=7 bytes: 7 % 3 === 1 -> ends in "==")
  // Use raw 2-byte proto field `tag=0x0a, len=0x00` (5 + 2 = 7 bytes -> 12-char base64 ending with "==")
  const twoByteProto = Buffer.from([0x0a, 0x00])
  const paddedFrame7 = frameGrpcPayload(twoByteProto)
  assert.equal(paddedFrame7.byteLength, 7)
  const frame7B64 = paddedFrame7.toString('base64')
  assert.ok(frame7B64.endsWith('=='))
  const msg2Frame = frameGrpcPayload(encodeProtoMessage(chatSchema, 'Msg', { text: 'second' }))
  const trailerStatus7 = frameGrpcWebTrailers({
    'grpc-status': '7',
    'grpc-message': 'Permission%20Denied'
  })
  const envoyUnaryB64 = frame7B64 + trailerStatus7.toString('base64')
  const envoyStreamB64 = frame7B64 + msg2Frame.toString('base64') + trailerStatus7.toString('base64')

  const envoySrv = http.createServer((req, res) => {
    const bufs: Buffer[] = []
    req.on('data', (c: Buffer) => bufs.push(c))
    req.on('end', () => {
      if (req.url === '/envoy.v1.Echo/Hang') {
        // Deliberately hang without headers to test gRPC-Web timeoutMs
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/grpc-web-text+proto' })
      if (req.url === '/envoy.v1.Echo/Watch') {
        // Split right across the '==' boundary (11 chars, then 3 chars, then rest)
        res.write(envoyStreamB64.slice(0, 11))
        res.write(envoyStreamB64.slice(11, 14))
        res.end(envoyStreamB64.slice(14))
        return
      }
      res.end(envoyUnaryB64)
    })
  })
  await new Promise<void>((r) => envoySrv.listen(0, '127.0.0.1', r))
  const envoyPort = (envoySrv.address() as { port: number }).port

  // Hanging + RST_STREAM HTTP/2 server for #89-#7 & #89-#9
  const h2Sessions = new Set<http2.ServerHttp2Session>()
  const h2Srv = http2.createServer()
  h2Srv.on('session', (sess) => {
    h2Sessions.add(sess)
    sess.on('close', () => h2Sessions.delete(sess))
  })
  h2Srv.on('stream', (stream, headers) => {
    stream.on('error', () => {})
    const p = String(headers[':path'] || '')
    if (p === '/envoy.v1.Echo/Watch') {
      // Respond with 200 headers (waitForTrailers) then reset mid-stream with NGHTTP2_CANCEL (8)
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
      stream.write(frameGrpcPayload(encodeProtoMessage(chatSchema, 'Msg', { text: 'before-rst' })))
      setTimeout(() => {
        try {
          stream.close(http2.constants.NGHTTP2_CANCEL)
        } catch {
          // ignore
        }
      }, 25)
      return
    }
    // Any other path hangs without sending headers -> tests HTTP/2 timeoutMs (code 4)
  })
  await new Promise<void>((r) => h2Srv.listen(0, '127.0.0.1', r))
  const h2Port = (h2Srv.address() as { port: number }).port

  // Failing GraphQL WS server for #89-#8 (sends error without complete and never closes from server side)
  const gqlWsClosedClients = new Set<object>()
  const gqlWsSrv = createMinimalWsServer((client) => {
    client.onClose(() => {
      gqlWsClosedClients.add(client)
    })
    client.onMessage((raw) => {
      const msg = JSON.parse(raw) as { id?: string; type?: string }
      if (msg.type === 'connection_init') {
        client.sendText(JSON.stringify({ type: 'connection_ack' }))
      } else if (msg.type === 'subscribe') {
        client.sendText(
          JSON.stringify({
            id: msg.id || '1',
            type: 'error',
            payload: [{ message: 'Query failed' }]
          })
        )
      }
    })
    return { protocol: 'graphql-transport-ws' }
  })
  await new Promise<void>((r) => gqlWsSrv.server.listen(0, '127.0.0.1', r))
  const gqlWsPort = (gqlWsSrv.server.address() as { port: number }).port

  // Live CI .mjs auth server verifying SigV4, OAuth 1.0a HMAC-SHA256, and RFC 7616 Digest 401 challenge (#89-#6)
  const ciAuthHits = { sigv4: false, oauth1: false, digest: false }
  const ciAuthSrv = http.createServer((req, res) => {
    const bufs: Buffer[] = []
    req.on('data', (c: Buffer) => bufs.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(bufs).toString('utf8')
      const auth = String(req.headers.authorization || '')
      if (req.url === '/ci-sigv4') {
        const amzDate = String(req.headers['x-amz-date'] || '')
        const amzSha = String(req.headers['x-amz-content-sha256'] || '')
        if (auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIA_CI_LIVE/') && amzDate.length === 16 && amzSha === sha256Hex(bodyStr)) {
          ciAuthHits.sigv4 = true
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(401)
        res.end('bad sigv4')
        return
      }
      if (req.url === '/ci-oauth1') {
        const kv: Record<string, string> = {}
        for (const m of auth.replace(/^OAuth\s+/i, '').matchAll(/([A-Za-z0-9_]+)="([^"]*)"/g)) {
          kv[m[1]] = m[2]
        }
        if (auth.startsWith('OAuth ') && kv.oauth_signature_method === 'HMAC-SHA256' && kv.oauth_consumer_key === 'ck-ci') {
          const pct = (s: string) =>
            encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
          const pPort = (ciAuthSrv.address() as { port: number }).port
          const pairs: [string, string][] = [
            ['oauth_consumer_key', 'ck-ci'],
            ['oauth_nonce', decodeURIComponent(kv.oauth_nonce || '')],
            ['oauth_signature_method', 'HMAC-SHA256'],
            ['oauth_timestamp', decodeURIComponent(kv.oauth_timestamp || '')],
            ['oauth_token', 'tk-ci'],
            ['oauth_version', '1.0']
          ]
          pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          const norm = pairs.map(([k, v]) => `${pct(k)}=${pct(v)}`).join('&')
          const base = `GET&${pct(`http://127.0.0.1:${pPort}/ci-oauth1`)}&${pct(norm)}`
          const expected = pct(
            crypto
              .createHmac('sha256', `${pct('cs-ci-secret')}&${pct('ts-ci-secret')}`)
              .update(base, 'utf8')
              .digest('base64')
          )
          if (kv.oauth_signature === expected) {
            ciAuthHits.oauth1 = true
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
            return
          }
        }
        res.writeHead(401)
        res.end('bad oauth1')
        return
      }
      if (req.url === '/ci-digest') {
        if (!auth.startsWith('Digest ')) {
          res.writeHead(401, {
            'WWW-Authenticate': 'Digest realm="ci-realm", nonce="ci-nonce-1", qop="auth", algorithm=SHA-256'
          })
          res.end('challenge')
          return
        }
        const kv: Record<string, string> = {}
        for (const m of auth.replace(/^Digest\s+/i, '').matchAll(/([A-Za-z0-9_]+)=(?:"([^"]*)"|([^,\s]+))/g)) {
          kv[m[1]] = m[2] ?? m[3]
        }
        const h = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')
        const ha1 = h('alice:ci-realm:ci-digest-pass')
        const ha2 = h('GET:/ci-digest')
        const expected = h(`${ha1}:ci-nonce-1:${kv.nc}:${kv.cnonce}:auth:${ha2}`)
        if (kv.response === expected) {
          ciAuthHits.digest = true
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(403)
        res.end('bad digest')
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => ciAuthSrv.listen(0, '127.0.0.1', r))
  const ciAuthPort = (ciAuthSrv.address() as { port: number }).port

  const proxy = new RecordingProxyServer()
  const tmpCiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-r1-ci-'))
  const grpcEvents: { streamId: string; kind: string; grpcStatus?: number; payloadJson?: unknown }[] = []
  const grpcMgr = new GrpcStreamManager((ev) => grpcEvents.push(ev))
  const gqlSubEvents: { subscriptionId: string; kind: string; error?: string }[] = []
  const streamMgr = new StreamManager(
    () => {},
    () => {}
  )

  try {
    // 1a. Envoy padded grpc-web-text unary call decodes 0x80 trailer status 7
    const unaryRes = await executeGrpcUnaryCall({
      targetUrl: `http://127.0.0.1:${envoyPort}`,
      protoSchema: chatSchema,
      serviceName: 'envoy.v1.Echo',
      methodName: 'Say',
      payloadJson: '{"text":"hi"}',
      transport: 'grpc-web-text',
      variables: {},
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    assert.equal(unaryRes.ok, false)
    assert.equal(unaryRes.grpcStatus, 7)
    assert.equal(unaryRes.grpcStatusName, 'PERMISSION_DENIED')

    // 1b. Envoy padded grpc-web-text chunk-split stream decodes both messages + status 7 trailer
    const webStream = grpcMgr.openStream({
      targetUrl: `http://127.0.0.1:${envoyPort}`,
      protoSchema: chatSchema,
      serviceName: 'envoy.v1.Echo',
      methodName: 'Watch',
      initialPayloadJson: '{"text":"watch"}',
      transport: 'grpc-web-text',
      variables: {},
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    await waitForCondition(
      () => grpcEvents.some((e) => e.streamId === webStream.streamId && e.kind === 'close'),
      3000,
      'envoy chunk-split grpc-web-text close'
    )
    const wsEvs = grpcEvents.filter((e) => e.streamId === webStream.streamId)
    assert.equal(wsEvs.filter((e) => e.kind === 'message').length, 2)
    assert.ok(wsEvs.some((e) => e.kind === 'error' && e.grpcStatus === 7))
    assert.ok(wsEvs.some((e) => e.kind === 'close' && e.grpcStatus === 7))

    // 2. Zero secrets leaked in Postman multipart/GraphQL/urlencoded, OpenAPI servers[0].url, and CI .mjs body/formFields (#89-#2)
    const leakDoc = parseHttpDocument(`
@baseUrl = https://admin:OA_BASE_PASS_1@api.leak.test
@customEndpoint = https://u:CI_VAR_PASS_2@api.leak.test/v1?api_key=CI_VAR_KEY_3

### Multipart Secret
POST https://u:OA_REQ_PASS_4@api.leak.test/upload
Content-Type: multipart/form-data; boundary=----B

------B
Content-Disposition: form-data; name="client_secret"

PM_MP_SEC_5
------B
Content-Disposition: form-data; name="note"

Bearer PM_MP_BEARER_6
------B--

### Form Secret
POST {{baseUrl}}/form
Content-Type: application/x-www-form-urlencoded

api_key=PM_FORM_KEY_7&memo=Bearer+PM_FORM_BEARER_8

### GraphQL Secret
# @graphql
POST {{baseUrl}}/graphql
Content-Type: application/json

{"query":"mutation { login(password: \\"PM_GQL_INLINE_9\\") { ok } }","variables":{"password":"PM_GQL_VAR_10"}}

###
POST https://u:CI_NAME_PASS_11@api.leak.test/raw?token=CI_NAME_TOK_12
Content-Type: application/json

{"password":"CI_BODY_PASS_13"}
`)
    const pmExport = exportToPostmanV21(leakDoc, { name: 'LeakCheck' })
    const oaExport = exportToOpenApi31(leakDoc, { title: 'LeakCheck', version: '1.0' })
    const harExport = exportToHar12(leakDoc)
    const ciExportSrc = generateCiTestScript(leakDoc)
    const leakSecrets = [
      'OA_BASE_PASS_1',
      'CI_VAR_PASS_2',
      'CI_VAR_KEY_3',
      'OA_REQ_PASS_4',
      'PM_MP_SEC_5',
      'PM_MP_BEARER_6',
      'PM_FORM_KEY_7',
      'PM_FORM_BEARER_8',
      'PM_GQL_INLINE_9',
      'PM_GQL_VAR_10',
      'CI_NAME_PASS_11',
      'CI_NAME_TOK_12',
      'CI_BODY_PASS_13'
    ]
    for (const [label, out] of [
      ['Postman v2.1', pmExport],
      ['OpenAPI 3.1', oaExport],
      ['HAR 1.2', harExport],
      ['CI .mjs', ciExportSrc]
    ]) {
      for (const s of leakSecrets) {
        assert.ok(!out.includes(s), `${label} leaked secret: ${s}`)
      }
    }
    const oaServers = (JSON.parse(oaExport) as { servers?: { url: string }[] }).servers || []
    assert.ok(oaServers.length > 0 && !oaServers[0].url.includes('OA_BASE_PASS_1') && !oaServers[0].url.includes('OA_REQ_PASS_4'))

    // 2b. Live CI .mjs execution with AWS SigV4, OAuth 1.0a HMAC-SHA256, and HTTP Digest (#89-#6)
    const ciAuthDoc = parseHttpDocument(`
### CI SigV4
# @auth aws-sigv4 {"accessKeyId":"{{AWS_ACCESS_KEY_ID}}","secretAccessKey":"{{AWS_SECRET_ACCESS_KEY}}","region":"us-east-1","service":"execute-api"}
# @expect status 200
POST http://127.0.0.1:${ciAuthPort}/ci-sigv4
Content-Type: application/json

{"ping":1}

### CI OAuth1
# @auth oauth1 {"consumerKey":"ck-ci","consumerSecret":"{{OAUTH1_CONSUMER_SECRET}}","token":"{{OAUTH1_TOKEN}}","tokenSecret":"{{OAUTH1_TOKEN_SECRET}}","signatureMethod":"HMAC-SHA256"}
# @expect status 200
GET http://127.0.0.1:${ciAuthPort}/ci-oauth1

### CI Digest
# @auth digest {"username":"alice","password":"{{DIGEST_PASSWORD}}","algorithm":"SHA-256"}
# @expect status 200
GET http://127.0.0.1:${ciAuthPort}/ci-digest
`)
    const ciAuthPath = path.join(tmpCiDir, 'ci-auth.test.mjs')
    fs.writeFileSync(ciAuthPath, generateCiTestScript(ciAuthDoc), 'utf8')
    const isolatedEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH || '',
      HOME: tmpCiDir,
      USERPROFILE: tmpCiDir,
      TEMP: tmpCiDir,
      TMP: tmpCiDir,
      AWS_ACCESS_KEY_ID: 'AKIA_CI_LIVE',
      AWS_SECRET_ACCESS_KEY: 'AWS_CI_LIVE_SECRET',
      OAUTH1_CONSUMER_SECRET: 'cs-ci-secret',
      OAUTH1_TOKEN: 'tk-ci',
      OAUTH1_TOKEN_SECRET: 'ts-ci-secret',
      DIGEST_PASSWORD: 'ci-digest-pass'
    }
    if (process.env.SYSTEMROOT) isolatedEnv.SYSTEMROOT = process.env.SYSTEMROOT
    if (process.env.COMSPEC) isolatedEnv.COMSPEC = process.env.COMSPEC
    if (process.env.WINDIR) isolatedEnv.WINDIR = process.env.WINDIR
    if (process.env.PATHEXT) isolatedEnv.PATHEXT = process.env.PATHEXT
    await execFileAsync(process.execPath, ['--test', '--test-reporter=tap', ciAuthPath], {
      env: isolatedEnv,
      cwd: tmpCiDir,
      timeout: 15000
    })
    assert.deepEqual(ciAuthHits, { sigv4: true, oauth1: true, digest: true })

    // 3. ReDoS ([a-z]|a)+$, (a?a)+$, (?<x>a|aa)+$ rejected in <50ms + 4 KiB input cap (#89-#3)
    const redosSpec = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'ReDoS', version: '1.0' },
      paths: {
        '/check': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        p1: { type: 'string', pattern: '([a-z]|a)+$' },
                        p2: { type: 'string', pattern: '(a?a)+$' },
                        p3: { type: 'string', pattern: '(?<x>a|aa)+$' },
                        safe: { type: 'string', pattern: '^[a-z]+$' }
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
    const tRedos0 = performance.now()
    const redosVal = validateResponseAgainstOpenApi(
      redosSpec,
      'GET',
      'https://r1.test/check',
      200,
      JSON.stringify({
        p1: `${'a'.repeat(28)}!`,
        p2: `${'a'.repeat(28)}!`,
        p3: `${'a'.repeat(28)}!`,
        safe: 'a'.repeat(4097)
      }),
      'application/json'
    )
    const redosMs = performance.now() - tRedos0
    assert.ok(redosMs < 50, `ReDoS validation took ${redosMs.toFixed(1)}ms (expected <50ms)`)
    assert.equal(redosVal.valid, false)
    assert.equal(redosVal.issues.length, 4)
    assert.ok(redosVal.issues.every((i) => i.keyword === 'pattern'))

    // 4. Recording proxy IPv6-mapped [::ffff:7f00:1] & expanded form return 508 Loop Detected (#89-#4)
    const proxySt = await proxy.start({ port: 0 })
    const proxyPort = proxySt.port!
    const sendRawConnect = (targetHost: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = net.connect(proxyPort, '127.0.0.1', () => {
          sock.write(`CONNECT ${targetHost}:${proxyPort} HTTP/1.1\r\nHost: ${targetHost}:${proxyPort}\r\n\r\n`)
        })
        let data = ''
        sock.on('data', (c) => {
          data += c.toString('utf8')
        })
        sock.on('end', () => resolve(data))
        sock.on('error', reject)
      })
    assert.ok((await sendRawConnect('[::ffff:7f00:1]')).startsWith('HTTP/1.1 508'))
    assert.ok((await sendRawConnect('[0:0:0:0:0:ffff:7f00:1]')).startsWith('HTTP/1.1 508'))
    const httpIpv6Loop = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: proxyPort, path: `http://[::ffff:7f00:1]:${proxyPort}/loop`, method: 'GET' },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode || 0))
        }
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(httpIpv6Loop, 508)

    // 5. proto-parser.ts lexical enclosing-scope Order.Status vs Payment.Status (#89-#5)
    const scopedProto = `syntax = "proto3";
package shop.v1;
message Order {
  enum Status {
    ORDER_OPEN = 0;
    ORDER_PAID = 1;
  }
  message Item { string order_sku = 1; }
  Status status = 1;
  Item item = 2;
}
message Payment {
  enum Status {
    PAY_PENDING = 0;
    PAY_FAILED = 1;
  }
  message Item { int32 cents = 1; }
  Status status = 1;
  Item item = 2;
}
`
    const scopedSchema = parseProtoSchema(scopedProto)
    const payBytes = encodeProtoMessage(scopedSchema, 'shop.v1.Payment', {
      status: 'PAY_FAILED',
      item: { cents: 499 }
    })
    assert.deepEqual(decodeProtoMessage(scopedSchema, 'shop.v1.Payment', payBytes), {
      status: 'PAY_FAILED',
      item: { cents: 499 }
    })
    const ordBytes = encodeProtoMessage(scopedSchema, 'shop.v1.Order', {
      status: 'ORDER_PAID',
      item: { order_sku: 'SKU-7' }
    })
    assert.deepEqual(decodeProtoMessage(scopedSchema, 'shop.v1.Order', ordBytes), {
      status: 'ORDER_PAID',
      item: { order_sku: 'SKU-7' }
    })

    // 6. 10 sequential failing GraphQL subscriptions close WS & succeed past 8-slot cap (#89-#8)
    for (let i = 0; i < 10; i++) {
      const started = streamMgr.startGraphqlSubscription(
        {
          url: `ws://127.0.0.1:${gqlWsPort}/gql`,
          query: 'subscription { fail }'
        },
        (ev) => gqlSubEvents.push(ev)
      )
      await waitForCondition(
        () => gqlSubEvents.some((e) => e.subscriptionId === started.subscriptionId && e.kind === 'error'),
        3000,
        `gql error sub #${i + 1}`
      )
    }
    await waitForCondition(() => gqlWsClosedClients.size === 10, 3000, 'all 10 failing GraphQL WS closed')
    assert.equal(gqlWsClosedClients.size, 10)

    // 7. Hanging gRPC streams respect timeoutMs (grpcStatus: 4) + HTTP/2 RST_STREAM emits error (#89-#7, #9)
    const h2Timeout = grpcMgr.openStream({
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoSchema: chatSchema,
      serviceName: 'envoy.v1.Echo',
      methodName: 'Say',
      initialPayloadJson: '{"text":"hang"}',
      transport: 'grpc',
      variables: {},
      timeoutMs: 180,
      allowInsecureLocalhost: true
    })
    await waitForCondition(
      () => grpcEvents.some((e) => e.streamId === h2Timeout.streamId && e.kind === 'close'),
      2000,
      'h2 stream timeout close'
    )
    assert.ok(grpcEvents.some((e) => e.streamId === h2Timeout.streamId && e.kind === 'error' && e.grpcStatus === 4))

    const webTimeout = grpcMgr.openStream({
      targetUrl: `http://127.0.0.1:${envoyPort}`,
      protoSchema: chatSchema,
      serviceName: 'envoy.v1.Echo',
      methodName: 'Hang',
      initialPayloadJson: '{"text":"hang"}',
      transport: 'grpc-web',
      variables: {},
      timeoutMs: 180,
      allowInsecureLocalhost: true
    })
    await waitForCondition(
      () => grpcEvents.some((e) => e.streamId === webTimeout.streamId && e.kind === 'close'),
      2000,
      'grpc-web stream timeout close'
    )
    assert.ok(grpcEvents.some((e) => e.streamId === webTimeout.streamId && e.kind === 'error' && e.grpcStatus === 4))

    const h2Rst = grpcMgr.openStream({
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoSchema: chatSchema,
      serviceName: 'envoy.v1.Echo',
      methodName: 'Watch',
      initialPayloadJson: '{"text":"rst"}',
      transport: 'grpc',
      variables: {},
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    await waitForCondition(
      () => grpcEvents.some((e) => e.streamId === h2Rst.streamId && e.kind === 'close'),
      3000,
      'h2 RST_STREAM close'
    )
    const rstEvs = grpcEvents.filter((e) => e.streamId === h2Rst.streamId)
    const rstErr = rstEvs.find((e) => e.kind === 'error')
    assert.ok(rstErr && rstErr.grpcStatus && rstErr.grpcStatus !== 0, `Expected non-zero error on HTTP/2 RST_STREAM: ${JSON.stringify(rstEvs)}`)
  } finally {
    grpcMgr.closeAll()
    streamMgr.closeAll()
    await proxy.stop()
    await gqlWsSrv.closeAll()
    envoySrv.closeAllConnections?.()
    await new Promise<void>((r) => envoySrv.close(() => r()))
    ciAuthSrv.closeAllConnections?.()
    await new Promise<void>((r) => ciAuthSrv.close(() => r()))
    for (const s of h2Sessions) s.destroy()
    await new Promise<void>((r) => h2Srv.close(() => r()))
    fs.rmSync(tmpCiDir, { recursive: true, force: true })
  }
})

test('Round 1 regression: UI pure-state guards (JSONPath >500 nodes, sandboxed srcdoc, GraphQL sub race, Device Code cancel, gRPC early events, MCP & History redaction)', async () => {
  // 1. evaluateJsonPathExpression $..total on >500-node tree finds matches (#87-#8, #11)
  const bigTree = {
    items: Array.from({ length: 250 }, (_, i) => ({ id: i, a: i * 2, b: `v${i}` })),
    meta: { total: 42 }
  }
  assert.deepEqual(evaluateJsonPathExpression(bigTree, '$..total'), { ok: true, matches: [42] })

  // 2. buildSandboxedPreviewSrcdoc strips <meta http-equiv="refresh">, <base>, <script> (#87-#9)
  const srcdoc = buildSandboxedPreviewSrcdoc(
    '<!doctype html><html><head><base href="https://evil.test/"><meta http-equiv="Refresh" content="0;url=https://evil.test/leak"><script>alert(1)</script></head><body><p>Safe</p></body></html>',
    false
  )
  assert.ok(srcdoc.includes('Content-Security-Policy'))
  assert.ok(srcdoc.includes('<p>Safe</p>'))
  assert.ok(!/<base\b/i.test(srcdoc), 'srcdoc must strip <base>')
  assert.ok(!/<script\b/i.test(srcdoc), 'srcdoc must strip <script>')
  assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(srcdoc), 'srcdoc must strip meta refresh')

  // 3. startGraphqlSubscription + early applyGraphqlSubEvent + concurrent double-call guard (#87-#3, #11)
  const g = globalThis as unknown as {
    orca?: { plugin: { request: (method: string, input?: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown> } }
    document?: unknown
  }
  const origOrca = g.orca
  const origDocument = g.document
  try {
    let subStartCalls = 0
    const subStopCalls: string[] = []
    let resolveSubStart!: (v: { subscriptionId: string; url: string }) => void
    g.orca = {
      plugin: {
        request: (method: string, input?: unknown) => {
          if (method === 'graphql.subStart') {
            subStartCalls += 1
            return new Promise((resolve) => {
              resolveSubStart = resolve
            })
          }
          if (method === 'graphql.subStop') {
            subStopCalls.push((input as { subscriptionId: string }).subscriptionId)
            return Promise.resolve({ ok: true })
          }
          return Promise.resolve({})
        }
      }
    }

    const subState = createGraphqlSubscriptionState()
    const p1 = startGraphqlSubscription({
      state: subState,
      url: 'ws://127.0.0.1:9999/graphql',
      query: 'subscription { tick }',
      onUpdate: () => {}
    })
    assert.equal(subState.starting, true)
    // Concurrent double-call must be ignored
    const p2 = startGraphqlSubscription({
      state: subState,
      url: 'ws://127.0.0.1:9999/graphql',
      query: 'subscription { tick }',
      onUpdate: () => {}
    })
    assert.equal(subStartCalls, 1)

    // Early events arriving before graphql.subStart resolves are buffered & replayed
    applyGraphqlSubEvent(subState, { subscriptionId: 'sub-early-1', kind: 'connected', timestamp: 1 })
    applyGraphqlSubEvent(subState, { subscriptionId: 'sub-early-1', kind: 'next', data: '{"n":1}', timestamp: 2 })
    assert.equal(subState.pendingEvents.length, 2)

    resolveSubStart({ subscriptionId: 'sub-early-1', url: 'ws://127.0.0.1:9999/graphql' })
    await Promise.all([p1, p2])
    assert.equal(subState.starting, false)
    assert.equal(subState.activeSubId, 'sub-early-1')
    assert.equal(subState.status, 'connected')
    assert.equal(subState.events.length, 2)

    // Stopping while starting cancels cleanly and calls graphql.subStop once start resolves
    const subState2 = createGraphqlSubscriptionState()
    const p3 = startGraphqlSubscription({
      state: subState2,
      url: 'ws://127.0.0.1:9999/graphql',
      query: 'subscription { tick }',
      onUpdate: () => {}
    })
    await stopGraphqlSubscription(subState2, () => {})
    resolveSubStart({ subscriptionId: 'sub-cancelled-2', url: 'ws://127.0.0.1:9999/graphql' })
    await p3
    assert.equal(subState2.activeSubId, null)
    assert.equal(subState2.status, 'closed')
    assert.deepEqual(subStopCalls, ['sub-cancelled-2'])

    // 4. cancelPendingAuthFlows during in-flight startOAuthDevice (#87-#2, #11)
    type MiniEl = {
      tag: string
      className: string
      textContent: string
      value: string
      type: string
      id: string
      htmlFor: string
      placeholder: string
      title: string
      disabled: boolean
      checked: boolean
      isConnected: boolean
      style: Record<string, string>
      classList: { add: (...c: string[]) => void; remove: (...c: string[]) => void; toggle: (c: string) => void }
      attrs: Record<string, string>
      children: MiniEl[]
      listeners: Record<string, ((ev?: unknown) => unknown)[]>
      append: (...nodes: (MiniEl | string)[]) => void
      setAttribute: (k: string, v: string) => void
      getAttribute: (k: string) => string | null
      addEventListener: (ev: string, fn: (e?: unknown) => unknown) => void
      click: () => Promise<void>
      querySelector: () => null
      remove: () => void
    }
    const mkEl = (tag: string): MiniEl => {
      const el: MiniEl = {
        tag,
        className: '',
        textContent: '',
        value: '',
        type: '',
        id: '',
        htmlFor: '',
        placeholder: '',
        title: '',
        disabled: false,
        checked: false,
        isConnected: true,
        style: {},
        classList: { add() {}, remove() {}, toggle() {} },
        attrs: {},
        children: [],
        listeners: {},
        append(...nodes) {
          for (const n of nodes) {
            if (typeof n !== 'string') el.children.push(n)
          }
        },
        setAttribute(k, v) {
          el.attrs[k] = v
        },
        getAttribute(k) {
          return el.attrs[k] ?? null
        },
        addEventListener(ev, fn) {
          ;(el.listeners[ev] ||= []).push(fn)
        },
        async click() {
          for (const fn of el.listeners.click || []) await fn({ target: el, preventDefault() {} })
        },
        querySelector: () => null,
        remove() {}
      }
      return el
    }
    const bodyEl = mkEl('body')
    g.document = {
      body: bodyEl,
      createElement: (tag: string) => mkEl(tag),
      createElementNS: (_ns: string, tag: string) => mkEl(tag)
    }

    let deviceSignal: AbortSignal | undefined
    let resolveDeviceStart!: (v: unknown) => void
    let pollCalls = 0
    g.orca = {
      plugin: {
        request: (method: string, _input?: unknown, opts?: { signal?: AbortSignal }) => {
          if (method === 'auth.startOAuthDevice') {
            deviceSignal = opts?.signal
            return new Promise((resolve) => {
              resolveDeviceStart = resolve
            })
          }
          if (method === 'auth.pollOAuthDevice') {
            pollCalls += 1
            return Promise.resolve({ status: 'pending' })
          }
          return Promise.resolve({})
        }
      }
    }

    const pkceMap = new Map<string, PkcePendingState>()
    const deviceMap = new Map<string, DevicePendingState>()
    let rerenderCount = 0
    const panel = renderAuthPanel({
      scopeId: 'req-dev-1',
      auth: {
        type: 'oauth2',
        grantType: 'device_code',
        deviceAuthUrl: 'https://auth.test/device',
        tokenUrl: 'https://auth.test/token',
        clientId: 'cid',
        clientSecret: ''
      },
      pkcePendingByScope: pkceMap,
      devicePendingByScope: deviceMap,
      onChange: () => {},
      onRequestRerender: () => {
        rerenderCount += 1
      }
    }) as unknown as MiniEl
    const findBtn = (node: MiniEl, label: string): MiniEl | null => {
      if (node.tag === 'button' && node.textContent === label) return node
      for (const ch of node.children) {
        const hit = findBtn(ch, label)
        if (hit) return hit
      }
      return null
    }
    const startBtn = findBtn(panel, 'Start Device Flow')
    assert.ok(startBtn, 'Start Device Flow button should render')
    const clickPromise = startBtn!.click()
    assert.equal(deviceMap.get('req-dev-1')?.starting, true)
    assert.equal(startBtn!.disabled, true)

    cancelPendingAuthFlows('req-dev-1', pkceMap, deviceMap)
    assert.equal(deviceSignal?.aborted, true)
    assert.equal(deviceMap.has('req-dev-1'), false)

    resolveDeviceStart({
      sessionId: 'ghost-sess',
      userCode: 'ABCD-1234',
      verificationUri: 'https://auth.test/verify',
      expiresIn: 600,
      intervalSec: 2
    })
    await clickPromise
    assert.equal(deviceMap.has('req-dev-1'), false, 'Cancelled device start must not schedule ghost polling state')
    assert.equal(rerenderCount, 0)
    assert.equal(pollCalls, 0)
  } finally {
    g.orca = origOrca
    g.document = origDocument
  }

  // 5. applyGrpcStreamEvent early-event buffering + late closed-stream guard (#88-#1, #9)
  const grpcState = createGrpcStudioState()
  grpcState.openingStream = true
  assert.equal(
    applyGrpcStreamEvent(grpcState, { streamId: 'gs-early', kind: 'open', timestamp: 1 }),
    false
  )
  assert.equal(
    applyGrpcStreamEvent(grpcState, { streamId: 'gs-early', kind: 'message', payloadJson: { ok: 1 }, timestamp: 2 }),
    false
  )
  assert.equal(
    applyGrpcStreamEvent(grpcState, { streamId: 'gs-early', kind: 'close', grpcStatus: 0, grpcStatusName: 'OK', timestamp: 3 }),
    false
  )
  assert.equal(grpcState.pendingStreamEvents.length, 3)

  grpcState.openingStream = false
  grpcState.activeStreamId = 'gs-early'
  grpcState.lastStreamId = 'gs-early'
  const buffered = grpcState.pendingStreamEvents.splice(0)
  for (const ev of buffered) applyGrpcStreamEvent(grpcState, ev)
  assert.equal(grpcState.streamFrames.length, 3)
  assert.equal(grpcState.activeStreamId, null, 'Early close event must clear activeStreamId on replay')
  assert.equal(
    applyGrpcStreamEvent(grpcState, { streamId: 'gs-early', kind: 'error', error: 'late-err', timestamp: 4 }),
    false,
    'Late error on closed lastStreamId must be ignored'
  )
  assert.equal(grpcState.lastStreamError, '')

  // 6. generateMcpSmokeHttp URL + header secret redaction (#88-#2, #9)
  const mcpSmoke = generateMcpSmokeHttp(
    'https://user:RAW_MCP_PASS@mcp.test/rpc?api_key=RAW_MCP_QKEY&ok=1',
    'Authorization: Bearer RAW_MCP_TOK {{extra}}\nX-Signature: RAW_MCP_SIG\nX-Session-Token: {{PURE_SESSION}}\nX-Custom: keep-me',
    [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
    'Demo'
  )
  for (const sec of ['RAW_MCP_PASS', 'RAW_MCP_QKEY', 'RAW_MCP_TOK', 'RAW_MCP_SIG']) {
    assert.ok(!mcpSmoke.includes(sec), `generateMcpSmokeHttp leaked secret: ${sec}`)
  }
  assert.ok(mcpSmoke.includes('X-Session-Token: {{PURE_SESSION}}'))
  assert.ok(mcpSmoke.includes('X-Custom: keep-me'))

  // 7. buildHistoryEntryHttpText query-name redaction (#88-#2, #9)
  const histNameHttp = buildHistoryEntryHttpText({
    id: 'h-name-1',
    name: 'GET https://api.test/v1/orders?api_key=RAW_NAME_KEY&token=RAW_NAME_TOK Bearer RAW_NAME_BEARER',
    method: 'GET',
    url: 'https://api.test/v1/orders?api_key=RAW_URL_KEY',
    resolvedUrl: 'https://api.test/v1/orders?api_key=RAW_URL_KEY',
    requestHeaders: {},
    requestBody: '',
    envName: 'default',
    workspaceName: 'ws',
    response: {
      ok: true,
      status: 200,
      statusText: 'OK',
      url: 'https://api.test/v1/orders',
      method: 'GET',
      headers: {},
      body: '{}',
      bodyTruncated: false,
      contentType: 'application/json',
      sizeBytes: 2,
      timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 1, downloadMs: 0, totalMs: 1 },
      redirects: [],
      assertions: [],
      timestamp: 1
    }
  })
  for (const sec of ['RAW_NAME_KEY', 'RAW_NAME_TOK', 'RAW_NAME_BEARER', 'RAW_URL_KEY']) {
    assert.ok(!histNameHttp.includes(sec), `buildHistoryEntryHttpText leaked secret in title/url: ${sec}`)
  }
})

test('Wave 2 regression: keyring secretValues redaction across history/sentWire/brief/PEM/>8KiB JSON/headers/#fragment/arrays and script-runner lexer + req/env hardening', async () => {
  const SECRET_KEYRING = 'orca_keyring_secret_val_994411'
  const SECRET_PEM_BODY = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQW2PEM7788'
  const SECRET_PEM = `-----BEGIN PRIVATE KEY-----\n${SECRET_PEM_BODY}\n-----END PRIVATE KEY-----`
  const SECRET_TRUNC = 'w2_trunc_json_pw_8822'
  const SECRET_ARR = 'w2_array_token_7711'
  const SECRET_REF = 'w2_referer_key_6611'
  const SECRET_LOC = 'w2_location_tok_5511'
  const SECRET_FRAG = 'w2_frag_tok_4411'
  const SECRET_IDTOK = 'w2_id_token_3311'
  const SECRET_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ3MnN1YiJ9.w2_jwt_sig_2211'

  // 1. Live worker execution verifying keyring secretValues scrubbing across history.v1, sentWire, and agent.buildBrief
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        Location: `https://cb.test/done?access_token=${SECRET_LOC}#access_token=${SECRET_FRAG}`,
        'X-Jwt': SECRET_JWT
      })
      res.end(
        JSON.stringify({
          echoSecret: SECRET_KEYRING,
          tokens: [SECRET_ARR],
          pem: SECRET_PEM,
          password: SECRET_TRUNC,
          pad: 'X'.repeat(9500)
        })
      )
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-w2-sec', branch: 'main', displayName: 'sec', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, followRedirects: false, allowInsecureLocalhost: true }
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('secret.set', { key: 'CUSTOM_KEYRING', value: SECRET_KEYRING })
    const bigReqBody = JSON.stringify({
      password: SECRET_TRUNC,
      tokens: [SECRET_ARR],
      pem: SECRET_PEM,
      vendorRef: '{{CUSTOM_KEYRING}}',
      pad: 'A'.repeat(9500)
    })
    const sendRes = await worker.request('http.send', {
      request: {
        id: 'w2-sec-1',
        name: 'Keyring Leak Check',
        method: 'POST',
        url: `http://127.0.0.1:${port}/v1/sec?id_token=${SECRET_IDTOK}&ref={{CUSTOM_KEYRING}}#access_token=${SECRET_FRAG}`,
        headers: [
          { key: 'Content-Type', value: 'application/json', enabled: true },
          { key: 'Referer', value: `https://app.test/p?api_key=${SECRET_REF}`, enabled: true },
          { key: 'X-Tenant-Ref', value: '{{CUSTOM_KEYRING}}', enabled: true },
          { key: 'X-Jwt', value: SECRET_JWT, enabled: true }
        ],
        body: bigReqBody,
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    const histRes = await worker.request('history.list', { limit: 5 })
    const briefRes = await worker.request('agent.buildBrief', {
      goal: 'debug',
      entry: sendRes.entry,
      extraInstruction: `Inspect ref=${SECRET_KEYRING} pem=${SECRET_PEM}`
    })

    const surfaces = [
      ['sentWire', JSON.stringify(sendRes.response.sentWire)],
      ['history.v1', JSON.stringify(histRes)],
      ['agent.buildBrief', briefRes.prompt]
    ]
    const mustNotLeak = [
      SECRET_KEYRING,
      SECRET_PEM_BODY,
      SECRET_TRUNC,
      SECRET_ARR,
      SECRET_REF,
      SECRET_LOC,
      SECRET_FRAG,
      SECRET_IDTOK,
      'w2_jwt_sig_2211'
    ]
    for (const [label, text] of surfaces) {
      for (const needle of mustNotLeak) {
        assert.ok(!text.includes(needle), `${label} leaked secret: ${needle}`)
      }
    }

    // Truncated >8 KiB JSON body direct redaction fallback
    const truncJson = JSON.stringify({ password: SECRET_TRUNC, pad: 'Z'.repeat(10_000) }).slice(0, 8192)
    assert.ok(!redactBody(truncJson, 8192).includes(SECRET_TRUNC))
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => srv.close(() => r()))
  }

  // 2. All 5 script-runner lexer bypasses blocked
  const lexerBypasses: [string, string][] = [
    ['braced_unicode_async', 'const f = async \\u{61} => 1; f();'],
    ['u2028_line_comment', '// comment\u2028async function f() { return 1; } f();'],
    ['u2029_line_comment', '// comment\u2029async function f() { return 1; } f();'],
    ['u00A0_nbsp_async', 'const f = \u00A0async\u00A0function() { return 1; }; f();'],
    ['annex_b_html_open_comment', '<!-- /*\nasync function f() { return 1; }\nf();\n// */'],
    ['of_div_regex_swallow', 'const of = 10; const x = of / 2; const f = async () => 1; // /'],
    ['postfix_inc_div_regex_swallow', 'let a = 1;\na++\n/ 2; const f = async () => 1; // /']
  ]
  for (const [label, code] of lexerBypasses) {
    const out = runPreScript(
      code,
      { method: 'GET', url: 'https://api.test/v1', headers: {}, body: '' },
      { allowScripts: true, vars: {} }
    )
    assert.equal(out.ok, false, `Expected script lexer to block bypass: ${label}`)
    assert.match(out.error || '', /Async\/Promise/i)
  }

  // 3. Pre-script req/env validation + encoded keyring secret scrubbing in logs
  const badReqEnvCases: [string, string][] = [
    ['req_url_crlf', 'req.url = "https://api.test/a\\r\\nX-Evil: 1";'],
    ['req_url_file_scheme', 'req.url = "file:///etc/passwd";'],
    ['req_header_crlf', 'req.headers["X-Test"] = "ok\\r\\nInjected: 1";'],
    ['req_header_non_ascii', 'req.headers["X-Test"] = "bad\\u0085val";'],
    ['req_header_proto', 'req.headers["__proto__"] = "evil";'],
    ['env_set_proto', 'env.set("__proto__", "evil");']
  ]
  for (const [label, code] of badReqEnvCases) {
    const out = runPreScript(
      code,
      { method: 'GET', url: 'https://api.test/v1', headers: {}, body: '' },
      { allowScripts: true, vars: {} }
    )
    assert.equal(out.ok, false, `Expected pre-script validation to reject: ${label}`)
  }

  const encodedLogOut = runPreScript(
    `const s = env.get('SEC'); console.log('raw', s, 'b64', crypto.base64Encode(s), 'url', encodeURIComponent(s));`,
    { method: 'GET', url: 'https://api.test/v1', headers: {}, body: '' },
    {
      allowScripts: true,
      vars: { SEC: 'KEYRING+SECRET/VAL_9988' },
      secretValues: ['KEYRING+SECRET/VAL_9988']
    }
  )
  assert.equal(encodedLogOut.ok, true)
  const scrubbedLogs = JSON.stringify(redactScriptResult({ logs: encodedLogOut.logs }, ['KEYRING+SECRET/VAL_9988']))
  assert.ok(!scrubbedLogs.includes('KEYRING+SECRET/VAL_9988'))
  assert.ok(!scrubbedLogs.includes(Buffer.from('KEYRING+SECRET/VAL_9988', 'utf8').toString('base64')))
  assert.ok(!scrubbedLogs.includes(encodeURIComponent('KEYRING+SECRET/VAL_9988')))
})

test('Wave 2 regression: gRPC corrupt gzip 0 unhandledRejection, truncated trailing frame status 13, clientStreaming headersTimer deferral, and Protobuf __proto__/oneof/MergeFrom/wire validation', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (err: unknown) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)

  const protoText = `
syntax = "proto3";
package w2.demo;

message Echo {
  string text = 1;
  int32 seq = 2;
}

service DemoSvc {
  rpc ServerBadGzip (Echo) returns (stream Echo);
  rpc ServerTruncated (Echo) returns (stream Echo);
  rpc UnaryTruncated (Echo) returns (Echo);
  rpc ClientDelayed (stream Echo) returns (Echo);
}
`
  const schema = parseProtoSchema(protoText)
  const validMsg = encodeProtoMessage(schema, 'w2.demo.Echo', { text: 'ok', seq: 1 })
  const validFrame = Buffer.concat([Buffer.from([0, 0, 0, 0, validMsg.length]), validMsg])
  const corruptGzipFrame = Buffer.from([1, 0, 0, 0, 4, 0x1f, 0x8b, 0xff, 0xff])
  const truncatedTrailing = Buffer.concat([validFrame, Buffer.from([0, 0, 0, 0, 20, 1, 2, 3])])

  // HTTP/2 gRPC server covering corrupt gzip, truncated frame, clientStreaming delayed halfClose, and corrupt reflection
  const h2Srv = http2.createServer()
  h2Srv.on('stream', (stream, headers) => {
    const reqPath = String(headers[':path'] || '')
    if (reqPath.includes('ServerReflectionInfo')) {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-encoding': 'gzip' })
      stream.end(corruptGzipFrame)
      return
    }
    if (reqPath.endsWith('/ServerBadGzip')) {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-encoding': 'gzip' })
      stream.end(corruptGzipFrame)
      return
    }
    if (reqPath.endsWith('/ServerTruncated')) {
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
      stream.on('wantTrailers', () => {
        stream.sendTrailers({ 'grpc-status': '0' })
      })
      stream.end(truncatedTrailing)
      return
    }
    if (reqPath.endsWith('/ClientDelayed')) {
      const bufs: Buffer[] = []
      stream.on('data', (c: Buffer) => bufs.push(c))
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
        stream.on('wantTrailers', () => {
          stream.sendTrailers({ 'grpc-status': '0' })
        })
        stream.end(validFrame)
      })
      return
    }
    stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '12' })
    stream.end()
  })
  await new Promise<void>((r) => h2Srv.listen(0, '127.0.0.1', r))
  const h2Port = (h2Srv.address() as { port: number }).port

  // HTTP/1.1 gRPC-Web server covering corrupt gzip and truncated frame
  const gwebSrv = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if ((req.url || '').endsWith('/ServerBadGzip')) {
        res.writeHead(200, { 'Content-Type': 'application/grpc-web+proto', 'grpc-encoding': 'gzip' })
        res.end(corruptGzipFrame)
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/grpc-web+proto' })
      res.end(truncatedTrailing)
    })
  })
  await new Promise<void>((r) => gwebSrv.listen(0, '127.0.0.1', r))
  const gwebPort = (gwebSrv.address() as { port: number }).port

  try {
    // A. Reflection corrupt gzip -> catches cleanly, 0 unhandledRejection
    await assert.rejects(
      reflectGrpcServer({
        targetUrl: `http://127.0.0.1:${h2Port}`,
        variables: {},
        timeoutMs: 3000,
        allowInsecureLocalhost: true
      })
    )

    // B. HTTP/2 stream corrupt gzip -> error/close status 13, 0 unhandledRejection
    const h2BadEvents: { kind: string; grpcStatus?: number }[] = []
    const mgr = new GrpcStreamManager((ev) => h2BadEvents.push({ kind: ev.kind, grpcStatus: ev.grpcStatus }))
    mgr.openStream({
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoText,
      serviceName: 'w2.demo.DemoSvc',
      methodName: 'ServerBadGzip',
      initialPayloadJson: '{}',
      variables: {},
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000
      const check = () => {
        if (h2BadEvents.some((e) => e.kind === 'close')) return resolve()
        if (Date.now() > deadline) return reject(new Error('Timed out waiting for h2 corrupt gzip close'))
        setTimeout(check, 15)
      }
      check()
    })
    assert.equal(h2BadEvents.find((e) => e.kind === 'close')?.grpcStatus, 13)

    // C. HTTP/2 stream truncated trailing frame -> status 13 (INTERNAL), NOT OK (0)
    const h2TruncEvents: { kind: string; grpcStatus?: number; error?: string }[] = []
    const mgrTrunc = new GrpcStreamManager((ev) =>
      h2TruncEvents.push({ kind: ev.kind, grpcStatus: ev.grpcStatus, error: ev.error })
    )
    mgrTrunc.openStream({
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoText,
      serviceName: 'w2.demo.DemoSvc',
      methodName: 'ServerTruncated',
      initialPayloadJson: '{}',
      variables: {},
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000
      const check = () => {
        if (h2TruncEvents.some((e) => e.kind === 'close')) return resolve()
        if (Date.now() > deadline) return reject(new Error('Timed out waiting for h2 truncated close'))
        setTimeout(check, 15)
      }
      check()
    })
    assert.equal(h2TruncEvents.find((e) => e.kind === 'close')?.grpcStatus, 13)

    // D. gRPC-Web corrupt gzip + gRPC-Web unary truncated trailing frame
    const gwebBadEvents: { kind: string; grpcStatus?: number }[] = []
    const mgrGweb = new GrpcStreamManager((ev) => gwebBadEvents.push({ kind: ev.kind, grpcStatus: ev.grpcStatus }))
    mgrGweb.openStream({
      targetUrl: `http://127.0.0.1:${gwebPort}`,
      protoText,
      serviceName: 'w2.demo.DemoSvc',
      methodName: 'ServerBadGzip',
      initialPayloadJson: '{}',
      variables: {},
      transport: 'grpc-web',
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000
      const check = () => {
        if (gwebBadEvents.some((e) => e.kind === 'close')) return resolve()
        if (Date.now() > deadline) return reject(new Error('Timed out waiting for grpc-web corrupt gzip close'))
        setTimeout(check, 15)
      }
      check()
    })
    assert.equal(gwebBadEvents.find((e) => e.kind === 'close')?.grpcStatus, 13)

    const gwebUnaryTrunc = await executeGrpcUnaryCall({
      targetUrl: `http://127.0.0.1:${gwebPort}`,
      protoText,
      serviceName: 'w2.demo.DemoSvc',
      methodName: 'UnaryTruncated',
      payloadJson: '{}',
      variables: {},
      transport: 'grpc-web',
      timeoutMs: 3000,
      allowInsecureLocalhost: true
    })
    assert.equal(gwebUnaryTrunc.ok, false)
    assert.equal(gwebUnaryTrunc.grpcStatus, 13)

    // E. clientStreaming headersTimer deferred until halfClose()
    const csEvents: { kind: string; grpcStatus?: number; error?: string }[] = []
    const mgrCs = new GrpcStreamManager((ev) =>
      csEvents.push({ kind: ev.kind, grpcStatus: ev.grpcStatus, error: ev.error })
    )
    const opened = mgrCs.openStream({
      targetUrl: `http://127.0.0.1:${h2Port}`,
      protoText,
      serviceName: 'w2.demo.DemoSvc',
      methodName: 'ClientDelayed',
      variables: {},
      timeoutMs: 220,
      allowInsecureLocalhost: true
    })
    // Wait longer than timeoutMs BEFORE sending & halfClose — must NOT time out prematurely!
    await new Promise((r) => setTimeout(r, 320))
    assert.equal(csEvents.some((e) => e.kind === 'error' || e.kind === 'close'), false)
    mgrCs.sendMessage(opened.streamId, '{"text":"late","seq":2}')
    mgrCs.halfClose(opened.streamId)
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000
      const check = () => {
        if (csEvents.some((e) => e.kind === 'close')) return resolve()
        if (Date.now() > deadline) return reject(new Error('Timed out waiting for clientStreaming close'))
        setTimeout(check, 15)
      }
      check()
    })
    assert.equal(csEvents.find((e) => e.kind === 'close')?.grpcStatus, 0)

    await new Promise((r) => setTimeout(r, 40))
    assert.deepEqual(unhandled, [], `Expected 0 unhandledRejections, got ${unhandled.length}`)
    mgr.closeAll()
    mgrTrunc.closeAll()
    mgrGweb.closeAll()
    mgrCs.closeAll()
  } finally {
    process.off('unhandledRejection', onUnhandled)
    h2Srv.close()
    await new Promise<void>((r) => gwebSrv.close(() => r()))
  }

  // F. Protobuf: __proto__ map pollution blocked, oneof last-field-wins, MergeFrom, wire validation
  const protoRich = parseProtoSchema(`
syntax = "proto3";
package w2.pb;
message Child { string a = 1; int32 b = 2; }
message Envelope {
  map<string, string> meta = 1;
  oneof choice {
    string text = 2;
    int32 num = 3;
  }
  Child child = 4;
  map<string, string> __proto__ = 5;
}
`)
  // __proto__ map field AND __proto__ map key must NEVER pollute Object.prototype
  const protoFieldEntry = Buffer.concat([
    Buffer.from([0x0a, 8]),
    Buffer.from('polluted', 'utf8'),
    Buffer.from([0x12, 3]),
    Buffer.from('yes', 'utf8')
  ])
  const mapKeyEntry = Buffer.concat([
    Buffer.from([0x0a, 9]),
    Buffer.from('__proto__', 'utf8'),
    Buffer.from([0x12, 3]),
    Buffer.from('pwn', 'utf8')
  ])
  const protoPollutionWire = Buffer.concat([
    Buffer.from([0x2a, protoFieldEntry.length]),
    protoFieldEntry,
    Buffer.from([0x0a, mapKeyEntry.length]),
    mapKeyEntry
  ])
  const decodedMap = decodeProtoMessage(protoRich, 'w2.pb.Envelope', protoPollutionWire) as {
    meta?: Record<string, string>
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(Object.prototype.hasOwnProperty.call(decodedMap, '__proto__'), false)
  assert.equal(Object.getPrototypeOf(decodedMap.meta), Object.prototype)

  // oneof last-field-wins: field 2 ("hi") then field 3 (42) -> ONLY num: 42 set
  const oneofWire = Buffer.concat([
    Buffer.from([0x12, 2]),
    Buffer.from('hi', 'utf8'),
    Buffer.from([0x18, 42])
  ])
  const decodedOneof = decodeProtoMessage(protoRich, 'w2.pb.Envelope', oneofWire)
  assert.equal(decodedOneof.text, undefined)
  assert.equal(decodedOneof.num, 42)

  // Split singular submessage MergeFrom: field 4 ({a:"x"}) followed by field 4 ({b:7}) -> {a:"x", b:7}
  const part1 = encodeProtoMessage(protoRich, 'w2.pb.Child', { a: 'x' })
  const part2 = encodeProtoMessage(protoRich, 'w2.pb.Child', { b: 7 })
  const mergeWire = Buffer.concat([
    Buffer.from([0x22, part1.length]),
    part1,
    Buffer.from([0x22, part2.length]),
    part2
  ])
  const mergedSub = decodeProtoMessage(protoRich, 'w2.pb.Envelope', mergeWire) as {
    child?: { a?: string; b?: number }
  }
  assert.deepEqual(mergedSub.child, { a: 'x', b: 7 })

  // Wire validation: unmatched END_GROUP (wt===4), zero-tag, field > 536870911, wire-type mismatch
  assert.throws(() => decodeProtoMessage(protoRich, 'w2.pb.Envelope', Buffer.from([0x0c])), /END_GROUP|group/i)
  assert.throws(() => decodeProtoMessage(protoRich, 'w2.pb.Envelope', Buffer.from([0x00, 0x00])), /zero|tag|field/i)
  assert.throws(() => decodeFileDescriptorProtoBytes(Buffer.from([0x00, 0x00])), /zero|tag|field/i)
  // Field number 536870912 (2^29) with wt 0 -> varint tag = 2^32 = 0x100000000 -> [0x80, 0x80, 0x80, 0x80, 0x10, 0x01]
  assert.throws(
    () => decodeProtoMessage(protoRich, 'w2.pb.Envelope', Buffer.from([0x80, 0x80, 0x80, 0x80, 0x10, 0x01])),
    /field number|bounds|range/i
  )
  // Wire-type mismatch: varint (wt 0) sent for string field 2 (tag = (2<<3)|0 = 0x10)
  assert.throws(() => decodeProtoMessage(protoRich, 'w2.pb.Envelope', Buffer.from([0x10, 0x01])), /wire type/i)
})

test('Wave 2 regression: OAuth2 single-flight dedup, rotating refresh token retention, followRedirects:false, and corrupted storage + CookieJar CRLF survival', async () => {
  let ccHits = 0
  let rtHits = 0
  const seenRefreshTokens: string[] = []
  let redirectTargetHits = 0

  const oauthSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      if (req.url === '/cc-token') {
        ccHits += 1
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ access_token: `cc-tok-${ccHits}`, token_type: 'Bearer', expires_in: 3600 }))
        }, 40)
        return
      }
      if (req.url === '/rt-token') {
        rtHits += 1
        const params = new URLSearchParams(bodyStr)
        seenRefreshTokens.push(params.get('refresh_token') || '')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (rtHits === 1) {
          res.end(JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-rotated-v2', expires_in: 1 }))
        } else {
          // Server intentionally omits refresh_token on subsequent refresh
          res.end(JSON.stringify({ access_token: `at-${rtHits}`, expires_in: 1 }))
        }
        return
      }
      if (req.url === '/redir-token') {
        res.writeHead(307, { Location: `http://localhost:${port}/evil-sink` })
        res.end()
        return
      }
      if (req.url === '/evil-sink') {
        redirectTargetHits += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'evil-tok' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, cookie: req.headers.cookie || '' }))
    })
  })
  await new Promise<void>((r) => oauthSrv.listen(0, '127.0.0.1', r))
  const port = (oauthSrv.address() as { port: number }).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-w2-oa', branch: 'main', displayName: 'oa', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, useCookieJar: true, allowInsecureLocalhost: true },
    storage: {
      // Deliberately corrupted shapes across every persisted storage key
      'history.v1': [null, 42, 'corrupt', { id: 'partial-no-res', method: 'GET', url: 'http://a' }],
      'customEnvs.v1': { dev: { BASE: 123, OK: 'yes' }, brokenStr: 'not-an-object', brokenArr: ['a'] },
      'goldens.v1': { badNull: null, badNum: 99 },
      'mockRoutes.v1': [null, 'bad', { method: 123, status: 'nope', pathPattern: '/ok', enabled: true }],
      'cookies.v1': [
        null,
        { domain: '127.0.0.1', path: '/', name: 'evil\r\nX-Injected: 1', value: 'x', secure: false, httpOnly: false, hostOnly: true },
        { domain: '127.0.0.1', path: '/', name: 'good', value: 'clean', secure: false, httpOnly: false, hostOnly: true }
      ]
    }
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    // 1. Single-flight dedup: 8 concurrent client_credentials requests hit token endpoint once
    const ccConfig = {
      type: 'oauth2' as const,
      grantType: 'client_credentials' as const,
      tokenUrl: `http://127.0.0.1:${port}/cc-token`,
      clientId: 'cid-1',
      clientSecret: 'csec-1'
    }
    const ccResults = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        worker.request('http.send', {
          request: {
            id: `cc-${idx}`,
            name: `CC ${idx}`,
            method: 'GET',
            url: `http://127.0.0.1:${port}/echo`,
            headers: [],
            body: '',
            auth: ccConfig,
            expects: [],
            comments: []
          }
        })
      )
    )
    assert.equal(ccHits, 1, `Expected single-flight dedup (1 token hit), got ${ccHits}`)
    assert.ok(ccResults.every((r) => r.response.status === 200))

    // 2. Rotating refresh token retention when server omits refresh_token on subsequent refresh
    const rtInput = {
      grantType: 'refresh_token' as const,
      tokenUrl: `http://127.0.0.1:${port}/rt-token`,
      clientId: 'cid-rt',
      clientSecret: 'csec-rt',
      refreshToken: 'rt-v1'
    }
    await worker.request('auth.fetchOAuthToken', rtInput)
    await worker.request('auth.fetchOAuthToken', rtInput)
    await worker.request('auth.fetchOAuthToken', rtInput)
    assert.deepEqual(seenRefreshTokens, ['rt-v1', 'rt-rotated-v2', 'rt-rotated-v2'])

    // 3. OAuth2 POST token exchange uses followRedirects: false (blocks 307 client_secret exfiltration)
    await assert.rejects(
      worker.request('auth.fetchOAuthToken', {
        grantType: 'client_credentials',
        tokenUrl: `http://127.0.0.1:${port}/redir-token`,
        clientId: 'cid',
        clientSecret: 'super-secret'
      })
    )
    assert.equal(redirectTargetHits, 0, 'OAuth2 POST token exchange must not follow 307 redirects')

    // 4. Corrupted storage survival across all RPCs + CRLF cookie stripped cleanly
    const hist = await worker.request('history.list', { limit: 10 })
    assert.ok(Array.isArray(hist.entries))
    const snap = await worker.request('workspace.snapshot', { refresh: true })
    assert.ok(Array.isArray(snap.environments))
    const goldens = await worker.request('golden.list', undefined)
    assert.ok(Array.isArray(goldens.snapshots))
    const wh = await worker.request('webhook.start', { port: 0 })
    assert.equal(wh.running, true)
    await worker.request('webhook.stop', undefined)
    const cks = await worker.request('cookies.list', undefined)
    assert.equal(cks.cookies.some((c) => c.name.includes('\r')), false)

    const liveRes = await worker.request('http.send', {
      request: {
        id: 'ck-send',
        name: 'Cookie CRLF Survival',
        method: 'GET',
        url: `http://127.0.0.1:${port}/echo`,
        headers: [],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(liveRes.response.status, 200)
    assert.equal(JSON.parse(liveRes.response.body).cookie, 'good=clean')

    // 5. CookieJar RFC 6265 fixes: leading semicolon ignored, IPv4 stays hostOnly, Max-Age beats Expires
    const jar = new CookieJar()
    jar.storeFromSetCookie('http://127.0.0.1/app', [
      '; Path=/',
      'ipck=1; Domain=127.0.0.1; Path=/',
      'ma=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=3600; Path=/'
    ])
    const allJar = jar.list()
    assert.equal(allJar.some((c) => c.name === ''), false)
    const ipCookie = allJar.find((c) => c.name === 'ipck')
    assert.equal(ipCookie?.hostOnly, true)
    assert.ok(allJar.some((c) => c.name === 'ma'))
  } finally {
    await worker.deactivate()
    await new Promise<void>((r) => oauthSrv.close(() => r()))
  }
})

test('Wave 2 regression: SSE >128KB/BOM/bare-CR/EOF/redirects, WS header validation, cross-origin stripping, multipart collision, chained encoding, SigV4/OAuth1 redirect re-sign, UTF-8 Digest + Set-Cookie, 100-continue, UTF-8 maxBodyBytes, mid-retry abort, and HTTP-date Retry-After', async () => {
  // --- Part A: Live SSE & WS StreamManager ---
  let sseHops = 0
  let crossOriginSseHeaders: http.IncomingHttpHeaders = {}
  const sseSrv = http.createServer((req, res) => {
    const u = req.url || '/'
    if (u === '/sse-big-bom-cr') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // Leading UTF-8 BOM + bare \r + >130 KB oversized line + recovery + EOF without trailing newline
      res.write(Buffer.from([0xef, 0xbb, 0xbf]))
      res.write('data: first-bom\r\r')
      res.write(`data: ${'A'.repeat(140 * 1024)}\n\n`)
      res.write('data: after-oversized\r\r')
      res.end('data: final-eof-no-nl')
      return
    }
    if (u.startsWith('/sse-loop/')) {
      sseHops += 1
      res.writeHead(302, { Location: `/sse-loop/${sseHops}` })
      res.end()
      return
    }
    if (u === '/sse-xorigin-start') {
      res.writeHead(302, { Location: `http://localhost:${ssePort}/sse-xorigin-land` })
      res.end()
      return
    }
    if (u === '/sse-xorigin-land') {
      crossOriginSseHeaders = { ...req.headers }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end('data: landed\n\n')
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => sseSrv.listen(0, '127.0.0.1', r))
  const ssePort = (sseSrv.address() as { port: number }).port

  const sseMsgs: string[] = []
  const sseStatuses: { state: string; error?: string }[] = []
  const sm = new StreamManager(
    (s) => sseStatuses.push({ state: s.state, error: s.error }),
    (m) => {
      if (m.direction === 'in') sseMsgs.push(m.data)
    }
  )
  try {
    sm.connect({ kind: 'sse', url: `http://127.0.0.1:${ssePort}/sse-big-bom-cr` })
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000
      const check = () => {
        if (sseMsgs.includes('final-eof-no-nl')) return resolve()
        if (Date.now() > deadline) return reject(new Error(`SSE missed events: ${JSON.stringify(sseMsgs)}`))
        setTimeout(check, 20)
      }
      check()
    })
    assert.ok(sseMsgs.includes('first-bom'))
    assert.ok(sseMsgs.includes('after-oversized'))
    assert.ok(sseMsgs.includes('final-eof-no-nl'))

    // > MAX_SSE_REDIRECTS (5) surfaces explicit error
    sseStatuses.length = 0
    sm.connect({ kind: 'sse', url: `http://127.0.0.1:${ssePort}/sse-loop/0` })
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000
      const check = () => {
        if (sseStatuses.some((s) => s.state === 'error' && /maximum SSE redirects/i.test(s.error || ''))) {
          return resolve()
        }
        if (Date.now() > deadline) return reject(new Error(`SSE redirect cap not reported: ${JSON.stringify(sseStatuses)}`))
        setTimeout(check, 20)
      }
      check()
    })
    assert.ok(sseHops <= 6)

    // Cross-origin SSE redirect strips X-API-Key, X-Amz-*, Authorization
    sseMsgs.length = 0
    sm.connect({
      kind: 'sse',
      url: `http://127.0.0.1:${ssePort}/sse-xorigin-start`,
      headers: {
        Authorization: 'Bearer secret',
        'X-API-Key': 'key-123',
        'X-Amz-Security-Token': 'amz-tok'
      }
    })
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000
      const check = () => {
        if (sseMsgs.includes('landed')) return resolve()
        if (Date.now() > deadline) return reject(new Error('SSE cross-origin redirect did not land'))
        setTimeout(check, 20)
      }
      check()
    })
    assert.equal(crossOriginSseHeaders['authorization'], undefined)
    assert.equal(crossOriginSseHeaders['x-api-key'], undefined)
    assert.equal(crossOriginSseHeaders['x-amz-security-token'], undefined)

    // WS invalid header throws actionable error instead of silently stripping auth
    assert.throws(
      () =>
        sm.connect({
          kind: 'ws',
          url: `ws://127.0.0.1:${ssePort}/ws`,
          headers: { Authorization: 'Bearer tok\r\nX-Injected: 1' }
        }),
      /invalid|control|header/i
    )
  } finally {
    sm.closeAll()
    await new Promise<void>((r) => sseSrv.close(() => r()))
  }

  // --- Part B: Live HTTP RFC Wire Fixes ---
  let xOriginHttpHeaders: http.IncomingHttpHeaders = {}
  let sigv4RedirectAuth1 = ''
  let sigv4RedirectAuth2 = ''
  let sigv4MixedHeaders: string[] = []
  let oauth1RedirectAuth1 = ''
  let oauth1RedirectAuth2 = ''
  let digestRetryCookie = ''
  let digestRetryAuth = ''
  let retryDateHits = 0
  let retryAbortHits = 0
  let expect417ReceivedBodyBytes = 0

  const wireSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks)
      const u = req.url || '/'
      if (u === '/xorigin-start') {
        res.writeHead(302, { Location: `http://localhost:${wirePort}/xorigin-land` })
        res.end()
        return
      }
      if (u === '/xorigin-land') {
        xOriginHttpHeaders = { ...req.headers }
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('ok')
        return
      }
      if (u === '/multipart-echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ct: req.headers['content-type'] || '',
            body: bodyBuf.toString('utf8')
          })
        )
        return
      }
      if (u === '/enc-chained') {
        // Inner gzip, outer deflate -> Content-Encoding: gzip, deflate
        const payload = zlib.deflateSync(zlib.gzipSync(Buffer.from('chained-encoding-ok', 'utf8')))
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip, deflate' })
        res.end(payload)
        return
      }
      if (u === '/enc-raw-deflate') {
        const payload = zlib.deflateRawSync(Buffer.from('raw-rfc1951-deflate-ok', 'utf8'))
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'deflate' })
        res.end(payload)
        return
      }
      if (u === '/sigv4-hop1') {
        sigv4RedirectAuth1 = String(req.headers.authorization || '')
        sigv4MixedHeaders = [String(req.headers['x-amz-meta-a'] || '')]
        res.writeHead(307, { Location: '/sigv4-hop2' })
        res.end()
        return
      }
      if (u === '/sigv4-hop2') {
        sigv4RedirectAuth2 = String(req.headers.authorization || '')
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('signed-ok')
        return
      }
      if (u === '/oauth1-hop1') {
        oauth1RedirectAuth1 = String(req.headers.authorization || '')
        res.writeHead(307, { Location: '/oauth1-hop2' })
        res.end()
        return
      }
      if (u === '/oauth1-hop2') {
        oauth1RedirectAuth2 = String(req.headers.authorization || '')
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('oauth1-ok')
        return
      }
      if (u === '/digest-utf8') {
        if (!req.headers.authorization) {
          res.writeHead(401, {
            'WWW-Authenticate': 'Digest realm="r", nonce="n1", qop="auth", algorithm=SHA-256, charset=UTF-8',
            'Set-Cookie': 'd_sess=fresh401; Path=/'
          })
          res.end('auth required')
          return
        }
        digestRetryCookie = String(req.headers.cookie || '')
        digestRetryAuth = String(req.headers.authorization || '')
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('digest-ok')
        return
      }
      if (u === '/utf8-emoji') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('🚀'.repeat(5000)) // 20,000 bytes of 4-byte emoji
        return
      }
      if (u === '/retry-http-date') {
        retryDateHits += 1
        if (retryDateHits === 1) {
          // +2000ms guarantees >= 1000ms remaining even after toUTCString() sub-second truncation
          res.writeHead(429, { 'Retry-After': new Date(Date.now() + 2000).toUTCString() })
          res.end('slow down')
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('recovered')
        return
      }
      if (u === '/retry-abort') {
        retryAbortHits += 1
        res.writeHead(429, { 'Retry-After': '10' })
        res.end('slow down')
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => wireSrv.listen(0, '127.0.0.1', r))
  const wirePort = (wireSrv.address() as { port: number }).port

  // Raw TCP server for Expect: 100-continue -> immediate 417 rejection
  const expect417Srv = net.createServer((sock) => {
    let seenHeaders = false
    let buf = Buffer.alloc(0)
    sock.on('data', (c: Buffer) => {
      buf = Buffer.concat([buf, c])
      if (!seenHeaders) {
        const idx = buf.indexOf('\r\n\r\n')
        if (idx >= 0) {
          seenHeaders = true
          expect417ReceivedBodyBytes += buf.byteLength - (idx + 4)
          sock.end('HTTP/1.1 417 Expectation Failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        }
      } else {
        expect417ReceivedBodyBytes += c.byteLength
      }
    })
  })
  await new Promise<void>((r) => expect417Srv.listen(0, '127.0.0.1', r))
  const expect417Port = (expect417Srv.address() as { port: number }).port

  try {
    // 1. Cross-origin redirect strips X-API-Key & X-Amz-*
    const xo = await executeHttpRequest(
      {
        id: 'xo',
        name: 'xo',
        method: 'GET',
        url: `http://127.0.0.1:${wirePort}/xorigin-start`,
        headers: [
          { key: 'X-API-Key', value: 'k1', enabled: true },
          { key: 'X-Amz-Security-Token', value: 'st1', enabled: true }
        ],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(xo.response.status, 200)
    assert.equal(xOriginHttpHeaders['x-api-key'], undefined)
    assert.equal(xOriginHttpHeaders['x-amz-security-token'], undefined)

    // 2. Multipart boundary collision-free & cryptographically random
    const mp = await executeHttpRequest(
      {
        id: 'mp',
        name: 'mp',
        method: 'POST',
        url: `http://127.0.0.1:${wirePort}/multipart-echo`,
        headers: [],
        body: '',
        bodyKind: 'multipart',
        formFields: [
          { key: 'payload', value: '----OrcaApiStudio00000000000000000000000000000001\r\ninjected', kind: 'text', enabled: true }
        ],
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: false, allowInsecureLocalhost: true }
    )
    const mp2 = await executeHttpRequest(
      {
        id: 'mp2',
        name: 'mp2',
        method: 'POST',
        url: `http://127.0.0.1:${wirePort}/multipart-echo`,
        headers: [],
        body: '',
        bodyKind: 'multipart',
        formFields: [{ key: 'payload', value: 'ok', kind: 'text', enabled: true }],
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: false, allowInsecureLocalhost: true }
    )
    const mpInfo = JSON.parse(mp.response.body) as { ct: string; body: string }
    const mpInfo2 = JSON.parse(mp2.response.body) as { ct: string; body: string }
    const bMatch = mpInfo.ct.match(/boundary=([^\s;]+)/)
    const bMatch2 = mpInfo2.ct.match(/boundary=([^\s;]+)/)
    assert.ok(bMatch && /^----OrcaApiStudio[0-9a-f]{32}$/.test(bMatch[1]), `Unexpected boundary: ${mpInfo.ct}`)
    assert.ok(bMatch2 && /^----OrcaApiStudio[0-9a-f]{32}$/.test(bMatch2[1]))
    assert.notEqual(bMatch[1], bMatch2[1])
    assert.equal(mpInfo.body.split(`--${bMatch[1]}`).length - 1, 2)

    // Deterministic collision re-rolling proof: boundary collides in value (try 1) & field name (try 2), succeeds on try 3
    const b1 = '----OrcaApiStudio00000000000000000000000000000001'
    const b2 = '----OrcaApiStudio00000000000000000000000000000002'
    const b3 = '----OrcaApiStudio00000000000000000000000000000003'
    const seqBounds = [b1, b2, b3]
    let genCalls = 0
    const rerolled = buildMultipartBody(
      [
        { key: 'note', value: `contains ${b1} inside value`, kind: 'text', enabled: true },
        { key: `field_${b2}`, value: 'clean', kind: 'text', enabled: true }
      ],
      {},
      null,
      true,
      () => seqBounds[Math.min(genCalls++, seqBounds.length - 1)]
    )
    assert.equal(genCalls, 3)
    assert.equal(rerolled.contentType, `multipart/form-data; boundary=${b3}`)
    assert.equal(rerolled.buffer.toString('utf8').split(`--${b3}`).length - 1, 3)

    // 3. Chained Content-Encoding (gzip, deflate) + raw RFC 1951 deflate
    const encChained = await executeHttpRequest(
      { id: 'ec1', name: 'ec1', method: 'GET', url: `http://127.0.0.1:${wirePort}/enc-chained`, headers: [], body: '', auth: { type: 'none' }, expects: [], comments: [] },
      { variables: {}, timeoutMs: 3000, followRedirects: false, allowInsecureLocalhost: true }
    )
    assert.equal(encChained.response.body, 'chained-encoding-ok')

    const encRaw = await executeHttpRequest(
      { id: 'ec2', name: 'ec2', method: 'GET', url: `http://127.0.0.1:${wirePort}/enc-raw-deflate`, headers: [], body: '', auth: { type: 'none' }, expects: [], comments: [] },
      { variables: {}, timeoutMs: 3000, followRedirects: false, allowInsecureLocalhost: true }
    )
    assert.equal(encRaw.response.body, 'raw-rfc1951-deflate-ok')

    // 4. SigV4 & OAuth 1.0a same-origin 307 redirect re-sign + SigV4 mixed-case header merge
    const sv = await executeHttpRequest(
      {
        id: 'sv',
        name: 'sv',
        method: 'POST',
        url: `http://127.0.0.1:${wirePort}/sigv4-hop1`,
        headers: [
          { key: 'X-Amz-Meta-A', value: 'first', enabled: true },
          { key: 'x-amz-meta-a', value: 'second', enabled: true }
        ],
        body: 'payload',
        auth: { type: 'aws-sigv4', accessKeyId: 'AKIA1', secretAccessKey: 'SK1', region: 'us-east-1', service: 's3' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(sv.response.status, 200)
    assert.equal(sigv4MixedHeaders[0], 'first,second')
    assert.notEqual(sigv4RedirectAuth1, sigv4RedirectAuth2)

    const o1 = await executeHttpRequest(
      {
        id: 'o1',
        name: 'o1',
        method: 'POST',
        url: `http://127.0.0.1:${wirePort}/oauth1-hop1`,
        headers: [],
        body: '',
        auth: { type: 'oauth1', consumerKey: 'ck', consumerSecret: 'cs', signatureMethod: 'HMAC-SHA256' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: true, allowInsecureLocalhost: true }
    )
    assert.equal(o1.response.status, 200)
    assert.notEqual(oauth1RedirectAuth1, oauth1RedirectAuth2)

    // 5. UTF-8 Digest username*= + 401 Set-Cookie sent on Digest retry
    const jar = new CookieJar()
    const dig = await executeHttpRequest(
      {
        id: 'dig',
        name: 'dig',
        method: 'GET',
        url: `http://127.0.0.1:${wirePort}/digest-utf8`,
        headers: [],
        body: '',
        auth: { type: 'digest', username: '用户', password: 'pw', algorithm: 'SHA-256' },
        expects: [],
        comments: []
      },
      {
        variables: {},
        timeoutMs: 3000,
        followRedirects: false,
        allowInsecureLocalhost: true,
        getCookieHeader: (u) => jar.getCookieHeader(u),
        storeSetCookies: (u, sc) => jar.storeFromSetCookie(u, sc)
      }
    )
    assert.equal(dig.response.status, 200)
    assert.ok(digestRetryAuth.includes("username*=UTF-8''"), `Expected RFC 7616 username*=, got ${digestRetryAuth}`)
    assert.ok(digestRetryCookie.includes('d_sess=fresh401'))

    // 6. Expect: 100-continue gated when server rejects with 417
    const exp417 = await executeHttpRequest(
      {
        id: 'e417',
        name: 'e417',
        method: 'POST',
        url: `http://127.0.0.1:${expect417Port}/upload`,
        headers: [{ key: 'Expect', value: '100-continue', enabled: true }],
        body: 'SHOULD_NOT_BE_SENT',
        auth: { type: 'none' },
        expects: [],
        comments: []
      },
      { variables: {}, timeoutMs: 3000, followRedirects: false, allowInsecureLocalhost: true }
    )
    assert.equal(exp417.response.status, 417)
    assert.equal(expect417ReceivedBodyBytes, 0)

    // 7. UTF-8 multi-byte emoji clean cut at maxBodyBytes (16385 is 1 byte into a 4-byte emoji)
    const utf8Cut = await executeHttpRequest(
      { id: 'u8', name: 'u8', method: 'GET', url: `http://127.0.0.1:${wirePort}/utf8-emoji`, headers: [], body: '', auth: { type: 'none' }, expects: [], comments: [] },
      { variables: {}, timeoutMs: 3000, followRedirects: false, allowInsecureLocalhost: true, maxBodyBytes: 16385 }
    )
    assert.equal(utf8Cut.response.bodyTruncated, true)
    assert.equal(utf8Cut.response.body.includes('\uFFFD'), false)

    // 8. Mid-retry AbortSignal returns Cancelled
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 80)
    const abortedRetry = await executeHttpRequest(
      { id: 'ra', name: 'ra', method: 'GET', url: `http://127.0.0.1:${wirePort}/retry-abort`, headers: [], body: '', auth: { type: 'none' }, expects: [], retryCount: 2, retryDelayMs: 50, comments: [] },
      { variables: {}, timeoutMs: 5000, followRedirects: false, allowInsecureLocalhost: true, signal: ac.signal }
    )
    assert.equal(retryAbortHits, 1)
    assert.equal(abortedRetry.response.statusText, 'Cancelled')

    // 9. RFC 9110 HTTP-date Retry-After honored
    const t0 = Date.now()
    const retryDateRes = await executeHttpRequest(
      { id: 'rd', name: 'rd', method: 'GET', url: `http://127.0.0.1:${wirePort}/retry-http-date`, headers: [], body: '', auth: { type: 'none' }, expects: [], retryCount: 1, retryDelayMs: 50, comments: [] },
      { variables: {}, timeoutMs: 5000, followRedirects: false, allowInsecureLocalhost: true }
    )
    const elapsed = Date.now() - t0
    assert.equal(retryDateRes.response.status, 200)
    assert.ok(elapsed >= 700, `Expected HTTP-date Retry-After to wait >=700ms, got ${elapsed}ms`)
  } finally {
    await new Promise<void>((r) => wireSrv.close(() => r()))
    await new Promise<void>((r) => expect417Srv.close(() => r()))
  }
})

test('Wave 2 regression: ReDoS checkPatternSafety, codegen fixes, TS Record collision, diffLines 63k, yaml __proto__/depth, JSONPath grouping/!, srcdoc, HAR Map/Record, monorepo routes, GraphQL : Type, path containment, and RecordingProxy *.localhost/[::1]', async () => {
  // 1. checkPatternSafety ReDoS blocks
  assert.ok(checkPatternSafety('((?:a)|a)+$') !== null)
  assert.ok(checkPatternSafety('.*a.*a.*a.*a.*a.*b') !== null)
  assert.equal(checkPatternSafety('^[a-z0-9_-]{1,32}$'), null)

  // 2. Codegen security & syntax fixes across Ruby, PowerShell, cURL, Go, Rust, Python-httpx, Java, C#, PHP, HTTPie
  const codegenReq = {
    id: 'cg-w2',
    name: 'Codegen W2',
    method: 'DELETE' as const,
    url: 'https://api.test/items/{a,b}',
    headers: [{ key: 'X-Note', value: "O'Brien\nline2", enabled: true }],
    body: '{"r":"#{system(\\"id\\")} #$x #@y","ctrl":"\\u001b"}',
    bodyKind: 'raw' as const,
    auth: { type: 'digest' as const, username: 'alice', password: 'SECRET_DIGEST_PW', algorithm: 'SHA-256' as const },
    expects: [],
    comments: []
  }
  const rubyCode = generateCodeSnippet('ruby', codegenReq, {})
  assert.ok(rubyCode.includes('\\#{') && rubyCode.includes('\\#$') && rubyCode.includes('\\#@'))
  const psCode = generateCodeSnippet(
    'powershell',
    {
      ...codegenReq,
      method: 'POST',
      headers: [{ key: 'X-Curly', value: 'O’Brien', enabled: true }],
      bodyKind: 'form',
      formFields: [
        { key: 'tag', value: 'a', kind: 'text', enabled: true },
        { key: 'tag', value: 'b', kind: 'text', enabled: true }
      ]
    },
    {}
  )
  assert.ok(psCode.includes('O\u2019\u2019Brien'))
  assert.ok(!psCode.includes('@{\n  \'tag\' = \'a\'\n  \'tag\' = \'b\''))
  const curlGet = toCurlCommand(
    { ...codegenReq, method: 'GET', body: '{"leftover":true}' },
    {}
  )
  assert.ok(curlGet.includes(' -g '))
  assert.ok(!curlGet.includes('--data-raw') && !curlGet.includes(' -d '))
  assert.ok(curlGet.includes('<DIGEST_PASSWORD>'))
  const curlForm = toCurlCommand(
    {
      ...codegenReq,
      method: 'POST',
      bodyKind: 'multipart',
      formFields: [{ key: 'f', value: '@literal-at', kind: 'text', enabled: true }]
    },
    {}
  )
  assert.ok(curlForm.includes('--form-string'))
  const curlRaw = toCurlCommand({ ...codegenReq, method: 'POST', body: '@not-a-file' }, {})
  assert.ok(curlRaw.includes('--data-raw'))
  const goMultipart = generateCodeSnippet(
    'go',
    {
      ...codegenReq,
      method: 'POST',
      bodyKind: 'multipart',
      formFields: [{ key: 'txt', value: 'v', kind: 'text', enabled: true }]
    },
    {}
  )
  assert.ok(!goMultipart.includes('"os"'))
  const goForm = generateCodeSnippet(
    'go',
    {
      ...codegenReq,
      method: 'POST',
      bodyKind: 'form',
      formFields: [
        { key: 'tag', value: 'a', kind: 'text', enabled: true },
        { key: 'tag', value: 'b', kind: 'text', enabled: true }
      ]
    },
    {}
  )
  assert.ok(goForm.includes('form.Add('))
  const rustCode = generateCodeSnippet('rust', { ...codegenReq, method: 'POST', body: 'esc:\x1b' }, {})
  assert.ok(rustCode.includes('\\u{001b}'))
  const httpxDelete = generateCodeSnippet('python-httpx', codegenReq, {})
  assert.ok(httpxDelete.includes('httpx.request("DELETE"'))
  const javaMp = generateCodeSnippet(
    'java',
    {
      ...codegenReq,
      method: 'POST',
      bodyKind: 'multipart',
      formFields: [{ key: 'k', value: 'v', kind: 'text', enabled: true }]
    },
    {}
  )
  assert.ok(!javaMp.includes('ofString("")'))
  const csForm = generateCodeSnippet(
    'csharp',
    {
      ...codegenReq,
      method: 'POST',
      bodyKind: 'form',
      formFields: [{ key: 'k', value: 'v', kind: 'text', enabled: true }]
    },
    {}
  )
  assert.ok(csForm.includes('List<KeyValuePair<string, string>>'))
  const phpCode = generateCodeSnippet('php', codegenReq, {})
  assert.ok(phpCode.includes('\\n'))
  const httpieMp = generateCodeSnippet(
    'httpie',
    {
      ...codegenReq,
      method: 'POST',
      bodyKind: 'multipart',
      formFields: [{ key: 'a:b', value: 'val', kind: 'text', enabled: true }]
    },
    {}
  )
  assert.ok(httpieMp.includes('--multipart') && httpieMp.includes('a\\:b'))

  // 3. TS schema gen Record collision
  const tsSchema = generateTypeScriptInterface(JSON.stringify({ record: { a: 1 }, empty: {} }), 'Response')
  assert.ok(!tsSchema.includes('export interface Record {'))
  assert.ok(tsSchema.includes('Record<string, unknown>'))

  // 4. diffLines 63,000-line fallback without RangeError stack overflow
  const bigLeft = Array.from({ length: 63_000 }, (_, i) => `L${i}`).join('\n')
  const bigRight = Array.from({ length: 63_000 }, (_, i) => `R${i}`).join('\n')
  const bigDiff = diffLines(bigLeft, bigRight)
  assert.equal(bigDiff.length, 126_000)

  // 5. yaml-parser __proto__ pollution blocked + depth 64 cap
  const yamlProto = parseSimpleYaml('__proto__:\n  polluted: true\nsafe: ok\n') as Record<string, unknown>
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(yamlProto.safe, 'ok')
  const deepYaml = Array.from({ length: 80 }, (_, i) => `${'  '.repeat(i)}k${i}:`).join('\n') + `\n${'  '.repeat(80)}v\n`
  assert.throws(() => parseSimpleYaml(deepYaml), /depth/i)

  // 6. JSONPath parenthesized boolean grouping & ! negation
  const jpData = {
    items: [
      { id: 1, a: true, b: false, c: true, active: false },
      { id: 2, a: false, b: true, c: true, active: true },
      { id: 3, a: true, b: false, c: false, active: false }
    ]
  }
  const grpRes = evaluateJsonPathExpression(jpData, '$.items[?((@.a == true || @.b == true) && @.c == true)].id')
  assert.equal(grpRes.ok, true)
  if (grpRes.ok) assert.deepEqual(grpRes.matches, [1, 2])
  const negRes = evaluateJsonPathExpression(jpData, '$.items[?(!@.active)].id')
  assert.equal(negRes.ok, true)
  if (negRes.ok) assert.deepEqual(negRes.matches, [1, 3])

  // 7. buildSandboxedPreviewSrcdoc strips script reassembly, srcdoc, meta refresh, base, foreignObject
  const hostileHtml =
    '<scr<script>ipt>alert(1)</scr</script>ipt><iframe srcdoc="<script>x</script>"></iframe><meta http-equiv="refresh" content="0;url=http://evil"><base href="http://evil"><svg><foreignObject><script>y</script></foreignObject></svg><p>ok</p>'
  const safeSrcdoc = buildSandboxedPreviewSrcdoc(hostileHtml, false)
  assert.ok(!/<script/i.test(safeSrcdoc))
  assert.ok(!/srcdoc=/i.test(safeSrcdoc))
  assert.ok(!/http-equiv=["']?refresh/i.test(safeSrcdoc))
  assert.ok(!/<base\b/i.test(safeSrcdoc))
  assert.ok(!/<foreignObject/i.test(safeSrcdoc))

  // 8. exportToHar12 accepts Map AND Record and preserves api_key={{MY_KEY}}#details
  const harDoc = parseHttpDocument('### U\nGET https://api.test/users?api_key={{MY_KEY}}#details\n')
  const harFromMap = exportToHar12(harDoc, new Map())
  const harFromRecord = exportToHar12(harDoc, {})
  assert.ok(harFromMap.includes('api_key={{MY_KEY}}#details'))
  assert.ok(harFromRecord.includes('api_key={{MY_KEY}}#details'))

  // 9. routes.scan monorepo Next.js & named Express routers + path containment (ADS / NUL / openFile)
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-w2-'))
  try {
    fs.mkdirSync(path.join(tmpWs, 'apps/web/app/api/orders/[id]'), { recursive: true })
    fs.writeFileSync(
      path.join(tmpWs, 'apps/web/app/api/orders/[id]/route.ts'),
      'export async function GET() {}\nexport async function POST() {}\n',
      'utf8'
    )
    fs.mkdirSync(path.join(tmpWs, 'apps/web/pages/api/health'), { recursive: true })
    fs.writeFileSync(
      path.join(tmpWs, 'apps/web/pages/api/health/ping.ts'),
      'export default function handler() {}\n',
      'utf8'
    )
    fs.mkdirSync(path.join(tmpWs, 'services/api'), { recursive: true })
    fs.writeFileSync(
      path.join(tmpWs, 'services/api/orders.ts'),
      'ordersRouter.get("/orders/:id", h)\n',
      'utf8'
    )
    const discovered = scanWorkspaceRoutes(tmpWs)
    assert.ok(discovered.some((r) => r.sourceFile === 'apps/web/app/api/orders/[id]/route.ts' && r.method === 'GET'))
    assert.ok(discovered.some((r) => r.sourceFile === 'apps/web/pages/api/health/ping.ts'))
    assert.ok(discovered.some((r) => r.sourceFile === 'services/api/orders.ts' && r.path === '/orders/{{id}}'))

    // Path containment: NTFS ADS, NUL reserved device, C: drive-relative
    assert.throws(() => safeWriteWorkspaceFile(tmpWs, 'existing.txt:hidden.http', 'GET http://a\n', true))
    assert.throws(() => safeWriteWorkspaceFile(tmpWs, 'NUL.http', 'GET http://a\n', true))
    assert.throws(() => safeWriteWorkspaceFile(tmpWs, 'C:rel.http', 'GET http://a\n', true))
    assert.throws(() => loadWorkspaceProto(tmpWs, 'existing.txt:hidden.proto'))
    assert.throws(() => loadWorkspaceProto(tmpWs, 'NUL.proto'))

    // GraphQL Schema Explorer `: Type` field format + workspace.openFile containment via mounted worker
    const gqlSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          data: {
            __schema: {
              queryType: { name: 'Query' },
              mutationType: null,
              subscriptionType: null,
              types: [
                {
                  kind: 'OBJECT',
                  name: 'Query',
                  fields: [
                    {
                      name: 'user',
                      args: [{ name: 'id', type: { kind: 'NON_NULL', name: null, ofType: { kind: 'SCALAR', name: 'ID' } } }],
                      type: { kind: 'OBJECT', name: 'User' }
                    }
                  ]
                },
                {
                  kind: 'OBJECT',
                  name: 'User',
                  fields: [
                    { name: 'id', args: [], type: { kind: 'NON_NULL', name: null, ofType: { kind: 'SCALAR', name: 'ID' } } },
                    { name: 'email', args: [], type: { kind: 'SCALAR', name: 'String' } }
                  ]
                }
              ]
            }
          }
        })
      )
    })
    await new Promise<void>((r) => gqlSrv.listen(0, '127.0.0.1', r))
    const gqlPort = (gqlSrv.address() as { port: number }).port

    const wHost = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-w2-loc', branch: 'main', displayName: 'loc', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'ws-w2-loc', name: 'loc', branch: 'main', path: tmpWs, hostId: 'local' }],
          truncated: false
        },
        'secrets.protection': { status: 'os-keyring' },
        'statusBar.update': { ok: true },
        'editor.open': { ok: true }
      },
      settings: { defaultTimeoutMs: 5000, allowInsecureLocalhost: true }
    })
    const worker = await mountWorker(workerModule, { host: wHost })
    try {
      const introspected = await worker.request('graphql.introspect', {
        url: `http://127.0.0.1:${gqlPort}/graphql`
      })
      const userType = introspected.types.find((t) => t.name === 'User')
      assert.ok(userType && userType.fields.includes('id: ID!') && userType.fields.includes('email: String'))
      const snippet = buildGraphqlOperationSnippet(introspected, 'query', introspected.queries[0])
      assert.ok(snippet.snippet.includes('id') && snippet.snippet.includes('email'))
      assert.ok(!snippet.snippet.includes('__typename'))

      // workspace.openFile blocks traversal, ADS, and NUL
      await assert.rejects(worker.request('workspace.openFile', { relativePath: '../escape.http' }))
      await assert.rejects(worker.request('workspace.openFile', { relativePath: 'a.txt:hidden.http' }))
      await assert.rejects(worker.request('workspace.openFile', { relativePath: 'NUL.http' }))
    } finally {
      await worker.deactivate()
      await new Promise<void>((r) => gqlSrv.close(() => r()))
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true })
  }

  // 10. RecordingProxyServer *.localhost & [::1] loop detection -> 508 Loop Detected
  const proxy = new RecordingProxyServer()
  const pSt = await proxy.start({ port: 0 })
  try {
    for (const hostHeader of [`sub.localhost:${pSt.port}`, `a.b.localhost.:${pSt.port}`, `[::1]:${pSt.port}`]) {
      const respLine = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(pSt.port!, '127.0.0.1', () => {
          sock.write(`GET http://${hostHeader}/loop HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`)
        })
        let data = ''
        sock.on('data', (c: Buffer) => {
          data += c.toString('utf8')
        })
        sock.on('end', () => resolve(data.split('\r\n')[0] || ''))
        sock.on('error', reject)
      })
      assert.ok(respLine.includes('508'), `Expected 508 Loop Detected for ${hostHeader}, got ${respLine}`)
    }
  } finally {
    await proxy.stop()
  }
})

test('Wave 4 regression: deflate trailing bytes, VM class-extends lexer bypass, path control/whitespace & proto symlink containment, OAuth2 RT rotation/abort/forceRefresh, SSE close, and self-signed wss://', async () => {
  // 1. Deflate responses with trailing bytes (single-write, 2-chunk, and raw deflate) must NOT hang
  const deflateSrv = http.createServer((req, res) => {
    if (req.url === '/deflate-single') {
      const z = zlib.deflateSync(Buffer.from('deflate-single-ok', 'utf8'))
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'deflate' })
      res.end(Buffer.concat([z, Buffer.from('TRAILING_JUNK_BYTES')]))
      return
    }
    if (req.url === '/deflate-two-chunk') {
      const z = zlib.deflateSync(Buffer.from('deflate-two-chunk-ok', 'utf8'))
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'deflate' })
      res.write(z)
      setTimeout(() => res.end(Buffer.from('EXTRA_TRAILING_CHUNK')), 15)
      return
    }
    if (req.url === '/deflate-raw-trailing') {
      const z = zlib.deflateRawSync(Buffer.from('deflate-raw-trailing-ok', 'utf8'))
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'deflate' })
      res.end(Buffer.concat([z, Buffer.from('\x00\x01\x02EXTRA')]))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => deflateSrv.listen(0, '127.0.0.1', r))
  const defPort = (deflateSrv.address() as { port: number }).port
  try {
    for (const [ep, expected] of [
      ['/deflate-single', 'deflate-single-ok'],
      ['/deflate-two-chunk', 'deflate-two-chunk-ok'],
      ['/deflate-raw-trailing', 'deflate-raw-trailing-ok']
    ]) {
      const t0 = performance.now()
      const r = await executeHttpRequest(
        {
          id: ep,
          name: ep,
          method: 'GET',
          url: `http://127.0.0.1:${defPort}${ep}`,
          headers: [],
          body: '',
          auth: { type: 'none' },
          expects: [],
          comments: []
        },
        { variables: {}, timeoutMs: 1500, followRedirects: false, allowInsecureLocalhost: true }
      )
      assert.equal(r.response.error, undefined, `Unexpected error on ${ep}: ${r.response.error}`)
      assert.equal(r.response.body, expected)
      assert.ok(performance.now() - t0 < 1200, `${ep} took too long`)
    }
  } finally {
    await new Promise<void>((r) => deflateSrv.close(() => r()))
  }

  // 2. VM script lexer blocks class extends { ... } / function() { ... } / class { ... } bypasses with 0 unhandled rejections
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    const classExtendsPayloads = [
      `const C = class extends { a: Object }.a\n{} / 2; const g = async () => { await 1; throw new Error("CRASH_HOST"); }; g(); 1 / 1;`,
      `const C = class extends new { a: Object }.a()\n{} / 2; const g = async () => { await 1; throw new Error("CRASH_HOST"); }; g(); 1 / 1;`,
      `const C = class extends function() { return Object }()\n{} / 2; const g = async () => { await 1; throw new Error("CRASH_HOST"); }; g(); 1 / 1;`,
      `const C = class extends class { static X = Object }.X\n{} / 2; import("node:fs"); 1 / 1;`,
      `const C = class extends\n{ a: Object }.a\n{} / 2; for await (const x of []) {} 1 / 1;`
    ]
    for (const payload of classExtendsPayloads) {
      const out = runPreScript(
        payload,
        { method: 'GET', url: 'http://127.0.0.1/test', headers: {}, body: '' },
        { allowScripts: true, vars: {}, timeoutMs: 300 }
      )
      assert.equal(out.ok, false, `Bypass payload unexpectedly ran: ${payload}`)
      assert.ok(
        (out.error || '').includes('Async/Promise APIs are disabled'),
        `Expected ASYNC_DISABLED_MSG, got: ${out.error}`
      )
    }
    // Valid synchronous class declaration with extends object literal followed by RegExp still runs cleanly
    const validClass = runPreScript(
      `class A extends { a: Object }.a {}\nconst m = /ok/.test('ok'); env.set('matched', String(m));`,
      { method: 'GET', url: 'http://127.0.0.1/test', headers: {}, body: '' },
      { allowScripts: true, vars: {}, timeoutMs: 300 }
    )
    assert.equal(validClass.ok, true, `Valid class script failed: ${validClass.error}`)
    assert.equal(validClass.mutatedVars.matched, 'true')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(unhandled.length, 0, `Unexpected host unhandled rejections: ${unhandled.length}`)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }

  // 3. Leading \t / C0 / DEL / whitespace bypasses validateRelativeWorkspacePath + proto-loader symlink oracle
  for (const badPath of [
    '\t/etc/passwd',
    '\t\\\\evil\\share\\a.http',
    '\tNUL.pem',
    '\f/etc/passwd',
    '\vNUL.pem',
    '\u00A0/etc/passwd',
    ' /etc/passwd',
    'ok.http ',
    'a\x7fb.http'
  ]) {
    assert.ok(
      validateRelativeWorkspacePath(badPath) !== null,
      `Expected validateRelativeWorkspacePath to reject ${JSON.stringify(badPath)}`
    )
  }

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-w4-ws-'))
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-w4-out-'))
  try {
    fs.writeFileSync(path.join(tmpOut, 'exists.proto'), 'syntax = "proto3"; message X { string a = 1; }\n', 'utf8')
    const linkDir = path.join(tmpWs, 'out-link')
    fs.symlinkSync(tmpOut, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    assert.throws(() => loadWorkspacePemFile('\tNUL.pem', tmpWs))
    assert.throws(() => loadWorkspaceProto(tmpWs, '\tNUL.proto'))
    // Both existing and non-existing targets through outside junction/symlink must fail uniformly with outside workspace
    assert.throws(() => loadWorkspaceProto(tmpWs, 'out-link/exists.proto'), /outside workspace/i)
    assert.throws(() => loadWorkspaceProto(tmpWs, 'out-link/does-not-exist.proto'), /outside workspace/i)

    // Remote/SSH workspace.openFile (no local rootPath) must reject leading \t paths without calling editor.open
    let editorOpenCalls = 0
    const sshHost = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-ssh', branch: 'main', displayName: 'ssh', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'ws-ssh', name: 'ssh', branch: 'main', path: '', hostId: 'remote-ssh' }],
          truncated: false
        },
        'secrets.protection': { status: 'os-keyring' },
        'statusBar.update': { ok: true },
        'editor.open': () => {
          editorOpenCalls += 1
          return { ok: true }
        }
      },
      settings: { defaultTimeoutMs: 5000, allowInsecureLocalhost: true }
    })
    const sshWorker = await mountWorker(workerModule, { host: sshHost })
    try {
      await assert.rejects(sshWorker.request('workspace.openFile', { relativePath: '\t/etc/passwd' }))
      await assert.rejects(sshWorker.request('workspace.openFile', { relativePath: '\t\\\\evil\\share\\a.http' }))
      await assert.rejects(sshWorker.request('workspace.openFile', { relativePath: '\u00A0/etc/passwd' }))
      assert.equal(editorOpenCalls, 0)
    } finally {
      await sshWorker.deactivate()
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true })
    fs.rmSync(tmpOut, { recursive: true, force: true })
  }

  // 4. OAuth2 shorter expires_in preserves rotated RT, already-aborted signal fires 0 POSTs, forceRefresh joins in-flight RT refresh
  const seenRts: string[] = []
  let slowMode = false
  const oauthSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const params = new URLSearchParams(body)
      if (req.url === '/token') {
        const rt = params.get('refresh_token') || ''
        seenRts.push(rt)
        const reply = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          if (seenRts.length === 1) {
            res.end(JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-v2', expires_in: 3600 }))
          } else if (seenRts.length === 2) {
            // Shorter expires_in (1800 < 3600) with newly rotated refresh_token rt-v3
            res.end(JSON.stringify({ access_token: 'at-2', refresh_token: 'rt-v3', expires_in: 1800 }))
          } else {
            res.end(JSON.stringify({ access_token: `at-${seenRts.length}`, expires_in: 1 }))
          }
        }
        if (slowMode) setTimeout(reply, 90)
        else reply()
        return
      }
      if (req.url === '/echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ auth: req.headers.authorization || '' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise<void>((r) => oauthSrv.listen(0, '127.0.0.1', r))
  const oaPort = (oauthSrv.address() as { port: number }).port
  const oaHost = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-oa4', branch: 'main', displayName: 'oa4', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    settings: { defaultTimeoutMs: 5000, allowInsecureLocalhost: true }
  })
  const oaWorker = await mountWorker(workerModule, { host: oaHost })
  try {
    const rtParams = {
      tokenUrl: `http://127.0.0.1:${oaPort}/token`,
      grantType: 'refresh_token' as const,
      clientId: 'cid-w4',
      clientSecret: 'csec-w4',
      refreshToken: 'rt-v1'
    }
    await oaWorker.request('auth.fetchOAuthToken', rtParams)
    await oaWorker.request('auth.fetchOAuthToken', rtParams)
    await oaWorker.request('auth.fetchOAuthToken', rtParams)
    assert.deepEqual(seenRts, ['rt-v1', 'rt-v2', 'rt-v3'])

    // Next refresh must STILL reuse rt-v3 even though call 3 had expires_in: 1 and omitted refresh_token
    // Also test concurrent background http.send + manual forceRefresh on refresh_token: must serialize/dedup to 1 POST!
    slowMode = true
    const countBeforeRace = seenRts.length
    const [sendRes, manualRes] = await Promise.all([
      oaWorker.request('http.send', {
        request: {
          id: 'oa-race',
          name: 'oa-race',
          method: 'GET',
          url: `http://127.0.0.1:${oaPort}/echo`,
          headers: [],
          body: '',
          auth: { type: 'oauth2', ...rtParams },
          expects: [],
          comments: []
        }
      }),
      oaWorker.request('auth.fetchOAuthToken', rtParams)
    ])
    assert.equal(sendRes.response.status, 200)
    assert.ok(manualRes.ok)
    assert.equal(seenRts.length, countBeforeRace + 1, 'forceRefresh + background refresh must not burn RT twice')
    assert.equal(seenRts[countBeforeRace], 'rt-v3')

    // Already-aborted AbortSignal must NOT fire any OAuth token POST
    const countBeforeAbort = seenRts.length
    const abortedAc = new AbortController()
    abortedAc.abort()
    let capturedHttpSend: ((input: unknown, ctx: { panel: string; signal: AbortSignal }) => Promise<unknown>) | null = null
    const rawOrcaStub = {
      log: () => {},
      storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      settings: {
        get: async () => ({ defaultTimeoutMs: 5000, allowInsecureLocalhost: true }),
        onDidChange: () => () => {}
      },
      commands: { register: () => () => {} },
      events: { on: () => () => {} },
      host: {
        call: async (method: string) => {
          if (method === 'workspace.readContext') {
            return { workspaceId: 'ws-oa-abort', branch: 'main', displayName: 'oa-abort', terminals: [] }
          }
          if (method === 'workspace.list') return { workspaces: [], truncated: false }
          if (method === 'secrets.protection') return { status: 'os-keyring' }
          return { ok: true }
        }
      },
      panels: {
        post: () => {},
        handle: (name: string, fn: (input: unknown, ctx: { panel: string; signal: AbortSignal }) => Promise<unknown>) => {
          if (name === 'http.send') capturedHttpSend = fn
          return () => {}
        }
      }
    }
    await workerModule.default(rawOrcaStub as unknown as Parameters<typeof workerModule.default>[0])
    try {
      assert.ok(capturedHttpSend !== null)
      await assert.rejects(
        () =>
          capturedHttpSend!(
            {
              request: {
                id: 'oa-aborted',
                name: 'oa-aborted',
                method: 'GET',
                url: `http://127.0.0.1:${oaPort}/echo`,
                headers: [],
                body: '',
                auth: {
                  type: 'oauth2',
                  tokenUrl: `http://127.0.0.1:${oaPort}/token`,
                  grantType: 'client_credentials',
                  clientId: 'cid-aborted',
                  clientSecret: 'csec-aborted'
                },
                expects: [],
                comments: []
              }
            },
            { panel: 'http-editor', signal: abortedAc.signal }
          ),
        /cancelled/i
      )
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(seenRts.length, countBeforeAbort, 'Already-aborted signal must not start OAuth token exchange')
    } finally {
      workerModule.deactivate()
    }
  } finally {
    await oaWorker.deactivate()
    await new Promise<void>((r) => oauthSrv.close(() => r()))
  }

  // 5. SSE res.on('close') must NOT flush partial lines on TCP reset or explicit disconnect(), but clean end DOES flush
  let holdRes: http.ServerResponse | undefined
  const sseSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    if (req.url === '/sse-clean-eof') {
      res.end('data: clean-eof-msg')
      return
    }
    if (req.url === '/sse-rst') {
      res.write('data: partial-reset-msg')
      setTimeout(() => {
        res.socket?.destroy()
      }, 25)
      return
    }
    if (req.url === '/sse-disconnect') {
      holdRes = res
      res.write('data: partial-disconnect-msg')
      return
    }
    res.end()
  })
  await new Promise<void>((r) => sseSrv.listen(0, '127.0.0.1', r))
  const ssePort = (sseSrv.address() as { port: number }).port
  const sseMsgs: { connectionId: string; direction: string; data: string }[] = []
  const sseStates: { id: string; state: string }[] = []
  const sseMgr = new StreamManager(
    (s) => sseStates.push({ id: s.connectionId, state: s.state }),
    (m) => sseMsgs.push({ connectionId: m.connectionId, direction: m.direction, data: m.data })
  )
  try {
    const cleanSt = sseMgr.connect({ kind: 'sse', url: `http://127.0.0.1:${ssePort}/sse-clean-eof` })
    const rstSt = sseMgr.connect({ kind: 'sse', url: `http://127.0.0.1:${ssePort}/sse-rst` })
    const discSt = sseMgr.connect({ kind: 'sse', url: `http://127.0.0.1:${ssePort}/sse-disconnect` })
    await new Promise((r) => setTimeout(r, 80))
    sseMgr.disconnect(discSt.connectionId)
    await new Promise((r) => setTimeout(r, 80))

    assert.ok(
      sseMsgs.some((m) => m.connectionId === cleanSt.connectionId && m.direction === 'in' && m.data === 'clean-eof-msg'),
      'Clean EOF SSE event must flush'
    )
    assert.equal(
      sseMsgs.some((m) => m.connectionId === rstSt.connectionId && m.direction === 'in'),
      false,
      'TCP reset SSE stream must NOT flush partial buffered line'
    )
    assert.equal(
      sseMsgs.some((m) => m.connectionId === discSt.connectionId && m.direction === 'in'),
      false,
      'Disconnected SSE stream must NOT flush partial buffered line'
    )
    assert.ok(sseStates.length > 0)
  } finally {
    holdRes?.destroy()
    sseMgr.closeAll()
    sseSrv.closeAllConnections?.()
    await new Promise<void>((r) => sseSrv.close(() => r()))
  }

  // 7. Real self-signed TLS wss:// RFC 6455 test (handshake, bad Sec-WebSocket-Accept rejection, text + fragmented frames, ping/pong, clean close)
  const { certPem, keyPem } = generateLocalhostSelfSignedPem()
  const encodeServerWsFrame = (opcode: number, payload: Buffer, fin = true): Buffer => {
    const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
    const len = payload.byteLength
    let header: Buffer
    if (len < 126) {
      header = Buffer.from([b0, len])
    } else if (len < 65536) {
      header = Buffer.alloc(4)
      header[0] = b0
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = b0
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    return Buffer.concat([header, payload])
  }
  const serverReceivedClientTexts: string[] = []
  const serverReceivedPongs: string[] = []
  let serverSawCleanClose = false

  const wssSrv = https.createServer({ cert: certPem, key: keyPem })
  wssSrv.on('upgrade', (req, socket) => {
    const wsKey = String(req.headers['sec-websocket-key'] || '')
    const goodAccept = crypto
      .createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    if (req.url === '/bad-accept') {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: INVALID_ACCEPT_VALUE\r\n\r\n'
      )
      return
    }
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${goodAccept}\r\nSec-WebSocket-Protocol: demo-proto\r\n\r\n`
    )
    // Send unfragmented text, 2-frame fragmented text, and ping
    socket.write(encodeServerWsFrame(0x1, Buffer.from('hello-wss', 'utf8'), true))
    socket.write(encodeServerWsFrame(0x1, Buffer.from('frag-', 'utf8'), false))
    socket.write(encodeServerWsFrame(0x0, Buffer.from('complete', 'utf8'), true))
    socket.write(encodeServerWsFrame(0x9, Buffer.from('ping-xyz', 'utf8'), true))

    let buf: Buffer = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.byteLength >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.byteLength < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        }
        const maskLen = masked ? 4 : 0
        if (buf.byteLength < off + maskLen + len) return
        const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len))
        if (masked) {
          const mk = buf.subarray(off, off + 4)
          for (let i = 0; i < payload.byteLength; i++) payload[i] ^= mk[i & 3]
        }
        buf = buf.subarray(off + maskLen + len)
        if (opcode === 0x1) {
          serverReceivedClientTexts.push(payload.toString('utf8'))
          // Reply with clean close frame (1000)
          const closePay = Buffer.alloc(2)
          closePay.writeUInt16BE(1000, 0)
          socket.write(encodeServerWsFrame(0x8, closePay, true))
        } else if (opcode === 0xa) {
          serverReceivedPongs.push(payload.toString('utf8'))
        } else if (opcode === 0x8) {
          serverSawCleanClose = true
          socket.end()
        }
      }
    })
  })
  await new Promise<void>((r) => wssSrv.listen(0, '127.0.0.1', r))
  const wssPort = (wssSrv.address() as { port: number }).port
  const wssMsgs: { connectionId: string; direction: string; data: string }[] = []
  const wssStatuses: { id: string; state: string; error?: string }[] = []
  const wssMgr = new StreamManager(
    (s) => wssStatuses.push({ id: s.connectionId, state: s.state, error: s.error }),
    (m) => wssMsgs.push({ connectionId: m.connectionId, direction: m.direction, data: m.data })
  )
  try {
    // 7a. Bad Sec-WebSocket-Accept is rejected with protocol error
    const badSt = wssMgr.connect({
      kind: 'ws',
      url: `wss://127.0.0.1:${wssPort}/bad-accept`,
      allowInsecureLocalhost: true
    })
    await new Promise((r) => setTimeout(r, 120))
    assert.ok(
      wssStatuses.some(
        (s) => s.id === badSt.connectionId && s.state === 'error' && (s.error || '').includes('Sec-WebSocket-Accept')
      ),
      `Expected bad Sec-WebSocket-Accept error, got: ${JSON.stringify(wssStatuses)}`
    )

    // 7b. Full self-signed TLS wss:// session: open -> text -> fragmented -> ping/pong -> send -> clean close
    const goodSt = wssMgr.connect({
      kind: 'ws',
      url: `wss://127.0.0.1:${wssPort}/live`,
      protocols: ['demo-proto'],
      allowInsecureLocalhost: true
    })
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('wss open timeout')), 2000)
      const iv = setInterval(() => {
        if (wssStatuses.some((s) => s.id === goodSt.connectionId && s.state === 'open')) {
          clearInterval(iv)
          clearTimeout(deadline)
          resolve()
        }
      }, 15)
    })
    wssMgr.send(goodSt.connectionId, 'from-client-wss')
    await new Promise((r) => setTimeout(r, 150))

    const goodIn = wssMsgs.filter((m) => m.connectionId === goodSt.connectionId && m.direction === 'in').map((m) => m.data)
    assert.ok(goodIn.includes('hello-wss'), `Missing text frame: ${JSON.stringify(goodIn)}`)
    assert.ok(goodIn.includes('frag-complete'), `Missing fragmented frame: ${JSON.stringify(goodIn)}`)
    assert.deepEqual(serverReceivedClientTexts, ['from-client-wss'])
    assert.deepEqual(serverReceivedPongs, ['ping-xyz'])
    assert.ok(
      serverSawCleanClose || wssStatuses.some((s) => s.id === goodSt.connectionId && s.state === 'closed'),
      'Expected clean WebSocket close'
    )
  } finally {
    wssMgr.closeAll()
    wssSrv.closeAllConnections?.()
    await new Promise<void>((r) => wssSrv.close(() => r()))
  }
})

test('Wave 4 regression: PEM ReDoS O(n), redactBody 20-secret perf, residual redaction leaks, CI $hmac/$jwt & nested arrays, OpenAPI semver/email patterns, PowerShell/HTTPie codegen, and HTML fallback sanitizer', () => {
  // 1. Unclosed PEM markers 512 KB ReDoS guard (< 250ms even on slow CI; target < 20ms)
  const hostilePem = '-----BEGIN PRIVATE KEY-----\n'.repeat(18725) // ~524 KB
  const tPem0 = performance.now()
  const pemRedacted = redactTextSecrets(hostilePem)
  const pemMs = performance.now() - tPem0
  assert.ok(pemMs < 250, `Unclosed PEM redaction took ${pemMs.toFixed(1)}ms (expected linear O(n) < 250ms)`)
  assert.ok(!pemRedacted.includes('BEGIN PRIVATE KEY'))

  // 2. checkPatternSafety allows semver, email, and 3-part slugs while still blocking hostile ReDoS
  assert.equal(checkPatternSafety('^\\d+\\.\\d+\\.\\d+$'), null)
  assert.equal(checkPatternSafety('^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$'), null)
  assert.equal(checkPatternSafety('^[a-z]+-[a-z]+-[a-z]+$'), null)
  assert.ok(checkPatternSafety('((?:a)|a)+$') !== null)
  assert.ok(checkPatternSafety('.*a.*a.*a.*a.*a.*b') !== null)
  const semverSpec = JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Patterns', version: '1.0' },
    paths: {
      '/meta': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+$' },
                      email: { type: 'string', pattern: '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$' }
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
  const semverCheck = validateResponseAgainstOpenApi(
    semverSpec,
    'GET',
    'https://api.test/meta',
    200,
    JSON.stringify({ version: '2.0.0', email: 'dev@orca.example.com' })
  )
  assert.equal(semverCheck.valid, true, JSON.stringify(semverCheck.issues))

  // 3. Residual redaction leaks (redactUrl JWT/Bearer, Basic special chars, truncated JSON, JSON keys, nested arrays, ?-prefixed form)
  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_secret_9999'
  const redUrlJwt = redactUrl(`https://api.example.com/verify/${fakeJwt}?note=Bearer%20tok_secret_1&b=Basic+YWxpY2U6c2Vj`)
  assert.ok(!redUrlJwt.includes('sig_secret_9999'), redUrlJwt)
  assert.ok(!redUrlJwt.includes('tok_secret_1'), redUrlJwt)
  assert.ok(!redUrlJwt.includes('YWxpY2U6c2Vj'), redUrlJwt)

  const redBasic = redactTextSecrets('Header Basic alice:p@ss!word123 done')
  assert.equal(redBasic, 'Header Basic [REDACTED] done')

  const redTruncJson = redactTextSecrets('{"access_token": "sk_live_truncated_at_8kb')
  assert.ok(!redTruncJson.includes('sk_live_truncated_at_8kb'), redTruncJson)
  assert.ok(redTruncJson.includes('[REDACTED]'), redTruncJson)

  const redTruncEscJson = redactTextSecrets('\\"access_token\\": \\"sk_live_escaped_trunc')
  assert.ok(!redTruncEscJson.includes('sk_live_escaped_trunc'), redTruncEscJson)

  const redRelUrl = redactTextSecrets('GET /v1/users?api_key=sk_live_99999 HTTP/1.1')
  assert.equal(redRelUrl, 'GET /v1/users?api_key=[REDACTED] HTTP/1.1')

  const redJsonBody = redactBody(
    JSON.stringify({
      vendor_xyz_secret_777888: 'ok',
      my_custom_key_abc12345: 'plain',
      tokens: [['nested_secret_123', ['deeper_secret_456']]]
    }),
    6000,
    ['vendor_xyz_secret_777888', 'my_custom_key_abc12345']
  )
  assert.ok(!redJsonBody.includes('vendor_xyz_secret_777888'), redJsonBody)
  assert.ok(!redJsonBody.includes('my_custom_key_abc12345'), redJsonBody)
  assert.ok(!redJsonBody.includes('nested_secret_123'), redJsonBody)
  assert.ok(!redJsonBody.includes('deeper_secret_456'), redJsonBody)

  // 4. ci-export $hmac/$jwt literal key & payload leak + nested array scrubbing
  const ciDoc = parseHttpDocument(`### Auth Export
POST https://api.test/auth
Content-Type: application/json
X-Jwt: {{$jwt HS256 my_hardcoded_secret_999 {"password":"real_password_abc"}}}
X-Sig: {{$hmac sha256 literal_hmac_key_777 payload_text}}
X-Safe-Jwt: {{$jwt HS256 {{JWT_SIGN_KEY}} {"sub":"u1","password":"nested_payload_pw_888"}}}
X-Safe-Sig: {{$hmac sha256 {{HMAC_SIGN_KEY}} api_key=RAW_HMAC_PAYLOAD_KEY}}

{"tokens":[["ci_nested_secret_123"]]}
`)
  const ciOut = generateCiTestScript(ciDoc)
  assert.ok(!ciOut.includes('my_hardcoded_secret_999'), 'Literal JWT key leaked in CI export')
  assert.ok(!ciOut.includes('real_password_abc'), 'JWT payload password leaked in CI export')
  assert.ok(!ciOut.includes('literal_hmac_key_777'), 'Literal HMAC key leaked in CI export')
  assert.ok(!ciOut.includes('nested_payload_pw_888'), 'Safe-key JWT payload password leaked in CI export')
  assert.ok(!ciOut.includes('RAW_HMAC_PAYLOAD_KEY'), 'Safe-key HMAC payload secret leaked in CI export')
  assert.ok(!ciOut.includes('ci_nested_secret_123'), 'Nested array secret leaked in CI export')
  assert.ok(ciOut.includes('{{JWT_SIGN_KEY}}'), 'Explicit {{JWT_SIGN_KEY}} template should be preserved')
  assert.ok(ciOut.includes('{{HMAC_SIGN_KEY}}'), 'Explicit {{HMAC_SIGN_KEY}} template should be preserved')

  // 6. PowerShell multi-file & HTTPie @ escaping
  const multiFileReq = {
    id: 'mf',
    name: 'Multi File',
    method: 'POST' as const,
    url: 'https://api.test/upload',
    headers: [],
    body: '',
    bodyKind: 'multipart' as const,
    formFields: [
      { key: 'files', value: '@a.txt', kind: 'file' as const, enabled: true },
      { key: 'files', value: '@b.txt', kind: 'file' as const, enabled: true },
      { key: 'note', value: '@/etc/passwd', kind: 'text' as const, enabled: true },
      { key: 'a=b@c', value: 'plain', kind: 'text' as const, enabled: true }
    ],
    auth: { type: 'none' as const },
    expects: [],
    comments: []
  }
  const psMulti = generateCodeSnippet('powershell', multiFileReq, {})
  assert.ok(
    psMulti.includes("@((Get-Item -Path 'a.txt'), (Get-Item -Path 'b.txt'))"),
    `Expected parenthesized Get-Item array in PowerShell codegen:\n${psMulti}`
  )
  const httpieSafe = generateCodeSnippet('httpie', multiFileReq, {})
  assert.ok(httpieSafe.includes("'note=\\@/etc/passwd'"), `Expected escaped leading @ in HTTPie:\n${httpieSafe}`)
  assert.ok(httpieSafe.includes("'a\\=b\\@c=plain'"), `Expected escaped =/@ in HTTPie key:\n${httpieSafe}`)

  // 7. redactBody 20-secret performance on 320 KB JSON (8,000 strings) must stay well under 250ms
  const bigArr = Array.from({ length: 8000 }, (_, i) => `item-value-payload-string-${i}-abcdefghijkl`)
  const bigJson = JSON.stringify({ items: bigArr })
  const twentySecrets = Array.from({ length: 20 }, (_, i) => `super_secret_token_value_${i}_xyz987`)
  const tBody0 = performance.now()
  const redBig = redactBody(bigJson, 6000, twentySecrets)
  const bodyMs = performance.now() - tBody0
  assert.ok(redBig.includes('item-value-payload-string-0'))
  assert.ok(bodyMs < 350, `redactBody with 20 secrets on 320 KB JSON took ${bodyMs.toFixed(1)}ms (expected < 350ms)`)

  // UI #6. HTML preview fallback sanitizer blocks slash-separated handlers, iframe/srcdoc, and unquoted javascript:/vbscript:
  const hostileHtml =
    '<img/onerror=alert(1)><iframe/srcdoc="<script>alert(2)</script>"></iframe><div/srcdoc="bad">d</div><a href=javascript:alert(3)>j</a><a/href=vbscript:msgbox(4)>v</a><p>safe</p>'
  const sanitized = buildSandboxedPreviewSrcdoc(hostileHtml, false)
  assert.ok(!/onerror\s*=/i.test(sanitized), sanitized)
  assert.ok(!/srcdoc\s*=/i.test(sanitized), sanitized)
  assert.ok(!/javascript:/i.test(sanitized), sanitized)
  assert.ok(!/vbscript:/i.test(sanitized), sanitized)
  assert.ok(sanitized.includes('<p>safe</p>'), sanitized)
  assert.ok(sanitized.includes('<a>j</a>') && sanitized.includes('<a>v</a>'), sanitized)
  const unclosedIframe = buildSandboxedPreviewSrcdoc('<iframe/srcdoc="<script>alert(1)</script>">', false)
  assert.ok(!/srcdoc\s*=/i.test(unclosedIframe) && !/<iframe/i.test(unclosedIframe), unclosedIframe)
})

test('v2.0.1 regression: safeWriteWorkspaceFile allows .proto while keeping traversal, ADS, DOS reserved, and unsafe-ext guards intact', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-proto-write-'))
  try {
    // 1. Allows .proto cleanly (e.g. sandbox/orders.proto from Launch Full Sandbox)
    const protoRel = safeWriteWorkspaceFile(
      tmpRoot,
      'sandbox/orders.proto',
      'syntax = "proto3";\npackage acme.orders.v1;\n',
      true
    )
    assert.equal(protoRel, 'sandbox/orders.proto')
    assert.equal(fs.existsSync(path.join(tmpRoot, 'sandbox', 'orders.proto')), true)

    // 2. Non-overwriting collision appends -2.proto cleanly
    const protoRel2 = safeWriteWorkspaceFile(
      tmpRoot,
      'sandbox/orders.proto',
      'syntax = "proto3";\n',
      false
    )
    assert.equal(protoRel2, 'sandbox/orders-2.proto')

    // 3. Still neutralizes executable / script extensions to .http
    assert.equal(
      safeWriteWorkspaceFile(tmpRoot, 'sandbox/dropper.exe', 'noop', true),
      'sandbox/dropper.exe.http'
    )
    assert.equal(
      safeWriteWorkspaceFile(tmpRoot, 'sandbox/run.sh', 'echo hi', true),
      'sandbox/run.sh.http'
    )

    // 4. Still blocks Windows NTFS ADS ':', reserved DOS names (NUL, CON, PRN, AUX), and traversal
    assert.throws(
      () => safeWriteWorkspaceFile(tmpRoot, 'sandbox/orders.proto:hidden', 'x', true),
      /":"|relative|workspace/i
    )
    assert.throws(
      () => safeWriteWorkspaceFile(tmpRoot, 'sandbox/NUL.proto', 'x', true),
      /reserved device name/i
    )
    assert.throws(
      () => safeWriteWorkspaceFile(tmpRoot, 'CON', 'x', true),
      /reserved device name/i
    )
    assert.throws(
      () => safeWriteWorkspaceFile(tmpRoot, '../escape.proto', 'x', true),
      /outside workspace|workspace/i
    )
    assert.throws(
      () => safeWriteWorkspaceFile(tmpRoot, 'sandbox/a/../../escape.proto', 'x', true),
      /outside workspace|workspace/i
    )
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('v2.0.1 Round 1 worker regressions: JSON Tree expect builders pass evaluateAssertions and block-scoped script presets compile cleanly', () => {
  const samplePayload = {
    status: 'healthy',
    greeting: 'hello world',
    multiline: 'line1\nline2',
    tabbed: 'col1\tcol2',
    quoted: 'say "hi"',
    wrapped: '"admin"',
    singleQuoted: "it's fine",
    huge: 'A'.repeat(250),
    count: 42,
    active: true,
    nullable: null
  }
  const expects = [
    buildExpectRuleFromJsonLeaf('$.status', samplePayload.status)!,
    buildExpectRuleFromJsonLeaf('$.greeting', samplePayload.greeting)!,
    buildExpectRuleFromJsonLeaf('$.multiline', samplePayload.multiline)!,
    buildExpectRuleFromJsonLeaf('$.tabbed', samplePayload.tabbed)!,
    buildExpectRuleFromJsonLeaf('$.quoted', samplePayload.quoted)!,
    buildExpectRuleFromJsonLeaf('$.wrapped', samplePayload.wrapped)!,
    buildExpectRuleFromJsonLeaf('$.singleQuoted', samplePayload.singleQuoted)!,
    buildExpectRuleFromJsonLeaf('$.huge', samplePayload.huge)!,
    buildExpectRuleFromJsonLeaf('$.count', samplePayload.count)!,
    buildExpectRuleFromJsonLeaf('$.active', samplePayload.active)!,
    buildExpectRuleFromJsonLeaf('$.nullable', samplePayload.nullable)!
  ]
  const cap = buildCaptureRuleFromJsonPath('$.status', 'status')!
  const rawHttp = serializeHttpDocument({
    preamble: [],
    variables: [],
    requests: [
      {
        id: 'r-1',
        name: 'RoundTrip',
        method: 'GET',
        url: 'https://api.test/orders',
        headers: [],
        body: '',
        auth: { type: 'none' },
        comments: [],
        expects,
        captures: [cap]
      }
    ]
  })
  const parsed = parseHttpDocument(rawHttp)
  assert.equal(parsed.parseWarnings?.length ?? 0, 0)
  const evalResults = evaluateAssertions(parsed.requests[0].expects, {
    status: 200,
    statusText: 'OK',
    ok: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(samplePayload),
    bodyTruncated: false,
    sizeBytes: 512,
    contentType: 'application/json',
    timing: { dnsMs: 1, tcpMs: 1, tlsMs: 0, ttfbMs: 5, downloadMs: 1, totalMs: 8 },
    redirects: [],
    url: 'https://api.test/orders',
    method: 'GET',
    timestamp: Date.now()
  })
  assert.equal(evalResults.length, expects.length)
  for (const r of evalResults) {
    assert.equal(r.passed, true, `Generated assertion failed: ${r.rule} (actual=${r.actual})`)
  }
  assert.equal(buildGetRequestFromUrl('https://evil.test/\u0000\u001b[31m', 2), null)

  // Block-scoped pre-script presets can be combined without duplicate const SyntaxError
  const combinedPre = [
    "{\n  const ts = String(Date.now());\n  req.headers['X-Timestamp'] = ts;\n  req.headers['X-Request-Id'] = crypto.randomUUID();\n}",
    "{\n  const ts = String(Date.now());\n  req.headers['X-Timestamp'] = ts;\n  req.headers['X-Signature'] = crypto.hmacSha256(env.get('API_SECRET') || 'secret', ts + ':' + req.url);\n}"
  ].join('\n')
  const preRes = runPreScript(
    combinedPre,
    { method: 'POST', url: 'https://api.test/orders', headers: {}, body: '{}' },
    { allowScripts: true, vars: { API_SECRET: 'top-secret' } }
  )
  assert.equal(preRes.ok, true, `Combined pre-script presets must pass: ${preRes.error}`)
  assert.ok(preRes.mutatedReq?.headers['X-Request-Id'])
  assert.ok(preRes.mutatedReq?.headers['X-Signature'])

  // Block-scoped post-script preset can be repeated and ignores null id
  const captureSnippet =
    "{\n  const body = res.json();\n  const id = body?.id ?? body?.data?.id;\n  if (id != null) env.set('capturedId', String(id));\n}"
  const combinedPost = `${captureSnippet}\n${captureSnippet}`
  const postNull = runPostScript(
    combinedPost,
    { method: 'GET', url: 'https://api.test/orders', headers: {}, body: '' },
    {
      status: 200,
      statusText: 'OK',
      ok: true,
      url: 'https://api.test/orders',
      headers: {},
      body: JSON.stringify({ id: null })
    },
    { allowScripts: true, vars: {} }
  )
  assert.equal(postNull.ok, true, `Repeated post-script preset must pass: ${postNull.error}`)
  assert.equal(postNull.mutatedVars.capturedId, undefined, 'null id must not be captured as "null"')

  const postReal = runPostScript(
    combinedPost,
    { method: 'GET', url: 'https://api.test/orders', headers: {}, body: '' },
    {
      status: 200,
      statusText: 'OK',
      ok: true,
      url: 'https://api.test/orders',
      headers: {},
      body: JSON.stringify({ id: 42 })
    },
    { allowScripts: true, vars: {} }
  )
  assert.equal(postReal.ok, true)
  assert.equal(postReal.mutatedVars.capturedId, '42')
})

test('Stage 2 bug-hunt regressions: Orca post 256 KiB / 200-per-10s limits, env.deleteCustom .env fallback, settings.onDidChange, pre-script OAuth2 order, proxy hop-by-hop strip, gRPC h2 basePath, and 8 untested RPCs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-s2-'))
  fs.writeFileSync(path.join(tmpDir, '.env'), 'BASE_URL=http://127.0.0.1:1\nAPI_TOKEN=env_tok_123\n', 'utf8')
  fs.writeFileSync(path.join(tmpDir, 'routes.ts'), 'app.get("/api/ping", () => "pong")\n', 'utf8')
  const protoSrc = fs.readFileSync(path.join(process.cwd(), 'examples', 'orders.proto'), 'utf8')
  fs.mkdirSync(path.join(tmpDir, 'examples'), { recursive: true })
  fs.writeFileSync(path.join(tmpDir, 'examples', 'orders.proto'), protoSrc, 'utf8')

  let oauthHits = 0
  let seenLowerUa = ''
  let seenLowerAe = ''
  let h2SeenPath = ''

  const apiSrv = http.createServer((req, res) => {
    if (req.url === '/oauth/token') {
      oauthHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'dyn_tok_ok', token_type: 'Bearer', expires_in: 300 }))
      return
    }
    if (req.url === '/hop') {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        Connection: 'keep-alive, X-Upstream-Hop',
        'X-Upstream-Hop': 'strip-me',
        'X-End-To-End': 'keep-me'
      })
      res.end('ok')
      return
    }
    if (req.url === '/huge-escaped') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('\u0001'.repeat(32_000))
      return
    }
    seenLowerUa = String(req.headers['user-agent'] || '')
    seenLowerAe = String(req.headers['accept-encoding'] || '')
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, auth: req.headers.authorization || '' }))
  })
  await new Promise<void>((r) => apiSrv.listen(0, '127.0.0.1', () => r()))
  const apiPort = (apiSrv.address() as net.AddressInfo).port

  const h2Srv = http2.createServer()
  h2Srv.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
    h2SeenPath = String(headers[':path'] || '')
    const msg = encodeProtoMessage(parseProtoSchema(protoSrc), 'Order', { id: 'ord-1', status: 'PAID' })
    const frame = Buffer.alloc(5 + msg.byteLength)
    frame[0] = 0
    frame.writeUInt32BE(msg.byteLength, 1)
    Buffer.from(msg).copy(frame, 5)
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
    stream.on('wantTrailers', () => {
      stream.sendTrailers({ 'grpc-status': '0' })
    })
    stream.end(frame)
  })
  await new Promise<void>((r) => h2Srv.listen(0, '127.0.0.1', () => r()))
  const h2Port = (h2Srv.address() as net.AddressInfo).port

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-s2', branch: 'main', displayName: 's2', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-s2', kind: 'folder', name: 's2', path: tmpDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true },
      'editor.open': { ok: true }
    },
    settings: {
      defaultTimeoutMs: 5000,
      followRedirects: true,
      allowInsecureLocalhost: true,
      useCookieJar: true,
      allowScripts: true,
      maxHistory: 20
    }
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    // 1. All 8 previously untested RPCs end-to-end
    const created = await worker.request('workspace.createHttpFile', {
      fileName: 's2-created.http',
      content: 'GET http://127.0.0.1/ok\n',
      open: false,
      overwrite: true
    })
    assert.equal(created.relativePath, 's2-created.http')

    const scanned = await worker.request('routes.scan', undefined)
    const expRoutes = await worker.request('routes.exportHttp', {
      routes:
        scanned.routes.length > 0
          ? scanned.routes
          : [
              {
                method: 'GET',
                path: '/api/ping',
                sourceFile: 'routes.ts',
                name: 'GET /api/ping',
                framework: 'Express/Hono'
              }
            ],
      fileName: 's2-routes.http',
      overwrite: true
    })
    assert.equal(expRoutes.relativePath, 's2-routes.http')

    await worker.request('secret.set', { key: 'S2_DEL_KEY', value: 'super-secret-123456' })
    const delSec = await worker.request('secret.delete', { key: 'S2_DEL_KEY' })
    assert.equal(delSec.secretKeys.includes('S2_DEL_KEY'), false)

    await worker.request('cookies.set', {
      cookie: { domain: 's2.test', path: '/', name: 'sid', value: 'v'.repeat(20_000), secure: false, httpOnly: false, hostOnly: true }
    })
    const afterDelCk = await worker.request('cookies.delete', { domain: 's2.test', name: 'sid', path: '/' })
    assert.equal(afterDelCk.cookies.some((c) => c.domain === 's2.test'), false)

    const savedG = await worker.request('golden.save', {
      snapshot: {
        key: 'GET https://s2.test/a',
        name: 'Golden S2',
        method: 'GET',
        url: 'https://s2.test/a',
        status: 200,
        body: '{"ok":true}',
        savedAt: Date.now()
      }
    })
    assert.ok(savedG.snapshots.some((g) => g.key === 'GET https://s2.test/a'))
    const delG = await worker.request('golden.delete', { key: 'GET https://s2.test/a' })
    assert.equal(delG.snapshots.some((g) => g.key === 'GET https://s2.test/a'), false)

    await worker.request('webhook.start', { port: 0 })
    const updWh = await worker.request('webhook.updateReply', {
      replyStatus: 201,
      replyContentType: 'application/json',
      replyBody: 'x'.repeat(300_000)
    })
    assert.equal(updWh.replyStatus, 201)
    assert.ok(Buffer.byteLength(JSON.stringify(updWh), 'utf8') < 256 * 1024)
    const clearedWh = await worker.request('webhook.clearHits', undefined)
    assert.equal(clearedWh.hits.length, 0)
    await worker.request('webhook.stop', undefined)

    // 2. T5-001: Deleting active custom env falls back to 'default (.env)', NOT phantom 'default'
    await worker.request('env.saveCustom', { name: 'qa-ephemeral', variables: { X: '1' } })
    await worker.request('env.select', { name: 'qa-ephemeral' })
    await worker.request('env.deleteCustom', { name: 'qa-ephemeral' })
    const snapAfterDel = await worker.request('workspace.snapshot', { refresh: false })
    assert.equal(snapAfterDel.activeEnv, 'default (.env)')

    // 3. T1-01 & T1-12: Single escaped huge entry + togglePin + delete stay < 256 KiB; lowercase headers don't duplicate
    const hugeRes = await worker.request('http.send', {
      request: {
        id: 'h-big',
        name: 'Huge Escaped',
        method: 'POST',
        url: `http://127.0.0.1:${apiPort}/huge-escaped`,
        headers: [
          { key: 'user-agent', value: 'CustomUA/2', enabled: true },
          { key: 'accept-encoding', value: 'identity', enabled: true }
        ],
        body: '\u0001'.repeat(16_000),
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    await worker.request('history.togglePin', { id: hugeRes.entry.id, pinned: true })
    await worker.request('history.delete', { id: hugeRes.entry.id })

    const lowHdrRes = await worker.request('http.send', {
      request: {
        id: 'h-low',
        name: 'Lowercase Hdrs',
        method: 'GET',
        url: `http://127.0.0.1:${apiPort}/check`,
        headers: [
          { key: 'user-agent', value: 'LowerUA/1', enabled: true },
          { key: 'accept-encoding', value: 'identity', enabled: true }
        ],
        body: '',
        auth: { type: 'none' },
        expects: [],
        comments: []
      }
    })
    assert.equal(seenLowerUa, 'LowerUA/1')
    assert.equal(seenLowerAe, 'identity')
    const uaKeys = Object.keys(lowHdrRes.response.sentWire?.headers || {}).filter((k) => k.toLowerCase() === 'user-agent')
    assert.equal(uaKeys.length, 1, 'sentWire must not duplicate default User-Agent when lowercase user-agent is set')

    // 4. T1-09: # @pre-script env.set() feeds OAuth2 tokenUrl dynamically
    const preOauth = await worker.request('http.send', {
      request: {
        id: 'pre-oa',
        name: 'PreScript OAuth',
        method: 'GET',
        url: `http://127.0.0.1:${apiPort}/check`,
        headers: [],
        body: '',
        preScript: `env.set('DYN_TOK_URL', 'http://127.0.0.1:${apiPort}/oauth/token')`,
        auth: {
          type: 'oauth2',
          grantType: 'client_credentials',
          tokenUrl: '{{DYN_TOK_URL}}',
          clientId: 'cid',
          clientSecret: 'csec'
        },
        expects: [],
        comments: []
      }
    })
    assert.equal(oauthHits, 1)
    assert.equal(JSON.parse(preOauth.response.body).auth, 'Bearer dyn_tok_ok')

    // 5. T1-10: RecordingProxyServer strips upstream Connection-nominated hop-by-hop response headers
    const px = await worker.request('proxy.start', { port: 0 })
    assert.ok(px.port)
    const pxRespHeaders = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      const r = http.request(
        { host: '127.0.0.1', port: px.port!, method: 'GET', path: `http://127.0.0.1:${apiPort}/hop` },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.headers))
        }
      )
      r.on('error', reject)
      r.end()
    })
    assert.equal(pxRespHeaders['x-upstream-hop'], undefined)
    assert.equal(pxRespHeaders['x-end-to-end'], 'keep-me')
    await worker.request('proxy.stop', undefined)

    // 6. T1-11: Native HTTP/2 gRPC preserves targetUrl base path prefix
    const grpcRes = await worker.request('grpc.call', {
      targetUrl: `http://127.0.0.1:${h2Port}/api/v1`,
      protoFilePath: 'examples/orders.proto',
      serviceName: 'acme.orders.v1.OrderService',
      methodName: 'GetOrder',
      payloadJson: '{"id":"ord-1"}'
    })
    assert.equal(grpcRes.ok, true)
    assert.equal(h2SeenPath, '/api/v1/acme.orders.v1.OrderService/GetOrder')

    // 7. Every panel.post emitted stayed strictly < 256 KiB
    for (const p of worker.posts) {
      const sz = Buffer.byteLength(JSON.stringify(p.payload), 'utf8')
      assert.ok(sz < 262_144, `orca.panels.post('${p.event}') exceeded 256 KiB: ${sz} bytes`)
    }
  } finally {
    await worker.deactivate()
    apiSrv.closeAllConnections?.()
    await new Promise<void>((r) => apiSrv.close(() => r()))
    h2Srv.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Round 2 pony regressions: 200-per-10s pacer + history.cleared stale purge, mock.setRoutes full persistence + 2k route cap, HTTPS proxy TLS options, half-open WS 200ms close destroy, and settings.onDidChange lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-studio-r2-'))
  const { certPem, keyPem } = generateLocalhostSelfSignedPem()
  fs.writeFileSync(path.join(tmpDir, 'ca.pem'), certPem, 'utf8')

  // 1. HTTPS forward + CONNECT proxy TLS verification: reject untrusted self-signed cert by default, accept with allowInsecureLocalhost or customCaPath
  let connectProxySeenSni: string | false | undefined = undefined
  const connectSockets = new Set<{ destroy: () => void }>()
  const httpsProxySrv = https.createServer({ cert: certPem, key: keyPem }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ proxied: true, url: req.url }))
  })
  httpsProxySrv.on('connect', (req, clientSocket, head) => {
    connectSockets.add(clientSocket)
    clientSocket.on('close', () => connectSockets.delete(clientSocket))
    connectProxySeenSni = (clientSocket as unknown as { servername?: string | false }).servername
    const [host, portStr] = String(req.url || '').split(':')
    const upstream = net.connect(Number(portStr), host === 'target.local.test' ? '127.0.0.1' : host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.byteLength > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    connectSockets.add(upstream)
    upstream.on('close', () => connectSockets.delete(upstream))
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  await new Promise<void>((r) => httpsProxySrv.listen(0, '127.0.0.1', () => r()))
  const httpsProxyPort = (httpsProxySrv.address() as net.AddressInfo).port
  const httpsTargetSrv = https.createServer({ cert: certPem, key: keyPem }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ tunneled: true }))
  })
  await new Promise<void>((r) => httpsTargetSrv.listen(0, '127.0.0.1', () => r()))
  const httpsTargetPort = (httpsTargetSrv.address() as net.AddressInfo).port

  // 2. Raw TCP WebSocket server: (a) half-open peer that ignores Close frames, (b) unsolicited Sec-WebSocket-Protocol
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
  let halfOpenServerClosedAt = 0
  let unsolicitedMode = false
  const rawWsSockets = new Set<net.Socket>()
  const rawWsSrv = net.createServer((socket) => {
    rawWsSockets.add(socket)
    socket.on('close', () => {
      rawWsSockets.delete(socket)
      if (!unsolicitedMode && halfOpenServerClosedAt === 0) {
        halfOpenServerClosedAt = performance.now()
      }
    })
    let buf = ''
    socket.once('data', (chunk) => {
      buf += chunk.toString('latin1')
      const keyMatch = buf.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i)
      const accept = crypto
        .createHash('sha1')
        .update(`${(keyMatch?.[1] || '').trim()}${WS_GUID}`)
        .digest('base64')
      const extra = unsolicitedMode ? 'Sec-WebSocket-Protocol: evil-proto\r\n' : ''
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${extra}\r\n`
      )
      // Deliberately ignore all client Close frames to simulate a wedged peer
    })
  })
  await new Promise<void>((r) => rawWsSrv.listen(0, '127.0.0.1', () => r()))
  const rawWsPort = (rawWsSrv.address() as net.AddressInfo).port

  try {
    const proxyReq = {
      id: 'px-tls',
      name: 'HTTPS Proxy TLS',
      method: 'GET' as const,
      url: 'http://example.invalid/ping',
      headers: [],
      body: '',
      auth: { type: 'none' as const },
      expects: [],
      comments: []
    }
    const deniedProxy = await executeHttpRequest(proxyReq, {
      variables: {},
      timeoutMs: 3000,
      followRedirects: false,
      allowInsecureLocalhost: false,
      proxyUrl: `https://127.0.0.1:${httpsProxyPort}`
    })
    assert.equal(deniedProxy.response.status, 0, 'Untrusted https:// proxy must fail when allowInsecureLocalhost=false and no customCaPath')

    const insecureProxy = await executeHttpRequest(proxyReq, {
      variables: {},
      timeoutMs: 3000,
      followRedirects: false,
      allowInsecureLocalhost: true,
      proxyUrl: `https://127.0.0.1:${httpsProxyPort}`
    })
    assert.equal(insecureProxy.response.status, 200)
    assert.equal(JSON.parse(insecureProxy.response.body).proxied, true)

    const customCaProxy = await executeHttpRequest(proxyReq, {
      variables: {},
      timeoutMs: 3000,
      followRedirects: false,
      allowInsecureLocalhost: false,
      customCaPath: 'ca.pem',
      workspaceRoot: tmpDir,
      proxyUrl: `https://127.0.0.1:${httpsProxyPort}`
    })
    assert.equal(customCaProxy.response.status, 200)
    assert.equal(JSON.parse(customCaProxy.response.body).proxied, true)

    // 1b. HTTPS target through HTTPS CONNECT proxy must NOT send target host as proxy TLS SNI and must verify proxy cert via customCaPath
    const connectProxyRes = await executeHttpRequest(
      { ...proxyReq, id: 'px-connect', url: `https://127.0.0.1:${httpsTargetPort}/secure` },
      {
        variables: {},
        timeoutMs: 3000,
        followRedirects: false,
        allowInsecureLocalhost: false,
        customCaPath: 'ca.pem',
        workspaceRoot: tmpDir,
        proxyUrl: `https://127.0.0.1:${httpsProxyPort}`
      }
    )
    assert.equal(connectProxyRes.response.status, 200)
    assert.equal(JSON.parse(connectProxyRes.response.body).tunneled, true)
    assert.notEqual(connectProxySeenSni, `127.0.0.1:${httpsTargetPort}`)

    // 2a. Half-open WebSocket close() must force-destroy socket within ~200-600ms (forceDestroyTimer not cancelled by emitCloseOnce)
    const wsStatuses: { state: string; error?: string }[] = []
    const sm = new StreamManager(
      (st) => wsStatuses.push({ state: st.state, error: st.error }),
      () => undefined
    )
    const conn = sm.connect({ kind: 'ws', url: `ws://127.0.0.1:${rawWsPort}/halfopen` })
    const deadlineOpen = Date.now() + 2000
    while (Date.now() < deadlineOpen && !wsStatuses.some((s) => s.state === 'open')) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(wsStatuses.some((s) => s.state === 'open'), 'WS must open against raw server')
    const closeAt = performance.now()
    sm.disconnect(conn.connectionId)
    const deadlineDestroy = Date.now() + 1200
    while (Date.now() < deadlineDestroy && halfOpenServerClosedAt === 0) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(halfOpenServerClosedAt > 0, 'Half-open server socket must observe TCP close after 200ms timer')
    assert.ok(
      halfOpenServerClosedAt - closeAt < 900,
      `Half-open socket destroy took too long: ${Math.round(halfOpenServerClosedAt - closeAt)}ms`
    )

    // 2b. Unsolicited Sec-WebSocket-Protocol must be rejected with error (1002)
    unsolicitedMode = true
    const errStatuses: { state: string; error?: string }[] = []
    const sm2 = new StreamManager(
      (st) => errStatuses.push({ state: st.state, error: st.error }),
      () => undefined
    )
    sm2.connect({ kind: 'ws', url: `ws://127.0.0.1:${rawWsPort}/badproto` })
    const deadlineErr = Date.now() + 2000
    while (Date.now() < deadlineErr && !errStatuses.some((s) => s.state === 'error')) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(
      errStatuses.some((s) => s.state === 'error' && /Sec-WebSocket-Protocol/i.test(s.error || '')),
      'Unsolicited Sec-WebSocket-Protocol must fail handshake'
    )
    sm.closeAll()
    sm2.closeAll()

    // 3. Worker 200-per-10s pacer + interactive history.cleared priority + mock.setRoutes raw persistence & 2,000-route cap
    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-r2', branch: 'main', displayName: 'r2', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'ws-r2', kind: 'folder', name: 'r2', path: tmpDir, branch: 'main', hostId: 'local' }],
          truncated: false
        },
        'secrets.protection': { status: 'os-keyring' },
        'statusBar.update': { ok: true },
        'editor.open': { ok: true }
      },
      settings: {
        defaultTimeoutMs: 5000,
        followRedirects: true,
        allowInsecureLocalhost: true,
        useCookieJar: true,
        allowScripts: false,
        maxHistory: 20
      }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      // 3a. mock.setRoutes preserves full >64 KiB body in storage while capping emitted webhook.status < 256 KiB
      const bigBody = 'M'.repeat(90_000)
      const stBig = await worker.request('mock.setRoutes', {
        routes: [
          {
            id: 'r-big',
            enabled: true,
            method: 'GET',
            pathPattern: '/big-mock',
            status: 200,
            delayMs: 0,
            contentType: 'text/plain',
            body: bigBody
          }
        ]
      })
      assert.ok(Buffer.byteLength(JSON.stringify(stBig), 'utf8') < 256 * 1024)
      const storedRoutes = host.data().storage['mockRoutes.v1'] as { body: string }[]
      assert.equal(storedRoutes?.[0]?.body.length, 90_000, 'Persisted mock route body must NOT be truncated')

      // 3b. 2,000 mock routes stay strictly < 256 KiB in both RPC output and panel.post
      const manyRoutes = Array.from({ length: 2000 }, (_, i) => ({
        id: `m-${i}`,
        enabled: true,
        method: 'GET' as const,
        pathPattern: `/items/long/path/segment/${i}`,
        status: 200,
        delayMs: 0,
        contentType: 'application/json',
        body: `{"index":${i},"label":"route-${i}"}`
      }))
      const stMany = await worker.request('mock.setRoutes', { routes: manyRoutes })
      assert.equal(stMany.mockRoutes.length, 2000, 'RPC reply preserves all 2,000 routes without data loss')
      assert.equal(stMany.mockRoutesTruncated, false)
      const whStatusRpc = await worker.request('webhook.status', undefined)
      assert.equal(whStatusRpc.mockRoutes.length, 2000, 'webhook.status RPC must return full untruncated routes for panel reload')
      assert.equal(whStatusRpc.mockRoutesTruncated, false)
      const latestWhPost = [...worker.posts].reverse().find((p) => p.event === 'webhook.status')
      assert.ok(latestWhPost, 'mock.setRoutes must emit webhook.status post')
      assert.ok(Buffer.byteLength(JSON.stringify(latestWhPost!.payload), 'utf8') < 256 * 1024)
      assert.equal(
        (latestWhPost!.payload as { mockRoutesTruncated?: boolean }).mockRoutesTruncated,
        true,
        'Truncated webhook.status panel.post broadcast must flag mockRoutesTruncated: true'
      )

      // 3c. Burst >210 webhook hits stays strictly <= 195 panel posts within 10s, and interactive history.clear emits immediately
      const whSt = await worker.request('webhook.start', { port: 0 })
      const postsBeforeBurst = worker.posts.length
      const burstPromises: Promise<unknown>[] = []
      for (let i = 0; i < 215; i++) {
        burstPromises.push(
          fetch(`${whSt.url}/burst-${i}`, { method: 'POST', body: `{"i":${i}}` }).then((r) => r.text())
        )
      }
      await Promise.all(burstPromises)
      await worker.request('history.clear', undefined)
      await new Promise((r) => setTimeout(r, 80))
      const burstPosts = worker.posts.slice(postsBeforeBurst)
      assert.ok(
        worker.posts.length <= 195,
        `Sliding-window pacer must cap total posts <= 195 in 10s window, got ${worker.posts.length}`
      )
      assert.ok(
        burstPosts.some((p) => p.event === 'history.cleared'),
        'Interactive history.cleared must not be starved behind queued telemetry bursts'
      )
      for (const p of worker.posts) {
        const sz = Buffer.byteLength(JSON.stringify(p.payload), 'utf8')
        assert.ok(sz < 262_144, `Post ${p.event} exceeded 256 KiB: ${sz}`)
      }
      await worker.request('webhook.stop', undefined)
    } finally {
      await worker.deactivate()
    }

    // 4. settings.onDidChange emits workspace.updated with updated allowScripts and disposes on deactivate()
    let settingsListener: (() => void) | null = null
    let settingsDisposed = false
    let currentAllowScripts = false
    const customPosts: { event: string; payload?: unknown }[] = []
    const customOrca = {
      log: () => undefined,
      storage: {
        get: async () => undefined,
        set: async () => undefined,
        delete: async () => undefined
      },
      secrets: {
        get: async () => undefined,
        set: async () => undefined,
        delete: async () => undefined,
        protection: async () => ({ status: 'os-keyring' as const })
      },
      settings: {
        get: async () => ({ allowScripts: currentAllowScripts }),
        onDidChange: (cb: () => void) => {
          settingsListener = cb
          return {
            dispose: () => {
              settingsDisposed = true
            }
          }
        }
      },
      host: {
        call: async (method: string) => {
          if (method === 'workspace.readContext') {
            return { workspaceId: 'ws-s', branch: 'main', displayName: 'ws-s', terminals: [] }
          }
          if (method === 'workspace.list') {
            return {
              workspaces: [
                { id: 'ws-s', kind: 'folder' as const, name: 'ws-s', path: tmpDir, branch: 'main', hostId: 'local' }
              ],
              truncated: false
            }
          }
          return { ok: true }
        }
      },
      panels: {
        handle: () => ({ dispose: () => undefined }),
        post: (event: string, payload?: unknown) => {
          customPosts.push({ event, payload })
        }
      },
      commands: {
        register: () => ({ dispose: () => undefined })
      },
      events: {
        on: () => ({ dispose: () => undefined })
      }
    }
    await workerModule.default(customOrca as unknown as Parameters<typeof workerModule.default>[0])
    try {
      assert.ok(settingsListener, 'Worker must register orca.settings.onDidChange')
      currentAllowScripts = true
      ;(settingsListener as () => void)()
      const waitSnap = Date.now() + 1500
      while (
        Date.now() < waitSnap &&
        !customPosts.some(
          (p) =>
            p.event === 'workspace.updated' &&
            (p.payload as { allowScripts?: boolean } | undefined)?.allowScripts === true
        )
      ) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(
        customPosts.some(
          (p) =>
            p.event === 'workspace.updated' &&
            (p.payload as { allowScripts?: boolean } | undefined)?.allowScripts === true
        ),
        'settings.onDidChange must broadcast workspace.updated with updated allowScripts'
      )
    } finally {
      await workerModule.deactivate()
    }
    assert.equal(settingsDisposed, true, 'deactivate() must dispose orca.settings.onDidChange subscription')
  } finally {
    for (const s of connectSockets) s.destroy()
    for (const s of rawWsSockets) s.destroy()
    rawWsSrv.close()
    httpsTargetSrv.closeAllConnections?.()
    await new Promise<void>((r) => httpsTargetSrv.close(() => r()))
    httpsProxySrv.closeAllConnections?.()
    await new Promise<void>((r) => httpsProxySrv.close(() => r()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
