import { assert, mockEditorHost, test } from 'orca/testing'
import { filterHistoryEntries } from '../panel/views/history-view'
import { createCommandPalette } from '../shared/command-palette'
import { tryFormatJson } from '../shared/diff'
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
import { openStudioGuideModal } from '../shared/guide-modal'
import {
  applyPathParams,
  createEmptyRequest,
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
import { suggestVarName } from '../shared/json-highlight'
import {
  createResponseSearchBar,
  detectJwtInResponse,
  renderInteractiveJsonTree,
  renderSortableDataTable
} from '../shared/response-preview'
import { mountStudioStyles, showToast } from '../shared/styles'
import {
  copyWithFeedback,
  createPopupMenu,
  methodBadgeClass,
  renderDiffView,
  renderHttpStatusBadgeWithExplainer,
  truncateCodePoints,
  wireDeclarativeDialogClose,
  wireDialogLightDismissFallback
} from '../shared/ui-components'
import {
  buildCaptureRuleFromJsonPath,
  buildExpectRuleFromJsonLeaf,
  buildGetRequestFromUrl,
  startHttpEditorSession
} from './sync'
import { openEnvMatrixDialog } from './views/env-matrix'
import { openRunnerModal } from './views/runner-modal'
import { renderSentWireSection, renderTimingPopoverTrigger, renderTimingTab } from './views/telemetry-view'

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
  id: string
  name: string
  content: string
  attributes: Record<string, string>
  children: MinimalMockNode[]
  childNodes: MinimalMockNode[]
  parentNode: MinimalMockNode | null
  isConnected: boolean
  open: boolean
  hidden: boolean
  returnValue: string
  tabIndex: number
  scrollTop: number
  offsetHeight: number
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
  autofocus: boolean
  setAttribute: (k: string, v: string) => void
  getAttribute: (k: string) => string | null
  removeAttribute: (k: string) => void
  append: (...nodes: (MinimalMockNode | string)[]) => void
  prepend: (...nodes: (MinimalMockNode | string)[]) => void
  moveBefore?: (node: MinimalMockNode, before: MinimalMockNode | null) => void
  contains: (other: MinimalMockNode | null) => boolean
  remove: () => void
  cloneNode: (deep?: boolean) => MinimalMockNode
  addEventListener: (type: string, fn: (ev: unknown) => void) => void
  removeEventListener: (type: string, fn: (ev: unknown) => void) => void
  dispatchEvent: (ev: { type: string; [k: string]: unknown }) => boolean
  click: () => void
  focus: () => void
  select: () => void
  scrollIntoView: () => void
  getBoundingClientRect: () => {
    left: number
    right: number
    top: number
    bottom: number
    width: number
    height: number
  }
  showModal: () => void
  close: (rv?: string) => void
  querySelector: (sel: string) => MinimalMockNode | null
  querySelectorAll: (sel: string) => MinimalMockNode[]
  readonly childElementCount: number
}

function matchesSimpleSelector(n: MinimalMockNode, sel: string): boolean {
  const s = sel.trim()
  if (!s || n.tagName.startsWith('#')) return false
  let rest = s
  const attrChecks: Array<{ name: string; val?: string }> = []
  rest = rest.replace(/\[([^\]=]+)(?:="([^"]*)")?\]/g, (_m, k: string, v?: string) => {
    attrChecks.push({ name: k, ...(v !== undefined ? { val: v } : {}) })
    return ''
  })
  const parts = rest.split('.').filter((p, idx) => idx === 0 || p.length > 0)
  const tagPart = rest.startsWith('.') ? '' : parts[0] || ''
  const clsParts = rest.startsWith('.') ? parts.filter(Boolean) : parts.slice(1)
  if (tagPart && n.tagName !== tagPart.toUpperCase()) return false
  for (const c of clsParts) {
    if (!n.classList.contains(c)) return false
  }
  for (const ac of attrChecks) {
    if (ac.name === 'open') {
      if (!n.open) return false
    } else if (ac.name === 'type') {
      const actual = n.type || n.getAttribute('type') || ''
      if (ac.val !== undefined && actual !== ac.val) return false
    } else if (ac.name === 'name') {
      const actual = n.name || n.getAttribute('name') || ''
      if (ac.val !== undefined && actual !== ac.val) return false
    } else {
      const actual = n.getAttribute(ac.name)
      if (actual === null) return false
      if (ac.val !== undefined && actual !== ac.val) return false
    }
  }
  return true
}

function createMinimalNode(
  tag: string,
  ns?: string,
  connectedRoots?: Set<MinimalMockNode>
): MinimalMockNode {
  const attrs: Record<string, string> = {}
  const kids: MinimalMockNode[] = []
  const listeners = new Map<string, Set<(ev: unknown) => void>>()
  let cls = ''
  let txt = ''
  const syncCls = (next: string) => {
    cls = next.trim().replace(/\s+/g, ' ')
    attrs['class'] = cls
  }
  const node: MinimalMockNode = {
    tagName: tag.toUpperCase(),
    ...(ns ? { namespaceURI: ns } : {}),
    id: '',
    name: '',
    content: '',
    attributes: attrs,
    children: kids,
    childNodes: kids,
    parentNode: null,
    get isConnected() {
      if (!connectedRoots) return false
      let cur: MinimalMockNode | null = node
      while (cur) {
        if (connectedRoots.has(cur)) return true
        cur = cur.parentNode
      }
      return false
    },
    open: false,
    hidden: false,
    returnValue: '',
    tabIndex: 0,
    scrollTop: 0,
    offsetHeight: 140,
    style: {},
    dataset: new Proxy<Record<string, string>>(
      {},
      {
        get(target, prop) {
          if (typeof prop !== 'string') return undefined
          const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`
          return Object.prototype.hasOwnProperty.call(attrs, attrKey) ? attrs[attrKey] : target[prop]
        },
        set(target, prop, value) {
          if (typeof prop === 'string') {
            const strVal = String(value)
            target[prop] = strVal
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`
            attrs[attrKey] = strVal
          }
          return true
        }
      }
    ),
    get className() {
      return cls
    },
    set className(v: string) {
      syncCls(String(v ?? ''))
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
      for (const k of kids) k.parentNode = null
      kids.length = 0
      txt = String(v ?? '')
    },
    title: '',
    type: '',
    value: '',
    placeholder: '',
    disabled: false,
    autofocus: false,
    setAttribute(k: string, v: string) {
      attrs[k] = String(v)
      if (k === 'class') cls = String(v)
      if (k === 'id') node.id = String(v)
      if (k === 'type') node.type = String(v)
      if (k === 'name') node.name = String(v)
    },
    getAttribute(k: string) {
      if (k === 'type' && node.type) return node.type
      if (k === 'id' && node.id) return node.id
      if (k === 'name' && node.name) return node.name
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null
    },
    removeAttribute(k: string) {
      delete attrs[k]
    },
    append(...nodes: (MinimalMockNode | string)[]) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          const t = createMinimalNode('#text', undefined, connectedRoots)
          t.textContent = n
          t.parentNode = node
          kids.push(t)
        } else if (n.tagName === '#FRAGMENT') {
          for (const child of n.children) {
            child.parentNode = node
            kids.push(child)
          }
          n.children.length = 0
        } else {
          if (n.parentNode) n.remove()
          n.parentNode = node
          kids.push(n)
        }
      }
    },
    prepend(...nodes: (MinimalMockNode | string)[]) {
      const toAdd: MinimalMockNode[] = []
      for (const n of nodes) {
        if (typeof n === 'string') {
          const t = createMinimalNode('#text', undefined, connectedRoots)
          t.textContent = n
          t.parentNode = node
          toAdd.push(t)
        } else if (n.tagName === '#FRAGMENT') {
          for (const child of n.children) {
            child.parentNode = node
            toAdd.push(child)
          }
          n.children.length = 0
        } else {
          if (n.parentNode) n.remove()
          n.parentNode = node
          toAdd.push(n)
        }
      }
      kids.unshift(...toAdd)
    },
    contains(other: MinimalMockNode | null) {
      let cur = other
      while (cur) {
        if (cur === node) return true
        cur = cur.parentNode
      }
      return false
    },
    remove() {
      if (!node.parentNode) return
      const arr = node.parentNode.children
      const idx = arr.indexOf(node)
      if (idx >= 0) arr.splice(idx, 1)
      node.parentNode = null
    },
    cloneNode(deep = false) {
      const copy = createMinimalNode(
        node.tagName.toLowerCase(),
        node.namespaceURI,
        connectedRoots
      )
      copy.className = node.className
      copy.title = node.title
      copy.type = node.type
      copy.value = node.value
      for (const [k, v] of Object.entries(attrs)) copy.setAttribute(k, v)
      if (kids.length === 0) copy.textContent = txt
      else if (deep) {
        for (const c of kids) copy.append(c.cloneNode(true))
      }
      return copy
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(ev: { type: string; [k: string]: unknown }) {
      const set = listeners.get(ev.type)
      if (!set) return true
      for (const fn of Array.from(set)) {
        fn({
          target: node,
          preventDefault() {},
          stopPropagation() {},
          ...ev
        })
      }
      return true
    },
    click() {
      if (node.disabled) return
      node.dispatchEvent({ type: 'click' })
    },
    focus() {},
    select() {},
    scrollIntoView() {},
    getBoundingClientRect() {
      return { left: 20, right: 120, top: 20, bottom: 48, width: 100, height: 28 }
    },
    showModal() {
      node.open = true
    },
    close(rv?: string) {
      if (rv !== undefined) node.returnValue = rv
      if (!node.open) return
      node.open = false
      node.dispatchEvent({ type: 'close' })
    },
    querySelector(sel: string) {
      const hits = node.querySelectorAll(sel)
      return hits[0] || null
    },
    querySelectorAll(sel: string) {
      const out: MinimalMockNode[] = []
      const walk = (cur: MinimalMockNode) => {
        for (const c of cur.children) {
          if (matchesSimpleSelector(c, sel)) out.push(c)
          walk(c)
        }
      }
      walk(node)
      return out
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

interface MinimalDomEnv {
  head: MinimalMockNode
  body: MinimalMockNode
  docListeners: Map<string, Set<(ev: unknown) => void>>
  winListeners: Map<string, Set<{ fn: (ev: unknown) => void; once: boolean }>>
  dispatchDocEvent: (ev: { type: string; [k: string]: unknown }) => void
  dispatchWinEvent: (ev: { type: string; [k: string]: unknown }) => void
  flushTimers: () => void
  pendingTimerCount: () => number
  copiedTexts: string[]
}

function withMinimalDom<T>(fn: (env: MinimalDomEnv) => T): T {
  const g = globalThis as unknown as {
    document?: unknown
    window?: unknown
    HTMLElement?: unknown
    SVGSVGElement?: unknown
    navigator?: unknown
  }
  const prevDoc = g.document
  const prevWin = g.window
  const prevHtmlEl = g.HTMLElement
  const prevSvgEl = g.SVGSVGElement
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  const connectedRoots = new Set<MinimalMockNode>()
  const head = createMinimalNode('head', undefined, connectedRoots)
  const body = createMinimalNode('body', undefined, connectedRoots)
  connectedRoots.add(head)
  connectedRoots.add(body)

  const docListeners = new Map<string, Set<(ev: unknown) => void>>()
  const winListeners = new Map<string, Set<{ fn: (ev: unknown) => void; once: boolean }>>()
  const timers = new Map<number, () => void>()
  let nextTimerId = 1
  const copiedTexts: string[] = []

  class MockHTMLElement {}
  class MockSVGSVGElement {}

  const createTagged = (tag: string, ns?: string) => {
    const n = createMinimalNode(tag, ns, connectedRoots)
    if (ns === 'http://www.w3.org/2000/svg' && tag.toLowerCase() === 'svg') {
      Object.setPrototypeOf(n, MockSVGSVGElement.prototype)
    }
    return n
  }

  g.HTMLElement = MockHTMLElement
  g.SVGSVGElement = MockSVGSVGElement
  g.document = {
    title: '',
    head,
    body,
    activeElement: null,
    createElement: (tag: string) => createTagged(tag),
    createElementNS: (ns: string, tag: string) => createTagged(tag, ns),
    createDocumentFragment: () => createMinimalNode('#fragment', undefined, connectedRoots),
    createTextNode: (text: string) => {
      const n = createMinimalNode('#text', undefined, connectedRoots)
      n.textContent = text
      return n
    },
    querySelector: (sel: string) => head.querySelector(sel) || body.querySelector(sel),
    querySelectorAll: (sel: string) => [...head.querySelectorAll(sel), ...body.querySelectorAll(sel)],
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      docListeners.get(type)?.delete(fn)
    }
  }
  g.window = {
    innerWidth: 1200,
    innerHeight: 800,
    setTimeout(cb: () => void) {
      const id = nextTimerId++
      timers.set(id, cb)
      return id
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
    addEventListener(type: string, fn: (ev: unknown) => void, opts?: { once?: boolean } | boolean) {
      let set = winListeners.get(type)
      if (!set) {
        set = new Set()
        winListeners.set(type, set)
      }
      const once = typeof opts === 'object' && opts !== null ? Boolean(opts.once) : false
      set.add({ fn, once })
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      const set = winListeners.get(type)
      if (!set) return
      for (const item of Array.from(set)) {
        if (item.fn === fn) set.delete(item)
      }
    }
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      platform: 'Win32',
      userAgent: 'Windows',
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text)
        }
      }
    }
  })

  const env: MinimalDomEnv = {
    head,
    body,
    docListeners,
    winListeners,
    dispatchDocEvent(ev) {
      const set = docListeners.get(ev.type)
      if (!set) return
      for (const listener of Array.from(set)) {
        listener({ preventDefault() {}, stopPropagation() {}, ...ev })
      }
    },
    dispatchWinEvent(ev) {
      const set = winListeners.get(ev.type)
      if (!set) return
      for (const item of Array.from(set)) {
        if (item.once) set.delete(item)
        item.fn({ preventDefault() {}, stopPropagation() {}, ...ev })
      }
    },
    flushTimers() {
      const entries = Array.from(timers.entries())
      timers.clear()
      for (const [, cb] of entries) cb()
    },
    pendingTimerCount: () => timers.size,
    copiedTexts
  }

  const restore = () => {
    if (prevDoc === undefined) delete g.document
    else g.document = prevDoc
    if (prevWin === undefined) delete g.window
    else g.window = prevWin
    if (prevHtmlEl === undefined) delete g.HTMLElement
    else g.HTMLElement = prevHtmlEl
    if (prevSvgEl === undefined) delete g.SVGSVGElement
    else g.SVGSVGElement = prevSvgEl
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    else delete g.navigator
  }

  try {
    const res = fn(env)
    if (res && typeof (res as unknown as Promise<unknown>).then === 'function') {
      return (res as unknown as Promise<unknown>).finally(restore) as unknown as T
    }
    restore()
    return res
  } catch (err) {
    restore()
    throw err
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

test('v2.0.1 Round 1 regressions: graphics.ts guards out-of-range JWT exp, NaN/Infinity SVG attrs, cyclic DAGs, and narrow CSS guard', () => {
  withMinimalDom((env) => {
    // 1. Out-of-range JWT exp and NaN expiresInSec must never throw or render "NaNd"
    const hugeExpCard = createJwtAnatomyCard({
      header: { alg: 'HS256', typ: 'JWT' },
      payload: { sub: 'micro', exp: 1_700_000_000_000_000 }
    }) as unknown as MinimalMockNode
    assert.ok(hugeExpCard.textContent.includes('micro'))
    assert.ok(!hugeExpCard.textContent.includes('NaN'))

    const nanExpCard = createJwtAnatomyCard({
      header: { alg: 'RS256' },
      payload: { sub: 'bad-exp' },
      expiresInSec: Number.NaN
    }) as unknown as MinimalMockNode
    assert.ok(nanExpCard.textContent.includes('No exp claim'))
    assert.ok(!nanExpCard.textContent.includes('NaN'))

    // 2. Non-finite inputs must never emit "NaN" or "Infinity" in SVG attributes
    const assertNoNaNAttrs = (root: MinimalMockNode, label: string) => {
      for (const n of collectNodes(root, () => true)) {
        for (const [k, v] of Object.entries(n.attributes)) {
          assert.ok(!String(v).includes('NaN'), `${label}: ${n.tagName}.${k}="${v}"`)
          assert.ok(!String(v).includes('Infinity'), `${label}: ${n.tagName}.${k}="${v}"`)
        }
      }
      assert.ok(!root.textContent.includes('NaN'), `${label}: text contained NaN`)
    }

    const badTiming = createTimingMiniBar({
      dnsMs: Number.POSITIVE_INFINITY,
      tcpMs: Number.NaN,
      tlsMs: -5,
      ttfbMs: 25,
      downloadMs: Number.POSITIVE_INFINITY,
      totalMs: Number.POSITIVE_INFINITY
    }) as unknown as MinimalMockNode
    assertNoNaNAttrs(badTiming, 'createTimingMiniBar')

    const badBench = createBenchmarkVisuals({
      url: 'https://api.test',
      method: 'GET',
      totalRequests: 10,
      concurrency: 2,
      okCount: 8,
      errorCount: 2,
      durationMs: 100,
      rps: Number.NaN,
      minMs: Number.NaN,
      avgMs: Number.POSITIVE_INFINITY,
      p50Ms: Number.NaN,
      p95Ms: Number.POSITIVE_INFINITY,
      p99Ms: Number.NaN,
      maxMs: Number.POSITIVE_INFINITY,
      statusCounts: { '200': 8, '500': Number.NaN },
      latenciesMs: [10, Number.NaN, 25, Number.POSITIVE_INFINITY, 40],
      histogram: [
        { bucketLabel: 'bad', minMs: Number.NaN, maxMs: Number.POSITIVE_INFINITY, count: Number.NaN }
      ]
    }) as unknown as MinimalMockNode
    assertNoNaNAttrs(badBench, 'createBenchmarkVisuals')

    const infDonut = createPassRateDonut(Number.POSITIVE_INFINITY, 0, 0) as unknown as MinimalMockNode
    assertNoNaNAttrs(infDonut, 'createPassRateDonut(Inf)')
    assert.ok(infDonut.textContent.includes('—'))

    const nanDonut = createPassRateDonut(5, Number.NaN, 0) as unknown as MinimalMockNode
    assertNoNaNAttrs(nanDonut, 'createPassRateDonut(5, NaN)')
    assert.ok(nanDonut.textContent.includes('100%'))

    const skippedDonut = createPassRateDonut(1, 0, 499) as unknown as MinimalMockNode
    assertNoNaNAttrs(skippedDonut, 'createPassRateDonut(skipped)')
    assert.ok(skippedDonut.textContent.includes('0%'))

    // 3. Cyclic 10-node DAG places node 0 at padX=14 with zero empty leading columns
    const cycleNodes = Array.from({ length: 10 }, (_, i) => ({
      id: `c-${i}`,
      index: i,
      name: `Node ${i}`,
      method: 'GET',
      status: 'pass' as const
    }))
    const cycleEdges = Array.from({ length: 10 }, (_, i) => ({
      from: i,
      to: (i + 1) % 10,
      vars: [`v${i}`]
    }))
    const cycleDag = createDependencyDagSvg(cycleNodes, cycleEdges) as unknown as MinimalMockNode
    const rects = collectNodes(
      cycleDag,
      (n) => n.tagName === 'RECT' && n.getAttribute('width') === '148'
    )
    assert.equal(rects.length, 10)
    const minX = Math.min(...rects.map((r) => Number(r.getAttribute('x'))))
    assert.equal(minX, 14, 'Cyclic DAG must start at padX=14 without empty left columns')

    // 4. Narrow <780px guard wraps vertical & focus-res split layout presets
    mountStudioStyles('Test Styles')
    const styleNode = env.head.querySelector('style')!
    const cssText = styleNode.textContent
    const guardIdx = cssText.indexOf('@container ed-root (inline-size >= 780px)')
    assert.ok(guardIdx >= 0, 'Split presets must be wrapped in @container ed-root (inline-size >= 780px)')
    const afterGuard = cssText.slice(guardIdx)
    assert.ok(afterGuard.includes('.ed-split.layout-vertical'))
    assert.ok(afterGuard.includes('.ed-split.layout-focus-res'))
  })
})

test('v2.0.1 Round 1 regressions: response-preview.ts priority JWT, suggestVarName, deep/large JSON tree filter & URL guard', () => {
  // 1. suggestVarName cleanly handles bracket-quoted keys without mangled underscores
  assert.equal(suggestVarName('$["a.b"]'), 'a_b')
  assert.equal(suggestVarName('$["user-id"]'), 'user_id')
  assert.equal(suggestVarName('$["a\'b"]'), 'a_b')
  assert.equal(suggestVarName('$["a.b"]', 'a.b'), 'a_b')
  assert.equal(suggestVarName('$.items[0]', '[0]'), 'items')
  assert.equal(suggestVarName('$["123"]'), 'v_123')

  // 2. detectJwtInResponse prioritizes auth keys over earlier non-auth JWTs
  const futureExp = Math.floor(Date.now() / 1000) + 3600
  const traceJwt = makeTestJwt({ alg: 'HS256', typ: 'JWT' }, { sub: 'trace', exp: futureExp })
  const authJwt = makeTestJwt({ alg: 'HS256', typ: 'JWT' }, { sub: 'auth-user', exp: futureExp })
  const prioHit = detectJwtInResponse(
    JSON.stringify({ meta: { trace_jwt: traceJwt }, data: { access_token: authJwt } })
  )
  assert.ok(prioHit)
  assert.equal(prioHit!.source, '$.data.access_token')
  assert.equal(prioHit!.token, authJwt)

  const fallbackOnly = detectJwtInResponse(JSON.stringify({ meta: { trace_jwt: traceJwt } }))
  assert.ok(fallbackOnly)
  assert.equal(fallbackOnly!.source, '$.meta.trace_jwt')

  withMinimalDom((env) => {
    // 3. Filter finds matches past node 2,500 on a 1,000-object (~6,000-node) array
    const items = Array.from({ length: 1000 }, (_, i) => ({
      id: i,
      name: `item-${i}`,
      status: i === 999 ? 'NEEDLE_999' : 'active',
      a: 1,
      b: 2
    }))
    const bigTree = renderInteractiveJsonTree(JSON.stringify(items)) as unknown as MinimalMockNode
    const filterInp = bigTree.querySelector('input[type="search"]')!
    assert.ok(filterInp)
    filterInp.value = 'NEEDLE_999'
    filterInp.dispatchEvent({ type: 'input' })
    env.flushTimers()
    assert.ok(bigTree.textContent.includes('NEEDLE_999'), 'Filter must find matches beyond 2,500 nodes')
    assert.ok(!bigTree.textContent.includes('No JSON nodes matching'))

    // 4. Deep 1,800-level JSON renders and filters rapidly with depth cap note (no freeze / overflow)
    let deepObj: Record<string, unknown> = { leaf: 'DEEP_HIT' }
    for (let d = 0; d < 1800; d++) deepObj = { n: deepObj }
    const deepJson = JSON.stringify(deepObj)
    const t0 = performance.now()
    const deepTree = renderInteractiveJsonTree(deepJson) as unknown as MinimalMockNode
    const deepFilter = deepTree.querySelector('input[type="search"]')!
    deepFilter.value = 'DEEP_HIT'
    deepFilter.dispatchEvent({ type: 'input' })
    env.flushTimers()
    const deepElapsed = performance.now() - t0
    assert.ok(deepElapsed < 500, `Deep JSON tree filter took ${deepElapsed.toFixed(1)}ms`)
    assert.ok(deepTree.textContent.includes('Max depth reached (64)'))

    // 5. Control-character URLs are rejected from becoming clickable URL buttons
    const evilUrlTree = renderInteractiveJsonTree(
      JSON.stringify({
        okUrl: 'https://api.example.com/v1/ok',
        badUrl: 'https://evil.test/\u0000\u0007\u001b[31m'
      }),
      { onOpenUrl: () => {} }
    ) as unknown as MinimalMockNode
    const urlBtns = collectNodes(evilUrlTree, (n) => n.classList.contains('jt-url-btn'))
    assert.equal(urlBtns.length, 1, 'Control-char URL must not render as clickable URL button')
    assert.ok(urlBtns[0].textContent.includes('https://api.example.com/v1/ok'))
  })
})

test('v2.0.1 Round 1 regressions: guide-modal single-instance/context, copyWithFeedback, status-explainer cleanup, diff hunks, command-palette, sent-wire', async () => {
  await withMinimalDom(async (env) => {
    // 1. openStudioGuideModal prevents duplicate stacked dialogs and uses context
    openStudioGuideModal({ context: 'http-editor', version: '2.0.1' })
    openStudioGuideModal({ context: 'graphql-editor', version: '2.0.1' })
    const openGuides = env.body.querySelectorAll('dialog.guide-dialog[open]')
    assert.equal(openGuides.length, 1, 'Repeated openStudioGuideModal calls must not stack dialogs')
    assert.equal(openGuides[0].dataset.guideContext, 'graphql-editor')
    assert.ok(openGuides[0].textContent.includes('GraphQL Studio'))
    assert.ok(
      openGuides[0].textContent.includes(
        '239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5'
      )
    )
    openGuides[0].close('done')
    assert.equal(env.body.querySelectorAll('dialog.guide-dialog').length, 0)

    // 2. copyWithFeedback skips detached buttons and restores origNodes unconditionally
    const detachedBtn = document.createElement('button') as unknown as MinimalMockNode
    detachedBtn.textContent = 'Copy'
    await copyWithFeedback(detachedBtn as unknown as HTMLButtonElement, 'secret-val')
    assert.equal(detachedBtn.classList.contains('is-copied'), false)
    assert.equal(env.pendingTimerCount(), 0)

    const liveBtn = document.createElement('button') as unknown as MinimalMockNode
    liveBtn.append(createIcon('copy', 12) as unknown as MinimalMockNode, 'Copy')
    env.body.append(liveBtn)
    await copyWithFeedback(liveBtn as unknown as HTMLButtonElement, 'hello-copy')
    assert.equal(liveBtn.classList.contains('is-copied'), true)
    assert.equal(env.pendingTimerCount(), 1)
    liveBtn.remove()
    env.flushTimers()
    assert.equal(liveBtn.classList.contains('is-copied'), false)
    assert.equal(liveBtn.textContent, 'Copy')

    // 3. renderHttpStatusBadgeWithExplainer fallback path attaches 0 listeners on render & cleans up on Escape/detach
    const initialKeydowns = env.docListeners.get('keydown')?.size ?? 0
    for (let i = 0; i < 5; i++) {
      renderHttpStatusBadgeWithExplainer(502, 'Bad Gateway')
    }
    assert.equal(
      env.docListeners.get('keydown')?.size ?? 0,
      initialKeydowns,
      'Rendering 5 fallback status explainers must leak 0 document keydown listeners'
    )

    const badgeWrap = renderHttpStatusBadgeWithExplainer(
      401,
      'Unauthorized'
    ) as unknown as MinimalMockNode
    env.body.append(badgeWrap)
    const trigger = badgeWrap.querySelector('button')!
    trigger.click()
    assert.equal(env.docListeners.get('keydown')?.size ?? 0, initialKeydowns + 1)
    env.dispatchDocEvent({ type: 'keydown', key: 'Escape' })
    assert.equal(
      env.docListeners.get('keydown')?.size ?? 0,
      initialKeydowns,
      'Escape must remove fallback document keydown listener'
    )

    trigger.click()
    assert.equal(env.docListeners.get('keydown')?.size ?? 0, initialKeydowns + 1)
    badgeWrap.remove()
    env.dispatchDocEvent({ type: 'keydown', key: 'a' })
    assert.equal(env.docListeners.get('keydown')?.size ?? 0, initialKeydowns)

    // 4. renderDiffView hunk bounds cycling & truncation expansion
    const leftLines = Array.from({ length: 12 }, (_, i) => `line-${i}`).join('\n')
    const rightLines = Array.from({ length: 12 }, (_, i) =>
      i === 1 || i === 9 ? `changed-${i}` : `line-${i}`
    ).join('\n')
    const diffEl = renderDiffView({
      leftBody: leftLines,
      rightBody: rightLines,
      maxLines: 5
    }) as unknown as MinimalMockNode
    const prevHunkBtn = diffEl.querySelector('button[aria-label="Previous change"]')!
    const nextHunkBtn = diffEl.querySelector('button[aria-label="Next change"]')!
    assert.ok(prevHunkBtn && nextHunkBtn)
    nextHunkBtn.click()
    assert.ok(diffEl.textContent.includes('1 / 2'))
    assert.equal(diffEl.querySelectorAll('.diff-active-hunk').length, 1)
    nextHunkBtn.click()
    assert.ok(diffEl.textContent.includes('2 / 2'))
    nextHunkBtn.click()
    assert.ok(diffEl.textContent.includes('1 / 2'))
    prevHunkBtn.click()
    assert.ok(diffEl.textContent.includes('2 / 2'))

    // 5. command-palette renders shortcut and env-tone dot
    const palette = createCommandPalette(() => [
      {
        id: 'env-prod',
        group: 'Environments',
        label: 'Switch to prod',
        tone: 'prod',
        shortcut: 'Mod+K',
        run: () => {}
      }
    ])
    palette.open()
    const palDialog = env.body.querySelector('dialog.cmd-palette')!
    assert.ok(palDialog)
    assert.equal(palDialog.querySelectorAll('.env-dot-prod').length, 1)
    const kbd = palDialog.querySelector('kbd.cmd-shortcut')
    assert.ok(kbd && kbd.textContent === 'Ctrl+K')
    palette.close()

    // 6. renderSentWireSection respects authored headers & inherited API key auth
    const wireRes = {
      status: 200,
      statusText: 'OK',
      ok: true,
      headers: {},
      body: '{}',
      bodyTruncated: false,
      sizeBytes: 2,
      contentType: 'application/json',
      timing: { dnsMs: 1, tcpMs: 1, tlsMs: 0, ttfbMs: 5, downloadMs: 1, totalMs: 8 },
      redirects: [],
      assertions: [],
      url: 'https://api.test/graphql',
      method: 'POST',
      timestamp: Date.now(),
      sentWire: {
        method: 'POST',
        url: 'https://api.test/graphql',
        headers: {
          Authorization: 'Bearer [REDACTED]',
          'X-Api-Key': '[REDACTED]',
          'Content-Type': 'application/json'
        },
        bodyPreview: '{}',
        bodyBytes: 20
      }
    }
    const gqlWire = renderSentWireSection(wireRes, {
      headers: [
        { key: 'Authorization', enabled: true },
        { key: 'Content-Type', enabled: true }
      ],
      auth: { type: 'none' }
    }) as unknown as MinimalMockNode
    assert.equal(
      collectNodes(gqlWire, (n) => n.classList.contains('badge') && n.textContent === 'Auth').length,
      0
    )
    assert.equal(
      collectNodes(gqlWire, (n) => n.classList.contains('badge') && n.textContent === 'Body').length,
      0
    )

    const effectiveApiKey = resolveEffectiveAuth(
      { type: 'inherit' },
      { type: 'apikey', in: 'header', key: 'X-Api-Key', value: 'k' }
    )
    const httpWire = renderSentWireSection(wireRes, {
      headers: [],
      auth: effectiveApiKey
    }) as unknown as MinimalMockNode
    assert.equal(
      collectNodes(httpWire, (n) => n.classList.contains('badge') && n.textContent === 'Auth').length,
      2,
      'Both Authorization and inherited X-Api-Key should receive Auth origin pill'
    )
  })
})

test('v2.0.1 Round 1 regressions: editor/sync.ts JSON Tree .http mutation builders sanitize control chars, quotes, newlines & long strings', () => {
  const cap = buildCaptureRuleFromJsonPath('$.data["user-id"]\r\n# injected', 'user-id\n')
  assert.ok(cap)
  assert.equal(cap!.varName, 'user_id')
  assert.ok(!/[\r\n]/.test(cap!.raw))

  const simple = buildExpectRuleFromJsonLeaf('$.status', 'healthy')!
  assert.equal(simple.raw, 'json $.status == healthy')
  const spaced = buildExpectRuleFromJsonLeaf('$.msg', 'hello world')!
  assert.equal(spaced.raw, 'json $.msg == "hello world"')
  assert.equal(spaced.expected, 'hello world')

  for (const unsafeVal of [
    'hello\nworld',
    'a\tb',
    'say "hi"',
    '"admin"',
    "it's ok",
    'ctrl\x00byte',
    'x'.repeat(201)
  ]) {
    const r = buildExpectRuleFromJsonLeaf('$.field', unsafeVal)!
    assert.equal(
      r.operator,
      'exists',
      `Unsafe string ${JSON.stringify(unsafeVal.slice(0, 20))} must fall back to exists`
    )
    assert.equal(r.raw, 'json $.field exists')
  }

  const doc = {
    preamble: [],
    variables: [],
    requests: [
      {
        ...createEmptyRequest(1),
        name: 'Tree Mutations',
        url: 'https://api.example.com/v1/items',
        captures: [cap!],
        expects: [
          simple,
          spaced,
          buildExpectRuleFromJsonLeaf('$.multiline', 'line1\nline2')!,
          buildExpectRuleFromJsonLeaf('$.count', 42)!
        ]
      }
    ]
  }
  const serialized = serializeHttpDocument(doc)
  const reparsed = parseHttpDocument(serialized)
  assert.equal(reparsed.parseWarnings?.length ?? 0, 0)
  assert.equal(reparsed.requests[0].captures?.length, 1)
  assert.equal(reparsed.requests[0].expects.length, 4)
  assert.equal(reparsed.requests[0].expects[1].expected, 'hello world')
  assert.equal(reparsed.requests[0].expects[2].operator, 'exists')

  assert.equal(buildGetRequestFromUrl('https://evil.test/\u0000\u0007\u001b[31m', 2), null)
  assert.equal(buildGetRequestFromUrl('https://evil.test/a\r\nX-Hdr: 1', 2), null)
  assert.equal(buildGetRequestFromUrl('javascript:alert(1)', 2), null)
  assert.equal(buildGetRequestFromUrl('file:///etc/passwd', 2), null)

  const goodReq = buildGetRequestFromUrl('https://api.example.com/v1/orders?status=open', 2)
  assert.ok(goodReq)
  assert.equal(goodReq!.method, 'GET')
  assert.equal(goodReq!.name, '/v1/orders')
  assert.equal(goodReq!.url, 'https://api.example.com/v1/orders?status=open')
})

test('Modern Web Guidance & E2E regressions: sortable table moveBefore/ARIA, IME safety, drag-safe dialog, declarative close, NBSP toast, and missing tlsInfo.sans', () => {
  withMinimalDom((env) => {
    // 1. Sortable Data Table: no aria-sort="none", aria-description, command="--sort", in-place <tr> reuse, role="status"
    const tblWrap = renderSortableDataTable(
      ['id', 'name'],
      [
        ['30', 'Charlie'],
        ['5', 'Alice'],
        ['12', 'Bob']
      ],
      'Orders'
    ) as unknown as MinimalMockNode
    const scrollRegion = tblWrap.querySelector('.table-wrapper')!
    const table = tblWrap.querySelector('table.data-table')!
    const caption = table.querySelector('caption')!
    assert.ok(caption.id && scrollRegion.getAttribute('aria-labelledby') === caption.id)

    const ths = table.querySelectorAll('th')
    assert.equal(ths.length, 2)
    assert.equal(ths[0].getAttribute('aria-sort'), null, 'Unsorted headers must omit aria-sort')
    assert.equal(ths[1].getAttribute('aria-sort'), null)

    const sortBtn0 = ths[0].querySelector('button')!
    assert.equal(sortBtn0.getAttribute('aria-description'), 'Sortable')
    assert.equal(sortBtn0.getAttribute('command'), '--sort')
    assert.equal(sortBtn0.getAttribute('commandfor'), table.id)

    const tbody = table.querySelector('tbody')!
    const initialTrs = [...tbody.children]
    assert.equal(initialTrs.length, 3)

    // 1st click: ascending numeric (5, 12, 30) while keeping exact <tr> DOM instances
    sortBtn0.click()
    assert.equal(ths[0].getAttribute('aria-sort'), 'ascending')
    assert.equal(ths[1].getAttribute('aria-sort'), null)
    assert.deepEqual(
      tbody.children.map((tr) => tr.children[0].textContent),
      ['5', '12', '30']
    )
    assert.ok(
      tbody.children.every((tr) => initialTrs.includes(tr)),
      'Sorting must reorder existing <tr> nodes in place rather than rebuilding tbody'
    )
    const statusRegion = tblWrap.querySelector('[role="status"]')!
    assert.ok(statusRegion.textContent.includes('Sorted by id, ascending'))

    // 2nd click: descending; 3rd click: restored order + aria-sort removed
    sortBtn0.click()
    assert.equal(ths[0].getAttribute('aria-sort'), 'descending')
    assert.deepEqual(
      tbody.children.map((tr) => tr.children[0].textContent),
      ['30', '12', '5']
    )
    sortBtn0.click()
    assert.equal(ths[0].getAttribute('aria-sort'), null)
    assert.deepEqual(
      tbody.children.map((tr) => tr.children[0].textContent),
      ['30', '5', '12']
    )

    // 2. wireDeclarativeDialogClose sets commandfor/command="close" and falls back when commandForElement is absent
    const dlg = document.createElement('dialog') as unknown as MinimalMockNode
    dlg.open = true
    let closedCount = 0
    dlg.close = () => {
      dlg.open = false
      closedCount += 1
    }
    const closeBtn = document.createElement('button') as unknown as MinimalMockNode
    wireDeclarativeDialogClose(
      closeBtn as unknown as HTMLButtonElement,
      dlg as unknown as HTMLDialogElement
    )
    assert.ok(dlg.id)
    assert.equal(closeBtn.getAttribute('commandfor'), dlg.id)
    assert.equal(closeBtn.getAttribute('command'), 'close')
    closeBtn.click()
    assert.equal(closedCount, 1)

    // 3. wireDialogLightDismissFallback ignores inside->outside drag and closes outside->outside click
    const dragDlg = document.createElement('dialog') as unknown as MinimalMockNode
    dragDlg.open = true
    let dragClosed = 0
    dragDlg.close = () => {
      dragDlg.open = false
      dragClosed += 1
    }
    dragDlg.getBoundingClientRect = () => ({
      left: 100,
      right: 300,
      top: 100,
      bottom: 250,
      width: 200,
      height: 150
    })
    wireDialogLightDismissFallback(dragDlg as unknown as HTMLDialogElement)
    // Inside pointerdown -> outside pointerup must NOT close
    dragDlg.dispatchEvent({ type: 'pointerdown', target: dragDlg, clientX: 150, clientY: 150 })
    dragDlg.dispatchEvent({ type: 'pointerup', target: dragDlg, clientX: 20, clientY: 20 })
    assert.equal(dragClosed, 0)
    // Outside pointerdown -> outside pointerup MUST close
    dragDlg.dispatchEvent({ type: 'pointerdown', target: dragDlg, clientX: 20, clientY: 20 })
    dragDlg.dispatchEvent({ type: 'pointerup', target: dragDlg, clientX: 20, clientY: 20 })
    assert.equal(dragClosed, 1)

    // 4. IME composition safety in createResponseSearchBar and createCommandPalette
    let highlights = 0
    const searchBar = createResponseSearchBar(
      () => 'alpha beta alpha',
      () => {
        highlights += 1
      }
    ) as unknown as MinimalMockNode
    const searchInp = searchBar.querySelector('input')!
    searchInp.value = 'alpha'
    searchInp.dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      isComposing: true,
      preventDefault() {}
    })
    searchInp.dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      keyCode: 229,
      preventDefault() {}
    })
    assert.equal(highlights, 0, 'Composing Enter must not trigger search step')
    searchInp.dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault() {}
    })
    assert.equal(highlights, 1)

    let palRan = 0
    const pal = createCommandPalette(() => [
      { id: 'x', group: 'Test', label: 'Run X', run: () => { palRan += 1 } }
    ])
    pal.open()
    const palInp = env.body.querySelector('dialog.cmd-palette')!.querySelector('input')!
    palInp.dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      isComposing: true,
      preventDefault() {}
    })
    assert.equal(palRan, 0)
    assert.equal(pal.isOpen(), true)
    pal.close()

    // 5. showToast toggles trailing NBSP on identical repeated announcements (VoiceOver reliability)
    mountStudioStyles('Toast Test')
    showToast('Copied JSONPath', 'ok')
    const firstToastText = env.body.querySelector('.toast-region')!.querySelector('.toast')!.querySelector('span')!.textContent
    showToast('Copied JSONPath', 'ok')
    const secondToastText = env.body.querySelector('.toast-region')!.querySelector('.toast')!.querySelector('span')!.textContent
    assert.notEqual(firstToastText, secondToastText)
    assert.equal(secondToastText.trim(), firstToastText.trim())

    // 6. renderTimingTab survives partial/legacy tlsInfo missing `sans` array
    const timingEl = renderTimingTab({
      status: 200,
      statusText: 'OK',
      ok: true,
      headers: {},
      body: '{}',
      bodyTruncated: false,
      sizeBytes: 2,
      contentType: 'application/json',
      timing: { dnsMs: 1, tcpMs: 2, tlsMs: 3, ttfbMs: 4, downloadMs: 1, totalMs: 11 },
      redirects: [],
      assertions: [],
      url: 'https://api.test/v1',
      method: 'GET',
      timestamp: Date.now(),
      tlsInfo: {
        protocol: 'TLSv1.3',
        cipher: 'TLS_AES_256_GCM_SHA384',
        subject: 'api.test',
        issuer: 'CA',
        validFrom: new Date(Date.now() - 86400e3).toISOString(),
        validTo: new Date(Date.now() + 86400e3 * 30).toISOString(),
        daysRemaining: 30,
        authorized: true,
        reused: false
      } as unknown as NonNullable<Parameters<typeof renderTimingTab>[0]['tlsInfo']>
    }) as unknown as MinimalMockNode
    assert.ok(timingEl.querySelector('.tls-timeline'))

    // 7. Stage 2 bug-hunt regressions: partial/null shapes, closedby='closerequest', Runner aria-controls
    assert.deepEqual(tryFormatJson(undefined as unknown as string), { formatted: '', isJson: false })
    assert.equal(methodBadgeClass(undefined as unknown as string), 'm-GET')
    assert.equal(truncateCodePoints(undefined as unknown as string, 10), '')
    assert.ok(
      renderTimingPopoverTrigger({
        status: 200,
        statusText: 'OK',
        ok: true
      } as unknown as Parameters<typeof renderTimingPopoverTrigger>[0])
    )
    const filteredBroken = filterHistoryEntries(
      [
        {
          id: 'b1',
          name: 'Broken',
          method: 'GET',
          url: 'https://a.test',
          resolvedUrl: 'https://a.test',
          requestHeaders: {},
          requestBody: '',
          envName: 'dev',
          workspaceName: 'ws',
          response: undefined as unknown as Parameters<typeof renderTimingPopoverTrigger>[0]
        }
      ],
      {
        searchText: '',
        methodFilter: 'ALL',
        statusFilter: 'all',
        latencyFilter: 'all',
        pinnedOnly: false
      }
    )
    assert.equal(filteredBroken.length, 1)
    openRunnerModal({
      doc: { preamble: [], variables: [], requests: [] },
      activeRequestIndex: 0,
      workspaceFiles: undefined as unknown as [],
      envName: 'default',
      runRequest: async () => {
        throw new Error('not invoked')
      }
    })
    const runnerDlg = env.body.querySelector('dialog.wide-dialog')!
    assert.equal(runnerDlg.getAttribute('closedby'), 'closerequest')
    const runnerPanel = runnerDlg.querySelector('[role="tabpanel"]')!
    assert.ok(runnerPanel.id, 'Runner tabpanel must have a stable non-empty id')
    for (const tabBtn of runnerDlg.querySelectorAll('[role="tab"]')) {
      assert.equal(tabBtn.getAttribute('aria-controls'), runnerPanel.id)
    }
    runnerDlg.close()
  })
})

test('Round 2 pony regressions: moveBefore(), native commandfor CommandEvent, per-document CSSStyleSheet WeakMap + reduced-motion cascade, createPopupMenu drag-off, and env-matrix IME Escape', () => {
  withMinimalDom((env) => {
    const g = globalThis as unknown as {
      HTMLButtonElement?: unknown
      CSSStyleSheet?: unknown
      document: Record<string, unknown>
    }
    const prevBtnCtor = g.HTMLButtonElement
    const prevCssSheet = g.CSSStyleSheet

    try {
      // 1. Native Invoker Commands (`commandForElement`) + `moveBefore()` in renderSortableDataTable & wireDeclarativeDialogClose
      class MockHTMLButtonElement {}
      Object.defineProperty(MockHTMLButtonElement.prototype, 'commandForElement', {
        configurable: true,
        writable: true,
        value: null
      })
      g.HTMLButtonElement = MockHTMLButtonElement

      const tblWrap = renderSortableDataTable(
        ['score', 'label'],
        [
          ['20', 'B'],
          ['3', 'A'],
          ['100', 'C']
        ],
        'Scores'
      ) as unknown as MinimalMockNode
      const table = tblWrap.querySelector('table.data-table')!
      const tbody = table.querySelector('tbody')!
      const th0 = table.querySelectorAll('th')[0]
      const sortBtn0 = th0.querySelector('button')!
      let moveBeforeCalls = 0
      tbody.moveBefore = (child: MinimalMockNode, before: MinimalMockNode | null) => {
        moveBeforeCalls += 1
        const idx = tbody.children.indexOf(child)
        if (idx >= 0) tbody.children.splice(idx, 1)
        if (before) {
          const bIdx = tbody.children.indexOf(before)
          if (bIdx >= 0) tbody.children.splice(bIdx, 0, child)
          else tbody.children.push(child)
        } else {
          tbody.children.push(child)
        }
        child.parentNode = tbody
      }

      // Under native invoker support, dispatching CommandEvent `--sort` reorders via moveBefore()
      table.dispatchEvent({ type: 'command', command: '--sort', source: sortBtn0 })
      assert.ok(moveBeforeCalls >= 3, 'Sortable table must use tbody.moveBefore() when supported')
      assert.equal(th0.getAttribute('aria-sort'), 'ascending')
      assert.deepEqual(
        tbody.children.map((tr) => tr.children[0].textContent),
        ['3', '20', '100']
      )

      // wireDeclarativeDialogClose relies on native command="close" without attaching a duplicate JS click closer
      const nativeDlg = document.createElement('dialog') as unknown as MinimalMockNode
      nativeDlg.open = true
      let jsCloseCalls = 0
      nativeDlg.close = () => {
        nativeDlg.open = false
        jsCloseCalls += 1
      }
      const nativeCloseBtn = document.createElement('button') as unknown as MinimalMockNode
      wireDeclarativeDialogClose(
        nativeCloseBtn as unknown as HTMLButtonElement,
        nativeDlg as unknown as HTMLDialogElement
      )
      assert.equal(nativeCloseBtn.getAttribute('command'), 'close')
      assert.equal(nativeCloseBtn.getAttribute('commandfor'), nativeDlg.id)
      nativeCloseBtn.click()
      assert.equal(jsCloseCalls, 0, 'Native commandfor path must not install duplicate click closer')

      // 2. Per-document CSSStyleSheet WeakMap adoption & reduced-motion cascade ordering
      const sheetsCreated: { css: string }[] = []
      class MockCSSStyleSheet {
        css = ''
        replaceSync(text: string) {
          this.css = text
          sheetsCreated.push(this)
        }
      }
      g.CSSStyleSheet = MockCSSStyleSheet
      const doc1 = g.document
      doc1.adoptedStyleSheets = []
      mountStudioStyles('Doc 1')
      mountStudioStyles('Doc 1 Repeat')
      assert.equal((doc1.adoptedStyleSheets as unknown[]).length, 1)
      const doc1Sheet = (doc1.adoptedStyleSheets as { css: string }[])[0]
      assert.ok(
        doc1Sheet.css.lastIndexOf('@media (prefers-reduced-motion: reduce)') >
          doc1Sheet.css.indexOf('dialog::backdrop'),
        'Reduced-motion media query must cascade after dialog::backdrop, .splitter::after, and .tree-row'
      )
      assert.ok(
        doc1Sheet.css.lastIndexOf('@media (prefers-reduced-motion: reduce)') >
          doc1Sheet.css.indexOf('.tree-row {'),
        'Reduced-motion media query must cascade after .tree-row'
      )

      const doc2Head = createMinimalNode('head')
      const doc2Body = createMinimalNode('body')
      const doc2 = {
        ...doc1,
        head: doc2Head,
        body: doc2Body,
        adoptedStyleSheets: [] as unknown[],
        querySelector: (sel: string) => doc2Head.querySelector(sel) || doc2Body.querySelector(sel),
        querySelectorAll: (sel: string) => [...doc2Head.querySelectorAll(sel), ...doc2Body.querySelectorAll(sel)]
      }
      g.document = doc2
      mountStudioStyles('Doc 2')
      assert.equal(doc2.adoptedStyleSheets.length, 1)
      assert.notEqual(
        doc2.adoptedStyleSheets[0],
        doc1Sheet,
        'Each Document must adopt its own CSSStyleSheet instance via WeakMap'
      )

      // Fallback <style data-as-styles="1"> deduplication when CSSStyleSheet is absent
      g.CSSStyleSheet = undefined
      g.document = doc1
      mountStudioStyles('Fallback 1')
      mountStudioStyles('Fallback 2')
      assert.equal(env.head.querySelectorAll('style[data-as-styles="1"]').length, 1)

      // 3. createPopupMenu drag-off recovers pointerPressed so keyboard Enter still focuses first item
      g.HTMLButtonElement = undefined
      const pop = createPopupMenu({
        triggerLabel: 'Actions',
        triggerAriaLabel: 'Actions',
        items: [
          { label: 'First', onSelect: () => undefined },
          { label: 'Second', onSelect: () => undefined }
        ]
      })
      const trigger = pop.trigger as unknown as MinimalMockNode
      const menuEl = pop.menu as unknown as MinimalMockNode
      const firstItemBtn = menuEl.querySelectorAll('button')[0]
      let focusedFirst = 0
      firstItemBtn.focus = () => {
        focusedFirst += 1
      }
      // Press on trigger, drag off, release on window (no click on trigger)
      trigger.dispatchEvent({ type: 'pointerdown' })
      env.dispatchWinEvent({ type: 'pointerup' })
      env.flushTimers()
      assert.equal(
        env.winListeners.get('pointercancel')?.size ?? 0,
        0,
        'pointerup must remove paired window pointercancel listener to avoid leaks'
      )
      // Subsequent keyboard Enter click (detail === 0) must open in keyboard mode & focus first item
      trigger.dispatchEvent({ type: 'click', detail: 0 })
      assert.equal(focusedFirst, 1, 'Drag-off must clear pointerPressed so keyboard open focuses item 0')

      // 4. openEnvMatrixDialog cell input ignores Escape during IME composition (isComposing / keyCode 229)
      openEnvMatrixDialog({
        doc: {
          preamble: [],
          variables: [],
          requests: [
            {
              ...createEmptyRequest(1),
              url: 'https://api.test/{{API_HOST}}'
            }
          ]
        },
        workspace: {
          workspaceId: 'ws-1',
          workspaceName: 'test-ws',
          branch: null,
          rootPath: null,
          activeEnv: 'staging',
          files: [],
          environments: [
            {
              name: 'staging',
              source: 'custom',
              variables: { API_HOST: 'staging.example.com' }
            }
          ],
          secretKeys: [],
          secretsAvailable: false,
          allowScripts: false
        }
      })
      const matrixDlg = env.body.querySelector('dialog.env-matrix-dialog')!
      const cellInp = matrixDlg
        .querySelectorAll('input')
        .find((inp) => inp.getAttribute('aria-label') === 'API_HOST in environment staging')!
      assert.ok(cellInp, 'Env matrix editable cell input should exist')
      const parentTd = cellInp.parentNode!
      let tdFocused = 0
      parentTd.focus = () => {
        tdFocused += 1
      }
      cellInp.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true })
      cellInp.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode: 229 })
      assert.equal(tdFocused, 0, 'Composing Escape must not steal focus from env-matrix cell input')
      cellInp.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, keyCode: 27 })
      assert.equal(tdFocused, 1, 'Non-composing Escape must return focus to parent cell')
      matrixDlg.close()
    } finally {
      g.HTMLButtonElement = prevBtnCtor
      g.CSSStyleSheet = prevCssSheet
    }
  })
})
