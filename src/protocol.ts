// The contract between the panel (src/panel.tsx) and the worker (src/worker.ts).
import type { Flow, NeedsYou } from './flow'
import type { Lang } from './i18n'
import type { BrowseMode, BrowseNode, SourceId, Ticket, TicketDetail, TicketFilter } from './providers/types'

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

export type ProjectChoice = { projects: { id: string; name: string }[]; suggested: string | null }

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
    /** One level of the ticket browser; `parent` null is the top level. */
    'browse.children': { input: { mode: BrowseMode; parent: string | null; filter?: TicketFilter }; output: BrowseNode[] }
    /** A ticket by its key, or tickets whose text matches. */
    'browse.search': { input: { query: string; filter?: TicketFilter }; output: Ticket[] }
    /** Orca's Git projects and the one this ticket most likely belongs to. */
    'tickets.projects': { input: { key: string }; output: ProjectChoice }
    'flows.state': { output: State }
    /** Creates the workspace and starts step 1. */
    'flows.start': { input: { key: string; projectId: string }; output: State }
    /** Confirms the current step's proposal and starts the next one. */
    'flows.confirm': ByKey
    /** Restarts the current step, e.g. after its terminal was closed. */
    'flows.restart': ByKey
    /** Push and draft PR. */
    'flows.pr': ByKey
    /** Writes the PR link to the ticket as a comment. */
    'flows.link': ByKey
    /** Forgets the flow; the workspace stays. */
    'flows.forget': ByKey
    'flows.open': { input: { key: string }; output: { ok: true } }
    'flows.openFile': { input: { key: string; file: string }; output: { ok: true } }
  }
  interface PluginPanelEvents {
    'flows.changed': State
    'setup.changed': Setup
  }
}
