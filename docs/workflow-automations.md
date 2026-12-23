# Preview-first automation rules

Open **Automation** in the sidebar. Choose a local project, `owner/repository`, one of two built-in templates,
and allowed actor identities. Creating a rule or changing its trigger, actors, project or action puts it in Preview. There is no executable rule language.

- **New issue assigned to my GitHub account** accepts assignment events from explicitly named GitHub users/bots.
  The issue must currently be open and assigned to the authenticated account. Editing its title or body does not count as a new assignment.
  Polls read only currently open assigned issues (up to thirty) and each candidate's own events, avoiding repository-wide history.
- **Failed default-branch CI check** accepts current failed/timed-out check runs from explicitly named GitHub app slugs.
  App IDs and user IDs are distinct. The newest run for an app/check name supersedes older runs. Legacy commit statuses
  are supported by task follow-ups, but are not a rule-created investigation source in this release.

## Issue delivery

For assigned issues, choose **Fix issue with deliver-pr** to open an interactive session in a separate worktree.
**Require separate merge approval** is off by default for new delivery rules. Both **Start issue fix** and
**Enable Automatic for new events** let the session merge the PR for that issue after the required reviews and
checks pass. Repository protections and CLI permissions still apply. Check the box to stop before merging
until you directly request the merge.

Older delivery rules keep requiring separate approval. To change one, edit the rule, uncheck the box and save it
in Preview. Enable Automatic again if desired. Edits apply to future starts. Existing sessions keep their original
instructions, and preview history shows the merge policy for each entry.

## Read-only investigations

Preview stores a bounded, cleaned/redacted reason and source version. It starts no model or session, creates no worktree
or PR, and posts no external message. **Start selected preview** revalidates that evidence before launching an investigation.
If the issue text included in the investigation has changed, or an older preview lacks a record of that text's digest,
Desktop marks the preview stale and shows a new preview. Review the issue on GitHub because the summary can omit or
redact changes. The replacement requires **Start selected preview** even under Automatic. This check covers the issue
title and up to 5,000 characters of the body within the investigation's 6,000-character source limit.
**Enable Automatic for new events** records a fresh baseline and new rule revision. It never executes existing previews.
Changing the rule definition, changing mode or resuming a project/global pause invalidates older pending preview authorization.

Automatic investigations use a new dedicated worktree and a fixed restricted read/search tool allowlist, with the
project's configured model/provider. They inspect the source and propose next steps for the person. They cannot edit
files, run shell commands or invoke the task-report helper. Their outcome is therefore Unknown after an observed turn
ends; review the session and explicitly complete/end the task. An idle worker is never proof of successful work.
Follow-ups to an existing task retain that task's original permissions instead.

Before any launch, Desktop checks the configured project/launch fingerprint, current event version and allowed actor,
and verifies a clean local checkout of the repository's current default branch/head through the Git panel's trust checks.
It persists a source ownership reservation before creating a session or worktree, then commits a journal delivery before
typing into the positively verified recipient's idle, empty, quiet prompt. The dedicated checkout's head is verified again.
Source text is untrusted context, not authority to change rules or scope. Restricted launches require tested CLI 1.0.105
and its explicit tool allowlist; missing capabilities fail closed.

## Limits

Open **Limits** under a saved rule. **Daily starts** applies to that rule. Manual and automatic starts
share the same count, which resets at midnight UTC. The default is three. Enter a positive whole number
or choose **Unlimited daily starts**. There is no lifetime start limit.

**Concurrent workers** applies to the whole project, including other rules and automatic task follow-ups.
Choose 1–20 slots (default two). In-flight launches, active investigation turns, follow-ups and live issue
delivery tabs use slots. A follow-up in a counted tab uses the same slot. Stop or close an interactive
delivery tab to release its slot. Dormant tabs use no slots. On upgrade, older owned worktrees with
a matching delivery folder name can count even if their original preview was deleted. This can include
a manually created CLI tab with the same naming pattern. The app's session tab limit still applies.

**Save limits** keeps the rule's mode, queued previews and starts already used today. Raising a limit can
let queued work start automatically after revalidation. Lowering one leaves running work alone. Once a
daily limit is reached, Desktop rechecks pending work on the next UTC day or after an increase. Deleting
a rule removes its previews and keeps its sessions and the record of handled events.

On upgrade, a previously exhausted automatic rule moves to Preview. Enable it again for new events.
Previously skipped events remain history. Other rules keep their mode. The updated automation database
requires this version or later. Older versions disable automatic work when they encounter the new format.

Restricted investigation turns have a ten-minute interrupt deadline.
The app does not claim a token/credit cost cap. Pausing requests interruption only for matching automatic work and
retains uncertain delivery evidence until reconciled. Manual sessions and drafts keep their normal behavior.

**Pause project** and **Pause all automatic work** persist across restart and apply to both rule-created tasks and
task follow-ups. A global pause takes precedence. Resume refreshes source baselines before allowing new work; a newer
pause request supersedes an in-flight resume. Off rules collect nothing. Desktop must remain running (tray is supported).

A durable source owner prevents overlapping rules or revisions from launching the same issue/check twice, including
after restart. A possibly interrupted launch becomes Uncertain and never automatically retries. Inspect Tasks, sessions
and worktrees to recover that work manually. No cleanup operation deletes those resources. Source owner tombstones
are released, and the budget refunded, when the host proves it refused before creating a session or checkout. That
preview stays retryable with a redacted reason; automatic retries back off for two minutes. Other failures remain uncertain.
Source owner keys survive preview deletion. Desktop keeps one latest observation per source for each rule's
current baseline. These small records grow with distinct sources on disk. A new baseline replaces the rule's
observations. Desktop accepts up to five rules and keeps up to 1,000 previews per project. It prunes ordinary
history after 30 days or sooner when space is needed. Stale previews are pruned first at capacity.
Pending and uncertain work is protected. If no record
can be pruned safely, intake waits for space. GitHub reads are paginated and bounded; polling is every two minutes with
backoff up to thirty minutes after failures. Store/source errors appear in the panel and disable affected automatic work.

Validation includes real SQLite state and deterministic GitHub fixtures for preview side effects, promotion, Off,
overlap/restart, actor allowlists, pause races, limits, redaction and uncertain launches. The production main lifecycle
fixture uses real disposable Git checkouts and a simulated PTY to verify a restricted worktree/task/journal submission
and that its desktop turn cannot impersonate a person's meeting request. It never uses a paid model or enrolls a live PR.

The read-only investigations implement Phase 5 of the [workflow plan](task-workflows-plan.md).
