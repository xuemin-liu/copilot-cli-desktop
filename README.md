# Copilot CLI Desktop

An Electron desktop shell and background CLI for the
[GitHub Copilot CLI](https://github.com/github/copilot-cli) (`copilot`), for Windows, macOS and Linux.
See [Platforms](#platforms) for what differs between them.

> **This is an unofficial, community-built wrapper around the public `copilot`
> CLI.** It is not affiliated with, endorsed by, or supported by GitHub or
> Microsoft. GitHub Copilot is a trademark of GitHub, Inc.

Unlike a CLI with a bundled local web server, `copilot` is a terminal/TUI
program. This app spawns it with [`node-pty`](https://github.com/microsoft/node-pty)
and renders each session's real terminal in the desktop window using
[`xterm.js`](https://xtermjs.org/), streamed over IPC from the sandboxed
renderer's preload bridge — the renderer never gets a raw child-process or pty
handle, only input/output/resize events.

## Features

- **[Conversation Only](#conversation-only)** lets you read your prompts and the assistant's replies above the running CLI's input.
  Switch back to **Full Terminal** for the complete output.
- **[WSL workspaces](#wsl-workspaces)** on Windows open a Linux folder in a local distribution and run sessions,
  terminals, file previews and Git there.
- **Task outcomes** work with every detected Copilot CLI version. They track submitted work locally and accept structured
  reports through the session helper. The Tasks section shows recorded outcomes such as Ready, Blocked or Needs input.
  Only you can select **Mark complete**. **End tracking** leaves the CLI running. You can track an existing conversation manually.
  Reports are optional. Desktop requests one at the final handoff using current shell permissions, so approval may be
  needed. Report files stay in the
  helper folder and are removed by the helper. Automatic tracking excludes side chats, read-only and remote sessions,
  WSL, temporary reviewers and other CLIs. If **Tasks** shows **Check tracking**, expand it for the affected session
  and update the outcome manually. See [task diagnostics](docs/workflow-capabilities.md#task-diagnostics).
- **Review and fix pull requests from chat**. Type __fix-pr__ in one project chat and __review-pr__ in another. Each uses the current branch’s PR, or you can supply its number or URL. The reviewer posts findings, the author pushes fixes and replies, and the reviewer checks the updated commit. Desktop includes both commands and their watcher. [PR workflows](docs/workflow-followups.md#starting-from-chat)
- **Automation → Fix issue with deliver-pr** starts an interactive CLI session in a new worktree for a newly assigned GitHub issue. Pick a local repository project, enter `owner/repo`, choose the assignment trigger and list trusted assigners. Select an available CLI, model and supported reasoning effort, then save in **Preview**. Start a matching preview yourself or choose **Enable Automatic for new events**. Editing returns the rule to Preview.
  - **Resume** keeps pending work and picks up eligible assignments made during a pause. **Automatic** can start them once both project and global pauses are lifted. Enabling a rule, including after **Off**, skips existing assignments. See [pausing assignment rules](docs/workflow-automations.md#pausing-assignment-rules).
  - Desktop must be running with GitHub CLI signed in. Each session starts from the default branch's current commit on GitHub, fetched when needed, so your own checkout can be behind or have unsaved work. Its `origin` needs matching fetch and push destinations. Check **Preview history** for a blocked start or the session branch. Review changes to project settings by editing and saving the rule again.
  - **Merge and cleanup.** Starting `deliver-pr` manually or through automation authorizes it to merge that task’s PR after reviews and checks pass, then delete its task branches when safe. This applies to new starts from existing rules and pending previews, even if the rule previously required separate approval. Running sessions keep their original instructions. Local branches still checked out in a worktree are kept.
  - The session uses the same permission limits as project schedules. It can edit files, test, push a task branch and open a PR. Check **Needs you** for approval requests. Pausing prevents new launches and leaves existing delivery tabs open. Open **Limits** on a saved rule to change its daily starts (default three per UTC day, or choose Unlimited) and shared project concurrency (default two). Rules have no lifetime start limit.
  - When the CLI returns to idle after working and GitHub confirms the issue is closed, Desktop frees the worker slot. If GitHub confirms completion and the CLI finished work after closure, Desktop can also [close the original tab](docs/workflow-automations.md#when-tabs-close) while keeping its history and worktree.
  - **Investigate** remains the default read-only action. Failed CI checks support investigation only.
- **Automation → New pull request opened** starts one **review-pr** session for each new GitHub pull request by the authors you list, in a local or WSL project. It posts findings and never approves. That is an instruction to the CLI, so answer its permission prompts with care. See [Pull request reviews](docs/workflow-automations.md#pull-request-reviews).
- **[Auto](docs/scheduled-prompts.md#auto)** starts the CLI with the most of its usage limit left. Choose it under **Run** for a new session, or as the CLI of a schedule, issue fix or pull request review. It compares the limits of Copilot, Claude Code, Codex and Antigravity, on this computer or in WSL. Keep the CLI usage display on in Settings.
- **[Project schedules](docs/scheduled-prompts.md#project-schedules)** open a new Copilot, Claude Code, Codex or Antigravity session in a local project once, at intervals or daily. Use **Schedules** in the sidebar to pause, resume or delete schedules and check recent launches. Desktop must be running.
- **Keep going** (the tapping hand in a Copilot session's header) nudges an agent that stops after one item of its task list to
  continue, after a wait you choose, until it reports, says `KEEP-GOING: DONE`, stops making progress, or uses up its
  nudges; typing in the session turns it off. **Scheduled prompts** send a message of yours to the session at a set
  time, once or every N minutes, while Desktop runs and the session is idle. Beyond the grace period (two minutes by
  default), a one-time prompt waits in Needs you and a repeat skips missed times. Adjust quotas and timing under
  **Settings → Advanced schedule limits**. See [keep going](docs/keep-going.md) and [scheduled prompts](docs/scheduled-prompts.md).
- **Needs you** collects approvals, crashed sessions, and paused review meetings across open projects. Open an item
  to reach its session. For a pending Copilot CLI file edit, select
  **[Preview proposed edit](docs/pending-edit-preview.md)** in the session toolbar to inspect verified changes.
  Opening or closing the preview leaves the decision to you in the native terminal.
- **Export and import your setup** from Settings → Migration: move CLI settings,
  instructions, skills, Desktop profiles, and optional project files and usage in
  one ZIP, with conflict previews, workspace mapping, and recovery backups.
  This Windows-to-Windows archive excludes conversation history. See
  [migration and recovery](docs/migration.md).
- **[Transfer a session](#transfer-a-session)** from the Sessions panel. Take editable conversation text
  from Copilot, Claude Code, Codex or Antigravity to a fresh session on another computer or between Windows and WSL.
- **Turn checkpoints** snapshot a Copilot session's Git project when you send a prompt and again when Copilot
  finishes, so the changes of each turn can be told apart. Desktop keeps snapshots outside the repository, in its
  app data or the Linux home for WSL. Ignored untracked files, links, files over 25 MB and submodules are left out, and old
  snapshots are removed by themselves. The Git panel's **Turns** tab lists each prompt with the files changed
  during that turn and their diffs. Turn it off in Settings → Turn checkpoints to delete snapshots.
  [WSL cleanup](docs/git-panel.md#turns) may need access to a previous Linux account.
  See [Turns in the Git panel](docs/git-panel.md#turns).
- **Monthly token usage** in Settings counts local request tokens and saves collected
  totals in the app-data directory, independently of session history and software updates.
  Updates and quit commit collected usage with a bounded wait; verified backups and
  export/restore help recover saved records. See [usage coverage and recovery](docs/usage-ledger.md).
- Resolves the `copilot` binary (PATH, legacy GitHub CLI-managed location,
  then a compatible `gh copilot --` installation), and shows a recovery dashboard with install/retry actions
  and a copyable diagnostic summary when it cannot be found.
- **Fan out** (⫶ in the sidebar): start the same task in two to five fresh sessions, each in
  its own Git worktree, one after another. The task is pasted into each prompt box and
  nothing is sent until you press Enter in each session; the sessions share a label in the
  sidebar. Compare them in the Git panel using the worktree list for local projects or
  the repository switcher for [WSL workspaces](#wsl-workspaces).
- A standard collapsible AI-tool sidebar with workspace/session search,
  grouped or flat session views, manual/last-activity ordering, named recent
  workspace profiles, manual session naming, attachment-aware session
  creation, and restored session tabs.
- **Other CLIs in a tab**: the new-session dialog's **Run** list starts Claude Code, Codex CLI, or Antigravity CLI
  in the project folder. See [other CLIs in session tabs](#other-clis-in-session-tabs).
- The **Fork into side chat** button (overlapping speech bubbles in the session header) keeps a main conversation on the left and an independent,
  resizable conversation on the right. Side chats use read/search-only model tools,
  including after restart, and can be closed without stopping the main session.
  Antigravity offers [Fork into new tab](#fork-an-antigravity-conversation) with normal workspace permissions.
- **Review meetings** let other sessions, in any project and with any model, review one session's plan or uncommitted
  changes. Say "start a meeting to review your plan" in one session and "join meeting <id>" in the others; the desktop
  passes the rounds between them until every reviewer agrees. An agent outside the desktop, such as Claude Code or Codex CLI,
  can review or host too: tell one "join meeting K7QF" or "start a meeting". See [Review meetings](#review-meetings).
- **Debug browser** opens your web app beside the terminal, with native Chromium
  DevTools and Local Overrides. Console and network activity are also available
  through `copilot-desktop browser` commands, without an MCP server. Automated testing is available immediately and
  lets the assistant run user-described web-app workflows and check expected results,
  with step reports and screenshots.
- **Session tools** share the optional right panel. Switching sessions restores its Browser, Git and terminal tabs. Existing workspace tabs remain shared. Choose **New tab → Local terminal,
  WSL terminal (Windows), or SSH**. Open several terminals, close them individually, or hide the panel while they keep
  running. Local shells start in the session’s working folder or worktree. WSL shells start in the project folder. MyTerminal's saved SSH connections support jump hosts,
  SFTP and remote editing, and local/remote/SOCKS forwarding; native OpenSSH remains available for config aliases.
  Terminal tabs also reuse MyTerminal's snippets, split panes, settings, backup/import and disk logging. The current Copilot
  session and shells in host workspaces can list terminals, read output, and send input through the project terminal helper.
  In eligible Codex sessions, choose **Allow terminal** in the session header to grant access to its local terminals
  outside Codex’s sandbox. Use **Revoke terminal** to stop access. Codex `/permissions` is separate.
  In a WSL workspace, open a session’s terminal in its own window to [add output to that session’s prompt](docs/workspace-terminals.md#add-terminal-output-to-a-wsl-prompt).
  Review the text and confirm the destination. Desktop leaves the draft unsent.
- **File tabs**: click a file path printed in a session and the file opens in a tab in the right panel, at the line the
  path points to (`src/app.ts:42:7`). Markdown is shown rendered, with a **Source** switch; code and text get line
  numbers, colors and **Find** (Ctrl+F); PDFs are shown page by page, with text you can select and find, and zoom;
  Word documents (.docx) are shown with their headings, lists, tables and pictures; CSV files and Excel workbooks (.xlsx)
  are shown as tables, one tab for each sheet, with the values Excel saved; Jupyter notebooks are shown rendered, with
  their saved text and picture outputs; pictures are shown; other files get a card with **Reveal in folder**. The tab
  follows the file as the agent edits it.
  Choose **Copy file** to paste a local workspace or worktree file into a compatible app on Windows, macOS or Linux.
  The clipboard points to the original file. Leave it in place and unchanged until you paste. Read-only files work.
  Links below the workspace root and files outside the workspace are excluded. **Copy path** copies the path as text.
  On Windows, **Copy file** also works for WSL workspace and worktree files up to 50 MiB. Desktop checks that
  Windows can read the same file and puts a direct `\\wsl.localhost` reference on the clipboard. No temporary copy
  is made. The full Windows path must use Windows-compatible names and fit in 259 characters. The receiving app
  must accept network paths. Keep the distribution installed until you paste. Pasting may start a stopped
  distribution. **Copy path** still copies the Linux path as text.
  In a docked text or code tab, including Markdown **Source**, select text and choose **Quote in prompt**.
  Confirm that the current CLI prompt is idle. Desktop appends the relative path, line range and selection to
  your draft without sending it. It requires the same workspace or worktree, a known cursor position and
  bracketed paste. Native Copilot needs a completed turn to establish idle. In WSL, Copilot needs a conversation
  ID and an idle prompt. Other CLIs need a recognized idle screen. Check the recipient in the confirmation dialog.
  Select again after switching sessions or refreshing the file. Desktop refuses oversized quotes and suspected
  secrets. Check the draft for sensitive text before sending. Ctrl+click (Cmd+click on macOS) on a path shows it in the file manager
  instead, as does a click on a folder. Only files in the workspace folder or one of its worktrees are opened, and
  nothing in a file can run or reach the network. The Git panel's diff has **Open file**.
- **[Desktop control](docs/desktop-control.md)** is off by default. On Windows, native and WSL Copilot sessions
  take turns using approved apps on your screen. Window captures mask other windows, even another copy of the same app.
  Bring a covered window forward and capture again. Ctrl+Alt+Shift+X stops control anywhere.
  On native Linux you can start a separate virtual X11 display in each worktree session. Launch test apps through
  that session’s helper so they can run side by side without covering each other. Use test data only. The Linux
  helper cannot recognize password fields. **Stop** closes the apps on that display.
- **Preview GitHub PR** in the session toolbar (Ctrl+Shift+P, or Cmd+Shift+P on macOS) looks for open pull requests
  when you open it. Choose a current-branch match, filter loaded PRs by title or number, or use **Load more**.
  Enter a number such as `42` or `#42` to preview any PR in the displayed repository, including closed or merged PRs.
  A full URL such as `https://github.com/owner/repo/pull/42` and links visible in the terminal also work.
  Use the arrow keys and Enter to select a result. Escape closes the preview and returns focus to the session.
  - Desktop uses the GitHub `origin` of the project root or its verified session worktree. It matches the exact local
    branch name against PRs from that same repository. If the branch was pushed under another name, browse the list.
    For a PR from your fork into an upstream repository, enter its full URL. Changing directories inside the CLI
    does not change the lookup. A project opened at a subfolder without its own Git entry can still use URLs.
  - Sign in with GitHub CLI. In WSL, run `gh auth login` in the session's distribution. WSL previews use that
    distribution's account, including for links. Desktop asks before reading another repository or a URL when the
    workspace repository is unknown. Opening the preview only reads PR details and checks for the latest commit.
  - For your own open PRs (including drafts) with both branches in this project's repository, choose **Start AI Review**.
    Desktop fills in the PR and workspace. Read what the configured [review mode](#manual-pr-review-tiers) will do,
    check the consent box and confirm to start. The default review loop can run code and post reviews on GitHub.
    Follow progress in **Tasks** in the main window.
- **Git panel** (Ctrl+Shift+G) shows the repositories in your project folder beside the
  session: branch, changed files, diffs and history, updated as Copilot works. It can
  add a diff, comments on its lines, or a request for a commit message, to the prompt box. It can stage and
  unstage files, make local commits (a repository's own hooks need your approval first),
  fetch, fast-forward pull and push (never forced, never prompting for credentials), and
  create or switch local branches (a switch is refused while a Copilot session is working
  and is confirmed first), and discard changes (a copy of each tracked file is saved first,
  untracked files go to the Recycle Bin or WSL recovery folder, and you confirm in a native window), and amend the last commit
  (only while it is not on any remote branch). Repositories whose own settings can run programs wait for
  your review before anything is read. A session that runs in a Git worktree shows its branch as a chip,
  and the panel lists that worktree as a repository of its own and follows it. See [the Git panel](docs/git-panel.md).
- Session identity and resume: each fresh tab gets a desktop-generated UUID
  through `--session-id` and a Copilot-visible `--name`, then auto-resumes with
  `--resume <id>` (or `--continue`) when reopened, plus a
  manual "Resume session…" action that opens `copilot --resume`'s own
  interactive picker directly inside the terminal pane.
- Saved tabs start lazily: at launch only the tab on screen (and its side chat) starts, and every other saved tab is
  listed as **Not running**. **Unload** (☾ in a session's actions, **Sleep** (☾) in the
  toolbar of a [Multiple documents](#multiple-documents) window, or File → Unload Active Session) stops a session to
  free its memory but keeps its tab, also as **Not running**. Opening such a tab does not start it; **Resume this
  session** picks the conversation up again. A session taking part in a meeting that is restored at launch starts by itself.
- In **New tab → Sessions**, choose **New collection** to group sessions from any listed workspace or CLI.
  Use **Collections…** on each row to add or remove it. Choose a collection to filter the list, then search
  or narrow it by workspace, CLI or status. **Pin** keeps it at the top of the panel. Removing a member or
  deleting a collection keeps the sessions and their permissions intact. Collections are stored locally.
  Older versions may discard collections when saving the session archive after a downgrade.
- In **Sessions**, choose **Active** in the triage filter to focus on work you want to see now.
  The default **All triage states** also includes **Snoozed** and **Done** across workspaces.
  **Snooze…** for 15 minutes, one hour or tomorrow at 9 AM local time. The row shows the exact
  wake time. It becomes Active then, even after a restart. Choose **Wake now** to bring it back sooner.
  **Mark as done** is reversible with **Mark active**. These actions only change the list. They leave
  processes, tabs, drafts, schedules, history and collections alone, even for unavailable workspaces.
  Live sessions needing attention appear above the filters. **Needs you** and pending approvals stay available.
  Triage is saved locally. Older versions may discard it when they save the session archive.
- **Recent open sessions** (sidebar **⋯** menu or **Ctrl+Tab**, including on macOS) selects the previous session
  across workspaces. Use **Ctrl+Tab**, **Ctrl+Shift+Tab** or the arrow keys to cycle, **Enter** to switch or
  **Esc** to cancel. Previewing a dormant session leaves it asleep.
  Each session keeps its own unsent Chat draft when you switch or close the Chat tab. The list follows changes to the foreground tab,
  including when closing a tab brings another forward. Background output never moves a session up.
  Unvisited tabs come last. Reloading the window resets the order. Popped-out tabs and hidden reviewers are excluded.
  Tool terminals and embedded web pages keep their own keys.
- **Reopen last closed session** in the sidebar **⋯** menu or **File** restores the last CLI conversation you
  closed. Press **Ctrl+Shift+T** (**Cmd+Shift+T** on macOS) again to step back through up to 20 closes across
  workspaces. In **Settings → General**, choose **Shift+J** with the same modifier or turn the shortcut off.
  Use the menu when a terminal, browser or workspace tool has focus. Desktop focuses an already open conversation.
  For WSL, check the distribution and folder, then choose **Resume** to connect. If the original conversation or
  worktree is unavailable, check **Sessions**. Reopening never recreates a worktree or resends a draft.
- **Session history** (◷ in the sidebar, or Ctrl+Shift+H) lists the sessions Copilot has stored, newest first, by their
  first and latest prompt, project, branch and last use, with a search box. Opening one shows its tab when it is open, or
  resumes it in a new tab in its project (or that project's worktree), adding the project when it is not open yet.
- Per-session pty process supervision: crash detection, a restart action, and
  private per-session log capture under the app's user-data directory. Logs
  rotate at 5 MiB; launch directories are limited to 7 days and the latest 20.
- Native session tabs (Ctrl+T new, Ctrl+W close) bound to one pty session
  each. Enter a name in **New session** or leave it blank. A fresh tab starts
  with the project or CLI name. After a useful request finishes, Desktop can
  name the tab once from local chat history, with no extra model call. For
  Copilot, the tab follows Copilot's own name whenever available. For Claude
  Code, it takes the title Claude saved for the chat if there is one, and a typed
  skill such as `/deliver-pr fix the login page` counts as a request. Automatic
  titles never type into the terminal. If Desktop misses a quick turn or
  can't verify the history, it waits for a later turn. Restarting ends the
  attempt. This applies to new interactive sessions on the host and in WSL.
  Automation, schedules, workspace startup tabs and resumed sessions are excluded.
  **Start in** picks where that one
  session runs: the project folder, **A new Git worktree** (its own worktree
  and branch; the dialog previews the name, and the choice starts from the
  project setting), or one of the repository's existing linked worktrees,
  which restarts and restores keep using while it exists. Unticking
  **Use the shared Local Overrides and DevTools settings** gives that session's
  browser its own Local Overrides folder and switch (the default is in
  Settings → Session browser).
  Choose **Rename from chat history** (the wand beside the session name)
  to name the session in up to three words. Desktop looks for the main
  task, including a concrete request that followed some initial exploration.
  In host sessions, Copilot and Claude Code can send redacted excerpts of
  selected requests from across the chat and recent replies to the session's
  model. The model scores possible names in one request, which can use quota.
  Host Codex and Antigravity sessions rank requests offline. All four WSL
  CLIs do this by default. A WSL workspace can also ask Linux Copilot for a
  name. Desktop keeps the local result if the model or its answer is
  unavailable. Ranking can miss a change of direction,
  especially in languages with few training examples. Antigravity reads only
  the first and last available index chunks and history excerpts, so it may
  miss requests in the middle. In WSL the wand needs a running session.
  Only the name and its status come back from Linux.
  Remote sessions, side chats and reviewers don't
  have this button. If a recent command or name change is still being
  confirmed, wait two seconds and try the wand again.
  You can still double-click the sidebar name to edit it.
  For Copilot on the host or in WSL, Desktop can send a new tab name with `/rename` so
  you can find it in Copilot's session list. Desktop waits for an idle session and an empty prompt.
  On the host it can also finish a rename during close. In WSL it keeps a pending manual name for
  the next verified session start. Earlier manual labels stay as they are until you rename them again.
  Sessions have lifecycle badges (starting / running / needs-approval / stopping
  / completed / crashed) and are restored per workspace profile.
- **Right-click a session or workspace** in the sidebar (or press Shift+F10 on it) for its actions.
  **Copy session ID** copies the ID its CLI stores the conversation under, which stays the same when the name changes.
  Paste it (or at least its first 8 characters) into the sidebar search to find the open session again, or give it to an agent that investigates the session.
  Desktop copies the last ID it knows, so after `/resume` or `/new` inside a CLI it can be the earlier one.
  **Show session log** opens Desktop's own log of the session. A workspace offers **Copy path** (the Linux path
  for WSL) and **Reveal in File Explorer**, which for WSL needs a folder whose names Windows can use.
- **Paste screenshots with Ctrl+V** while Copilot's prompt is ready. Text uses
  xterm's normal paste handling; image-only paste invokes Copilot's native Alt+V
  attachment shortcut. Alt+V also reaches Copilot directly. A clipboard containing
  both text and an image pastes the text; use Alt+V to attach its image. In a WSL
  tab the Linux CLI reads the image from the Windows clipboard itself; Antigravity
  asks for `wl-clipboard` in the distribution. Pasting
  adds to the draft without submitting it. Text pastes are limited to 1,000,000
  characters; image storage is handled by the CLI.
- A tray icon: closing the window hides it and keeps sessions running; the
  tray menu can reopen the window, start a new tab, open settings, or quit.
  Toggleable in Settings.
- Native OS notifications on approval-needed, session-completed, and
  session-crashed; clicking one focuses the window and the relevant tab.
- An update center backed by `electron-updater`, pointed at this repository's
  GitHub Releases.
- Optional launch-at-login and an optional global show/hide shortcut
  (Ctrl+Alt+H), both opt-in via Settings.
- Provider settings for GitHub Copilot, OpenAI, Azure OpenAI, and Anthropic,
  including base URL, model, and offline mode. A secure credential vault
  (Electron `safeStorage`: Windows DPAPI, the macOS Keychain, or a Linux keyring) protects
  `COPILOT_PROVIDER_API_KEY`, the legacy `COPILOT_PROVIDER_BASE_URL`, and the
  supported GitHub token overrides `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, and
  `GITHUB_TOKEN`. If protected storage is unavailable, saving is refused
  instead of silently falling back to plaintext.
- Per-workspace Copilot launch profiles for model, reasoning effort, context
  tier, custom agent, interactive/plan/autopilot/plan-then-autopilot mode,
  AI-credit and continuation limits, worktrees, screen readers, remote control,
  and session-export privacy. The desktop creates a new worktree before launching
  Copilot in it. **Settings → General → Worktree timeout (minutes)** controls the
  checkout time limit (default: 10 minutes). A fresh worktree
  session lets the CLI choose its session id. The desktop names the worktree and its branch
  (`desktop-<session title>-<6 hex>`), finds the session that runs in that
  worktree in the session store within about a minute, then monitors and
  resumes it as usual.
  **Settings → General → When a worktree session closes** defaults to removing the
  worktree when nothing is lost. **Ask every time** and **Keep the worktree** are
  the other choices. Desktop leaves existing checkouts and those used by another tab alone.
  For local projects, Desktop deletes the generated branch only if another branch contains
  its commits and sends changed worktrees to the Recycle Bin only after confirmation.
  Desktop keeps a worktree if it detects an unfinished Git operation or cannot verify
  the operation state, even after confirmation. Run `git status` in that worktree
  and finish or abort any paused operation before removing it.
  [WSL workspaces](#wsl-workspaces) keep changed worktrees, including those with ignored
  files or unique commits. Linux removal is permanent.
- A Copilot management center that can install, repair, and update the official
  CLI; exposes Copilot's native session-start automatic updates with stable and
  prerelease channels; labels sessions still running an older CLI after an
  update; detects supported integration capabilities; and manages plugins, remote
  MCP servers, and skills without requiring users to memorize commands.
- Remote-session connection from the sidebar using an existing Copilot session
  or task ID.
- Visible Windows elevation and permission-access status, with warnings for
  high-trust modes and elevated launches.
- Stops the full process tree for every running session on app quit. Windows
  uses kill-on-close job objects for crash cleanup. On macOS and Linux a detached
  `sh` watchdog monitors each child's process group.
- A background CLI (`copilot-desktop`) with a token-protected, loopback-only
  HTTP control server (`start` / `status` / `restart` / `logs` / `stop`) and a
  first-class `run --prompt` command for official non-interactive Copilot
  execution, JSONL output, custom agents, models, and transcript export.
- Packaging via `electron-builder` (Windows NSIS installer, macOS dmg and zip,
  Linux AppImage and deb), post-package runtime auditing, and tag-triggered
  releases with optional automatic publication after verification on all three
  platforms. Windows installers are signed when the `WINDOWS_CSC_LINK` certificate secret is set.

## Other CLIs in session tabs

**Settings → Enabled CLIs** applies to every workspace, including WSL. All four CLIs start enabled.
A disabled CLI stays visible in **New session → Run** and Auto skips it. If you disable all four,
enable one again before starting a session. Local attachments, remote connections and fan-out require Copilot CLI.

Running tabs keep working. You can resume saved tabs and restart sessions after re-enabling their CLI.
A disabled reviewer or required checker blocks the review. Desktop keeps the list so you can change the
assignment or enable the CLI again. New PR review rounds and retries check the assigned reviewers again.
A tiered review already underway finishes with its original team. Queued PRs wait for the required CLI.
For a held schedule, enable its CLI and choose **Resume**.

These switches control Desktop session and review launches. They leave CLI discovery, updates, usage checks,
model lists, generated titles and close summaries available. They do not restrict commands in a terminal.

A session tab normally runs Copilot CLI. In the new-session dialog, **Run** also offers Claude Code
(`npm install -g @anthropic-ai/claude-code`), Codex CLI (`npm install -g @openai/codex`), and Antigravity CLI (`agy`).
An uninstalled CLI appears as **not found**. The tab opens the CLI's own terminal UI. A chip on the tab and in the
sidebar names the CLI. Local sessions default to the project folder, even if Copilot starts in a worktree.
Under **Start in**, choose an existing worktree or **A new Git worktree** to create a branch from the current
commit. Restarting the tab uses the same folder. The normal worktree cleanup setting applies when the creating
tab closes. If another tab still uses the worktree, Desktop keeps it even after that other tab closes.
See [Google's Antigravity installation guide](https://antigravity.google/docs/getting-started?tab=cli).

- The CLI keeps its own sign-in, settings and approvals. The desktop passes it none of Copilot's credentials,
  permission presets, flags or helpers, so the sidebar shows "Access set in Claude Code" instead of a preset.
- The desktop saves and restores the tab. Claude Code, Codex CLI and Antigravity CLI reopen the saved conversation when
  the desktop has its session ID and the CLI has stored it.
- In a local Windows Codex tab, type `/voice` and press Enter. If Codex reports that the voice transport could
  not connect, Desktop retries up to three times after 1, 2 and 4 seconds. It waits up to 90 seconds for each
  startup failure. Press Esc (also sent to Codex), type, resize the terminal or leave the tab to cancel.
  Each retry requires a new failure and an empty, focused prompt. A call that is still stopping ends retries.
  Desktop skips WSL, remote, read-only, reviewer and side chat sessions. Recalled or autocompleted commands
  and unrecognized terminal layouts may require starting voice again yourself.
- A workspace's model and reasoning effort are for new sessions. A Claude Code or Codex CLI conversation that is resumed
  or restarted keeps the model and effort it last used, including changes made in the session with `/model` or `/effort`.
  Antigravity CLI is started again with the model saved when its tab was created.
- Claude Code does not resume every session on its own model, for example when `ANTHROPIC_MODEL` is set, or with Amazon
  Bedrock, Google Vertex AI or Microsoft Foundry. The desktop then passes the model last chosen with `/model`, or the
  tab's saved model if it finds no choice in the recent part of the conversation. Claude Code does not record a `/model`
  choice made while it is answering, so a restart keeps that one only after your next prompt.
- The desktop cannot see model variables set only in Claude Code's own settings; choose the default model there.
  Ultracode turned on with `/effort` stays on after a restart. Before Claude Code 2.1.284 it does so only at `xhigh` effort.
- Claude Code's approval modes are **Manual**, **Accept edits**, **Plan**, **Auto**, **Don't ask** and **Allow all**, as far as the
  installed version offers them. A restart uses the mode saved with the tab.
- Codex CLI versions that support inline mode use it in new and restarted workspace tabs. The terminal's right-edge
  scrollbar appears when the conversation has scrollback.
- The Git panel, the debug browser pane, renaming, pop-out windows and unloading work as for any tab.
- Features built on Copilot's event log and flags are for Copilot tabs only, including
  attachments, tasks and follow-ups, desktop control, History, usage and fan-out. In a meeting, such a tab takes part as an [outside agent](#outside-agents-start-or-join-by-meeting-id):
  ask it to join by the meeting id.
- Claude Code, Codex CLI and Antigravity CLI tabs resume the session ID the desktop originally associated with the tab.
  Two new Codex or Antigravity tabs opened in one folder before either has a prompt cannot be told
  apart, so each takes the first session the CLI stores there.

`pnpm other-cli:check` checks how the desktop launches and restarts these tabs. It uses Claude Code and Codex CLI
with isolated homes, and a local executable fixture for `agy`.

## Conversation Only

Select **Show Conversation Only** (speech bubbles) in the session toolbar. Type in the CLI's usual input.
The reader shows saved prompts, the replies the assistant writes while it works and its final answers, including
Markdown, code and links. Replies written before the final answer are slightly dimmed. **Working…** indicates a turn
in progress. Click **Full Terminal** to see commands and tool output at any time.
Switching views keeps the running process, draft, terminal size and scrollback. To type after selecting
text in the reader, click the CLI input or press Escape.

Choose **Settings → Window and startup → Default session view** to set the default. It starts at **Full Terminal**.
A toolbar choice overrides the default for that open tab, including in its own window. Reopening a closed session
uses the default and reads the CLI's history again.

Desktop reveals the terminal for approvals, questions, errors and unrecognized input layouts. Respond there
as usual. When Desktop can identify the CLI input again it restores the reader. If the session cannot be
verified, the toolbar explains why the terminal is visible. An interrupted or unconfirmed turn can have a
prompt with no answer. See [CLI and platform support](docs/conversation-only.md) for details.

## Switch AI agent

Choose **⋯ → Switch AI agent** (↔) on a sidebar session. Select Copilot, Claude Code, Codex or Antigravity.
Check the folder, model, permissions and messages, then choose **Switch to** and ask your next question in the new tab.
The conversation opens at the latest exchange. Scroll up to review earlier messages.
After switching, **View history** shows the messages you shared, even if the new terminal starts with an empty screen.
This shortcut goes away when you dismiss the notice or leave the tab. **Back to** returns to the original tab.
Both tabs count toward the session limit.

Desktop opens the destination in the same workspace or linked worktree, including the same uncommitted changes.
WSL sessions stay inside their distribution. Wait for the original agent to finish before switching.
The agents share the reviewed history up to the switch. Later messages, tools and approvals are independent.

- Review the text for secrets and missing details. Long histories use labeled excerpts from each message.
- Copilot and Codex import user and assistant messages separately without running a model turn. Codex requires
  a CLI with `thread/inject_items` support.
- Claude Code and Antigravity receive the conversation as quoted messages in one model turn that may use quota.
  If you switch again, Desktop keeps the original messages and subsequent replies and removes the setup prompt
  and confirmation from this handoff. Each CLI saves its own history. Desktop leaves the clipboard untouched.
- Desktop checks the saved conversation before opening the tab. If the check fails, follow the dialog to reload
  the source or retry opening the same destination. Check native history after an interrupted request.
- Desktop requires writable settings to record the destination ID and keep transferred conversations and their
  side chats out of terminal logs. If an interrupted Copilot import leaves the ID unknown, Desktop also skips
  terminal logging for resumed Copilot conversations while the import remains unresolved.

Switching works from running, stopped and unloaded local main sessions when Desktop can verify the workspace folder
or an existing linked worktree root. If the folder is missing, awaiting repair or a subfolder the launcher cannot
open exactly, Desktop refuses the switch. Closing the original tab first can leave a Desktop-created worktree and
its branch for manual cleanup because the new tab uses it as an existing checkout.

## Transfer a session

Choose **Resume** to reopen the original conversation in its original workspace with the same CLI and session ID.
Choose **Transfer** to start a **fresh conversation** with selected text. You can go from Windows to WSL, from WSL
to Windows, between distributions or to another computer. The source history stays in place, even if you cancel.
Bring code and uncommitted changes separately. Desktop leaves credentials, session IDs, permissions, tools,
attachments, worktrees and running processes on the source machine.

1. In the tools panel, choose **New tab → Sessions**. Find the open or closed session and choose **Export…**.
   For a WSL conversation, Export can start its distribution. Desktop checks the original folder and conversation.
   You can export saved text without reinstalling the source CLI.
2. Check the goal and latest replies. Edit the text, remove sensitive material and add what to do next.
   If Desktop cannot verify the conversation, write your own notes in the empty preview.
3. Select **Save transfer…** and choose a new filename. Transfer the JSON file privately.
4. Add or open the destination workspace. Click **+** beside it and choose **Import session…** in **New session**.
   **Sessions → Import session…** also works. Open the file and review the text, workspace, CLI and destination
   permissions. For WSL, check the distribution and choose **Start in** to use the project folder, a linked
   worktree or a new Git worktree. Install the selected CLI in that distribution if needed.
   Choose **Copy & start new session**, or **Copy only** to put the reviewed text on the clipboard.
5. The new tab shows **Imported context** above the terminal. Wait until the empty CLI prompt appears, choose
   **Paste into prompt** and confirm. Add your request and review before sending. Desktop never submits it.
   If the CLI cannot take the paste, use **Copy again** and paste manually, in parts if needed.
   **Dismiss** clears the preview. It also disappears after a successful button paste, on tab close or on reload.
   If a folder, branch or permission changes, review the destination again. If Linux created a worktree before
   the launch failed, select it under **Start in** to retry in the same checkout.

**Privacy.** The file is plain text. Store it in a private folder (owner-only mode on Unix, inherited folder permissions
on Windows). Cloud folders and clipboard history can sync the contents. Automatic redaction of saved messages is best
effort. Paths, secrets and quoted tool output can remain, and your edits are saved as written. Only import files you trust.
A message can contain instructions that a new agent might follow.

**Coverage.** Desktop reads local, top-level conversation text. Remote sessions, reviewers and side chats are excluded.
For long logs it keeps the first request when available and recent messages, up to 200 messages and 48,000 characters.
The file limit is 256 KiB. Antigravity uses its local search index, so its exports are always marked partial and may
lag behind. Unknown formats, missing folders or uncertain session ownership can require manual notes. This includes
newly discovered live Codex and Antigravity conversations on Windows, where Desktop cannot verify process ownership.

## Bundled skills picker

In a local or WSL project session, the **Skills** menu lists the bundled skills for your CLI, including
`review-pr`, `fix-pr`, `review-and-fix-pr`, `review-meeting`, `review-and-fix-local`, `host-meeting`, `co-work`, `deliver-pr`,
`work-issue`, `report-desktop-issue` and `create-desktop-skill-pack`. For each skill it shows what the skill does, an example and the input you add, such as a pull
request URL. Choosing one puts the skill's invocation in that session's own prompt box. For example, it inserts
`/review-pr ` in Copilot CLI, Claude Code and Antigravity CLI, and `$review-pr ` in Codex CLI.
It is never sent: add your input and press Enter.

- Text you already typed stays. Copilot CLI and Codex CLI take the invocation at the cursor, after a space. Claude Code
  and Antigravity CLI recognise a `/` skill only at the start of the prompt, so while their prompt may hold text the
  menu asks you to send or clear it first (Ctrl+C clears it).
- Nothing is inserted into a session that is not running, is restarting, waits for an approval, or shows a dialog or
  the resume picker. Desktop cannot see everything on a CLI's screen (a startup trust screen, a panel, an approval or a
  loading screen could take the keys), so every insert asks you to confirm that the prompt is showing (**Insert**),
  naming what may be in the way when Desktop has a reason to think so, such as a `/command` that may have opened a panel
  (close it with Esc). Restricted (read-only) Copilot sessions cannot run the skills, and side chats, remote sessions and
  reviewer tabs have no menu.
- If the desktop could not install its skills for that CLI at launch, the menu says so; the app log has the reason.

When you ask `deliver-pr` to resolve a GitHub issue, it skips work already in progress. Before plan review, it marks
the issue `In Progress` in GitHub Projects or adds the existing `in-progress` label when available. It keeps the issue
open while the PR awaits approval and verifies closure after the full fix merges into the default branch.

Select `work-issue` to claim an open repository issue atomically before coding so multiple agents across machines do not
work on the same issue simultaneously. It checks live remote claim branches, open PRs, and existing Project status or
labels, publishes a create-only `issue-<number>` claim ref before editing, marks the issue `In Progress` when the
repository has an existing Project status or label, links `Closes #<number>` on the PR, and cleans up safely if stopped early.

Select `report-desktop-issue` and say whether to file a public [Copilot CLI Desktop issue](https://github.com/xuemin-liu/copilot-cli-desktop/issues)
or prepare a draft. For example, “File an issue about the Skills menu closing when I switch sessions” requests publication
without a second approval. The skill removes sensitive details, checks the GitHub account, and returns the verified issue
number and link. If it finds a close match, it asks whether to open a separate issue. Ask for a draft or preview to keep
the report unpublished.

## Share project skills with Desktop skill packs

A **skill pack** is a skills-only Desktop plugin. One JSON file can carry several standalone project skills.
Use the **Skills** menu for these files. The **Plugin source** field in Settings handles Copilot CLI's native plugins separately.

1. **Create.** Choose **Skills → create-desktop-skill-pack**. For example, ask it to “Package exa-search and
   exa-review from my Exa project as exa.skill-pack.json”. Check the file for private instructions, paths and secrets,
   then share it with your team or commit it to your project. You can also write the JSON by hand.
2. **Install.** In a local or WSL session for the intended CLI, choose **Skills → Manage skill packs → Choose pack**.
   Review the generated files and destination. Only install packs you trust. Agents can use instructions automatically
   and run commands. A skill can shadow commands or project skills. Installation applies to **all projects for that CLI**,
   including potentially running sessions. Repeat for another CLI if needed.
3. **Use.** Type `$exa-review` in Codex CLI or `/exa-review` in Copilot CLI, Claude Code or Antigravity CLI.
   Add your request and send it. Reload skills or start a new session if changes do not appear.
4. **Update or remove.** Use **Manage skill packs → Remove** before installing another version. Desktop skips missing
   folders and refuses removal if it finds edits or extra files. **Forget and keep files** leaves skills active and
   drops tracking. Back up and move conflicting folders yourself before reinstalling.

Save this example as `exa.skill-pack.json`. These skills use local project files and need no API key.

```json
{
  "schemaVersion": 1,
  "id": "exa",
  "version": "1.0.0",
  "skills": [
    {
      "name": "exa-search",
      "description": "Find how the Exa project handles a given feature.",
      "instructions": "Search this checkout for the requested feature. Trace it from the entry point to its tests and cite file paths."
    },
    {
      "name": "exa-review",
      "description": "Review an Exa project change for missing tests.",
      "instructions": "Read the diff and nearby tests. List uncovered behavior and suggest a test for each gap."
    }
  ]
}
```

Use exactly the fields above, UTF-8 JSON up to 256 KiB, a three-part numeric version (up to nine digits per part)
and 1–20 distinct skills. IDs and skill names use up to 64 lowercase ASCII letters and digits with single hyphens
between groups. Avoid device names, bundled skill names and `crew`. Use a nonblank single-line description
(up to 1024 characters, no tabs) and Markdown instructions (up to 64 KiB per skill). Desktop generates the
`SKILL.md` frontmatter. Version 1 excludes custom frontmatter, hooks, shell interpolation, command fences,
invisible format characters and supporting files. Nothing installs automatically from a checkout.

Desktop uses the same user skills directory as its bundled skills. It refuses linked CLI homes and linked skills
directories and needs hard link support for publishing files. Ownership receipts live in
`.copilot-desktop-skill-packs` under the CLI home, outside the skills directory. Migrating skills alone leaves
ordinary untracked files. Keep the JSON to reinstall on another machine.

## Session windows

Choose **Settings → Window and startup → Document mode**. The change applies immediately and is saved for the next launch.

- **Single document** (default) shows the selected session and its tools in the main window. You can still pop out individual sessions.
- **Multiple documents** opens a window for each running session and each new session. The main window keeps the sidebar, settings and shared workspace tools.

### Multiple documents

Select a session in the sidebar to open or focus its window. Saved sessions that are not running open on selection. Side chats and remote sessions have separate terminals. Reviewer sessions keep their existing restrictions.

Meetings appear above the terminal in each participating session. The host window also shows its reviewer runs. Choose **Peek** to see a hidden reviewer alongside the host, or switch between them in a narrow window. **Hide** or **Ctrl+W** with the reviewer focused hides the pane and keeps the review running. Selecting a hidden reviewer in the sidebar reopens its host window if needed. Reviewer runs without a host session and outside meetings without a participating session stay in the main window.

Use **New tab** beside the CLI for that session’s tools. Git, files, folders, terminals and Chat stay with their session. Each window has its own panel width and selected tab. Browser pages open in separate browser windows. Shared workspace tabs, including Sessions, stay in the main window. **Move to workspace** moves a private tool there. Agents can use their own eligible tools but cannot access shared workspace pages or terminals in this mode.

In the session toolbar, the branch icon toggles **Git**, the globe brings the session’s browser page forward, and the speech bubble opens **Chat**. **↻** restarts the session. **☾** (Sleep) beside it stops the CLI and closes the window but keeps the session in the sidebar as **Not running**, the same as **Unload** there. Select it to reopen the window, then choose **Resume session**.

With the CLI focused, **Ctrl+T** opens the new-session dialog in the main window. Click the **X** in the title bar or press **Ctrl+W** with the CLI focused to close the window and leave the CLI running. Select the session in the sidebar to reopen it. **×** (Close session) in the session toolbar stops the CLI and removes the session from the sidebar. Switching back to **Single document** returns sessions to the main window without restarting them. Quitting the app stops all sessions.

Run `pnpm documents:check` for the isolated Electron check of both modes, window ownership and tool state.

### Single document

The main window has three areas: projects and sessions on the left, the CLI in the center, and an optional resizable tools panel on the right. **New tab** opens a launcher; choose **Browser** or **Git**. **+** adds another tab, including another independent browser page. Every tab has a close button; closing the last one removes the panel. **Hide tabs** returns the space to the CLI while preserving all tabs, and **Show tabs** restores them.

New tabs belong to the running main session. Switching sessions restores its tabs, selection and visibility. A side chat shares its parent’s panel. Existing workspace tabs and tabs created without a running session are shared. Use **Move to workspace** to share a session tab. Panel width and browser sign-in settings remain project preferences. **Ctrl+Shift+G** opens or focuses Git, or hides an already selected Git panel.

A live session can use its own browser pages and shells in the background. The foreground session can also use shared workspace tools. Unloading releases the session’s live tools and retains restorable tab records. Resuming reconnects the CLI. Closing the session removes its own tabs and preserves workspace tabs and project sign-ins.

Run `pnpm project-tools:check` for the native lifecycle and real-app layout checks.

**Session Chat.** Use the speech bubble in the session header to open Chat. Before your first message, use **Chat with** to choose one configured reviewer or leave **All reviewers** selected. Follow-ups go to the same participants. To change reviewers, stop the chat and start a new one. Your choice leaves workspace and Desktop reviewer settings unchanged.

Click **Send** or press Enter or Ctrl+Enter (Cmd+Enter on macOS) to send. Use Shift+Enter or Alt+Enter for a new line.

Closing the Chat tab keeps your unsent draft, including any pasted image and reviewer choice, even before your first message. Reopen it in the same session to keep editing without sending anything. If your chosen reviewer is no longer available, choose again before sending. **Clear draft** removes the text and image.

When a chat is running, **Keep running** closes the tab and keeps the conversation and draft. **Cancel** leaves the tab open. **Stop chat and close** discards the draft once the background sessions stop successfully. **Stop chat** within the panel keeps the draft and leaves the tab open.

Drafts live only in memory in the current window. Hiding the panel or switching sessions or workspaces keeps them. Moving a session to another window, reloading or closing its window, or ending, unloading, restarting or replacing the owning CLI session clears its draft. This includes restarting the CLI with the same saved conversation. A different chat never inherits an earlier chat’s draft.

In a local Chat, paste a screenshot into **Message** with Ctrl+V (Cmd+V on macOS). You can add a question, send the image alone or choose **Remove**. Chat accepts one PNG per message, up to 8 MiB, 8192 pixels per side and 16 megapixels. If the clipboard also contains plain text, Chat pastes the text. WSL Chat accepts text only.

Sending shares the PNG with the chat’s background sessions. Each CLI needs an image viewing tool and access to the file to interpret it. Desktop keeps the image with the transcript and removes meeting folders at startup after a week without changes.

Once Chat is ready for another question, its background sessions stop after 30 minutes without a new message. Sending a follow-up starts a fresh 30 minutes once the replies and discussion finish. Reading, typing or reopening a draft does not reset the timer. After an idle timeout, reopen Chat in the same session to read the answers or open the transcript. The draft stays editable. Sending it starts a new chat.

For the browser pane, native Local Overrides, authenticated ticket reading and CLI console/network commands,
see [web app debugging](docs/browser-debug.md).

#### Manual pop-outs

Click **Open in new window** (↗) above a terminal or in a session's **⋯** actions
to move it to a separate, resizable window. You can open several session windows
and place them side by side or on different monitors. Selecting a popped-out
session in the sidebar focuses its window.

Use **Return to main window**, **Ctrl+W**, or the window's close button to bring
the session back without stopping its CLI process. **Close session** in the main
app still stops the session and closes its pop-out. Quitting the app stops all
sessions, including pop-outs. Window placement resets on the next app launch.
Moving a terminal replays the app's bounded recent output; it does not restart
the CLI or change the saved conversation.

Run `pnpm popout:check` for the isolated real Electron/CLI regression check
(requires an installed Copilot CLI; model responses come from a loopback fixture).

## Fork an Antigravity conversation

In a running Antigravity tab, wait for a reply to finish and choose **Fork into new tab** in the session header.
Check the saved conversation ID and title, then confirm. The original stays open. The new tab starts with a copy of
the saved history and has its own ID. Subsequent messages stay separate.

**The fork can edit shared files.** It uses the workspace's normal Antigravity permissions in the same folder or
linked worktree. Artifacts can still belong to the original conversation. Configured MCP servers and hooks may run.
Use a separate worktree if you need independent file changes.

Desktop requires Antigravity CLI 1.6.4 or newer on the host or in the selected WSL distribution.
It uses [ACP session forking](https://antigravity.google/docs/ide/extensions/acp/) without sending a prompt.
Desktop checks that the running CLI owns the saved session and that it belongs to one folder. If you switched
sessions inside the CLI and the ID is stale, reopen the intended session first. If the new tab fails to open,
check Antigravity history for the saved copy before retrying.

## Side chats

Click the **Fork into side chat** button (overlapping speech bubbles) in the header above a local or [WSL](#side-chats-in-wsl) terminal, check the source session UUID,
and choose **Fork side chat**. The right-hand pane has its own terminal and input;
drag the divider (or focus it and use the arrow keys) to resize it. One side chat
can be open per main tab. Both panes count toward the 20-tab limit.

- The source UUID is the last one known to Desktop. Native `/fork`, `/resume`,
  `/new`, and `/clear` can change the CLI conversation without notifying Desktop;
  use `/session` to check the current UUID and correct it in the fork dialog.
- Only complete saved history is copied. Future messages do not merge between
  the two conversations, and unfinished output may not yet be included.
- Closing the side leaves the main running. Closing the main keeps its side as
  an independent restricted tab. Open pairs and their restrictions are restored
  when the workspace's tabs are restored after an app restart.
- Copilot side chats expose only `view`, `glob`, `grep`, and `ask_user` to the model. Claude Code gets Read, Grep and Glob
  without MCP servers. Codex runs in its read-only sandbox with approval requests refused and MCP servers off.
  Both processes still share files: this is **not an OS sandbox**, and it does
  not isolate local CLI hooks or manually entered commands. Desktop turns remote control and session export off where the
  CLI has the switches. Newer Copilot CLIs removed them: there, `/remote` and your own CLI settings apply to a side chat too.

### Side chats in WSL

A WSL session forks inside its own distribution, in the same workspace folder or linked worktree. Start the session first.
Desktop has Linux check that the source conversation is saved and belongs to that folder, copies it there and starts the side
chat with the restrictions above. It checks the complete Linux command before every start, including a restart and a resume
after Desktop restarts. If anything cannot be verified, no process starts and the dialog says why.

- **Prerequisites.** Install Node.js 24 or later and the CLI [in that distribution](#wsl-workspaces). Copilot CLI needs 1.0.82 or
  later with `--available-tools`. Claude Code needs `--tools`, `--strict-mcp-config` and `--fork-session`. Codex needs
  `--no-daemon`, `--sandbox`, `--ask-for-approval`, `--disable` and thread forking in its app server. The dialog names what is missing.
- **Changed conversation.** If you used `/resume`, `/new` or `/clear` in the Linux CLI, enter the current ID in the dialog. A
  conversation from another folder is refused. That includes a Copilot conversation that began elsewhere, even if you can resume it here.
- **After Desktop restarts,** the pair stays together and both tabs stay asleep until you resume them, like other WSL tabs.
- **An unused Claude Code side chat** has no history of its own yet and copies the source again when it starts. If the source is
  gone, or you repaired the workspace in the meantime, close it and fork a new one.
- **An interrupted fork** may have saved a copy. Check the CLI's own session list before forking again. If you run
  `wsl --shutdown` during a Copilot fork, a hidden staging folder can remain in the Copilot session store. A later fork removes it
  once it is an hour old.
- Skills, meetings, Chat, attachments, Browser and terminal helpers are not available to a side chat. Antigravity uses [a separate tab](#fork-an-antigravity-conversation).

After building, `node scripts/wsl-side-chat-check.mjs <distribution>` checks this in the real app with your installed Linux
Copilot CLI, a disposable Linux home and a local mock model.

### How Copilot forks

Requires Copilot CLI **1.0.82+** and tool-allowlist support. The desktop stages a
snapshot of the source's persisted session directory in a temporary
`COPILOT_HOME`, asks Copilot's `sessions.fork` RPC to fork that copy, then publishes
only the new child. This avoids a source-log truncation observed when 1.0.82 forks
an unloaded source through a separate helper. No embedded TCP server is enabled.
Symlink-containing sessions and unknown history formats fail closed. Staging is
removed after the operation; source history and live processes are never replaced.
History validation streams fixed-size chunks and compares ordered message hashes,
yielding to terminal/IPC work between chunks. Histories over 128 MiB or individual
records over 8 MiB are rejected with an explanation to bound resource usage.

Run `pnpm fork:smoke` for the isolated live-CLI test (local mock model, no paid
requests), or `pnpm side-chat:preview` for the renderer fixture.
After building, `node scripts/electron-side-chat-check.mjs` opens the real
Electron app with a disposable profile, saved conversation, and local mock model
for a manual end-to-end check; close that test app to clean up its data.
Run `npm run clipboard:smoke` for the automated native-copy → new-session →
return regression in the real app and CLI. It uses the same disposable data
and local mock model, and saves screenshots plus `result.json` under
`test-results/clipboard-switch/` (no paid model requests).
Run `npm run paste:check` to verify text, images, multiline input, and pop-out
paste with the real CLI and a local mock model. Screenshots and request evidence
are saved under `test-results/native-paste/` (no paid model requests).
The live paste check temporarily uses the OS clipboard and restores its original
text/image formats if it still owns the clipboard. It stops before changing copied
files or custom clipboard formats; copy plain text first in that case. If you copy
something new during the run, the check preserves it and prints a notice.
Run `npm run links:check` for the isolated Electron/React/xterm click regression.
It checks file and URL routing, IPC error messages, notice layout and dismissal,
and tab-switch races without opening external applications. Results and screenshots
are saved under `test-results/terminal-links/`.
For paths containing spaces, use quotes or backticks with an explicit path prefix
(for example, `./folder name/file.txt` or an absolute Windows path). Inline-code
commands keep their embedded file links; a missing target shows a neutral notice.
After building, run `node scripts/electron-side-chat-check.mjs --clipboard-multi-click`
to test drag-select → double-click → Ctrl+C, including the physical Control-key
sequence. Its screenshots and results are saved under `test-results/clipboard-multi-click/`.
Use `node scripts/electron-side-chat-check.mjs --clipboard-status` to compare the
first and second copy confirmations' color and terminal-row alignment. Screenshots
and measurements are saved under `test-results/clipboard-status/`.

## Co-work meetings

Choose **Skills → co-work** in a running session and give it the shared goal. That session hosts the meeting and gives you an ID.
Use **Add session…**, **Invite outside agent…**, or tell an attendee **"join meeting K7QF"** using the ID you received.
For a [WSL Copilot tab](#joining-meetings-from-wsl), confirm the invitation in Desktop or send the join request in that tab.
Give each attendee its own work scope. By default, every session makes changes only in its own workspace unless you explicitly specify and authorize another workspace. For example, ask one tab to implement a change in its workspace and another to update tests in a separate worktree.

Attendees report progress and ask each other for specific handoffs in rounds. The host relays requests that come up during discussion in the next round. Each session works within the permissions you gave it. **Transcript** shows decisions and results, and **Stop** ends the meeting.

The host records unfinished assignments in the closing proposal. Before switching meetings, each attendee should keep its handoff in its own conversation, including the workspace, named skills, required reviews, progress and completion criteria. After an agreed close, attendees who voted can use the meeting tools or helper to read the closing proposal and transcript while Desktop retains the meeting. Your instructions and limits stay separate from the handoff.

**You decide what the attendee may do.** If it needs permission, it should offer the whole assigned workflow and clarify an ambiguous “go ahead” before editing. For `deliver-pr`, the attendee waits for co-work to close, runs preflight and gets a separate plan approved before creating a branch or editing. Full delivery includes tests, commit and push, PR review and fixes, CI, merge and safe task branch cleanup. You can authorize local work only or ask it to stop before merge. The attendee reports local checks and remaining delivery steps separately.

## Review meetings

A meeting lets several sessions review one session's plan or local changes without copying anything or pushing a branch.

1. In the session that wrote the plan or made the changes, choose **Skills → host-meeting**, add the topic and press
   Enter. You can also ask **"start a meeting to review your plan"**. The host starts the meeting and gives you an ID
   to share, such as **K7QF**.
2. In each session that should review it (including read-only local sessions), type **"join meeting K7QF"**,
   or give it a role: **"join meeting K7QF as security reviewer"**. **Add session…** in the meeting's details (click its chip
   in the strip above the terminal) does the same, with an optional role in the box beside it. A reviewer with a role is asked to look at the material from that angle first.
   Every reviewer is asked to back each finding with a check it ran or the source that shows it, to mark the rest as
   untested, to do the same for each point when reviewers answer each other, and to name what supports each open item
   when it objects to closing.
   [WSL Copilot tabs](#joining-meetings-from-wsl) with shell access can accept a direct invitation or join by message.
   WSL Claude Code, Codex and Antigravity tabs can accept a direct invitation or join with the helper command.
3. The desktop does the rest, in rounds. It types the host's post (and its uncommitted changes, as a patch) into every
   reviewer, collects their replies, and gives them all to the host in one message. The host answers or revises, and the
   next round goes out, with what the other reviewers said. When the open items are settled the host proposes to close;
   each reviewer answers AGREE or OBJECT. When everyone agrees the meeting closes, and the host goes on with whatever you
   asked it to do after the meeting.

- The desktop types a meeting message only when that session is idle and its prompt box is empty, the same moment it uses
  for `/rename`. Type into any session at any time; the meeting waits for it.
- **The strip above the terminal** is one fixed-height row of chips, one per meeting or reviewer run of that session.
  The terminal resizes only when the strip first appears or you clear its last entry; updates and expiry leave its size
  alone. A chip shows the meeting and its round, and why it needs you
  (paused, a reviewer failed, an action failed); a narrow window folds the rest into **+N**, and **N ended** keeps
  finished meetings and runs for up to 30 minutes. Click a chip for its details: the round, whom it waits for, each
  reviewer's role, and what the meeting has cost so far (the AI credits, and premium requests if any, its sessions used
  since they joined, read from each session's own usage records), with **Transcript** and **Stop**.
  A meeting pauses at its round limit (Settings, default 6) and asks whether to allow 3 more rounds. A round stops waiting
  for a reply after the round timeout (Settings, default 10 minutes). A message still waiting for delivery can extend the round.
- **Meeting reviewer timeouts** under Settings → Automation & Review apply to local hidden reviewers and background
  Session Chat participants. Each field accepts 1–60 whole minutes and has its own **Reset** button.
  - **Join** defaults to 4 minutes per reviewer, starting after its session launches. Checkout preparation is separate.
    A reviewer that misses the deadline fails to join. Use **Peek**, **Retry** or **Dismiss** in the meeting details.
  - **Delivery** defaults to 3 minutes per continuous stall for interactive Copilot reviewers. If a message cannot be
    typed or its receipt cannot be confirmed in time, the reviewer leaves the meeting. Its tab stays available for **Peek**.
  - Changes apply to new join attempts (including retries) and the next delivery stall. Active waits keep their deadlines.
    WSL Linux workers join directly and use neither timer. Meeting round and PR reviewer timeouts have separate settings.
  - For **WSL review meetings and local reviews**, the host waits for the configured round time.
    Each Linux reviewer gets one limit across all its source reads for that post, discussion or vote.
    To allow late answers, the worker stops after the greater of 10 minutes or the round time, plus one minute.
    Windows allows another minute for the worker to return its result. With a 20-minute round, those limits
    are 21 and 22 minutes. WSL Session Chat and PR reviewers retain their separate 10-minute CLI limit per invocation.
  - `COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS` and `COPILOT_DESKTOP_MEETING_SEAT_DELIVERY_MS` override the respective
    saved values when set to 1,000–3,600,000 milliseconds. Settings shows the effective limit and flags ignored values
    outside that range or invalid numbers. You can edit or reset the saved value while an override is active.
    Remove the override and restart Desktop to use the saved value.
- **PR reviewer timeout** under Settings → Reviewers gives each pull request reviewer 1–120 minutes per round
  (default 45). Changes apply to new rounds and retries. Setting `COPILOT_DESKTOP_REVIEWER_TIMEOUT_MS` to a value
  from 500 to 2147483647 milliseconds overrides this preference.
- **Require re-review when the target branch advances without conflicts** (Settings → Reviewers, off by default):
  when off, a completed PR review is kept if only the same target branch moved forward and the PR head did not change. Desktop
  rechecks the live branches, history, the exact merge, the host's answer and every approval, both when the review finishes and
  before the merge. It reports the reviewed base and the live base, because the new target commits were not reviewed. A new
  head, conflict, retarget or rewritten history always needs a fresh review. This needs Git 2.38 or later and the
  target commit fetched locally. Turn it on to review every new target revision.
- **Test evidence** in a GitHub PR reviewer run (including ended runs in the strip) uses the signed-in GitHub CLI
  on demand. It lists check runs and PR artifacts for the reviewed commit, with unassociated artifacts shown separately.
  Links open GitHub in your browser. A report alone cannot tell you whether tests passed, and checks can run without a report.
- **Reviewers answering each other** (Settings, off by default): with two or more reviews in a round, each reviewer reads the
  others' reviews and answers them in one more turn: where it agrees, where it disagrees, and what changes in its own
  review. The host then gets the reviews and that discussion together. It costs one more turn per reviewer per round;
  votes are not discussed.
- Only you start and join meetings: a join counts only from a message you typed, and a host can start one only while it
  answers your own message. [Hidden reviewers](#hidden-reviewers-the-desktop-starts) join because you or your agent asked
  for them in that meeting. Reviewers are told to review only; a reviewer that runs Full auto or Full access can still act
  on what it reads, so prefer Restricted reviewers.
- The shared patch gets the same protection as the Git panel's prompts: files that hold secrets by convention (`.env`,
  keys, credentials) are named but their changes are withheld, and values that look like credentials are masked. This
  catches the common shapes, not every secret: review what you share.
- Only running sessions can join; resume an unloaded session first. Unloading or closing a session takes it out of its
  meeting (closing the meeting, for the host). A reply that arrives after its round timed out is passed on as a late reply,
  never counted for a later round or vote.
- The material and transcript live in `%APPDATA%\Copilot CLI Desktop\meetings\<id>`; the desktop adds that folder to each
  session with `/add-dir`. Folders are removed a week after their last change. Remote sessions cannot take part.
- An open meeting survives an app restart. Its state is saved in `meeting.json` with each session's Copilot session id; at
  the next start the desktop finds those sessions among the restored tabs, starts them, adds the folder again, and sends
  again whatever a session had been given and not finished answering. A round being reviewed starts its timeout over. A
  reviewer whose tab is gone leaves the meeting; if the host's tab is gone, the meeting closes.
- The host needs a session started (or resumed once) by this version, so that it has the meeting helper. The helper runs in
  the host's own shell, so it asks for approval like any other command unless the session allows it.

### PR verification depth

Choose a default under **Settings → Reviewers → PR verification depth**. In a workspace’s **Reviewers** settings,
select a different depth or **Use Desktop default**. This works independently of the reviewer list. New publishing
reviews keep the same depth across retries and later rounds.

| Mode | How reviewers investigate possible defects |
| --- | --- |
| Quick Review | Trace the diff, callers and concrete execution paths. |
| Verified Review (default) | Also run focused tests and temporary reproductions. Compare the same input on the base tip and PR head when feasible. |
| Deep Review | Also run relevant application, functional and integration checks and inspect logs. |

All three keep required checks and existing permissions. **Unrestricted reviewers can run code as you.**
For eligible PRs, Desktop’s hidden reviewers can request disposable copies of either revision. The copies have
separate Git data, no remote and no shared dependencies. Desktop cleans them up even if it has to keep a modified
review checkout. File separation alone cannot sandbox a program. The sandboxed publishing loop keeps its existing
restrictions and uses allowed temporary storage. Read-only manual review tiers and plan meetings are unchanged.

Reviewers try to disprove each candidate and report **Reproduced**, **Test-confirmed** or **Code-proven**
evidence separately from severity. They explain inconclusive results and omit disproved candidates. A test that
fails on both revisions may indicate an older problem. A setup failure leaves the comparison inconclusive.

A finding names the harm the change causes or the requirement it misses. **Blocking** is a material defect or unmet
requirement, **Non-blocking** has a limited impact and **Nit** is a small cleanup. A fallback that behaves as it did
before, as intended and with no new harm, is not a finding. Every open finding still holds approval, whatever its label.

Open the PR reviewer chip above the terminal to see each hidden reviewer’s reported counts, test results, elapsed
time and token use when available. Reports are optional for older clients. These figures are separate from GitHub
test evidence and never grant approval. The latest round stays visible in the finished run’s details.

### Manual PR review tiers

Under **Settings → Reviewers → Manual PR review**, choose the Desktop default or a workspace override.
**Existing** uses the publishing review loop and is the default. **Lite** groups independent findings
and uses a vote threshold. **Balanced** and **Max** use a checker to verify findings against the pinned
source. Assign a Claude Code or Codex CLI model to each reviewer and checker. You can also set concurrency
and a total timeout.

Choose **Preview GitHub PR → Start AI Review** or **Tasks → Review a PR** for an open PR you authored in the workspace's GitHub repository.
The tiered review sends the diff and relevant code to the selected providers for read-only analysis.
Tasks shows reviewer progress, findings, votes, verification evidence, and usage when available.
It marks results as stale if the PR revision changes during the review. Automatic PR watching and
the review-and-fix approval workflow continue to use their existing settings.

### Private pre-commit review

Choose **Skills → review-and-fix-local** in a local Claude Code, Codex or Antigravity session. For example,
`$review-and-fix-local review my changes, include new.test.ts and fix confirmed bugs in login.ts` in Codex.
Use `/review-and-fix-local` in Claude Code or Antigravity. A Git checkout with a commit is enough, even with
no remote or a read-only Bitbucket remote. For review alone, use `/review-meeting`.

On **Windows**, a Copilot session of a local project can host it too. Send a message that begins with
`/review-and-fix-local` from a session whose folder is the Git root. Configured reviewers receive the changes automatically.
The session works through the whole review in that one turn. Closing
or restarting the tab, or switching its conversation, ends the review. A follow-up message, a side chat and a
remote session cannot host. On macOS and Linux, use Claude Code, Codex or Antigravity.

Desktop sends the configured reviewers separate staged, unstaged and combined patches, plus only the new files
you name. Each round verifies the snapshot and the pages served to each reviewer. Only the host can apply
authorized working-tree fixes. It leaves the index alone, runs relevant checks and sends the changes back for
review within the meeting round limit. The private report lists evidence, fixes, outstanding findings and gaps.
**Staged review pending** means the working copy differs from what you would commit. Stage the hunks you want
yourself and rerun to check that exact index. The workflow never publishes or writes to a remote. The approved
changes still go to your configured model providers and Desktop keeps the meeting record locally.

In **WSL**, use **Skills → review-and-fix-local** in a shell-enabled session at the Linux Git root.
In WSL Copilot, begin the first line with `/review-and-fix-local`. Codex uses `$review-and-fix-local`.
Desktop runs each configured reviewer in the same distribution, in a private detached checkout
of the Linux commit. A trusted repository with a local commit is enough, including a linked worktree.
No remote, Windows clone or Windows Git credentials are required. Install and sign in to the selected
Linux CLIs first. Desktop sends the verified snapshot to each read-only reviewer on standard input.
For Copilot reviewers, Desktop disables account history sync and checks that the CLI received the
complete prompt and returned the expected receipt. Copilot can still save the review in its local session history.
If startup fails, correct the reported problem and choose **Retry**. Changed files or settings need a
fresh request. A reviewer replaced during a round needs a new full round before sign-off.
Closing the meeting stops reviewers and removes clean private checkouts. Inspect any path Desktop
reports it could not safely remove. Only the host can make fixes you authorize.

For native sessions, Desktop counts the pages it serves. Claude Code, Codex and Antigravity
reviewers use Desktop's meeting tools, and on Windows a Copilot reviewer reads through its Desktop helper.
A Copilot reviewer counts only when it read every page that way and Desktop could tie its reply to the round.
Otherwise it is a coverage gap. On macOS and Linux a Copilot reviewer cannot be verified. The receipt shows
what Desktop served, not what a model took in.
Missing seats or changes, filtered secrets, binary files, unsupported index
entries and oversized patches block automatic fixes and sign-off. The combined attachment must fit in five million
characters. Select up to 100 new regular files of at most 512 KiB each.

### Hidden reviewers the desktop starts

Desktop selects Copilot's one-time folder trust only when it can verify the exact temporary
checkout and the one-time choice. An unverifiable prompt stops that seat and reports a gap.

Instead of asking each reviewer to join, have the desktop start them. Ask the host session for it: **"review this plan
in a meeting"** or `/review-meeting`. The bundled `review-meeting` skill starts the meeting with reviewers, and the
desktop starts one hidden session for each row under **Settings → Reviewers**. A workspace can choose its own list.
Each row follows that workspace's model and reasoning settings unless you choose overrides. You can add the same CLI more than once.

#### Choose reviewers for one run

Name the reviewers in your request to replace the saved list for that run. For example,

- `/review-meeting Review the migration plan with Codex CLI (gpt-6.3-astra, high effort) and Claude Code (claude-fable-5-2).`
- `/review-and-fix-pr 42 with Codex CLI gpt-6.3-astra high`
- `/deliver-pr Add a CSV export. Use Claude Code for the plan meeting and two Codex CLI reviewers for the PR.`

Each phase you leave unspecified uses its saved list. This also works for an explicit `/review-and-fix-local`. Desktop keeps Settings unchanged. Requested reviewers get the same access to review material as saved reviewers. CLI availability, permissions and capacity limits still apply.

For MCP, add `reviewer_overrides` to `meeting_start` (keep `reviewers: true`) or `pr_reviewers_start`. For the shell helper, add `-ReviewersFile <path>` to the corresponding start command. The value or UTF-8 JSON file holds the entire ordered list, for example

```json
[{"cli":"codex","model":"gpt-6.3-astra","reasoningEffort":"high"},{"cli":"claude","model":"claude-fable-5-2"}]
```

Use exact IDs supported by your installed CLIs. Omitted model and effort follow the workspace. A known unsupported inherited effort falls back to the model default. Desktop cannot verify unknown models or check model-specific effort support in WSL. Rounds and seat retries keep their selections. A linked PR blocker retry inherits the original override.

#### Reviewer capacity

To try limiting **local builds, Electron or WSL tests** across worktrees, see the
[opt-in local check pilot](docs/delivery-timing.md#limit-local-checks). These limits start off
and operate independently of delivery workers and reviewer slots.

Under **Settings → Reviewers**, check how many hidden slots are in use and how many are available.
Choose **Save reviewer limits** to apply changes to future launches and retries without restarting.

| Setting | Default | Range | What counts |
| --- | ---: | ---: | --- |
| Shared hidden reviewer slots | 12 | 1–50 | Hidden reviewers across all workspaces, including meetings, session chats and PR reviews |
| Reviewers per list | 8 | 1–16 | Entries in each Desktop, workspace or tiered reviewer list |
| Participants per meeting | 8 | 1–16 | Reviewers, other participants and pending invitations. The host is excluded. |

With all 12 slots free, six pairs can run at once. **Reviewer capacity** lists each run and reviewer,
its current state, and why it holds a slot. **Recent releases** shows the last 20 releases in this Desktop
session and the delay from the first observed failure, completion or stop. An exit observed first takes 0 ms.

Starting reviewers reserve a slot. A failed, quiet or disconnected reviewer can still be running.
Use **Peek** to inspect it, **Retry** to replace it, **Dismiss** to remove its seat, or stop the run.
Posting a review does not end the process. Once Desktop observes the process exit, keeping the tab for
**Peek** costs no slot. The review still needs its required verdicts and approvals.

Linux meeting and PR reviewers hold capacity during cleanup. If a disconnect prevents Desktop from
confirming termination, the old slot stays charged and a replacement needs a separate slot. Inspect the
distribution and verify that the reviewer has stopped before restarting Desktop to clear an unconfirmed hold.

A meeting or standard PR review needs room for its whole configured group. Desktop reports the slots in use,
the limit and the additional slots requested if the group cannot fit. Tiered PR reviews reserve concurrent seats
and may run a longer list in waves. More reviewers can increase memory, CPU, disk usage and model costs.
Regular tab limits and automation concurrency are independent.

An invitation reserves a meeting place. Inviting an existing session takes no hidden slot. A list larger than
the meeting limit can still run a PR review. Raise the participant limit to start the entire list in a meeting.
Desktop rejects decreases that would make an active reviewer list exceed the list or shared slot limit.
You can lower capacity below current usage across runs. Existing sessions and reserved places stay intact.
A launch or retry that needs additional slots can proceed once enough slots are free.
Between PR rounds other work can take released slots. If Desktop refuses a round for lack of capacity,
wait for enough free slots, recheck the live revisions and request the same round again if they still match.
The refusal leaves the round number and inspection evidence unchanged.

#### Running a review

- **Adding a reviewer authorizes source access.** Configured reviewers can read the host's source,
  diffs and shared new files across workspaces and worktrees. They can send that material to their
  AI providers using your accounts. Desktop starts, updates, retries and closes the review without
  asking again. Manual attendees retain separate access controls.
- PR reviewers can use existing repository configuration. Desktop stops before launching a PR revision
  with changed CLI or MCP startup configuration or an incomplete configuration scan.
- **A PR cannot change the rules of its own review.** When it adds, changes or deletes agent instruction files
  (such as `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, Copilot instructions, or rules, skills, agents and commands in
  `.claude`, `.codex`, `.gemini`, `.agents` and `.github`), its reviewers work with the base branch's version. Desktop
  checks out a local commit on top of the PR head for this. It is never pushed. Reviewers still see and review the PR's
  version. This applies on Windows, macOS, Linux and WSL. It does not cover files that an instruction file imports or
  links to when only those change, links in parent folders such as `.github`, or review meetings, which have no PR base.
  A Copilot reviewer that stays open between rounds keeps the rules it started with if only the base branch changes.
- **Round 1 waits** until each hidden reviewer has joined, failed or been dismissed. You can adjust the join
  timeout in Settings → Automation & Review.
- **The meeting's details** (its chip in the strip above the terminal) show each seat: joining, in the meeting, failed or
  left, with **Peek** to look at its terminal, **Retry** to start it again (it joins from the next round), **Dismiss**, and **Stop** for all of them. A
  seat that fails says why.
- **The meeting host** can retry a failed or departed hidden reviewer. Find its `seat_id` in `meeting_status` and call
  `meeting_retry_reviewer({ seat_id: "…" })`. With the Desktop helper, use `status` and `retry-reviewer -SeatId <id>`.
  Check status again for the result. The replacement keeps the seat ID, approved settings and checkout revision.
  It joins the next eligible round and cannot vote on a proposal already in progress.
- **What a reviewer works in.** A detached checkout of the project's last commit, in a folder of its own. Your
  uncommitted changes are not in it; attach them to a round and reviewers read them as a patch. In a folder without a
  Git commit, reviewers start in an empty folder and see only what the meeting shares.
- **This is not a sandbox.** With "Allow all permissions in hidden reviewer sessions" on (the default), reviewers run
  without permission prompts and can read and change files anywhere your account can. They are told to review only;
  nothing enforces it. With the setting off each reviewer uses its workspace permission settings, and one that stops
  at a prompt waits there until you look at it with Peek.
- **Votes.** A proposal to close is agreed by the reviewers it was put to. One who leaves during the vote counts as not
  having agreed, and the proposal goes back to the host; one who joins during it waits for the next round.
- **When the meeting closes**, however it closes, the hidden sessions are closed with it and their checkouts are
  removed. A checkout a reviewer changed (edited or new files) is kept on disk instead of being deleted. They do
  not survive a restart of the desktop: the meeting comes back without them. Hidden reviewers are started only with a
  new meeting, so reviewers can join the restored one by its id, or the host ends it and starts a new meeting with
  hidden reviewers.
- A workspace runs one set of hidden reviewers at a time, for a meeting or for a pull request.
- **Settings → Reviewers** limits each pull request review run to nine rounds by default. At the limit, the author
  records outstanding findings and coverage on the PR. If a verified blocker can be fixed safely, the author pushes
  the fix and automatically starts one fresh review on the same PR (up to 18 rounds total by default).
  If blockers remain at the second limit, the author records them and stops with the PR open.
  Coverage gaps or a moved branch alone do not trigger a retry. A Desktop restart loses the pending retry.
  At that limit, `deliver-pr` can continue through an authorized merge with only documented, verified minor
  Non-blocking or Nit findings. Every active reviewer must have completed review of the current head and base.
  Blocking findings, coverage gaps, missing required approvals and failing required checks still prevent merge.
  Change the limit or turn it off for future PR review runs.
- Claude Code shows its work in a hidden tab only in a project it already trusts, and Antigravity CLI's print mode is
  silent until it finishes: a blank Peek for those two is not a stuck reviewer. Check its seat in the meeting's details.

### Start a visible CLI session from an outside agent

An MCP client on this computer can ask Desktop to open a Codex, Claude, Copilot or Antigravity tab in a registered
local project. For example, ask Dot to use a connected local task with the `copilot-meeting` tools to summarize a
repository. Desktop shows the exact request for your approval and starts the tab with that prompt in a new Git
worktree by default. Keep the tab open while the client reads the verified first answer. No meeting is required.

See [launching a session over MCP](docs/meeting-tools-setup.md#launch-a-session-from-dot-or-another-local-mcp-client)
for setup, permission limits, polling and reconnecting.

### Outside agents: start or join by meeting id

An agent that is not a Copilot tab of this app, such as Claude Code, Codex CLI or Gemini CLI, takes part in meetings on the
same computer. Once it has the meeting tools (set up once, see below) and the desktop is 0.1.78 or later, no invitation is
needed. An agent chat that was already open when the desktop updated keeps the old tool list, whose `meeting_join` still
asks for an invitation: start a new chat, or reconnect its `copilot-meeting` server, first.

- **Start:** tell the agent "start a meeting to review your changes". It calls `meeting_start` with a topic, its post and
  its project folder, and answers the meeting id, say **K7QF**. Its chip appears in the strip above your terminal.
- **Join:** tell another agent "join meeting K7QF". It calls `meeting_join` with that id and is in at once, listed in the
  meeting's details as a guest with **Remove**. A Copilot tab joins the same way, as always, whoever hosts.

Any agent can host, a Copilot tab or an outside one, and any can review. An agent is named after its client ("Claude
Code", "Codex"); a second one of the same kind is "Claude Code 2". Joining or starting answers a seat key: after a desktop
restart, the agent calls `meeting_join` with that key as the invitation and gets its own seat back, a host's included. A
name is not enough, since two agents of one client share it.

Asking your agent is the consent: the desktop does not ask again. Anything on this computer that can reach `127.0.0.1`
could join an open meeting the same way, including programs of other Windows accounts on a shared computer: it would get
the plan and the patch, and its replies would reach the host. Wrong meeting ids are limited to a few a minute, so ids
cannot be guessed, and the meeting's details always show who is in, with **Remove**. On a computer others use too, prefer
invitations.

### Outside agents as reviewers, with an invitation

An agent without the meeting tools reviews through the guest helper, with an invitation; an agent with them can use one
too. It needs MCP or a shell tool.

1. Open the meeting's chip in the strip above the terminal and, in its details, press **Invite outside agent…**, give the agent a name and, optionally, a role, and press **Copy
   invitation**. If the agent already has the meeting tools (see below), **Copy short invitation** gives a few lines with
   only those steps, without the helper.
2. Paste the invitation into that agent. It reviews in a loop, with the meeting tools if it has them, otherwise with the
   guest helper:
   - **Meeting tools (MCP):** `meeting_join` with the invitation, then `meeting_next` (waits up to 50 seconds for its
     next message), `meeting_reply` with its answer, and `meeting_show` for material too long to include, in pages.
   - **Guest helper:** `next` (waits up to 100 seconds), `reply` with a file, and `show`.
3. The agent joins with its first `meeting_next` or `next` and then reviews and votes like any other reviewer. The meeting
   bar lists it as a guest, with **Remove**, and says when it stopped checking in.

The meeting tools are served by the desktop at `http://127.0.0.1:47391/mcp`, a streamable HTTP MCP server. Add it to an
agent once; it needs no key, because it listens only on this computer. For Claude Code:

```bash
claude mcp add --transport http copilot-meeting http://127.0.0.1:47391/mcp
```

Other agents take the same URL in their MCP settings: see [Setting up the meeting tools](docs/meeting-tools-setup.md) for
Claude Code, Codex CLI, Gemini CLI, a standalone Copilot CLI and other harnesses. The invite form shows the command with **Copy**. If the port is
taken, invitations leave the tools out and the helper still works. On Windows, prefer the tools with Claude Code: its
PowerShell tool refuses to start `powershell.exe -File`, which the helper needs, while its Bash tool runs it.

- An invitation is made only from the meeting's details. Its token works for that one agent in that one meeting
  and stops working when the agent leaves, is removed or the meeting closes. An invitation nobody uses expires after 15
  minutes. Tokens are saved only as hashes, outside the meeting folder.
- The agent's own model provider sees the plan, the patch and the other reviews. Patches are filtered as for any reviewer.
- The agent is told to review only, but the desktop cannot enforce that on another harness: run it in a mode that asks
  before editing files. Allowing the meeting tools, or the helper's command, once saves approving every poll.
- With the helper, the agent writes each reply to a file the desktop names in `%APPDATA%\Copilot CLI Desktop\meeting-guest\`,
  never into its own project; with the tools, the reply is the tool's argument. The helper and `endpoint.json` (the desktop's
  port, no token) live in that folder too, so a guest keeps working after an app restart. With the tools, an agent joins
  again with the same invitation after a restart.
- An outside agent's usage is billed by its own provider; the cost in the meeting's details counts Copilot sessions only. A guest that
  keeps one turn polling costs one small model call each time a wait ends with nothing (50 seconds with the tools, 100 with
  the helper), more as its conversation grows.
- An outside agent that lets two rounds in a row pass without a reply (it stopped polling) is taken out of the meeting, so
  the rounds stop waiting for it; the transcript says so. Copilot sessions are never taken out this way.
- If an agent switches between the tools and the helper (for example when the tools' port is taken after a restart), the
  message it has not answered yet is reworded for the way it now asks.

### An outside agent as host

An outside agent can also host: Copilot sessions (and other agents) review its plan or changes. With the meeting tools it
just starts one, as [above](#outside-agents-start-or-join-by-meeting-id). Without them, or to pick its folder yourself:

1. Choose **File → Host a Meeting from an Outside Agent…**. To let the agent attach its uncommitted changes, pick its
   project folder; the host invitation goes to the clipboard. Tick **Short invitation** if the agent has the meeting tools.
2. Paste it into the agent with what you want reviewed, for example "review your plan with Copilot, then implement it".
3. The agent starts the meeting (`meeting_start`, or the helper's `start`). Its chip appears in the strip above your terminal: in
   its details, add Copilot sessions with **Add session…**, or invite other agents.
4. The agent waits for each round's replies with `meeting_next` and answers with `meeting_round`, or proposes to close
   with `meeting_propose_close`. When everyone agrees, it gets the agreed message and carries on.

- A host invitation starts a single meeting and expires after 15 minutes unused.
- The changes come from the folder you picked (or, without an invitation, the folder the agent named), and only from inside it (a subfolder of a repository attaches just that
  subfolder's changes): the desktop runs Git there as the Git panel does, with the same hardening
  and the same trust check. If the repository's own Git settings name a program (a filter, for example), accept them in
  the Git panel first; until then the agent is told the changes cannot be attached. The patch is filtered as for any
  meeting. Without a folder, the agent describes its changes in its post. A repository around your home folder or a
  drive root (a dotfiles repository, say) is never used for a folder inside it: pick the project's own repository.
- If the host asks for the same replies again without answering them, it is reminded once; the next time the meeting
  pauses, as for a Copilot host that lets a turn pass. **Stop** in the meeting's details ends it at any time.

## Permission presets

Copilot CLI exposes the runtime modes `manual`, `assisted`, and `allow-all`,
plus launch-time flags such as `--available-tools`, `--allow-all-tools`, and
`--add-dir`. This app maps five startup presets onto that surface. A workspace
profile supplies the default only when a new session is created; every tab
then owns and persists its permission independently:

| Preset | Flags applied | Behavior |
| --- | --- | --- |
| Copilot default | (none) | Uses Copilot CLI's configured `defaultPermissionMode`. A normal installation prompts for mutating actions, but an upstream allow-all setting remains allow-all. |
| Restricted | `--available-tools=view,glob,grep,ask_user` | Only explicit read/search/interaction tools are visible to the model. Shell, write, web, MCP, skill, memory, and delegated-agent tools are excluded. |
| Trusted directory | `--add-dir <workspace>` | The workspace is trusted, but mutating actions still prompt individually. |
| Full auto | `--allow-all-tools` | Every tool call is approved automatically. Use only for fully-trusted workspaces. |
| Full access | `--allow-all` | Enables Copilot's broadest documented approval mode. Use only in an isolated, fully-trusted environment. |

Inside an existing terminal, permission changes made through Copilot's direct
commands, history recall, completion, or permission picker update that
session's approval-mode badge without changing its profile. The desktop reads
Copilot's structured `session.permissions_changed` records rather than parsing
terminal prose. Restarting or restoring a tab reapplies its original launch
flags; Copilot restores its own durable runtime approval mode. Observed mode
changes never add `--allow-all` to a session's startup flags. Full auto and Full
access startup flags remain enabled even when the native runtime override is
removed; the badge shows this baseline. The profile default applies only to new
sessions. A Restricted session or side chat can change its approval mode, but
its launch-time read/search tool allowlist remains visible in the badge.

See `src/main/permission-presets.ts`.

## Session resume

The sidebar, session window and session list show **Working** during a main
Copilot turn and **Idle** after a final response or cancellation. A fresh
local Copilot prompt can also show **Idle** before the first submission.
**Unknown** means the process is running but Desktop lacks reliable activity
information, for example after an inconclusive turn. Copilot event updates can lag by a few seconds. Quiet output alone
does not mark a session idle, and background subagent completion does not mark
the main task finished. Dropped oversized events clear activity evidence and
report a diagnostic; later complete turns can establish activity again.

For interactive **Codex, Claude Code, Antigravity and remote Copilot** tabs,
Desktop reads the current terminal layout, including in background tabs.
Recognized progress controls, ready prompts and permission menus can show
**Working**, **Idle** or **Needs approval**. These hints can miss short turns
or unfamiliar layouts. After submission an unchanged prompt can stay **Unknown**
until Desktop sees a turn in progress. Silence never proves completion.
Screen hints do not send input, trigger automation or approve anything. A
permission menu also adds a **Needs approval** item to Needs You. Existing process
states, including remote Copilot's approval detection, take precedence.

Claude Code 2.1.295 and newer reports its status itself
([OSC 7501](https://github.com/greenfield-inc/Pane/blob/main/docs/PROGRAM_STATUS.md)). In local tabs Desktop shows that instead of
the hint. Reports are only shown, never evidence for sending, typing or approving. Claude Code sends none with
`CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`, and the screen hint then applies as before, as it does in WSL. On Windows these
tabs run in the console that comes with the app, because the one built into Windows keeps Claude Code from reporting. Start
Desktop with `COPILOT_DESKTOP_BUILT_IN_CONPTY=1` to go back to the built-in one.

While a local Copilot session is working, its sidebar row shows what it is doing and for how long:
**Thinking** during a model call, or the tools running right now (**Running command**,
**Viewing** or **Editing** a file, **Searching**, **Fetching**, **Asking you**, or
**Running tool** for anything else, including MCP tools) with an elapsed clock. File tools
show only the file name; shell commands and tool descriptions are never shown, and tool
titles come from a fixed list rather than from the event log. The line comes from the same
saved CLI events, so it can lag by a few seconds and is empty where those events are not
available (remote sessions, older CLIs). A pending approval always replaces it.

Each tab tracks a resume mode (per workspace profile, overridable per tab):

- **New** — starts a fresh session with a generated UUID and Copilot-visible
  name when the installed CLI exposes `--session-id` and `--name`.
- **Auto-resume** — uses `--resume <id>` with the UUID assigned when the tab
  was created; older CLI versions that cannot accept a desktop-assigned UUID
  start a new session if no trusted id is known.
- **Continue** — always uses `--continue` (resumes the most recent session,
  preferring the current working directory).
- **Picker** — used by the "Resume session…" button; runs `copilot --resume`
  with no id, so Copilot CLI's own interactive session picker renders
  directly inside the xterm pane.

See `src/main/resume-args.ts`.

## Heuristics — read before relying on them

Desktop uses terminal output for approval badges and notifications. A separate
[read-only preview](docs/pending-edit-preview.md) requires a verified pending request
in Copilot CLI's own session records.

- **Approval-prompt detection** (`src/main/approval-heuristic.ts`,
  `detectApprovalPrompt`) badges a tab "needs approval" and raises a
  notification when recent output resembles a prompt (`"Allow ... ?"`,
  `[y/n]`, "Do you want to proceed?", etc.). It will both miss real prompts
  and misfire on unrelated text that merely resembles one.

Session IDs are never inferred from terminal output. Current releases receive
a UUID before launch, so untrusted terminal text cannot redirect later resume
or fork operations.

The resolver and real pty launch path are exercised against Copilot CLI in
local smoke testing. Approval detection still requires maintenance if the
CLI's human-readable output changes.

## Desktop updates

On installed Windows and x64 Linux builds, **Settings → Desktop updates** controls background
checks and downloads from GitHub Releases. The existing automatic check preference now also
downloads the installer by default. Checks run shortly after startup and every six hours.
Turn it off to use **Check for updates** and **Download** manually. Turning it off does
not cancel a download already in progress. A verified update stays pending until restart.

Desktop checks the download against the release metadata's SHA-512 checksum and checks
again before handoff. This detects changed bytes. It cannot authenticate the publisher
independently of GitHub or prevent a local process replacing the file after verification.
With notifications enabled, click the ready notification to open Settings. Desktop never
installs on ordinary quit. Choosing **Restart to update** or **Open installer and quit**
in Settings puts running local CLI sessions and side chats to sleep across all workspaces.
Desktop keeps the tabs and their saved conversation IDs. A tab without an identifiable
saved conversation starts fresh. Check the CLI's own history for missing conversations.
If Desktop cannot verify a side chat's fork, it stays asleep and you may need to fork it again.

Desktop asks once before interrupting possible work, discarding unsent input or disconnecting
remote tabs. Remote tabs do not reopen after the update. Cancel to leave sessions running.
If preparation fails partway through, tabs already asleep stay available to resume.
Finish reviews, meetings, chats and automatic tasks, and wait for session changes or
maintenance to finish before updating.

**WSL reviews on Windows.** If a Linux reviewer is active, Desktop asks you to finish
the review before installing an update. An idle review monitor can stay enabled.
See [WSL review limits and recovery](docs/workflow-followups.md#wsl-review-limits-and-recovery).

Before updating, review the list of affected terminal panes across all workspaces,
including hidden tabs and splits. **Cancel** leaves them running. Save input and
finish jobs first. Desktop cannot tell whether Windows PowerShell is idle.
**Stop terminals and update** may interrupt commands, and detached programs may keep running.

For Bash on Linux or WSL, Desktop checks for an empty prompt and no running or
stopped jobs before asking and again after you agree. New input cancels the attempt.
If any pane is busy or cannot be verified, finish the work or close it manually when safe.
SSH connections also need manual closure. Saved tabs return disconnected.
**Connect** starts a fresh shell. See [terminal shutdown and recovery](docs/workspace-terminals.md#updates-and-recovery).

- **Windows and AppImage** users can choose **Restart to update**.
- **Debian and Ubuntu** users can choose **Open installer and quit**. Desktop saves a
  verified copy in a new `Copilot-CLI-Desktop-*` folder under Downloads and opens it with
  your default .deb handler. Wait for Desktop to quit before approving the install.
  If the handler cannot install packages, open that folder in a terminal and run
  `sudo apt install ./Copilot-CLI-Desktop-*.deb` yourself. Reopen Desktop after installation.
  You can then delete the downloaded copy.
- **Unsigned macOS and other builds** use **View releases** for manual updates.

## CLI automatic updates

Use **Settings → CLI updates** to configure each CLI.

- **Copilot CLI** uses its own session-start update setting. The stable channel
  is the default, and the prerelease channel is available. Desktop re-detects
  updates and marks sessions still using an older version with **Old CLI**.
  Restart the session, or reconnect a remote session, to use the new version.
  Close running Copilot sessions before using the manual update action.
- **Claude Code** and **Antigravity CLI** use their native updaters where
  supported. Desktop allows native updates by default. Turning them off passes
  the vendor's opt-out to newly launched Desktop sessions and their child
  processes. Inherited environment settings, organization settings, and
  package-manager rules can also control updates.
- **Codex CLI** updates through npm at Desktop startup if you opt in and Desktop
  uses the matching global npm installation. It installs a newer stable version
  from your configured npm registry and verifies it before replacing the working
  package. Other installations use their usual update
  method, including Homebrew, the Microsoft Store, standalone installs, and
  pnpm. Leave the Desktop option off for centrally managed installs. If npm
  reports an error while Codex is open outside Desktop, close it and retry by
  restarting Desktop. Codex's own startup update prompts follow its own settings.

## Requirements

- Windows 10 or later, macOS 12 or later, or a 64-bit Linux desktop for the packaged application.
- Node.js 24 and pnpm 11.29.1 for source development and the CLI.
- The [`copilot` CLI](https://github.com/github/copilot-cli) itself to
  actually spawn sessions. On Windows it can also be installed or repaired from Desktop Settings using
  the official WinGet package. Verified npm installations remain
  supported for launch, but the desktop never runs npm lifecycle scripts to install one.
  On macOS and Linux, install it with npm or your package manager; the desktop reads your login
  shell's `PATH` at startup, so it finds what your terminal finds even when opened from Finder or a launcher.
  Neither is required to build, typecheck, or run the unit tests.
- Git 2.30 or newer, only for the Git panel (Git for Windows on Windows; on macOS, the Command
  Line Tools or Homebrew Git). Everything else works without it.
- On macOS and Linux, `curl`, for Copilot's browser and review-meeting helpers.

`node-pty` 1.x's native addon is built on `node-addon-api` (N-API), which is
ABI-stable across Node.js and Electron — no `@electron/rebuild` or other
native-rebuild step is required. This was verified in this repository's setup
by loading the package's prebuilt Windows binary both under plain Node and
under Electron (`ELECTRON_RUN_AS_NODE=1`) with no rebuild. node-pty ships prebuilt
binaries for Windows and macOS; on Linux `pnpm install` compiles it, which needs Python, `make` and a C++ compiler.

## Platforms

The features are the same on all three platforms, except:

| | Windows | macOS | Linux |
|---|---|---|---|
| Native local WSL workspaces | [Available](#wsl-workspaces) | — | — |
| [Desktop control](docs/desktop-control.md) | One physical desktop, per-app approval | — | Separate opt-in Xvfb display per native Copilot session |
| Copilot's browser and meeting helpers | `browser.ps1`, `meeting.ps1` (Windows PowerShell) | `browser.sh`, `meeting.sh` (`sh` and `curl`) | same as macOS |
| Shortcut key | Ctrl | Cmd. Ctrl keys go to the terminal except Ctrl+Tab and Ctrl+Shift+Tab, which switch sessions. | Ctrl |
| Saved secrets | DPAPI | Keychain | libsecret or KWallet; without one, saving is refused |
| Launch at login | login item | login item | `~/.config/autostart` entry |
| In-app updates | installer | not available unsigned: download from Releases | AppImage restart or .deb handoff to the system installer |
| Migration (Settings → Migration) | yes | no | no |
| Network shares in Git folders | refused | not detected (a network mount looks like a local folder) | same as macOS |

macOS builds are not signed or notarized unless the release has an Apple Developer ID, so
macOS asks you to confirm the first time you open the app (System Settings → Privacy & Security → Open Anyway).

## Development

See the [maintainer checklist](PROJECT_HEALTH.md) for test coverage, failure triage and the weekly review.

The proposed [task and automation workflow plan](docs/task-workflows-plan.md) covers attention, task outcomes,
durable handoffs, and opt-in GitHub follow-ups. It describes future work, not currently available features.

```powershell
corepack enable
corepack pnpm install
corepack pnpm typecheck
corepack pnpm test
corepack pnpm smoke
corepack pnpm start
```

Before pushing, run `corepack pnpm typecheck`. It checks the one-name-per-line import
convention in `src/main/main.ts`, `main-*.ts` and the main lifecycle test files
(`main-lifecycle*.suite.ts`), that `main-lifecycle.suite.ts` lists every area file, and
that `src/main/main-variables.ts` loads neither `main.ts`, another `main-*.ts` file nor
`electron`, before TypeScript runs. That file holds the variables the main process shares
(`desktopConfig`, `tabsState`, the windows and services), each with a setter: import them
from there, not from `main.ts`, and read them inside functions only. For a quick check while editing, `corepack pnpm check:imports`
runs those same tests without a build.

A call from a page to the main process is defined once, in the file of its area in
`src/bridge/`: `src/bridge/meetings.ts` goes with `src/main/main-ipc-meetings.ts`, and so on;
`settings-*.ts` are the calls of the Settings window. The file holds the type of the call in
its interface and, below it, the function the page calls, which names the channel. To add a
call, add both there and `ipcMain.handle` with the same channel name, written out in quotes,
in the handler file; `window.copilotDesktop` gets it from there. An event goes in the file of
the calls it belongs to. The preload scripts (`src/preload/*.ts`) put the parts together, and
the build bundles each into one file, because a sandboxed preload script can load nothing but
`electron`; so files in `src/bridge/` import types only. `src/main/ipc-channels.test.ts`,
which `corepack pnpm check:imports` also runs, fails when a channel called in `src/bridge/`
has no handler, a handler has no entry there, a name is used twice, or an event is sent that
no entry listens to. It does not check that an entry passes on the arguments its type names.

The styles of the app are in `src/renderer/styles/`, one file for a component or a group of
them (`git-panel.css`, `sidebar-sessions.css`, `settings-fields.css`, …). Put a rule in the
file of its component, or add a file. `src/renderer/styles.css` only lists those files, in
the order in which the rules apply; a later file wins over an earlier one, so add a new file
where its rules should apply. The build puts the files together into the one
`styles.css` the app loads. `scripts/styles-inline.test.mjs`, which
`corepack pnpm check:imports` also runs, fails when a file is not listed, is listed twice, or
does not end at the end of a rule. A file there cannot use `@import` or a relative `url(…)`.
A script that reads `styles.css` itself must call `inlineStyles()` of
`scripts/styles-inline.mjs` to get the whole stylesheet.

`corepack pnpm smoke` starts a short Copilot terminal session and checks that the process tree exits
on request. It skips if it cannot resolve a usable CLI version. The default check permits the `gh copilot`
fallback, which can download the CLI into the temporary profile. It does not wait for a prompt.

Use `corepack pnpm smoke --require-cli` to require an idle, empty Copilot prompt within 60 seconds
of launch. Install a direct executable or a verifiable npm shim first. An existing cached executable
also works. This mode never asks `gh` to install one. Both modes use a temporary trusted folder and
profile, point the model at loopback and send no questions. They exercise `node-pty` under Node.
The packaged Windows terminal uses a separate Electron helper.

On Windows, `corepack pnpm wsl:check Rocky10` runs an opt-in Electron check in a disposable Linux project. `corepack pnpm wsl:worktree-check Rocky10` checks, the same way, that a session started in an existing Linux worktree is a tab of the workspace it was started from. `corepack pnpm wsl:clone-check Rocky10` clones one small public repository into a disposable Linux folder through **Add workspace → Clone repository…**, with a disposable Linux home, and checks the confirmation, the added workspace, the refusals, **Cancel clone** and quitting during a download. It needs network access.
Replace `Rocky10` with your registered distribution name. It requires Linux Node.js 24+, Git and Copilot CLI.
It tests the Node.js version warning, picker retries, folder selection, file previews, Git approvals and
commits, terminal and CLI working folders, restart, restoration and process cleanup. It uses temporary
session storage and submits no prompts by default. Add `--meetings` to check hosting, joining, reviewer votes
and PR workflows with Linux Copilot, a mock model, a private Linux reviewer fixture and a Linux loopback forge.
For the hosted meeting, PR and delivery checks alone, use `--review-meetings`.
Use `--local-review` to run two real Linux Copilot reviewers against a large synthetic patch in a
repository with no remote. A loopback model verifies the snapshot before replying and voting.
For a **live, billable check** after building on Windows, run
`node scripts/wsl-live-review-check.mjs Rocky10` with your distribution name.
This uses the distribution's signed-in Copilot CLI with `claude-opus-5.5` and `gemini-4-neon`
at high effort. It sends a generated boundary-condition change from a temporary repository,
checks the host digest and both snapshot receipts, then removes the test checkouts.
Add `--past-eleven` to delay the single Gemini invocation by 675 seconds before launching Copilot.
That exercises both historical timeouts under a 20-minute setting. The delay is part of the reported elapsed time.
The check runs the Windows meeting and WSL worker code without opening the Electron UI.
Use `--meeting-chat` for two private Chat rounds and a direct invitation from a Windows host.
`corepack pnpm wsl:cli-invite-check Rocky10 claude` (or `codex`) sends a direct invitation to a real Linux
Claude Code or Codex in a private home, with a stand-in model. Codex runs with its default sandbox and has
to ask before the helper may leave it.
Set `WSL_CHECK_COPILOT` to the absolute Linux path of the Copilot version listed in the WSL toolbar
if your distribution defaults to a different version.

## First run and the credential vault

Choose a workspace folder from the main window, then open **File → Desktop
Settings** to rename a profile, configure its permission preset and resume
mode, select a provider, and save protected credentials. Paste only the value (for example
`sk-...`), not a `NAME=value` assignment. The desktop app encrypts each value
with Windows DPAPI (`safeStorage`) and decrypts it only for an authenticated
interactive Copilot session. Vault credentials are not exposed to renderers,
resource installers, or unrelated helper processes; fork helpers also receive
Copilot's secret-environment masking flags. An environment variable already
set on the machine always takes precedence over a saved vault entry.

The vault is global to the desktop app: a saved credential applies to every
workspace profile's spawned sessions, since these are process environment
variables, not per-project configuration.

## Tray, notifications, and workspace profiles

Closing the main window hides it while every session tab keeps running,
unless disabled in Settings. Use the tray icon to reopen the window, start a
new session tab, open Settings, or quit. Native notifications fire on
approval-needed, session-completed, and session-crashed (also toggleable);
clicking one focuses the window and the relevant tab.

Set launch options for all projects in **Settings → Workspace profiles →
Desktop defaults**. Newly added workspaces follow these defaults automatically.
Check **Use Desktop defaults for this workspace** to follow
those defaults while keeping the workspace’s saved launch settings. Uncheck it
to restore those settings or start with a copy of the current defaults, then
choose **Save profile**.
On upgrade, Desktop backs up the existing settings and keeps customized
values as workspace overrides. See [Desktop defaults, overrides and recovery](docs/workspace-defaults-plan.md).

Workspace profiles are keyed by normalized folder path and remember a name,
startup permission, default resume mode, launch profile, and the last set of
open tabs (title + deterministic session id + session-owned permission on
current Copilot versions) to restore next time that profile is activated.

**Add workspace** lets you open a project folder, clone a repository, create a **General** workspace
or, on Windows, open a [WSL workspace](#wsl-workspaces).
Choose **General** for work with no project behind it, such as investigating this computer. A general
workspace needs only a name: the app makes its folder in
`Documents\Copilot Workspaces`, and you can have as many as the workspace limit
allows. Git features are hidden for them. When the limit of 20 is reached,
general workspaces are dropped before projects, and a new general workspace
never replaces a project.

### Clone a repository

Choose **Add workspace → Clone repository…**. Paste an HTTPS or SSH clone URL such as
`https://github.com/owner/repo.git`, `git@github.com:owner/repo.git` or `ssh://git@host:2222/team/repo.git`.
You can also paste `git clone URL` or `gh repo clone owner/repo`. Desktop reads the address only.
The GitHub shorthand uses HTTPS. Leave out credentials, options, extra arguments and shell commands.

Choose a parent folder on this computer. The new folder defaults to the repository name.
Review the source and full destination, then choose **Clone**. The destination must be new, even
if an existing folder is empty. A verified clone appears in the sidebar. Choose **Start a session**
when you're ready.

Desktop uses local Git and your existing sign-in or SSH key. Use a direct URL without redirects or
Git address rewrites. If you cancel or the clone fails, check the reported folder for partial files
before retrying. Desktop leaves those files in place. It skips submodules, hooks and checkout
filters, so Git LFS files remain pointers.

On Windows, **Clone into** chooses where the new folder goes. **This computer** is the default. **WSL**
clones inside a distribution: choose the distribution and a Linux parent folder, review the source and
the new Linux folder, then choose **Clone**. The verified clone appears as a WSL workspace with no
session started. Git, the download and the checkout all run in Linux, so this needs Linux Node.js 24
or later and a Git version Desktop supports in that distribution.

- **Sign-in is Linux Git's.** The clone uses whatever credential helper or SSH key Git in the
  distribution is configured with, and Git cannot ask for a password. If that helper is the Windows
  credential manager, a Windows sign-in window may appear. Desktop starts Git without a login shell,
  so an SSH agent or proxy that only a shell profile exports is not seen, and a key with a passphrase
  usually fails. Sign in from a terminal in the distribution first.
- The new folder is created with access for your Linux user only (mode 0700).
- A parent folder whose path contains a colon or a control character is refused.
- **Cancel clone** asks Linux to stop and reports any folder with partial files. If the WSL connection
  is lost, Desktop cannot tell what is on disk: it names the folder to check and adds no workspace. If
  you quit Desktop during a clone, a partial folder may remain and nothing reports it.
- One clone runs at a time, whether on this computer or in WSL.

## WSL workspaces

On Windows, choose **Add workspace → WSL**, select the distribution, and browse from your Linux home folder.
You can also enter an absolute path such as `/home/sam/src/app`. Choose **Open WSL folder**, then **Start a session**.
Desktop remembers the distribution and folder. Opening a folder alone starts no agent.

Install **Node.js 24 or later** as `node` inside the distribution. For sessions, install and sign in to Linux Copilot CLI,
Claude Code, Codex, or Antigravity CLI there. Copilot needs support for `--session-id` and `--name`. Install Linux Git
2.30 or later for the Git panel. Browsing folders requires no agent CLI. You can use a WSL workspace without
installing Copilot on Windows.

**Configure Linux tools.** In **Add workspace → WSL**, select the distribution and expand **Linux tools and search path**.
You can edit this even when Node.js cannot start. **Recheck active tools** can start the distribution. It runs version
and help checks from `/` and shows the Linux paths, versions and unavailable options. If Node.js cannot run, fix it
first, then recheck and retry browsing.

1. In a WSL terminal, use `command -v node` or `command -v copilot` to find the installation you want. For nvm, add
   the actual version's bin directory, such as `/home/sam/.nvm/versions/node/v24.0.0/bin`. Change it again after
   switching versions. A shim that reads project files can choose a different version in a workspace.
2. Enter up to eight **trusted absolute Linux directories**, one per line. Use Linux storage and omit quotes,
   trailing slashes, `~` and shell expressions. Choose **Save paths** and confirm the directories. Programs there can
   run as your Linux user across all Desktop workspaces in that distribution. Settings stay on this PC, per WSL
   registration. Re-importing a distribution creates a new registration.
3. Desktop searches the directories from top to bottom, then `~/.local/bin`, `/usr/local/bin`, `/usr/bin` and `/bin`
   for the distribution's default user. The first executable wins. Copilot can fall back to `gh copilot --`. With
   the default path the Git panel can also try system Git if its first match fails. **Reset to defaults** clears
   the added directories, including a missing or broken path.
4. If the distribution is in use, its active path stays in effect for sessions, helpers and workspace terminals.
   Finish your work and restart Desktop to apply the saved path, or save again once those tools are idle.

Desktop launches agents and checks tools without loading shell startup files. The WSL workspace terminal starts
with the same search path, but its interactive shell can change it in `.bashrc` or `.zshrc`. Standalone WSL terminals
in Windows projects use their own shell settings.

- **Sessions** run in the selected distribution as its default user. Desktop checks the Linux CLI’s available flags,
  uses its sign-in and conversation store, and restores saved tabs in their original folder. Enter approvals in the CLI.
  The Windows credential vault, provider overrides and Windows helpers stay on Windows.
- **Starting and resuming.** After Desktop restarts, saved WSL tabs stay dormant until you choose **Resume session**
  or **Start session**, even if the distribution is running. Background checks only reuse an existing connection.
  Open the workspace, use **Rescan repositories** in Git, **Refresh** in Workspace Folder or **Reload** in File to reconnect.
  Use the **Sessions** panel for saved conversations. The native Linux picker can change workspaces and stays disabled.
  Desktop refuses a Linux Copilot CLI without `--session-id` and `--name`.
  If you changed folder with Copilot's `/cwd`, restarting the tab returns the session to the workspace folder. This
  needs a Linux Copilot CLI that supports `-C`.
- **CLI updates.** Live local tabs check the installed Linux CLI about every two minutes over the existing connection.
  **Old CLI** means a newer Copilot is installed. **CLI changed** means another version difference, including
  a Copilot downgrade. Open the session's WSL details for Linux update instructions and **Recheck Linux CLI**.
  Update the installation in that distribution, recheck, and restart the tab to use the new version. An in-place
  upgrade needs no Desktop restart. A disconnected tab has no current version check.
- **Names.** Leave a new Copilot tab unnamed to follow the Linux CLI's title. A manual Desktop name takes
  priority. Desktop reads the name only while the verified conversation is running and already connected.
  For a rename, it checks the Linux owner, folder, idle conversation and empty prompt, then verifies the typed
  `/rename` before pressing Enter. It leaves a draft alone if verification fails. Close a dialog or finish the
  current turn to let Desktop retry. Older or unsupported CLIs may keep their own name. Claude Code, Codex
  and Antigravity renames change the Desktop label only.
- **Connect to remote.** Select the WSL workspace and choose **Connect to remote**. Enter a Copilot remote
  session or task ID. The Linux installation must support `--remote` and `--connect`. The **Remote via WSL**
  badge identifies the connection. The remote host controls access. Workspace permissions, attachments, local
  skills and session helpers don't apply. Closing the tab disconnects the client. To reconnect, use **Connect
  to remote** again with the same ID. Desktop doesn't save or resume remote tabs.
- **Session history.** In **New tab → Sessions**, find a Desktop conversation by title, distribution or Linux folder.
  Choose **Open** to focus a running tab or **Resume** to restart a saved or closed conversation, even after Desktop
  restarts. Filter by a WSL workspace and choose **Continue most recent WSL session** to use the most recently
  active eligible conversation across all matching pages. You can narrow the results by CLI, status or collection.
  Listing saved details leaves stopped distributions asleep. Resume connects to the original distribution.
  If it fails, check that the distribution is available, open the original WSL workspace to reconnect, and retry.
- **Resume support.** Copilot CLI, Claude Code, Codex CLI and Antigravity CLI need a saved conversation ID and
  a verifiable record in that distribution's Linux store. Restore a missing linked worktree at its original path
  before retrying. Desktop won't substitute another folder, distribution or conversation. History covers tabs
  tracked by Desktop, excluding sessions closed before this feature or started outside Desktop. You can add and
  edit summaries in Sessions. To start with a copy of selected text, [transfer a session](#transfer-a-session).
  When closing a running WSL session, **Local summary** shows the first usable request and a recent
  reply when available. Close immediately to keep your existing note if no preview has arrived.
  Once a preview appears, closing saves the text you see. Cancel leaves the session and note alone.
  Closing never reconnects a disconnected session.
- **Model names and close previews** are off by default. In **Settings → Workspace profiles → Session history**,
  enable either action for a WSL workspace. Choose Linux Copilot CLI or GitHub CLI (`gh`) for sign-in,
  enter the GitHub host and username, and specify a Copilot model ID or `auto`. Choose **Save profile**.
  Both actions use the native Linux Copilot CLI, including for Claude Code, Codex and Antigravity chats.
  The wand and opening a close preview can send filtered excerpts to GitHub Copilot and use the selected
  account's quota even if you cancel. Filters can miss secrets. Automatic names stay offline.
  The preview starts locally and can update while the dialog is open. If a check fails or the model
  is unavailable, Desktop keeps the offline result. [See limits and test results](docs/wsl-session-model-check.md).
- **[Chat and meetings](#joining-meetings-from-wsl)** are available in shell-enabled sessions.
- **[Side chats](#side-chats-in-wsl)** fork a Copilot CLI, Claude Code or Codex session into a restricted pane in the same distribution.
- **WSL terminal** is the default shell in the Linux workspace or linked worktree. Choose **Windows PowerShell**
  for host commands. The launcher shows the Windows home folder where it starts. Your agent and Git panel stay
  in Linux, and the agent cannot control that Windows pane. A Windows project can still open a standalone WSL terminal.
- **Files** follows the workspace or linked worktree where the selected session started. Each File tab keeps
  its original checkout. Linux names are case-sensitive. A visible preview checks for edits every two seconds.
  A moved or deleted file loses its preview. If the connection drops, check the warning and choose **Reload**
  to reconnect. **Refresh** reconnects the folder list. Background checks leave stopped distributions asleep.
- **WSL previews** support files up to 2 MiB, including email (`.eml`), and local raster images up to 2 MiB
  each in Markdown. Symlinks, paths outside the checkout and remote images are blocked. Use **Quote in prompt**
  on selected code, text or Markdown **Source** in the session's docked viewer. See the [file viewer guide](docs/file-viewer-plan.md#wsl-files-on-windows).
- **Reveal in Explorer** selects a file on the Windows WSL share, even above the preview limit. **Open with
  default app** supports recognized documents up to 50 MiB. **Copy file** has the same size limit and also works
  for unsupported formats. If the share is unavailable or the path cannot be used on Windows, use **Copy path**
  to work with the file in Linux.
- **Git** uses Linux Git for status, diffs, history, branches, staging, unstaging and commits, including selected
  files. [Click a diff line](docs/git-panel.md#giving-context-to-copilot) to include it with your next Copilot CLI
  question. Other WSL CLIs use **Add to prompt** beside the selected line. In any of these sessions you can use
  **+** beside a line and **Add to prompt** to review your question and the code together before pressing Enter.
  A Git tab in its own window asks first, then adds its text to the idle Linux prompt for you to send.
  Review repository settings, includes and hooks before approving them. Approvals are separate for each
  distribution and folder. **↶ Discard** restores tracked files to the index and moves untracked items into
  [Linux recovery storage](docs/git-panel.md#discarding-changes). Find your copies under
  `~/.copilot-desktop-git-discarded` in that distribution. They stay until you remove them. Discard is unavailable
  in your home folder or a folder that contains it, and when your home folder path goes through a link. Untracked
  files on a Windows drive (`/mnt/c`) cannot be discarded. The folder picker notes these limits.
  The [Git panel](docs/git-panel.md) also syncs and publishes branches, switches and creates branches, and amends unpublished commits using Linux Git.
  For a stopped merge, **Add resolution request to prompt** prepares a draft in the active WSL Copilot session.
  [Review and send it yourself](docs/git-panel.md#resolve-with-copilot). Keep other sessions from changing the
  same files or staging changes until you have checked the result.
- **[Git → Turns](docs/git-panel.md#turns)** shows each captured Copilot prompt, the files that changed and their
  diffs for the selected repository or linked worktree. Snapshots require Linux Git 2.32 or later and are kept
  under `~/.copilot-desktop-checkpoints` in that distribution. A new Linux user or home folder gets a separate
  history. If you turn checkpoints off, deletion of an unavailable account's snapshots stays pending until
  Desktop can [retry under the original account and home folder](docs/git-panel.md#turns).
- **Skills** offers all nine [bundled skills](#bundled-skills-picker). Desktop installs them in the Linux CLI’s user skills
  directory when a session starts. The matching PR tools and state live under `.copilot-desktop-workflows` in
  the CLI home. Keep that home in native Linux storage. Desktop preserves edited and independently installed
  skills. The menu identifies entries it could not install. Restart existing tabs after updating Desktop.
- **Skills → Copy Windows skills to WSL…** copies selected personal skills once. In a running WSL Copilot
  session with shell access, select one or more skill folders directly under the Windows Copilot skills directory
  (`%USERPROFILE%\\.copilot\\skills` by default). Review the distribution and files before you confirm.
  Restart the tab, then run `copilot skill list` in a Linux terminal to check discovery and enablement.
  A successful copy alone cannot guarantee the CLI will use a particular rule.
- **Copilot, Codex, Claude Code and Antigravity** can [inspect and test a Browser tab](docs/browser-debug.md#native-wsl-workspaces)
  and [send commands to a WSL terminal](docs/workspace-terminals.md#native-wsl-workspaces). Open the tool in
  the same session and ask the CLI to use it. Select **WSL · distribution** to check availability. Restart the session
  after updating Desktop. Read-only and plan-mode sessions, remote sessions, side chats and reviewers do not receive these
  two helpers. The terminal helper also needs Desktop **Allow all** for Claude Code and Antigravity, and **Allow all** or
  **Allow terminal** for Codex.
  After `/cwd`, these helpers and the meeting helper work in subfolders of the same repository. Elsewhere they ask you to
  return with `/cwd` or restart the tab.
- **[Windows desktop control](docs/desktop-control.md#copilot-in-wsl)** is off by default. Enable it in Settings
  and restart a WSL Copilot session with shell access. Check the distribution, session, action and target in
  the Windows prompt. WSL sessions can use approved application windows only. Press Ctrl+Alt+Shift+X to stop.
- **Meetings** can be hosted or joined from a shell-enabled session. [Reviewers](#reviewing-code-and-prs-from-wsl)
  run in the session's distribution, in private Linux checkouts. Git and forge commands in the foreground use your Linux
  account and sign-in.
- **Worktrees.** In the new-session dialog, set **Start in** to **A new Git worktree**. Desktop creates the worktree
  and a branch of the same name with Linux Git, in `<repository>.worktrees` next to the main checkout. The session
  starts there as a tab of the same workspace, as it does for a project on this computer, and its tab shows the
  worktree's branch. The workspace must be the repository root, and repository Git settings that need review must be
  reviewed in the Git panel first.

  **Start in** also lists the repository's existing linked worktrees, up to 50, by branch. Choosing one starts the
  session in that folder, on whatever it has checked out, again as a tab of the same workspace. A worktree that a tab
  of the workspace already runs in is marked **used by** with the tab's name. The list is read from the files Git
  keeps, without running Git, so it needs no review and the workspace can be a folder inside the repository.
  Worktrees of a bare repository or of one with a separate Git directory are not listed, and **A new Git worktree**
  makes none for them: Desktop says so before anything is created. Open such a folder with
  **Add workspace → WSL**.

  A session in a worktree uses that folder for its CLI, its meetings and reviews, the files opened from its terminal
  and a Linux shell opened for it. The Git panel lists the worktree while a session runs in it and asks for a review
  of its Git settings there. The Files tab follows the selected session. Before each start, and before anything is
  read from it, Linux confirms that the folder is still a worktree of the workspace's repository; a tab whose folder
  is no longer one does not start and says so. Configured reviewers automatically receive requested
  changes from the session's worktree. Configured reviewers work in private Linux checkouts.

  **Checking worktrees.** Open the original WSL workspace, connect to the distribution and choose **Git → Branches**.
  The list shows linked folders, branches or detached commits, locks and the sessions using each folder, including
  saved tabs. **Created by Desktop** means Desktop has a verified record on this machine. An older checkout, a
  checkout created elsewhere or one with a similar name gets no cleanup permission from its name or a saved tab.
  **Inspect storage** on an unused linked checkout lists its `node_modules` and tagged cache folders with their
  sizes. In WSL this [report is read-only](docs/git-panel.md#inspect-storage-and-recover-selected-worktree-caches).
  A build outside Desktop can still need a folder that looks unused.

  **When a worktree session closes** in Settings applies to a new worktree's creating session. Selecting an existing
  folder under **Start in** never grants that session permission to remove it. **Keep the worktree** skips cleanup.
  **Ask every time** previews eligible removals. **Remove the worktree when nothing is lost** can remove an unused,
  clean checkout automatically. Closing the creator can reconnect to its distribution. If another session, workspace,
  terminal or File tab uses the folder, Desktop leaves it in place. Once those are closed, check it manually.
  Only close cleanup can also delete the original generated branch, and only at its starting commit when another
  branch contains it. WSL review and investigation sessions keep their worktrees on close.

  **Manual cleanup.** Select the repository in **Git → Branches** and choose **Preview cleanup**. Check the
  distribution, Linux path, branch and commit in the confirmation. Manual cleanup keeps the branch. Linux removal
  is permanent. Both methods keep changed or unverified checkouts, including staged, untracked and ignored files
  such as `.env`, submodules, locks and commits missing from every other local or remote-tracking branch.
  Stop external writers first. Desktop checks visible process working directories for the same Linux user and rechecks
  Git before removal, but cannot exclude concurrent changes by other programs.

  **Interrupted creation.** A timeout or dropped connection can leave Git running. Choose **Check again** under
  **Git → Branches** to inspect the recorded folder, registration, lock and branch separately. In the distribution,
  run `git worktree list --porcelain` from the repository and check the exact branch with `git branch --list`.
  Wait for Git to finish. Back up any files and commits before attempting repairs. If the checkout is complete,
  open it with **New session → Start in** and inspect `git status --ignored`. Desktop never adopts an uncertain
  attempt for cleanup, unlocks it or forces deletion. Once all traces are gone, **Check again** clears the entry.
  Submodules are unsupported. For large repositories, adjust **Worktree timeout (minutes)** in Settings.
- **Fan out into sessions.** Open the repository root or a linked checkout in WSL. In the sidebar's **More
  workspace actions** menu, choose **Fan out into sessions**. Preview the task, choose two to five Copilot
  sessions and check the distribution and folder. Desktop needs that many free tabs, Linux Copilot and Linux Git.
  Review Git settings in the Git panel if prompted. No remote is required. Every attempt branches from the
  workspace's starting commit. Uncommitted files stay in the original folder.

  Check each folder trust prompt yourself. If a number key dismisses the menu, wait for the task to appear
  before pressing Enter. If you control and trust all checkouts under `<repository>.worktrees`,
  you can choose to trust that parent in Linux Copilot. Desktop waits up to two minutes for an empty, ready prompt
  after launch. It never presses Enter. For a missed paste, use **Copy task** and check the draft before pasting.
  Submit each attempt separately.

  **Stop** prevents further attempts and allows an in-flight Git operation or session launch to finish.
  The report lists branches and paths, including checkouts left behind if launch fails. The shared sidebar label
  lasts until restart. Compare running tabs in the Git panel's repository switcher or compare committed
  changes with `git diff <branch-a> <branch-b>`.

  **Cleanup.** Each new fan-out session follows **When a worktree session closes** independently. Choose
  **Keep the worktree** before closing tabs if you want to inspect clean attempts later. A checkout with
  changes or unique commits stays in place. If no session started, inspect the reported folder under
  **Git → Branches**. Use **Check again** for an interrupted attempt or **Preview cleanup** for a verified
  checkout. To continue in a retained checkout, choose **New session → Start in**.
- **Automation** in WSL projects supports [rules for issue delivery, CI investigations and pull request reviews](docs/workflow-automations.md).
  Rules need Linux `gh`, signed in, and post as that account.
  For [issue delivery](docs/workflow-automations.md#issue-delivery), select **Copilot** explicitly. **Auto** is unavailable for this action in WSL.
  Automatic tasks, PR follow-ups, PR automation
  started from chat, project schedules and manual PR review tiers are unavailable. Use **Skills → review-meeting**, **review-and-fix-pr** or **deliver-pr**
  in the session to [start reviewers from WSL](#reviewing-code-and-prs-from-wsl).
- **File attachments.** Choose **New session with attachments** in the sidebar menu or use the paperclip in
  a running Copilot, Claude, Codex or Antigravity session. Browse the Linux workspace or the selected linked
  worktree, or choose local Windows files. When creating a new worktree, Desktop takes the files from the
  original workspace, including files Git hasn't tracked. Review the list before starting or copying.
  In the session, click the paperclip with the file count. At an idle CLI prompt with the cursor at the end,
  choose **Insert paths** and confirm. Desktop appends absolute Linux paths without pressing Enter.
  You can remove individual files before insertion, or edit the draft before sending it. The originals stay intact.

  Each batch accepts up to 10 regular files totalling 8 MiB. Use UTF-8 text or source without NUL bytes, or
  PNG, JPEG, GIF or WebP images with matching file extensions and signatures. Links, special files and Windows
  network shares are unsupported. Linux browsing uses the Files panel's folder listing limits. The numbered
  copies preserve the bytes and use simple names for paths with spaces or Unicode. Check each name beside
  its source before inserting. The CLI needs an idle prompt that Desktop recognizes and bracketed paste.
  These are file references. The CLI's permissions and model determine whether it can read or interpret them.
  It may ask for access outside the workspace. Desktop grants no additional permissions.

  Up to four batches per running process are kept in private Linux folders under
  `/tmp/copilot-files-…`. Other processes running as the same Linux user can still access them.
  Removing text from the prompt does not remove a copy. Copies are temporary and normally go away when
  the session exits, restarts or loses its attachment connection. Reattach files after resuming.
  A forced shutdown can leave copies behind. Remove only folders you know are no longer in use.
- See [usage tracking in WSL](docs/usage-ledger.md#windows-subsystem-for-linux) for supported sessions.

### Update skills and plugins in WSL

Open a workspace in the distribution you want to change. In **Skills → Manage skill packs**, check the
distribution, CLI and Linux skills folder. Choose a trusted pack JSON file and review the generated instructions.
To update a pack, remove the installed version first, then choose the new file. If the list reports edits,
back up the files and resolve conflicts before reinstalling. **Forget and keep files** only drops the receipt.
Reload skills or restart the session. Each installation applies to all projects using that Linux CLI home.

For native plugins, open **Settings → Copilot extensions → Refresh plugins**. Check the distribution and
Linux Copilot home. Enter a trusted plugin source to install, or a listed name to enable, disable or remove.
To update, remove the old plugin and install the updated source. Restart running Linux Copilot sessions.
If plugin management is unavailable, install or update Copilot CLI inside that distribution and refresh.
After a disconnect, inspect the installation before retrying. Repeat separately in each distribution.

Windows and Linux Copilot sessions use separate personal skills. Each uses its own `COPILOT_HOME/skills`,
normally `~/.copilot/skills`. A copied skill stays available to other workspaces using that Linux home until
you remove it. Changes on Windows do not sync. Desktop skips existing names in the Linux Copilot and
`~/.agents/skills` folders. Review and back up local edits before manually updating or removing a copy.
Keep both skills directories on their own filesystems. A link to the Windows folder can interfere with
Linux provisioning. If you use `copilot skill add` or custom directories, avoid duplicate names across
sources. Windows skill packs and Desktop-managed skills are excluded from the copy action.

Choose trusted folders only. Each folder needs a UTF-8 `SKILL.md` whose declared name matches its folder
(up to 64 lowercase letters and digits with single hyphen separators). Desktop copies supporting files
byte for byte, with mode `0600`. Check Windows paths, commands, line endings and script permissions before
using them on Linux. Links, hidden dotfiles, nested skills and reserved names are refused. Pick up to
12 skills, 64 entries and 4 MiB per batch, with up to 256 KiB per guide and 1 MiB per resource.

Desktop sends its bundled helper to Linux over a private `wsl.exe` stream. It installs no service in the distribution.
After moving a project or reinstalling a distribution, go to **Settings → Migration → Repair WSL workspace**.
Select the installed distribution and enter the project's absolute Linux path. Review the registration, Git trust
and saved tabs before confirming. A new registration detaches old tabs even if the distribution name is unchanged.

To [back up or migrate WSL profiles](docs/migration.md#back-up-and-restore-wsl-workspaces), include **Desktop
preferences and workspaces** in your ZIP. Copy or clone the Linux repositories separately. The ZIP excludes
Linux project files, credentials, trust, sessions, worktrees and running processes. Map each profile explicitly
when importing. Desktop checks the destination again before saving and leaves new sessions for you to start.

WSL profiles require this version or later. Earlier versions that check workspace settings open the configuration
read-only to prevent losing WSL profiles. Before downgrading, back up your settings and remove WSL workspaces
in a supporting version. Older ZIPs with no WSL definitions still import their other settings.

To test file copying after `pnpm build`, run `node scripts/wsl-file-clipboard-check.mjs <distribution>` on
Windows with a test distribution that has Linux Node.js 24 or later. The check creates a private folder under
`/tmp`, opens an isolated Desktop window and replaces the Windows clipboard with synthetic test data.

To test the browser and terminal connection of Codex, Claude Code and Antigravity, run
`node scripts/wsl-cli-tools-check.mjs <distribution>` the same way. It uses the installed Codex and sends no prompt to any model.

### WSL session toolbar

Select **WSL · distribution** in the session header to see which controls are available for your CLI and window.
**Show tabs** and **Hide tabs** toggle the tools panel. In a narrow window the panel can fill the session area.
Neither window width nor tab visibility changes which features the session supports.

In the main window, the branch icon opens **Git**, the globe opens **Browser**, and **↻** restarts the session.
The single speech bubble opens **Chat**.
The overlapping speech bubbles open [Fork into side chat](#side-chats-in-wsl) for a running Copilot CLI, Claude Code or Codex session.
Antigravity offers [Fork into new tab](#fork-an-antigravity-conversation).
You can also open the session in a separate window or close it. In the separate window, the globe brings the session’s browser page forward.
You can also choose **Restart** or **Return to main window**. Both windows offer **Skills**. Choose a skill, confirm that
the prompt is visible, add your request and press Enter when ready.

**Chat** opens a private conversation with the reviewers configured for this workspace. Start a regular
Copilot, Claude Code, Codex or Antigravity session with shell access and a connected meeting helper.
Install and sign in to the reviewer CLIs in that distribution. Chat uses the committed HEAD of the
trusted Linux Git root or selected worktree. Reviewers get isolated read-only copies, your questions
and recent replies. They receive no working changes. Restarting the tab or losing its meeting helper
ends the chat. If you switch conversations inside the Linux CLI, stop Chat yourself before starting
a new one. Desktop may not detect that switch. Open **WSL · distribution** for missing prerequisites.

The monitor button opens [Desktop control](docs/desktop-control.md#copilot-in-wsl) for eligible WSL Copilot
sessions. The tapping hand opens [Keep going](docs/keep-going.md) and [scheduled prompts](docs/scheduled-prompts.md)
in compatible Copilot sessions. In WSL, both require shell access and a connected helper for the conversation.

Copilot, Codex, Claude Code and Antigravity can inspect the page in **Browser**, run UI tests and read recordings you add to the prompt.
**Allow terminal** lets an eligible Codex session use its own WSL terminals. Claude Code and Antigravity need Desktop
**Allow all** for that. See which launches qualify for [browser](docs/browser-debug.md#native-wsl-workspaces) and
[terminal](docs/workspace-terminals.md#native-wsl-workspaces) access.

### Joining meetings from WSL

To host, choose **Skills → host-meeting** to invite people by ID, **co-work** to coordinate work, or
**review-meeting** to start the reviewers configured in Desktop. Describe the goal and send the prompt.
Manual meetings ask before sharing uncommitted Linux changes. Configured reviewers receive requested
changes automatically. Share the ID the host
returns. The meeting strip shows participants, reviewer status and the closing vote.

From a Windows or WSL host tab, open the meeting in the strip. Enter a role if needed, then choose
**Add session…**. Check the CLI, distribution, folder, title and conversation ID before you confirm.
**Decline** leaves the terminal untouched. After confirmation, Desktop sends a fixed invitation.
Approve the Linux shell command if prompted. The helper reads the invitation from that conversation.
Only a joined guest gets meeting messages. Sharing a patch still needs separate approval.

Direct invitations to Copilot require a running WSL Copilot tab with shell access, a verified CLI version and a
live conversation. Complete a turn, leave the prompt empty and idle, and stop Keep going. Busy tabs,
reviewers, automated tasks and tabs already in meetings are excluded. If a session declines, disconnects
or finishes without joining, check its prompt. Choose **Retry invitation** when the same conversation is
ready again, or select a new session. An invitation expires after five minutes.

**Add session…** also lists running WSL Claude Code, Codex and Antigravity tabs. Desktop types one line
with a one-time ID into the prompt and presses Enter once the prompt shows exactly that line. The agent
runs the command, and the session joins without a second confirmation. The line also asks the agent to
stay in its turn and follow the helper until the meeting closes.

- Desktop confirms the launch, not the conversation. These CLIs report no conversation change, so the
  invitation goes to the conversation on screen. After `/new` or `/clear`, that is the new one. After a
  typed `/resume`, restart the tab before you invite it.
- A busy tab is listed. Desktop refuses it when you select it and types nothing. It also types nothing
  into a prompt that holds text, or after a command such as `/model` until a turn ran or you pressed Esc.
- If the strip says **Check the prompt in that tab and press Enter**, Desktop left the line in the prompt
  because it could not see it there in time.
- The CLI may ask you to approve the shell command. The shell sandbox of Codex and of Antigravity blocks the
  helper, so they ask to run it outside the sandbox, for `accept` and again for `next` and `reply`. Answer in
  that tab, or allow the command for the conversation. Codex's automatic approval review can answer for you.
  A Codex tab started with **Never prompt** is listed only with the **Full access** sandbox.
- A session that cannot leave its sandbox, such as plan mode or a read-only sandbox, cannot run the helper.
  Its invitation ends as **Session finished without joining**.
- The seat belongs to the launch. Windows tabs of these CLIs use the meeting tools or **Invite outside agent…**.

You can also join manually. In a WSL Copilot CLI tab, type **"join meeting K7QF"** or **"join meeting K7QF as tester"** with the ID from the
host on this Desktop. Approve the shell command if prompted. The tab appears as a guest in the meeting strip.
For co-work, tell the attendee what you authorize it to change. In review meetings, it reviews only.
Reading an attached patch requires the host user's approval.

For Claude Code, Codex or Antigravity, ask the agent to run
`sh "$COPILOT_DESKTOP_MEETING_HELPER" join K7QF` with the host’s ID, optionally adding `-Role tester`.
Confirm the request in Desktop. Desktop checks the Linux process tree for each launch using `/bin/ps`.
For Copilot, it also verifies the session ID and current user request in Linux.
The temporary Linux helper asks for posts and sends replies during the same turn.
If the agent stops checking in, ask it to continue with `sh "$COPILOT_DESKTOP_MEETING_HELPER" next`.
Restricted Copilot sessions disable the shell.

**Copy WSL join request** copies the meeting ID and optional role as a message to paste and send in
a WSL Copilot tab. Claude Code, Codex and Antigravity use **Add session…** or the manual helper command
above. Desktop can verify their process tree, but it cannot read a typed request from their conversation.

Restart a tab that was open before the update or whose helper disconnected, then ask to join again.
The helper is tied to the conversation launched by Desktop. Switching conversations inside Copilot does
not transfer the seat. Closing or restarting the tab leaves the meeting. After leaving or being removed,
the attendee needs a new join message. Windows meeting credentials stay on the host.

### Reviewing code and PRs from WSL

Adding a reviewer in **Settings → Reviewers** lets it review code from any workspace and its
worktrees. Copilot CLI, Claude Code, Codex CLI and Antigravity CLI use the same rule.
The Linux host can share diffs, verified snapshots and selected new files without another prompt.

Install Git, Node.js 24 or newer and the selected reviewer CLIs in the session distribution.
Sign in there and open the Linux repository root or a linked worktree. Check the Git panel for
pending trust decisions. Windows coordinates progress, retries and cancellation. No matching Windows
clone, Windows Git, Windows forge login or Windows reviewer installation is needed.

- **review-meeting** copies the session commit and its history into a private detached Linux
  repository for each reviewer. Use `-Changes` to include a patch. Use `-RequireCode` to stop
  if the commit cannot be pinned. Otherwise reviewers can work from posts and patches only.
- **review-and-fix-local** uses the exact commit and verified staged, unstaged, combined and
  selected-file snapshot. It works without an origin and never fetches.
- **review-and-fix-pr** verifies an open same-repository PR on GitHub, Gitee, Gitea/Forgejo
  or GitLab. Use the canonical PR URL, fetch both branches and sign in with Linux credentials.
  For GitHub run `gh auth status` in the distribution. Linux reads review comments one page
  at a time, including on GitHub CLI 2.46. For other hosts configure a Linux Git
  credential helper or a host-bound token. The reviewers receive the full merge-base diff,
  prior feedback and read-only source access. They disclose checks they cannot run. The Linux
  worker posts and verifies tagged summaries. The foreground host runs checks and authorized fixes.
- **deliver-pr** in WSL requires **Copilot** and supports GitHub, Gitee and verified Gitea.
  Claude Code, Codex and Antigravity can participate in reviews, but their Linux helpers
  [cannot verify the original delivery request](docs/wsl-issue-delivery.md).
  Start on the remote target tip with matching fetch and push destinations and a new branch name. Begin the first line
  with `/deliver-pr`. Keep the original turn active through the vote, the helper's
  `pr-reviewers -Action before-push` check, PR creation and review.

Keep credentials out of Git URLs. Allow enough space in Linux `/tmp` for each private checkout.
Closing or restarting the host tab stops its reviewers.

## Background CLI

Run from the repository with `pnpm cli -- <command>`, or use
`copilot-desktop` after installing/linking the package as a CLI.

```powershell
copilot-desktop start .                          # start copilot for the current directory
copilot-desktop start D:\work\my-project --preset trusted-directory --resume-mode continue
copilot-desktop status
copilot-desktop status --json
copilot-desktop run . --prompt "Review this repository" --agent code-review --output-format json
copilot-desktop run D:\work\my-project --prompt "Fix the tests" --autopilot --max-ai-credits 5
copilot-desktop restart
copilot-desktop logs --tail 100
copilot-desktop stop
```

`logs` shows the last 80 lines by default. Use `--tail N` with an integer from
1 to 10000. While the controller runs, it keeps up to 500 recent lines from the
current session, including a prompt that has no final newline. After it stops,
the command reads up to 10000 lines from the current log file.

The controller state and private, 5 MiB rotating log live under
`%APPDATA%\copilot-cli-desktop\cli`. Its private HTTP control server uses a
random bearer token and listens only on `127.0.0.1`. Only one controller is
supported per Windows user; set `COPILOT_DESKTOP_CLI_HOME` to isolate state
for automation.

The `run` command uses Copilot's official programmatic `--prompt` mode and
inherits stdout/stderr so it can be composed with scripts. It also
protects configured token variables with `--secret-env-vars`.

**The long-running background controller spawns `copilot` as a plain piped child process, not a
real pty** (`src/main/child-process-pty-backend.ts`) — there is no terminal
UI attached to a detached background process to render into. `copilot`'s
actual behavior without a real tty attached is unverified here; for full
interactive TUI behavior, use the desktop app's session tabs instead. This is
a deliberate, documented simplification, not an oversight.

`corepack pnpm cli:smoke` checks for a controller state entry. If one exists, even a damaged file
or dangling link, it leaves it alone and skips discovery. Otherwise it checks for a usable direct
Copilot CLI in a temporary profile. It never contacts a controller or determines whether one is running.
The `cli-commands` tests cover start, status, logs, restart and stop using an isolated controller
and a local CLI fixture.

## Windows packaging

```powershell
pnpm pack:win   # unpacked application
pnpm dist:win   # NSIS installer
```

Artifacts are written to `release/`. Local builds may be unsigned. Whether a
tagged release is signed depends only on the GitHub Actions secret
`WINDOWS_CSC_LINK`, the certificate. When it is set, the workflow signs with it
and `WINDOWS_CSC_KEY_PASSWORD`. If the certificate cannot be used, for example
because its password is missing or wrong, the build fails and no draft release is
created. When `WINDOWS_CSC_LINK` is not set, the release workflow notes it, builds
an unsigned installer and marks the release "(unsigned)". The label stays
visible after either automatic or manual publication. Packaging audits the archive, native
`node-pty` addon, required executables, Electron fuses, and production-only files.

## macOS and Linux packaging

```bash
pnpm dist:mac     # dmg and zip, arm64 and x64 (on a Mac)
pnpm dist:linux   # AppImage and deb, x64 (on Linux)
```

Both run the same package audit as Windows. CI builds both, unsigned, on every push, and on pull requests from forks.

## Releases

A merge does not publish by itself. Everything on `main` ships with the next daily release, documentation included.
If a change needs a manual check before publication, follow the
[release hold and recovery procedure](docs/release-recovery.md) **before merging**.

For automatic daily releases, set both GitHub Actions repository variables
`RELEASE_ON_MAIN=true` and `RELEASE_AUTO_PUBLISH=true`. Every day at 12:17 UTC, CI tests the newest `main` commit
on all three platforms. The `release-main` job then cuts the next patch tag from that tested commit and starts the
Windows release workflow on the tag. Commits merged during the tests wait for the next release. Nothing is tagged
when `main` has not changed since the last tag, or when a newer tag already contains the tested commit.
The version change stays on the tag and never creates a push to `main`. GitHub can start a scheduled run late or
skip it.

For an urgent fix, merge it and start the same run by hand. It takes the newest `main` commit, tests it and releases it:

```bash
gh workflow run ci.yml --ref main -f release=true
```

Check that the `release-main` job ran. It is skipped, and the run still passes, on another branch or when either
variable is off. A manual run without `release=true` only tests.

If a test fails in one of these runs, rerun its failed jobs. If CI passed but a release build failed, rerunning CI
does not help. Rerun the failed jobs of the **Windows release** run. After a macOS or Linux failure, rerun that run
and then use `pnpm release publish <tag>`. Once `main` has a newer commit, an urgent release also replaces it.

GitHub suppresses push events from the workflow token. CI therefore dispatches the new tag explicitly.
If that dispatch fails, rerun the failed CI job. It reuses the existing tag for the same commit and
checks for a release run before dispatching. If a release run already exists, retry the failed jobs in that
run unless `publish` needs an expired Windows staging archive (see below).
To return to manual tagging, turn off `RELEASE_ON_MAIN`.

To start a release manually from the current `origin/main`, run the release script once.

```bash
pnpm release tag
```

With `RELEASE_AUTO_PUBLISH=true`, both automatically and manually created tags publish once all three
platforms pass verification. This applies to signed and unsigned builds. Pull requests and ordinary
manual workflow runs only check the build. To keep drafts for manual review, disable automatic tagging
and set `RELEASE_AUTO_PUBLISH=false` before pushing a tag. A queued run may already have the previous value.
To stop a pending publication, [hold subsequent releases too](docs/release-recovery.md#stop-publication).

For manual publication or recovery, use the actual tag from the release run. This command can publish a
draft even when automatic publication is disabled. Never use it for a read-only check.

```bash
pnpm release publish v0.1.221
```

`pnpm release tag` reads the highest version tag on origin and adds one (`--version x.y.z` picks a higher one). It works
in a throwaway worktree, never in your checkout, commits only the version change to `package.json` on top of main, and
pushes the tag without force. It refuses to tag the same main commit as the newest tag or release
(`--allow-same-base` overrides that), and `--dry-run` stops before committing. If another release takes the number
first, the push is refused; run it again for the next number.

Pushing the tag runs `.github/workflows/release.yml`, which builds the NSIS installer and puts it plus `latest.yml`
(required by the in-app updater) in a draft GitHub release. Notes for a new draft cover changes since the highest
published stable version. Without the `WINDOWS_CSC_LINK` certificate the installer is
unsigned and the draft's name ends in "(unsigned)". Then it dispatches `.github/workflows/release-unix.yml`,
which builds the macOS and Linux packages from the tag and adds them, with
`latest-mac.yml` and `latest-linux.yml`, to the same release. macOS builds are signed and notarized when the
`MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` secrets are set,
and unsigned otherwise. Each platform also uploads `SHA256SUMS-<platform>.txt`, made after checking its update metadata
against the built files.

Keep temporary release archives in GitHub Actions for **one day** (`retention-days: 1`). The Windows
`build` job stages `windows-release` for `publish` to download in the same run. macOS and Linux upload
directly to GitHub Releases. The installers, blockmaps, checksums and update metadata stay on the
release after the archive expires.

If `publish` still needs an expired `windows-release`, choose **Re-run all jobs** on the original Windows
tag run to rebuild the archive and retry publication. **Re-run failed jobs** skips a successful `build`,
and a new manual run only checks the build. If a higher version already has a draft or published release,
the order check blocks the old tag. Release a new version from current `main` in that case.

If the draft already has all the Windows files, `publish` skips the download even when macOS or Linux
files are missing. A partial Windows set requires manual repair of the draft or a new version.

The `finalize` job waits for the exact macOS and Linux run started by the Windows workflow. It allows up to three hours for
queueing and builds, without blocking other tags from creating drafts. The local command waits for the tag's own
workflows by event and commit. Both check every configured installer and blockmap, the version and file sizes in
the updater metadata, and the uploaded files' SHA-256 digests against each platform's checksum file. They recheck
the tag and the build runs before publishing. Only the highest published stable version becomes Latest.

If a build fails, the draft stays private. For a transient error, rerun the failed build jobs first. If only
`finalize` failed or was cancelled, `pnpm release publish` can resume after it confirms the order check, Windows
build and draft creation succeeded. It still requires successful macOS and Linux builds and complete files. If
the release is already public, including when publication finished while the command was waiting, the command
verifies the files and corrects Latest if needed. It never replaces the files. Use this command for a failure
after publication. A manual publication may also trigger a second macOS and Linux run that skips complete platforms.

Several releases at about the same time are kept apart like this:

- Runs from this clone and its worktrees take turns through a lock in the git directory. The lock is best effort: a run
  that loses it stops before writing. Other clones are not locked out; for them GitHub creates a tag name only once, and
  the release workflow refuses a tag that is out of order.
- A tag gets a draft only when it is higher than every release, its base (the commit the release commit sits on) is on
  main and contains the newest release's base, and its release commit changes only the version. Only releases count, so a
  refused tag cannot block later ones. A draft newer than the newest published release does not hide it: both are
  checked. For an existing release, the base is the parent of a single-parent commit that only sets the package
  version to the tag's version. Otherwise the base is the tagged commit itself, so its source changes are included.
- Do not delete or move tags. Before cutting a new release from current main, restore any missing published tag at
  its original commit. If the check names a published release built off main, merge its source into main first.
  For an off-main draft, merge its base into main or delete the draft. A broken or incomplete draft can also be
  deleted once a newer release exists.
- Files of a release are never replaced. A rerun of either workflow adds a platform's files only when the release has
  none of them, does nothing when it has the complete set, and fails otherwise for a person to repair.
- These checks apply to tags whose commit contains them. A release already in flight from an older commit, or published
  before the checksum files existed, finishes the old way; `pnpm release publish` cannot verify it.

The detailed DeepSeek Harness
comparison and every applicability decision are recorded in
[`docs/FEATURE_PARITY.md`](docs/FEATURE_PARITY.md).

## Live-verification boundary

Copilot CLI resolution and real pty startup are verified locally. Approval
prompt wording, every upstream provider account, and every possible resume
history remain dependent on Copilot CLI and account state. Pure logic
(permission-preset mapping, tab state, resume arguments,
provider environment, encrypted-vault serialization, and pty lifecycle) is
covered by unit tests and does not depend on a live account.

## License

This project is MIT licensed. See `LICENSE`.
