import { assert, test } from 'orca/testing'
import { dueState, isUrgent } from './due'

test('due dates count calendar days in local time', () => {
  const today = new Date(2026, 11, 15, 23, 30) // late evening still counts as the 15th
  assert.deepEqual(dueState('2026-12-13', today), { kind: 'overdue', days: 2 })
  assert.deepEqual(dueState('2026-12-15', today), { kind: 'today', days: 0 })
  assert.deepEqual(dueState('2026-12-16', today), { kind: 'soon', days: 1 })
  assert.deepEqual(dueState('2026-12-18', today), { kind: 'soon', days: 3 })
  assert.deepEqual(dueState('2026-12-19', today), { kind: 'later', days: 4 })
  assert.deepEqual(dueState('2027-01-02T00:00:00Z', today), { kind: 'later', days: 18 }) // GitHub milestone, across the year
  assert.deepEqual(dueState('2026-03-30', new Date(2026, 2, 28)), { kind: 'soon', days: 2 }) // across a DST change
  assert.equal(dueState(undefined, today), null)
  assert.equal(dueState('soon', today), null)
  assert.equal(isUrgent(dueState('2026-12-19', today)), false)
  assert.equal(isUrgent(dueState('2026-12-01', today)), true)
})
