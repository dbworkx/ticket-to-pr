// Jira Cloud (REST v3, email and API token) and Jira Data Center or Server (REST v2, personal access token).
// Runs in the worker only; `fetch` is swappable so tests run without a network.
import type { T } from '../i18n'
import { adfToMarkdown, textToAdf } from './adf'
import { directTransition, isStatus, type Transition } from './status'
import type { BrowseNode, Phase, StatusChange, Ticket, TicketDetail, TicketFilter, TicketSource } from './types'

type Fetch = typeof globalThis.fetch

export type JiraOptions = {
  kind: 'cloud' | 'datacenter'
  baseUrl: string
  /** Jira Cloud only. */
  email?: string
  token: string
  jql: string
  t: T
  fetch?: Fetch
}

type RawIssue = {
  key: string
  fields: {
    summary?: string
    status?: { name?: string; statusCategory?: { key?: string } }
    issuetype?: { name?: string }
    updated?: string
    duedate?: string | null
    reporter?: { displayName?: string } | null
    description?: unknown
  }
}

const FIELDS = 'summary,status,issuetype,updated,duedate,reporter'
/** Rows per level in the ticket browser. */
const LIMIT = 100
const OPEN = 'statusCategory != Done'
const NO_SUBTASKS = 'issuetype not in subTaskIssueTypes()'
const AGILE = '/rest/agile/1.0'

type Page = { issues?: RawIssue[]; total?: number; isLast?: boolean; nextPageToken?: string }
type RawBoard = { id: number; name?: string; type?: string; location?: { projectKey?: string } }

/** A JQL string literal. */
export const jqlString = (value: string) => `"${value.replace(/[\\"]/g, '\\$&')}"`

/** Text for `text ~`: Lucene's special characters become spaces, and the last word matches as a prefix. */
export function jqlText(query: string): string {
  const words = query.replace(/[+\-&|!(){}[\]^~*?\\:"/]/g, ' ').trim().replace(/\s+/g, ' ')
  if (!words) return ''
  return (words.split(' ').at(-1) ?? '').length >= 3 ? `${words}*` : words
}

const ORDER: Record<TicketFilter['sort'], string> = {
  updated: 'updated DESC',
  priority: 'priority DESC, updated DESC',
  created: 'created DESC',
  'created-asc': 'created ASC',
  rank: 'Rank ASC'
}

/** The filter's JQL conditions. Status categories by id (2 to do, 4 in progress): names differ per language. */
export function filterClauses(f: TicketFilter): string[] {
  const c: string[] = []
  if (f.assignee === 'me') c.push('assignee = currentUser()')
  if (f.assignee === 'none') c.push('assignee is EMPTY')
  if (f.status === 'todo') c.push('statusCategory = 2')
  if (f.status === 'progress') c.push('statusCategory = 4')
  return c
}

/** Conditions joined with AND, then the filter's order. */
export function withFilter(conditions: readonly string[], f: TicketFilter): string {
  const where = [...conditions, ...filterClauses(f)].filter(Boolean).join(' AND ')
  return `${where ? `${where} ` : ''}ORDER BY ${ORDER[f.sort]}`
}

/** The user's JQL without its ORDER BY, which the filter's order replaces. */
export const withoutOrder = (jql: string) => jql.replace(/\border\s+by\b[\s\S]*$/i, '').trim()

const byName = <X extends { name?: string }>(a: X, b: X) => (a.name ?? '').localeCompare(b.name ?? '')

/** "jira.example.com/" becomes "https://jira.example.com". */
export function normalizeUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

export function createJira(o: JiraOptions): TicketSource {
  const base = normalizeUrl(o.baseUrl)
  const cloud = o.kind === 'cloud'
  const api = cloud ? '/rest/api/3' : '/rest/api/2'
  const auth = cloud ? `Basic ${Buffer.from(`${o.email ?? ''}:${o.token}`).toString('base64')}` : `Bearer ${o.token}`
  const doFetch = o.fetch ?? globalThis.fetch
  const t = o.t

  async function call<R>(path: string, init?: { method?: string; body?: unknown }, prefix = api): Promise<R> {
    let res: Response
    try {
      res = await doFetch(`${base}${prefix}${path}`, {
        method: init?.method ?? 'GET',
        headers: {
          Authorization: auth,
          Accept: 'application/json',
          ...(init?.body ? { 'Content-Type': 'application/json' } : {})
        },
        body: init?.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(20_000)
      })
    } catch (e) {
      throw new Error(t('jira.unreachable', { url: base, message: (e as Error).message }))
    }
    if (res.status === 401 || res.status === 403) throw new Error(t(cloud ? 'jira.deniedCloud' : 'jira.denied'))
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw Object.assign(new Error(t('jira.failed', { status: res.status, message: jiraMessage(text) })), { status: res.status })
    }
    // Transitions answer 204 without a body.
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as R
  }

  const browseUrl = (key: string) => `${base}/browse/${encodeURIComponent(key)}`

  function toTicket(raw: RawIssue): Ticket {
    return {
      key: raw.key,
      title: raw.fields.summary ?? '',
      status: raw.fields.status?.name ?? '',
      ...phaseOf(raw.fields.status?.statusCategory?.key),
      type: raw.fields.issuetype?.name ?? '',
      url: browseUrl(raw.key),
      updated: raw.fields.updated ?? '',
      branchKey: raw.key,
      group: raw.key.split('-')[0] ?? raw.key,
      ...(raw.fields.duedate ? { due: raw.fields.duedate } : {}),
      ...(raw.fields.reporter?.displayName ? { reporter: raw.fields.reporter.displayName } : {})
    }
  }

  async function search(jql: string, max: number): Promise<Page> {
    const q = new URLSearchParams({ jql, maxResults: String(max), fields: FIELDS })
    // Jira Cloud removed /search in 2025; /search/jql pages with a token instead of an offset.
    return call<Page>(`${cloud ? '/search/jql' : '/search'}?${q}`)
  }

  /** Board, sprint and backlog tickets from the agile API, in board order. */
  function agileIssues(path: string, f: TicketFilter): Promise<Page> {
    const q = new URLSearchParams({ jql: withFilter([OPEN, NO_SUBTASKS], f), maxResults: String(LIMIT), fields: FIELDS })
    return call<Page>(`${path}?${q}`, undefined, AGILE)
  }

  const more = (p: Page) => (p.total ?? 0) > (p.issues?.length ?? 0) || p.isLast === false || Boolean(p.nextPageToken)

  function ticketNodes(page: Page): BrowseNode[] {
    const nodes: BrowseNode[] = (page.issues ?? []).map((raw) => {
      const x = toTicket(raw)
      return {
        id: `ticket:${x.key}`,
        label: x.title || x.key,
        description: x.key,
        icon: /bug/i.test(x.type) ? 'bug' : 'file-text',
        ticket: x.key,
        tags: x.type ? [x.type] : [],
        ...(x.due ? { due: x.due } : {}),
        ...(x.reporter ? { reporter: x.reporter } : {}),
        ...(x.status ? { status: x.status } : {}),
        ...(x.phase ? { phase: x.phase } : {})
      }
    })
    if (more(page)) nodes.push({ id: 'note:more', label: t('browse.more', { n: nodes.length }), icon: 'info', note: true })
    return nodes
  }

  async function projects(): Promise<BrowseNode[]> {
    let raw: { key: string; name?: string }[] = []
    if (cloud) {
      for (let startAt = 0; startAt < 500; startAt += 100) {
        const page = await call<{ values?: { key: string; name?: string }[]; isLast?: boolean }>(
          `/project/search?${new URLSearchParams({ startAt: String(startAt), maxResults: '100', orderBy: 'name' })}`
        )
        raw.push(...(page.values ?? []))
        if (page.isLast !== false || !page.values?.length) break
      }
    } else {
      raw = await call<{ key: string; name?: string }[]>('/project')
    }
    return raw.sort(byName).map((p) => ({ id: `project:${p.key}`, label: p.name || p.key, description: p.key, icon: 'folder' }))
  }

  /** Open epics and "Without epic"; a project without epics shows its tickets directly. */
  async function projectChildren(key: string, f: TicketFilter): Promise<BrowseNode[]> {
    const project = `project = ${jqlString(key)}`
    let epics: RawIssue[] = []
    try {
      epics = (await search(`${project} AND issuetype = Epic AND ${OPEN} ORDER BY updated DESC`, LIMIT)).issues ?? []
    } catch {
      // The project has no epic type; the next search reports real errors.
    }
    if (!epics.length) return ticketNodes(await search(withFilter([project, NO_SUBTASKS, OPEN], f), LIMIT))
    return [
      ...epics.map((e): BrowseNode => ({ id: `epic:${e.key}`, label: e.fields.summary || e.key, description: e.key, icon: 'layers' })),
      { id: `noepic:${key}`, label: t('browse.noEpic'), icon: 'folder' }
    ]
  }

  // Jira Cloud links epics through `parent`; Data Center through the "Epic Link" field.
  const epicField = cloud ? 'parent' : '"Epic Link"'

  async function boards(): Promise<BrowseNode[]> {
    const raw: RawBoard[] = []
    for (let startAt = 0; startAt < 300; startAt += 50) {
      const page = await call<{ values?: RawBoard[]; isLast?: boolean }>(`/board?startAt=${startAt}&maxResults=50`, undefined, AGILE)
      raw.push(...(page.values ?? []))
      if (page.isLast !== false || !page.values?.length) break
    }
    return raw.sort(byName).map((b) => {
      const scrum = b.type === 'scrum'
      return {
        id: `board:${scrum ? 'scrum' : 'kanban'}:${b.id}`,
        label: b.name || String(b.id),
        description: [b.location?.projectKey, t(scrum ? 'browse.scrum' : 'browse.kanban')].filter(Boolean).join(' · '),
        icon: 'blocks'
      }
    })
  }

  /** Scrum: active and future sprints, then the backlog. Kanban: the board's open tickets. */
  async function boardChildren(type: string, id: string, f: TicketFilter): Promise<BrowseNode[]> {
    if (type === 'scrum') {
      try {
        const data = await call<{ values?: { id: number; name?: string; state?: string }[] }>(
          `/board/${id}/sprint?state=active,future&maxResults=50`,
          undefined,
          AGILE
        )
        const sprints = [...(data.values ?? [])].sort((a, b) => Number(b.state === 'active') - Number(a.state === 'active'))
        return [
          ...sprints.map((x): BrowseNode => ({
            id: `sprint:${x.id}`,
            label: x.name || String(x.id),
            description: t(x.state === 'active' ? 'browse.active' : 'browse.future'),
            icon: 'calendar'
          })),
          { id: `backlog:${id}`, label: t('browse.backlog'), icon: 'folder' }
        ]
      } catch {
        // The board has sprints switched off; show its tickets.
      }
    }
    return ticketNodes(await agileIssues(`/board/${id}/issue`, f))
  }

  const source: TicketSource = {
    modes: ['projects', 'boards'],

    async list(f) {
      const own = withoutOrder(o.jql)
      return ((await search(withFilter(own ? [`(${own})`] : [], f), 50)).issues ?? []).map(toTicket)
    },

    async children(mode, parent, f) {
      if (parent === null) return mode === 'boards' ? boards() : projects()
      const at = parent.indexOf(':')
      const kind = parent.slice(0, at)
      const value = parent.slice(at + 1)
      const numeric = (x: string | undefined) => (x && /^\d+$/.test(x) ? x : null)
      if (kind === 'project') return projectChildren(value, f)
      if (kind === 'epic') return ticketNodes(await search(withFilter([`${epicField} = ${jqlString(value)}`, OPEN], f), LIMIT))
      if (kind === 'noepic')
        return ticketNodes(
          await search(
            withFilter([`project = ${jqlString(value)}`, `${epicField} is EMPTY`, 'issuetype != Epic', NO_SUBTASKS, OPEN], f),
            LIMIT
          )
        )
      if (kind === 'board') {
        const [type, id] = value.split(':')
        const n = numeric(id)
        return n ? boardChildren(type ?? '', n, f) : []
      }
      const n = numeric(value)
      if (kind === 'sprint' && n) return ticketNodes(await agileIssues(`/sprint/${n}/issue`, f))
      if (kind === 'backlog' && n) return ticketNodes(await agileIssues(`/board/${n}/backlog`, f))
      return []
    },

    async search(query, f) {
      const q = query.trim()
      if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(q)) {
        try {
          return [await source.get(q.toUpperCase())]
        } catch (e) {
          // Not a ticket (e.g. "UTF-8"): search it as text.
          if ((e as { status?: number }).status !== 404) throw e
        }
      }
      const text = jqlText(q)
      if (!text) return []
      return ((await search(withFilter([`text ~ ${jqlString(text)}`], f), 30)).issues ?? []).map(toTicket)
    },

    async get(key): Promise<TicketDetail> {
      const q = new URLSearchParams({ fields: `${FIELDS},description` })
      const raw = await call<RawIssue>(`/issue/${encodeURIComponent(key)}?${q}`)
      const d = raw.fields.description
      return { ...toTicket(raw), description: cloud ? adfToMarkdown(d) : typeof d === 'string' ? d : '' }
    },

    async setStatus(ticket, targets): Promise<StatusChange> {
      if (isStatus(ticket.status, targets)) return { kind: 'already', status: ticket.status }
      const path = `/issue/${encodeURIComponent(ticket.key)}/transitions`
      const data = await call<{ transitions?: { id: string; name?: string; to?: { name?: string } }[] }>(path)
      const all: Transition[] = (data.transitions ?? []).map((x) => ({ id: String(x.id), name: x.name ?? '', to: x.to?.name ?? '' }))
      const hit = directTransition(all, targets)
      if (!hit) return { kind: 'noDirect', current: ticket.status, target: targets[0] ?? '' }
      await call(path, { method: 'POST', body: { transition: { id: hit.id } } })
      return { kind: 'moved', from: ticket.status, to: hit.to || hit.name }
    },

    close: (ticket, targets, others) => source.setStatus(ticket, targets, others),

    revert: (ticket, before) => source.setStatus(ticket, [before], []),

    async moves(key) {
      const data = await call<{ transitions?: { id: string; name?: string; to?: { name?: string } }[] }>(`/issue/${encodeURIComponent(key)}/transitions`)
      const seen = new Set<string>()
      return (data.transitions ?? []).flatMap((x) => {
        const status = x.to?.name || x.name || ''
        if (!status || seen.has(status.toLowerCase())) return []
        seen.add(status.toLowerCase())
        return [{ id: String(x.id), status }]
      })
    },

    async move(key, id) {
      await call(`/issue/${encodeURIComponent(key)}/transitions`, { method: 'POST', body: { transition: { id } } })
    },

    async comment(key, text) {
      await call(`/issue/${encodeURIComponent(key)}/comment`, { method: 'POST', body: { body: cloud ? textToAdf(text) : text } })
    },

    prReference: ({ key, url }) => `Jira: [${key}](${url})`
  }
  return source
}

const PHASES: Record<string, Phase> = { new: 'todo', indeterminate: 'progress', done: 'done' }

function phaseOf(category: string | undefined): { phase?: Phase } {
  const phase = category ? PHASES[category] : undefined
  return phase ? { phase } : {}
}

function jiraMessage(text: string): string {
  try {
    const data = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> }
    const parts = [...(data.errorMessages ?? []), ...Object.values(data.errors ?? {})]
    if (parts.length) return parts.join(' ')
  } catch {
    // not JSON
  }
  return text.slice(0, 200) || '–'
}
