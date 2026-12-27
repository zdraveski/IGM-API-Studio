import { assert, mockEditorHost, test } from 'orca/testing'
import {
  createUndoHistory,
  mergeHttpDocuments,
  parseExpectRule,
  parseHttpDocument,
  serializeHttpDocument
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
