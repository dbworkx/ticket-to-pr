// The contract between the panel (src/panel.tsx) and the worker (src/worker.ts).
import type { Depth, Flow, NeedsYou } from './flow'
import type { Lang } from './i18n'
import type { BrowseMode, BrowseNode, SourceId, StatusMove, Ticket, TicketDetail, TicketFilter } from './providers/types'

export type Setup = {
  source: SourceId
  jiraUrl: string
  hasToken: boolean
  hasEmail: boolean
  /** Everything the chosen ticket system needs is filled in. */
  ready: boolean
  language: Lang
}

export type SetupInput = { source: SourceId; jiraUrl?: string; email?: string; token?: string }

/** The project id for "no project": Ardea's own folder (`inbox`), with one subfolder per ticket. */
export const NO_PROJECT = 'ardea:none'

export type MergeMethod = 'squash' | 'merge' | 'rebase'

export type PrInfo = {
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  draft: boolean
  base: string
  /** GitHub's answer: MERGEABLE, CONFLICTING or UNKNOWN while it still checks. */
  mergeable: string
  /** The first of squash, merge and rebase the repository allows. */
  method: MergeMethod
}

export type ProjectChoice = {
  projects: { id: string; name: string; kind: 'git' | 'folder' }[]
  /** A project id or NO_PROJECT. */
  suggested: string | null
  /** The folder for tickets without a project as the person reads it, e.g. ~/Tickets without project. */
  inbox: string
}

export type State = { flows: Flow[]; needsYou: NeedsYou[] }

type ByKey = { input: { key: string }; output: State }

declare module 'orca' {
  interface PluginRequests {
    /** What is set up (secrets only as yes or no). */
    'setup.get': { output: Setup }
    /** Saves the ticket system, its address and secrets; empty secrets keep the saved ones. */
    'setup.save': { input: SetupInput; output: Setup }
    'setup.language': { input: { language: Lang }; output: Setup }
    /** Deletes the saved secrets. */
    'setup.disconnect': { output: Setup }
    /** My open tickets. */
    'tickets.list': { input: { filter?: TicketFilter }; output: Ticket[] }
    /** One ticket with its description. */
    'tickets.get': { input: { key: string }; output: TicketDetail }
    /** The statuses the ticket can go to from where it is. */
    'tickets.moves': { input: { key: string }; output: StatusMove[] }
    /** Moves the ticket to one of them; returns it as it is now. */
    'tickets.move': { input: { key: string; id: string }; output: TicketDetail }
    /** One level of the ticket browser; `parent` null is the top level. */
    'browse.children': { input: { mode: BrowseMode; parent: string | null; filter?: TicketFilter }; output: BrowseNode[] }
    /** A ticket by its key, or tickets whose text matches. */
    'browse.search': { input: { query: string; filter?: TicketFilter }; output: Ticket[] }
    /** Orca's projects (Git and folders) and the one this ticket most likely belongs to. */
    'tickets.projects': { input: { key: string }; output: ProjectChoice }
    'flows.state': { output: State }
    /** Creates the workspace (Git) or picks the folder, and starts the first step. `depth` defaults by the project's kind. */
    'flows.start': { input: { key: string; projectId: string; depth?: Depth }; output: State }
    /** Confirms the current step's proposal and starts the next one. */
    'flows.confirm': ByKey
    /** Restarts the current step, e.g. after its terminal was closed. */
    'flows.restart': ByKey
    /** Push and draft PR. */
    'flows.pr': ByKey
    /** Flows without Git: optionally writes the result to the ticket, moves it to done, closes the agent's terminals and ends the flow. */
    'flows.close': { input: { key: string; comment?: boolean }; output: State }
    /** The draft PR as GitHub sees it now, and how Ardea would merge it. */
    'flows.prInfo': { input: { key: string }; output: PrInfo }
    /** Marks the PR ready, merges it, moves the ticket to done, closes the terminals, ends the flow and optionally removes the workspace. `note` says what stayed. */
    'flows.merge': { input: { key: string; removeWorkspace?: boolean }; output: { state: State; note: string | null } }
    /** Writes the PR link to the ticket as a comment. */
    'flows.link': ByKey
    /** Closes the flow's terminals, moves the ticket back to its earlier status and ends the flow; workspace and files stay. `hint` says why the status stayed. */
    'flows.cancel': { input: { key: string }; output: { state: State; hint: string | null } }
    'flows.open': { input: { key: string }; output: { ok: true } }
    'flows.openFile': { input: { key: string; file: string }; output: { ok: true } }
  }
  interface PluginPanelEvents {
    'flows.changed': State
    'setup.changed': Setup
  }
}
