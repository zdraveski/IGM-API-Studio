import { assert, mockEditorHost, test } from 'orca/testing'
import {
  parseGraphqlDocument,
  serializeGraphqlDocument,
  startGraphqlEditorSession
} from './sync'

test('decodes .graphql directives and merges external agent query changes cleanly', async () => {
  const initial = `# @endpoint http://localhost:4000/graphql\n# @header Authorization: Bearer {{TOKEN}}\n\nquery Viewer {\n  viewer { id }\n}\n`
  const host = mockEditorHost({ text: initial })
  const session = await startGraphqlEditorSession()

  assert.equal(session.value.endpoint, 'http://localhost:4000/graphql')
  assert.equal(session.value.headers.length, 1)
  assert.ok(session.value.query.includes('query Viewer'))

  // Local user switches endpoint while external agent updates query fields
  const mine = structuredClone(session.value)
  mine.endpoint = 'https://staging.example.com/graphql'
  session.change(mine)

  const outside = `# @endpoint http://localhost:4000/graphql\n# @header Authorization: Bearer {{TOKEN}}\n\nquery Viewer {\n  viewer { id email }\n}\n`
  host.conflictNext(outside)
  await session.flush()

  const merged = host.text || ''
  assert.ok(merged.includes('# @endpoint https://staging.example.com/graphql'))
  assert.ok(merged.includes('id email'))

  session.dispose()
  host.dispose()
})

test('persists # @variables directive and 3-way merges local variable edits with external query edits', async () => {
  const initial = `# @endpoint http://localhost:4000/graphql\n# @variables {"id":"1","limit":5}\n\nquery User($id: ID!) {\n  user(id: $id) { id }\n}\n`
  const host = mockEditorHost({ text: initial })
  const session = await startGraphqlEditorSession()

  assert.deepEqual(JSON.parse(session.value.variables), { id: '1', limit: 5 })

  // Local user updates variables while external agent adds name field to query
  const mine = structuredClone(session.value)
  mine.variables = JSON.stringify({ id: '42', limit: 10 }, null, 2)
  session.change(mine)

  const outside = `# @endpoint http://localhost:4000/graphql\n# @variables {"id":"1","limit":5}\n\nquery User($id: ID!) {\n  user(id: $id) { id name }\n}\n`
  host.conflictNext(outside)
  await session.flush()

  const mergedText = host.text || ''
  assert.ok(mergedText.includes('# @variables {"id":"42","limit":10}'))
  assert.ok(mergedText.includes('id name'))

  const reparsed = parseGraphqlDocument(mergedText)
  assert.deepEqual(JSON.parse(reparsed.variables), { id: '42', limit: 10 })

  session.dispose()
  host.dispose()
})


test('parses directives after leading comments and preserves disabled headers losslessly', () => {
  const src = `# Leading file description\n# @endpoint https://api.example.com/graphql\n# @header Authorization: Bearer {{TOKEN}}\n# @header-disabled X-Debug: 1\n\nquery Ping {\n  __typename\n}\n`
  const doc = parseGraphqlDocument(src)
  assert.equal(doc.endpoint, 'https://api.example.com/graphql')
  assert.equal(doc.headers.length, 2)
  assert.equal(doc.headers[0].enabled, true)
  assert.equal(doc.headers[1].key, 'X-Debug')
  assert.equal(doc.headers[1].enabled, false)
  assert.ok(doc.query.includes('# Leading file description'))

  const serialized = serializeGraphqlDocument({ ...doc, variables: ' { } ' })
  assert.ok(serialized.includes('# @header-disabled X-Debug: 1'))
  assert.ok(!serialized.includes('# @variables'))
})
