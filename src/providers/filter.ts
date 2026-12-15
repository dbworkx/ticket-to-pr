// What the ticket system filters and sorts itself. Type and quick text are filtered in the panel.
import type { TicketFilter } from './types'

export const DEFAULT_FILTER: TicketFilter = { assignee: 'all', status: 'open', sort: 'updated' }

const pick = <V extends string>(value: unknown, allowed: readonly V[], fallback: V): V =>
  allowed.includes(value as V) ? (value as V) : fallback

/** Whatever the panel sent, a valid filter. */
export function normalizeFilter(value: unknown): TicketFilter {
  const o = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return {
    assignee: pick(o.assignee, ['all', 'me', 'none'] as const, 'all'),
    status: pick(o.status, ['open', 'todo', 'progress'] as const, 'open'),
    sort: pick(o.sort, ['updated', 'priority', 'created', 'created-asc', 'rank'] as const, 'updated')
  }
}
