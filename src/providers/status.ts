// Matching status names from the settings, e.g. "In Progress, In Arbeit" (Jira shows names per language).

export type Transition = { id: string; name: string; to: string }

export function statusNames(setting: string): string[] {
  return setting
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

export function isStatus(current: string, targets: readonly string[]): boolean {
  return targets.some((g) => same(current, g))
}

/**
 * Which transition leads straight to one of the targets? Matches the target status, then the
 * transition's name. Ardea never takes several steps: statuses in between are human sign-offs.
 */
export function directTransition(transitions: readonly Transition[], targets: readonly string[]): Transition | null {
  return (
    transitions.find((t) => targets.some((g) => same(t.to, g))) ??
    transitions.find((t) => targets.some((g) => same(t.name, g))) ??
    null
  )
}
