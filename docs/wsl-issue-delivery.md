# Why WSL issue delivery requires Copilot

Use **Copilot** for [assigned issue delivery](workflow-automations.md#issue-delivery) in WSL.
Claude Code, Codex and Antigravity can join meetings and run ordinary reviews. Their Linux helpers
cannot tell whether a call still belongs to the request that authorized delivery. A child process
could finish work late, after a different conversation or request took over the same tab.

## Where delivery stops

The [rule editor](../src/renderer/components/WorkflowAutomations.tsx) disables saving a WSL delivery
rule for those three CLIs and Auto. [Desktop](../src/main/main-automation.ts) also rejects the rule
when saving or starting it, before Linux preflight or worktree creation. With Copilot it checks
the Linux account, Git trust and current default branch, prepares a separate worktree and starts
the interactive CLI with a [fixed request](../src/main/automation-delivery.ts) naming the issue and commit.

| Check | WSL Copilot | WSL Claude Code, Codex and Antigravity |
| --- | --- | --- |
| Launch | Check the launched session ID, live conversation lock, owning process tree and recorded workspace. | Check the launch folder path and that the reported caller is a descendant of the launch. The helper does not check which conversation is active. |
| Request | Read complete root events since launch from the same Linux log. The latest user request must begin with `/deliver-pr` on its first line. Its byte offset identifies that request. | The helper reports `intent: confirm` and offset zero even with a valid plan header and a known session ID. |
| Plan | Tie the private host seat, request offset, session, profile and checkout to the plan. Require agreement on a closing proposal with the same repository, base and task branch. | An ordinary meeting can reach agreement. It cannot arm a delivery grant. |
| Turn | Require working activity when hosting the plan, checking the push and starting review. A new request replaces the old one. Idle, a final answer, abort, error, shutdown, start or resume clears it. Incomplete reads cannot authorize a start. | The helper has no equivalent check for an active delivery turn. |

The [Linux binding](../src/main/wsl-meeting-binding.ts) classifies the request locally. It does not
compare the entire issue prompt or authorize every command. The [host](../src/main/main-wsl-meetings.ts)
and [forge checks](../src/main/wsl-forge.ts) verify the checkout, origin, account, unchanged target,
unused remote task branch and local branch history before returning the exact SHA to push.
The first delivery review must match that SHA, the plan and the live same-repository PR. Starting
it spends the initial [two-hour grant](../src/main/deliver-pr.ts). A long review may continue.
A blocking round-limit handoff permits one linked retry in the same turn within two hours.

For the other CLIs, [command validation](../src/main/wsl-pr-review.ts) refuses `before-push`.
An ordinary review can still start under its own checks. The word `confirm` does not guarantee a
dialog. Native Windows sessions of these CLIs use a [separate MCP route](../src/main/main-pr-reviewers.ts)
that checks the host and folder without this Linux pre-push step. Desktop checks its own review
operations. The skill and repository protections still matter for direct Git and forge commands.

## Why an invitation cannot carry this permission

An [invitation](../src/main/wsl-meeting-invitation.ts) reserves one seat for a launch and excludes
automatic delivery tabs. Its ID can be accepted once within five minutes, even while the invitation
is still pasted. After Desktop sends Enter it allows 30 seconds to see work or an approval screen.
Three continuous seconds of idle after that activity end an unanswered invitation. An unreadable
frame breaks the idle interval. Acceptance ends this monitoring immediately.

The [relay](../src/main/wsl-linux-meeting.ts) uses a private socket and secret. An unrelated process
reporting its own PID failed the process check in a local fixture. The relay receives that PID from the helper, so
this check alone cannot establish the identity of another process sharing the Linux account.
A tool or hook inside the tree can pass the check even after a conversation switch.

Closing or restarting the host disconnects reviewers and clears the grant. Within one launch,
`/new`, `/clear` or `/resume`, where supported, can change the conversation or its history.
Even checking the current owner again can miss switching away and back. Revoking a Desktop-held
grant on typed input alone also misses delayed calls and risks treating navigation in an approval
menu as a new request. Approving a shell command grants no delivery permission.

## Evidence and remaining checks

On revision `a70b8bfd`, simulated Windows rule launches stopped before Linux preflight. In temporary
projects on Ubuntu under WSL 2, the real shell helper reported `confirm` for all three CLIs.
Desktop rejected that input with “Invalid WSL meeting command.” Changing the reported conversation
ID and changing it back left the classification unchanged. The tests used synthetic histories
and a local forge.

Two Electron checks used local model responses. In [the WSL workspace check](../scripts/wsl-workspace-check.mjs)
with `Ubuntu --review-meetings`, Copilot completed the simulated review flow. In
[the invitation check](../scripts/wsl-cli-invite-check.mjs), Claude Code 2.1.358 joined and replied
with shell access already allowed in the fixture. Codex 0.180.0 needed three command approvals
to do the same. This check does not cover Antigravity.

The [conversation reader](../src/main/conversation-reader.ts) offers leads for a future check.
Its display can use a growing log or reuse a recent ownership check. Delivery would need fresh,
complete evidence tied to the fixed request at every privileged start.

| CLI | Evidence to verify against a live turn |
| --- | --- |
| Claude Code | Match the launch record and active message ancestry across rewinds. Distinguish a tool call from the end of the turn. |
| Codex | Wait for the conversation ID and match the open rollout file, task events, steering and rollbacks. |
| Antigravity | Match the presence lock or open conversation store and verify indexed steps and completion even when the index lags. |

Real-model turn reliability and full disposable deliveries remain unmeasured for all three.
For each CLI, compare terminal activity with independently observed completion during short replies,
narrow displays, silent tools and approval waits. Count premature idle, missed endings, unreadable
frames and permission stalls separately. Verify that restart, switches, cancellation and late
calls cannot reuse permission. Before enabling delivery, exercise the full flow through review
and merge in disposable repositories on Ubuntu and a second WSL distribution.
