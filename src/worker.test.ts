import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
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
  importOpenApiSpec,
  importPostmanCollection
} from './shared/importers'
import { buildAgentBrief, redactHeaders, redactUrl } from './shared/redaction'
import { parseSimpleYaml } from './shared/yaml-parser'
import * as workerModule from './worker'
import { discoveredRoutesToHttpText, scanWorkspaceRoutes } from './worker/route-scanner'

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
      if (req.url === '/login') {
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
