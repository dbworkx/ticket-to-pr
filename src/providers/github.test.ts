import { assert, test } from 'orca/testing'
import { translator } from '../i18n'
import { DEFAULT_FILTER as F, normalizeFilter } from './filter'
import { createGitHub, parseKey, repoFromRemote, type Gh } from './github'

const t = translator('en')
const ok = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: '' })

function fakeGh(handler: (args: string[]) => ReturnType<typeof ok>) {
  const calls: string[][] = []
  const gh: Gh = async (args) => {
    calls.push(args)
    return handler(args)
  }
  return { gh, calls }
}

const ISSUE = {
  number: 12,
  title: 'Blue button',
  state: 'open',
  html_url: 'https://github.com/acme/app/issues/12',
  updated_at: 'u',
  labels: [{ name: 'bug' }, { name: 'In Progress' }],
  repository: { full_name: 'acme/app' }
}

test('lists assigned open issues without pull requests', async () => {
  const { gh, calls } = fakeGh(() => ok([ISSUE, { ...ISSUE, number: 13, pull_request: {} }]))
  const list = await createGitHub({ gh, t }).list(F)
  assert.equal(list.length, 1)
  assert.equal(list[0].key, 'acme/app#12')
  assert.equal(list[0].branchKey, 'issue-12')
  assert.equal(list[0].group, 'acme/app')
  assert.deepEqual(calls[0], ['api', '-X', 'GET', '/issues', '-f', 'filter=assigned', '-f', 'state=open', '-f', 'per_page=50', '-f', 'sort=updated', '-f', 'direction=desc'])
})

test('status: adds an existing label and removes the other status label', async () => {
  const { gh, calls } = fakeGh((args) => (args.some((a) => a.endsWith('/labels') && args.includes('GET')) ? ok([{ name: 'in review' }]) : ok({})))
  const github = createGitHub({ gh, t })
  const ticket = { key: 'acme/app#12', title: '', status: '', type: '', url: '', updated: '', branchKey: '', group: '', labels: ['bug', 'In Progress'], description: '' }
  assert.deepEqual(await github.setStatus(ticket, ['In Review'], ['In Progress']), { kind: 'moved', from: 'In Progress', to: 'in review' })
  assert.ok(calls.some((c) => c.includes('labels[]=in review')))
  assert.ok(calls.some((c) => c.includes('DELETE') && c.includes('/repos/acme/app/issues/12/labels/In%20Progress')))
})

test('status: a missing label changes nothing', async () => {
  const { gh, calls } = fakeGh(() => ok([{ name: 'bug' }]))
  const github = createGitHub({ gh, t })
  const ticket = { key: 'acme/app#12', title: '', status: '', type: '', url: '', updated: '', branchKey: '', group: '', labels: [], description: '' }
  assert.deepEqual(await github.setStatus(ticket, ['In Progress'], []), { kind: 'noLabel', target: 'In Progress', repo: 'acme/app' })
  assert.equal(calls.length, 1)
})

test('gh problems get clear messages', async () => {
  const missing = createGitHub({ gh: async () => ({ code: 1, stdout: '', stderr: 'spawn gh ENOENT' }), t })
  await assert.rejects(missing.list(F), /cli\.github\.com/)
  const loggedOut = createGitHub({ gh: async () => ({ code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' }), t })
  await assert.rejects(loggedOut.list(F), /not signed in/)
})

test('keys and remotes', () => {
  assert.deepEqual(parseKey('acme/my.app#7'), { repo: 'acme/my.app', number: 7 })
  assert.equal(parseKey('ABC-1'), null)
  assert.equal(repoFromRemote('git@github.com:acme/app.git\n'), 'acme/app')
  assert.equal(repoFromRemote('https://github.com/acme/app'), 'acme/app')
  assert.equal(repoFromRemote('https://ghe.example.com/acme/app.git/'), 'acme/app')
})

const REPOS = [
  { full_name: 'acme/app', private: true, owner: { login: 'acme', type: 'Organization' } },
  { full_name: 'me/dots', owner: { login: 'me', type: 'User' } },
  { full_name: 'acme/old', archived: true, owner: { login: 'acme', type: 'Organization' } },
  { full_name: 'acme/wiki', has_issues: false, owner: { login: 'acme', type: 'Organization' } }
]

test('browser: my repositories, then their open issues without pull requests', async () => {
  const { gh, calls } = fakeGh((args) => (args.includes('/user/repos') ? ok(REPOS) : ok([ISSUE, { ...ISSUE, number: 13, pull_request: {} }])))
  const github = createGitHub({ gh, t })
  assert.deepEqual(github.modes, ['projects'])
  const repos = await github.children('projects', null, F)
  assert.deepEqual(repos.map((n) => [n.id, n.description]), [['repo:acme/app', 'private'], ['repo:me/dots', undefined]])
  const issues = await github.children('projects', 'repo:acme/app', F)
  assert.deepEqual(issues, [{ id: 'ticket:acme/app#12', label: 'Blue button', description: '#12', icon: 'bug', ticket: 'acme/app#12', tags: ['bug', 'In Progress'], status: 'bug, In Progress' }])
  assert.ok(calls.at(-1)!.includes('/repos/acme/app/issues'))
  assert.deepEqual(await github.children('projects', 'repo:acme/app/../x', F), [])
})

test('search: a key opens the issue, words search open issues of my owners only', async () => {
  const { gh, calls } = fakeGh((args) => {
    if (args.includes('/user/repos')) return ok(REPOS)
    if (args.includes('/search/issues')) return ok({ items: [ISSUE, { ...ISSUE, number: 14, pull_request: {} }] })
    return ok(ISSUE)
  })
  const github = createGitHub({ gh, t })
  assert.equal((await github.search('acme/app#12', F))[0].key, 'acme/app#12')
  const found = await github.search('blue "button"', F)
  assert.deepEqual(found.map((x) => x.key), ['acme/app#12'])
  assert.ok(calls.at(-1)!.includes('q=blue button is:issue is:open org:acme user:me'))
})

test('filters: assignee and order reach the GitHub API; "unassigned" has no issues of mine', async () => {
  const { gh, calls } = fakeGh((args) => {
    if (args.includes('/user')) return ok({ login: 'me' })
    if (args.includes('/user/repos')) return ok(REPOS)
    if (args.includes('/search/issues')) return ok({ items: [] })
    return ok([ISSUE])
  })
  const github = createGitHub({ gh, t })
  assert.deepEqual(await github.list(normalizeFilter({ assignee: 'none' })), [])
  assert.equal(calls.length, 0)

  await github.children('projects', 'repo:acme/app', normalizeFilter({ assignee: 'me', sort: 'created-asc' }))
  assert.ok(calls.at(-1)!.join(' ').endsWith('-f assignee=me -f sort=created -f direction=asc'))
  await github.children('projects', 'repo:acme/app', normalizeFilter({ assignee: 'none', sort: 'priority' }))
  assert.ok(calls.at(-1)!.join(' ').endsWith('-f assignee=none -f sort=updated -f direction=desc'))
  await github.search('blue', normalizeFilter({ assignee: 'none', sort: 'created' }))
  assert.ok(calls.at(-1)!.includes('q=blue is:issue is:open no:assignee org:acme user:me'))
  assert.ok(calls.at(-1)!.join(' ').endsWith('-f sort=created -f order=desc'))
})
