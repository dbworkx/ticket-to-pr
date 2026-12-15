import { assert, test } from 'orca/testing'
import { translator } from '../i18n'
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
  const list = await createGitHub({ gh, t }).list()
  assert.equal(list.length, 1)
  assert.equal(list[0].key, 'acme/app#12')
  assert.equal(list[0].branchKey, 'issue-12')
  assert.equal(list[0].group, 'acme/app')
  assert.deepEqual(calls[0], ['api', '-X', 'GET', '/issues', '-f', 'filter=assigned', '-f', 'state=open', '-f', 'per_page=50'])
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
  await assert.rejects(missing.list(), /cli\.github\.com/)
  const loggedOut = createGitHub({ gh: async () => ({ code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' }), t })
  await assert.rejects(loggedOut.list(), /not signed in/)
})

test('keys and remotes', () => {
  assert.deepEqual(parseKey('acme/my.app#7'), { repo: 'acme/my.app', number: 7 })
  assert.equal(parseKey('ABC-1'), null)
  assert.equal(repoFromRemote('git@github.com:acme/app.git\n'), 'acme/app')
  assert.equal(repoFromRemote('https://github.com/acme/app'), 'acme/app')
  assert.equal(repoFromRemote('https://ghe.example.com/acme/app.git/'), 'acme/app')
})
