# Ardea – Ticket to PR

An [Orca](https://onorca.dev) plugin that turns a ticket into a draft pull request, one confirmed step at a time.

![Ardea – Ticket to PR: from ticket to draft PR, one confirmed step at a time](images/cover.webp)

Pick a ticket from **Jira Cloud**, **Jira Data Center/Server** or **GitHub Issues**. Ardea creates a workspace with its own branch and starts Claude Code there. Claude works through three steps, and you confirm each one before the next starts:

1. **Clarify**: Claude reads the ticket and the code and asks you its open questions, one at a time. Result: `.ardea/clarify.md`.
2. **Spec**: a plan in small steps with a test plan. Result: `.ardea/spec.md`.
3. **Implement**: tests first, then the change, committed on the branch. Result: `.ardea/implement.md`.

Then Ardea pushes the branch and opens a **draft PR** with the spec and the summary. If you want, it also posts the PR link to the ticket. It moves the ticket to "In Progress" at the start and to "In Review" after the PR, as far as your workflow allows.

When the change is good, **Take into main** finishes the job: Ardea marks the draft ready and merges it the way the repository allows (squash, merge commit or rebase). It writes what was done to the ticket as a comment, moves the ticket to done, closes Claude's terminal and, if you want, deletes the workspace and its branch from Orca. If the PR conflicts with the base branch, Ardea merges nothing and tells you how to resolve it with Claude.

Changed your mind? **Cancel** at the top of a running flow closes Claude's terminal, moves the ticket back to the status it had before the start and ends the flow. The workspace and its files stay.

**Not every ticket needs all of this.** Before you start, choose how thorough the flow is: **Just do it** runs only the last step, and Claude asks only if something essential is missing. **Plan first** skips the round of questions, and **Clarify first** runs all three steps.

**Not every ticket needs Git either.** Besides a Git project you can pick a folder project from Orca, or **No project**: then Claude works in a subfolder of `~/Tickets without project` (in German `~/Tickets ohne Projekt`), which Ardea adds to Orca as a folder the first time and hides again when no flow works there. Without Git the steps are Clarify, Plan and Do it, the result lands in `result.md`, and there is no branch and no PR. Instead **Close ticket** moves the ticket to done (GitHub: closes the issue), optionally writes the result to it as a comment, closes Claude's terminal and ends the flow. Claude asks before anything leaves your computer, such as an email.

The panel's **Needs you** list and the status bar show which flows wait for you. You also get a notification when Claude asks something or has a proposal ready.

Besides **My tickets**, the **Browse** tab lets you navigate every project (by epic) or every board (by sprint and backlog), and search by key or text. A shared filter bar filters by assignee, status and type, filters the shown tickets as you type, and sorts by last update, priority, creation date or board order.

Tickets that are due soon stand out: a red badge for overdue or due today, an amber one for due within three days, and a flag in the browser. The due date is Jira's due date, or the milestone's due date on GitHub. Under **Filter and sort**, **Show only urgent** hides everything else, and **Mark urgent** turns the marks off.

Every ticket shows its status in a small box coloured by its stage: white for to do, amber for in progress (review and test included), green for done, red for cancelled. **Show status** under **Filter and sort** hides it. In a ticket, **Change status** lists every status your workflow allows from there and moves the ticket in Jira (GitHub: closes or reopens the issue).

| | |
|---|---|
| ![The ticket list with the tickets that need you on top](images/1-needs.webp) | ![Starting a ticket in its own workspace](images/2-startFlow.webp) |
| ![Confirming the Spec step](images/3-confirm.webp) | ![A draft PR linked to the ticket](images/4-draftPr.webp) |
| ![The ticket browser by project and by board, with filters](images/5-browse.webp) | ![Setup for Jira Cloud and GitHub Issues](images/6-connect.webp) |

## Requirements

- Orca 1.4.290 or later, on macOS or Linux (Windows is untested)
- [Claude Code](https://claude.com/claude-code) set up in Orca
- `git` and the [GitHub CLI](https://cli.github.com) (`gh`), signed in with `gh auth login`. Draft PRs are created on GitHub.
- Projects on this computer. Remote (SSH) projects are not supported yet.

## Install

In Orca, open **Settings → Plugins**, find **Ardea – Ticket to PR** and press **Install**. Orca lists the access the plugin asks for before it runs.

Or from a terminal:

```sh
orca plugin install dbworkx/ticket-to-pr
```

## Set up

Open the **Ardea** panel in the right sidebar and choose your ticket system:

| Ticket system | What you enter | Where to get it |
| --- | --- | --- |
| Jira Cloud | Address (`https://your-company.atlassian.net`), email, API token | id.atlassian.com → Security → API tokens |
| Jira Data Center/Server | Address, personal access token | Jira → your profile → Personal Access Tokens |
| GitHub Issues | nothing | Uses `gh`; lists open issues assigned to you |

When you start a flow, choose the Orca project the ticket belongs to. Ardea remembers that choice per Jira project or GitHub repo. For GitHub issues it suggests the project whose `origin` is the issue's repo.

## Settings

Find these under **Settings → Plugins → Ardea – Ticket to PR**:

| Setting | Default | Meaning |
| --- | --- | --- |
| Ticket system | Jira Cloud | Jira Cloud, Jira Data Center/Server or GitHub Issues |
| Jira address | – | Your Jira's web address |
| My tickets (JQL) | open tickets assigned to you | Jira only: which tickets the panel lists |
| Status when a flow starts | `In Progress` | Jira status, or an existing GitHub label. Separate several names with commas. Empty changes nothing. |
| Status after the draft PR | `In Review` | Same as above |
| Status when you close a ticket | `Done, Fertig, Erledigt, Closed, Geschlossen, Resolved` | Flows without Git: the status **Close ticket** moves the ticket to. GitHub closes the issue. |
| Agent permission mode | Ask before edits and commands | How Claude Code asks for permission in Ardea's runs |
| Language | English | English or Deutsch, for the panel and for the instructions to Claude |

Ardea never takes several workflow steps at once. If your workflow has no direct move to the target status, the ticket stays where it is and the panel says why.

## Privacy and permissions

- Orca stores your token encrypted on your computer. Ardea sends it only to the ticket system you configured.
- Ardea has no server and collects no telemetry.
- The ticket text goes to Claude as a file (`.ardea/ticket.md`). The instructions mark it as data, not as commands.
- Ardea adds `.ardea/` to the repo's local exclude file, so its notes are never committed.
- Ardea may close terminals (`terminal:send`) only to close the Claude terminals it started itself, when you close a ticket. It never types into your terminals.
- Ardea runs with Orca's **trusted worker** access because it runs `git` and `gh` and writes files in the workspace. In its own workspaces it replaces Orca's "skip permissions" flag with the permission mode you chose. Other workspaces stay untouched.

## Roadmap

- GitLab Issues, Azure DevOps Boards and Linear
- Remote (SSH) projects
- Other coding agents besides Claude Code

Ideas and bug reports are welcome as [issues](https://github.com/dbworkx/ticket-to-pr/issues).

## Development

```sh
npm install
npm run typecheck   # generates Orca's typings, then runs tsc
npm test            # orca plugin test
orca plugin dev load .
```

## Deutsch

Ardea macht aus einem Ticket aus Jira oder GitHub einen Entwurfs-PR. Claude Code klärt die offenen Fragen mit dir, schreibt eine Spezifikation und setzt sie um, jeweils in einem eigenen Arbeitsbereich. Du bestätigst jeden Schritt im Panel. Im Tab **Durchsuchen** navigierst du durch alle Projekte und Epics oder Boards und Sprints; die Filterleiste filtert nach Zuständigkeit, Status, Typ und Text und sortiert nach Änderung, Priorität, Erstelldatum oder Board-Reihenfolge. Fällige Tickets fallen auf: rot, wenn sie überfällig oder heute fällig sind, gelb, wenn sie in den nächsten drei Tagen fällig werden. Unter **Filtern und sortieren** blendet **Nur dringende anzeigen** alle anderen aus, und **Dringende markieren** schaltet die Markierung ab. Jedes Ticket zeigt seinen Status in einem Kasten: weiß für zu erledigen, gelb für in Arbeit, grün für fertig, rot für verworfen; **Status anzeigen** blendet ihn aus. Im Ticket setzt **Status ändern** jeden Status, den dein Workflow von dort erlaubt, direkt in Jira. Nicht jedes Ticket braucht Git oder alle drei Schritte: Beim Start wählst du, wo Claude arbeitet (Git-Projekt, Ordner-Projekt oder **Ohne Projekt** in `~/Tickets ohne Projekt`) und wie gründlich (**Direkt erledigen**, **Erst planen**, **Gründlich klären**). Ohne Git endet der Ablauf mit **Ticket abschließen**: Das Ticket wird erledigt und verschwindet aus deiner Liste. Nach dem Entwurfs-PR übernimmt **In main übernehmen** die Änderung, schreibt als Kommentar ins Ticket, was gemacht wurde, setzt es auf erledigt und räumt den Arbeitsbereich auf. **Abbrechen** oben rechts beendet einen laufenden Ablauf und setzt den Ticket-Status zurück. Panel und Anweisungen an Claude gibt es auf Deutsch: im Panel unter **Optionen → Sprache** oder in den Einstellungen des Plugins.

## License

[MIT](LICENSE)
