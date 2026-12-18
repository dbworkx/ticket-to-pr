// The whole way in the worker: ticket → workspace → three steps → draft PR → link in the ticket.
// Orca, the ticket systems, files and git/gh are faked.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Flow } from './flow'
import { NO_PROJECT } from './protocol'
import * as main from './worker'
import { deps, permissionMode, withPermissionMode } from './worker'

const ISSUE = {
  key: 'ABC-1',
  fields: { summary: 'Make the button blue', status: { name: 'To Do' }, issuetype: { name: 'Story' }, updated: 'u', description: 'Please make it blue.' }
}

function fakes(runs: (cmd: string, args: string[], cwd: string) => { code: number; stdout: string; stderr: string } | null = () => null) {
  const files = new Map<string, string>()
  const commands: string[] = []
  const comments: string[] = []
  const transitions: string[] = []
  deps.now = () => 1000
  deps.wait = async () => undefined
  deps.inbox = () => '/home/me/Ardea'
  deps.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url)
    if (u.endsWith('/comment')) {
      comments.push(JSON.parse(String(init?.body)).body)
      return new Response('{}', { status: 201 })
    }
    if (u.endsWith('/transitions') && init?.method === 'POST') {
      transitions.push(JSON.parse(String(init.body)).transition.id)
      return new Response(null, { status: 204 })
    }
    if (u.endsWith('/transitions'))
      return Response.json({
        transitions: [
          { id: '21', name: 'Start', to: { name: 'In Progress' } },
          { id: '31', name: 'Review', to: { name: 'In Review' } },
          { id: '41', name: 'Done', to: { name: 'Fertig' } }
        ]
      })
    if (u.includes('/search')) return Response.json({ issues: [ISSUE] })
    return Response.json(ISSUE)
  }) as unknown as typeof globalThis.fetch
  deps.sys = {
    ...deps.sys,
    exists: async (p: string) => files.has(p),
    read: async (p: string) => files.get(p) ?? '',
    write: async (p: string, text: string) => void files.set(p, text),
    mkdir: async () => undefined,
    excludeArdea: async () => undefined,
    run: async (cmd: string, args: string[], cwd: string) => {
      commands.push([cmd, ...args].join(' '))
      const custom = runs(cmd, args, cwd)
      if (custom) return custom
      if (cmd === 'gh' && args[1] === 'create') return { code: 0, stdout: 'https://github.com/o/r/pull/7\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { files, commands, comments, transitions }
}

const PROJECTS = [
  { id: 'p1', name: 'app', kind: 'git', hostId: 'local', path: '/repos/app' },
  { id: 'p2', name: 'web', kind: 'git', hostId: 'local', path: '/repos/web' },
  { id: 'p3', name: 'notes', kind: 'folder', hostId: 'local', path: '/notes' }
]

function host(settings: Record<string, string> = { source: 'jira-cloud', jiraUrl: 'https://acme.atlassian.net' }) {
  return mockHost({
    settings,
    secrets: { jiraToken: 'tok', jiraEmail: 'me@example.com' },
    storage: { setupSaved: true },
    results: {
      'project.list': { projects: PROJECTS, truncated: false },
      'workspace.create': { workspaceId: 'w1' },
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'worktree', name: 'ABC-1-make-the-button-blue', projectId: 'p1', path: '/wt', branch: 'ABC-1-make-the-button-blue', hostId: 'local' }],
        truncated: false
      },
      'agent.launch': { terminalId: 't1' },
      'terminal.focus': { focused: true },
      'terminal.list': { terminals: [{ id: 't1' }], truncated: false },
      'terminal.close': { closed: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      'workspace.open': { opened: true },
      'editor.open': { opened: true }
    }
  })
}

const flowOf = (s: { flows: Flow[] }) => s.flows[0]
const ev = (state: 'working' | 'done') => ({ workspaceId: 'w1', paneKey: 'p', terminalId: 't1', state, receivedAt: 1 })

test('Jira Cloud ticket to draft PR, then into main', async () => {
  const { files, commands, comments, transitions } = fakes((cmd, args) => {
    const json = args.join(' ')
    if (cmd === 'gh' && json.includes('--json baseRefName --jq')) return { code: 0, stdout: 'main\n', stderr: '' }
    if (cmd === 'gh' && json.includes('state,isDraft,baseRefName,mergeable'))
      return { code: 0, stdout: JSON.stringify({ state: 'OPEN', isDraft: true, baseRefName: 'main', mergeable: 'MERGEABLE' }), stderr: '' }
    if (cmd === 'gh' && args[0] === 'api') return { code: 0, stdout: '[false,true,true]', stderr: '' } // squash not allowed
    return null
  })
  const h = host()
  const worker = await mountWorker(main, { host: h, events: ['agent.status.changed', 'workspace.removed'], hooks: ['agent.launch.before'] })

  assert.equal((await worker.request('setup.get')).ready, true)
  const choice = await worker.request('tickets.projects', { key: 'ABC-1' })
  assert.deepEqual(choice.projects.map((p) => p.name), ['app', 'web', 'notes'])
  assert.equal(choice.suggested, null) // two candidates, nothing remembered yet

  // Start: workspace, ticket file, agent for "Clarify", Jira moves to "In Progress"
  let s = await worker.request('flows.start', { key: 'ABC-1', projectId: 'p1' })
  assert.equal(flowOf(s).position, 'clarify')
  assert.equal(flowOf(s).steps.clarify.status, 'running')
  assert.equal(flowOf(s).url, 'https://acme.atlassian.net/browse/ABC-1')
  assert.match(files.get('/wt/.ardea/ticket.md') ?? '', /Please make it blue/)
  const launch = h.callsOf('agent.launch')[0] as { prompt: string; agent: string }
  assert.equal(launch.agent, 'claude')
  assert.match(launch.prompt, /step 1 of 3: Clarify/)
  assert.match(launch.prompt, /Click 'Confirm' in the Ardea panel/)
  assert.deepEqual(transitions, ['21'])
  assert.equal((await worker.request('tickets.projects', { key: 'ABC-1' })).suggested, 'p1') // remembered for ABC

  // The hook replaces Orca's skip-permissions in Ardea's workspaces only
  const ORCA_CMD = "claude --plugin-dir '/Library/orca agent-view' '--dangerously-skip-permissions'"
  const decision = await worker.hooks.fire('agent.launch.before', { agent: 'claude', workspaceId: 'w1', workspaceKind: 'worktree', command: ORCA_CMD, env: {} })
  assert.equal(decision.kind === 'continue' ? decision.event.command : '', "claude --plugin-dir '/Library/orca agent-view' --permission-mode manual")
  const other = await worker.hooks.fire('agent.launch.before', { agent: 'claude', workspaceId: 'other', workspaceKind: 'worktree', command: ORCA_CMD, env: {} })
  assert.equal(other.kind === 'continue' ? other.event.command : ORCA_CMD, ORCA_CMD)

  // The agent asks → needs you
  await worker.emit('agent.status.changed', ev('done'))
  s = await worker.request('flows.state')
  assert.equal(flowOf(s).steps.clarify.status, 'asking')
  assert.deepEqual(s.needsYou.map((x) => x.reason), ['asking'])

  // The result arrives unnoticed (person kept going in the terminal) → the panel's state request finds it
  files.set('/wt/.ardea/clarify.md', 'Goal …')
  s = await worker.request('flows.state')
  assert.equal(flowOf(s).steps.clarify.status, 'proposal')
  await worker.request('flows.openFile', { key: 'ABC-1', file: '.ardea/clarify.md' })
  assert.deepEqual(h.callsOf('editor.open')[0], { workspaceId: 'w1', path: '.ardea/clarify.md' })
  await assert.rejects(worker.request('flows.openFile', { key: 'ABC-1', file: '../secret' }), /Only this ticket's Ardea files/)
  s = await worker.request('flows.confirm', { key: 'ABC-1' })
  assert.equal(flowOf(s).position, 'spec')

  for (const step of ['spec', 'implement'] as const) {
    files.set(`/wt/.ardea/${step}.md`, `Content ${step}`)
    await worker.emit('agent.status.changed', ev('done'))
    s = await worker.request('flows.state')
    assert.equal(flowOf(s).steps[step].status, 'proposal', step)
    s = await worker.request('flows.confirm', { key: 'ABC-1' })
  }
  assert.equal(flowOf(s).position, 'pr')

  // Draft PR, then Jira moves to "In Review"
  s = await worker.request('flows.pr', { key: 'ABC-1' })
  assert.equal(flowOf(s).prUrl, 'https://github.com/o/r/pull/7')
  assert.equal(flowOf(s).position, 'done')
  assert.ok(commands.includes('git push -u origin HEAD'))
  assert.ok(commands.some((c) => c.startsWith('gh pr create --draft --title ABC-1: Make the button blue')))
  const body = files.get('/wt/.ardea/pr.md') ?? ''
  assert.match(body, /^Jira: \[ABC-1\]\(https:\/\/acme\.atlassian\.net\/browse\/ABC-1\)/)
  assert.match(body, /Content spec[\s\S]*Content implement/)
  assert.deepEqual(transitions, ['21', '31'])

  // The link goes into the ticket exactly once
  s = await worker.request('flows.link', { key: 'ABC-1' })
  assert.equal(flowOf(s).linked, true)
  await assert.rejects(worker.request('flows.link', { key: 'ABC-1' }), /already in the ticket/)
  assert.equal(comments.length, 1)
  assert.equal(flowOf(s).prBase, 'main')

  // Into main: ready, merged the way the repo allows, ticket done, terminal closed, worktree removed
  assert.equal((await worker.request('flows.prInfo', { key: 'ABC-1' })).method, 'merge')
  const merged = await worker.request('flows.merge', { key: 'ABC-1', removeWorkspace: true })
  assert.deepEqual([merged.state.flows, merged.note], [[], null])
  assert.ok(commands.includes('gh pr ready https://github.com/o/r/pull/7'))
  assert.ok(commands.includes('gh pr merge https://github.com/o/r/pull/7 --merge'))
  assert.ok(commands.some((c) => c.endsWith('worktree rm --worktree path:/wt --delete-branch --json')))
  assert.deepEqual(transitions, ['21', '31', '41'])
  assert.match(JSON.stringify(comments[1]), /merged into main.*What was done:.*Content implement/)
  assert.deepEqual(h.callsOf('terminal.close'), [{ terminalId: 't1' }])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('GitHub: the project is found by its remote, the prompt and messages follow the language', async () => {
  const issue = { number: 12, title: 'Blaue Taste', state: 'open', html_url: 'https://github.com/acme/web/issues/12', labels: [], repository: { full_name: 'acme/web' } }
  fakes((cmd, args, cwd) => {
    if (cmd === 'git' && args[0] === 'remote') return { code: 0, stdout: cwd === '/repos/web' ? 'git@github.com:acme/web.git\n' : 'git@github.com:acme/app.git\n', stderr: '' }
    if (cmd === 'gh' && args[0] === 'api') return { code: 0, stdout: JSON.stringify(args.some((a) => a.endsWith('/labels')) ? [] : issue), stderr: '' }
    return null
  })
  const h = host({ source: 'github', language: 'de' })
  const worker = await mountWorker(main, { host: h })
  const choice = await worker.request('tickets.projects', { key: 'acme/web#12' })
  assert.equal(choice.suggested, 'p2')
  const s = await worker.request('flows.start', { key: 'acme/web#12', projectId: 'p2', depth: 'plan' })
  assert.match((h.callsOf('agent.launch')[0] as { prompt: string }).prompt, /Schritt 1 von 2: Spezifikation\. .*Keine Fragerunde/)
  assert.equal(flowOf(s).position, 'spec')
  assert.match(flowOf(s).statusHint ?? '', /kein Label „In Progress“/)
  assert.ok(h.callsOf('workspace.create').some((c) => (c as { name: string }).name === 'issue-12-blaue-taste'))
  await worker.deactivate()
})

test('no project: Ardea adds its own folder once; one step without Git; closing writes the result and moves the ticket to done', async () => {
  const { files, commands, comments, transitions } = fakes()
  let added = false
  const inboxProject = { id: 'pa', name: 'Ardea', kind: 'folder', hostId: 'local', path: '/home/me/Ardea' }
  const h = mockHost({
    settings: { source: 'jira-cloud', jiraUrl: 'https://acme.atlassian.net' },
    secrets: { jiraToken: 'tok', jiraEmail: 'me@example.com' },
    storage: { setupSaved: true },
    results: {
      'project.list': () => ({ projects: added ? [...PROJECTS, inboxProject] : PROJECTS, truncated: false }),
      'workspace.list': {
        workspaces: [{ id: 'f1', kind: 'folder', name: 'Ardea', projectId: 'pa', path: '/home/me/Ardea', branch: null, hostId: 'local' }],
        truncated: false
      },
      'agent.launch': { terminalId: 't1' },
      'terminal.focus': { focused: true },
      'terminal.list': { terminals: [{ id: 't1' }], truncated: false },
      'terminal.close': { closed: true },
      'project.setHidden': { hostId: 'local', hidden: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true }
    }
  })
  deps.sys.run = async (cmd: string, args: string[]) => {
    commands.push([cmd, ...args].join(' '))
    if (args[0] === 'repo' && args[1] === 'add') added = true
    return { code: 0, stdout: '', stderr: '' }
  }
  const worker = await mountWorker(main, { host: h, events: ['agent.status.changed'] })

  let s = await worker.request('flows.start', { key: 'ABC-1', projectId: NO_PROJECT })
  assert.ok(commands.some((c) => c.endsWith('repo add --path /home/me/Ardea --kind folder --json')))
  assert.equal(h.callsOf('workspace.create').length, 0)
  const f = flowOf(s)
  assert.deepEqual([f.kind, f.plan, f.position, f.workspaceId, f.dir], ['folder', ['implement'], 'implement', 'f1', 'ABC-1'])
  assert.match(files.get('/home/me/Ardea/ABC-1/ticket.md') ?? '', /Please make it blue/)
  const prompt = (h.callsOf('agent.launch')[0] as { prompt: string }).prompt
  assert.match(prompt, /step 1 of 1: Do it\. Read ABC-1\/ticket\.md .*ask only if something essential is missing.*ABC-1\/result\.md/)
  assert.match(prompt, /click 'Close ticket' in the Ardea panel/)
  assert.deepEqual(transitions, ['21'])
  const choice = await worker.request('tickets.projects', { key: 'ABC-1' })
  assert.equal(choice.suggested, NO_PROJECT)
  assert.ok(!choice.projects.some((p) => p.id === 'pa')) // Ardea's folder is "no project", not a project

  await assert.rejects(worker.request('flows.close', { key: 'ABC-1' }), /Confirm all steps first/) // no result yet
  files.set('/home/me/Ardea/ABC-1/result.md', 'Dear Ms. X, …')
  s = await worker.request('flows.state')
  assert.deepEqual(s.needsYou.map((x) => x.reason), ['proposal'])

  // The last step's result is there: one press closes the ticket; the flow is gone.
  s = await worker.request('flows.close', { key: 'ABC-1', comment: true })
  assert.deepEqual(s.flows, [])
  assert.deepEqual(transitions, ['21', '41']) // "Fertig", never "In Review"
  assert.match(JSON.stringify(comments[0]), /Dear Ms\. X/)
  assert.deepEqual(h.callsOf('terminal.close'), [{ terminalId: 't1' }])
  assert.deepEqual(h.callsOf('project.setHidden'), [{ projectId: 'pa', hostId: 'local', hidden: true }]) // no flow left in ~/Ardea
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('no draft PR with uncommitted changes', async () => {
  fakes(() => ({ code: 0, stdout: ' M file.ts\n', stderr: '' }))
  const flow: Flow = {
    key: 'ABC-1', title: 't', url: 'u', workspaceId: 'w1', path: '/wt', branch: 'b', position: 'pr', createdAt: 1,
    steps: { clarify: { status: 'confirmed' }, spec: { status: 'confirmed' }, implement: { status: 'confirmed' } }
  }
  const worker = await mountWorker(main, { host: mockHost({ storage: { flows: { 'ABC-1': flow } }, results: { 'statusBar.update': { ok: true } } }) })
  await assert.rejects(worker.request('flows.pr', { key: 'ABC-1' }), /uncommitted changes/)
  await worker.deactivate()
})

test('setup: Jira Cloud needs address, email and token; disconnect deletes the secrets', async () => {
  fakes()
  const h = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const worker = await mountWorker(main, { host: h })
  assert.equal((await worker.request('setup.get')).ready, false)
  await assert.rejects(worker.request('tickets.list'), /Jira address is missing/)
  let s = await worker.request('setup.save', { source: 'jira-cloud', jiraUrl: 'acme.atlassian.net', token: 'tok' })
  assert.equal(s.ready, false) // email missing
  s = await worker.request('setup.save', { source: 'jira-cloud', email: 'me@example.com' })
  assert.equal(s.ready, true)
  assert.equal(s.jiraUrl, 'https://acme.atlassian.net')
  s = await worker.request('setup.disconnect')
  assert.equal(s.hasToken, false)
  assert.equal(s.ready, false)
  await worker.deactivate()
})

test('"The agent is asking you" at most once per 10 minutes per step', async () => {
  fakes()
  let now = 1000
  deps.now = () => now
  const h = host()
  const worker = await mountWorker(main, { host: h, events: ['agent.status.changed'] })
  await worker.request('flows.start', { key: 'ABC-1', projectId: 'p1' })
  for (let i = 0; i < 3; i++) {
    await worker.emit('agent.status.changed', ev('working'))
    await worker.emit('agent.status.changed', ev('done'))
    now += 60_000
  }
  assert.equal(h.callsOf('notifications.show').length, 1)
  now += 10 * 60_000
  await worker.emit('agent.status.changed', ev('working'))
  await worker.emit('agent.status.changed', ev('done'))
  assert.equal(h.callsOf('notifications.show').length, 2)
  await worker.deactivate()
})

test('permission modes: never skip, quoted flags removed', () => {
  assert.equal(permissionMode('bypassPermissions'), 'manual')
  assert.equal(permissionMode('default'), 'manual')
  assert.equal(permissionMode('acceptEdits'), 'acceptEdits')
  assert.equal(withPermissionMode('claude "--permission-mode" "bypassPermissions" --x', 'plan'), 'claude --x --permission-mode plan')
  assert.equal(withPermissionMode('claude --permission-mode=dontAsk --allow-dangerously-skip-permissions', 'auto'), 'claude --permission-mode auto')
})
