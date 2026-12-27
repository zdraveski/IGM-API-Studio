import { assert, mockEditorHost, test } from 'orca/testing'
import {
  classifyEnvTone,
  createBenchmarkVisuals,
  createDependencyDagSvg,
  createEmptyStateGraphic,
  createEnvDot,
  createJwtAnatomyCard,
  createLatencySparkBar,
  createPassRateDonut,
  createProtocolFlowDiagram,
  createTimingMiniBar,
  createTlsTimelineBar,
  explainHttpStatus,
  type EmptyGraphicKind,
  type ProtocolDiagramKind
} from '../shared/graphics'
import {
  applyPathParams,
  createUndoHistory,
  extractPathParams,
  mergeHttpDocuments,
  parseExpectRule,
  parseHttpDocument,
  resolveEffectiveAuth,
  serializeHttpDocument,
  toCurlCommand
} from '../shared/http-parser'
import {
  createBrandMark,
  createIcon,
  createTabLabel,
  formatShortcut,
  type IconName
} from '../shared/icons'
import {
  detectJwtInResponse,
  renderInteractiveJsonTree
} from '../shared/response-preview'
import { startHttpEditorSession } from './sync'

test('decodes .http document, edits request, and flushes valid .http text', async () => {
  const initial = `@baseUrl = http://localhost:3000\n\n### Health\nGET {{baseUrl}}/health\nAccept: application/json\n`
  const host = mockEditorHost({ text: initial })
  const session = await startHttpEditorSession()

  assert.equal(session.value.variables.length, 1)
  assert.equal(session.value.requests.length, 1)
  assert.equal(session.value.requests[0].method, 'GET')

  const next = structuredClone(session.value)
  next.requests[0].url = '{{baseUrl}}/v2/health'
  session.change(next)
  await session.flush()

  assert.ok((host.text || '').includes('GET {{baseUrl}}/v2/health'))
  session.dispose()
  host.dispose()
})

test('merges an external agent write with unsaved visual edits on conflict', async () => {
  const baseText = `@baseUrl = http://localhost:3000\n\n### Health\nGET {{baseUrl}}/health\n`
  const host = mockEditorHost({ text: baseText })
  const session = await startHttpEditorSession()

  // Local user adds a second request in the visual editor
  const mine = structuredClone(session.value)
  mine.requests.push({
    id: 'local-new',
    name: 'Create User',
    method: 'POST',
    url: '{{baseUrl}}/users',
    headers: [{ key: 'Content-Type', value: 'application/json', enabled: true }],
    body: '{"name":"Ada"}',
    auth: { type: 'none' },
    expects: [],
    comments: []
  })
  session.change(mine)

  // External agent concurrently adds a different request on disk
  const outsideText =
    `@baseUrl = http://localhost:3000\n\n### Health\nGET {{baseUrl}}/health\n\n### Agent Endpoint\nGET {{baseUrl}}/metrics\n`
  host.conflictNext(outsideText)
  await session.flush()

  const merged = host.text || ''
  assert.ok(merged.includes('### Health'))
  assert.ok(merged.includes('### Agent Endpoint'))
  assert.ok(merged.includes('### Create User'))

  session.dispose()
  host.dispose()
})

test('losslessly round-trips Form, Multipart (< file), and # @set captures through .http editor sync', async () => {
  const initial = `@baseUrl = http://localhost:3000\n\n### Login Form\nPOST {{baseUrl}}/login\nContent-Type: application/x-www-form-urlencoded\n\nusername=ada&scope=read%20write\n`
  const host = mockEditorHost({ text: initial })
  const session = await startHttpEditorSession()

  assert.equal(session.value.requests[0].bodyKind, 'form')
  assert.equal(session.value.requests[0].formFields?.length, 2)
  assert.equal(session.value.requests[0].formFields?.[0].key, 'username')
  assert.equal(session.value.requests[0].formFields?.[1].value, 'read write')

  // Add a multipart request with text + file upload and # @set capture
  const next = structuredClone(session.value)
  next.requests.push({
    id: 'upload-1',
    name: 'Upload Avatar',
    method: 'POST',
    url: '{{baseUrl}}/avatar',
    headers: [{ key: 'Accept', value: 'application/json', enabled: true }],
    body: '',
    bodyKind: 'multipart',
    formFields: [
      { key: 'caption', value: 'Profile Photo', kind: 'text', enabled: true },
      { key: 'file', value: './avatar.png', kind: 'file', enabled: true }
    ],
    auth: { type: 'none' },
    expects: [],
    captures: [{ raw: 'avatarId = $.data.id', varName: 'avatarId', jsonPath: '$.data.id' }],
    comments: []
  })
  session.change(next)
  await session.flush()

  const savedText = host.text || ''
  assert.ok(savedText.includes('multipart/form-data; boundary='))
  assert.ok(savedText.includes('< ./avatar.png'))
  assert.ok(savedText.includes('# @set avatarId = $.data.id'))

  // Re-parse saved .http text and confirm full lossless restoration
  const reopened = parseHttpDocument(savedText)
  assert.equal(reopened.requests.length, 2)
  assert.equal(reopened.requests[0].bodyKind, 'form')
  assert.equal(reopened.requests[1].bodyKind, 'multipart')
  assert.equal(reopened.requests[1].formFields?.length, 2)
  assert.equal(reopened.requests[1].formFields?.[0].kind, 'text')
  assert.equal(reopened.requests[1].formFields?.[0].value, 'Profile Photo')
  assert.equal(reopened.requests[1].formFields?.[1].kind, 'file')
  assert.equal(reopened.requests[1].formFields?.[1].value, './avatar.png')
  assert.equal(reopened.requests[1].captures?.[0].varName, 'avatarId')
  assert.equal(reopened.requests[1].captures?.[0].jsonPath, '$.data.id')

  session.dispose()
  host.dispose()
})

test('createUndoHistory tracks undo/redo, truncates branch after undo, and enforces maxDepth', () => {
  const hist = createUndoHistory({ step: 0 }, 3)
  assert.equal(hist.canUndo(), false)
  assert.equal(hist.canRedo(), false)

  hist.push({ step: 0 }) // duplicate no-op
  assert.equal(hist.canUndo(), false)

  hist.push({ step: 1 })
  hist.push({ step: 2 })
  assert.equal(hist.canUndo(), true)
  assert.deepEqual(hist.undo(), { step: 1 })
  assert.equal(hist.canRedo(), true)
  assert.deepEqual(hist.redo(), { step: 2 })

  // Undo back to 1 then branch to 99 -> redo stack must clear
  assert.deepEqual(hist.undo(), { step: 1 })
  hist.push({ step: 99 })
  assert.equal(hist.canRedo(), false)
  assert.deepEqual(hist.undo(), { step: 1 })
  assert.deepEqual(hist.undo(), { step: 0 })
  assert.equal(hist.undo(), null)

  // maxDepth=3 drops oldest item when pushed past cap
  hist.reset({ step: 10 })
  hist.push({ step: 11 })
  hist.push({ step: 12 })
  hist.push({ step: 13 })
  assert.deepEqual(hist.undo(), { step: 12 })
  assert.deepEqual(hist.undo(), { step: 11 })
  assert.equal(hist.undo(), null)
})


test('round-trips Unicode Basic auth, API key header/query (#fragment + {{VAR}}), <=/>= expects, HTML multipart text, and BOM', () => {
  const leRule = parseExpectRule('json $.count <= 10')
  const geRule = parseExpectRule('json $.count >= 5')
  assert.equal(leRule.operator, '<=')
  assert.equal(leRule.expected, '10')
  assert.equal(geRule.operator, '>=')
  assert.equal(geRule.expected, '5')

  const doc = parseHttpDocument(
    '\uFEFF@baseUrl = http://localhost:3000\n\n### Search REST\n// header comment\nPOST {{baseUrl}}/search#top\nContent-Type: application/json\n\n{"query":"laptop"}\n'
  )
  assert.equal(doc.variables.length, 1)
  assert.equal(doc.requests.length, 1)
  assert.equal(doc.requests[0].bodyKind, 'raw') // NOT misclassified as GraphQL

  // Add Unicode Basic auth + API key query auth + HTML text in multipart
  doc.requests.push({
    id: 'unicode-basic',
    name: 'Unicode Basic',
    method: 'GET',
    url: '{{baseUrl}}/me',
    headers: [],
    body: '',
    bodyKind: 'raw',
    auth: { type: 'basic', username: 'ädmin', password: 'pässwörd€🚀' },
    expects: [],
    captures: [],
    comments: []
  })
  doc.requests.push({
    id: 'apikey-query',
    name: 'API Key Query',
    method: 'POST',
    url: '{{baseUrl}}/upload#sec',
    headers: [],
    body: '',
    bodyKind: 'multipart',
    formFields: [
      { key: 'bio', value: '<p>Hello World</p>', kind: 'text', enabled: true },
      { key: 'doc', value: './file.txt', kind: 'file', enabled: true }
    ],
    auth: { type: 'apikey', in: 'query', key: 'api_key', value: '{{API_KEY}}' },
    expects: [],
    captures: [],
    comments: []
  })

  const serialized = serializeHttpDocument(doc)
  assert.ok(serialized.includes('?api_key={{API_KEY}}#sec'))
  const reparsed = parseHttpDocument(serialized)
  assert.equal(reparsed.requests.length, 3)
  assert.deepEqual(reparsed.requests[1].auth, {
    type: 'basic',
    username: 'ädmin',
    password: 'pässwörd€🚀'
  })
  assert.deepEqual(reparsed.requests[2].auth, {
    type: 'apikey',
    in: 'query',
    key: 'api_key',
    value: '{{API_KEY}}'
  })
  assert.equal(reparsed.requests[2].url, '{{baseUrl}}/upload#sec')
  assert.equal(reparsed.requests[2].formFields?.[0].kind, 'text')
  assert.equal(reparsed.requests[2].formFields?.[0].value, '<p>Hello World</p>')
  assert.equal(reparsed.requests[2].formFields?.[1].kind, 'file')
})

test('3-way mergeHttpDocuments avoids duplicates on top-insert, respects external deletes, and merges distinct fields', () => {
  const base = parseHttpDocument(
    `### One\nGET http://localhost/one\n\n### Two\nGET http://localhost/two\n`
  )
  // Outside inserts a request at top AND deletes Two
  const outside = parseHttpDocument(
    `### Zero\nGET http://localhost/zero\n\n### One\nGET http://localhost/one\nX-Outside: 1\n`
  )
  // Local modifies body of One
  const mine = structuredClone(base)
  mine.requests[0].body = '{"local":true}'

  const merged = mergeHttpDocuments(base, outside, mine)
  assert.equal(merged.requests.length, 2)
  assert.deepEqual(
    merged.requests.map((r) => r.name),
    ['Zero', 'One']
  )
  assert.equal(merged.requests[1].body, '{"local":true}')
  assert.ok(merged.requests[1].headers.some((h) => h.key === 'X-Outside'))
})

test('parses divider-less top # @sleep/# @retry directives and preserves them through 3-way merge', () => {
  const dividerless = `# @sleep 25ms\n# @retry 2 50ms\nGET http://localhost/top\n`
  const parsed = parseHttpDocument(dividerless)
  assert.equal(parsed.preamble.length, 0)
  assert.equal(parsed.requests.length, 1)
  assert.equal(parsed.requests[0].sleepMs, 25)
  assert.equal(parsed.requests[0].retryCount, 2)
  assert.equal(parsed.requests[0].retryDelayMs, 50)

  const base = parseHttpDocument(`### Health\nGET http://localhost/health\n`)
  const outside = parseHttpDocument(
    `### Health\n# @sleep 150ms\nGET http://localhost/health\nX-Agent: 1\n`
  )
  const mine = structuredClone(base)
  mine.requests[0].retryCount = 3
  mine.requests[0].retryDelayMs = 250

  const merged = mergeHttpDocuments(base, outside, mine)
  assert.equal(merged.requests[0].sleepMs, 150)
  assert.equal(merged.requests[0].retryCount, 3)
  assert.equal(merged.requests[0].retryDelayMs, 250)
  assert.ok(merged.requests[0].headers.some((h) => h.key === 'X-Agent'))
})

test('round-trips # @auth-default, implicit inherit, # @auth none opt-out, and SigV4/Digest/OAuth1/DeviceCode directives', async () => {
  const initial = `# File intro comment
# @auth-default bearer {{DEFAULT_TOKEN}}
@baseUrl = http://localhost:3000

### Inherited Endpoint
GET {{baseUrl}}/me

### Public Opt-Out
# @auth none
GET {{baseUrl}}/health

### AWS S3 Upload
# @auth aws-sigv4 {"accessKeyId":"{{AWS_KEY}}","secretAccessKey":"{{AWS_SEC}}","sessionToken":"{{AWS_TOK}}","region":"us-east-1","service":"s3","unsignedPayload":true}
PUT {{baseUrl}}/bucket/key

### Digest Protected
# @auth digest {"username":"alice","password":"{{DIGEST_PW}}","algorithm":"SHA-256"}
GET {{baseUrl}}/digest

### OAuth1 Signed
# @auth oauth1 {"consumerKey":"ck","consumerSecret":"{{O1_CS}}","token":"tk","tokenSecret":"{{O1_TS}}","signatureMethod":"HMAC-SHA256"}
POST {{baseUrl}}/oauth1

### OAuth2 Device Flow
# @auth oauth2 {"deviceAuthUrl":"https://auth.test/device/code","tokenUrl":"https://auth.test/token","grantType":"device_code","clientId":"cli-1","clientSecret":"","scope":"read"}
GET {{baseUrl}}/device-me
`

  const host = mockEditorHost({ text: initial })
  const session = await startHttpEditorSession()

  // # @auth-default must NOT land in preamble or break variable parsing
  assert.deepEqual(session.value.preamble, ['# File intro comment'])
  assert.equal(session.value.variables.length, 1)
  assert.deepEqual(session.value.defaultAuth, { type: 'bearer', token: '{{DEFAULT_TOKEN}}' })
  assert.equal(session.value.requests.length, 6)

  // Request 0 implicitly inherits defaultAuth; Request 1 explicitly opts out via # @auth none
  assert.deepEqual(session.value.requests[0].auth, { type: 'inherit' })
  assert.deepEqual(
    resolveEffectiveAuth(session.value.requests[0].auth, session.value.defaultAuth),
    { type: 'bearer', token: '{{DEFAULT_TOKEN}}' }
  )
  assert.deepEqual(session.value.requests[1].auth, { type: 'none' })
  assert.deepEqual(
    resolveEffectiveAuth(session.value.requests[1].auth, session.value.defaultAuth),
    { type: 'none' }
  )

  // New auth variants parsed accurately
  assert.deepEqual(session.value.requests[2].auth, {
    type: 'aws-sigv4',
    accessKeyId: '{{AWS_KEY}}',
    secretAccessKey: '{{AWS_SEC}}',
    sessionToken: '{{AWS_TOK}}',
    region: 'us-east-1',
    service: 's3',
    unsignedPayload: true
  })
  assert.deepEqual(session.value.requests[3].auth, {
    type: 'digest',
    username: 'alice',
    password: '{{DIGEST_PW}}',
    algorithm: 'SHA-256'
  })
  assert.deepEqual(session.value.requests[4].auth, {
    type: 'oauth1',
    consumerKey: 'ck',
    consumerSecret: '{{O1_CS}}',
    token: 'tk',
    tokenSecret: '{{O1_TS}}',
    signatureMethod: 'HMAC-SHA256'
  })
  assert.deepEqual(session.value.requests[5].auth, {
    type: 'oauth2',
    deviceAuthUrl: 'https://auth.test/device/code',
    tokenUrl: 'https://auth.test/token',
    grantType: 'device_code',
    clientId: 'cli-1',
    clientSecret: '',
    scope: 'read'
  })

  // Flush through editor session and verify lossless serialization & re-parse
  const edited = structuredClone(session.value)
  edited.defaultAuth = { type: 'apikey', in: 'header', key: 'X-Workspace-Key', value: '{{WS_KEY}}' }
  session.change(edited)
  await session.flush()

  const saved = host.text || ''
  assert.ok(saved.includes('# @auth-default apikey header X-Workspace-Key {{WS_KEY}}'))
  assert.ok(saved.includes('# @auth none'))
  assert.ok(saved.includes('# @auth aws-sigv4 '))
  assert.ok(saved.includes('# @auth digest '))
  assert.ok(saved.includes('# @auth oauth1 '))
  assert.ok(saved.includes('"deviceAuthUrl":"https://auth.test/device/code"'))

  const reparsed = parseHttpDocument(saved)
  assert.deepEqual(reparsed.defaultAuth, edited.defaultAuth)
  assert.deepEqual(reparsed.requests[0].auth, { type: 'inherit' })
  assert.deepEqual(reparsed.requests[1].auth, { type: 'none' })
  assert.deepEqual(reparsed.requests[2].auth, edited.requests[2].auth)
  assert.deepEqual(reparsed.requests[3].auth, edited.requests[3].auth)
  assert.deepEqual(reparsed.requests[4].auth, edited.requests[4].auth)
  assert.deepEqual(reparsed.requests[5].auth, edited.requests[5].auth)

  // Effective auth in cURL respects defaultAuth + explicit none opt-out
  const curlInherited = toCurlCommand(reparsed.requests[0], { baseUrl: 'http://localhost:3000', WS_KEY: 'k1' }, reparsed.defaultAuth)
  assert.ok(curlInherited.includes('X-Workspace-Key: k1'))
  const curlOptOut = toCurlCommand(reparsed.requests[1], { baseUrl: 'http://localhost:3000', WS_KEY: 'k1' }, reparsed.defaultAuth)
  assert.ok(!curlOptOut.includes('X-Workspace-Key'))

  session.dispose()
  host.dispose()
})

test('round-trips # @pre-script/# @post-script, raw binary (< ./file), XML body safety, and # @path params', () => {
  const src = `@baseUrl = http://localhost:3000

### Scripted Item Fetch
# @path orgId = acme/corp
# @path itemId = {{targetId}}
# @path-disabled unused = skip
# @pre-script
const sig = crypto.sha256(req.body || 'empty')
req.headers['X-Sig'] = sig
// comment inside script
# @end-script
# @post-script
const data = res.json()
assert.equal(res.status, 200, 'status 200')
env.set('lastItem', data.id)
# @end-script
POST {{baseUrl}}/orgs/:orgId/items/{itemId}?v={{ver}}#top
Content-Type: text/markdown

# Documentation body
# @pre-script
not a script line inside body!
# @end-script

### Binary Payload Upload
POST {{baseUrl}}/blobs
Content-Type: application/octet-stream

< ./payload.bin

### XML Raw Body
POST {{baseUrl}}/xml
Content-Type: application/xml

<root><ok>true</ok></root>
`
  const doc = parseHttpDocument(src)
  assert.equal(doc.requests.length, 3)

  // Request 0: path params + scripts + body-safe markdown containing "# @pre-script"
  const r0 = doc.requests[0]
  assert.deepEqual(r0.pathParams, [
    { key: 'orgId', value: 'acme/corp', enabled: true },
    { key: 'itemId', value: '{{targetId}}', enabled: true },
    { key: 'unused', value: 'skip', enabled: false }
  ])
  assert.ok((r0.preScript || '').includes("req.headers['X-Sig'] = sig"))
  assert.ok(!(r0.preScript || '').includes('not a script line'))
  assert.ok((r0.postScript || '').includes("env.set('lastItem', data.id)"))
  assert.ok(r0.body.includes('# @pre-script\nnot a script line inside body!\n# @end-script'))

  // extractPathParams ignores {{baseUrl}}, port :3000, query, and hash
  assert.deepEqual(
    extractPathParams('http://127.0.0.1:3000/orgs/:orgId/items/{itemId}?x=:notPath#frag'),
    ['orgId', 'itemId']
  )
  assert.equal(
    applyPathParams(r0.url, r0.pathParams, { targetId: 'item 42' }),
    '{{baseUrl}}/orgs/acme%2Fcorp/items/item%2042?v={{ver}}#top'
  )

  // Request 1: raw binary body (< ./payload.bin)
  const r1 = doc.requests[1]
  assert.equal(r1.bodyKind, 'binary')
  assert.equal(r1.binaryFilePath, './payload.bin')
  assert.equal(r1.body, '')
  const binCurl = toCurlCommand(r1, { baseUrl: 'http://localhost:3000' })
  assert.ok(binCurl.includes("--data-binary '@./payload.bin'"))

  // Request 2: XML must NOT be misclassified as binary
  const r2 = doc.requests[2]
  assert.equal(r2.bodyKind, 'raw')
  assert.equal(r2.binaryFilePath, undefined)
  assert.equal(r2.body, '<root><ok>true</ok></root>')

  // Full serialize -> re-parse lossless round-trip
  const serialized = serializeHttpDocument(doc)
  const reparsed = parseHttpDocument(serialized)
  assert.deepEqual(reparsed.requests[0].pathParams, r0.pathParams)
  assert.equal(reparsed.requests[0].preScript, r0.preScript)
  assert.equal(reparsed.requests[0].postScript, r0.postScript)
  assert.equal(reparsed.requests[0].body, r0.body)
  assert.equal(reparsed.requests[1].bodyKind, 'binary')
  assert.equal(reparsed.requests[1].binaryFilePath, './payload.bin')
  assert.equal(reparsed.requests[2].bodyKind, 'raw')
  assert.equal(reparsed.requests[2].body, '<root><ok>true</ok></root>')

  // Divider-less top-of-file # @pre-script still attaches to request 0, NOT preamble
  const topScriptDoc = parseHttpDocument(`# @pre-script\nenv.set('k', '1')\n# @end-script\nGET http://localhost/top\n`)
  assert.equal(topScriptDoc.preamble.length, 0)
  assert.equal(topScriptDoc.requests.length, 1)
  assert.equal(topScriptDoc.requests[0].preScript, "env.set('k', '1')")
})

test('3-way mergeHttpDocuments and editor conflict resolution preserve defaultAuth, scripts, binary body, pathParams, and new auth types', async () => {
  const baseText = `# @auth-default bearer {{OLD_TOKEN}}
@baseUrl = http://localhost:3000

### Item Request
# @path id = 10
# @pre-script
env.set('step', 'base')
# @end-script
GET {{baseUrl}}/items/:id

### Upload Blob
POST {{baseUrl}}/upload
Content-Type: application/octet-stream

< ./v1.bin
`
  const base = parseHttpDocument(baseText)

  // Case 1: Outside updates defaultAuth & adds a post-script; local edits pathParams & binaryFilePath
  const outside = parseHttpDocument(`# @auth-default aws-sigv4 {"accessKeyId":"AKIA","secretAccessKey":"{{AWS_SEC}}","region":"us-west-2","service":"s3"}
@baseUrl = http://localhost:3000

### Item Request
# @path id = 10
# @pre-script
env.set('step', 'base')
# @end-script
# @post-script
assert.equal(res.status, 200)
# @end-script
GET {{baseUrl}}/items/:id
X-From-Agent: yes

### Upload Blob
# @auth none
POST {{baseUrl}}/upload
Content-Type: application/octet-stream

< ./v1.bin
`)
  const mine = structuredClone(base)
  mine.requests[0].pathParams = [{ key: 'id', value: '99', enabled: true }]
  mine.requests[0].preScript = "env.set('step', 'local-v2')"
  mine.requests[1].binaryFilePath = './v2.bin'

  const merged = mergeHttpDocuments(base, outside, mine)
  assert.deepEqual(merged.defaultAuth, outside.defaultAuth)
  assert.deepEqual(merged.requests[0].pathParams, [{ key: 'id', value: '99', enabled: true }])
  assert.equal(merged.requests[0].preScript, "env.set('step', 'local-v2')")
  assert.equal(merged.requests[0].postScript, 'assert.equal(res.status, 200)')
  assert.ok(merged.requests[0].headers.some((h) => h.key === 'X-From-Agent'))
  assert.deepEqual(merged.requests[1].auth, { type: 'none' })
  assert.equal(merged.requests[1].bodyKind, 'binary')
  assert.equal(merged.requests[1].binaryFilePath, './v2.bin')

  // Case 2: Live editor session conflict merge preserves local defaultAuth change alongside external Digest request
  const host = mockEditorHost({ text: baseText })
  const session = await startHttpEditorSession()
  const localEdit = structuredClone(session.value)
  localEdit.defaultAuth = { type: 'bearer', token: '{{LOCAL_NEW_TOKEN}}' }
  session.change(localEdit)

  const outsideConflictText = `${baseText}\n### External Digest\n# @auth digest {"username":"bob","password":"{{PW}}","algorithm":"SHA-256"}\nGET {{baseUrl}}/secure\n`
  host.conflictNext(outsideConflictText)
  await session.flush()

  const finalDoc = parseHttpDocument(host.text || '')
  assert.deepEqual(finalDoc.defaultAuth, { type: 'bearer', token: '{{LOCAL_NEW_TOKEN}}' })
  assert.equal(finalDoc.requests.length, 3)
  assert.deepEqual(finalDoc.requests[2].auth, {
    type: 'digest',
    username: 'bob',
    password: '{{PW}}',
    algorithm: 'SHA-256'
  })

  session.dispose()
  host.dispose()
})

test('Wave 2 regression: empty named section, fenced scripts with ###/# @end-script, < 100 raw body, looksLikeGraphqlQuery \\b, dual auth idempotency, and positional-ID/list 3-way merge', () => {
  // 1. Empty named section does NOT grow bare "GET " lines across repeated parse -> serialize cycles
  let emptyText = '### Empty Named\n'
  for (let i = 0; i < 4; i++) {
    const d = parseHttpDocument(emptyText)
    assert.equal(d.requests.length, 1)
    assert.equal(d.requests[0].name, 'Empty Named')
    assert.equal(d.requests[0].url, '')
    emptyText = serializeHttpDocument(d)
    assert.equal(emptyText, '### Empty Named\n')
  }

  // 2. # @pre-script containing ### and # @end-script round-trips cleanly via fenced delimiter
  const trickyScript = `const heading = '### Not a split';\nconst s = \`\n# @end-script\n\`;\nenv.set('ok', '1');`
  const scriptDoc = parseHttpDocument(
    serializeHttpDocument({
      preamble: [],
      variables: [],
      requests: [
        {
          id: 's1',
          name: 'Fenced Script',
          method: 'GET',
          url: 'https://api.test/ok',
          headers: [],
          body: '',
          bodyKind: 'raw',
          auth: { type: 'none' },
          expects: [],
          captures: [],
          preScript: trickyScript,
          postScript: trickyScript,
          comments: []
        }
      ]
    })
  )
  assert.equal(scriptDoc.requests.length, 1)
  assert.equal(scriptDoc.requests[0].preScript, trickyScript)
  assert.equal(scriptDoc.requests[0].postScript, trickyScript)

  // 3. Raw body "< 100" stays raw (not misclassified as binary file)
  const ltDoc = parseHttpDocument('### Threshold\nPOST https://api.test/t\nContent-Type: text/plain\n\n< 100\n')
  assert.equal(ltDoc.requests[0].bodyKind, 'raw')
  assert.equal(ltDoc.requests[0].body, '< 100')
  const ltReparsed = parseHttpDocument(serializeHttpDocument(ltDoc))
  assert.equal(ltReparsed.requests[0].bodyKind, 'raw')
  assert.equal(ltReparsed.requests[0].body, '< 100')

  // 4. looksLikeGraphqlQuery uses word boundary \b ("querying ..." stays raw)
  const rawQueryWord = parseHttpDocument(
    '### Search\nPOST https://api.test/search\nContent-Type: application/json\n\n{"query":"querying the database"}\n'
  )
  assert.equal(rawQueryWord.requests[0].bodyKind, 'raw')
  const realGql = parseHttpDocument(
    '### GQL\nPOST https://api.test/gql\nContent-Type: application/json\n\n{"query":"query GetUser { user { id } }"}\n'
  )
  assert.equal(realGql.requests[0].bodyKind, 'graphql')

  // 5. Duplicate Authorization headers parse & serialize idempotently
  const dual1 = parseHttpDocument('### Dual\nGET https://api.test/dual\nAuthorization: Bearer tok1\nAuthorization: Bearer tok2\n')
  const dual2 = parseHttpDocument(serializeHttpDocument(dual1))
  assert.deepEqual(dual2.requests[0].headers, dual1.requests[0].headers)
  assert.deepEqual(dual2.requests[0].auth, { type: 'bearer', token: 'tok1' })

  // 6. 3-way merge positional-ID top-insert of same-named request maps edits to the right request
  const dupBase = parseHttpDocument('### Request\nGET http://api.test/one\n\n### Request\nGET http://api.test/two\n')
  const dupOut = parseHttpDocument(
    '### Request\nGET http://api.test/zero\n\n### Request\nGET http://api.test/one\n\n### Request\nGET http://api.test/two\n'
  )
  const dupMine = structuredClone(dupBase)
  dupMine.requests[0].body = '{"for":"one"}'
  const dupMerged = mergeHttpDocuments(dupBase, dupOut, dupMine)
  assert.equal(dupMerged.requests.length, 3)
  assert.equal(dupMerged.requests.find((r) => r.url.endsWith('/zero'))?.body, '')
  assert.equal(dupMerged.requests.find((r) => r.url.endsWith('/one'))?.body, '{"for":"one"}')

  // 7. 3-way merge concurrent non-overlapping header, pathParam, expect, and capture additions
  const listBase = parseHttpDocument('### Orders\nGET http://api.test/orders/:id\nAccept: application/json\n')
  const listOut = parseHttpDocument(
    '### Orders\n# @path id = 10\n# @expect status 200\n# @set outId = $.id\nGET http://api.test/orders/:id\nAccept: application/json\nX-Agent: 1\n'
  )
  const listMine = structuredClone(listBase)
  listMine.requests[0].headers.push({ key: 'X-Local', value: '2', enabled: true })
  listMine.requests[0].expects.push({ raw: 'time < 500', kind: 'time', operator: '<', expected: '500' })
  listMine.requests[0].captures = [{ varName: 'localTok', jsonPath: '$.tok', raw: 'localTok = $.tok' }]
  const listMerged = mergeHttpDocuments(listBase, listOut, listMine)
  const mr = listMerged.requests[0]
  assert.ok(mr.headers.some((h) => h.key === 'X-Agent'))
  assert.ok(mr.headers.some((h) => h.key === 'X-Local'))
  assert.ok(mr.expects.some((e) => e.raw === 'status 200'))
  assert.ok(mr.expects.some((e) => e.raw === 'time < 500'))
  assert.ok((mr.captures || []).some((c) => c.varName === 'outId'))
  assert.ok((mr.captures || []).some((c) => c.varName === 'localTok'))
  assert.ok((mr.pathParams || []).some((p) => p.key === 'id' && p.value === '10'))
})

test('Wave 4 regression: duplicate-name top-insert + URL edit merge routes body accurately and preserves parseWarnings', () => {
  // 1. Duplicate-named top-insert (/zero) + concurrent URL edit (/one -> /one-v2) + local body edit on /one
  const dupUrlBase = parseHttpDocument(
    '### Request\nGET http://api.test/one\n\n### Request\nGET http://api.test/two\n'
  )
  const dupUrlOut = parseHttpDocument(
    '### Request\nGET http://api.test/zero\n\n### Request\nGET http://api.test/one-v2\n\n### Request\nGET http://api.test/two\n'
  )
  const dupUrlMine = structuredClone(dupUrlBase)
  dupUrlMine.requests[0].body = '{"for":"one"}'

  const dupUrlMerged = mergeHttpDocuments(dupUrlBase, dupUrlOut, dupUrlMine)
  assert.equal(dupUrlMerged.requests.length, 3)
  assert.equal(dupUrlMerged.requests.find((r) => r.url.endsWith('/zero'))?.body, '')
  assert.equal(dupUrlMerged.requests.find((r) => r.url.endsWith('/one-v2'))?.body, '{"for":"one"}')
  assert.equal(dupUrlMerged.requests.find((r) => r.url.endsWith('/two'))?.body, '')

  // 2. Also works even when no trailing anchor request exists (1 base -> 2 outside)
  const noAnchorBase = parseHttpDocument('### Request\nGET http://api.test/one\n')
  const noAnchorOut = parseHttpDocument(
    '### Request\nGET http://api.test/zero\n\n### Request\nGET http://api.test/one-v2\n'
  )
  const noAnchorMine = structuredClone(noAnchorBase)
  noAnchorMine.requests[0].body = '{"only":"one"}'
  const noAnchorMerged = mergeHttpDocuments(noAnchorBase, noAnchorOut, noAnchorMine)
  assert.equal(noAnchorMerged.requests.length, 2)
  assert.equal(noAnchorMerged.requests.find((r) => r.url.endsWith('/zero'))?.body, '')
  assert.equal(noAnchorMerged.requests.find((r) => r.url.endsWith('/one-v2'))?.body, '{"only":"one"}')

  // 3. mergeHttpDocuments preserves parseWarnings from malformed # @auth directives
  const warnBase = parseHttpDocument('### WarnReq\nGET http://api.test/w\n')
  const warnOut = parseHttpDocument('### WarnReq\n# @auth oauth2 {not-json}\nGET http://api.test/w\n')
  assert.ok((warnOut.parseWarnings?.length || 0) > 0)
  const warnMine = structuredClone(warnBase)
  warnMine.requests[0].headers.push({ key: 'X-Local', value: '1', enabled: true })
  const warnMerged = mergeHttpDocuments(warnBase, warnOut, warnMine)
  assert.ok((warnMerged.parseWarnings?.length || 0) > 0)
  assert.ok(warnMerged.parseWarnings!.some((w) => w.includes('oauth2')))
})

interface MinimalMockNode {
  tagName: string
  namespaceURI?: string
  attributes: Record<string, string>
  children: MinimalMockNode[]
  childNodes: MinimalMockNode[]
  style: Record<string, string>
  dataset: Record<string, string>
  className: string
  classList: {
    add: (...names: string[]) => void
    remove: (...names: string[]) => void
    contains: (name: string) => boolean
    toggle: (name: string, force?: boolean) => boolean
  }
  textContent: string
  title: string
  type: string
  value: string
  placeholder: string
  disabled: boolean
  setAttribute: (k: string, v: string) => void
  getAttribute: (k: string) => string | null
  append: (...nodes: (MinimalMockNode | string)[]) => void
  prepend: (...nodes: (MinimalMockNode | string)[]) => void
  addEventListener: (_type: string, _fn: unknown) => void
  readonly childElementCount: number
}

function createMinimalNode(tag: string, ns?: string): MinimalMockNode {
  const attrs: Record<string, string> = {}
  const kids: MinimalMockNode[] = []
  let cls = ''
  let txt = ''
  const syncCls = (next: string) => {
    cls = next.trim()
    attrs['class'] = cls
  }
  const node: MinimalMockNode = {
    tagName: tag.toUpperCase(),
    ...(ns ? { namespaceURI: ns } : {}),
    attributes: attrs,
    children: kids,
    childNodes: kids,
    style: {},
    dataset: {},
    get className() {
      return cls
    },
    set className(v: string) {
      syncCls(v)
    },
    classList: {
      add(...names: string[]) {
        const set = new Set(cls.split(/\s+/).filter(Boolean))
        for (const n of names) if (n) set.add(n)
        syncCls([...set].join(' '))
      },
      remove(...names: string[]) {
        const rem = new Set(names)
        syncCls(cls.split(/\s+/).filter((c) => c && !rem.has(c)).join(' '))
      },
      contains(name: string) {
        return cls.split(/\s+/).includes(name)
      },
      toggle(name: string, force?: boolean) {
        const has = this.contains(name)
        const shouldHave = force !== undefined ? force : !has
        if (shouldHave) this.add(name)
        else this.remove(name)
        return shouldHave
      }
    },
    get textContent(): string {
      if (kids.length === 0) return txt
      return txt + kids.map((k) => k.textContent).join('')
    },
    set textContent(v: string) {
      kids.length = 0
      txt = String(v ?? '')
    },
    title: '',
    type: '',
    value: '',
    placeholder: '',
    disabled: false,
    setAttribute(k: string, v: string) {
      attrs[k] = String(v)
      if (k === 'class') cls = String(v)
    },
    getAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null
    },
    append(...nodes: (MinimalMockNode | string)[]) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          const t = createMinimalNode('#text')
          t.textContent = n
          kids.push(t)
        } else if (n.tagName === '#FRAGMENT') {
          kids.push(...n.children)
          n.children.length = 0
        } else {
          kids.push(n)
        }
      }
    },
    prepend(...nodes: (MinimalMockNode | string)[]) {
      const toAdd: MinimalMockNode[] = []
      for (const n of nodes) {
        if (typeof n === 'string') {
          const t = createMinimalNode('#text')
          t.textContent = n
          toAdd.push(t)
        } else if (n.tagName === '#FRAGMENT') {
          toAdd.push(...n.children)
          n.children.length = 0
        } else {
          toAdd.push(n)
        }
      }
      kids.unshift(...toAdd)
    },
    addEventListener() {
      // no-op for headless structural tests
    },
    get childElementCount() {
      return kids.filter((k) => !k.tagName.startsWith('#')).length
    }
  }
  return node
}

function collectNodes(root: MinimalMockNode, pred: (n: MinimalMockNode) => boolean): MinimalMockNode[] {
  const out: MinimalMockNode[] = []
  const walk = (n: MinimalMockNode) => {
    if (pred(n)) out.push(n)
    for (const c of n.children) walk(c)
  }
  walk(root)
  return out
}

function withMinimalDom<T>(fn: () => T): T {
  const g = globalThis as unknown as { document?: unknown }
  const prevDoc = g.document
  g.document = {
    createElement: (tag: string) => createMinimalNode(tag),
    createElementNS: (ns: string, tag: string) => createMinimalNode(tag, ns),
    createDocumentFragment: () => createMinimalNode('#fragment'),
    createTextNode: (text: string) => {
      const n = createMinimalNode('#text')
      n.textContent = text
      return n
    }
  }
  try {
    return fn()
  } finally {
    if (prevDoc === undefined) delete g.document
    else g.document = prevDoc
  }
}

function makeTestJwt(header: Record<string, unknown>, payload: Record<string, unknown>, sig = 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'): string {
  const b64u = (obj: Record<string, unknown>) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${b64u(header)}.${b64u(payload)}.${sig}`
}

test('v2.0.1 icons.ts: all 88 icons, createBrandMark, createTabLabel, and formatShortcut', () => {
  const allIconNames: IconName[] = [
    'undo', 'redo', 'close', 'chevronRight', 'chevronDown', 'chevronUp', 'check', 'statusOk',
    'statusErr', 'moreHorizontal', 'sparkle', 'sparkles', 'shieldCheck', 'eye', 'eyeOff', 'help',
    'refresh', 'plus', 'arrowUp', 'arrowDown', 'arrowRight', 'arrowLeft', 'arrowLeftRight',
    'search', 'spinner', 'lock', 'alert', 'key', 'shield', 'terminal', 'folder', 'folderOpen',
    'file', 'fileCheck', 'pin', 'filter', 'radio', 'table', 'command', 'certificate', 'download',
    'upload', 'layers', 'copy', 'code', 'play', 'alertTriangle', 'checkCircle', 'xCircle',
    'unlock', 'globe', 'clock', 'server', 'sliders', 'list', 'braces', 'brackets', 'flask',
    'gitCompare', 'gauge', 'bookOpen', 'zap', 'activity', 'cookie', 'webhook', 'proxy', 'send',
    'splitHorizontal', 'splitVertical', 'maximize', 'tree', 'hash', 'compass', 'trash', 'edit',
    'externalLink', 'info', 'bug', 'rocket', 'cpu', 'database', 'wifi', 'plug', 'cloud',
    'graphql', 'grpc', 'mcp', 'http'
  ]
  assert.equal(new Set(allIconNames).size, 88)

  withMinimalDom(() => {
    for (const name of allIconNames) {
      const svg = createIcon(name, 14) as unknown as MinimalMockNode
      assert.equal(svg.tagName, 'SVG', `Icon ${name} must return <svg>`)
      assert.equal(svg.getAttribute('viewBox'), '0 0 16 16')
      assert.equal(svg.getAttribute('aria-hidden'), 'true')
      assert.ok(svg.children.length > 0, `Icon ${name} must have >=1 <path>`)
      assert.equal(svg.classList.contains('as-spin'), name === 'spinner')
    }

    const brand = createBrandMark(24) as unknown as MinimalMockNode
    assert.equal(brand.tagName, 'SVG')
    assert.equal(brand.getAttribute('viewBox'), '0 0 32 32')
    assert.equal(brand.getAttribute('width'), '24')
    assert.equal(brand.classList.contains('as-brand-mark'), true)
    assert.ok(brand.children.length >= 5)

    const tabFrag = createTabLabel('code', 'Body', 3) as unknown as MinimalMockNode
    assert.equal(tabFrag.children.length, 3)
    assert.equal(tabFrag.children[1].textContent, 'Body')
    assert.equal(tabFrag.children[2].textContent, '3')
  })

  // formatShortcut adapts cleanly to non-Mac vs Mac platform strings
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'Win32', userAgent: 'Windows' }
    })
    assert.equal(formatShortcut('Mod+K'), 'Ctrl+K')
    assert.equal(formatShortcut('Mod+Shift+Enter'), 'Ctrl+Shift+Enter')
    assert.equal(formatShortcut('Mod+?'), 'Ctrl+?')

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'MacIntel', userAgent: 'Macintosh' }
    })
    assert.equal(formatShortcut('Mod+K'), '⌘K')
    assert.equal(formatShortcut('Mod+Shift+Enter'), '⌘⇧↵')
  } finally {
    if (navDesc) Object.defineProperty(globalThis, 'navigator', navDesc)
  }
})

test('v2.0.1 graphics.ts: env tones, HTTP status explainer, telemetry/benchmark/DAG/JWT/empty/protocol visuals', () => {
  // 1. classifyEnvTone
  assert.equal(classifyEnvTone('prod'), 'prod')
  assert.equal(classifyEnvTone('us-production'), 'prod')
  assert.equal(classifyEnvTone('api.live'), 'prod')
  assert.equal(classifyEnvTone('staging'), 'staging')
  assert.equal(classifyEnvTone('preprod-eu'), 'staging')
  assert.equal(classifyEnvTone('uat'), 'staging')
  assert.equal(classifyEnvTone('dev'), 'dev')
  assert.equal(classifyEnvTone('demo'), 'dev')
  assert.equal(classifyEnvTone('local-sandbox'), 'dev')
  assert.equal(classifyEnvTone('default'), 'default')
  assert.equal(classifyEnvTone(''), 'default')

  // 2. explainHttpStatus across 2xx / 3xx / 4xx / 5xx / 0
  assert.equal(explainHttpStatus(200).severity, '2xx')
  assert.equal(explainHttpStatus(201).title, 'Created')
  assert.equal(explainHttpStatus(302).severity, '3xx')
  assert.equal(explainHttpStatus(401).severity, '4xx')
  assert.equal(explainHttpStatus(401).title, 'Unauthorized')
  assert.equal(explainHttpStatus(429).severity, '4xx')
  assert.equal(explainHttpStatus(500).severity, '5xx')
  assert.equal(explainHttpStatus(503).severity, '5xx')
  assert.equal(explainHttpStatus(0).severity, '5xx')
  assert.equal(explainHttpStatus(299).severity, '2xx')
  assert.equal(explainHttpStatus(399).severity, '3xx')
  assert.equal(explainHttpStatus(499).severity, '4xx')
  assert.equal(explainHttpStatus(599).severity, '5xx')

  withMinimalDom(() => {
    const dot = createEnvDot('production') as unknown as MinimalMockNode
    assert.equal(dot.classList.contains('env-dot-prod'), true)

    // 3. Timing mini bar
    const mini = createTimingMiniBar({
      dnsMs: 5,
      tcpMs: 10,
      tlsMs: 15,
      ttfbMs: 50,
      downloadMs: 8,
      totalMs: 88
    }) as unknown as MinimalMockNode
    assert.equal(mini.tagName, 'SVG')
    assert.equal(mini.getAttribute('viewBox'), '0 0 48 10')
    assert.ok(collectNodes(mini, (n) => n.tagName === 'RECT').length >= 6)

    // 4. TLS validity timeline bar (healthy + expired)
    const tlsOk = createTlsTimelineBar({
      subject: 'CN=api.example.com',
      issuer: 'CN=Demo CA',
      validFrom: '2026-01-01T00:00:00Z',
      validTo: '2027-01-01T00:00:00Z',
      daysRemaining: 120,
      protocol: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
      sans: ['DNS:api.example.com'],
      authorized: true
    }) as unknown as MinimalMockNode
    assert.ok(tlsOk.textContent.includes('120d left'))
    assert.ok(tlsOk.textContent.includes('TLSv1.3'))

    const tlsExp = createTlsTimelineBar({
      subject: 'CN=expired.test',
      issuer: 'CN=CA',
      validTo: '2024-01-01T00:00:00Z',
      daysRemaining: -14,
      protocol: 'TLSv1.2',
      cipher: 'AES',
      sans: [],
      authorized: false
    }) as unknown as MinimalMockNode
    assert.ok(tlsExp.textContent.includes('Expired 14d ago'))
    assert.ok(tlsExp.textContent.includes('Unverified'))

    // 5. Benchmark visuals w/ baseline delta
    const baseBench = {
      url: 'https://api.test/orders',
      method: 'GET',
      totalRequests: 20,
      concurrency: 4,
      okCount: 20,
      errorCount: 0,
      durationMs: 400,
      rps: 50,
      minMs: 10,
      avgMs: 25,
      p50Ms: 20,
      p95Ms: 40,
      p99Ms: 50,
      maxMs: 60,
      statusCounts: { '200': 20 },
      histogram: [
        { bucketLabel: '10-30ms', minMs: 10, maxMs: 30, count: 14 },
        { bucketLabel: '30-60ms', minMs: 30, maxMs: 60, count: 6 }
      ]
    }
    const curBench = {
      ...baseBench,
      rps: 80,
      p50Ms: 12,
      p95Ms: 24,
      statusCounts: { '200': 19, '500': 1 }
    }
    const benchEl = createBenchmarkVisuals(curBench, baseBench) as unknown as MinimalMockNode
    assert.equal(
      collectNodes(benchEl, (n) => n.tagName === 'SVG' && n.classList.contains('bench-chart-svg')).length,
      2
    )
    assert.ok(benchEl.textContent.includes('faster'))
    assert.ok(benchEl.textContent.includes('higher'))
    assert.ok(benchEl.textContent.includes('2xx: 19'))
    assert.ok(benchEl.textContent.includes('5xx: 1'))

    // 6. Pass-rate donut + latency spark bar
    const donut = createPassRateDonut(3, 1, 1) as unknown as MinimalMockNode
    assert.equal(donut.tagName, 'SVG')
    assert.ok(donut.textContent.includes('60%'))
    const emptyDonut = createPassRateDonut(0, 0, 0) as unknown as MinimalMockNode
    assert.ok(emptyDonut.textContent.includes('—'))
    const spark = createLatencySparkBar(250, 1000) as unknown as MinimalMockNode
    assert.equal(spark.classList.contains('spark-bar'), true)

    // 7. Dependency DAG SVG + >30-node cap
    const dagNodes = Array.from({ length: 35 }, (_, i) => ({
      id: `req-${i}`,
      index: i,
      name: `Step ${i + 1}`,
      method: i % 2 === 0 ? 'GET' : 'POST',
      status: (i === 0 ? 'pass' : 'pending') as 'pass' | 'pending'
    }))
    const dagEdges = [
      { from: 0, to: 1, vars: ['orderId'] },
      { from: 1, to: 2, vars: ['token', 'traceId'] }
    ]
    const dagEl = createDependencyDagSvg(dagNodes, dagEdges) as unknown as MinimalMockNode
    const dagSvg = collectNodes(dagEl, (n) => n.tagName === 'SVG')[0]
    assert.ok(dagSvg, 'Expected DAG SVG')
    assert.ok(dagEl.textContent.includes('{{orderId}}'))
    assert.ok(dagEl.textContent.includes('Showing first 30 of 35 requests'))

    // 8. JWT Anatomy Card
    const jwtStr = makeTestJwt(
      { alg: 'HS256', typ: 'JWT' },
      { sub: 'ada', iss: 'https://auth.test', exp: Math.floor(Date.now() / 1000) + 1800 }
    )
    const jwtCard = createJwtAnatomyCard(
      {
        header: { alg: 'HS256', typ: 'JWT' },
        payload: { sub: 'ada', iss: 'https://auth.test', exp: Math.floor(Date.now() / 1000) + 1800 },
        signature: 'SflKxwRJSMeKKF2QT4'
      },
      jwtStr
    ) as unknown as MinimalMockNode
    assert.equal(collectNodes(jwtCard, (n) => n.classList.contains('jwt-ribbon')).length, 1)
    assert.ok(jwtCard.textContent.includes('Valid'))
    assert.ok(jwtCard.textContent.includes('ada'))

    // 9. All 6 Empty State Graphics
    const emptyKinds: EmptyGraphicKind[] = ['workspace', 'response', 'history', 'streams', 'proxy', 'schema']
    for (const kind of emptyKinds) {
      const el = createEmptyStateGraphic(kind, {
        title: `Empty ${kind}`,
        subtitle: `Subtitle for ${kind}`,
        actions: [{ label: 'Action', primary: true, onClick: () => {} }]
      }) as unknown as MinimalMockNode
      assert.equal(collectNodes(el, (n) => n.tagName === 'SVG' && n.classList.contains('empty-svg')).length, 1)
      assert.ok(el.textContent.includes(`Empty ${kind}`))
    }

    // 10. All 6 Protocol Flow Diagrams
    const protoKinds: ProtocolDiagramKind[] = ['http-auth', 'graphql', 'grpc', 'mcp', 'proxy', 'security']
    for (const kind of protoKinds) {
      const svg = createProtocolFlowDiagram(kind) as unknown as MinimalMockNode
      assert.equal(svg.tagName, 'SVG')
      assert.equal(svg.classList.contains('protocol-flow-svg'), true)
      assert.ok(svg.children.length >= 3, `Protocol diagram ${kind} must render nodes`)
    }
  })
})

test('v2.0.1 response-preview.ts: detectJwtInResponse and renderInteractiveJsonTree safe CSS swatch guard', () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600
  const validJwt = makeTestJwt({ alg: 'HS256', typ: 'JWT' }, { sub: 'usr_1', exp: futureExp })

  // 1. Detects JWT in Authorization header
  const fromHdr = detectJwtInResponse('{"ok":true}', { Authorization: `Bearer ${validJwt}` })
  assert.ok(fromHdr)
  assert.equal(fromHdr!.source, 'header:Authorization')
  assert.equal(fromHdr!.decoded.alg, 'HS256')
  assert.equal(fromHdr!.decoded.expired, false)

  // 2. Detects JWT in nested JSON body
  const fromNested = detectJwtInResponse(JSON.stringify({ data: { session: { access_token: validJwt } } }))
  assert.ok(fromNested)
  assert.equal(fromNested!.source, '$.data.session.access_token')
  assert.equal(fromNested!.token, validJwt)

  // 3. Rejects malformed / non-JWT base64 strings and stays safe on huge/non-JSON payloads
  assert.equal(detectJwtInResponse('not.a.jwt'), null)
  const fakeNoAlg = makeTestJwt({ foo: 'bar' }, { sub: 'x' })
  assert.equal(detectJwtInResponse(JSON.stringify({ token: fakeNoAlg })), null)
  assert.equal(detectJwtInResponse('<html><body>plain html</body></html>'), null)
  assert.equal(detectJwtInResponse('{"big":"' + 'a'.repeat(520_000) + '"}'), null)

  // 4. renderInteractiveJsonTree: renders valid swatches, rejects CSS injection strings, handles invalid JSON
  withMinimalDom(() => {
    const sample = JSON.stringify({
      goodHex: '#2563eb',
      goodRgb: 'rgb(20, 120, 220)',
      goodHsl: 'hsl(210, 80%, 50%)',
      evilCss: '#2563eb; background-image: url(https://evil.test/x)',
      evilExpr: 'expression(alert(1))',
      ts: '2026-06-01T12:00:00Z',
      link: 'https://api.example.com/v1/orders'
    })
    const tree = renderInteractiveJsonTree(sample, {
      onCopyPath: () => {},
      onAddCapture: () => {},
      onAddAssert: () => {},
      onOpenUrl: () => {}
    }) as unknown as MinimalMockNode

    const swatches = collectNodes(tree, (n) => n.classList.contains('jt-swatch'))
    assert.equal(swatches.length, 3, 'Only the 3 strict hex/rgb/hsl colors should render swatches')
    assert.deepEqual(
      swatches.map((s) => s.style.backgroundColor),
      ['#2563eb', 'rgb(20, 120, 220)', 'hsl(210, 80%, 50%)']
    )
    assert.equal(collectNodes(tree, (n) => n.classList.contains('jt-meta-pill')).length, 1)
    assert.equal(collectNodes(tree, (n) => n.classList.contains('jt-url-btn')).length, 1)

    const badTree = renderInteractiveJsonTree('{invalid json') as unknown as MinimalMockNode
    assert.ok(badTree.textContent.includes('not valid JSON'))
  })
})
