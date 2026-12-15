// Jira Cloud (REST v3, email and API token) and Jira Data Center or Server (REST v2, personal access token).
// Runs in the worker only; `fetch` is swappable so tests run without a network.
import type { T } from '../i18n'
import { adfToMarkdown, textToAdf } from './adf'
import { directTransition, isStatus, type Transition } from './status'
import type { StatusChange, Ticket, TicketDetail, TicketSource } from './types'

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
    status?: { name?: string }
    issuetype?: { name?: string }
    updated?: string
    description?: unknown
  }
}

const FIELDS = 'summary,status,issuetype,updated'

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

  async function call<R>(path: string, init?: { method?: string; body?: unknown }): Promise<R> {
    let res: Response
    try {
      res = await doFetch(`${base}${api}${path}`, {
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
      throw new Error(t('jira.failed', { status: res.status, message: jiraMessage(text) }))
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
      type: raw.fields.issuetype?.name ?? '',
      url: browseUrl(raw.key),
      updated: raw.fields.updated ?? '',
      branchKey: raw.key,
      group: raw.key.split('-')[0] ?? raw.key
    }
  }

  return {
    async list() {
      const q = new URLSearchParams({ jql: o.jql, maxResults: '50', fields: FIELDS })
      // Jira Cloud removed /search in 2025; /search/jql pages with a token instead of an offset.
      const data = await call<{ issues?: RawIssue[] }>(`${cloud ? '/search/jql' : '/search'}?${q}`)
      return (data.issues ?? []).map(toTicket)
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

    async comment(key, text) {
      await call(`/issue/${encodeURIComponent(key)}/comment`, { method: 'POST', body: { body: cloud ? textToAdf(text) : text } })
    },

    prReference: ({ key, url }) => `Jira: [${key}](${url})`
  }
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
