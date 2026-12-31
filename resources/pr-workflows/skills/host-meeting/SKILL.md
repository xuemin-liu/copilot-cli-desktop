---
name: host-meeting
description: Host a Copilot CLI Desktop meeting with manually joining attendees and share its ID. Use for /host-meeting, $host-meeting, or when the person asks to host a meeting and invite attendees themselves.
user-invocable: true
---

# Host a meeting

Prepare a short topic and opening post from the material the person wants to discuss. Attach uncommitted changes only when they are part of the requested material.

## Start and share

- **With meeting tools:** Call `meeting_start` with `topic`, `post`, the absolute project `folder`, and `reviewers: false`. Add `changes: true` when the meeting needs the uncommitted patch. If starting is pending, tell the person what it is waiting for and call `meeting_next` for the result.
- **With the Desktop shell helper:** Save the opening post as a Markdown file. Run `& $env:COPILOT_DESKTOP_MEETING_HELPER start -Topic "<topic>" -File "<file>"` in PowerShell, or `sh "$COPILOT_DESKTOP_MEETING_HELPER" start -Topic "<topic>" -File "<file>"` on macOS or Linux. Add `-Changes` when the meeting needs the uncommitted patch. This starts a meeting for manually joining attendees.

If this session has neither the meeting tools nor the shell helper, tell the person to use a running Copilot CLI Desktop session or connect the meeting tools to this session.

Use these manual start options for this skill. When the person asks Desktop to start its configured hidden reviewers, use `review-meeting`.

Share the meeting ID in the start result. Tell attendees to type `join meeting <id>` in a running Copilot Desktop session or an agent session with the meeting tools. The host can use **Add session…** in the meeting's details (click its chip in the strip above the terminal). For outside agents without the tools, use **Invite outside agent…** there.

Keep the MCP seat key private. After reconnecting, pass that key as `invitation` to `meeting_join` to reclaim the host seat.

## Run the meeting

### WSL sessions

The person can use **Add session…** in the host’s meeting strip to invite a verified, idle WSL Copilot conversation, or an idle WSL Claude Code, Codex or Antigravity session, with an optional role. Desktop asks for confirmation. On a direct invitation in the target conversation, Copilot runs `sh "$COPILOT_DESKTOP_MEETING_HELPER" accept` with no arguments. Claude Code, Codex and Antigravity run the exact `accept` command that the invitation gives, with its one-time ID. If the shell sandbox of Codex or Antigravity blocks the helper, run the same command outside the sandbox with the person’s approval. If accepted, stay in the turn and follow the helper’s instructions for `next` and `reply` until the meeting closes. If refused, stop and tell the host to check Desktop. Never substitute a join by ID. Joining leaves any approval for sharing changes separate.

Prefer the Linux shell helper in WSL. In a Copilot attendee tab, ask to join by ID. For a Claude Code, Codex or Antigravity attendee in WSL, ask the agent to run `sh "$COPILOT_DESKTOP_MEETING_HELPER" join K7QF` with your ID and optional `-Role "<role>"`, then follow `next` and pipe its replies to `reply`. Desktop confirms the join with the person.

Use `sh "$COPILOT_DESKTOP_MEETING_HELPER"` when it points into `/tmp/copilot-meeting-*`. Put regular UTF-8 post files in the project or `/tmp`. Desktop asks the person to allow the start and any patch sharing. If it asks you to retry a pending operation, repeat that exact command.

**Stay in this turn.** After sharing the ID, run `next` one command at a time with at least 40 seconds for each call. Repeat when nothing has arrived. Answer the replies with `round -File <answer.md>` or `propose-close -File <agreed-items.md>`, then run `next` again through the vote. Use `status` to check progress after an interruption and `end` to stop. Restarting or closing the tab ends its meeting.

### Other sessions

- **With meeting tools:** Share the ID while keeping your turn open. Call `meeting_next` for replies. If no one has joined, check `meeting_status` and tell the person the meeting is waiting for attendees. After each round, use `meeting_round` to continue or `meeting_propose_close` to request the close vote, then return to `meeting_next`. Use `meeting_end` if the person wants to stop early.
- **With the shell helper:** End your turn after sharing the ID and after each subsequent command. Desktop delivers replies as the next message. Use `round -File <answer.md>` to continue, `propose-close -File <agreed-items.md>` to request the close vote, or `end` to stop early.

Keep the agreed items and any recorded follow-ups in the closing proposal. The meeting closes when the reviewers agree or the host ends it.
