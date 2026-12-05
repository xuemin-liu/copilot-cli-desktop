# Crew

Crew lets existing CLI conversations exchange messages across Desktop workspaces. Open **Crew** in the sidebar and create a Crew with a shared objective. The timeline shows the messages from all members, including direct messages.

## Connect a session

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
