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
      'tickets.projects': () => ({ projects: [{ id: 'p1', name: 'app' }, { id: 'p2', name: 'web' }], suggested: null }),
      'flows.start': (input: unknown) => {
        started = input
        return (state = { flows: [flow('running')], needsYou: [] })
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'Make the button blue' })
  assert.equal(view.find({ text: 'Start flow' })?.props.disabled, true) // no project chosen yet
  await view.select({ label: 'Orca project' }, 'p2')
  await view.press({ text: 'Start flow' })
  assert.deepEqual(started, { key: 'ABC-1', projectId: 'p2' })
  assert.ok(view.find({ text: 'Go to the agent' }))

  state = { flows: [flow('proposal')], needsYou: [{ key: 'ABC-1', title: TICKET.title, reason: 'proposal', step: 'clarify' }] }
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
