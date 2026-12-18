// What every ticket system offers Ardea. Jira and GitHub implement it; more can follow.

export type SourceId = 'jira-cloud' | 'jira-datacenter' | 'github'

export type Ticket = {
  /** ABC-12 in Jira, owner/repo#12 in GitHub. */
  key: string
  title: string
  status: string
  /** Jira's status category, for the status badge's colour. */
  phase?: Phase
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
  /** Due date (YYYY-MM-DD): Jira's due date, GitHub's milestone due date. */
  due?: string
  /** Who created the ticket: Jira's reporter, the GitHub login of the issue's author. */
  reporter?: string
}

export type Phase = 'todo' | 'progress' | 'done'

export type TicketDetail = Ticket & { description: string }

/** A status the ticket can go to in one step: a Jira transition, or closing or reopening a GitHub issue. */
export type StatusMove = { id: string; status: string }

export type StatusChange =
  | { kind: 'already'; status: string }
  | { kind: 'moved'; from: string; to: string }
  /** Jira: the workflow does not allow a direct move from the current status. */
  | { kind: 'noDirect'; current: string; target: string }
  /** GitHub: no label with a target name exists in the repo. */
  | { kind: 'noLabel'; target: string; repo: string }

/** Filters and order the ticket system applies itself. */
export type TicketFilter = {
  assignee: 'all' | 'me' | 'none'
  /** Jira's status categories; GitHub knows only open issues. */
  status: 'open' | 'todo' | 'progress'
  /** Priority and rank are Jira only; GitHub sorts those by last update. */
  sort: 'updated' | 'priority' | 'created' | 'created-asc' | 'rank'
}

/** How the ticket browser groups tickets: by project and epic, or by board and sprint. */
export type BrowseMode = 'projects' | 'boards'

/**
 * One row in the ticket browser. With `ticket` it is a ticket; otherwise a group whose rows
 * `children(mode, id)` loads. Ids describe themselves (`project:ABC`, `sprint:7`), so a child
 * needs no path to its parents.
 */
export type BrowseNode = {
  id: string
  label: string
  description?: string
  icon: 'folder' | 'layers' | 'calendar' | 'blocks' | 'file-text' | 'bug' | 'info'
  /** Set on ticket rows: the ticket's key. */
  ticket?: string
  /** Ticket rows: the issue type in Jira, the labels in GitHub, for the panel's type filter. */
  tags?: string[]
  /** Ticket rows: the due date, for the panel's urgency marks. */
  due?: string
  /** Ticket rows: who created the ticket. */
  reporter?: string
  /** Ticket rows: the status and its category. */
  status?: string
  phase?: Phase
  /** A row that only informs, such as "showing the newest 100". */
  note?: boolean
}

export interface TicketSource {
  list(filter: TicketFilter): Promise<Ticket[]>
  /** The structures this system offers; GitHub has only repositories ('projects'). */
  readonly modes: readonly BrowseMode[]
  /** The top level with `parent` null. */
  children(mode: BrowseMode, parent: string | null, filter: TicketFilter): Promise<BrowseNode[]>
  /** A ticket key opens that ticket; any other text searches titles and descriptions. */
  search(query: string, filter: TicketFilter): Promise<Ticket[]>
  get(key: string): Promise<TicketDetail>
  /**
   * Moves the ticket to the first target it can reach in one step. `others` are the names of
   * Ardea's other status, which GitHub removes as labels.
   */
  setStatus(ticket: TicketDetail, targets: readonly string[], others: readonly string[]): Promise<StatusChange>
  /** Done with the ticket: Jira moves it to a target status as setStatus does, GitHub closes the issue. */
  close(ticket: TicketDetail, targets: readonly string[], others: readonly string[]): Promise<StatusChange>
  /** Cancelling: back to the status before Ardea's (Jira); GitHub removes Ardea's status labels. */
  revert(ticket: TicketDetail, before: string, ours: readonly string[]): Promise<StatusChange>
  /** Where the ticket can go from its current status, each target once. */
  moves(key: string): Promise<StatusMove[]>
  /** Takes one of the ids `moves` returned. */
  move(key: string, id: string): Promise<void>
  comment(key: string, text: string): Promise<void>
  /** The draft PR's first line, linking the ticket. */
  prReference(ticket: { key: string; url: string }): string
}
