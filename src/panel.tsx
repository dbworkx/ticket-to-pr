// Ardea's sidebar: "Needs you" on top, then my tickets. Clicking a ticket shows its flow.
// No build step: Orca compiles it on load.
import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  Markdown,
  plugin,
  read,
  Row,
  Select,
  set,
  shell,
  Spinner,
  Stack,
  Text,
  type IconName,
  type PanelContext
} from 'orca'
import { isStep, STEPS, stepFile, type Flow, type StepStatus } from './flow'
import { translator, type Lang, type T } from './i18n'
import { stepTitle } from './prompts'
import type { ProjectChoice, Setup, State } from './protocol'
import type { SourceId, Ticket, TicketDetail } from './providers/types'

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
const projects = atom<ProjectChoice | null>(null)
const projectPick = atom<string | null>(null)
const busy = atom<string | null>(null)
const error = atom<string | null>(null)

type FlowAction = 'flows.confirm' | 'flows.restart' | 'flows.pr' | 'flows.link' | 'flows.forget'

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
    set(tickets, await plugin.request('tickets.list', undefined, { timeoutMs: 30_000 }))
  } catch (e) {
    set(tickets, [])
    set(error, message(e))
  }
}

async function openTicket(key: string): Promise<void> {
  set(selected, key)
  set(issue, null)
  set(projects, null)
  set(projectPick, null)
  set(error, null)
  try {
    set(issue, await plugin.request('tickets.get', { key }))
    if (!read(flowState).flows.some((f) => f.key === key)) set(projects, await plugin.request('tickets.projects', { key }))
  } catch (e) {
    set(error, message(e))
  }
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
    set(setupState, next)
    if (next.ready) void loadTickets()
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
  if (flow.position === 'done') return t('flowline.done')
  if (flow.position === 'pr') return t('flowline.pr')
  return `${stepTitle(lang, flow.position)}: ${t(`step.${flow.steps[flow.position].status}`)}`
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
            title={x.reason === 'pr' ? t('needs.pr') : t(x.reason === 'asking' ? 'needs.asking' : 'needs.proposal', { step: stepTitle(lang, x.step ?? 'clarify') })}
            description={`${x.key} · ${x.title}`}
            onPress={() => openTicket(x.key)}
          />
        ))}
      </List>
    </Stack>
  )
}

function TicketList({ s, t }: { s: Setup; t: T }) {
  const list = read(tickets)
  const byKey = new Map(read(flowState).flows.map((f) => [f.key, f]))
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={2}>{t('tickets.title')}</Heading>
        <IconButton icon="refresh" label={t('tickets.reload')} variant="ghost" size="sm" onPress={loadTickets} />
      </Row>
      {list === null ? (
        <Spinner label={t('tickets.loading')} />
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
                description={[x.key, ...(f ? [flowLine(f, t, s.language)] : [x.type, x.status])].filter(Boolean).join(' · ')}
                onPress={() => openTicket(x.key)}
              />
            )
          })}
        </List>
      )}
    </Stack>
  )
}

function Steps({ flow, t, lang }: { flow: Flow; t: T; lang: Lang }) {
  return (
    <List label={t('steps.label')}>
      {STEPS.map((step) => {
        const st = flow.steps[step.id]
        const hasFile = st.status === 'proposal' || st.status === 'confirmed'
        return (
          <ListItem
            icon={STATUS_ICON[st.status]}
            title={stepTitle(lang, step.id)}
            description={t(`step.${st.status}`) + (hasFile ? ` · ${t('steps.view')}` : '')}
            current={flow.position === step.id}
            disabled={!hasFile}
            onPress={() => openFile(flow.key, step.file)}
          />
        )
      })}
      <ListItem
        icon={flow.prUrl ? 'check' : 'branch'}
        title={t('steps.pr')}
        description={t(flow.prUrl ? 'steps.prCreated' : 'steps.prOpen')}
        current={flow.position === 'pr'}
        disabled
      />
    </List>
  )
}

function StartBox({ k, t }: { k: string; t: T }) {
  const choice = read(projects)
  if (!choice) return read(error) ? null : <Spinner label={t('detail.loading')} />
  if (!choice.projects.length) return <Callout tone="warning">{t('start.noProjects')}</Callout>
  const pick = read(projectPick) ?? choice.suggested ?? ''
  const start = () =>
    act(t('busy.start'), async () =>
      set(flowState, await plugin.request('flows.start', { key: k, projectId: pick }, { timeoutMs: 120_000 }))
    )
  return (
    <Stack gap="xs">
      <Select
        label={t('start.project')}
        value={pick}
        placeholder={t('start.projectPlaceholder')}
        options={choice.projects.map((p) => ({ value: p.id, label: p.name }))}
        onChange={(v) => set(projectPick, v)}
      />
      <Button variant="solid" tone="accent" icon="play" disabled={!pick} onPress={start}>
        {t('start.button')}
      </Button>
      <Text muted size="xs">
        {t('start.help')}
      </Text>
    </Stack>
  )
}

function MainAction({ flow, k, t, lang }: { flow: Flow | undefined; k: string; t: T; lang: Lang }) {
  const b = read(busy)
  if (b) return <Spinner label={b} />
  if (!flow) return <StartBox k={k} t={t} />
  if (flow.position === 'done')
    return (
      <Row gap="xs" wrap>
        <Button variant="solid" tone="accent" icon="open-external" onPress={() => act(t('busy.open'), () => shell.openExternal(flow.prUrl ?? ''))}>
          {t('done.openPr')}
        </Button>
        {!flow.linked && (
          <Button variant="outline" icon="link" onPress={() => flowRequest('flows.link', k, t('busy.link'))}>
            {t('done.link')}
          </Button>
        )}
      </Row>
    )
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
        <Callout tone="accent" icon="bell" title={t('proposal.title', { step: stepTitle(lang, step) })}>
          {t('proposal.body')}
        </Callout>
        <Row gap="xs" wrap>
          <Button variant="solid" tone="accent" icon="check" onPress={() => flowRequest('flows.confirm', k, t('busy.confirm'))}>
            {t('proposal.confirm')}
          </Button>
          <Button variant="outline" icon="file-text" onPress={() => openFile(k, stepFile(step))}>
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
      <Row gap="xs" align="center">
        <IconButton icon="collapse" label={t('detail.back')} variant="ghost" size="sm" onPress={() => set(selected, null)} />
        <Heading level={2}>{k}</Heading>
        {i?.status && <Badge>{i.status}</Badge>}
      </Row>
      {title ? <Text weight="medium">{title}</Text> : <Spinner label={t('detail.loading')} />}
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
          {flow && (
            <Button variant="ghost" tone="danger" icon="delete" onPress={() => flowRequest('flows.forget', k, t('busy.forget'))}>
              {t('detail.forget')}
            </Button>
          )}
        </Stack>
      </Collapsible>
    </Stack>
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
      <TicketList s={s} t={t} />
      <Options s={s} t={t} />
    </Stack>
  )
}
