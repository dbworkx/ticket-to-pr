// GitHub Issues through the GitHub CLI (`gh api`): no token of its own, gh is needed for the draft PR anyway.
// GitHub has no workflow status; Ardea uses labels that already exist in the repo.
import type { T } from '../i18n'
import type { RunResult } from '../system'
import { isStatus } from './status'
import type { StatusChange, Ticket, TicketDetail, TicketSource } from './types'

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
      labels
    }
  }

  function keyParts(key: string): { repo: string; number: number } {
    const parts = parseKey(key)
    if (!parts) throw new Error(t('github.badKey', { key }))
    return parts
  }

  return {
    async list() {
      const raw = await api<RawIssue[]>(['-X', 'GET', '/issues', '-f', 'filter=assigned', '-f', 'state=open', '-f', 'per_page=50'])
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

    async comment(key, text) {
      const { repo, number } = keyParts(key)
      await api(['-X', 'POST', `/repos/${repo}/issues/${number}/comments`, '-f', `body=${text}`])
    },

    // GitHub closes the issue when the PR is merged.
    prReference: ({ key }) => `Closes ${key}`
  }
}
