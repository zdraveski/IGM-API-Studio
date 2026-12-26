import { assert, mockEditorHost, test } from 'orca/testing'
import { createUndoHistory, parseHttpDocument } from '../shared/http-parser'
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
