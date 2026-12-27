import { assert, mockEditorHost, test } from 'orca/testing'
import {
  mergeGraphqlDocuments,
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

test('round-trips # @auth bearer, basic, and apikey directives and 3-way merges auth changes', async () => {
  const bearerDoc = parseGraphqlDocument(
    `# @endpoint https://gql.test/v1\n# @auth bearer {{GQL_TOKEN}}\n\nquery Me { me { id } }\n`
  )
  assert.deepEqual(bearerDoc.auth, { type: 'bearer', token: '{{GQL_TOKEN}}' })
  assert.ok(serializeGraphqlDocument(bearerDoc).includes('# @auth bearer {{GQL_TOKEN}}'))

  const basicDoc = parseGraphqlDocument(
    serializeGraphqlDocument({
      endpoint: 'https://gql.test/v1',
      headers: [],
      auth: { type: 'basic', username: 'alice', password: 'secret' },
      variables: '{}',
      query: 'query Ping { __typename }'
    })
  )
  assert.deepEqual(basicDoc.auth, { type: 'basic', username: 'alice', password: 'secret' })

  const apiKeyDoc = parseGraphqlDocument(
    serializeGraphqlDocument({
      endpoint: 'https://gql.test/v1',
      headers: [],
      auth: { type: 'apikey', in: 'header', key: 'X-Api-Key', value: '{{KEY}}' },
      variables: '{}',
      query: 'query Ping { __typename }'
    })
  )
  assert.deepEqual(apiKeyDoc.auth, {
    type: 'apikey',
    in: 'header',
    key: 'X-Api-Key',
    value: '{{KEY}}'
  })

  // 3-way merge: local auth edit + external query edit
  const host = mockEditorHost({
    text: `# @endpoint https://gql.test/v1\n\nquery Items { items { id } }\n`
  })
  const session = await startGraphqlEditorSession()
  const mine = structuredClone(session.value)
  mine.auth = { type: 'bearer', token: '{{NEW_TOKEN}}' }
  session.change(mine)

  host.conflictNext(`# @endpoint https://gql.test/v1\n\nquery Items { items { id title } }\n`)
  await session.flush()

  const merged = host.text || ''
  assert.ok(merged.includes('# @auth bearer {{NEW_TOKEN}}'))
  assert.ok(merged.includes('id title'))

  session.dispose()
  host.dispose()
})

test('preserves colons/spaces in Basic passwords, round-trips apikey query, and merges auth canonically regardless of key order', () => {
  // 1. Non-templated Basic password with colon and internal/trailing spaces
  const basicSrc = serializeGraphqlDocument({
    endpoint: 'https://gql.test/v1',
    headers: [],
    auth: { type: 'basic', username: 'alice', password: 'p:a ss word ' },
    variables: '{}',
    query: 'query Ping { __typename }'
  })
  const basicReparsed = parseGraphqlDocument(basicSrc)
  assert.deepEqual(basicReparsed.auth, {
    type: 'basic',
    username: 'alice',
    password: 'p:a ss word '
  })

  // 2. Templated Basic auth & apikey query round-trip
  const tplBasic = parseGraphqlDocument(
    serializeGraphqlDocument({
      endpoint: 'https://gql.test/v1',
      headers: [],
      auth: { type: 'basic', username: '{{USER}}', password: '{{PASS}}:v2' },
      variables: '{}',
      query: 'query Ping { __typename }'
    })
  )
  assert.deepEqual(tplBasic.auth, {
    type: 'basic',
    username: '{{USER}}',
    password: '{{PASS}}:v2'
  })

  const qKey = parseGraphqlDocument(
    serializeGraphqlDocument({
      endpoint: 'https://gql.test/v1',
      headers: [],
      auth: { type: 'apikey', in: 'query', key: 'api_key', value: '{{KEY}}' },
      variables: '{}',
      query: 'query Ping { __typename }'
    })
  )
  assert.deepEqual(qKey.auth, {
    type: 'apikey',
    in: 'query',
    key: 'api_key',
    value: '{{KEY}}'
  })

  // 3. Canonical auth comparison: different JS property order in mine.auth + local query edit must NOT clobber outside.auth
  const base = parseGraphqlDocument(
    `# @endpoint https://gql.test/v1\n# @auth apikey header X-Key {{K1}}\n\nquery Ping { __typename }\n`
  )
  const outside = parseGraphqlDocument(
    `# @endpoint https://gql.test/v1\n# @auth bearer {{AGENT_TOKEN}}\n\nquery Ping { __typename }\n`
  )
  const mine = {
    ...base,
    query: 'query Ping { __typename id }',
    auth: { type: 'apikey' as const, key: 'X-Key', value: '{{K1}}', in: 'header' as const }
  }
  const merged = mergeGraphqlDocuments(base, outside, mine)
  assert.deepEqual(merged.auth, { type: 'bearer', token: '{{AGENT_TOKEN}}' })
  assert.equal(merged.query, 'query Ping { __typename id }')

  // 4. Conflicting auth edit: local edit wins over outside edit
  const mineChanged = {
    ...base,
    auth: { type: 'bearer' as const, token: '{{MY_TOKEN}}' }
  }
  const conflictMerged = mergeGraphqlDocuments(base, outside, mineChanged)
  assert.deepEqual(conflictMerged.auth, { type: 'bearer', token: '{{MY_TOKEN}}' })
})
