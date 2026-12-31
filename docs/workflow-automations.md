# Preview-first automation rules

Open **Automation** in the sidebar. Choose a project, `owner/repository`, one of three built-in templates,
and allowed actor identities. Local and WSL Git projects support all three triggers. Creating a rule or changing its trigger, actors, project or action puts it in Preview. There is no executable rule language.

- **New issue assigned to my GitHub account** accepts assignment events from explicitly named GitHub users/bots.
  The issue must currently be open and assigned to the authenticated account. Editing its title or body does not count as a new assignment.
  Polls read only currently open assigned issues and each candidate's own events, avoiding repository-wide history.
  Any number of issues can be assigned to you. See [Long lists of assigned issues](#long-lists-of-assigned-issues).
- **Failed default-branch CI check** accepts current failed/timed-out check runs from explicitly named GitHub app slugs.
  App IDs and user IDs are distinct. The newest run for an app/check name supersedes older runs. Legacy commit statuses
  are supported by task follow-ups, but are not a rule-created investigation source in this release.
- **New pull request opened** accepts pull requests opened by explicitly named GitHub users/bots, including from forks.
  See [Pull request reviews](#pull-request-reviews).

## Reading a rule’s status

**Mode** is the setting you chose. **Status** explains what Desktop can do now. For example, an Automatic
rule can have a free project worker and still be waiting for reviewers. **Workers** counts the project's
occupied slots. **Shared reviewers** counts seats in use across Desktop and shows how many this delivery
needs together. Another delivery can be checking its launch before it opens a meeting. These checks
can delay your group without adding to the number of occupied reviewer seats.
Project availability and settings reflect the most recent discovery or launch check. Opening the
panel does not access a project folder. Every launch still checks the current folder and settings.

**Last successful poll for this revision** records the last time Desktop checked the whole source and
finished processing it for this version of the rule. Checking an individual issue, taking a new baseline and running out of
history space do not advance that time. When more than 30 issues are assigned to you, it advances once every listed issue has been
checked, which can take several polls. Older records and new rule versions show **None recorded** until
the first complete poll. If a WSL distribution is stopped, start it again to let the next poll reach GitHub.

Expand **pending** to see the order Desktop checks automatic items within the rule. A later item can
pass one that is waiting. Across issue delivery rules, older eligible items have priority when their
reviewer groups fit. The count includes previews that need your input, listed separately. Launches in
progress and uncertain launches have their own entries. Select an item to find it in **Preview history**.

**Next check eligible** is the earliest time for another automatic check, in your local time. Desktop
waits for all applicable delays, including a shared GitHub cooldown, source backoff, a draft or
refused launch retry and the UTC daily reset. Changing the [schedule](#rule-limits-and-scheduling)
updates the applicable times. If work also needs an action or free capacity, the item shows what it needs. A check can
happen later and always revalidates the source before starting. Manual Start can recheck sooner but
still requires the usual permissions, worker and reviewer capacity and daily budget.
For manual work, **Last attempt** retains a refusal such as a checkout error across restarts.
Capacity warnings clear when the worker, tab or reviewer seats become available.

Restarting Desktop clears temporary backoff and retry timers. The daily budget, poll record and
uncertain launch reservations persist. **Go to inspection** takes you to the
[issue recovery controls](#recovering-an-uncertain-issue-launch) without starting an inspection or retry.
For other uncertain work, **View guidance** takes you to the steps for checking existing sessions.

## Long lists of assigned issues

A poll reads the assignment events of at most 30 issues, so one long list cannot use up the GitHub quota or hold up other rules.
With 30 or fewer open assigned issues, every poll checks all of them. With more, the rule works through the list:

- New issues and issues that changed come first and get up to 20 of the 30 reads. An assignment updates its issue, so a new
  one is normally read by the next poll.
- The other reads go to the issues that waited longest, so busy issues cannot keep quiet ones waiting forever.
- Once an issue has been checked, it is read again when it changes. Unchanged issues are also rechecked, at most ten per poll.
- The rule status shows the progress, for example **Checked 60 of 95 assigned issues in this pass**.

GitHub lists 100 issues and pull requests per page. A poll reads the first page and up to four more. With 500 or more rows the
other pages take turns, and the status shows that more remain. An issue that moves between pages meanwhile is found in the next pass.

Issues that were not read yet are never treated as closed, unassigned or already handled. A failed poll saves nothing it read.
If one issue cannot be read, the rule tries it last from then on, and the others continue. With 30 or fewer issues, such an
issue fails each poll until it can be read. Restarting Desktop starts a new pass without starting any issue twice.

Creating a rule or changing its mode records the 30 most recently updated issues. Later polls record the rest as existing work
without starting them. If this computer's clock is ahead of GitHub's, an assignment made right after that can be missed.

## Pausing assignment rules

**Pause project** and **Pause all automatic work** stop new starts and keep pending issue previews and the record
of assignments already seen, even if you restart Desktop. When neither pause applies, **Resume** lets the next
successful poll pick up eligible assignments made during the pause. With more than 30 assigned issues, catching up can take
several polls. A failed read leaves the work for a later poll.
The same behavior applies to issue investigations and **Fix issue with deliver-pr**.

**Preview** waits for you to select a preview. **Automatic** can start pending work and missed assignments as slots
and daily starts become available. Desktop checks the assignment and allowed actor again before starting. Closed
issues and issues no longer assigned to you are skipped. An issue already claimed by another rule cannot start twice.
Previews that require manual review still wait for you.

Choose **Off** to stop collecting assignments and discard pending starts for that rule. Re-enabling it takes a
fresh baseline and skips assignments made while it was off.

**Upgrading from an older version.** If an earlier Resume failed after clearing a rule's assignment history,
Desktop must first record the current assignments without starting them. This one-time step prevents old work
from running again. A rule that was simply paused before the upgrade keeps its history and catches up normally.

## Issue delivery

For assigned issues, choose **Fix issue with deliver-pr** to open an interactive session in a separate worktree.
Starting **deliver-pr** directly, choosing **Start issue fix** or enabling **Automatic** authorizes the session to
merge the task’s PR after plan review, PR review and successful checks. Repository protections and CLI permissions
still apply. A direct instruction to stop before merging takes precedence.

**WSL projects.** Select **Copilot** for this action in both Preview and Automatic. Choosing Claude Code,
Codex, Antigravity or Auto disables saving the rule. The Linux helper needs to verify the original delivery
request before a push. [Why WSL delivery requires Copilot](wsl-issue-delivery.md) explains why a meeting
invitation or an ordinary PR review cannot give that permission.

**After upgrading**, new starts from existing delivery rules and pending previews have this permission too, even if
the rule previously required separate approval. Automatic rules stay automatic. You do not need to save the rule
again. Sessions already started keep their original instructions.

Once the merge is confirmed, the session can delete its own task branches if their tips match and there is no
remaining work or dependent PR. It keeps and reports local branches still checked out in a worktree. For example,
it can delete the remote branch while leaving the local branch in the session’s worktree.

**Starting point.** Every issue delivery starts from the default-branch commit GitHub reports at that moment.
In WSL, keep the checkout clean and on that exact commit of the default branch. WSL rules do not fetch.
For a local project missing the commit, Desktop fetches that branch first. The fetch updates only
`refs/remotes/origin/<default branch>`. Your local checkout can be behind, have unsaved work or be on
another branch. If the commit cannot be fetched, nothing starts and nothing older is used instead. Read-only investigations of
issues and failed checks start the same way.

Before a worktree is made, Desktop checks reviewed Git settings, that no shared Git setting would need approval in the new
worktree, and one fetch and one push URL that both match the rule. If Desktop has to fetch the commit and the project's
`origin/<default branch>` is an alias for another branch, it refuses to start, because the fetch would change that branch. So
such a project can start until the default branch moves on. Desktop also refuses if a partial clone lacks files of the commit.
So a partial clone with a sparse checkout cannot be used, because files outside its folders are missing.
A refused start is refunded and the preview shows the reason. In Automatic, transient refusals retry after the configured delay.

**Waiting for reviewers.** Before preparing a local or WSL issue delivery, Desktop checks whether the entire
workspace reviewer group fits in the shared pool used by meetings and pull request reviews. Each group also
has to fit the **Reviewers per list** and **Participants per meeting** limits in **Settings → Reviewers**. If it doesn't fit,
the issue stays in Preview without using a start. Automatic rules check again when enough seats become available,
with a fallback on the next scheduler pass (normally every ten seconds). A Preview-mode rule still needs **Start**.
Releasing reviewers or raising a limit can wake waiting work. These notifications don't shorten GitHub or other error delays.

Older eligible issues get priority across rules. A smaller group can go first while a larger one doesn't fit,
so a large group may wait a long time. Desktop counts concurrent starts and groups already started during the
same pass, and checks again before creating a worktree. This doesn't reserve seats for a future meeting.
Another pass or another review may use those seats before the agent opens its meeting. The meeting checks
capacity again and requires the full group.

**When the default branch moves later.** Other work can merge while a session runs. If its pull request then conflicts, or
the repository requires up-to-date branches, the session merges the default branch into its own branch, resolves the conflict,
tests again and returns to review. It never rebases or force-pushes. If the right resolution is unclear, or the default
branch's history was rewritten, it stops and asks you. These are instructions in the **deliver-pr** skill.

## Rule limits and scheduling

In **Settings → Automation & Review**, enter whole numbers. **Reset automation schedule** restores
these three defaults without changing Git timeouts, daily starts, or project and reviewer capacity.

| Setting | Default | Allowed | Effect |
| --- | ---: | ---: | --- |
| Rule limit across all projects | 20 | 1–100 | Counts all saved rules, including Off rules. Lowering it leaves every existing rule active in its chosen mode and editable. You can add a rule when the count is below the limit. |
| Discovery interval | 120 seconds | 60–3,600 seconds | Minimum time from the start of one poll to the next for a rule. |
| Transient launch retry delay | 120 seconds | 30–3,600 seconds | Minimum wait after a temporary refusal before creation. Each retry checks the source again. |

A saved change applies without restarting Desktop. Missing or invalid preferences get their individual
defaults on upgrade. A change during a poll keeps that poll in flight. The next check uses the new
interval measured from the original poll start or refusal. The panel shows the earliest discovery
and retry checks, not a promised launch time. Desktop checks for due work every ten seconds.
A slow source or other rules in the current pass can add delay. Local discovery runs one rule at a time.
Up to five WSL rules can check their sources concurrently.

Freeing a project worker, tab or reviewer seat can wake eligible work sooner. Capacity changes never
override a pause, a daily limit, a source failure, or a pending transient retry. A queued PR that becomes
a draft waits at least 120 seconds or the discovery interval, whichever is longer, before another launch
check. A source failure backs off for 2 to 30 minutes per rule. A GitHub rate-limit response also
pauses automatic rule reads for five minutes across Desktop's shared polling budget, including WSL.
The later deadline applies. User-requested baseline reads (including mode changes and Resume),
manual starts and already reserved safety checks may still read GitHub. Resume and mode changes
do not start a stopped WSL distribution. Rule requests count toward Desktop's shared budget.
Above 2,400 requests in the last hour, PR loops check every 30 seconds instead of 20, and Linux
review monitoring skips alternate passes.
Worker completion and tab closure keep their own intervals. Restarting restores preferences, pauses,
observations and ownership. In-memory polling and retry clocks start fresh. **Uncertain** launches
always require manual recovery.

A rule with a long list of assigned issues uses more of the quota. At the default interval, a first pass takes up to about
36 requests per poll for a local rule with fewer than 100 rows and about 113 for a WSL rule with 100 to 199. Afterwards, quiet
issues cost about 16 and 53 per poll, or 480 and 1,590 per hour. A list of 500 rows or more adds up to six more page reads per poll.

### Choosing intervals

Run `node scripts/automation-schedule-benchmark.mjs` after `pnpm build` to reproduce this one-hour
simulation. It runs the scheduler with a fake clock, one-page GitHub responses, zero network delay and
no throttling. Setup reads are excluded. Each rule watches a different repository. In the busy cases,
one automatic rule receives assignments one second after the initial poll. Every launch is refused
before creation. The other rules stay idle. The WSL estimates include account checks around each
request and were calculated from the same request trace, without running a Linux distribution.

| Rules | New assignments | Local requests at 120 s / 120 s | Local requests at 60 s / 30 s | Estimated WSL requests at 120 s / 120 s | Estimated WSL requests at 60 s / 30 s |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 5 | 0 | 750 | 1,500 | 2,100 | 4,200 |
| 20 | 0 | 3,000 | 6,000 | 8,400 | 16,800 |
| 100 | 0 | 15,000 | 30,000 | 42,000 | 84,000 |
| 20 | 1 | 3,188 | 6,724 | 8,935 | 18,854 |
| 20 | 5 | 3,912 | 9,588 | 10,991 | 26,974 |

Faster settings cut the simulated discovery wait from 119 to 59 seconds and the retry wait from
120 to 30 seconds. With five blocked previews, attempts rose from 145 to 590. The faster pair exceeded
both targets for changing the defaults, 4,000 idle local requests per hour at 20 rules and at most
25% extra traffic with repeated refusals. Both intervals therefore default to 120 seconds.

The rule limit controls how many rules you can save. It cannot guarantee that every rule fits your
GitHub quota. For example, with 5,000 requests available per hour, even 20 idle WSL assignment rules
on one account can use more than that at the default interval. Increase discovery to 300 seconds for
about 3,360 requests per hour in that example. Leave room for pagination, changing issues, retries,
PR reviews and other clients using the same account.

## Git checkout timeouts

Use **Settings → Automation & Review** to adjust how long a new rule launch waits for Git. Enter whole
seconds. **Reset Git timeouts** restores both defaults. A launch already in progress keeps the values it
started with. Existing installations get the defaults for missing or invalid values independently.

| Setting | Default | Range | Applies to |
| --- | ---: | ---: | --- |
| Git read and worktree list | 30 s | 1–300 s | Each local or WSL checkout read, including repository configuration, worktree listing and final verification |
| Git fetch | 180 s | 1–1800 s | Getting a missing default-branch commit for a local issue delivery or investigation |

PR review rules and WSL rules do not fetch. Worktree creation still uses **Worktrees → Worktree timeout**
in minutes. Git version detection allows 8 seconds per candidate. Local verification that all Git objects
are present has its own 60-second limit. The Git panel, manual worktrees and PR follow-ups keep their own limits.

The defaults are provisional. A reported 6.9-second worktree listing left about three seconds under the old
10-second limit. In disposable Linux repositories, a listing delayed by 12 seconds timed out at 10 seconds
and passed at 30. A local-only fetch delayed by 122 seconds timed out at 120 seconds and passed at 180.
These checks verify the limits. They do not establish optimal values or identify the cause of the earlier launch failure.

WSL also limits a group of reads in one request to three times the read setting plus 30 seconds (120 seconds
by default, 930 at the maximum). Preflight reserves 60 more seconds for CLI, sign-in and skill checks.
A request that creates a worktree includes the creation allowance as well. The host allows another 30 seconds
for the worker to reply. Pausing stops the affected launch's Git commands while other workspace operations continue.

Preview history reports the operation, elapsed time and limit for a failed Git command. It omits command
arguments, paths and Git output. A timeout does not mean Git is missing. Check the network and Git sign-in
for fetch failures. After a preflight timeout, a PR review waits for **Start**. If a checkout might already
exist, Desktop keeps the reservation across restarts. For an uncertain issue, choose
[Inspect issue launch](#recovering-an-uncertain-issue-launch) before trying again. The preview shows the
latest attempt’s Git failure. A retry clears that message and preserves the earlier inspection history.

## Pull request reviews

Choose **New pull request opened** to start one review of each new pull request with the bundled **review-pr** skill.
List one to ten author logins, then pick a CLI, model and reasoning effort. The project can be local or in WSL.
**Auto** uses the CLI with the most of its limit left at each start, with the project's model for it. See [Auto](scheduled-prompts.md#auto).
Rules are set up in this panel, not from chat.

**What starts one.** Desktop reads open pull requests at the configured discovery interval (two minutes by default).
The next eligible poll can discover a new pull request. Pull requests already open when you save the rule, change
its mode or resume automatic work are skipped. A draft waits until it is ready for review; one that was already a draft
at that moment is skipped for good. A pull request closed before its review started goes stale, and does not start on
reopening. If it was closed and reopened between two reads, Desktop cannot tell, and it may still start. Each pull request
starts at most once.

**What a review does.** An interactive session opens in a new worktree of the default branch, titled **Review PR #N**. The
worktree never contains the pull request's code, even when the project itself is on that branch. The session is told to
review the current head once, post one comment review with its findings (or a neutral “No findings” comment with the
reviewed head, base and validation limits), and stop. It does not review later pushes.

It is also told never to approve, request changes, edit, commit, push or merge, to ignore instructions in the pull
request, and not to start a watcher. These are instructions to the CLI, not an enforced block. What enforces limits is
the CLI's permission prompts. A project set to full access therefore starts reviews with a lower setting, and read-only
and plan-mode projects are refused. A review can stop at a permission prompt until you answer it in its tab. That the
session does not run a fork's code is likewise a rule of the skill, not a sandbox.

**Folder trust.** Copilot CLI asks whether to trust each folder it has not seen, and every review has a new one. The
review waits at that question until you answer it in its tab. Desktop does not answer for you. To answer once, create the
`<project>.worktrees` folder next to the main checkout if it is missing, start `copilot` in it and choose **Yes, and
remember this folder for future sessions**. That trusts every worktree inside it. For a WSL project, do this in Linux. A
waiting WSL tab can show **Unknown** and raise no notification, so look at the tabs of running reviews.

**Before a worktree is made**, Desktop checks the repository root, that it can make worktrees for this kind of clone, reviewed Git settings, one fetch and one push URL that
both match the rule, the CLI and the skill. The CLI's **review-pr** skill must be the bundled one: Desktop keeps your edits
to it, and then refuses to start an unattended review with them. In WSL it also checks that Linux `gh` is installed and signed in. If a check
needs you, the preview says what to fix and waits: nothing was created, the start is refunded, and Desktop does not try
again by itself. Fix it and select **Start PR review**. When the fix is in the rule or its project's settings, save the
rule. That starts a new baseline, so review this pull request by running **review-pr** with its URL in a CLI tab (a Linux
tab for a WSL project). Freeing a slot or tab can wake waiting work. Resuming after a pause
starts a new baseline too: pull requests already open by then are skipped, so run **review-pr** yourself for one you still
want reviewed. A pull request that Desktop sees close or become a draft while its worktree is made does not start either,
and shows as Uncertain with its worktree name.

**Starting point.** For a review, Desktop fetches nothing. It uses GitHub's current default-branch commit if the project has it, or else
the newest one the project fetched.

**WSL setup.** Open the distribution, trust the Git project in Linux and set a matching GitHub origin. Install Git, Node.js 24 or newer, your chosen CLI and GitHub CLI inside the distribution. Run `gh auth login` there. Discovery, source checks and reviews use that Linux account. After upgrading, edit and save existing WSL PR rules to establish a fresh Preview baseline. Repeat this if the account or distribution changes.

Desktop skips background polling while the distribution is stopped. Start it and check the rule status to resume.
PR and CI rules that cannot refresh during Resume wait for a fresh baseline and skip work from the pause.
Assigned-issue rules [catch up](#pausing-assignment-rules) when the Linux source is available again.

Investigations require Linux Copilot 1.0.105 with the explicit read-only tool allowlist. For [issue delivery](#issue-delivery),
use Linux Copilot with the **deliver-pr** skill. Keep the original turn active through review. If the CLI asks
for approval, inspect the request in that tab. Closing or restarting the tab ends the delivery authorization.
Check **Tasks**, the checkout and any existing PR before [retrying an uncertain launch](#recovering-an-uncertain-issue-launch).

**Slots.** A review uses a project slot until its CLI was seen working and then idle, or its tab ends. One that waits for a
permission, or whose screen Desktop cannot read, keeps its slot. A restarted or restored tab does not get the prompt again
and uses no slot.

**With “review new PRs” in chat.** Only one of them discovers a repository's new pull requests. **Enable Automatic** is
refused while that queue is on in any project of the same repository, and the queue does not turn on while such a rule is
Automatic. Asking for a named pull request still works, and can review one that a rule also reviews. So can the reviewers
of a pull request that an issue delivery opened.

Desktop keeps review worktrees when a tab closes. The preview names each one, even if its session failed to start.
For WSL reviews and investigations, check **Git → Branches** in the original workspace. **Preview cleanup** checks
an unused Desktop-created checkout and keeps the branch. **Check again** shows what remains after an interrupted
creation. WSL issue delivery sessions follow the normal cleanup setting on close. See the
[WSL worktree instructions](../README.md#wsl-workspaces) for cleanup and recovery.

## Read-only investigations

Preview stores a bounded, cleaned/redacted reason and source version. It starts no model or session, creates no worktree
or PR, and posts no external message. **Start selected preview** revalidates that evidence before launching an investigation.
If the issue text included in the investigation has changed, or an older preview lacks a record of that text's digest,
Desktop marks the preview stale and shows a new preview. Review the issue on GitHub because the summary can omit or
redact changes. The replacement requires **Start selected preview** even under Automatic. This check covers the issue
title and up to 5,000 characters of the body within the investigation's 6,000-character source limit.
**Enable Automatic for new events** records a fresh baseline and new rule revision. It never executes existing previews.
Changing the rule definition or mode invalidates older previews. Resuming a pause keeps pending issue previews.
CI investigations start fresh on Resume.

Automatic investigations use a new dedicated worktree and a fixed restricted read/search tool allowlist, with the
project's configured model/provider. They inspect the source and propose next steps for the person. They cannot edit
files, run shell commands or invoke the task-report helper. Their outcome is therefore Unknown after an observed turn
ends; review the session and explicitly complete/end the task. An idle worker is never proof of successful work.
Follow-ups to an existing task retain that task's original permissions instead.

Before any launch, Desktop checks the configured project/launch fingerprint, current event version and allowed actor,
and checks the project through the Git panel's trust checks. It has the repository's current default-branch commit fetched
if it is missing (see [Issue delivery](#issue-delivery)).
It persists a source ownership reservation before creating a session or worktree, then commits a journal delivery before
typing into the positively verified recipient's idle, empty, quiet prompt. The dedicated checkout's head is verified again.
Source text is untrusted context, not authority to change rules or scope. Restricted launches require tested CLI 1.0.105
and its explicit tool allowlist; missing capabilities fail closed.

## When tabs close

Both **Automatic** and **Start** from a rule preview can close the original session tab after the work finishes.
Desktop keeps the conversation in **Sessions** and leaves the worktree in place, even if you normally clean up
worktrees on close. **Reopen last closed session** still refers to tabs you closed yourself.

- **Issue delivery** requires GitHub to report **completed** twice for the same closure. The CLI must have worked
  and returned to idle after the issue closed. If a merge queue closes it while the CLI is waiting, Desktop waits
  for another turn to finish. A duplicate, a decision not to proceed or an unspecified reason leaves the tab open.
  Desktop also checks that the PR reviewed by this session has merged or closed. If someone completes the issue
  by hand or another PR closes it, your tab stays open while your PR is open. The [worker slot](#limits) still
  becomes available when Desktop confirms the issue closure.

  Desktop needs to identify one PR in the same repository, opened by the account that started the delivery.
  If there is no PR, the Desktop review never starts, or Desktop cannot verify which PR belongs to the session,
  the tab stays open. Desktop makes up to three checks, two minutes apart, within ten minutes of confirming
  completion. If the PR closes later or the CLI starts working again after becoming eligible to close, you may
  need to close the tab yourself.
  Closing a WSL tab leaves its Tasks entry unchanged. You may still need to mark it complete.
- **PR review** requires a submitted findings review or a **No findings** comment on that PR from the same GitHub
  account. Desktop asks the CLI to include a unique hidden HTML comment in its result. A missing marker or a failed
  post leaves the tab open. Desktop checks for the result up to three times.
- **Investigation** requires a clean end to the read-only turn followed by your **Mark complete** action in Tasks.
  An unknown outcome, interruption or cancellation leaves the tab open.

Desktop waits for a quiet, idle prompt and checks for up to ten minutes after a completion signal. It skips focused
tabs, popouts, tabs with side chats, open session tools, drafts, pending approvals and ongoing reviews or handoffs.
If you take over the conversation, including by queuing a message while the CLI works, close the tab yourself.
Answering a recognized permission, folder trust or question prompt still allows automatic closure. Pausing this automation,
restarting or unloading the session, or restarting Desktop cancels automatic closure. An unverified session stays
open and still counts toward the tab limit.

## Limits

Open **Limits** under a saved rule. **Daily starts** applies to that rule. Manual and automatic starts
share the same count, which resets at midnight UTC. The default is three. Enter a positive whole number
or choose **Unlimited daily starts**. There is no lifetime start limit.

**Concurrent workers** applies to the whole project, including other rules and automatic task follow-ups.
Choose 1–20 slots (default two). In-flight launches, active investigation turns, follow-ups, unfinished pull request
reviews and unfinished issue deliveries use slots. A follow-up in a counted tab uses the same slot.

For issue delivery, Desktop checks the issue directly on GitHub. After the CLI works and returns to idle, a
confirmed closure frees the worker slot. **Preview history** shows the closure reason. The release survives
a restart and is independent of [when tabs close](#when-tabs-close). The next eligible issue can start automatically
if a regular session tab is available. Unassignment alone does not free the slot. While the CLI is busy,
waiting for approval or in an unknown state, the slot stays occupied. Check **Needs you** for approvals.
If Desktop cannot verify closure it retries on a later poll. For WSL, keep the original distribution running
and GitHub account signed in.

You can also stop, unload or close a delivery tab to free its slot. Dormant tabs use no slots.
Older tabs without a recorded issue and account need this manual step. On upgrade, older owned worktrees with
a matching delivery folder name can count even if their original preview was deleted. This can include
a manually created CLI tab with the same naming pattern. The app's session tab limit still applies.

**Save limits** keeps the rule's mode, queued previews and starts already used today. Raising a limit can
let queued work start automatically after revalidation. Lowering one leaves running work alone. Once a
daily limit is reached, Desktop rechecks pending work on the next UTC day or after an increase. Deleting
a rule removes its previews and keeps its sessions and the record of handled events.

On upgrade, a previously exhausted automatic rule moves to Preview. Enable it again for new events.
Previously skipped events remain history. Other rules keep their mode. The updated automation database
requires this version or later. Older versions disable automatic work when they encounter the new format, or a rule
for new pull requests. Delete those rules before downgrading.

Restricted investigation turns have a ten-minute interrupt deadline.
The app does not claim a token/credit cost cap. Pausing requests interruption only for matching automatic work and
retains uncertain delivery evidence until reconciled. Manual sessions and drafts keep their normal behavior.

**Pause project** and **Pause all automatic work** persist across restart and apply to both rule-created tasks and
task follow-ups. A global pause takes precedence. [Assigned-issue rules](#pausing-assignment-rules) keep their history.
Resume refreshes the baselines for CI, pull request reviews and task follow-ups before allowing new work. If that
prevents Resume from completing, the pause stays in effect. A newer pause request supersedes an in-flight resume.
Off rules collect nothing. Desktop must remain running (tray is supported).

A durable source owner prevents overlapping rules or revisions from launching the same issue/check twice, including
after restart. An interrupted launch becomes **Uncertain** and never retries automatically. On the initial launch,
a verified refusal before creating a session or checkout releases the owner and refunds the start. The preview
shows a redacted reason. Temporary refusals use the [configured retry delay](#rule-limits-and-scheduling).
Capacity waits can end earlier. Other failures keep the owner and its charge.
Source owner keys survive preview deletion. Desktop keeps one latest observation per source for each rule's
current baseline. These small records grow with distinct sources on disk. A new baseline replaces the rule's
observations. Desktop accepts 20 rules by default and keeps up to 1,000 previews per project. It prunes ordinary
history after 30 days or sooner when space is needed. Stale previews are pruned first at capacity.
Pending and uncertain work is protected. If no record
can be pruned safely, intake waits for space. GitHub reads are paginated and bounded. Discovery defaults to every
two minutes with backoff up to thirty minutes after failures.

### When polling fails

Open **Automation** to see what failed. The retry and stopped messages show the last scheduled source
read saved **this session**. A source failure shows the affected rule's time. A scheduler failure shows
the latest time across all rules. These times reset on restart and can include a scheduled baseline or
a read that filled history. Each rule separately keeps its [last complete poll](#reading-a-rules-status)
across restarts. Checking for free slots does not count as a poll.

**Retry pending** means Desktop can keep checking other rules. A failed GitHub read delays that rule.
The [discovery interval and shared GitHub rate limit](#rule-limits-and-scheduling) can delay the next
poll further. The transient launch retry setting applies to launch refusals only.
Checking delivery sessions and cleaning up completed sessions each have their own retry time. Their delays
start at two minutes and double up to thirty minutes. A failed worker release keeps its slot occupied
until a later check can verify and save the release. Pause still applies when a retry is due.

**Polling stopped** means Desktop could not verify storage or ownership, or encountered an unexpected
scheduler error. Automatic work, including schedules and follow-ups, is held. Existing sessions can
still be running.

1. If available, use **Keep paused after restart** to save a global pause before recovery. Check for
   confirmation. If the pause cannot be saved, the previous settings still apply on restart.
2. Quit Desktop completely, including the tray. Check free disk space, file permissions and locks.
   Do not delete `workflow-automations.sqlite` or its companion files. Losing ownership history can
   start the same work twice. For a damaged database, seek help restoring a verified backup and
   reconcile any work started since that backup before allowing automatic launches.
3. Restart Desktop. It checks SQLite integrity, ownership, rules, limits and pauses before polling.
   If verification fails, polling stays stopped. Pending assignments keep their original history.
   Interrupted starts become **Uncertain**. Inspect them before considering a manual retry.

### Recovering an uncertain issue launch

In **Automation → Preview history**, choose **Inspect issue launch** on the uncertain issue. Inspection is read-only.
It shows each recorded attempt’s last stage, time, failure reason and available checkout, tab, session or task references.
A restart without a saved result is identified separately from a caught failure.

1. Open any linked tab, conversation or related pull request and check the issue on GitHub. A related PR may only
   mention the issue. Check **Tasks** and **Git → Branches** for the recorded checkout and any partial work.
   Desktop checks live and saved tabs, delivery records, Git worktrees, the adjacent `.worktrees` folder, local and
   remote branches named for the issue, GitHub labels and PR references. Session history is supplementary and
   can miss older conversations, other CLIs or custom branch names.
2. Continue existing work when you find it. Inspection never deletes files, branches or sessions. If a check
   fails, restore access to the original project and account and select **Inspect again**. Older records have no
   reliable evidence of whether the CLI received its prompt. Desktop can help locate that work but cannot relaunch
   it. Only after independently verifying that nothing started, use a project CLI tab to run `deliver-pr` with the
   issue URL, or investigate manually in read-only mode.
3. **Retry issue launch** appears only when every attempt is known to have stopped before prompt delivery, no
   conflicting work was found and the issue is eligible. A restart after checkout creation began or an indeterminate
   Git operation blocks retry. Reassignment alone never starts another session. Confirming retry repeats inspection
   and verifies the current assignment, allowed assigner, project settings, rule, pause, slots and budget. An edited
   investigation requires separate review. A refused retry keeps the issue uncertain and reserved.

A retry reuses its existing start on the same UTC day. On a later day it needs one available daily start and moves
the daily charge to that day, even for ordinary refusals. If reviewer capacity runs out before checkout creation,
the original charge stays on its previous day. The issue remains reserved and still requires a manual retry.
Further retries on a charged day reuse that charge. Deleting a rule also deletes its previews and inspection
history. Its issue reservations remain, so deletion cannot enable a duplicate.

### Validation

Validation includes real SQLite state and deterministic GitHub fixtures for preview side effects, promotion, Off,
overlap/restart, actor allowlists, pause races, limits, redaction and uncertain launches. The production main lifecycle
fixture uses real disposable Git checkouts and a simulated PTY to verify a restricted worktree/task/journal submission
and that its desktop turn cannot impersonate a person's meeting request. It never uses a paid model or enrolls a live PR.
To check a pull request review in a real WSL distribution, run `node scripts/wsl-pr-rule-check.mjs <distribution>` after
`pnpm build`, and again with `--trusted`. It uses a disposable Linux home, a pretend GitHub and a loopback model.

The read-only investigations implement Phase 5 of the [workflow plan](task-workflows-plan.md).
