// When a ticket is due, relative to today. Due dates are calendar days (YYYY-MM-DD), compared in local time.

export type Due = { kind: 'overdue' | 'today' | 'soon' | 'later'; days: number }

/** "Soon" means within this many days. */
export const SOON_DAYS = 3

const DAY = 86_400_000

/** Days from `today` to `due`; null without a valid date. */
export function dueState(due: string | undefined, today: Date, soonDays = SOON_DAYS): Due | null {
  const m = due?.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  // Rounding absorbs daylight saving changes between the two midnights.
  const days = Math.round((at.getTime() - start.getTime()) / DAY)
  if (Number.isNaN(days)) return null
  if (days < 0) return { kind: 'overdue', days: -days }
  if (days === 0) return { kind: 'today', days: 0 }
  return { kind: days <= soonDays ? 'soon' : 'later', days }
}

/** Overdue, today or soon: worth marking. */
export const isUrgent = (d: Due | null): d is Due => d !== null && d.kind !== 'later'
