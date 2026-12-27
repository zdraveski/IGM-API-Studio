import { assert, mockEditorHost, test } from 'orca/testing'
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
