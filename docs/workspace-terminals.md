# Workspace terminals

Use **New tab** in the session toolbar or **+** in the right panel to choose Browser, Git, Local terminal,
WSL terminal (Windows), or SSH. Terminal tabs use MyTerminal's search, filtering, colorization,
font zoom, context-menu paste, and focus handling. **Add to prompt** quotes a selection or
recent output. In a WSL workspace, use [the terminal’s own window](#add-terminal-output-to-a-wsl-prompt).

Local terminals open PowerShell on Windows or the configured shell on macOS/Linux in the owning session’s working folder or worktree. Workspace shells default to the project folder. Splits and reconnects reuse the tab’s starting folder.
In a Windows project, WSL opens the default distribution or the distribution you enter. In a
[WSL workspace](../README.md#wsl-workspaces), **WSL terminal** opens the selected Linux folder in that
workspace’s distribution. Splits and restarts use the same folder and distribution. That terminal starts with
`PATH=~/.local/bin:/usr/local/bin:/usr/bin:/bin` and runs your shell as an interactive shell that is not a login
shell, so `.bashrc` or `.zshrc` can extend the path. Agent CLIs in that workspace read neither file. Link tools such
as nvm's Node.js into `~/.local/bin` for them. **SSH** offers saved MyTerminal connections
with password/private-key authentication and optional jump hosts. Credentials use the OS credential store;
the renderer receives presence flags, not saved passwords. New or changed host fingerprints require verification.
The **OpenSSH (native)** form remains available for existing config aliases and native authentication prompts.
WSL and native OpenSSH must be installed to use those options.

In a WSL workspace, Linux remains the default. For host commands, choose **Windows PowerShell**.
The launcher shows your Windows home folder. Desktop uses that folder for the Windows shell, its splits
and reconnects, even if the Linux distribution or worktree is unavailable. Your agent, Git operations and
other panes keep their original environments. The Linux agent has no access to the Windows shell or its splits.
The environment above each pane stays visible when you rename a tab or move it to a separate window.

Standalone WSL terminals offer the installed distributions as suggestions, with manual entry still available.
Choosing the default distribution uses the current Windows default each time you connect. Saved SSH connections
reuse MyTerminal's searchable, collapsible groups and right-click Edit, Save a copy and Delete actions.
The connection toolbar exports connections without credentials; Settings & backup provides the full backup.
In the SSH dialog, **Connect** opens a temporary connection without saving it. Its credentials stay in memory
for reconnect and split panes, and are discarded when the tab closes or the app quits. Right-click its tab and
choose **Save connection** to retain it. Temporary tabs are not restored after restart.

Drag side-panel tabs to reorder them. Right-click a tab to rename it or choose a color; these choices persist
with saved tabs. The broadcast button sends terminal typing/paste to all connected parent terminal tabs in
the same session (or the workspace when typing into a shared tab), using MyTerminal's broadcast routing. Browser/Git tabs, disconnected terminals and split
panes are excluded. In a WSL workspace, broadcast typing in PowerShell goes only to Windows shells.
Typing in WSL or SSH stays within the WSL and SSH group. **Broadcast ON** stays visible while enabled. Hiding the panel, switching sessions or projects, or
restarting the app turns it off. CLI writes addressed to a terminal ID remain individual writes.

New tabs belong to the main session on screen. A side chat keeps its parent’s panel. Tabs from older versions and tabs opened without a session belong to the workspace. They appear alongside each session’s tabs. Use **Move to workspace** on a selected session tab to keep it when the session closes. Each session remembers its selected tab and whether the panel is visible. Panel width and browser sign-in settings apply across sessions.

Switching tabs, sessions or projects or hiding the panel preserves their processes. Closing a tab
terminates its PTY; quitting stops all terminals. Saved tabs return disconnected after restart—**Connect** starts
a fresh shell. **Reconnect** after an exit starts a new process, not a resumed shell. Up to 32 terminal runtimes
can exist at once, including split panes. Managed SSH uses MyTerminal's bounded reconnect countdown even while
its tab/panel is hidden or another project is active. This includes SSH split panes. The five-attempt policy resets after a successful connection;
Cancel or closing the tab stops a pending retry. Native shells reconnect explicitly. Terminal bells use MyTerminal's five-second notification cooldown while the app is unfocused, including hidden tabs and other projects. Split panes close with their parent and are not restored on restart.

## Add terminal output to a WSL prompt

1. In your WSL session, open a **WSL terminal**, **Windows PowerShell** or **SSH** tab. Choose
   **Open in new window**. The tab must belong to just one running session in this workspace.
   Shared tabs and docked terminals have **Add to prompt** disabled in WSL.
2. Select text in one pane, then choose **Add to prompt**. With no selection, Desktop takes up to
   the last 80 rows of the main pane. If both panes have a selection, clear one first.
3. Read the full quote, including the source and pane. Check for private data and instructions
   embedded in the output, especially from remote hosts. Concealed terminal text can appear here.
   Some CLIs display only a paste summary once the text reaches the prompt.
4. Choose **Continue…** and check the session and workspace in the confirmation. **Cancel** is the
   default. **Add to prompt** brings the owning session forward and pastes once. Desktop never
   presses Enter. You decide whether to edit, discard or send the draft.

Switching to another session does not redirect the paste. A restart can keep the same title and
terminal, but you must review and confirm again for the new process. Closing the owning session
closes its terminal window. If the CLI has no conversation ID yet, Desktop warns you to check
the conversation yourself. A change in the observed recipient cancels the request.

The prompt must be idle and empty with bracketed paste enabled. Close menus, finish any pending
approval and wait at least two seconds after typing before trying again. Desktop displays control
and invisible formatting characters as codes, preserves line breaks and tabs, and refuses likely
secrets. That check can miss secrets. Select less text if the excerpt exceeds 11,000 characters
or the formatted quote exceeds 12,000. Quoting text gives the agent no additional terminal access.

### Checking the destination and the draft

After building on Windows, run `node scripts/wsl-terminal-prompt-check.mjs Ubuntu copilot`.
Substitute the installed distribution and one of `copilot`, `claude`, `codex` or `antigravity`.
The check needs native Linux Node.js, Git and the selected CLI. It opens two real Desktop
sessions with a disposable Linux home. It checks both panes, Cancel, the exact bracketed paste
and absence of Enter, then restarts and closes the owner while the other session stays open.
All four CLIs use a loopback test provider. Antigravity uses its
[custom Gemini endpoint](https://antigravity.google/docs/install/?tab=cli) in the disposable home.
The check completes the initial theme picker with optional data sharing off, then closes that
setup session before starting the two sessions under test. Pass `--expect-login` separately
to check that a sign-in menu without a configured provider refuses a paste.

At `128377cd`, WSL terminals were disabled both docked and in their own window. To repeat that
investigation, copy this check beside that build’s other scripts and pass `--baseline`. It
checks that terminal requests fail, then tests a named destination separately through the
shared confirmation and paste code. On Ubuntu, Copilot 1.0.129, Claude Code 2.1.358,
Codex 0.180.0 and Antigravity 1.6.6 each collapsed an 80-line paste into a summary.
A restart kept the same tab and title but changed the CLI process. The preview therefore
shows the entire quote and a replacement process needs a new confirmation.

Check the prompt after clearing a paste. In Antigravity 1.6.6, Ctrl+C left the pasted text
in place. Backspace removed a paste summary in one step.

## Updates and recovery

During a [Desktop update](../README.md#desktop-updates), Desktop lists the panes it would close
across workspaces, including shared, hidden and detached tabs and splits. Save input and finish jobs
before you confirm. **Cancel** leaves all panes running. New terminal input, a changed owner or a
reconnected pane invalidates the confirmation. Review the panes and try again.

On Windows, **Stop terminals and update** can interrupt PowerShell commands because Desktop cannot
check whether PowerShell is idle. Programs started from a shell, including detached Linux processes,
may keep running. Desktop never shuts down the distribution.

For a workspace or standalone WSL terminal, Desktop checks for an empty Bash prompt and verifies
the same shell, foreground terminal and absence of jobs inside the running distribution before
asking and again before closing. A running command, stopped or background job, unfinished line,
unsupported shell, missing prompt hook or failed check blocks the whole attempt. Wait for a clean
prompt and retry. If Desktop still cannot verify a pane, close it yourself when safe. Close SSH
connections manually and wait for pending connections to finish.

After an update or a later installation failure, use **Connect** on a saved disconnected tab.
This starts a new process. Split layouts, unsent input, shell state and unsaved command history
are lost when a pane closes. Restore a missing Linux worktree at its original path before reconnecting.

On Linux, Desktop uses a temporary Bash prompt hook for `/bin/bash` or `/usr/bin/bash` if the environment
doesn't already set `PROMPT_COMMAND`. It leaves startup files untouched. If a startup file replaces the hook,
Readline has bracketed paste disabled, or Desktop cannot check the shell and its jobs, the terminal stays open
and blocks installation. Finish any work and close that terminal manually when you're ready.

## Terminal tools

The terminal toolbar includes **Snippets**, **Split pane**, **Start/stop logging**, **Export terminal output**,
and **Settings & backup**. Settings and snippets are project-scoped. Logging runs in the main process, including
while the panel is hidden, and stops when the process exits. The default log folder is inside that project's
MyTerminal data folder. Settings can change the folder, font, scrollback, highlighting and OSC52 clipboard opt-in.
Backup/import reuses MyTerminal's format and merge behavior; exports exclude credentials unless explicitly chosen.
Removing a workspace deletes its saved terminal connections/preferences and default logs after closing their streams.
Logs written to a custom folder outside the app's project data directory are kept. Log cleanup uses
MyTerminal's original ANSI utility, including OSC and character-set sequences.

Hidden terminals continue processing output through MyTerminal's terminal component, including scrollback,
filters, working-directory detection and opt-in OSC52. The CLI's bounded replay buffer does not limit a mounted
terminal's scrollback. Reconnect preserves terminal history, view settings and unsaved remote-file edits.
Copy/paste uses the native clipboard bridge, and terminal web links use the app's external-link handler.
Ctrl+T/Ctrl+W inside terminal panes remain terminal input instead of opening or closing panel tabs.

Managed SSH tabs also include **SFTP** with uploads/downloads, favorites and remote text editing, and
**Port forwarding** for local, remote and SOCKS5 tunnels. Forwarding listeners bind to loopback. Closing the
terminal stops its transfers and tunnels. These controls are unavailable on native OpenSSH tabs.

The implementation reuses MyTerminal's `TerminalTab.jsx`, terminal utilities, and local process manager
from revision `3de4e4a`, plus its SSH/tunnel managers, service handlers, dialogs and project-specific store instances.
The imported source, original tests, history notes and explicit adapter patch are
tracked in [vendor/myterminal](../vendor/myterminal/UPSTREAM.md).

## Native WSL workspaces

A CLI in a WSL workspace can use the WSL terminals and splits of its own session, in its own distribution:

| CLI | Terminal access |
| --- | --- |
| Copilot | Any launch except read-only |
| Codex | Desktop **Allow all**, or **Allow terminal** in the session header, which asks for confirmation. Excludes a read-only sandbox. |
| Claude Code | Desktop **Allow all** only |
| Antigravity | Desktop **Allow all** only |

Remote sessions, side chats and reviewers never get access. Shared workspace terminals, other sessions’ panes, other
distributions, SSH connections and Windows shells are always excluded. Terminal input runs outside the CLI’s sandbox and
approval prompts. **Revoke terminal**, a restart or a disconnection ends the Codex grant, but does not stop commands already
sent. Using `/clear`, `/resume` or `/permissions` in Codex does not revoke it unless Desktop sees the conversation
change. The Linux account is the trust boundary: another program of the same Linux user is not kept out by
the socket’s file permissions, only by the process check.

Codex uses its `session_terminal` tool, because its shell sandbox blocks the shell helper. Claude Code and Antigravity
do not load the guide by themselves: ask them to read `$COPILOT_DESKTOP_TERMINAL_GUIDE`. Claude Code’s `/sandbox` and
Antigravity’s `--sandbox` are not supported. Browser access is described in
[Browser: native WSL workspaces](browser-debug.md#native-wsl-workspaces).

Open a **WSL terminal** in an eligible session. Try asking “Run `ls -A` in my
session terminal and read back the result.” If more than one pane is open, name the tab and say
whether to use the main pane or its split. The helper lists eligible panes without reporting focus.

Select **WSL · distribution** in the session header to check helper availability and what a restricted
session needs. If the helpers are disconnected, restart the session. If the terminal itself is disconnected, click **Connect** on its tab. After
an exit or error, click **Reconnect**. A shared workspace terminal (including one moved out of the
session), another session’s pane, an SSH connection or a Windows shell is outside this helper’s scope.

Copilot, Claude Code and Antigravity call the helper from their Linux shell tool. The command runs in the chosen
Desktop pane. The pane itself needs no helper or Windows token. The following example applies only to sessions in
a native WSL workspace. Substitute the intended pane ID from `list` and the cursor from the pre-send `read`.

```sh
cat "$COPILOT_DESKTOP_TERMINAL_GUIDE"
sh "$COPILOT_DESKTOP_TERMINAL_HELPER" list
sh "$COPILOT_DESKTOP_TERMINAL_HELPER" read TERMINAL_ID
# Continue only at a clear, idle shell prompt in the requested running pane.
sh "$COPILOT_DESKTOP_TERMINAL_HELPER" send-line TERMINAL_ID <<'COMMAND'
ls -A
COMMAND
sh "$COPILOT_DESKTOP_TERMINAL_HELPER" read TERMINAL_ID CURSOR
```

`send-line` accepts a single nonblank UTF-8 line of up to 63,999 bytes without control characters
and adds one Enter. The quoted delimiter keeps expansion in the target shell. Input goes directly
to the running program. Stop if the target is unclear, busy, or waiting for credentials or confirmation.

A write receipt confirms delivery. Read again for completion. If the generation changes, the cursor
is invalid or output has been dropped (`start` exceeds the cursor), inspect the pane again without
a cursor. Never automatically resend a command after a timeout or reconnect.

For raw input, `request` still accepts an absolute path to a private JSON file on Linux storage,
for example `{"action":"write","id":"TERMINAL_ID","text":"pwd\r"}`. Here `\r` sends Enter.
Use `interrupt TERMINAL_ID` for Ctrl+C. The helper cannot create, reconnect, broadcast to or close terminals.
The commands below for managing other kinds of terminal apply to local projects.

## CLI and shell access

### Windows Codex, including General workspaces

Ask Codex to use the `session_terminal` tool to list panes. Desktop starts the tool with each eligible
Windows Codex process. It works even when sandboxed PowerShell reports **Access denied** on the shell
helper or its guide. The protected session files stay private.

Choose **Allow terminal** for this session’s **Local terminal** tabs and splits. An empty list means
there are no eligible panes. This grant excludes WSL, SSH and shared tabs. For a WSL pane, use a session
in a [native WSL workspace](#native-wsl-workspaces) of that distribution. Windows Codex can also use WSL panes
when launched with Desktop **Allow all**, which grants much broader permissions. Changing Codex
`/permissions` alone does not change Desktop’s grant.

To review before running, ask Codex to read the intended pane and paste the command without Enter.
The tool sends exactly the requested text. A carriage return or newline can execute it.

**Shell only** means Desktop could not configure the tool. Check the app log and Codex MCP support,
then restart the session. If the tool is missing at runtime, check the Codex MCP startup messages.
The shell helper remains available where PowerShell has access to the protected files and loopback.

### Shell helper

New/resumed Copilot sessions receive terminal instructions and `COPILOT_DESKTOP_TERMINAL_HELPER`.
The helper works without any Browser tab. On Windows:

```powershell
& $env:COPILOT_DESKTOP_TERMINAL_HELPER list
& $env:COPILOT_DESKTOP_TERMINAL_HELPER read TERMINAL_ID
& $env:COPILOT_DESKTOP_TERMINAL_HELPER request C:\path\request.json
```

On macOS/Linux, or inside an app-created WSL terminal:

```sh
sh "$COPILOT_DESKTOP_TERMINAL_HELPER" list
sh "$COPILOT_DESKTOP_TERMINAL_HELPER" read TERMINAL_ID
sh "$COPILOT_DESKTOP_TERMINAL_HELPER" request /path/request.json
```

In a Windows project, standalone WSL terminals use a small wrapper around Windows PowerShell to reach the Windows listener
under both NAT and mirrored networking. Local and standalone WSL terminal shells receive the helper automatically.
A local project's CLI can read and write its SSH terminal by ID. Remote SSH shells do not receive the local helper.
The same commands are available through `copilot-desktop terminal` when that executable is on PATH.

Example request files:

```json
{"action":"create","kind":"local"}
```

```json
{"action":"create","kind":"ssh","config":{"host":"my-server","username":"alice","port":22}}
```

```json
{"action":"write","id":"TERMINAL_ID","text":"pwd\r"}
```

Other actions: `list`, `read` (optional `cursor` and `generation`), `interrupt`, `close`, `start`, `restart`,
`split` and `unsplit` (parent terminal ID). `list` includes split channel IDs with their `parentId`.
Terminal IDs are explicit: selecting another visible tab never redirects input. An eligible live Copilot CLI session can
use its own terminals in the background and shared workspace terminals while active. Eligible Codex sessions receive
`COPILOT_DESKTOP_TERMINAL_HELPER` and `COPILOT_DESKTOP_TERMINAL_GUIDE` at launch. Desktop **Allow all** enables
full terminal access at launch for eligible Codex, Claude Code and Antigravity sessions. Claude Code and Antigravity
receive the helper only in that mode.

For other eligible Codex sessions in a local project, open a **Local terminal** in the session, choose **Allow terminal** in the session
header and confirm. Codex can list, read, write to and interrupt its own local terminals and their splits. This excludes
shared workspace terminals, other sessions, WSL and SSH tabs. Input can run commands outside Codex's sandbox and
approval prompts. Choose **Revoke terminal** to stop further access. Commands already sent can keep running.
The grant ends with the CLI process. Changing conversations in that process or using Codex `/permissions` does
not change the grant. The helper also needs permission to reach 127.0.0.1.

Restart an eligible session launched without the helper, including after updating Desktop. For a read-only launch,
start a new local session with a writable sandbox. Remote sessions, side chats and reviewers are ineligible.

The browser and terminal routes check their permissions independently. A shell helper can access terminals belonging to its
owner. Workspace shell helpers run while their project is active. An input request already accepted before switching may continue
executing; switching does not kill background work.

Read responses contain raw terminal output, `cursor`, `start`, process `generation`, and shell status. Retained
output is bounded to 512 Ki characters. If `start` exceeds the requested cursor, older output was discarded.
Send the previous `generation` with incremental reads to reset the cursor after reconnecting. A successful
`write` confirms delivery only; newlines may execute commands, and individual command completion/exit codes
are not inferred. `exitCode` belongs to the shell process. Inspect output before claiming a command succeeded,
and read before retrying a write whose transport failed.
