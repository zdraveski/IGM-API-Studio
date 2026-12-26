import * as http from 'node:http'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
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
import * as workerModule from './worker'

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
