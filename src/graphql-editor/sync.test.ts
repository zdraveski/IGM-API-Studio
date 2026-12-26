import { assert, mockEditorHost, test } from 'orca/testing'
import { startGraphqlEditorSession } from './sync'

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
