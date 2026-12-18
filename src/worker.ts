// Ardea's worker: connects tickets with Orca workspaces and agents.
// Orca starts it on the first panel request, on events and on hooks, and restarts it when a file
// changes. That is why all state lives in orca.storage, not in memory.
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  confirmStep,
  defaultDepth,
  flowFiles,
  flowKind,
  flowPlan,
  isDepth,
  isStep,
  keyFolder,
  needsYou,
  newFlow,
  onAgentState,
  planFor,
  prCreated,
  readyToClose,
  startStep,
  stepFile,
  stepForTerminal,
  ticketFilePath,
  without,
  workspaceName,
  type Flow,
  type FlowKind,
  type StepId
} from './flow'
import { lang, translator, type Lang, type T } from './i18n'
import { prBody, prImplementation, prTitle, stepPrompt, stepTitle, ticketFile } from './prompts'
import { NO_PROJECT, type PrInfo, type ProjectChoice, type Setup, type State } from './protocol'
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
  now: () => Date.now(),
  wait: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
  /** The folder for tickets without a project, named in the person's language when it is first made. */
  inbox: (language: Lang) => join(homedir(), language === 'de' ? 'Tickets ohne Projekt' : 'Tickets without project')
}

const FLOWS = 'flows'
/** Ticket group (Jira project key or GitHub repo) → Orca project id chosen last time. */
const PROJECT_FOR = 'projectFor'
/** The folder for tickets without a project, once made: it keeps its name when the language changes. */
const INBOX = 'inboxPath'
const SETUP_SAVED = 'setupSaved'
const AGENT = 'claude'
const DEFAULT_JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC'
const SOURCES: readonly SourceId[] = ['jira-cloud', 'jira-datacenter', 'github']

const sourceId = (v: unknown): SourceId => (SOURCES.includes(v as SourceId) ? (v as SourceId) : 'jira-cloud')
const sourceName = (s: SourceId) => (s === 'github' ? 'GitHub' : 'Jira')
const isLocal = (hostId: string | null) => !hostId || hostId === 'local'
const samePath = (a: string, b: string) => resolve(a) === resolve(b)
/** Comments longer than this are cut: Jira takes about 32,000 characters. */
const COMMENT_MAX = 30_000

/** ~/Notes instead of /Users/me/Notes, where that is how the person reads it. */
function displayPath(path: string): string {
  const home = homedir()
  return process.platform !== 'win32' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/**
 * Orca's command-line tool, which can add a folder to Orca. The worker runs from a helper inside
 * Orca's app, so look for the app bundle's (or install folder's) resources/bin, then PATH.
 */
function orcaClis(): string[] {
  const exe = process.execPath
  const bundle = exe.match(/^(.*?\.app)\//)?.[1]
  if (process.platform === 'darwin' && bundle) return [join(bundle, 'Contents', 'Resources', 'bin', 'orca'), 'orca']
  if (process.platform === 'win32') return [join(dirname(exe), 'resources', 'bin', 'orca.cmd'), 'orca.cmd']
  return [join(dirname(exe), 'resources', 'bin', 'orca'), 'orca']
}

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
      statusDone: str('statusDone', 'Done, Fertig, Erledigt, Closed, Geschlossen, Resolved'),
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
    for (const f of Object.values(flows)) if (f.workspaceId) ardeaWorkspaces.add(f.workspaceId)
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
      x.reason === 'pr' || x.reason === 'finish'
        ? t(x.reason === 'pr' ? 'needs.pr' : 'needs.finish')
        : t(x.reason === 'asking' ? 'needs.asking' : 'needs.proposal', { step: stepTitle(language, x.step ?? 'implement', x.kind) })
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

  type Project = Awaited<ReturnType<typeof allProjects>>[number]
  /** Where a flow works: the workspace, its path and where Ardea's files go. */
  type Target = { workspaceId: string; path: string; branch: string; kind: FlowKind; dir: string }

  async function allProjects() {
    const { projects } = await orca.host.call('project.list', {})
    return projects.filter((p) => !p.hidden)
  }

  async function inboxPath(): Promise<string> {
    const saved = await orca.storage.get(INBOX)
    return typeof saved === 'string' && saved ? saved : deps.inbox((await config()).language)
  }

  const isInbox = (inbox: string) => (p: Project) => isLocal(p.hostId) && p.kind === 'folder' && samePath(p.path, inbox)

  /** The folder project for tickets without a project, also while it is hidden. */
  async function inboxProject(inbox: string): Promise<Project | null> {
    const { projects } = await orca.host.call('project.list', {})
    return projects.find(isInbox(inbox)) ?? null
  }

  function setInboxHidden(project: Project, hidden: boolean) {
    return orca.host
      .call('project.setHidden', { projectId: project.id, ...(project.hostId ? { hostId: project.hostId } : {}), hidden })
      .catch((e) => orca.log(`Hiding ${project.name}: ${(e as Error).message}`))
  }

  /** The folder for tickets without a project leaves the sidebar once no flow works in it any more. */
  async function tidyInbox(flows: Record<string, Flow>): Promise<void> {
    const inbox = await inboxPath()
    if (Object.values(flows).some((f) => samePath(f.path, inbox))) return
    const project = await inboxProject(inbox)
    if (project && !project.hidden) await setInboxHidden(project, true)
  }

  /** Closes the flow's Claude terminals that are still open; false if one stays open. */
  async function closeTerminals(flow: Flow): Promise<boolean> {
    const ours = [...new Set(flowPlan(flow).flatMap((id) => flow.steps[id].terminalId ?? []))]
    if (!ours.length) return true
    const open = await orca.host.call('terminal.list', { workspaceId: flow.workspaceId }).then(
      (r) => r.terminals.map((x) => x.id),
      () => null
    )
    let all = true
    for (const terminalId of ours.filter((id) => !open || open.includes(id))) {
      // Orca refuses terminals from before its last restart: those stay open.
      await orca.host.call('terminal.close', { terminalId }).catch((e) => {
        orca.log(`Closing ${terminalId}: ${(e as Error).message}`)
        all = false
      })
    }
    return all
  }


  async function rememberedProjects(): Promise<Record<string, string>> {
    const v = await orca.storage.get(PROJECT_FOR)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {}
  }

  /** The local project whose origin is this GitHub repo. */
  async function projectByRemote(projects: Project[], repo: string): Promise<string | null> {
    for (const p of projects) {
      if (p.kind !== 'git' || !isLocal(p.hostId)) continue
      const r = await deps.sys.run('git', ['remote', 'get-url', 'origin'], p.path, 10_000)
      if (r.code === 0 && repoFromRemote(r.stdout)?.toLowerCase() === repo.toLowerCase()) return p.id
    }
    return null
  }

  async function projectChoice(ticket: Ticket): Promise<ProjectChoice> {
    // The folder for tickets without a project is "no project", not one of the person's projects.
    const inbox = await inboxPath()
    const projects = (await allProjects()).filter((p) => !isInbox(inbox)(p))
    const remembered = (await rememberedProjects())[ticket.group]
    let suggested = remembered === NO_PROJECT ? NO_PROJECT : (projects.find((p) => p.id === remembered)?.id ?? null)
    if (!suggested && ticket.repo) suggested = await projectByRemote(projects, ticket.repo)
    const git = projects.filter((p) => p.kind === 'git')
    if (!suggested && git.length === 1) suggested = git[0].id
    if (!suggested && !projects.length) suggested = NO_PROJECT
    return {
      projects: [...git, ...projects.filter((p) => p.kind === 'folder')].map((p) => ({ id: p.id, name: p.name, kind: p.kind })),
      suggested,
      inbox: displayPath(inbox)
    }
  }

  /** A new branch and worktree in a Git project. */
  async function worktreeTarget(project: Project, ticket: Ticket, t: T): Promise<Target> {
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
    return { workspaceId, path: ws.path, branch: ws.branch ?? name, kind: 'git', dir: '.ardea' }
  }

  /** The folder's own workspace: tickets share it, each with its own subfolder for Ardea's files. */
  async function folderTarget(project: Project, dir: string): Promise<Target | null> {
    const { workspaces } = await orca.host.call('workspace.list', {})
    const mine = workspaces.filter((w) => w.projectId === project.id)
    const ws = mine.find((w) => samePath(w.path, project.path)) ?? mine[0]
    return ws ? { workspaceId: ws.id, path: ws.path, branch: '', kind: 'folder', dir } : null
  }

  /** No project: one folder for all such tickets, which Ardea adds to Orca itself the first time; one subfolder per ticket. */
  async function inboxTarget(ticket: Ticket, t: T): Promise<Target> {
    const path = await inboxPath()
    const dir = keyFolder(ticket.key)
    const missing = () => fail(t('flow.inboxMissing', { path: displayPath(path) }))
    await deps.sys.mkdir(join(path, dir))
    await orca.storage.set(INBOX, path)
    let project = await inboxProject(path)
    if (!project) {
      for (const cli of orcaClis()) {
        const r = await deps.sys.run(cli, ['repo', 'add', '--path', path, '--kind', 'folder', '--json'], homedir(), 30_000)
        if (r.code === 0) break
        orca.log(`orca repo add (${cli}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`)
      }
      // Orca lists the new project and its workspace a moment later.
      for (let i = 0; i < 10 && !project; i++) {
        project = await inboxProject(path)
        if (!project) await deps.wait(300)
      }
    }
    if (!project) return missing()
    if (project.hidden) await setInboxHidden(project, false)
    for (let i = 0; i < 10; i++) {
      const target = await folderTarget(project, dir)
      if (target) return target
      await deps.wait(300)
    }
    return missing()
  }

  // ---------- Steps ----------

  /** Starts the step's agent and shows its terminal in the middle, as the person just asked for it. */
  async function launchStep(flow: Flow, step: StepId, c: Config): Promise<Flow> {
    mode = c.permissionMode
    const { terminalId } = await orca.host.call('agent.launch', {
      workspaceId: flow.workspaceId,
      agent: AGENT,
      prompt: stepPrompt(c.language, flow, step, flow.key, sourceName(c.source))
    })
    await orca.host.call('terminal.focus', { terminalId }).catch(() => undefined)
    return startStep(flow, step, terminalId, deps.now())
  }

  function resultExists(flow: Flow, step: StepId): Promise<boolean> {
    return deps.sys.exists(join(flow.path, stepFile(flow, step)))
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

  orca.panels.handle('tickets.moves', async ({ key }) => (await source(await config())).moves(String(key)))

  orca.panels.handle('tickets.move', async ({ key, id }) => {
    const src = await source(await config())
    await src.move(String(key), String(id))
    return src.get(String(key))
  })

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

  orca.panels.handle('flows.start', ({ key, projectId, depth }) =>
    serial(async () => {
      const c = await config()
      const t = c.t
      const flows = await loadFlows()
      if (flows[key]) fail(t('flow.exists', { key }))
      const src = await source(c)
      const ticket = await src.get(key)

      let target: Target
      if (projectId === NO_PROJECT) target = await inboxTarget(ticket, t)
      else {
        const project = (await allProjects()).find((p) => p.id === projectId) ?? fail(t('flow.noProject'))
        if (!isLocal(project.hostId)) fail(t('flow.remote', { name: project.name }))
        target =
          project.kind === 'git'
            ? await worktreeTarget(project, ticket, t)
            : ((await folderTarget(project, `.ardea/${keyFolder(ticket.key)}`)) ?? fail(t('flow.folderMissing', { name: project.name })))
      }
      await orca.storage.set(PROJECT_FOR, { ...(await rememberedProjects()), [ticket.group]: projectId })

      // Never commit Ardea's files; does nothing outside Git.
      if (target.dir.startsWith('.ardea')) await deps.sys.excludeArdea(target.path)
      const plan = planFor(isDepth(depth) ? depth : defaultDepth(target.kind))
      const flow = newFlow({
        key: ticket.key,
        title: ticket.title,
        url: ticket.url,
        workspaceId: target.workspaceId,
        path: target.path,
        branch: target.branch,
        kind: target.kind,
        plan,
        dir: target.dir,
        now: deps.now()
      })
      await deps.sys.write(join(target.path, ticketFilePath(flow)), ticketFile(c.language, ticket, sourceName(c.source)))
      flows[key] = flow
      await saveFlows(flows) // before the launch: the hook must already know the workspace
      flows[key] = await syncStatus(await launchStep(flow, plan[0], c), src, ticket, c.statusStart, c.statusReview, t)
      if (ticket.status) flows[key] = { ...flows[key], statusBefore: ticket.status }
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
      if (flowKind(flow) !== 'git') fail(t('flow.noGit'))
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
        flowPlan(flow).includes('spec') ? await deps.sys.read(join(cwd, stepFile(flow, 'spec'))) : null,
        await deps.sys.read(join(cwd, stepFile(flow, 'implement')))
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

      const base = await deps.sys.run('gh', ['pr', 'view', url, '--json', 'baseRefName', '--jq', '.baseRefName'], cwd)
      // The PR exists: finish the flow even if the ticket system is unreachable.
      const opened = prCreated(flow, url)
      const done = base.code === 0 && base.stdout.trim() ? { ...opened, prBase: base.stdout.trim() } : opened
      if (!src) return done
      const ticket = await src.get(flow.key).catch(() => null)
      return ticket ? syncStatus(done, src, ticket, c.statusReview, c.statusStart, t) : done
    })
  )

  /** Moves the ticket to the done status; the reason when it could not. */
  async function markDone(src: TicketSource, ticket: TicketDetail, c: Config): Promise<string | null> {
    const targets = statusNames(c.statusDone)
    if (!targets.length) return null
    try {
      const r = await src.close(ticket, targets, [...statusNames(c.statusStart), ...statusNames(c.statusReview)])
      if (r.kind === 'moved') orca.log(`${ticket.key}: "${r.from}" → "${r.to}"`)
      if (r.kind === 'noDirect') return c.t('status.noDirect', { key: ticket.key, current: r.current, target: r.target })
      return null
    } catch (e) {
      return c.t('status.failed', { message: (e as Error).message })
    }
  }

  const ghText = (r: { stdout: string; stderr: string }) => (r.stderr || r.stdout).trim().slice(0, 500)

  async function prInfo(flow: Flow, t: T): Promise<PrInfo> {
    const url = flow.prUrl ?? fail(t('flow.noPr'))
    const view = await deps.sys.run('gh', ['pr', 'view', url, '--json', 'state,isDraft,baseRefName,mergeable'], homedir())
    if (view.code !== 0) fail(t('merge.failed', { message: ghText(view) }))
    const v = JSON.parse(view.stdout) as { state?: string; isDraft?: boolean; baseRefName?: string; mergeable?: string }
    // The repository decides which merges it allows; take the first of squash, merge, rebase.
    const repo = url.match(/^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\//)?.[1]
    const flags = repo
      ? await deps.sys.run('gh', ['api', `repos/${repo}`, '--jq', '[.allow_squash_merge, .allow_merge_commit, .allow_rebase_merge]'], homedir())
      : null
    const [squash, merge] = flags?.code === 0 ? (JSON.parse(flags.stdout) as boolean[]) : [true, true]
    const state = v.state === 'MERGED' || v.state === 'CLOSED' ? v.state : 'OPEN'
    return { state, draft: v.isDraft === true, base: v.baseRefName || flow.prBase || 'main', mergeable: v.mergeable ?? 'UNKNOWN', method: squash !== false ? 'squash' : merge !== false ? 'merge' : 'rebase' }
  }

  /** Removes the worktree and its merged branch through Orca's CLI; the reason when it stays. */
  async function removeWorkspace(flow: Flow, t: T): Promise<string | null> {
    let last = ''
    for (const cli of orcaClis()) {
      const r = await deps.sys.run(cli, ['worktree', 'rm', '--worktree', `path:${flow.path}`, '--delete-branch', '--json'], homedir(), 60_000)
      if (r.code === 0) return null
      last = ghText(r)
      orca.log(`orca worktree rm (${cli}): ${last}`)
    }
    return t('merge.keptWorkspace', { message: last })
  }

  orca.panels.handle('flows.prInfo', async ({ key }) => {
    const { t } = await config()
    return prInfo(getFlow(await loadFlows(), key, t), t)
  })

  orca.panels.handle('flows.merge', ({ key, removeWorkspace: remove }) =>
    serial(async () => {
      const c = await config()
      const t = c.t
      const flows = await loadFlows()
      const flow = getFlow(flows, key, t)
      if (flowKind(flow) !== 'git' || flow.position !== 'done' || !flow.prUrl) fail(t('flow.noPr'))
      const url = flow.prUrl
      const info = await prInfo(flow, t)
      if (info.state === 'CLOSED') fail(t('merge.closed'))
      if (info.state === 'OPEN') {
        if (info.mergeable === 'CONFLICTING') fail(t('merge.conflict', { base: info.base }))
        if (info.draft) {
          const ready = await deps.sys.run('gh', ['pr', 'ready', url], homedir())
          if (ready.code !== 0) fail(t('merge.failed', { message: ghText(ready) }))
        }
        const merged = await deps.sys.run('gh', ['pr', 'merge', url, `--${info.method}`], homedir(), 120_000)
        if (merged.code !== 0) fail(t('merge.failed', { message: ghText(merged) }))
        orca.log(`${key}: merged into ${info.base} (${info.method})`)
      }

      // Merged: what was done goes into the ticket once, before the workspace (and its summary) may go.
      const src = await source(c)
      let ended: Flow = without(flow, 'error')
      if (!flow.mergeNoted) {
        // The summary, or the PR's text when the workspace is already gone.
        let summary = (await deps.sys.read(join(flow.path, stepFile(flow, 'implement'))).catch(() => '')).trim()
        if (!summary) {
          const body = await deps.sys.run('gh', ['pr', 'view', url, '--json', 'body', '--jq', '.body'], homedir())
          if (body.code === 0) summary = prImplementation(body.stdout)
        }
        const cut = summary.length > COMMENT_MAX ? `${summary.slice(0, COMMENT_MAX)}\n…` : summary
        const head = t('comment.merged', { base: info.base, url })
        await src.comment(key, [head, cut && `${t('comment.whatWasDone')}\n${cut}`, t('comment.result')].filter(Boolean).join('\n\n'))
        ended = { ...ended, mergeNoted: true }
        flows[key] = ended
        await saveFlows(flows)
      }

      // The flow ends once the ticket is done; until then it stays and says why.
      const hint = await markDone(src, await src.get(key), c)
      if (hint) {
        flows[key] = { ...ended, statusHint: hint }
        await saveFlows(flows)
        return { state: await broadcast(flows), note: null }
      }
      const closed = await closeTerminals(flow)
      delete flows[key]
      await saveFlows(flows)
      const note = remove ? (closed ? await removeWorkspace(flow, t) : t('merge.keptWorkspace', { message: t('merge.terminalsOpen') })) : null
      return { state: await broadcast(flows), note }
    })
  )

  orca.panels.handle('flows.close', ({ key, comment }) =>
    serial(async () => {
      const c = await config()
      const t = c.t
      const flows = await loadFlows()
      let flow = getFlow(flows, key, t)
      if (!readyToClose(flow)) fail(t(flowKind(flow) === 'git' ? 'flow.closeGit' : 'flow.confirmFirst'))
      const src = await source(c)
      const ticket = await src.get(key)

      if (comment && !flow.linked) {
        const result = (await deps.sys.read(join(flow.path, stepFile(flow, 'implement')))).trim() || fail(t('flow.noResult'))
        const cut = result.length > COMMENT_MAX ? `${result.slice(0, COMMENT_MAX)}\n…` : result
        await src.comment(key, `${cut}\n\n${t('comment.result')}`)
        flow = { ...flow, linked: true }
      }

      // Only a ticket that really is done leaves the list; otherwise the flow stays and says why.
      const hint = await markDone(src, ticket, c)
      if (hint) {
        flows[key] = { ...without(flow, 'error'), statusHint: hint }
        await saveFlows(flows)
        return broadcast(flows)
      }

      const closed = await closeTerminals(flow)
      delete flows[key]
      await saveFlows(flows)
      if (closed) await tidyInbox(flows)
      return broadcast(flows)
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

  orca.panels.handle('flows.cancel', ({ key }) =>
    serial(async () => {
      const c = await config()
      const t = c.t
      const flows = await loadFlows()
      const flow = getFlow(flows, key, t)
      let hint: string | null = null
      if (flow.statusBefore) {
        try {
          const src = await source(c)
          const r = await src.revert(await src.get(key), flow.statusBefore, [...statusNames(c.statusStart), ...statusNames(c.statusReview)])
          if (r.kind === 'moved') orca.log(`${key}: "${r.from}" → "${r.to}"`)
          if (r.kind === 'noDirect') hint = t('status.noDirect', { key, current: r.current, target: r.target })
        } catch (e) {
          hint = t('status.failed', { message: (e as Error).message })
        }
      }
      const closed = await closeTerminals(flow)
      delete flows[key]
      await saveFlows(flows)
      if (closed) await tidyInbox(flows)
      return { state: await broadcast(flows), hint }
    })
  )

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
    if (!flowFiles(flow).includes(file)) fail(t('flow.onlyArdeaFiles'))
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
          .call('notifications.show', { title, body: `${stepTitle(language, step, flowKind(flow))} – ${flow.title}` })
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
