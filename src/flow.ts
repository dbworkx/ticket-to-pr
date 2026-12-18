// A ticket's flow: Clarify → Spec → Implement → draft PR, or in a folder Clarify → Plan → Do it → finish.
// The person picks how many of these steps run. Pure logic without Orca: the worker stores flows,
// the panel shows them. Every step ends with a proposal the person confirms before the next starts.

export type StepId = 'clarify' | 'spec' | 'implement'

export const STEP_IDS: readonly StepId[] = ['clarify', 'spec', 'implement']

/** git: its own branch and worktree, ends with a draft PR. folder: works in a folder, ends with "finish". */
export type FlowKind = 'git' | 'folder'

/** How much happens before the work: direct does it, plan plans first, thorough clarifies and plans first. */
export type Depth = 'direct' | 'plan' | 'thorough'

export const DEPTHS: readonly Depth[] = ['direct', 'plan', 'thorough']

export const isDepth = (v: unknown): v is Depth => DEPTHS.includes(v as Depth)

export function planFor(depth: Depth): StepId[] {
  if (depth === 'direct') return ['implement']
  return depth === 'plan' ? ['spec', 'implement'] : [...STEP_IDS]
}

/** A Git project gets the full round, anything else is often a small task. */
export const defaultDepth = (kind: FlowKind): Depth => (kind === 'git' ? 'thorough' : 'direct')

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
  /** Absent in flows from before folders: git. */
  kind?: FlowKind
  /** The steps this flow runs, in order; absent: all three. Steps outside it stay open. */
  plan?: StepId[]
  /** Ardea's files, relative to `path`; absent: .ardea */
  dir?: string
  steps: Record<StepId, StepState>
  prUrl?: string
  /** The branch the PR goes into, e.g. main. */
  prBase?: string
  /** The PR link was written to the ticket. */
  linked?: boolean
  /** After the merge: what was done is in the ticket, so a retry does not write it twice. */
  mergeNoted?: boolean
  /** Why the ticket status was not changed, if it was not. */
  statusHint?: string
  /** The ticket's status before Ardea moved it, so cancelling can move it back. */
  statusBefore?: string
  error?: string
  createdAt: number
}

type FlowShape = Pick<Flow, 'kind' | 'plan' | 'dir'>

export const flowKind = (f: FlowShape): FlowKind => f.kind ?? 'git'

export const flowPlan = (f: FlowShape): StepId[] => (f.plan?.length ? f.plan : [...STEP_IDS])

export const flowDir = (f: FlowShape): string => f.dir ?? '.ardea'

const GIT_FILES: Record<StepId, string> = { clarify: 'clarify.md', spec: 'spec.md', implement: 'implement.md' }
const TASK_FILES: Record<StepId, string> = { clarify: 'clarify.md', spec: 'plan.md', implement: 'result.md' }

/** A step's result file, relative to the flow's path. */
export const stepFile = (f: FlowShape, id: StepId): string => `${flowDir(f)}/${(flowKind(f) === 'git' ? GIT_FILES : TASK_FILES)[id]}`

export const ticketFilePath = (f: FlowShape): string => `${flowDir(f)}/ticket.md`

/** The files of a flow that the panel may open. */
export const flowFiles = (f: FlowShape): string[] => [ticketFilePath(f), ...STEP_IDS.map((id) => stepFile(f, id))]

/** A ticket key as a folder name: ABC-12 stays, owner/repo#12 becomes owner-repo-12. */
export const keyFolder = (key: string): string => key.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'ticket'

export function nextStep(f: FlowShape, id: StepId): StepId | null {
  const plan = flowPlan(f)
  const i = plan.indexOf(id)
  return i < 0 ? null : (plan[i + 1] ?? null)
}

export const isStep = (p: FlowPosition): p is StepId => p !== 'pr' && p !== 'done'

export function newFlow(input: {
  key: string
  title: string
  url: string
  workspaceId: string
  path: string
  branch: string
  kind?: FlowKind
  plan?: StepId[]
  dir?: string
  now: number
}): Flow {
  const { now, ...rest } = input
  return {
    ...rest,
    createdAt: now,
    position: flowPlan(rest)[0],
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
    position: nextStep(flow, id) ?? 'pr',
    steps: { ...flow.steps, [id]: { ...step, status: 'confirmed', endedAt: step.endedAt ?? now } }
  }
}

export function prCreated(flow: Flow, url: string): Flow {
  return { ...without(flow, 'error'), position: 'done', prUrl: url }
}

/** A flow without Git can be closed once the last step's result is there. */
export function readyToClose(flow: Flow): boolean {
  if (flowKind(flow) === 'git') return false
  if (flow.position === 'pr' || flow.position === 'done') return true
  const plan = flowPlan(flow)
  return flow.position === plan[plan.length - 1] && flow.steps[flow.position].status === 'proposal'
}

/** Does the current step run in this terminal? Earlier steps no longer count. */
export function stepForTerminal(flow: Flow, terminalId: string): StepId | null {
  if (!isStep(flow.position)) return null
  return flow.steps[flow.position].terminalId === terminalId ? flow.position : null
}

/** `pr`: create the draft PR; `finish`: finish a folder flow. */
export type NeedsYou = { key: string; title: string; kind: FlowKind; reason: 'pr' | 'finish' | 'asking' | 'proposal'; step?: StepId }

/** What waits for the person right now. */
export function needsYou(flows: readonly Flow[]): NeedsYou[] {
  const out: NeedsYou[] = []
  for (const f of flows) {
    if (f.position === 'done') continue
    const kind = flowKind(f)
    if (f.position === 'pr') {
      out.push({ key: f.key, title: f.title, kind, reason: kind === 'git' ? 'pr' : 'finish' })
      continue
    }
    const status = f.steps[f.position].status
    if (status === 'asking' || status === 'proposal') out.push({ key: f.key, title: f.title, kind, reason: status, step: f.position })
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
