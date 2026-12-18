import { assert, test } from 'orca/testing'
import { translator } from '../i18n'
import { DEFAULT_FILTER as F } from './filter'
import { normalizeFilter } from './filter'
import { createJira, jqlString, jqlText, normalizeUrl, withoutOrder } from './jira'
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
const jqlOf = (url: string) => new URL(url).searchParams.get('jql') ?? ''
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

  const list = await jira.list(F)
  assert.equal(list[0].url, 'https://acme.atlassian.net/browse/ABC-1')
  assert.equal(list[0].group, 'ABC')
  assert.match(calls[0].url, /^https:\/\/acme\.atlassian\.net\/rest\/api\/3\/search\/jql\?/)
  assert.equal(jqlOf(calls[0].url), '(assignee = currentUser()) ORDER BY updated DESC')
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
  await jira.list(F)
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


test('browser by project: Cloud links epics through parent, Data Center through "Epic Link"', async () => {
  for (const kind of ['cloud', 'datacenter'] as const) {
    const { fetch, calls } = fakeFetch((url) => {
      if (url.includes('/project/search')) return { status: 200, body: { values: [{ key: 'WEB', name: 'Web' }, { key: 'ABC', name: 'App' }], isLast: true } }
      if (url.endsWith('/project')) return { status: 200, body: [{ key: 'WEB', name: 'Web' }, { key: 'ABC', name: 'App' }] }
      if (jqlOf(url).includes('issuetype = Epic')) return { status: 200, body: { issues: [{ key: 'ABC-9', fields: { summary: 'Checkout' } }] } }
      return { status: 200, body: { issues: [RAW], total: 120 } }
    })
    const jira = createJira({ kind, baseUrl: 'https://j', email: 'e', token: 'x', jql: 'x', t, fetch })
    const epicField = kind === 'cloud' ? 'parent' : '"Epic Link"'

    assert.deepEqual((await jira.children('projects', null, F)).map((n) => n.id), ['project:ABC', 'project:WEB'])
    assert.deepEqual((await jira.children('projects', 'project:ABC', F)).map((n) => n.id), ['epic:ABC-9', 'noepic:ABC'])
    assert.match(jqlOf(calls.at(-1)!.url), /^project = "ABC" AND issuetype = Epic AND statusCategory != Done/)

    const inEpic = await jira.children('projects', 'epic:ABC-9', F)
    assert.equal(jqlOf(calls.at(-1)!.url), `${epicField} = "ABC-9" AND statusCategory != Done ORDER BY updated DESC`)
    assert.deepEqual(inEpic[0], { id: 'ticket:ABC-1', label: 'Blue button', description: 'ABC-1', icon: 'file-text', ticket: 'ABC-1', tags: ['Story'], status: 'To Do' })
    assert.equal(inEpic.at(-1)?.note, true) // 120 in total, 1 shown

    await jira.children('projects', 'noepic:ABC', F)
    assert.match(jqlOf(calls.at(-1)!.url), new RegExp(`^project = "ABC" AND ${epicField.replace(/"/g, '"')} is EMPTY AND issuetype != Epic`))
  }
})

test('browser by project: a project without epics shows its tickets', async () => {
  const { fetch } = fakeFetch((url) =>
    jqlOf(url).includes('issuetype = Epic') ? { status: 400, body: { errorMessages: ["The value 'Epic' does not exist"] } } : { status: 200, body: { issues: [RAW] } }
  )
  const jira = createJira({ kind: 'datacenter', baseUrl: 'https://j', token: 'x', jql: 'x', t, fetch })
  assert.deepEqual((await jira.children('projects', 'project:ABC', F)).map((n) => n.id), ['ticket:ABC-1'])
})

test('browser by board: scrum shows sprints and backlog, kanban and sprint-less boards their tickets', async () => {
  const { fetch, calls } = fakeFetch((url) => {
    if (url.includes('/board?')) return { status: 200, body: { values: [{ id: 2, name: 'Team', type: 'scrum', location: { projectKey: 'ABC' } }, { id: 5, name: 'Ops', type: 'kanban' }], isLast: true } }
    if (url.includes('/board/2/sprint')) return { status: 200, body: { values: [{ id: 8, name: 'Sprint 8', state: 'future' }, { id: 7, name: 'Sprint 7', state: 'active' }] } }
    if (url.includes('/board/3/sprint')) return { status: 400, body: { errorMessages: ['The board does not support sprints'] } }
    return { status: 200, body: { issues: [RAW], total: 1 } }
  })
  const jira = createJira({ kind: 'cloud', baseUrl: 'https://j', email: 'e', token: 'x', jql: 'x', t, fetch })
  const boards = await jira.children('boards', null, F)
  assert.deepEqual(boards.map((n) => [n.id, n.description]), [['board:kanban:5', 'Kanban'], ['board:scrum:2', 'ABC · Scrum']])
  assert.match(calls[0].url, /^https:\/\/j\/rest\/agile\/1\.0\/board\?/)

  assert.deepEqual((await jira.children('boards', 'board:scrum:2', F)).map((n) => n.id), ['sprint:7', 'sprint:8', 'backlog:2'])
  assert.deepEqual((await jira.children('boards', 'sprint:7', F)).map((n) => n.id), ['ticket:ABC-1'])
  assert.match(calls.at(-1)!.url, /\/rest\/agile\/1\.0\/sprint\/7\/issue\?/)
  await jira.children('boards', 'backlog:2', F)
  assert.match(calls.at(-1)!.url, /\/board\/2\/backlog\?/)
  assert.deepEqual((await jira.children('boards', 'board:kanban:5', F)).map((n) => n.id), ['ticket:ABC-1'])
  assert.deepEqual((await jira.children('boards', 'board:scrum:3', F)).map((n) => n.id), ['ticket:ABC-1'])
  assert.deepEqual(await jira.children('boards', 'sprint:1 OR 1=1', F), [])
})

test('search: a key opens the ticket, anything else searches the text', async () => {
  const { fetch, calls } = fakeFetch((url) => {
    if (url.includes('/issue/UTF-8')) return { status: 404, body: { errorMessages: ['Issue does not exist'] } }
    if (url.includes('/issue/')) return { status: 200, body: RAW }
    return { status: 200, body: { issues: [RAW] } }
  })
  const jira = createJira({ kind: 'cloud', baseUrl: 'https://j', email: 'e', token: 'x', jql: 'x', t, fetch })
  assert.equal((await jira.search(' abc-1 ', F))[0].key, 'ABC-1')
  assert.match(calls.at(-1)!.url, /\/issue\/ABC-1\?/)
  assert.equal((await jira.search('UTF-8', F)).length, 1)
  assert.equal(jqlOf(calls.at(-1)!.url), 'text ~ "UTF 8" ORDER BY updated DESC')
  await jira.search('apple "pay" (express', F)
  assert.equal(jqlOf(calls.at(-1)!.url), 'text ~ "apple pay express*" ORDER BY updated DESC')
  assert.deepEqual(await jira.search(' ?! ', F), [])
})

test('JQL strings and text stay inside their quotes', () => {
  assert.equal(jqlString('a "b" \\ c'), '"a \\"b\\" \\\\ c"')
  assert.equal(jqlText('x" OR project = SECRET'), 'x OR project = SECRET*')
  assert.equal(jqlText('ab'), 'ab')
})

test('filters and order: replace the JQL order, reach every level, status categories by id', async () => {
  const { fetch, calls } = fakeFetch((url) => (url.includes('/sprint?') ? { status: 200, body: { values: [] } } : { status: 200, body: { issues: [RAW] } }))
  const jira = createJira({ kind: 'cloud', baseUrl: 'https://j', email: 'e', token: 'x', jql: 'project = ABC order by priority', t, fetch })
  const mine = normalizeFilter({ assignee: 'me', status: 'progress', sort: 'priority' })

  await jira.list(mine)
  assert.equal(jqlOf(calls.at(-1)!.url), '(project = ABC) AND assignee = currentUser() AND statusCategory = 4 ORDER BY priority DESC, updated DESC')
  await jira.children('projects', 'epic:ABC-9', normalizeFilter({ assignee: 'none', status: 'todo', sort: 'created-asc' }))
  assert.equal(jqlOf(calls.at(-1)!.url), 'parent = "ABC-9" AND statusCategory != Done AND assignee is EMPTY AND statusCategory = 2 ORDER BY created ASC')
  await jira.children('boards', 'sprint:7', normalizeFilter({ sort: 'rank' }))
  assert.equal(jqlOf(calls.at(-1)!.url), 'statusCategory != Done AND issuetype not in subTaskIssueTypes() ORDER BY Rank ASC')
  await jira.search('checkout', mine)
  assert.equal(jqlOf(calls.at(-1)!.url), 'text ~ "checkout*" AND assignee = currentUser() AND statusCategory = 4 ORDER BY priority DESC, updated DESC')

  assert.equal(withoutOrder('assignee = currentUser() ORDER BY updated DESC'), 'assignee = currentUser()')
  assert.deepEqual(normalizeFilter({ assignee: 'boss', status: 'done', sort: 'random' }), F)
})
