// Ardea's worker: connects tickets with Orca workspaces and agents.
// Orca starts it on the first panel request, on events and on hooks, and restarts it when a file
// changes. That is why all state lives in orca.storage, not in memory.
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  confirmStep,
  isStep,
  needsYou,
  newFlow,
  onAgentState,
  prCreated,
  startStep,
  stepFile,
  stepForTerminal,
  without,
  workspaceName,
  type Flow,
  type StepId
} from './flow'
import { lang, translator, type Lang, type T } from './i18n'
import { prBody, prTitle, stepPrompt, stepTitle, ticketFile } from './prompts'
import type { ProjectChoice, Setup, State } from './protocol'
import { createGitHub, repoFromRemote } from './providers/github'
import { normalizeFilter } from './providers/filter'
import { createJira, normalizeUrl } from './providers/jira'
import { statusNames } from './providers/status'
import type { SourceId, Ticket, TicketDetail, TicketSource } from './providers/types'
import { sys } from './system'

/** Swappable for tests. */
export const deps = {
  sys,
  fetch: ((...args) => globalThis.fetch(...args)) as typeof globalThis.fetch,
  now: () => Date.now()
}

const FLOWS = 'flows'
/** Ticket group (Jira project key or GitHub repo) → Orca project id chosen last time. */
const PROJECT_FOR = 'projectFor'
const SETUP_SAVED = 'setupSaved'
const AGENT = 'claude'
const DEFAULT_JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'
const SOURCES: readonly SourceId[] = ['jira-cloud', 'jira-datacenter', 'github']

const sourceId = (v: unknown): SourceId => (SOURCES.includes(v as SourceId) ? (v as SourceId) : 'jira-cloud')
const sourceName = (s: SourceId) => (s === 'github' ? 'GitHub' : 'Jira')
const isLocal = (hostId: string | null) => !hostId || hostId === 'local'

function fail(message: string): never {
  throw new Error(message)
}

export default function activate(orca: OrcaWorkerApi): void {
  // ---------- Settings and secrets ----------

  async function config() {
    const s = await orca.settings.get()
    const str = (k: string, d: string) => (typeof s[k] === 'string' ? (s[k] as string) : d)
    const language: Lang = lang(s.language)
    return {
      source: sourceId(s.source),
      jiraUrl: normalizeUrl(str('jiraUrl', '')),
      jql: str('jql', '').trim() || DEFAULT_JQL,
      // Left empty means "change nothing", so no fallback here.
      statusStart: str('statusStart', 'In Progress'),
      statusReview: str('statusReview', 'In Review'),
      permissionMode: permissionMode(str('permissionMode', 'manual')),
      language,
      t: translator(language)
    }
  }
  type Config = Awaited<ReturnType<typeof config>>

  /** For the hook, which must decide quickly. */
  let mode: PermissionMode = 'manual'
  const ardeaWorkspaces = new Set<string>()

  async function setup(): Promise<Setup> {
    const c = await config()
    const hasToken = Boolean(await orca.secrets.get('jiraToken'))
    const hasEmail = Boolean(await orca.secrets.get('jiraEmail'))
    const saved = (await orca.storage.get(SETUP_SAVED)) === true
    const jiraReady = Boolean(c.jiraUrl) && hasToken && (c.source !== 'jira-cloud' || hasEmail)
    return {
      source: c.source,
      jiraUrl: c.jiraUrl,
      hasToken,
      hasEmail,
      ready: saved && (c.source === 'github' || jiraReady),
      language: c.language
    }
  }

  async function source(c: Config): Promise<TicketSource> {
    const t = c.t
    if (c.source === 'github') return createGitHub({ gh: (args) => deps.sys.run('gh', args, homedir()), t })
    if (!c.jiraUrl) fail(t('setup.missingUrl'))
    const token = (await orca.secrets.get('jiraToken')) ?? fail(t('setup.missingToken'))
    const cloud = c.source === 'jira-cloud'
    const email = cloud ? ((await orca.secrets.get('jiraEmail')) ?? fail(t('setup.missingEmail'))) : undefined
    return createJira({ kind: cloud ? 'cloud' : 'datacenter', baseUrl: c.jiraUrl, email, token, jql: c.jql, t, fetch: deps.fetch })
  }

  // ---------- Ticket status ----------

  /** Sets the ticket status if the ticket system allows it in one step; otherwise a hint. Never blocks the flow. */
  async function syncStatus(flow: Flow, src: TicketSource, ticket: TicketDetail, setting: string, other: string, t: T): Promise<Flow> {
    const rest = without(flow, 'statusHint')
    const targets = statusNames(setting)
    if (!targets.length) return rest
    try {
      const r = await src.setStatus(ticket, targets, statusNames(other))
      if (r.kind === 'moved') orca.log(`${flow.key}: "${r.from}" → "${r.to}"`)
      if (r.kind === 'noDirect') return { ...rest, statusHint: t('status.noDirect', { key: flow.key, current: r.current, target: r.target }) }
      if (r.kind === 'noLabel') return { ...rest, statusHint: t('status.noLabel', { target: r.target, repo: r.repo }) }
      return rest
    } catch (e) {
      return { ...rest, statusHint: t('status.failed', { message: (e as Error).message }) }
    }
  }

  // ---------- Storing flows (one after another, so nothing overwrites anything) ----------

  let queue: Promise<unknown> = Promise.resolve()
  function serial<R>(fn: () => Promise<R>): Promise<R> {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  function remember(flows: Record<string, Flow>): void {
    ardeaWorkspaces.clear()
    for (const f of Object.values(flows)) ardeaWorkspaces.add(f.workspaceId)
  }

  async function loadFlows(): Promise<Record<string, Flow>> {
    const v = await orca.storage.get(FLOWS)
    const flows = v && typeof v === 'object' && !Array.isArray(v) ? (v as unknown as Record<string, Flow>) : {}
    remember(flows)
    return flows
  }

  async function saveFlows(flows: Record<string, Flow>): Promise<void> {
    await orca.storage.set(FLOWS, flows as never)
    remember(flows)
  }

  function toState(flows: Record<string, Flow>): State {
    const list = Object.values(flows).sort((a, b) => b.createdAt - a.createdAt)
    return { flows: list, needsYou: needsYou(list) }
  }

  async function broadcast(flows: Record<string, Flow>): Promise<State> {
    const state = toState(flows)
    orca.panels.post('flows.changed', state)
    const { t, language } = await config()
    const n = state.needsYou.length
    const reason = (x: State['needsYou'][number]) =>
      x.reason === 'pr' ? t('needs.pr') : t(x.reason === 'asking' ? 'needs.asking' : 'needs.proposal', { step: stepTitle(language, x.step ?? 'clarify') })
    await orca.host
      .call('statusBar.update', {
        id: 'needs',
        text: t('statusbar.text', { n }),
        tone: 'accent',
        tooltip: state.needsYou.map((x) => `${x.key}: ${reason(x)}`).join('\n') || 'Ardea',
        visible: n > 0
      })
      .catch(() => undefined)
    return state
  }

  function getFlow(flows: Record<string, Flow>, key: string, t: T): Flow {
    return flows[key] ?? fail(t('flow.none', { key }))
  }

  // ---------- Projects ----------

  async function gitProjects() {
    const { projects } = await orca.host.call('project.list', {})
    return projects.filter((p) => p.kind === 'git' && !p.hidden)
  }

  async function rememberedProjects(): Promise<Record<string, string>> {
    const v = await orca.storage.get(PROJECT_FOR)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {}
  }

  /** The local project whose origin is this GitHub repo. */
  async function projectByRemote(projects: Awaited<ReturnType<typeof gitProjects>>, repo: string): Promise<string | null> {
    for (const p of projects) {
      if (!isLocal(p.hostId)) continue
      const r = await deps.sys.run('git', ['remote', 'get-url', 'origin'], p.path, 10_000)
      if (r.code === 0 && repoFromRemote(r.stdout)?.toLowerCase() === repo.toLowerCase()) return p.id
    }
    return null
  }

  async function projectChoice(ticket: Ticket): Promise<ProjectChoice> {
    const projects = await gitProjects()
    const remembered = (await rememberedProjects())[ticket.group]
    let suggested = projects.find((p) => p.id === remembered)?.id ?? null
    if (!suggested && ticket.repo) suggested = await projectByRemote(projects, ticket.repo)
    if (!suggested && projects.length === 1) suggested = projects[0].id
    return { projects: projects.map((p) => ({ id: p.id, name: p.name })), suggested }
  }

  // ---------- Steps ----------

  async function launchStep(flow: Flow, step: StepId, c: Config): Promise<Flow> {
    mode = c.permissionMode
    const { terminalId } = await orca.host.call('agent.launch', {
      workspaceId: flow.workspaceId,
      agent: AGENT,
      prompt: stepPrompt(c.language, step, flow.key, sourceName(c.source))
    })
    return startStep(flow, step, terminalId, deps.now())
  }

  function resultExists(flow: Flow, step: StepId): Promise<boolean> {
    return deps.sys.exists(join(flow.path, stepFile(step)))
  }

  /**
   * Re-checks steps whose result may have arrived unnoticed, e.g. while Orca restarted or when the
   * person kept working with the agent in the terminal.
   */
  async function recheck(flows: Record<string, Flow>): Promise<boolean> {
    let changed = false
    for (const f of Object.values(flows)) {
      if (!isStep(f.position)) continue
      const status = f.steps[f.position].status
      if (status !== 'asking' && status !== 'running') continue
      if (await resultExists(f, f.position)) {
        flows[f.key] = onAgentState(f, f.position, 'done', true, deps.now())
        changed = true
      }
    }
    return changed
  }

  /** Loads, changes, saves and announces one flow in one go. */
  function change(key: string, fn: (flow: Flow, c: Config) => Promise<Flow | null>) {
    return serial(async () => {
      const c = await config()
      const flows = await loadFlows()
      const next = await fn(getFlow(flows, key, c.t), c)
      if (next) flows[key] = next
      else delete flows[key]
      await saveFlows(flows)
      return broadcast(flows)
    })
  }

  // ---------- Panel requests ----------

  orca.panels.handle('setup.get', () => setup())

  orca.panels.handle('setup.save', async (input) => {
    await orca.settings.set('source', sourceId(input.source))
    if (input.jiraUrl !== undefined) await orca.settings.set('jiraUrl', normalizeUrl(input.jiraUrl))
    if (input.email?.trim()) await orca.secrets.set('jiraEmail', input.email.trim())
    if (input.token?.trim()) await orca.secrets.set('jiraToken', input.token.trim())
    await orca.storage.set(SETUP_SAVED, true)
    return setup()
  })

  orca.panels.handle('setup.language', async ({ language }) => {
    await orca.settings.set('language', lang(language))
    return setup()
  })

  orca.panels.handle('setup.disconnect', async () => {
    await orca.secrets.delete('jiraToken')
    await orca.secrets.delete('jiraEmail')
    await orca.storage.set(SETUP_SAVED, false)
    return setup()
  })

  orca.panels.handle('tickets.list', async (input) => (await source(await config())).list(normalizeFilter(input?.filter)))

  orca.panels.handle('tickets.get', async ({ key }) => (await source(await config())).get(key))

  orca.panels.handle('browse.children', async ({ mode, parent, filter }) =>
    (await source(await config())).children(mode === 'boards' ? 'boards' : 'projects', typeof parent === 'string' ? parent : null, normalizeFilter(filter))
  )

  orca.panels.handle('browse.search', async ({ query, filter }) =>
    (await source(await config())).search(String(query ?? '').slice(0, 200), normalizeFilter(filter))
  )

  orca.panels.handle('tickets.projects', async ({ key }) => projectChoice(await (await source(await config())).get(key)))

  orca.panels.handle('flows.state', () =>
    serial(async () => {
      const flows = await loadFlows()
      if (!(await recheck(flows))) return toState(flows)
      await saveFlows(flows)
      return broadcast(flows)
    })
  )

  orca.panels.handle('flows.start', ({ key, projectId }) =>
    serial(async () => {
      const c = await config()
      const t = c.t
      const flows = await loadFlows()
      if (flows[key]) fail(t('flow.exists', { key }))
      const src = await source(c)
      const ticket = await src.get(key)

      const project = (await gitProjects()).find((p) => p.id === projectId) ?? fail(t('flow.noProject'))
      if (!isLocal(project.hostId)) fail(t('flow.remote', { name: project.name }))
      await orca.storage.set(PROJECT_FOR, { ...(await rememberedProjects()), [ticket.group]: project.id })

      const name = workspaceName(ticket.branchKey, ticket.title)
      const { workspaceId } = await orca.host.call('workspace.create', {
        projectId: project.id,
        ...(project.hostId ? { hostId: project.hostId } : {}),
        name,
        open: true
      })
      const { workspaces } = await orca.host.call('workspace.list', {})
      const ws =
        workspaces.find((w) => w.id === workspaceId) ??
        workspaces.find((w) => w.name === name && w.projectId === project.id) ??
        fail(t('flow.wsMissing'))

      await deps.sys.excludeArdea(ws.path)
      await deps.sys.write(join(ws.path, '.ardea', 'ticket.md'), ticketFile(c.language, ticket, sourceName(c.source)))

      const flow = newFlow({
        key: ticket.key,
        title: ticket.title,
        url: ticket.url,
        workspaceId,
        path: ws.path,
        branch: ws.branch ?? name,
        now: deps.now()
      })
      flows[key] = flow
      await saveFlows(flows) // before the launch: the hook must already know the workspace
      flows[key] = await syncStatus(await launchStep(flow, 'clarify', c), src, ticket, c.statusStart, c.statusReview, t)
      await saveFlows(flows)
      return broadcast(flows)
    })
  )

  orca.panels.handle('flows.confirm', ({ key }) =>
    change(key, async (flow, c) => {
      if (!isStep(flow.position) || flow.steps[flow.position].status !== 'proposal') fail(c.t('flow.nothingToConfirm'))
      const next = confirmStep(flow, deps.now())
      return isStep(next.position) ? launchStep(next, next.position, c) : next
    })
  )

  orca.panels.handle('flows.restart', ({ key }) =>
    change(key, async (flow, c) => {
      if (!isStep(flow.position)) fail(c.t('flow.noStep'))
      return launchStep(flow, flow.position, c)
    })
  )

  orca.panels.handle('flows.pr', ({ key }) =>
    change(key, async (flow, c) => {
      const t = c.t
      if (flow.position !== 'pr') fail(t('flow.confirmFirst'))
      const cwd = flow.path

      const status = await deps.sys.run('git', ['status', '--porcelain'], cwd)
      if (status.code !== 0) fail(t('flow.gitStatus', { message: status.stderr.trim() }))
      if (status.stdout.trim()) fail(t('flow.uncommitted'))

      const push = await deps.sys.run('git', ['push', '-u', 'origin', 'HEAD'], cwd)
      if (push.code !== 0) fail(t('flow.push', { message: push.stderr.trim() }))

      const src = await source(c).catch(() => null)
      const reference = src ? src.prReference(flow) : `${flow.key}: ${flow.url}`
      const body = prBody(
        c.language,
        reference,
        await deps.sys.read(join(cwd, stepFile('spec'))),
        await deps.sys.read(join(cwd, stepFile('implement')))
      )
      const bodyFile = join(cwd, '.ardea', 'pr.md')
      await deps.sys.write(bodyFile, body)

      const created = await deps.sys.run('gh', ['pr', 'create', '--draft', '--title', prTitle(flow.key, flow.title), '--body-file', bodyFile], cwd)
      let url = findPrUrl(created.stdout)
      if (!url) {
        // The branch may already have a PR: then take that one.
        const existing = await deps.sys.run('gh', ['pr', 'view', '--json', 'url', '--jq', '.url'], cwd)
        url = findPrUrl(existing.stdout)
      }
      if (!url) fail(t('flow.pr', { message: (created.stderr || created.stdout).trim() }))

      // The PR exists: finish the flow even if the ticket system is unreachable.
      const done = prCreated(flow, url)
      if (!src) return done
      const ticket = await src.get(flow.key).catch(() => null)
      return ticket ? syncStatus(done, src, ticket, c.statusReview, c.statusStart, t) : done
    })
  )

  orca.panels.handle('flows.link', ({ key }) =>
    change(key, async (flow, c) => {
      if (!flow.prUrl) fail(c.t('flow.noPr'))
      if (flow.linked) fail(c.t('flow.linked'))
      await (await source(c)).comment(key, c.t('comment.pr', { url: flow.prUrl }))
      return { ...flow, linked: true }
    })
  )

  orca.panels.handle('flows.forget', ({ key }) => change(key, async () => null))

  orca.panels.handle('flows.open', async ({ key }) => {
    const flow = getFlow(await loadFlows(), key, (await config()).t)
    await orca.host.call('workspace.open', { workspaceId: flow.workspaceId })
    const terminalId = isStep(flow.position) ? flow.steps[flow.position].terminalId : undefined
    if (terminalId) await orca.host.call('terminal.focus', { terminalId }).catch(() => undefined)
    return { ok: true as const }
  })

  orca.panels.handle('flows.openFile', async ({ key, file }) => {
    const { t } = await config()
    const flow = getFlow(await loadFlows(), key, t)
    if (!file.startsWith('.ardea/') || file.includes('..')) fail(t('flow.onlyArdeaFiles'))
    await orca.host.call('workspace.open', { workspaceId: flow.workspaceId })
    await orca.host.call('editor.open', { workspaceId: flow.workspaceId, path: file })
    return { ok: true as const }
  })

  // ---------- Events ----------

  /** "The agent is asking you" at most every 10 minutes per step: agents ask a lot while clarifying. */
  const ASK_NOTIFY_GAP = 10 * 60_000
  const lastAskNotify = new Map<string, number>()
  function askNotifyDue(key: string, step: StepId): boolean {
    const id = `${key}:${step}`
    const now = deps.now()
    const last = lastAskNotify.get(id)
    if (last !== undefined && now - last < ASK_NOTIFY_GAP) return false
    lastAskNotify.set(id, now)
    return true
  }

  orca.events.on('agent.status.changed', (e) =>
    serial(async () => {
      const terminalId = e.terminalId
      if (!terminalId) return
      const flows = await loadFlows()
      const flow = Object.values(flows).find((f) => stepForTerminal(f, terminalId))
      const step = flow && stepForTerminal(flow, terminalId)
      if (!flow || !step) return
      const state = e.mainAgent?.state ?? e.state
      const before = flow.steps[step].status
      const exists = state !== 'working' && (await resultExists(flow, step))
      let after = onAgentState(flow, step, state, exists, deps.now())
      const status = after.steps[step].status
      if (status === before) return
      // "Proposal ready" once per run: an agent that keeps working after writing would announce it twice.
      const firstProposal = status === 'proposal' && !flow.steps[step].notified
      if (firstProposal) after = { ...after, steps: { ...after.steps, [step]: { ...after.steps[step], notified: true } } }
      flows[flow.key] = after
      await saveFlows(flows)
      await broadcast(flows)
      if (firstProposal || (status === 'asking' && askNotifyDue(flow.key, step))) {
        const { t, language } = await config()
        const title = `${flow.key}: ${t(status === 'asking' ? 'notify.asking' : 'notify.proposal')}`
        await orca.host
          .call('notifications.show', { title, body: `${stepTitle(language, step)} – ${flow.title}` })
          .catch((err) => orca.log(`Notification failed: ${(err as Error).message}`))
      }
    })
  )

  orca.events.on('workspace.removed', (e) =>
    serial(async () => {
      const flows = await loadFlows()
      const { t } = await config()
      let changed = false
      for (const f of Object.values(flows)) {
        if (f.workspaceId === e.workspaceId || f.workspaceId === e.workspaceListId || f.path === e.path) {
          flows[f.key] = { ...f, error: t('flow.workspaceRemoved') }
          changed = true
        }
      }
      if (!changed) return
      await saveFlows(flows)
      await broadcast(flows)
    })
  )

  // ---------- Launching Ardea's agents ----------
  // Orca may start Claude with --dangerously-skip-permissions. Ardea's flow is "propose, then
  // confirm", so in Ardea's workspaces Claude asks as the permission-mode setting says.

  orca.hooks.on('agent.launch.before', (event, next) => {
    if (event.agent !== AGENT || !event.workspaceId || !ardeaWorkspaces.has(event.workspaceId)) return
    return next({ ...event, command: withPermissionMode(event.command, mode) })
  })

  orca.settings.onDidChange(() =>
    void serial(async () => {
      const c = await config()
      mode = c.permissionMode
      orca.panels.post('setup.changed', await setup())
      await broadcast(await loadFlows())
    }).catch((e) => orca.log(`Settings: ${(e as Error).message}`))
  )

  // On start: load state so the hook and the status bar are right at once.
  void serial(async () => {
    mode = (await config()).permissionMode
    await broadcast(await loadFlows())
  }).catch((e) => orca.log(`Start: ${(e as Error).message}`))
}

/** Claude Code's permission modes that fit "propose, then confirm". Not "bypassPermissions" or "dontAsk": nobody would be asked. */
const PERMISSION_MODES = ['manual', 'acceptEdits', 'auto', 'plan'] as const
export type PermissionMode = (typeof PERMISSION_MODES)[number]

export function permissionMode(value: string): PermissionMode {
  if (value === 'default') return 'manual'
  return (PERMISSION_MODES as readonly string[]).includes(value) ? (value as PermissionMode) : 'manual'
}

/**
 * Sets the permission mode in Claude's launch command: removes flags that turn off questions or set
 * another mode (also quoted, as Orca writes them) and appends the mode.
 */
export function withPermissionMode(command: string, mode: PermissionMode): string {
  const q = `['"]?`
  const end = `${q}(?=\\s|$)`
  const cleaned = command
    .replace(new RegExp(`\\s+${q}--(?:allow-)?dangerously-skip-permissions${end}`, 'g'), '')
    .replace(new RegExp(`\\s+${q}--permission-mode=[A-Za-z]+${end}`, 'g'), '')
    .replace(new RegExp(`\\s+${q}--permission-mode${q}\\s+${q}[A-Za-z]+${end}`, 'g'), '')
  return `${cleaned} --permission-mode ${mode}`
}

export function findPrUrl(text: string): string | null {
  const m = text.match(/https:\/\/\S+\/pull\/\d+/)
  return m ? m[0] : null
}
