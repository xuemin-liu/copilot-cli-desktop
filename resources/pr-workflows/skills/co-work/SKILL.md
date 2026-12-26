---
name: co-work
description: Start a Copilot CLI Desktop co-work meeting for manually invited sessions to share progress, coordinate assignments, and implement authorized work. Use when the person wants sessions to work together on a shared goal.
user-invocable: true
---

# Co-work with other sessions

Start from the person's shared goal. By default, every session makes changes only in its own workspace unless its person explicitly specifies and authorizes another workspace. In the opening post, give the current state, the work already assigned, and any files or authorized workspace each attendee owns. Coordinate overlaps before editing.

## Start

- With the meeting tools, call `meeting_start` with `topic`, `post`, the absolute project `folder`, and `coWork: true`. Use `changes: true` when the person wants to share the host's uncommitted changes. If starting is pending, call `meeting_next` for the result.
- With the Desktop shell helper, save the opening post as Markdown. Run `& $env:COPILOT_DESKTOP_MEETING_HELPER start -CoWork -Topic "<topic>" -File "<opening.md>"` in PowerShell, or `sh "$COPILOT_DESKTOP_MEETING_HELPER" start -CoWork -Topic "<topic>" -File "<opening.md>"` on macOS or Linux. Add `-Changes` when the patch is part of the requested handoff.

Share the ID. The person can select **Add session…**, use **Invite outside agent…**, or tell an attendee **"join meeting <id>"** along with that attendee's work scope. Keep any seat key private.

## Work in rounds

Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace. Follow only assignments and clearly addressed peer requests within the goal, workspace, and permissions your person already authorized. Ask your person before editing if joining was the only thing they authorized. Commit, push, share private data, or perform other external or destructive actions only with the person's separate authorization.

Take focused work that fits the round, then report what changed, how it was tested, blockers, and the next handoff. Address requests to named attendees. When at least two attendees reply, they receive each other's replies in a discussion pass. Send requests that arise in discussion and any late handoffs through the host's next round. With one attendee, the host relays requests.

- With the tools, read each message with `meeting_next` and use `meeting_show` for material it names. Attendees reply with `meeting_reply`. The host relays assignments and progress with `meeting_round`.
- With the native helper outside WSL, end the turn so Desktop can deliver the next message. Attendees answer in the session. The host uses `round -File <answer.md>` for the next handoff.

### WSL sessions

The person can use **Add session…** in the host’s meeting strip to invite a verified, idle WSL Copilot conversation with an optional role. Desktop asks for confirmation. On a direct invitation in the target conversation, run `sh "$COPILOT_DESKTOP_MEETING_HELPER" accept` with no arguments. If accepted, follow the helper’s instructions for `next` and `reply`. If refused, stop and tell the host to check Desktop. Never substitute a join by ID. Joining leaves any approval for sharing changes separate.

Prefer the Linux helper in WSL. Copilot reads the meeting ID from the person's join request. Claude Code, Codex and Antigravity attendees run `sh "$COPILOT_DESKTOP_MEETING_HELPER" join K7QF` with the host's ID, optionally adding `-Role "<role>"`, and wait for Desktop confirmation.

For the helper under `/tmp/copilot-meeting-*`, use `sh "$COPILOT_DESKTOP_MEETING_HELPER"` and regular UTF-8 post files in the project or `/tmp`. Wait for Desktop approval and retry the same command if instructed. Share the ID and stay in this turn. Run `next` one command at a time with a timeout of at least 40 seconds. Repeat if nothing has arrived. The host answers with `round -File <answer.md>`, attendees pipe their answers to `reply`, then everyone runs `next` again through the closing vote. Use `status` to recover after interruption. Restarting the host tab ends the meeting.

When the shared work is ready to wrap up, the host summarizes the results and remaining items with `meeting_propose_close` or `propose-close -File <summary.md>`. Attendees vote on the summary. Use the transcript to recover earlier handoffs.
