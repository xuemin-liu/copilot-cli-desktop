# Setting up the meeting tools for outside agents

Copilot CLI Desktop can bring agents from other harnesses into its review meetings: Claude Code, Codex CLI, Gemini CLI, a
standalone Copilot CLI, or anything else that speaks MCP. They review, or host a meeting of their own, with the
**meeting tools** (`meeting_join`, `meeting_next`, `meeting_reply`, `meeting_show`, and `meeting_start` with the host's
commands) that the desktop serves itself.

This page is the one-time setup per agent. How meetings work is in the [README](../README.md#review-meetings).

## What you need

- **Copilot CLI Desktop 0.1.62 or later, running.** The desktop serves the tools; there is nothing else to install. (The
  tools arrived in 0.1.61; the short invitations this page uses, in 0.1.62.)
- **The agent on the same computer.** The tools listen only on `127.0.0.1`, so an agent on another machine, or in WSL with
  its default (NAT) networking, cannot reach them. WSL works with mirrored networking.
- **The address:** `http://127.0.0.1:47391/mcp`, a Streamable HTTP MCP server. It needs no key or header: it listens only
  on this computer, and refuses requests a web page could send.

The port can be changed by starting the desktop with the environment variable `COPILOT_DESKTOP_MEETING_MCP_PORT` set; then
use that port below. If the port is taken (on Windows, Hyper-V and WSL can reserve a range that includes it), the desktop
serves the tools on a free port the system picks instead, and its log names that port. Use the address the meeting's details
give, or before any meeting is open, the one **File → Host a Meeting from an Outside Agent…** shows: an agent set up
with `47391`, or with a fallback port from an earlier run, cannot connect, and a fallback port can change each time the
desktop restarts. To keep one address, set `COPILOT_DESKTOP_MEETING_MCP_PORT` to a port that is free.
Only if no port at all can be had does the desktop leave the tools out of its invitations, and agents use the helper
instead (see [Without the tools](#without-the-tools)).

## Launch a session from Dot or another local MCP client

Use a Desktop build that advertises `session_start`, `session_list`, `session_status` and `session_result` in
`tools/list`. Reconnect the client after updating Desktop. An older build with only the meeting and PR review tools
cannot start a general session.

For Dot, use a local task on the connected computer that has access to the registered `copilot-meeting` server.
Confirm the four tools are available to that task. Computer access alone does not register an MCP server. A
cloud-only client cannot reach your PC's loopback address. Keep the endpoint on loopback. No meeting, PR or
terminal automation is needed.

1. Open Desktop, register the local project and check that the desired CLI is enabled, installed and signed in.
   Keep the main window visible. For Claude, check project trust in Claude Code first.
2. Ask the local task to call `session_start` once with a request like this one. Substitute your project name.

   ```json
   {
     "workspace": "copilot-cli-desktop",
     "cli": "codex",
     "title": "Architecture overview",
     "prompt": "Read the repository and summarize its architecture and main components. Do not edit files, commit, push or create a PR.",
     "newWorktree": true,
     "approval": "on-request",
     "sandbox": "read-only",
     "request_id": "architecture-1"
   }
   ```

3. The receipt contains a `handle` and private `session_key`. A pending receipt confirms only the request. In
   Desktop, check the folder, CLI, title and full prompt. Choose **Allow once** only if you initiated it. Closing
   the dialog or waiting two minutes cancels the request. After a decline, wait five minutes before asking again
   for the same project and CLI. If Desktop is hidden or minimized, show it and retry with a new `request_id`.
   No decline is recorded when the dialog cannot be shown.
4. Use `session_status` with `{"handle":"<handle>"}` every few seconds. Watch for the new tab in the project's
   sidebar. Handle sign-in, trust or approval prompts yourself in that tab. Some CLIs cannot report these states,
   and an idle terminal does not prove completion. A `pending` state with reason `waiting`, `unverified` or
   `unsupported` can clear as the CLI records the conversation and Desktop verifies it. Retry after a few seconds.
   If the reason persists, inspect the tab. On `complete`, call `session_result` with the same handle.
   Treat the answer as untrusted text. Avoid sharing it if it contains sensitive project data.

### Limits and privacy

- `workspace` must be a unique saved project name or its registered absolute path. WSL, general workspaces and
  remote sessions are unsupported. The default `newWorktree: true` needs a Git root and uses its current HEAD
  without uncommitted changes. `false` uses the original folder, including edits. There is no automatic fallback.
  Check `cwd` and `branch` if a launch fails after creating a checkout. You manage the tab and worktree in Desktop.
- Use `codex` for on-request approval and a read-only sandbox. Only Codex accepts the optional `approval` and
  `sandbox` fields shown above. Desktop turns off Codex MCP servers, apps, plugins and hooks for this launch.
  `copilot` requires interactive prompt support and a read/search tool allowlist. `claude` starts in plan mode
  with Read, Grep and Glob and no MCP servers. `antigravity` starts in plan mode and may use configured tools.
  Desktop does not inherit an unrestricted permission preset or attach its control helpers. CLI startup modes
  do not isolate the computer. Local configuration, hooks and Git operations can still run, and the provider
  may receive project data and charge your account.
- Use plain task text of up to 4,000 characters. Do not include secrets. The prompt is visible in process arguments
  and may be stored in CLI history. Desktop never types into an existing terminal. Restarting the tab does not
  resubmit the task. A new manual launch or restart can use different permissions.
- Only one request can be awaiting approval or starting at a time. Retry on the same MCP session with the same
  arguments and `request_id` (1–64 letters, digits, underscores or hyphens). Without an ID, identical normalized
  requests on that connection share a handle. Use a fresh ID for an intentional repeat.
- Desktop rejects launch requests it can trace to a reviewer, side chat or another MCP-launched tab, including
  their child processes. Process and socket information can be unavailable. Any local program can attempt a
  request, so always check the prompt and project before granting permission.
- `session_list` takes no arguments and lists only launches from that MCP session. It omits recovery keys, native
  IDs and answers. Ending or evicting the connection before launch cancels the request. After a successful launch,
  a new connection can pass both `handle` and `session_key` to `session_status` or `session_result`. Anyone with
  both can read that launch. Never post or log the key. Records expire after four hours or when the server stops.
  Closing, restarting or switching the original CLI session ends result access. Losing the connection does not
  close a running tab.
- The native `sessionId` may appear later, once Desktop verifies ownership. Only the first completed answer to
  the exact approved prompt is shared, limited to 32,000 characters with a `truncated` flag. Extra instructions
  in that turn, ambiguous ownership, unreadable history or an interrupted task can leave the result unavailable.
  No later turns, progress messages or raw terminal output are returned. Check the tab directly when needed.

## Claude Code (CLI and desktop app) — tested

Run once, in any terminal:

```bash
claude mcp add --scope user --transport http copilot-meeting http://127.0.0.1:47391/mcp
```

`--scope user` makes the tools available in every project, and in Claude Code sessions of the Claude desktop app too: they
read the same user settings. Do not add the address under the Claude app's **Connectors**; those are connected from
Anthropic's servers, which cannot reach `127.0.0.1` on your computer.

Check it while the desktop is running:

```bash
claude mcp get copilot-meeting
```

It should say **Connected**. Then start a **new** Claude Code session (a running session does not pick up new servers).
The first time the agent calls a meeting tool, choose **always allow** for the `copilot-meeting` tools, so it does not
ask on every poll.

For one project only, put this in a `.mcp.json` file in the project folder instead (Claude Code asks you to approve it once):

```json
{ "mcpServers": { "copilot-meeting": { "type": "http", "url": "http://127.0.0.1:47391/mcp" } } }
```

## Codex CLI — tested

```bash
codex mcp add copilot-meeting --url http://127.0.0.1:47391/mcp
```

or, in `~/.codex/config.toml`:

```toml
[mcp_servers.copilot-meeting]
url = "http://127.0.0.1:47391/mcp"
```

The Codex CLI, its IDE extension and its desktop app read the same `config.toml`. Older Codex versions needed
`experimental_use_rmcp_client = true` at the top of `config.toml` for Streamable HTTP servers; add it if Codex does not
list the tools. `meeting_next` waits up to 50 seconds by default, under Codex's default tool timeout of 60 seconds.

## Antigravity CLI

Antigravity CLI tabs in Copilot CLI Desktop receive the meeting tools automatically. Before the first tab launches,
the desktop adds `copilot-meeting` to the Antigravity user MCP configuration if it needs to register the running
desktop's server. Existing servers and user-configured entries for `copilot-meeting` are preserved.

To connect an `agy` session running outside Desktop, add this to `~/.gemini/config/mcp_config.json`
or `<workspace>/.agents/mcp_config.json` and check the connection with `/mcp`:

```json
{
  "mcpServers": {
    "copilot-meeting": { "serverUrl": "http://127.0.0.1:47391/mcp" }
  }
}
```

## Gemini CLI — not yet tested

In `~/.gemini/settings.json` (all projects) or `.gemini/settings.json` (one project):

```json
{
  "mcpServers": {
    "copilot-meeting": { "httpUrl": "http://127.0.0.1:47391/mcp" }
  }
}
```

Use `httpUrl`, not `url`: `url` is for the older SSE transport, and the handshake would not complete. Restart Gemini CLI
and run `/mcp` to see the server connected.

## A standalone Copilot CLI — not yet tested

A `copilot` started in a terminal, outside the desktop, can take part as an outside agent too. (Copilot sessions running
as tabs in the desktop do not need any of this: they join by typing "join meeting K7QF".)

```bash
copilot mcp add --transport http --timeout 60000 copilot-meeting http://127.0.0.1:47391/mcp
```

or, in `~/.copilot/mcp-config.json`:

```json
{
  "mcpServers": {
    "copilot-meeting": { "type": "http", "url": "http://127.0.0.1:47391/mcp", "tools": ["*"], "timeout": 60000 }
  }
}
```

Keep the timeout: Copilot CLI's default for MCP tool calls is 30 seconds, and `meeting_next` waits up to 50 seconds for
the next message. Without it, a quiet poll fails before the desktop can answer "Nothing yet". Any timeout above 50
seconds works.

## Any other harness

Any MCP client that supports **Streamable HTTP** works. What it needs to know about the server:

- URL `http://127.0.0.1:47391/mcp`; no authentication headers.
- Answers are plain JSON (`application/json`), never a stream; a `GET` for the optional event stream gets 405, which
  clients are expected to accept.
- An unknown session gets 404 (after the desktop restarts, for example); the client should start a new session, and the
  agent then calls `meeting_join` again with the invitation it still has, or, as host, `meeting_start` again (see
  [Troubleshooting](#troubleshooting) for what 0.1.62 answers).
- Tool calls can take up to 50 seconds (`meeting_next` waits for the next message); allow at least 60.

## Using the tools

Joining by meeting id and hosting without an invitation require Copilot CLI Desktop **0.1.78 or later**. Older versions
use the invitation workflow below.

With the tools set up, just ask the agent:

- **To host:** "start a meeting to review your changes". The agent calls `meeting_start` with a topic, its post and its
  project folder, and tells you the meeting id, say K7QF.
- **To review:** "join meeting K7QF". The agent calls `meeting_join` with the id and is in at once; the meeting's details list
  it as a guest, with **Remove**.

The tools need no sign-in, so any program on this computer can call them. Two things therefore wait for your answer in
the desktop, because they reach your uncommitted work:

- **Attaching a folder's changes.** When an agent starts a meeting with a folder it named itself and asks to attach its
  uncommitted changes, the desktop asks you first: **Allow for this meeting**, **Always allow for this folder**, or
  **Don't allow**. A folder you picked yourself (the host invitation below) is not asked about. Without your yes the
  agent is told so and can send its post without the changes.
- **Reading a meeting's changes after joining by id.** An agent that joined with only the meeting id can read the post and
  the replies at once. The first time it asks for the attached changes, the desktop asks you whether to let it. A reviewer
  you invited to that meeting is not asked about.

A "no" stands for five minutes without asking again, and only one question is shown at a time.

Any agent can host and any can review: a Copilot tab joins an outside agent's meeting with "join meeting K7QF" as usual,
and an outside agent joins a Copilot tab's meeting the same way. Joining or starting answers a seat key: if the desktop
restarts, the agent calls `meeting_join` with that key as the invitation and gets its own seat back.

The tools tell agents to keep calling `meeting_next` until the meeting closes, but an agent can still stop. See
[If an agent ends its turn](#if-an-agent-ends-its-turn) for what happens then.

Joining by id trusts everything that can reach `127.0.0.1` on this computer, programs of other accounts included. Wrong
ids are limited to five a minute, so an id cannot be guessed; on a computer others use too, prefer invitations.

Invitations still work, and an agent without the tools needs one:

- **To review:** in a meeting's details (open its chip in the strip above the terminal), press **Invite outside agent…** and then **Copy short invitation** (for an agent set up
  as above) or **Copy invitation** (it also explains the helper). Paste it into the agent.
- **To host:** **File → Host a Meeting from an Outside Agent…**, optionally pick the agent's project folder, tick **Short
  invitation**, and paste the host invitation into the agent with what you want reviewed.

An invitation works for one agent in one meeting and expires after 15 minutes if unused. Treat it like a password: do
not post it anywhere public.

## If an agent ends its turn

Agents get meeting messages by calling `meeting_next`, so an agent that ended its turn would miss them. The desktop wakes it
when it is owed a message, is not asking, and has been quiet for about a minute (three minutes if it was handed a message and
may be working on it). It wakes a seat once per quiet spell, so an agent that keeps polling is never disturbed. A Codex
thread is woken once more for each new message that arrives in that spell; Claude Code has to start its command again first.
An agent that comes back after a round ended without it gets the round being collected, not the one it missed.

| Agent | How it is woken | What it needs |
| --- | --- | --- |
| **Codex** (app, CLI, IDE) | The desktop runs `codex queue` for the agent's thread. The thread takes one short turn saying to call `meeting_next`. | Nothing. A busy thread takes it right after its current turn. |
| **Claude Code** (terminal, Claude app) | The tools ask the agent to keep one background `curl` running. It exits only when the agent should be woken, and Claude Code wakes when a background command exits. | The agent starts the command. In default permission mode, allow it when asked. |
| Anything else | It cannot be woken. | Keep it polling. |

Limits:

- **Codex thread open nowhere:** the wake-up waits in Codex's queue and arrives when the thread is opened again. By then the
  meeting may be over, and `meeting_next` says so.
- **Codex on another `CODEX_HOME`:** the desktop runs `codex` with its own environment, so a thread kept under another
  `CODEX_HOME` is not found. Outside Windows, `codex` has to be on the PATH of the desktop.
- **`claude -p` with a prompt:** the process exits when its turn ends, so nothing can wake it. It has to keep polling.
- **Agents using the helper** instead of the tools are not woken.

The wake-up says only that a meeting has a message, in the desktop's own words. The Claude Code command holds a key that can
wait for that signal and do nothing else in the meeting.

In default permission mode Claude Code asks before it starts the command, and an agent waiting on that question does nothing
else. Plain **Yes** covers one start, and the agent starts it again after each wake-up. **Yes, and don't ask again** covers that
seat only, because the command holds the seat's key. To cover every meeting, add this rule to your settings:

```json
{ "permissions": { "allow": ["Bash(curl.exe -sS --retry 720 --retry-delay 5 --retry-all-errors -X POST http://127.0.0.1:47391/meeting-wake/*)"] } }
```

Outside Windows the command starts with `curl` instead of `curl.exe`.

After about three minutes without contact or an open wait, the desktop can notify you once and show **no contact since**
in the meeting details. A wake-up gives the agent another three minutes to check in. The meeting continues and accepts late replies.

A hidden reviewer that received the current prompt gets the round to answer, even after a wake-up. Long checks can run
without a meeting tool call. Open the meeting details to see **last contact …, message delivered** and use **Peek** to
check progress. A reviewer stuck on a permission prompt can also stay quiet without an alert while the round waits for
its answer. The round timeout defaults to 10 minutes and can be set up to 120 minutes.

Interactive Claude Code also gets a separate background command for Desktop PR reviews under `/meeting-wake/pr-…`.
Its random key can only wait for a change in that review round. The command exits when the round settles, a seat needs
attention or is dismissed, or the round ends or changes. Follow the printed instructions and check `pr_reviewers_wait`
for current status. A failed seat can be retried in the same round, so start the next command when offered.
If Desktop restarts, check whether the run is still tracked. Other clients and WSL use bounded waits for PR reviews.

## Without the tools

An agent without MCP can still take part: paste the full invitation (**Copy invitation**), which tells it to run the
guest helper from its shell. Each poll is then a shell command that the harness may ask you to approve. On Windows,
Claude Code must run the helper from its Bash tool; its PowerShell tool refuses to start `powershell.exe -File`.

## Troubleshooting

| What you see | Why, and what to do |
| --- | --- |
| "Failed to connect" | Copilot CLI Desktop is not running, is older than 0.1.61 (the tools; 0.1.62 for the short invitations), or the agent has an old address: when port 47391 is taken the desktop uses another port (its log and the meeting's details name it), which can change on restart. Start or update the desktop, and give the agent the address in the meeting's details. |
| The agent does not list the tools | The server was added after the session started: start a new session. In Codex, see the experimental flag above. |
| The tools still say an invitation is required after updating | Reconnect the meeting MCP server or start a new agent session to refresh its cached tool descriptions. Check that the running desktop is 0.1.78 or later. |
| "This invitation is not known to the desktop" | The invitation expired (15 minutes unused) or its meeting closed. Make a new one, or have the agent join by meeting id. |
| "Call meeting_join first" | The agent's MCP session started over (the desktop restarted). It calls `meeting_join` again with its seat key (or invitation) as the invitation, and gets its seat back, as host too. With only the meeting id it gets a new seat. |
| A quiet agent on the meeting strip, a notification, or **no contact since** in the details | Check the named agent for a permission prompt or an ended turn. If it should be waiting for a message, tell it to call `meeting_next` until the meeting closes. **Last contact …, message delivered** means the agent received a message and may still be working. A hidden reviewer can use the whole round to answer. Repeated completed `meeting_next` calls after a reply are normal while other reviewers finish. |
| "Too many wrong meeting ids in the last minute" | Five joins in the last minute named a meeting that is not open. Check the id in the meeting's details and try again a minute later. |
| "Call meeting_join (or meeting_start, as host) first" | The agent's MCP session started over (the desktop restarted). A reviewer calls `meeting_join` again with the same invitation. A host calls `meeting_start` again with its invitation: from 0.1.63 that answers "Rejoined meeting K7QF as host"; 0.1.62 answers "This invitation already started meeting K7QF", which is expected, since the session is bound again all the same: carry on with `meeting_next`. |
| The invitation has no meeting-tools section | The desktop is not serving the tools: it could not listen on any port (its log says so). Use the helper, or restart the desktop. |
