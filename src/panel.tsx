// Ardea's sidebar: "Needs you" on top, then my tickets or the ticket browser. Clicking a ticket shows its flow.
// No build step: Orca compiles it on load.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  Markdown,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  set,
  shell,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Tree,
  type IconName,
  type BoxProps,
  type PanelContext,
  type Tone,
  type TreeItem
} from 'orca'
import { dueState, isUrgent, type Due } from './due'
import {
  defaultDepth,
  DEPTHS,
  flowKind,
  flowPlan,
  isDepth,
  isStep,
  planFor,
  readyToClose,
  stepFile,
  type Depth,
  type Flow,
  type FlowKind,
  type StepStatus
} from './flow'
import { translator, type Lang, type T } from './i18n'
import { stepTitle } from './prompts'
import { NO_PROJECT, type PrInfo, type ProjectChoice, type Setup, type State } from './protocol'
import { DEFAULT_FILTER } from './providers/filter'
import type { BrowseMode, BrowseNode, Phase, SourceId, StatusMove, Ticket, TicketDetail, TicketFilter } from './providers/types'

const SOURCES: readonly SourceId[] = ['jira-cloud', 'jira-datacenter', 'github']

const setupState = atom<Setup | null>(null)
const editing = atom(false)
const draftSource = atom<SourceId | null>(null)
const draftUrl = atom<string | null>(null)
const draftEmail = atom('')
const draftToken = atom('')
const tickets = atom<Ticket[] | null>(null)
const flowState = atom<State>({ flows: [], needsYou: [] })
const selected = atom<string | null>('selected', null, { persist: 'plugin' })
const issue = atom<TicketDetail | null>(null)
/** Where the open ticket can go; null while loading. */
const moves = atom<StatusMove[] | null>(null)
const projects = atom<ProjectChoice | null>(null)
const projectPick = atom<string | null>(null)
const depthPick = atom<Depth | null>(null)
const closeComment = atom(true)
/** The person pressed Cancel and Ardea asks once more. */
const cancelAsk = atom(false)
/** The PR as GitHub sees it, while Ardea asks before merging. */
const mergeAsk = atom<PrInfo | null>(null)
const mergeRemove = atom(true)
const busy = atom<string | null>(null)
const error = atom<string | null>(null)

type TabId = 'mine' | 'browse'
const tab = atom<TabId>('tab', 'mine', { persist: 'plugin' })
const browseMode = atom<BrowseMode>('browseMode', 'projects', { persist: 'plugin' })
/** Loaded tree levels by path: the mode, then node ids joined with SEP. */
const levels = atom<Record<string, BrowseNode[] | { error: string }>>({})
const expanded = atom<string[]>([])
const treeSelected = atom('')
const query = atom('')
const results = atom<Ticket[] | 'searching' | null>(null)

/** The ticket system filters and sorts; type, urgency and quick text filter what is loaded. `type` '' is any. */
type ViewFilter = TicketFilter & { type: string; urgent?: boolean }
const NO_FILTER: ViewFilter = { ...DEFAULT_FILTER, type: '', urgent: false }
const filter = atom<ViewFilter>('filter', NO_FILTER, { persist: 'plugin' })
const quick = atom('')
const markUrgent = atom('markUrgent', true, { persist: 'plugin' })
const showStatus = atom('showStatus', true, { persist: 'plugin' })

function serverFilter(): TicketFilter {
  const { assignee, status, sort } = read(filter)
  return { assignee, status, sort }
}

/** Jira: the issue type; GitHub: the labels. */
const tagsOf = (x: { labels?: string[]; type?: string; tags?: string[] }) => x.tags ?? x.labels ?? (x.type ? [x.type] : [])

/** Whether a loaded ticket passes the type and urgency filters and the quick text. */
function visible(tags: readonly string[], title: string, key: string, due: string | undefined): boolean {
  const { type, urgent } = read(filter)
  const q = read(quick).trim().toLowerCase()
  if (type && !tags.includes(type)) return false
  if (urgent && !isUrgent(dueState(due, new Date()))) return false
  return !q || title.toLowerCase().includes(q) || key.toLowerCase().includes(q)
}

type FlowAction = 'flows.confirm' | 'flows.restart' | 'flows.pr' | 'flows.link'

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const tr = (): T => translator(read(setupState)?.language ?? 'en')

/** Runs an action, showing what happens or the error. */
async function act(label: string, fn: () => Promise<unknown>): Promise<void> {
  if (read(busy)) return
  set(busy, label)
  set(error, null)
  try {
    await fn()
  } catch (e) {
    set(error, message(e))
  } finally {
    set(busy, null)
  }
}

async function loadTickets(): Promise<void> {
  set(tickets, null)
  set(error, null)
  try {
    set(tickets, await plugin.request('tickets.list', { filter: serverFilter() }, { timeoutMs: 30_000 }))
  } catch (e) {
    set(tickets, [])
    set(error, message(e))
  }
}

async function loadMoves(key: string): Promise<void> {
  const m = await plugin.request('tickets.moves', { key }, { timeoutMs: 30_000 }).catch(() => [])
  if (read(selected) === key) set(moves, m)
}

async function openTicket(key: string): Promise<void> {
  set(selected, key)
  set(issue, null)
  set(moves, null)
  set(projects, null)
  set(projectPick, null)
  set(depthPick, null)
  set(closeComment, true)
  set(cancelAsk, false)
  set(mergeAsk, null)
  set(mergeRemove, true)
  set(error, null)
  try {
    set(issue, await plugin.request('tickets.get', { key }))
    void loadMoves(key)
    if (!read(flowState).flows.some((f) => f.key === key)) set(projects, await plugin.request('tickets.projects', { key }))
  } catch (e) {
    set(error, message(e))
  }
}

// ---------- Ticket browser ----------

const SEP = '>'
const lastId = (path: string) => path.slice(path.lastIndexOf(SEP) + 1)
const parentPath = (path: string) => path.slice(0, path.lastIndexOf(SEP))
const loadingLevels = new Set<string>()

async function loadLevel(path: string): Promise<void> {
  if (read(levels)[path] || loadingLevels.has(path)) return
  loadingLevels.add(path)
  const mode: BrowseMode = path.startsWith('boards') ? 'boards' : 'projects'
  const parent = path.includes(SEP) ? lastId(path) : null
  try {
    const nodes = await plugin.request('browse.children', { mode, parent, filter: serverFilter() }, { timeoutMs: 30_000 })
    set(levels, { ...read(levels), [path]: nodes })
  } catch (e) {
    set(levels, { ...read(levels), [path]: { error: message(e) } })
  } finally {
    loadingLevels.delete(path)
  }
}

function resetBrowser(): void {
  set(levels, {})
  set(expanded, [])
  set(treeSelected, '')
  set(results, null)
}

function setExpanded(path: string, open: boolean): void {
  const rest = read(expanded).filter((k) => k !== path)
  set(expanded, open ? [...rest, path] : rest)
  if (open) void loadLevel(path)
}

/** A click on a ticket opens it; on a group it opens or closes the group; on an error row it retries. */
function pickNode(path: string): void {
  const id = lastId(path)
  if (id.startsWith('ticket:')) {
    set(treeSelected, path)
    void openTicket(id.slice('ticket:'.length))
    return
  }
  set(treeSelected, '')
  if (id === 'error') {
    const parent = parentPath(path)
    const { [parent]: _failed, ...rest } = read(levels)
    set(levels, rest)
    void loadLevel(parent)
  } else if (id.includes(':') && !id.startsWith('note:')) {
    setExpanded(path, !read(expanded).includes(path))
  }
}

async function runSearch(): Promise<void> {
  const q = read(query).trim()
  if (!q) return set(results, null)
  set(results, 'searching')
  set(error, null)
  try {
    set(results, await plugin.request('browse.search', { query: q, filter: serverFilter() }, { timeoutMs: 30_000 }))
  } catch (e) {
    set(results, [])
    set(error, message(e))
  }
}

/** Loads the current structure's top level and every open group in it. */
function ensureBrowser(): void {
  const mode = read(browseMode)
  void loadLevel(mode)
  for (const path of read(expanded)) if (path.startsWith(`${mode}${SEP}`)) void loadLevel(path)
}

function showTab(next: TabId): void {
  set(tab, next)
  if (next === 'browse') ensureBrowser()
}

/** A changed type keeps what is loaded; anything else asks the ticket system again, keeping open groups open. */
function changeFilter(patch: Partial<ViewFilter>): void {
  const before = read(filter)
  const next = { ...before, ...patch }
  set(filter, next)
  if (next.assignee === before.assignee && next.status === before.status && next.sort === before.sort) return
  void loadTickets()
  set(levels, {})
  if (read(tab) === 'browse') ensureBrowser()
  if (Array.isArray(read(results))) void runSearch()
}

/** Every type (Jira) or label (GitHub) among the loaded tickets. */
function knownTags(): string[] {
  const all = new Set<string>()
  const add = (tags: readonly string[]) => tags.forEach((x) => all.add(x))
  for (const x of read(tickets) ?? []) add(tagsOf(x))
  for (const level of Object.values(read(levels))) if (Array.isArray(level)) for (const n of level) add(n.tags ?? [])
  const found = read(results)
  if (Array.isArray(found)) for (const x of found) add(tagsOf(x))
  if (read(filter).type) all.add(read(filter).type)
  return [...all].sort((a, b) => a.localeCompare(b))
}

function flowRequest(name: FlowAction, key: string, label: string): Promise<void> {
  return act(label, async () => set(flowState, await plugin.request(name, { key }, { timeoutMs: 120_000 })))
}

function openFile(key: string, file: string): Promise<void> {
  return act(tr()('busy.open'), () => plugin.request('flows.openFile', { key, file }))
}

function applySetup(s: Setup): void {
  const wasReady = read(setupState)?.ready ?? false
  set(setupState, s)
  if (!s.ready || wasReady) return
  void loadTickets()
  if (read(tab) === 'browse') ensureBrowser()
  const key = read(selected)
  if (key) void openTicket(key)
}

async function saveSetup(s: Setup): Promise<void> {
  const source = read(draftSource) ?? s.source
  await act(tr()('busy.save'), async () => {
    const next = await plugin.request('setup.save', {
      source,
      ...(source === 'github' ? {} : { jiraUrl: read(draftUrl) ?? s.jiraUrl, email: read(draftEmail), token: read(draftToken) })
    })
    set(draftSource, null)
    set(draftUrl, null)
    set(draftEmail, '')
    set(draftToken, '')
    set(editing, false)
    set(selected, null)
    resetBrowser()
    if (next.source === 'github') set(browseMode, 'projects')
    set(setupState, next)
    if (next.ready) {
      void loadTickets()
      if (read(tab) === 'browse') void loadLevel(read(browseMode))
    }
  })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('flows.changed', (s) => set(flowState, s)))
  ctx.subscriptions.push(plugin.on('setup.changed', (s) => applySetup(s)))
  void plugin
    .request('flows.state')
    .then((s) => set(flowState, s))
    .catch((e) => set(error, message(e)))
  void plugin
    .request('setup.get')
    .then(applySetup)
    .catch((e) => set(error, message(e)))
}

// ---------- View ----------

const STATUS_ICON: Record<StepStatus, IconName> = {
  open: 'more',
  running: 'activity',
  asking: 'bell',
  proposal: 'file-text',
  confirmed: 'check'
}

function flowLine(flow: Flow, t: T, lang: Lang): string {
  if (flow.error) return flow.error
  const git = flowKind(flow) === 'git'
  if (flow.position === 'done') return t(git ? 'flowline.done' : 'flowline.finished')
  if (flow.position === 'pr') return t(git ? 'flowline.pr' : 'flowline.finish')
  return `${stepTitle(lang, flow.position, flowKind(flow))}: ${t(`step.${flow.steps[flow.position].status}`)}`
}

function ErrorBox() {
  const e = read(error)
  if (!e) return null
  return (
    <Callout tone="danger" icon="error">
      {e}
    </Callout>
  )
}

function LanguagePicker({ s, t }: { s: Setup; t: T }) {
  return (
    <Select
      label={t('setup.language')}
      value={s.language}
      options={[
        { value: 'en', label: 'English' },
        { value: 'de', label: 'Deutsch' }
      ]}
      onChange={(v) => act(t('busy.save'), async () => applySetup(await plugin.request('setup.language', { language: v === 'de' ? 'de' : 'en' })))}
    />
  )
}

function SetupCard({ s, t }: { s: Setup; t: T }) {
  const source = read(draftSource) ?? s.source
  const url = read(draftUrl) ?? s.jiraUrl
  const email = read(draftEmail)
  const token = read(draftToken)
  const cloud = source === 'jira-cloud'
  const canSave =
    source === 'github' || (Boolean(url.trim()) && (Boolean(token.trim()) || s.hasToken) && (!cloud || Boolean(email.trim()) || s.hasEmail))
  const b = read(busy)
  return (
    <Stack gap="sm">
      <Heading level={2}>{t('setup.title')}</Heading>
      <Select
        label={t('setup.source')}
        value={source}
        options={SOURCES.map((id) => ({ value: id, label: t(`source.${id}`) }))}
        onChange={(v) => set(draftSource, SOURCES.includes(v as SourceId) ? (v as SourceId) : 'jira-cloud')}
      />
      {source === 'github' ? (
        <Text muted size="sm">
          {t('setup.githubHelp')}
        </Text>
      ) : (
        <Stack gap="sm">
          <Input
            label={t('setup.jiraUrl')}
            value={url}
            placeholder={cloud ? 'https://your-company.atlassian.net' : 'https://jira.example.com'}
            onChange={(v) => set(draftUrl, v)}
          />
          {cloud && (
            <Input
              label={t('setup.email')}
              value={email}
              placeholder="name@example.com"
              onChange={(v) => set(draftEmail, v)}
            />
          )}
          {cloud && s.hasEmail && (
            <Text muted size="xs">
              {t('setup.emailSaved')}
            </Text>
          )}
          <Input
            label={t(cloud ? 'setup.apiToken' : 'setup.pat')}
            type="password"
            value={token}
            onChange={(v) => set(draftToken, v)}
            onSubmit={() => canSave && saveSetup(s)}
          />
          <Text muted size="xs">
            {t(cloud ? 'setup.apiTokenHelp' : 'setup.patHelp')}
            {s.hasToken ? ` ${t('setup.tokenSaved')}` : ''}
          </Text>
        </Stack>
      )}
      {b ? (
        <Spinner label={b} />
      ) : (
        <Row gap="xs">
          <Button variant="solid" tone="accent" disabled={!canSave} onPress={() => saveSetup(s)}>
            {t('setup.save')}
          </Button>
          {s.ready && (
            <Button variant="ghost" onPress={() => set(editing, false)}>
              {t('setup.cancel')}
            </Button>
          )}
        </Row>
      )}
      <LanguagePicker s={s} t={t} />
      <Text muted size="xs">
        {t('setup.privacy')}
      </Text>
    </Stack>
  )
}

function NeedsYouBox({ t, lang }: { t: T; lang: Lang }) {
  const items = read(flowState).needsYou
  if (!items.length) return null
  return (
    <Stack gap="sm">
      <Heading level={2}>{t('needs.title')}</Heading>
      <List label={t('needs.title')}>
        {items.map((x) => (
          <ListItem
            icon="bell"
            title={
              x.reason === 'pr' || x.reason === 'finish'
                ? t(x.reason === 'pr' ? 'needs.pr' : 'needs.finish')
                : t(x.reason === 'asking' ? 'needs.asking' : 'needs.proposal', { step: stepTitle(lang, x.step ?? 'implement', x.kind) })
            }
            description={`${x.key} · ${x.title}`}
            onPress={() => openTicket(x.key)}
          />
        ))}
      </List>
    </Stack>
  )
}

function TicketList({ s, t }: { s: Setup; t: T }) {
  const all = read(tickets)
  const list = all?.filter((x) => visible(tagsOf(x), x.title, x.key, x.due)) ?? null
  const byKey = new Map(read(flowState).flows.map((f) => [f.key, f]))
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Text muted size="sm">
          {t(s.source === 'github' ? 'tickets.subtitleGithub' : 'tickets.subtitleJira')}
        </Text>
        <IconButton icon="refresh" label={t('tickets.reload')} variant="ghost" size="sm" onPress={loadTickets} />
      </Row>
      {list === null ? (
        <Spinner label={t('tickets.loading')} />
      ) : list.length === 0 && all?.length ? (
        <EmptyState icon="filter" title={t('filter.noMatch')} />
      ) : list.length === 0 ? (
        <EmptyState
          icon="check"
          title={t('tickets.empty')}
          description={t(s.source === 'github' ? 'tickets.emptyGithub' : 'tickets.emptyJira')}
        />
      ) : (
        <List label={t('tickets.title')}>
          {list.map((x) => {
            const f = byKey.get(x.key)
            return (
              <ListItem
                icon={f ? 'activity' : 'file-text'}
                title={x.title}
                description={[x.key, f ? flowLine(f, t, s.language) : x.type, by(x.reporter, t)].filter(Boolean).join(' · ')}
                onPress={() => openTicket(x.key)}
              >
                <Badges x={x} t={t} />
              </ListItem>
            )
          })}
        </List>
      )}
    </Stack>
  )
}

const by = (name: string | undefined, t: T) => (name ? t('ticket.by', { name }) : '')

/** The ticket's due state when it is worth marking and marking is on. */
function urgency(due: string | undefined): Due | null {
  if (!read(markUrgent)) return null
  const d = dueState(due, new Date())
  return isUrgent(d) ? d : null
}

function dueText(d: Due, t: T): string {
  if (d.kind === 'overdue') return d.days === 1 ? t('due.overdue1') : t('due.overdue', { n: d.days })
  if (d.kind === 'today') return t('due.today')
  return d.days === 1 ? t('due.tomorrow') : t('due.soon', { n: d.days })
}

/** Red when overdue or due today, amber when due within a few days. */
function DueBadge({ due, t }: { due: string | undefined; t: T }) {
  const d = urgency(due)
  if (!d) return null
  return <Badge tone={d.kind === 'soon' ? 'warning' : 'danger'}>{dueText(d, t)}</Badge>
}

/** One colour per Jira category; done is split into done and cancelled. */
function statusTone(status: string, phase: Phase | undefined): Tone {
  if (phase === 'done') return /cancel|verworf|abgebroch|reject|won.?t|duplicate/i.test(status) ? 'danger' : 'success'
  return phase === 'progress' ? 'warning' : 'neutral'
}

/** The status in a box tinted by its stage, with plain text; to do is a white box. */
function StatusChip({ status, phase, always }: { status: string; phase?: Phase; always?: boolean }) {
  if ((!always && !read(showStatus)) || !status) return null
  const tone = statusTone(status, phase)
  const look: Pick<BoxProps, 'background' | 'border'> = tone === 'neutral' ? { background: 'card', border: true } : { background: tone, border: tone }
  return (
    <Box {...look} radius="sm" paddingX="xs" shrink={false}>
      <Text size="xs">{status}</Text>
    </Box>
  )
}

function Badges({ x, t }: { x: Ticket; t: T }) {
  return (
    <Row gap="xs" align="center">
      <StatusChip status={x.status} phase={x.phase} />
      <DueBadge due={x.due} t={t} />
    </Row>
  )
}

function treeItems(path: string, t: T): TreeItem[] | undefined {
  const level = read(levels)[path]
  if (!level) return undefined
  if (!Array.isArray(level)) return [{ key: `${path}${SEP}error`, label: t('browse.retry'), description: level.error, icon: 'error' }]
  if (!level.length) return [{ key: `${path}${SEP}empty`, label: t('browse.empty'), icon: 'info', disabled: true }]
  const shown = level.filter((n) => !n.ticket || visible(n.tags ?? [], n.label, n.ticket, n.due))
  if (!shown.some((n) => !n.note)) return [{ key: `${path}${SEP}empty`, label: t('filter.noMatch'), icon: 'filter', disabled: true }]
  return shown.map((n) => {
    const key = `${path}${SEP}${n.id}`
    const description = [n.description, read(showStatus) && n.status, by(n.reporter, t)].filter(Boolean).join(' · ') || undefined
    const item: TreeItem = { key, label: n.label, description, icon: n.icon }
    if (n.note) return { ...item, disabled: true }
    const due = urgency(n.due)
    if (n.ticket && due) return { ...item, icon: 'flag', description: [t(`due.short.${due.kind === 'later' ? 'soon' : due.kind}`), description].filter(Boolean).join(' · ') }
    if (n.ticket) return item
    return { ...item, hasChildren: true, children: treeItems(key, t) }
  })
}

function SearchResults({ list: all, t }: { list: Ticket[]; t: T }) {
  const list = all.filter((x) => visible(tagsOf(x), x.title, x.key, x.due))
  const byKey = new Map(read(flowState).flows.map((f) => [f.key, f]))
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Heading level={3}>{t('browse.results')}</Heading>
        <Button
          variant="ghost"
          size="sm"
          icon="collapse"
          onPress={() => {
            set(query, '')
            set(results, null)
          }}
        >
          {t('browse.clear')}
        </Button>
      </Row>
      {list.length === 0 ? (
        <EmptyState icon="search" title={t(all.length ? 'filter.noMatch' : 'browse.noResults')} />
      ) : (
        <List label={t('browse.results')}>
          {list.map((x) => (
            <ListItem
              icon={byKey.has(x.key) ? 'activity' : 'file-text'}
              title={x.title}
              description={[x.key, x.type, by(x.reporter, t)].filter(Boolean).join(' · ')}
              onPress={() => openTicket(x.key)}
            >
              <Badges x={x} t={t} />
            </ListItem>
          ))}
        </List>
      )}
    </Stack>
  )
}

const ANY = '*'
const SORTS: readonly TicketFilter['sort'][] = ['updated', 'priority', 'created', 'created-asc', 'rank']
const GITHUB_SORTS: readonly TicketFilter['sort'][] = ['updated', 'created', 'created-asc']

function FilterBar({ s, t }: { s: Setup; t: T }) {
  const f = read(filter)
  const github = s.source === 'github'
  const sorts = github ? GITHUB_SORTS : SORTS
  const sort = sorts.includes(f.sort) ? f.sort : 'updated'
  const summary = [
    f.assignee !== 'all' && t(`filter.assignee.${f.assignee}`),
    !github && f.status !== 'open' && t(`filter.status.${f.status}`),
    f.type,
    f.urgent && t('due.only'),
    t(`sort.${sort}`)
  ]
    .filter(Boolean)
    .join(' · ')
  const changed = f.assignee !== 'all' || (!github && f.status !== 'open') || f.type !== '' || f.urgent === true || sort !== 'updated'
  return (
    <Stack gap="xs">
      <Input label={t('filter.quick')} labelHidden type="search" value={read(quick)} placeholder={t('filter.quick')} onChange={(v) => set(quick, v)} />
      <Collapsible title={t('filter.title')} description={summary}>
        <Grid columns={2} gap="sm">
          <Select
            label={t('filter.assignee')}
            value={f.assignee}
            options={(['all', 'me', 'none'] as const).map((v) => ({ value: v, label: t(`filter.assignee.${v}`) }))}
            onChange={(v) => changeFilter({ assignee: v === 'me' || v === 'none' ? v : 'all' })}
          />
          {!github && (
            <Select
              label={t('filter.status')}
              value={f.status}
              options={(['open', 'todo', 'progress'] as const).map((v) => ({ value: v, label: t(`filter.status.${v}`) }))}
              onChange={(v) => changeFilter({ status: v === 'todo' || v === 'progress' ? v : 'open' })}
            />
          )}
          <Select
            label={t(github ? 'filter.label' : 'filter.type')}
            value={f.type || ANY}
            options={[{ value: ANY, label: t(github ? 'filter.labelAll' : 'filter.typeAll') }, ...knownTags().map((x) => ({ value: x, label: x }))]}
            onChange={(v) => changeFilter({ type: v === ANY ? '' : v })}
          />
          <Select
            label={t('filter.sort')}
            value={sort}
            options={sorts.map((v) => ({ value: v, label: t(`sort.${v}`) }))}
            onChange={(v) => changeFilter({ sort: sorts.find((x) => x === v) ?? 'updated' })}
          />
        </Grid>
        <Checkbox label={t('due.onlyLabel')} checked={f.urgent === true} onChange={(v) => changeFilter({ urgent: v })} />
        <Checkbox label={t('due.mark')} checked={read(markUrgent)} onChange={(v) => set(markUrgent, v)} />
        <Checkbox label={t('status.show')} checked={read(showStatus)} onChange={(v) => set(showStatus, v)} />
        {changed && (
          <Button variant="ghost" size="sm" icon="close" onPress={() => changeFilter(NO_FILTER)}>
            {t('filter.reset')}
          </Button>
        )}
      </Collapsible>
    </Stack>
  )
}

function Browser({ s, t }: { s: Setup; t: T }) {
  const mode = s.source === 'github' ? 'projects' : read(browseMode)
  const found = read(results)
  const items = treeItems(mode, t)
  return (
    <Stack gap="sm">
      <Input
        label={t('browse.search')}
        labelHidden
        type="search"
        value={read(query)}
        placeholder={t(s.source === 'github' ? 'browse.searchGithub' : 'browse.searchJira')}
        onChange={(v) => {
          set(query, v)
          if (!v.trim()) set(results, null)
        }}
        onSubmit={runSearch}
      />
      {found === 'searching' ? (
        <Spinner label={t('browse.searching')} />
      ) : found ? (
        <SearchResults list={found} t={t} />
      ) : (
        <Stack gap="xs">
          <Row justify="between" align="center">
            {s.source === 'github' ? (
              <Text muted size="sm">
                {t('browse.repos')}
              </Text>
            ) : (
              <RadioGroup
                label={t('browse.mode')}
                labelHidden
                orientation="horizontal"
                value={mode}
                options={[
                  { value: 'projects', label: t('browse.projects') },
                  { value: 'boards', label: t('browse.boards') }
                ]}
                onChange={(v) => {
                  set(browseMode, v === 'boards' ? 'boards' : 'projects')
                  set(treeSelected, '')
                  ensureBrowser()
                }}
              />
            )}
            <IconButton
              icon="refresh"
              label={t('browse.reload')}
              variant="ghost"
              size="sm"
              onPress={() => {
                resetBrowser()
                void loadLevel(mode)
              }}
            />
          </Row>
          {items ? (
            <Tree
              label={t('browse.title')}
              items={items}
              expanded={read(expanded)}
              selected={read(treeSelected)}
              onToggle={({ key, expanded: open }) => setExpanded(key, open)}
              onSelect={({ key }) => pickNode(key)}
            />
          ) : (
            <Spinner label={t('browse.loading')} />
          )}
        </Stack>
      )}
    </Stack>
  )
}

function Steps({ flow, t, lang }: { flow: Flow; t: T; lang: Lang }) {
  const kind = flowKind(flow)
  const done = flow.position === 'done'
  return (
    <List label={t('steps.label')}>
      {flowPlan(flow).map((id) => {
        const st = flow.steps[id]
        const hasFile = st.status === 'proposal' || st.status === 'confirmed'
        return (
          <ListItem
            icon={STATUS_ICON[st.status]}
            title={stepTitle(lang, id, kind)}
            description={t(`step.${st.status}`) + (hasFile ? ` · ${t('steps.view')}` : '')}
            current={flow.position === id}
            disabled={!hasFile}
            onPress={() => openFile(flow.key, stepFile(flow, id))}
          />
        )
      })}
      {kind === 'git' ? (
        <ListItem
          icon={flow.prUrl ? 'check' : 'branch'}
          title={t('steps.pr')}
          description={t(flow.prUrl ? 'steps.prCreated' : 'steps.prOpen')}
          current={flow.position === 'pr'}
          disabled
        />
      ) : (
        <ListItem
          icon={done ? 'check' : 'flag'}
          title={t('steps.finish')}
          description={t(done ? 'steps.finished' : 'steps.prOpen')}
          current={flow.position === 'pr'}
          disabled
        />
      )}
    </List>
  )
}

function StartBox({ k, t, lang }: { k: string; t: T; lang: Lang }) {
  const choice = read(projects)
  if (!choice) return read(error) ? null : <Spinner label={t('detail.loading')} />
  const pick = read(projectPick) ?? choice.suggested ?? ''
  const project = choice.projects.find((p) => p.id === pick)
  const kind: FlowKind = project?.kind === 'git' ? 'git' : 'folder'
  const depth = read(depthPick) ?? defaultDepth(kind)
  const start = () =>
    act(t('busy.start'), async () =>
      set(flowState, await plugin.request('flows.start', { key: k, projectId: pick, depth }, { timeoutMs: 120_000 }))
    )
  const options = [
    { value: NO_PROJECT, label: t('start.none') },
    ...choice.projects.map((p) => ({ value: p.id, label: t(p.kind === 'git' ? 'start.git' : 'start.folder', { name: p.name }) }))
  ]
  const help = !pick ? null : pick === NO_PROJECT ? t('start.helpNone', { path: choice.inbox }) : t(kind === 'git' ? 'start.helpGit' : 'start.helpFolder')
  return (
    <Stack gap="sm">
      <Select
        label={t('start.project')}
        value={pick}
        placeholder={t('start.projectPlaceholder')}
        options={options}
        onChange={(v) => set(projectPick, v)}
      />
      {!pick && <Text size="sm">{t('start.choose')}</Text>}
      <RadioGroup
        label={t('start.depth')}
        value={depth}
        options={DEPTHS.map((d) => ({
          value: d,
          label: t(`depth.${d}`),
          description: t(`depth.${d}.help`, { steps: planFor(d).map((id) => stepTitle(lang, id, kind)).join(' → ') })
        }))}
        onChange={(v) => set(depthPick, isDepth(v) ? v : null)}
      />
      <Button variant="solid" tone="accent" icon="play" disabled={!pick} onPress={start}>
        {t('start.button')}
      </Button>
      {help && (
        <Text muted size="xs">
          {help}
        </Text>
      )}
    </Stack>
  )
}

/** A draft PR is open: look at it, or take it into the base branch, which ends the flow. */
function PrBox({ flow, k, t }: { flow: Flow; k: string; t: T }) {
  const base = flow.prBase ?? 'main'
  const n = flow.prUrl?.match(/\/pull\/(\d+)/)?.[1]
  const ask = () => act(t('merge.checking'), async () => set(mergeAsk, await plugin.request('flows.prInfo', { key: k }, { timeoutMs: 30_000 })))
  return (
    <Stack gap="sm">
      <Callout tone="neutral" icon="info" title={t('prdone.title', { n: n ? `#${n}` : '' })}>
        {t('prdone.text', { base })}
      </Callout>
      <Row gap="xs" wrap>
        <Button variant="solid" tone="accent" icon="check" onPress={ask}>
          {t('merge.button', { base })}
        </Button>
        <Button variant="outline" icon="open-external" onPress={() => act(t('busy.open'), () => shell.openExternal(flow.prUrl ?? ''))}>
          {t('done.openPr')}
        </Button>
        {!flow.linked && (
          <Button variant="ghost" icon="link" onPress={() => flowRequest('flows.link', k, t('busy.link'))}>
            {t('done.link')}
          </Button>
        )}
      </Row>
    </Stack>
  )
}

/** Asks once before merging and says how: GitHub decides the method, Orca removes the workspace. */
function MergeBox({ flow, k, t }: { flow: Flow; k: string; t: T }) {
  const info = read(mergeAsk)
  if (!info) return null
  const source = read(setupState)?.source === 'github' ? 'GitHub' : 'Jira'
  const conflict = info.state === 'OPEN' && info.mergeable === 'CONFLICTING'
  const merge = () =>
    act(t('busy.merge'), async () => {
      const r = await plugin.request('flows.merge', { key: k, removeWorkspace: read(mergeRemove) }, { timeoutMs: 180_000 })
      set(flowState, r.state)
      set(mergeAsk, null)
      void loadTickets()
      if (r.state.flows.some((f) => f.key === k)) return // the ticket is not done yet: the flow says why
      set(selected, null)
      if (r.note) set(error, r.note)
    })
  const text =
    info.state === 'MERGED'
      ? t('merge.already', { key: k, source })
      : t('merge.text', { base: info.base, method: t(`merge.method.${info.method}`), key: k, source })
  return (
    <Callout tone={conflict || info.state === 'CLOSED' ? 'danger' : 'warning'} icon="warning" title={t('merge.title', { base: info.base })}>
      <Stack gap="sm">
        <Text size="sm">{conflict ? t('merge.conflict', { base: info.base }) : info.state === 'CLOSED' ? t('merge.closed') : text}</Text>
        {!conflict && info.state !== 'CLOSED' && (
          <Checkbox label={t('merge.remove')} checked={read(mergeRemove)} onChange={(v) => set(mergeRemove, v)} />
        )}
        <Row gap="xs" wrap>
          {!conflict && info.state !== 'CLOSED' && (
            <Button variant="solid" tone="accent" icon="check" onPress={merge}>
              {t('merge.confirm')}
            </Button>
          )}
          <Button variant="ghost" onPress={() => set(mergeAsk, null)}>
            {t('merge.keep')}
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

/** Asks once before cancelling: terminal closed, status back, flow gone; workspace and files stay. */
function CancelBox({ flow, k, t }: { flow: Flow; k: string; t: T }) {
  const source = read(setupState)?.source === 'github' ? 'GitHub' : 'Jira'
  const cancel = () =>
    act(t('busy.cancel'), async () => {
      const r = await plugin.request('flows.cancel', { key: k }, { timeoutMs: 60_000 })
      set(flowState, r.state)
      void loadTickets()
      await openTicket(k)
      if (r.hint) set(error, r.hint)
    })
  const text = [
    t('cancel.text'),
    flow.statusBefore ? t('cancel.status', { key: k, source, status: flow.statusBefore }) : '',
    t(flowKind(flow) === 'git' ? 'cancel.keepGit' : 'cancel.keepFolder')
  ]
  return (
    <Callout tone="warning" icon="warning" title={t('cancel.title')}>
      <Stack gap="sm">
        <Text size="sm">{text.filter(Boolean).join(' ')}</Text>
        <Row gap="xs" wrap>
          <Button variant="solid" tone="danger" icon="close" onPress={cancel}>
            {t('cancel.confirm')}
          </Button>
          <Button variant="ghost" onPress={() => set(cancelAsk, false)}>
            {t('cancel.keep')}
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

/** The end of a flow without Git: look at the result, then close the ticket in one go. */
function CloseBox({ flow, k, t }: { flow: Flow; k: string; t: T }) {
  const source = read(setupState)?.source === 'github' ? 'GitHub' : 'Jira'
  const close = () =>
    act(t('busy.finish'), async () => {
      const state = await plugin.request('flows.close', { key: k, comment: read(closeComment) }, { timeoutMs: 60_000 })
      set(flowState, state)
      if (state.flows.some((f) => f.key === k)) return // not done in the ticket system: the flow says why
      set(closeComment, true)
      set(selected, null)
      await loadTickets()
    })
  return (
    <Stack gap="sm">
      <Callout tone="accent" icon="bell" title={t('finish.ready')}>
        {t('finish.help', { key: k, source })}
      </Callout>
      <Button variant="outline" icon="file-text" onPress={() => openFile(k, stepFile(flow, 'implement'))}>
        {t('finish.view')}
      </Button>
      {!flow.linked && <Checkbox label={t('finish.comment')} checked={read(closeComment)} onChange={(v) => set(closeComment, v)} />}
      <Button variant="solid" tone="accent" icon="check" onPress={close}>
        {t('finish.button')}
      </Button>
    </Stack>
  )
}

function MainAction({ flow, k, t, lang }: { flow: Flow | undefined; k: string; t: T; lang: Lang }) {
  const b = read(busy)
  if (b) return <Spinner label={b} />
  if (!flow) return <StartBox k={k} t={t} lang={lang} />
  if (readyToClose(flow)) return <CloseBox flow={flow} k={k} t={t} />
  if (flow.position === 'done') return read(mergeAsk) ? <MergeBox flow={flow} k={k} t={t} /> : <PrBox flow={flow} k={k} t={t} />
  if (flow.position === 'pr')
    return (
      <Stack gap="xs">
        <Button variant="solid" tone="accent" icon="upload" onPress={() => flowRequest('flows.pr', k, t('busy.pr'))}>
          {t('pr.button')}
        </Button>
        <Text muted size="xs">
          {t('pr.help')}
        </Text>
      </Stack>
    )
  const step = flow.position
  const st = flow.steps[step]
  if (st.status === 'proposal')
    return (
      <Stack gap="xs">
        <Callout tone="accent" icon="bell" title={t('proposal.title', { step: stepTitle(lang, step, flowKind(flow)) })}>
          {t('proposal.body')}
        </Callout>
        <Row gap="xs" wrap>
          <Button variant="solid" tone="accent" icon="check" onPress={() => flowRequest('flows.confirm', k, t('busy.confirm'))}>
            {t('proposal.confirm')}
          </Button>
          <Button variant="outline" icon="file-text" onPress={() => openFile(k, stepFile(flow, step))}>
            {t('proposal.view')}
          </Button>
        </Row>
      </Stack>
    )
  return (
    <Button icon="terminal" onPress={() => act(t('busy.open'), () => plugin.request('flows.open', { key: k }))}>
      {t(st.status === 'asking' ? 'agent.asking' : 'agent.go')}
    </Button>
  )
}

function Detail({ k, s, t }: { k: string; s: Setup; t: T }) {
  const i = read(issue)
  const flow = read(flowState).flows.find((f) => f.key === k)
  const title = i?.title ?? flow?.title
  const url = i?.url ?? flow?.url
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <IconButton icon="collapse" label={t('detail.back')} variant="ghost" size="sm" onPress={() => set(selected, null)} />
          <Heading level={2}>{k}</Heading>
          {i?.status && <StatusChip status={i.status} phase={i.phase} always />}
        </Row>
        {flow && !read(cancelAsk) && (
          <Button variant="ghost" size="sm" icon="close" tooltip={t('cancel.tooltip')} onPress={() => set(cancelAsk, true)}>
            {t('cancel.button')}
          </Button>
        )}
      </Row>
      {flow && read(cancelAsk) && <CancelBox flow={flow} k={k} t={t} />}
      {title ? <Text weight="medium">{title}</Text> : <Spinner label={t('detail.loading')} />}
      {i?.reporter && (
        <Text muted size="sm">
          {t('detail.reporter', { name: i.reporter })}
        </Text>
      )}
      {i && <StatusPicker k={k} current={i.status} t={t} />}
      <ErrorBox />
      {flow?.error && <Callout tone="warning">{flow.error}</Callout>}
      {flow?.statusHint && (
        <Callout tone="neutral" title={t('status.title')}>
          {flow.statusHint}
        </Callout>
      )}
      <MainAction flow={flow} k={k} t={t} lang={s.language} />
      {flow && <Steps flow={flow} t={t} lang={s.language} />}
      {i && (
        <Collapsible title={t('detail.text')}>
          <Markdown content={i.description || t('detail.noDescription')} />
        </Collapsible>
      )}
      <Collapsible title={t('detail.more')}>
        <Stack gap="xs">
          {url && (
            <Button variant="ghost" icon="open-external" onPress={() => act(t('busy.open'), () => shell.openExternal(url))}>
              {t('detail.openTicket', { source: s.source === 'github' ? 'GitHub' : 'Jira' })}
            </Button>
          )}
          {flow && isStep(flow.position) && (
            <Button variant="ghost" icon="refresh" onPress={() => flowRequest('flows.restart', k, t('busy.restart'))}>
              {t('detail.restart')}
            </Button>
          )}
        </Stack>
      </Collapsible>
    </Stack>
  )
}

/** Every status the workflow allows from here; the list reloads, so a done ticket leaves it. */
function StatusPicker({ k, current, t }: { k: string; current: string; t: T }) {
  const m = read(moves)
  const options = (m ?? []).filter((x) => x.status.toLowerCase() !== current.toLowerCase())
  const change = (id: string) =>
    act(t('busy.status'), async () => {
      set(issue, await plugin.request('tickets.move', { key: k, id }, { timeoutMs: 30_000 }))
      set(moves, null)
      void loadMoves(k)
      void loadTickets()
    })
  return (
    <Select
      label={t('detail.status')}
      value=""
      placeholder={t(m === null ? 'detail.statusLoading' : options.length ? 'detail.statusPick' : 'detail.statusNone')}
      options={options.map((x) => ({ value: x.id, label: x.status }))}
      disabled={!options.length}
      onChange={change}
    />
  )
}

function Options({ s, t }: { s: Setup; t: T }) {
  return (
    <Collapsible title={t('options.title')} description={t(`source.${s.source}`)}>
      <Stack gap="sm">
        <LanguagePicker s={s} t={t} />
        <Button variant="outline" icon="settings" onPress={() => set(editing, true)}>
          {t('options.changeSource')}
        </Button>
        {s.source !== 'github' && s.hasToken && (
          <Button
            variant="ghost"
            tone="danger"
            icon="delete"
            onPress={() =>
              act(t('busy.save'), async () => {
                set(setupState, await plugin.request('setup.disconnect'))
                set(tickets, null)
              })
            }
          >
            {t('options.disconnect')}
          </Button>
        )}
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const s = read(setupState)
  if (!s) return read(error) ? <ErrorBox /> : <Spinner label={translator('en')('panel.starting')} />
  const t = translator(s.language)
  if (!s.ready || read(editing))
    return (
      <Stack gap="md">
        <ErrorBox />
        <SetupCard s={s} t={t} />
      </Stack>
    )
  const k = read(selected)
  if (k) return <Detail k={k} s={s} t={t} />
  return (
    <Stack gap="md">
      <NeedsYouBox t={t} lang={s.language} />
      <ErrorBox />
      <FilterBar s={s} t={t} />
      <Tabs label={t('tabs.label')} value={read(tab)} onChange={(v) => showTab(v === 'browse' ? 'browse' : 'mine')}>
        <Tab value="mine" label={t('tickets.title')} icon="star">
          <TicketList s={s} t={t} />
        </Tab>
        <Tab value="browse" label={t('tabs.browse')} icon="folder">
          <Browser s={s} t={t} />
        </Tab>
      </Tabs>
      <Options s={s} t={t} />
    </Stack>
  )
}
