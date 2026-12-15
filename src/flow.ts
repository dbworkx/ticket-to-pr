// A ticket's flow: Clarify → Spec → Implement → draft PR.
// Pure logic without Orca: the worker stores flows, the panel shows them.
// Every step ends with a proposal the person confirms before the next step starts.

export type StepId = 'clarify' | 'spec' | 'implement'

export const STEPS: readonly { id: StepId; file: string }[] = [
  { id: 'clarify', file: '.ardea/clarify.md' },
  { id: 'spec', file: '.ardea/spec.md' },
  { id: 'implement', file: '.ardea/implement.md' }
]

/**
 * open: not started · running: the agent works · asking: the agent waits for an answer ·
 * proposal: the result is there and needs confirming · confirmed: done
 */
export type StepStatus = 'open' | 'running' | 'asking' | 'proposal' | 'confirmed'

export type StepState = {
  status: StepStatus
  terminalId?: string
  startedAt?: number
  endedAt?: number
  /** "Proposal ready" was announced for this run; announced once per run. */
  notified?: boolean
}

/** A step, "pr" (ready for the draft PR) or "done". */
export type FlowPosition = StepId | 'pr' | 'done'

export type Flow = {
  key: string
  title: string
  url: string
  workspaceId: string
  path: string
  branch: string
  position: FlowPosition
  steps: Record<StepId, StepState>
  prUrl?: string
  /** The PR link was written to the ticket. */
  linked?: boolean
  /** Why the ticket status was not changed, if it was not. */
  statusHint?: string
  error?: string
  createdAt: number
}

export function stepFile(id: StepId): string {
  const info = STEPS.find((s) => s.id === id)
  if (!info) throw new Error(`Unknown step: ${id}`)
  return info.file
}

export function nextStep(id: StepId): StepId | null {
  const i = STEPS.findIndex((s) => s.id === id)
  return STEPS[i + 1]?.id ?? null
}

export const isStep = (p: FlowPosition): p is StepId => p !== 'pr' && p !== 'done'

export function newFlow(input: {
  key: string
  title: string
  url: string
  workspaceId: string
  path: string
  branch: string
  now: number
}): Flow {
  const { now, ...rest } = input
  return {
    ...rest,
    createdAt: now,
    position: 'clarify',
    steps: { clarify: { status: 'open' }, spec: { status: 'open' }, implement: { status: 'open' } }
  }
}

/** Without one field: Orca stores plain JSON only, where `undefined` is not allowed. */
export function without<T extends object, K extends keyof T>(obj: T, key: K): Omit<T, K> {
  const { [key]: _drop, ...rest } = obj
  return rest
}

export function startStep(flow: Flow, id: StepId, terminalId: string, now: number): Flow {
  return {
    ...without(flow, 'error'),
    position: id,
    steps: { ...flow.steps, [id]: { status: 'running', terminalId, startedAt: now } }
  }
}

export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

/**
 * An agent changed its state. Once it stops working, the result file decides:
 * if it is there, that is a proposal; otherwise the agent waits for an answer.
 */
export function onAgentState(flow: Flow, id: StepId, state: AgentState, resultExists: boolean, now: number): Flow {
  const step = flow.steps[id]
  if (step.status === 'confirmed' || step.status === 'open') return flow
  const status: StepStatus = state === 'working' ? 'running' : resultExists ? 'proposal' : 'asking'
  if (status === step.status) return flow
  const next: StepState = status === 'proposal' ? { ...step, status, endedAt: now } : { ...without(step, 'endedAt'), status }
  return { ...flow, steps: { ...flow.steps, [id]: next } }
}

/** The person confirms the current step's proposal. */
export function confirmStep(flow: Flow, now: number): Flow {
  const id = flow.position
  if (!isStep(id) || flow.steps[id].status !== 'proposal') throw new Error('Nothing to confirm.')
  const step = flow.steps[id]
  return {
    ...flow,
    position: nextStep(id) ?? 'pr',
    steps: { ...flow.steps, [id]: { ...step, status: 'confirmed', endedAt: step.endedAt ?? now } }
  }
}

export function prCreated(flow: Flow, url: string): Flow {
  return { ...without(flow, 'error'), position: 'done', prUrl: url }
}

/** Does the current step run in this terminal? Earlier steps no longer count. */
export function stepForTerminal(flow: Flow, terminalId: string): StepId | null {
  if (!isStep(flow.position)) return null
  return flow.steps[flow.position].terminalId === terminalId ? flow.position : null
}

export type NeedsYou = { key: string; title: string; reason: 'pr' | 'asking' | 'proposal'; step?: StepId }

/** What waits for the person right now. */
export function needsYou(flows: readonly Flow[]): NeedsYou[] {
  const out: NeedsYou[] = []
  for (const f of flows) {
    if (f.position === 'done') continue
    if (f.position === 'pr') {
      out.push({ key: f.key, title: f.title, reason: 'pr' })
      continue
    }
    const status = f.steps[f.position].status
    if (status === 'asking' || status === 'proposal') out.push({ key: f.key, title: f.title, reason: status, step: f.position })
  }
  return out
}

/** Branch and workspace name from the ticket's branch key and title, e.g. "ABC-12-make-the-button-blue". */
export function workspaceName(branchKey: string, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, 5)
    .join('-')
  return slug ? `${branchKey}-${slug}` : branchKey
}
