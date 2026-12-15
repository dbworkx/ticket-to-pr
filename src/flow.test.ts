import { assert, test } from 'orca/testing'
import { confirmStep, needsYou, newFlow, onAgentState, prCreated, startStep, stepForTerminal, workspaceName } from './flow'

const base = () => newFlow({ key: 'ABC-1', title: 'Resize', url: 'u', workspaceId: 'w1', path: '/tmp/w1', branch: 'b', now: 1 })

test('a flow goes step by step to the PR', () => {
  let f = startStep(base(), 'clarify', 't1', 2)
  assert.equal(f.steps.clarify.status, 'running')
  assert.equal(stepForTerminal(f, 't1'), 'clarify')

  f = onAgentState(f, 'clarify', 'done', false, 3)
  assert.equal(f.steps.clarify.status, 'asking')
  assert.deepEqual(needsYou([f]), [{ key: 'ABC-1', title: 'Resize', reason: 'asking', step: 'clarify' }])

  f = onAgentState(f, 'clarify', 'working', false, 4)
  assert.equal(f.steps.clarify.status, 'running')
  assert.deepEqual(needsYou([f]), [])

  f = onAgentState(f, 'clarify', 'done', true, 5)
  assert.equal(f.steps.clarify.status, 'proposal')
  assert.equal(f.steps.clarify.endedAt, 5)

  f = confirmStep(f, 6)
  assert.equal(f.position, 'spec')
  assert.equal(f.steps.clarify.status, 'confirmed')
  assert.equal(stepForTerminal(f, 't1'), null)

  f = confirmStep(onAgentState(startStep(f, 'spec', 't2', 7), 'spec', 'done', true, 8), 9)
  f = confirmStep(onAgentState(startStep(f, 'implement', 't3', 10), 'implement', 'waiting', true, 11), 12)
  assert.equal(f.position, 'pr')
  assert.deepEqual(needsYou([f]).map((x) => x.reason), ['pr'])

  f = prCreated(f, 'https://github.com/o/r/pull/1')
  assert.equal(f.position, 'done')
  assert.deepEqual(needsYou([f]), [])
})

test('confirming needs a proposal; a confirmed step stays confirmed', () => {
  const running = startStep(base(), 'clarify', 't1', 2)
  assert.throws(() => confirmStep(running, 3))
  const confirmed = confirmStep(onAgentState(running, 'clarify', 'done', true, 3), 4)
  assert.equal(onAgentState(confirmed, 'clarify', 'working', false, 5), confirmed)
})

test('workspace names from key and title', () => {
  assert.equal(workspaceName('ABC-12', 'The PSA value is not shown correctly in Word'), 'ABC-12-the-psa-value-is-not')
  assert.equal(workspaceName('X-1', 'Größe ändern!'), 'X-1-groesse-aendern')
  assert.equal(workspaceName('issue-3', 'Café crème'), 'issue-3-cafe-creme')
  assert.equal(workspaceName('X-2', '???'), 'X-2')
})
