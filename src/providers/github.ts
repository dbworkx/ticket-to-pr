// GitHub Issues through the GitHub CLI (`gh api`): no token of its own, gh is needed for the draft PR anyway.
// GitHub has no workflow status; Ardea uses labels that already exist in the repo.
import type { T } from '../i18n'
import type { RunResult } from '../system'
import { isStatus } from './status'
import type { BrowseNode, StatusChange, Ticket, TicketDetail, TicketFilter, TicketSource } from './types'

/** Runs `gh` with these arguments. */
export type Gh = (args: string[]) => Promise<RunResult>

type RawIssue = {
  number: number
  title?: string
  state?: string
  html_url?: string
  updated_at?: string
  body?: string | null
  labels?: (string | { name?: string })[]
  type?: { name?: string } | null
  pull_request?: unknown
  repository?: { full_name?: string }
  repository_url?: string
  milestone?: { due_on?: string | null } | null
  user?: { login?: string } | null
}

type RawRepo = {
  full_name: string
  private?: boolean
  archived?: boolean
  has_issues?: boolean
  owner?: { login?: string; type?: string }
}

/** Rows per repository in the ticket browser. */
const LIMIT = 100

/** GitHub sorts by creation or last update; priority and rank fall back to last update. */
function sortArgs(f: TicketFilter, directionName: 'direction' | 'order'): string[] {
  const created = f.sort === 'created' || f.sort === 'created-asc'
  return ['-f', `sort=${created ? 'created' : 'updated'}`, '-f', `${directionName}=${f.sort === 'created-asc' ? 'asc' : 'desc'}`]
}

export function parseKey(key: string): { repo: string; number: number } | null {
  const m = key.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/)
  return m ? { repo: m[1], number: Number(m[2]) } : null
}

/** owner/repo from a remote URL (https or ssh, github.com or GitHub Enterprise). */
export function repoFromRemote(url: string): string | null {
  const m = url.trim().match(/[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/)
  return m ? `${m[1]}/${m[2]}` : null
}

export function createGitHub(o: { gh: Gh; t: T }): TicketSource {
  const t = o.t

  async function api<R>(args: string[]): Promise<R> {
    const r = await o.gh(['api', ...args])
    if (r.code !== 0) {
      const err = (r.stderr || r.stdout).trim()
      if (/ENOENT|not found: gh|command not found/i.test(err)) throw new Error(t('github.noGh'))
      if (/gh auth login|not logged in/i.test(err)) throw new Error(t('github.noAuth'))
      throw new Error(t('github.failed', { message: err.slice(0, 300) || String(r.code) }))
    }
    return (r.stdout.trim() ? JSON.parse(r.stdout) : undefined) as R
  }

  function toTicket(raw: RawIssue): Ticket {
    const repo = raw.repository?.full_name ?? raw.repository_url?.split('/repos/')[1] ?? ''
    const labels = (raw.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean)
    return {
      key: `${repo}#${raw.number}`,
      title: raw.title ?? '',
      status: labels.join(', ') || (raw.state ?? ''),
      type: raw.type?.name || 'Issue',
      url: raw.html_url ?? '',
      updated: raw.updated_at ?? '',
      branchKey: `issue-${raw.number}`,
      group: repo,
      repo,
      labels,
      ...(raw.milestone?.due_on ? { due: raw.milestone.due_on.slice(0, 10) } : {}),
      ...(raw.user?.login ? { reporter: raw.user.login } : {})
    }
  }

  function keyParts(key: string): { repo: string; number: number } {
    const parts = parseKey(key)
    if (!parts) throw new Error(t('github.badKey', { key }))
    return parts
  }

  /** Repositories I own, collaborate on or reach through an organization; most recently pushed first. */
  async function myRepos(): Promise<RawRepo[]> {
    const raw = await api<RawRepo[]>([
      '-X',
      'GET',
      '/user/repos',
      '-f',
      'sort=pushed',
      '-f',
      'per_page=100',
      '-f',
      'affiliation=owner,collaborator,organization_member'
    ])
    return raw.filter((r) => !r.archived && r.has_issues !== false)
  }

  async function repoIssues(repo: string, f: TicketFilter): Promise<BrowseNode[]> {
    const assignee = f.assignee === 'none' ? ['-f', 'assignee=none'] : f.assignee === 'me' ? ['-f', `assignee=${await myLogin()}`] : []
    const raw = await api<RawIssue[]>([
      '-X',
      'GET',
      `/repos/${repo}/issues`,
      '-f',
      'state=open',
      '-f',
      `per_page=${LIMIT}`,
      ...assignee,
      ...sortArgs(f, 'direction')
    ])
    const nodes = raw
      .filter((i) => !i.pull_request)
      .map((i): BrowseNode => {
        const x = toTicket({ ...i, repository: { full_name: repo } })
        return {
          id: `ticket:${x.key}`,
          label: x.title || x.key,
          description: `#${i.number}`,
          icon: x.labels?.some((l) => /bug/i.test(l)) ? 'bug' : 'file-text',
          ticket: x.key,
          tags: x.labels ?? [],
          ...(x.due ? { due: x.due } : {}),
          ...(x.reporter ? { reporter: x.reporter } : {}),
          ...(x.status ? { status: x.status } : {})
        }
      })
    if (raw.length >= LIMIT) nodes.push({ id: 'note:more', label: t('browse.more', { n: nodes.length }), icon: 'info', note: true })
    return nodes
  }

  async function myLogin(): Promise<string> {
    return (await api<{ login: string }>(['/user'])).login
  }

  const source: TicketSource = {
    modes: ['projects'],

    async children(_mode, parent, f) {
      if (parent === null)
        return (await myRepos()).map((r) => ({
          id: `repo:${r.full_name}`,
          label: r.full_name,
          description: r.private ? t('browse.private') : undefined,
          icon: 'folder'
        }))
      const repo = parent.startsWith('repo:') ? parent.slice(5) : ''
      return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repoIssues(repo, f) : []
    },

    /** owner/repo#12 opens the issue; other text searches open issues in the owners of my repositories. */
    async search(query, f) {
      const q = query.trim()
      if (parseKey(q)) {
        try {
          return [await source.get(q)]
        } catch {
          return []
        }
      }
      const words = q.replace(/[:"]/g, ' ').trim().replace(/\s+/g, ' ')
      if (!words) return []
      const owners = new Map<string, string>()
      for (const r of await myRepos()) if (r.owner?.login) owners.set(r.owner.login, r.owner.type ?? 'User')
      if (!owners.size) return []
      const scope = [...owners]
        .slice(0, 10)
        .map(([login, type]) => `${type === 'Organization' ? 'org' : 'user'}:${login}`)
        .join(' ')
      const assignee = f.assignee === 'me' ? ' assignee:@me' : f.assignee === 'none' ? ' no:assignee' : ''
      const data = await api<{ items?: RawIssue[] }>([
        '-X',
        'GET',
        '/search/issues',
        '-f',
        `q=${words} is:issue is:open${assignee} ${scope}`,
        '-f',
        'per_page=30',
        ...sortArgs(f, 'order')
      ])
      return (data.items ?? []).filter((i) => !i.pull_request).map(toTicket)
    },

    /** Issues assigned to me, so "unassigned" finds none. */
    async list(f) {
      if (f.assignee === 'none') return []
      const raw = await api<RawIssue[]>([
        '-X',
        'GET',
        '/issues',
        '-f',
        'filter=assigned',
        '-f',
        'state=open',
        '-f',
        'per_page=50',
        ...sortArgs(f, 'direction')
      ])
      return raw.filter((i) => !i.pull_request).map(toTicket)
    },

    async get(key): Promise<TicketDetail> {
      const { repo, number } = keyParts(key)
      const raw = await api<RawIssue>([`/repos/${repo}/issues/${number}`])
      return { ...toTicket({ ...raw, repository: { full_name: repo } }), description: raw.body ?? '' }
    },

    async setStatus(ticket, targets, others): Promise<StatusChange> {
      const { repo, number } = keyParts(ticket.key)
      const labels = ticket.labels ?? []
      const current = labels.find((l) => isStatus(l, targets))
      if (current) return { kind: 'already', status: current }
      const repoLabels = await api<{ name: string }[]>(['-X', 'GET', `/repos/${repo}/labels`, '-f', 'per_page=100'])
      const target = repoLabels.map((l) => l.name).find((n) => isStatus(n, targets))
      if (!target) return { kind: 'noLabel', target: targets[0] ?? '', repo }
      await api(['-X', 'POST', `/repos/${repo}/issues/${number}/labels`, '-f', `labels[]=${target}`])
      const old = labels.filter((l) => isStatus(l, others))
      for (const l of old) {
        await api(['-X', 'DELETE', `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(l)}`]).catch(() => undefined)
      }
      return { kind: 'moved', from: old.join(', ') || ticket.status, to: target }
    },

    async close(ticket, _targets, others) {
      const { repo, number } = keyParts(ticket.key)
      for (const l of (ticket.labels ?? []).filter((l) => isStatus(l, others))) {
        await api(['-X', 'DELETE', `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(l)}`]).catch(() => undefined)
      }
      await api(['-X', 'PATCH', `/repos/${repo}/issues/${number}`, '-f', 'state=closed', '-f', 'state_reason=completed'])
      return { kind: 'moved', from: ticket.status, to: 'closed' }
    },

    async revert(ticket, _before, ours) {
      const { repo, number } = keyParts(ticket.key)
      const old = (ticket.labels ?? []).filter((l) => isStatus(l, ours))
      if (!old.length) return { kind: 'already', status: ticket.status }
      for (const l of old) await api(['-X', 'DELETE', `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(l)}`])
      return { kind: 'moved', from: old.join(', '), to: ticket.status }
    },

    async moves(key) {
      const { repo, number } = keyParts(key)
      const raw = await api<RawIssue>([`/repos/${repo}/issues/${number}`])
      return raw.state === 'closed' ? [{ id: 'reopen', status: 'open' }] : [{ id: 'close', status: 'closed' }]
    },

    async move(key, id) {
      const { repo, number } = keyParts(key)
      const state = id === 'close' ? ['state=closed', 'state_reason=completed'] : id === 'reopen' ? ['state=open'] : null
      if (!state) throw new Error(`Unknown status change: ${id}`)
      await api(['-X', 'PATCH', `/repos/${repo}/issues/${number}`, ...state.flatMap((x) => ['-f', x])])
    },

    async comment(key, text) {
      const { repo, number } = keyParts(key)
      await api(['-X', 'POST', `/repos/${repo}/issues/${number}/comments`, '-f', `body=${text}`])
    },

    // GitHub closes the issue when the PR is merged.
    prReference: ({ key }) => `Closes ${key}`
  }
  return source
}
