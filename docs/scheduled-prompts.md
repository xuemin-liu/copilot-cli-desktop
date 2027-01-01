# Scheduled prompts

For a WSL project, choose **Project schedules** to start a new Linux CLI session at a due time. Open and trust the Git repository in the distribution and install the chosen CLI there. A schedule may start the distribution. It does not require GitHub sign-in. Project permission limits still apply. Check the occurrence history and Tasks for the result. This is separate from scheduling input in an existing conversation.

## Project schedules

Open **Schedules** in the sidebar. Choose a local project, CLI and prompt. Each run opens a fresh tab in the
project folder without switching your active tab. Copilot CLI, Claude Code, Codex CLI and Antigravity CLI share
this scheduler. You can use it without keeping a conversation open or matching the version required for Copilot
session prompts. Desktop runs the timer itself. It must be running when the prompt is due. CLI-native timers
such as `/every` are managed separately.

- **Once** uses a future local date and time.
- **Interval** starts after the first interval, from 15 minutes to a week.
- **Daily** follows local time. If you change time zones, the pending run keeps its calendar date and
  uses the selected time in the new zone. Desktop remembers which date is due next after a run or skip.
  When upgrading older schedules, Desktop infers the date from the saved deadline and selected time.
  If two dates are possible, it picks the closer local deadline, preferring the earlier date on a tie.
  Crossing the International Date Line before that first upgrade can therefore repeat or skip a day.
  A time in the spring daylight-saving gap moves forward by the gap that day.
  A repeated time in autumn runs only on the first occurrence.

Choose **Auto** as the CLI to use the one with the most of its limit left each time the schedule runs. See
[Auto](#auto).

Use **Pause** and **Resume** for a schedule, or **Automation** to pause all automatic work or a project.
A missed one-time run waits under **Schedules** for **Run now** or **Delete**. Repeats skip missed slots.
Desktop treats a delay over two minutes as missed. It skips a repeat if a previous session is busy or its idle
state is unknown. Close tabs you no longer need. A full tab list, unavailable CLI, missing folder or launch
failure puts the schedule on hold. Fix the problem and resume repeats for the next slot, or retry a one-time run.
If the folder or effective launch settings changed, delete and recreate the schedule. Removing a project deletes
its schedules. Deleting a schedule leaves open sessions running.

**History** keeps the last 20 launch attempts or skips per schedule. “Session opened” records a launch.
Daily schedules also keep up to 20 recent session IDs so Desktop can recognize a busy tab after a restart,
even when skipped runs have pushed the launch out of History.
Check the tab for sign-in, approvals and results. An interrupted launch can leave an uncertain entry.
Check your sessions before retrying. Desktop keeps up to 10 schedules per project and 50 total, including finished ones.

### Auto

**Auto** can be chosen for a new session, a project schedule, an issue fix and a pull request review. Each time a session
starts, Desktop compares Copilot CLI, Claude Code, Codex CLI and Antigravity CLI and starts one of them:

1. It takes the CLI with the highest percentage left. A CLI with several limits, such as five hours and a week, counts with
   the lowest one. Limits of a single model count only if the project selects that model for the CLI.
2. CLIs that can start but report no limit, for example with an API key, come next, and then those with nothing left. A
   signed-out CLI comes last. Between equals, Desktop prefers the CLI this project used last.
3. For a schedule or a rule, a CLI that cannot start by itself is passed over, for example Claude Code in a folder you have
   not trusted yet. If none can start, the run waits like that of any unavailable CLI, and says why for each one.

The new session dialog shows the choice before you start. Schedules show it under **History** and rules in the preview, for
example “Auto chose Codex CLI (85% left)”. The project's model for the chosen CLI applies. **Auto may use any of the four
CLIs, including one you install later**, each with the permissions listed when you create the schedule or rule.

**Reading limits.** A reading of the last five minutes is used as it is. Otherwise Desktop asks the CLIs first and waits up
to 30 seconds. It asks Claude Code (2.1.356 or newer) for its usage record, or runs `claude -p /usage` where there is none, and runs `agy usage --json`, which start no session and send no prompt.
**Refresh** on the usage card does the same. Keep **Show automatic CLI usage alerts and details in sidebar** on in
Settings → Live CLI quotas: while it is off, Desktop reads no limits,
does not notice a signed-out CLI, and Auto only prefers the CLI the project used last. In WSL, Desktop reads the limits of the Linux CLIs, with their own sign-ins.

**Limits of Auto.** Percentages of different plans are not the same amount of work. Without a usage
record, Claude Code's limits are read from its English text. After you switch accounts in a CLI, the previous account's reading can decide for up to five minutes. WSL issue
fixes remain Copilot only. An older Desktop version cannot read a rule that uses Auto: it stops automatic work until you
update again, and it puts an Auto schedule on hold.

### Permissions and privacy

Runs use the selected CLI's own account and may incur usage charges. Desktop starts local sessions without
adding approval bypass flags. Copilot keeps restricted or trusted-directory settings, uses default permissions
instead of full access or full auto, and starts in interactive or plan mode. Claude and Antigravity keep plan
mode and otherwise use CLI defaults. Codex requests on-request approval and reduces full sandbox access to
workspace-write. Native settings may still allow actions automatically. Open Claude Code yourself to review
folder trust first. Copilot needs `--interactive` and Antigravity needs `--prompt-interactive`.

Leave secrets out. Desktop cleans control characters, masks recognized credentials and stores prompts of up
to 4,000 characters in `project-schedules.sqlite` in its user data folder. The CLI receives the prompt with a
scheduled-run header in its command-line arguments. Other software can read those arguments, and the CLI can
save the prompt in its history.

## Copilot session prompts

A scheduled prompt types a message of yours into a Copilot session at a set time, once or repeatedly: "check the CI run
in 30 minutes", "every hour, pull and rerun the failing tests until they pass". It is sent only while Desktop is running
and the session is idle.

### Advanced schedule limits

Open **Settings → Advanced schedule limits** to change the limits for scheduled prompts in existing Copilot
conversations. Local and WSL sessions share the Desktop total. Project schedules, issue polling, reviewer slots
and CLI-native timers have separate rules.

| Setting | Default | Supported whole numbers |
| --- | ---: | ---: |
| Active schedules across Desktop | 50 | 1–200 |
| Active schedules per session | 10 | 1–50 |
| Minimum interval (minutes) | 5 | 2–43,200 |
| Maximum interval (minutes) | 10,080 (7 days) | 2–43,200 |
| First-run horizon (days) | 30 | 1–90 |
| Late-run grace (minutes) | 2 | 1–60 |

Set the per-session limit at or below the total. The minimum interval must exceed the grace period and
cannot exceed the maximum interval. The maximum interval must fit within the first-run horizon. Each day
is 24 hours. The horizon includes its endpoint and applies to the first run or a rescheduled next run.
It does not stop a repeat. An explicit end date can be up to 360 days ahead.

**Save schedule limits** applies all six values together. **Discard changes** drops unsaved edits.
**Reset schedule limits** immediately saves all six defaults. Missing or invalid settings load as a group
with the defaults.

Lowering a quota keeps existing schedules, including prompts waiting for you or paused under Automation.
They count until they end or you delete them. To add a schedule, both the Desktop count and the count for
that conversation must be below their respective limits. You can still edit, send or discard existing prompts.

Each schedule keeps the grace period in effect when you set its timing. Older schedules start with two minutes.
Changing only the message or end condition preserves the next run, interval and grace, even outside the new
limits. Changing the timing applies the current limits and grace. Saving or resetting limits never replays
missed times or releases held prompts.

### Scheduling

Select the tapping hand (**Keep going and scheduled prompts**) in a Copilot session's header, then choose
**Schedule a prompt…**. Write up to 4,000 characters. Desktop masks credentials before saving the message.
Choose when and how often to send it.

- **In** a number of minutes, or **At** a time of day (today, or tomorrow if that time has passed).
- **Every** N minutes (5 minutes to a week by default), ending:
  - **until the agent says done**: each prompt asks the agent to end its final answer with `KEEP-GOING: DONE` when the
    work is finished, and the schedule ends when it does;
  - after **a number of times**;
  - **until a time**; or
  - **with no end**, until you delete it.

Each schedule keeps the record of its latest 20
prompts. A prompt the session recorded counts towards **a number of times** even if its answer failed. Schedules
belong to the conversation: they follow it if its tab is reopened, and are listed in the session's bar with **Delete**.

Scheduled prompts have the same requirements as [keep going](keep-going.md). Use a local or WSL Copilot session on the verified
CLI version, whose conversation the desktop has bound. A schedule also stays tied to the folder, CLI version and
permissions the session had when it was created.

Choose **Edit** beside an active schedule to change its message, timing or end condition. Editing just the message
keeps the next run and the number already sent. A new total includes those earlier sends. A changed repeat interval
starts one interval after saving. Finish or discard a pending run before editing. If a run occurs or is skipped while
you edit, reopen the editor to see the updated schedule.

In WSL, use a Copilot session with shell access and a connected helper. The schedule belongs to that Linux user,
distribution, project, folder and conversation. Switching to a different conversation or distribution cannot redirect
it. Desktop does not start WSL to run a prompt. Reopen the original conversation to review held runs in **Needs you**
or to check an uncertain handoff. If a connection drops during a paste, inspect the prompt for unsent text first.
For a scheduled handoff, **Discard handoff** needs the connected conversation to check whether the prompt ran.

## Sending

When a prompt is due, Desktop waits until the session is idle with an empty prompt and nothing else to type, then
types the message with a first line such as `[Copilot CLI Desktop · scheduled · 3f9c1a2b7d4e]`, so its answer can be
told from anything else. It waits, rather than sends, while automatic work is paused, the session is in a review
meeting, or the conversation is not yet bound. A repeat that comes round while the previous prompt is still waiting or
being answered is skipped, never queued up.

A prompt is held for you, in **Needs you** and the session's bar with **Send now** and **Discard**, when:

- **Scheduled prompt missed** means Desktop first checked the time after the schedule's grace period, for example
  after sleep. A one-time prompt exactly at the grace boundary is still on time. A repeat skips missed times
  and continues at the next future slot. A prompt already waiting for an idle session or for Automation to
  resume keeps waiting while Desktop is running. Restarting rechecks its original due time against its saved grace.
- **Scheduled prompt not sent**: its conversation is not open in exactly one tab, or the session changed folder, CLI
  version or permissions, or can no longer take scheduled prompts.

Needs you names each held prompt by its first line and due time. **Send now** sends it at the next safe moment. If the
session changed since the prompt was scheduled, Send now first shows its folder, CLI version and permissions as they
are now and asks whether to send this prompt, and the later repeats, there; if the conversation is not open in exactly
one tab, or still cannot take prompts, it says why and the prompt stays held. **Discard** settles that occurrence and
ends the schedule if no slots are left. For two minutes after Desktop starts, a prompt whose session is not open yet waits for the saved
sessions to be restored instead of being held. This startup delay is fixed independently of late-run grace.

## Restarts and uncertain prompts

Desktop upgrades `workflow-schedules.sqlite` in its data folder to version 3 to store grace periods.
Older builds cannot open the upgraded schedule database. Schedules and their pending prompts persist, and every
prompt goes through the [handoff journal](workflow-deliveries.md) before it is typed. After a restart, a prompt that
was not yet typed is sent (or held, if it is now late). A prompt that may have been typed is never sent again by
itself. Check the linked session in Handoffs, then use **Discard handoff** to settle that occurrence. A prompt recorded
in the session counts toward the schedule, and a done marker in its completed answer still applies. Discard can therefore
end a one-time schedule or a repeat that has reached its end condition. Deleting a schedule while its prompt is being
answered lets that answer finish.
