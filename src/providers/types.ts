// What every ticket system offers Ardea. Jira and GitHub implement it; more can follow.

export type SourceId = 'jira-cloud' | 'jira-datacenter' | 'github'

export type Ticket = {
  /** ABC-12 in Jira, owner/repo#12 in GitHub. */
  key: string
  title: string
  status: string
  type: string
  url: string
  updated: string
  /** Start of branch and workspace names: ABC-12 or issue-12. */
  branchKey: string
  /** Tickets with the same group usually live in the same Orca project: Jira project key or GitHub repo. */
  group: string
  /** GitHub only: owner/repo, to find the matching Orca project by its remote. */
  repo?: string
  /** GitHub only: the issue's labels, which stand in for a status. */
  labels?: string[]
}

export type TicketDetail = Ticket & { description: string }

export type StatusChange =
  | { kind: 'already'; status: string }
  | { kind: 'moved'; from: string; to: string }
  /** Jira: the workflow does not allow a direct move from the current status. */
  | { kind: 'noDirect'; current: string; target: string }
  /** GitHub: no label with a target name exists in the repo. */
  | { kind: 'noLabel'; target: string; repo: string }

export interface TicketSource {
  list(): Promise<Ticket[]>
  get(key: string): Promise<TicketDetail>
  /**
   * Moves the ticket to the first target it can reach in one step. `others` are the names of
   * Ardea's other status, which GitHub removes as labels.
   */
  setStatus(ticket: TicketDetail, targets: readonly string[], others: readonly string[]): Promise<StatusChange>
  comment(key: string, text: string): Promise<void>
  /** The draft PR's first line, linking the ticket. */
  prReference(ticket: { key: string; url: string }): string
}
