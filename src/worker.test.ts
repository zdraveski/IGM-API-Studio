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
import { generateCodeSnippet } from './shared/codegen'
import { compareAgainstGolden, endpointContractKey } from './shared/contract-diff'
import { diffLines } from './shared/diff'
import {
  parseHttpDocument,
  resolveTemplate,
  serializeHttpDocument,
  toCurlCommand
} from './shared/http-parser'
import {
  importCurl,
  importHarArchive,
  importInsomniaExport,
  importOpenApiSpec,
  importOpenApiToMockRoutes,
  importPostmanCollection
} from './shared/importers'
import { extractJsonPaths } from './shared/json-highlight'
import { extractLlmDelta } from './shared/llm-stream'
import {
  buildSampleProtoPayload,
  decodeProtoMessage,
  encodeProtoMessage,
  parseProtoSchema,
  SAMPLE_GRPC_PROTO
} from './shared/proto-parser'
import { buildAgentBrief, redactBody, redactHeaders, redactHistoryEntry, redactUrl } from './shared/redaction'
import { parseSimpleYaml } from './shared/yaml-parser'
import * as workerModule from './worker'
import { CookieJar } from './worker/cookie-jar'
import { loadWorkspaceEnvironments, parseDotEnv, safeWriteWorkspaceFile } from './worker/env-loader'
import { executeHttpRequest, resolveTemplateNode } from './worker/http-runner'
import { discoveredRoutesToHttpText, scanWorkspaceRoutes } from './worker/route-scanner'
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
          { varName: 'traceId', jsonPath: 'header.x-trace-id' },
          { varName: 'sess', jsonPath: 'cookie.session' },
          { varName: 'code', jsonPath: 'status' },
          { varName: 'orderId', jsonPath: '$.id' }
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
  const openSockets = new Set<net.Socket>()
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
