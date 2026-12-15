import { defineCheck } from 'orca/testing'

// `orca plugin check` draws the panel once per scenario, with the worker on a fresh host.
export default defineCheck({
  firstRun: {}
})
