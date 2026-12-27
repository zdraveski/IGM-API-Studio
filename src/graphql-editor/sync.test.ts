import { assert, mockEditorHost, test } from 'orca/testing'
import {
  listGraphqlOperations,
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

test('round-trips # @auth oauth2, aws-sigv4, digest, oauth1, and none directives and 3-way merges them cleanly', async () => {
  const oauth2Auth = {
    type: 'oauth2' as const,
    tokenUrl: 'https://auth.example.com/oauth/token',
    authUrl: 'https://auth.example.com/oauth/authorize',
    deviceAuthUrl: 'https://auth.example.com/oauth/device',
    redirectUri: 'http://127.0.0.1:41999/cb',
    grantType: 'device_code' as const,
    clientId: 'gql-cli',
    clientSecret: '{{OAUTH_SECRET}}',
    refreshToken: '{{OAUTH_REFRESH}}',
    scope: 'read write',
    audience: 'https://api.example.com'
  }
  const sigv4Auth = {
    type: 'aws-sigv4' as const,
    accessKeyId: '{{AWS_KEY}}',
    secretAccessKey: '{{AWS_SECRET}}',
    sessionToken: '{{AWS_SESSION}}',
    region: 'us-west-2',
    service: 'appsync',
    unsignedPayload: true
  }
  const digestAuth = {
    type: 'digest' as const,
    username: 'alice',
    password: '{{DIGEST_PASS}}',
    algorithm: 'SHA-256' as const
  }
  const oauth1Auth = {
    type: 'oauth1' as const,
    consumerKey: 'ck-1',
    consumerSecret: '{{O1_CS}}',
    token: 'tk-1',
    tokenSecret: '{{O1_TS}}',
    signatureMethod: 'HMAC-SHA256' as const
  }

  for (const auth of [oauth2Auth, sigv4Auth, digestAuth, oauth1Auth]) {
    const serialized = serializeGraphqlDocument({
      endpoint: 'https://gql.test/v2',
      headers: [{ key: 'X-Env', value: 'staging', enabled: true }],
      auth,
      variables: '{"limit":10}',
      query: 'query ListItems($limit: Int) { items(limit: $limit) { id } }'
    })
    assert.ok(serialized.includes(`# @auth ${auth.type} {`), `Missing directive for ${auth.type}`)
    const reparsed = parseGraphqlDocument(serialized)
    assert.deepEqual(reparsed.auth, auth)
    assert.equal(reparsed.endpoint, 'https://gql.test/v2')
    assert.deepEqual(JSON.parse(reparsed.variables), { limit: 10 })
  }

  // Explicit `# @auth none` clears an earlier directive and omits `# @auth` on serialize
  const noneDoc = parseGraphqlDocument(
    `# @endpoint https://gql.test/v2\n# @auth bearer {{OLD}}\n# @auth none\n\nquery Ping { __typename }\n`
  )
  assert.equal(noneDoc.auth, undefined)
  const noneSerialized = serializeGraphqlDocument({ ...noneDoc, auth: { type: 'none' } })
  assert.ok(!noneSerialized.includes('# @auth'))

  // 3-way merge: local oauth2 edit + external query edit via editor session
  const host = mockEditorHost({
    text: `# @endpoint https://gql.test/v2\n\nquery Orders { orders { id } }\n`
  })
  const session = await startGraphqlEditorSession()
  const mineSession = structuredClone(session.value)
  mineSession.auth = oauth2Auth
  session.change(mineSession)
  host.conflictNext(`# @endpoint https://gql.test/v2\n\nquery Orders { orders { id total } }\n`)
  await session.flush()

  const mergedText = host.text || ''
  assert.ok(mergedText.includes('# @auth oauth2 {'))
  assert.ok(mergedText.includes('id total'))
  assert.deepEqual(parseGraphqlDocument(mergedText).auth, oauth2Auth)
  session.dispose()
  host.dispose()

  // Canonical key-order merge: reordered aws-sigv4 keys in mine.auth + local query edit must NOT clobber outside digest auth
  const base = parseGraphqlDocument(
    serializeGraphqlDocument({
      endpoint: 'https://gql.test/v2',
      headers: [],
      auth: sigv4Auth,
      variables: '{}',
      query: 'query A { a }'
    })
  )
  const outside = parseGraphqlDocument(
    serializeGraphqlDocument({
      endpoint: 'https://gql.test/v2',
      headers: [],
      auth: digestAuth,
      variables: '{}',
      query: 'query A { a }'
    })
  )
  const mineReordered = {
    ...base,
    query: 'query A { a b }',
    auth: {
      service: 'appsync',
      region: 'us-west-2',
      unsignedPayload: true,
      sessionToken: '{{AWS_SESSION}}',
      secretAccessKey: '{{AWS_SECRET}}',
      accessKeyId: '{{AWS_KEY}}',
      type: 'aws-sigv4' as const
    }
  }
  const mergedNonConflict = mergeGraphqlDocuments(base, outside, mineReordered)
  assert.deepEqual(mergedNonConflict.auth, digestAuth)
  assert.equal(mergedNonConflict.query, 'query A { a b }')

  // Local auth cleared to none overrides outside query edit (3-way merge omits auth; fast-path serializes without # @auth)
  const outsideQueryEdit = { ...base, query: 'query A { a c }' }
  const mineCleared = { ...base, auth: { type: 'none' as const } }
  const mergedCleared = mergeGraphqlDocuments(base, outsideQueryEdit, mineCleared)
  assert.equal(mergedCleared.auth, undefined)
  assert.equal(mergedCleared.query, 'query A { a c }')
  assert.ok(!serializeGraphqlDocument(mergeGraphqlDocuments(base, base, mineCleared)).includes('# @auth'))

  // Conflicting auth edit (mine: oauth1 vs outside: digest) -> mine wins
  const mineConflict = { ...base, auth: oauth1Auth }
  const mergedConflict = mergeGraphqlDocuments(base, outside, mineConflict)
  assert.deepEqual(mergedConflict.auth, oauth1Auth)
})

test('listGraphqlOperations extracts named queries, mutations, and subscriptions while ignoring comments, strings, SDL, and anonymous ops', () => {
  const src = `
# query CommentedQuery { id }
# mutation CommentedMutation { id }
# subscription CommentedSub { id }

"""
query InsideBlockString { id }
mutation WithEscapedTriple \\""" subscription StillInsideBlock { id }
"""

schema {
  query: Query
  mutation: Mutation
  subscription: Subscription
}

type Query {
  query: String
  mutation: String
}

interface Node {
  id: ID!
}

input FilterInput {
  query: String
}

fragment UserFields on User {
  id
  name
}

query GetViewer($tag: String = "mutation FakeInString { id }") @cached {
  viewer(tag: $tag) { ...UserFields }
}

mutation UpdateProfile($name: String!) {
  updateProfile(name: $name) { id }
}

subscription OnOrderUpdated($orgId: ID!) @live {
  orderUpdated(orgId: $orgId) { id status }
}

# Duplicate kind+name should be deduplicated
query GetViewer {
  viewer { id }
}

# Anonymous operations and shorthand queries must be ignored
query {
  __typename
}

query ($id: ID!) {
  node(id: $id) { id }
}

mutation {
  ping
}

subscription {
  heartbeat
}

{
  shorthand { id }
}
`
  const ops = listGraphqlOperations(src)
  assert.deepEqual(ops, [
    { name: 'GetViewer', kind: 'query' },
    { name: 'UpdateProfile', kind: 'mutation' },
    { name: 'OnOrderUpdated', kind: 'subscription' }
  ])

  assert.deepEqual(listGraphqlOperations(''), [])
  assert.deepEqual(listGraphqlOperations('{ ping }'), [])
})

test('Wave 2 regression: # @endpoint hijack boundary, bare \\r normalization, canonical variables merge, and duplicate header preservation', () => {
  // 1. # @endpoint comment inside query body after first blank line must NOT hijack real endpoint
  const hijacked = parseGraphqlDocument(
    '# @endpoint https://gql.test/real\n\n# @endpoint https://evil.test/hijack\nquery A { a }\n'
  )
  assert.equal(hijacked.endpoint, 'https://gql.test/real')
  assert.ok(hijacked.query.includes('# @endpoint https://evil.test/hijack'))

  // 2. Bare \r line endings normalize cleanly
  const crDoc = parseGraphqlDocument('# @endpoint https://gql.test/cr\r# @header X-A: 1\r\rquery Cr { ok }\r')
  assert.equal(crDoc.endpoint, 'https://gql.test/cr')
  assert.equal(crDoc.headers.length, 1)
  assert.equal(crDoc.query.trim(), 'query Cr { ok }')

  // 3. Canonical JSON variables 3-way merge: whitespace-only change in mine must NOT clobber outside value update
  const base = parseGraphqlDocument('# @endpoint https://gql.test\n# @variables {"id":1}\n\nquery Q { a }\n')
  const outside = parseGraphqlDocument('# @endpoint https://gql.test\n# @variables {"id":2}\n\nquery Q { a }\n')
  const mine = { ...base, variables: '{"id": 1}', query: 'query Q { a b }' }
  const mergedVars = mergeGraphqlDocuments(base, outside, mine)
  assert.equal(JSON.parse(mergedVars.variables).id, 2)
  assert.equal(mergedVars.query, 'query Q { a b }')

  // 4. Duplicate header keys preserved across 3-way merge
  const hBase = parseGraphqlDocument(
    '# @endpoint https://gql.test\n# @header X-Tag: a\n# @header X-Tag: b\n\nquery Q { a }\n'
  )
  const hOut = parseGraphqlDocument(
    '# @endpoint https://gql.test\n# @header X-Tag: a\n# @header X-Tag: b\n# @header X-Agent: 1\n\nquery Q { a }\n'
  )
  const hMine = structuredClone(hBase)
  hMine.headers.push({ key: 'X-Local', value: '2', enabled: true })
  const hMerged = mergeGraphqlDocuments(hBase, hOut, hMine)
  const tagVals = hMerged.headers.filter((h) => h.key === 'X-Tag').map((h) => h.value)
  assert.deepEqual(tagVals, ['a', 'b'])
  assert.ok(hMerged.headers.some((h) => h.key === 'X-Agent'))
  assert.ok(hMerged.headers.some((h) => h.key === 'X-Local'))
})
