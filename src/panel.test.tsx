import { assert, mockHost, mount, test } from 'orca/testing'
import type { Flow, NeedsYou } from './flow'
import * as panel from './panel'
import type { Setup } from './protocol'

const SETUP: Setup = { source: 'jira-cloud', jiraUrl: 'https://acme.atlassian.net', hasToken: true, hasEmail: true, ready: true, language: 'en' }
const TICKET = { key: 'ABC-1', title: 'Make the button blue', status: 'To Do', type: 'Story', url: 'https://acme.atlassian.net/browse/ABC-1', updated: 'u', branchKey: 'ABC-1', group: 'ABC' }
const flow = (status: 'running' | 'proposal'): Flow => ({
  key: 'ABC-1', title: TICKET.title, url: TICKET.url, workspaceId: 'w1', path: '/wt', branch: 'b', position: 'clarify', createdAt: 1,
  steps: { clarify: { status, terminalId: 't1' }, spec: { status: 'open' }, implement: { status: 'open' } }
})

test('first run: choose the ticket system', async () => {
  let saved: unknown = null
  const host = mockHost({
    requests: {
      'setup.get': () => ({ ...SETUP, source: 'jira-cloud', jiraUrl: '', hasToken: false, hasEmail: false, ready: false }),
      'flows.state': () => ({ flows: [], needsYou: [] }),
      'setup.save': (input: unknown) => {
        saved = input
        return { ...SETUP, source: 'github', ready: true }
      },
      'tickets.list': () => []
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Connect your tickets' }))
  assert.ok(view.find({ label: 'API token' }))
  await view.select({ label: 'Ticket system' }, 'github')
  assert.ok(view.find({ text: /gh auth login/ }))
  await view.press({ text: 'Save and connect' })
  assert.deepEqual(saved, { source: 'github' })
  assert.ok(view.find({ text: 'My tickets' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('tickets, choose a project, start, confirm the proposal', async () => {
  let state = { flows: [] as Flow[], needsYou: [] as NeedsYou[] }
  let started: unknown = null
  const host = mockHost({
    requests: {
      'setup.get': () => SETUP,
      'flows.state': () => state,
      'tickets.list': () => [TICKET],
      'tickets.get': () => ({ ...TICKET, description: 'Please make it blue.' }),
      'tickets.projects': () => ({
        projects: [{ id: 'p1', name: 'app', kind: 'git' }, { id: 'p2', name: 'web', kind: 'git' }],
        suggested: null,
        inbox: '~/Ardea'
      }),
      'flows.start': (input: unknown) => {
        started = input
        return (state = { flows: [flow('running')], needsYou: [] })
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'Make the button blue' })
  assert.equal(view.find({ text: 'Start flow' })?.props.disabled, true) // no project chosen yet
  assert.ok(view.find({ text: /First choose where Claude works/ }))
  await view.select({ label: 'Where Claude works' }, 'p2')
  await view.press({ text: 'Start flow' })
  assert.deepEqual(started, { key: 'ABC-1', projectId: 'p2', depth: 'thorough' })
  assert.ok(view.find({ text: 'Go to the agent' }))

  state = { flows: [flow('proposal')], needsYou: [{ key: 'ABC-1', title: TICKET.title, kind: 'git', reason: 'proposal', step: 'clarify' }] }
  await view.post('flows.changed', state)
  assert.ok(view.find({ text: /Clarify is ready for review/ }))
  assert.ok(view.find({ text: 'Confirm and continue' }))

  await view.press({ label: 'Back' })
  assert.ok(view.find({ label: 'Clarify: review the proposal' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('German, and worker errors are shown', async () => {
  const host = mockHost({
    requests: {
      'setup.get': () => ({ ...SETUP, language: 'de' }),
      'flows.state': () => ({ flows: [], needsYou: [] }),
      'tickets.list': () => {
        throw new Error('Jira ist nicht erreichbar')
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Meine Tickets' }))
  assert.match(view.summary().join('\n'), /Jira ist nicht erreichbar/)
  await view.unmount()
})

test('ticket browser: projects, epics, boards and search open tickets', async () => {
  const asked: unknown[] = []
  let webFails = true
  const host = mockHost({
    requests: {
      'setup.get': () => SETUP,
      'flows.state': () => ({ flows: [], needsYou: [] }),
      'tickets.list': () => [],
      'tickets.get': () => ({ ...TICKET, description: '' }),
      'tickets.projects': () => ({ projects: [{ id: 'p1', name: 'app', kind: 'git' }], suggested: 'p1', inbox: '~/Ardea' }),
      'browse.search': () => [TICKET],
      'browse.children': (input: unknown) => {
        asked.push(input)
        const { mode, parent } = input as { mode: string; parent: string | null }
        if (mode === 'boards') return [{ id: 'board:scrum:2', label: 'Team board', icon: 'blocks' }]
        if (parent === null)
          return [
            { id: 'project:ABC', label: 'App', description: 'ABC', icon: 'folder' },
            { id: 'project:WEB', label: 'Web', description: 'WEB', icon: 'folder' }
          ]
        if (parent === 'project:WEB' && webFails) {
          webFails = false
          throw new Error('Jira answered 500')
        }
        if (parent === 'project:ABC') return [{ id: 'epic:ABC-9', label: 'Checkout', description: 'ABC-9', icon: 'layers' }]
        return [{ id: 'ticket:ABC-1', label: TICKET.title, description: 'ABC-1 · To Do', icon: 'file-text', ticket: 'ABC-1' }]
      }
    }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Tickets' }, 'browse')
  const tree = { label: 'Ticket browser' }
  const items = () => JSON.stringify(view.find(tree)?.props.items)
  assert.match(items(), /"label":"App"/)

  await view.selectItem(tree, 'projects>project:ABC') // a click on a group opens it
  await view.expand(tree, 'projects>project:ABC>epic:ABC-9')
  assert.deepEqual(view.expandedOf(tree), ['projects>project:ABC', 'projects>project:ABC>epic:ABC-9'])
  await view.selectItem(tree, 'projects>project:ABC>epic:ABC-9>ticket:ABC-1')
  assert.ok(view.find({ text: 'Start flow' }))

  await view.press({ label: 'Back' })
  assert.equal(view.valueOf({ label: 'Tickets' }), 'browse')
  assert.deepEqual(view.expandedOf(tree), ['projects>project:ABC', 'projects>project:ABC>epic:ABC-9'])

  await view.selectItem(tree, 'projects>project:WEB')
  assert.match(items(), /Could not load.*Jira answered 500/)
  await view.selectItem(tree, 'projects>project:WEB>error')
  assert.match(items(), /"key":"projects>project:WEB>ticket:ABC-1"/)

  await view.select({ label: 'Structure' }, 'boards')
  assert.match(items(), /"label":"Team board"/)
  assert.deepEqual(asked.at(-1), { mode: 'boards', parent: null, filter: { assignee: 'all', status: 'open', sort: 'updated' } })

  await view.type({ label: 'Search tickets' }, 'ABC-1', { submit: true })
  await view.press({ label: 'Make the button blue' })
  assert.ok(view.find({ text: 'Start flow' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('filter bar: the ticket system filters and sorts, type and quick text filter what is loaded', async () => {
  const lists: unknown[] = []
  const BUG = { ...TICKET, key: 'ABC-2', title: 'Crash on save', type: 'Bug' }
  const host = mockHost({
    requests: {
      'setup.get': () => SETUP,
      'flows.state': () => ({ flows: [], needsYou: [] }),
      'tickets.list': (input: unknown) => {
        lists.push(input)
        return [TICKET, BUG]
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'Make the button blue' }))
  await view.toggle({ type: 'Collapsible', label: 'Filter and sort' })
  await view.select({ label: 'Assignee' }, 'none')
  await view.select({ label: 'Sort' }, 'priority')
  assert.deepEqual(lists.at(-1), { filter: { assignee: 'none', status: 'open', sort: 'priority' } })

  const loads = lists.length
  await view.select({ label: 'Type' }, 'Bug')
  assert.equal(lists.length, loads) // the type filters what is loaded
  assert.equal(view.find({ label: 'Make the button blue' }), null)
  assert.ok(view.find({ label: 'Crash on save' }))

  await view.type({ label: 'Filter shown tickets by title or key' }, 'zzz')
  assert.ok(view.find({ text: 'No matching tickets' }))
  await view.type({ label: 'Filter shown tickets by title or key' }, 'abc-2', { replace: true })
  assert.ok(view.find({ label: 'Crash on save' }))

  await view.press({ text: 'Reset filters' })
  assert.deepEqual(lists.at(-1), { filter: { assignee: 'all', status: 'open', sort: 'updated' } })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
