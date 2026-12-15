import { assert, test } from 'orca/testing'
import { translator } from '../i18n'
import { createJira, normalizeUrl } from './jira'
import { directTransition } from './status'

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body?: unknown }) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const r = handler(url, init)
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status })
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

const RAW = { key: 'ABC-1', fields: { summary: 'Blue button', status: { name: 'To Do' }, issuetype: { name: 'Story' }, updated: 'u' } }
const t = translator('en')
const header = (init: RequestInit) => (init.headers as Record<string, string>).Authorization

test('Jira Cloud: email and API token, /search/jql, ADF in and out', async () => {
  const { fetch, calls } = fakeFetch((url, init) => {
    if (url.includes('/search/jql')) return { status: 200, body: { issues: [RAW], isLast: true } }
    if (url.endsWith('/transitions') && init.method === 'POST') return { status: 204 }
    if (url.endsWith('/transitions')) return { status: 200, body: { transitions: [{ id: '31', name: 'Start', to: { name: 'In Progress' } }] } }
    if (url.endsWith('/comment')) return { status: 201, body: {} }
    const description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Please make it blue.' }] }] }
    return { status: 200, body: { ...RAW, fields: { ...RAW.fields, description } } }
  })
  const jira = createJira({ kind: 'cloud', baseUrl: 'acme.atlassian.net/', email: 'me@example.com', token: 'tok', jql: 'assignee = currentUser()', t, fetch })

  const list = await jira.list()
  assert.equal(list[0].url, 'https://acme.atlassian.net/browse/ABC-1')
  assert.equal(list[0].group, 'ABC')
  assert.match(calls[0].url, /^https:\/\/acme\.atlassian\.net\/rest\/api\/3\/search\/jql\?jql=assignee/)
  assert.equal(header(calls[0].init), `Basic ${Buffer.from('me@example.com:tok').toString('base64')}`)

  const issue = await jira.get('ABC-1')
  assert.equal(issue.description, 'Please make it blue.')

  assert.deepEqual(await jira.setStatus(issue, ['In Progress'], []), { kind: 'moved', from: 'To Do', to: 'In Progress' })
  assert.deepEqual(JSON.parse(String(calls.at(-1)?.init.body)), { transition: { id: '31' } })

  await jira.comment('ABC-1', 'Draft PR: https://github.com/o/r/pull/7')
  const body = JSON.parse(String(calls.at(-1)?.init.body)).body
  assert.equal(body.type, 'doc')
})

test('Jira Data Center: bearer token, /rest/api/2, plain descriptions', async () => {
  const { fetch, calls } = fakeFetch((url) =>
    url.includes('/search?') ? { status: 200, body: { issues: [RAW] } } : { status: 200, body: { ...RAW, fields: { ...RAW.fields, description: 'Plain text.' } } }
  )
  const jira = createJira({ kind: 'datacenter', baseUrl: 'https://jira.example.com/jira', token: 'pat', jql: 'x', t, fetch })
  await jira.list()
  assert.match(calls[0].url, /^https:\/\/jira\.example\.com\/jira\/rest\/api\/2\/search\?/)
  assert.equal(header(calls[0].init), 'Bearer pat')
  assert.equal((await jira.get('ABC-1')).description, 'Plain text.')
})

test('a refused token gets a clear message per Jira kind', async () => {
  const { fetch } = fakeFetch(() => ({ status: 401, body: {} }))
  const cloud = createJira({ kind: 'cloud', baseUrl: 'https://j', email: 'e', token: 'x', jql: 'x', t, fetch })
  await assert.rejects(cloud.get('A-1'), /email address and the API token/)
  const dc = createJira({ kind: 'datacenter', baseUrl: 'https://j', token: 'x', jql: 'x', t: translator('de'), fetch })
  await assert.rejects(dc.get('A-1'), /lehnt den Zugang ab/)
})

test('no direct transition: Ardea never takes several steps', async () => {
  const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { transitions: [{ id: '1', name: 'Approve', to: { name: 'Approved' } }] } }))
  const jira = createJira({ kind: 'datacenter', baseUrl: 'https://j', token: 'x', jql: 'x', t, fetch })
  const ticket = { ...RAW.fields, key: 'ABC-1', title: 't', status: 'Backlog', type: 'Story', url: '', updated: '', branchKey: 'ABC-1', group: 'ABC', description: '' }
  assert.deepEqual(await jira.setStatus(ticket, ['In Progress'], []), { kind: 'noDirect', current: 'Backlog', target: 'In Progress' })
  assert.equal(calls.length, 1)
  assert.deepEqual(await jira.setStatus({ ...ticket, status: 'in progress' }, ['In Progress'], []), { kind: 'already', status: 'in progress' })
})

test('status names match case-insensitively, target status before transition name', () => {
  const ts = [
    { id: '1', name: 'In Progress', to: 'Blocked' },
    { id: '2', name: 'Start work', to: 'In Arbeit' }
  ]
  assert.equal(directTransition(ts, ['in arbeit', 'In Progress'])?.id, '2')
  assert.equal(normalizeUrl(' jira.example.com/ '), 'https://jira.example.com')
})
