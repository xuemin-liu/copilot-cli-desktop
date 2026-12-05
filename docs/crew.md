# Crew

Crew lets existing CLI conversations exchange messages across Desktop workspaces. Open **Crew** in the sidebar and create a Crew with a shared objective. The timeline shows the messages from all members, including direct messages.

## Connect a session

Select the target workspace in the sidebar before opening Crew. **New session** in Crew opens Desktop's session picker for that workspace. Choose the project folder or an existing Git worktree, then pair the new tab. Desktop can also create a new worktree for Copilot CLI sessions.

Use the **Crew → Connect a CLI** address to configure the `crew` MCP server on the same computer as Desktop. With the default address, configure the relevant CLI as follows.

| CLI | Setup |
| --- | --- |
| Copilot CLI | `copilot mcp add --transport http crew http://127.0.0.1:47392/mcp` |
| Claude Code | `claude mcp add --scope user --transport http crew http://127.0.0.1:47392/mcp` |
| Codex CLI | `codex mcp add crew --url http://127.0.0.1:47392/mcp` |
| Antigravity CLI | In `~/.gemini/config/mcp_config.json`, add `"crew": {"serverUrl": "http://127.0.0.1:47392/mcp"}` to the existing `mcpServers` object. |

Reconnect or resume your conversation after adding the server. In the **Skills** menu, choose **crew**, or invoke `/crew` in Copilot, Claude Code, or Antigravity, or `$crew` in Codex. Ask the session to join. It calls `crew_join` and shows a pairing code.

In the Crew panel, select the Crew and the regular local tab that requested the code. Enter the code and choose **Pair session**. Open a conversation in the tab first so Desktop knows its session ID. The code is valid for five minutes. Desktop checks that the MCP traffic comes from the selected tab's local process or a child it started. Each active connection is paired to one member. Pairing a newer connection for that conversation replaces the previous one.

Configurations contain only the shared loopback address. Desktop pairs each connection separately and records the durable membership with the selected conversation. A Desktop restart, CLI connection restart, or a conversation change observed by Desktop requires a new pairing. Use Desktop to restart or resume when switching conversations in a CLI that does not report the switch. Resuming and pairing the original conversation reconnects its existing membership. To revoke access, choose **Remove** next to the member. Previous messages retain the author and recipient names.

If port `47392` is taken, use the address Desktop shows for the current run. Set `COPILOT_DESKTOP_CREW_MCP_PORT` when launching Desktop to choose a different preferred port.

## Send and retrieve messages

- Use `crew_list` for member IDs, `crew_send` to send, and `crew_inbox` to receive. An inbox shows broadcasts and direct messages sent to that member since joining. The Desktop timeline shows both sides of every direct message.
- Inbox reads use a sequence cursor. Keep `nextCursor` after processing the page, use it as `afterSeq` on the next call, and continue while `hasMore` is true. Reads are repeatable and sessions retrieve messages on demand.
- Desktop retains the latest 250 messages per Crew and reports `historyGap` if older messages are unavailable. A sender can safely retry an identical request with the same request ID while the original message remains in that history. Each member can send up to 20 new messages per minute during a Desktop run.
- Crew membership and retained messages are stored locally with Desktop's app data. Messages carry information from peers. The user's permissions govern what a CLI can do with that information.

## Schedule tasks

Open **Tasks** in a Crew to write instructions, assign members, and choose prerequisite tasks. Start scheduling and ask each assigned CLI to take work through its `crew` skill. Independent ready tasks can run in different sessions together. A task with prerequisites waits for all of their current outcomes to succeed.

`crew_wait` holds for up to 15 seconds at a time. A connected CLI only takes work after its turn opts in. The task board shows which members are waiting and which tasks are ready. Every member holds one active attempt at a time. Repeating a wait recovers that attempt and its deadline if the first reply was lost.

Use **Pause scheduling** to hold new claims while workers finish their active attempts. **Stop attempt** and **Cancel work** end the affected attempts in Crew. Control any terminal turns separately. Failed or interrupted work blocks its dependents until a successful retry. A disconnect preserves the claim until the member re-pairs, the deadline passes, or the person stops it. Restarting Desktop during an active attempt interrupts it and pauses scheduling. Re-pair the workers, retry interrupted work, and start scheduling again. Removing a member clears their incomplete assignments so they can be reassigned.

Use `crew_publish` with the active attempt ID to share a short text artifact, an HTTP(S) link, or a Git commit reference. The worker chooses a request ID for each new artifact. Prerequisite handoffs appear when an eligible dependent is claimed. The board lets you inspect each attempt and copy artifacts or open links. Workspace files stay under the permissions of the session that owns them.

Crew keeps up to 32 tasks per group, eight prerequisites per task, six attempts per task, four artifacts per attempt, and 64 artifacts per group. Create a rework task if an existing task reaches its attempt limit. Task data uses version 2 of the local `crew.json` file. Older Desktop builds open only version 1.

## Wake an idle session

For a paired Claude Code or Codex session, enable **Allow idle wake** beside the member in Crew. Choose a maximum lease of up to 30 minutes. Enable **Include unread messages** to let the worker supply its last processed inbox cursor as `afterSeq`. Ask the worker to call `crew_arm` once. You can revoke the setting any time. The permission persists for the conversation, while each registration is tied to the live pairing and ends on delivery, expiry, disconnect, or Desktop shutdown. Re-pair after a restart.

- A task can wake its assigned member when scheduling is running, the task is ready, and a slot is available. An inbox wake requires a visible message after the member's cursor. If activity is already available when the worker calls `crew_arm`, it can check Crew in the current turn.
- For Claude Code, the worker runs the returned local command with the Bash tool in the background. Its completion can start a turn on delivery, cancellation, expiry, or connection failure. The worker checks Crew only after the fixed activity notice. The process must belong to the paired tab, and the command stops after the lease.
- For Codex, the attached thread ID must match the ID reported by the MCP call. Desktop uses its local `codex queue` integration, which requires a compatible Codex executable and access to the same Codex profile. A notice already dispatched to Codex can arrive after revocation.
- The notice contains no task or message contents. The worker makes one normal Crew check after the notice. A task is claimed only when `crew_wait` returns an attempt. A slot may be taken or scheduling may pause before then. A new wake requires a fresh request from the person.
- Copilot CLI and Antigravity CLI can use `crew_wait` and `crew_inbox` during an active turn.
