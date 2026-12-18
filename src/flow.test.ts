import { assert, test } from 'orca/testing'
import { confirmStep, keyFolder, needsYou, newFlow, onAgentState, planFor, prCreated, startStep, stepFile, stepForTerminal, workspaceName } from './flow'

const base = () => newFlow({ key: 'ABC-1', title: 'Resize', url: 'u', workspaceId: 'w1', path: '/tmp/w1', branch: 'b', now: 1 })

test('a flow goes step by step to the PR', () => {
  let f = startStep(base(), 'clarify', 't1', 2)
  assert.equal(f.steps.clarify.status, 'running')
  assert.equal(stepForTerminal(f, 't1'), 'clarify')

  f = onAgentState(f, 'clarify', 'done', false, 3)
  assert.equal(f.steps.clarify.status, 'asking')
  assert.deepEqual(needsYou([f]), [{ key: 'ABC-1', title: 'Resize', kind: 'git', reason: 'asking', step: 'clarify' }])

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

test('a shorter plan skips steps; a folder flow ends with "finish", not a PR', () => {
  let f = newFlow({ key: 'ABC-2', title: 'Mail', url: 'u', workspaceId: 'f1', path: '/in', branch: '', kind: 'folder', plan: planFor('direct'), dir: 'ABC-2', now: 1 })
  assert.equal(f.position, 'implement')
  assert.equal(stepFile(f, 'implement'), 'ABC-2/result.md')
  f = confirmStep(onAgentState(startStep(f, 'implement', 't1', 2), 'implement', 'done', true, 3), 4)
  assert.equal(f.position, 'pr')
  assert.deepEqual(needsYou([f]).map((x) => x.reason), ['finish'])

  const planned = newFlow({ key: 'ABC-3', title: 'x', url: 'u', workspaceId: 'w', path: '/w', branch: 'b', plan: planFor('plan'), now: 1 })
  assert.equal(planned.position, 'spec')
  assert.equal(confirmStep(onAgentState(startStep(planned, 'spec', 't2', 2), 'spec', 'done', true, 3), 4).position, 'implement')
  assert.equal(keyFolder('acme/web#12'), 'acme-web-12')
  assert.equal(keyFolder('../x'), 'x')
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
