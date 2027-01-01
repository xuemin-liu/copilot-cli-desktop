# Git panel

The Git panel shows the state of the Git repositories in your project folder next to the session, so you can review what
Copilot changed without leaving the app. You can review changes, stage and unstage files, make local commits and hand context
to Copilot, including a failed pull for Copilot to merge and resolve. See the [plan](git-panel-plan.md) for what comes next.

Open **New tab → Git**, the Git icon in a session header, or **Ctrl+Shift+G**. Adding Git focuses the existing Git tab for the current owner or creates one. A session Git tab opens on its linked worktree. **Move to workspace** makes the selected tab available alongside other sessions. The shortcut selects Git or hides the panel when Git is already shown. **Hide tabs** preserves its state; its individual close button removes the tab. Reopening recovers the project's draft.

Each Git view retains its repository selection, commit draft, and diff selection when you switch sessions or projects. Git prompt actions automatically use the currently selected session; there is no destination picker. Open or resume a session in this window to use those actions. General workspaces explain why Git is unavailable in the launcher and do not create a disabled Git tab.

## What it shows

- **Repositories.** The project folder itself, or every repository found inside it (up to three folders deep, at most 25).
  Choose the repository name in the Git header to switch. The picker shows each worktree’s path, and the branch and change count stay visible when the picker closes.
  When more than one repository or worktree is discovered, **Overview** in the Git header opens a read-only **Repositories overview** that groups linked worktrees by repository where identity is known and shows each checkout's relative path, branch, and local change, conflict, loading, stale, needs-review, or unavailable status separately from clean. Selecting any checkout opens its detailed Git view while preserving per-repository drafts and selection behavior. The overview performs no Git writes and is unavailable while a Git write is running.
  Folders reached through links or junctions are not followed. If the project sits inside a larger repository, that
  repository is listed as "(parent)", unless it is your home folder or a drive root, which are ignored.
- **Changes.** Staged, changed, untracked and conflicted files for the selected repository, and the branch with its
  upstream and ahead/behind counts. The list updates a moment after a session's activity changes (for example when Copilot
  starts or finishes working), when the window regains focus, and every 20 seconds as a fallback. **↻** rescans the folder.
- **Diff.** Select a file to see its diff, coloured by line. Untracked files are shown as all-added. Binary files, folders
  and very large files show a notice instead of content. **Whole file** in the diff header switches between the changes
  with a few lines around them and the whole file with its changes in place. The panel remembers your choice.
- **Notes only.** Choose **Notes only** in the diff header, or above the diff of a file in a commit, to read the AI notes without
  the code. They follow the order of the code, and **Code** under a note unfolds the lines that it explains. A change without a note
  is listed as **Not explained**. Asking, **This is wrong** and the other note actions work as usual. The choice stays for every file
  and repository. To comment on a line, or to ask about code without a note, switch **Notes only** off again.
- **Whole file navigation.** Use **Previous change** and **Next change** beside the toggle to cycle through blocks of
  edits. A replacement counts as one change. The count follows you as you scroll. When no edit is in view, the
  counter shows the total. Next jumps to the first edit below and Previous to the last one above, wrapping at the ends.
  The bar beside the scrollbar marks additions in green, deletions in red and replacements in blue. Click a marker
  to jump, or click it again to cycle through nearby changes that share a marker. With the bar focused, use Up, Down,
  Home or End to navigate and Enter or Space to return to the selected change. Navigation works for staged and
  unstaged diffs in both docked and detached Git panels. Only displayed, numbered changes count. The panel shows
  at most 4,000 lines. If all edits fall outside the displayed portion, or a combined conflict diff has no numbered
  lines, the navigation controls stay hidden.
- **Keyboard and path filter.** Left and Right switch repository views. In Changes, filter by any part of a path, including the old name of a renamed file. Down from the filter opens the first match. Up, Down, Home and End move through files. Hold Ctrl (Cmd on macOS) to move focus without changing the selection, then release the modifier and press Space to toggle a file or Shift+Space to select a range in its group. Escape from the filter or a file clears the filter and returns focus to search. Group actions apply to the files shown in that group.
- **History.** Select a commit to see its message and changed files, then select a file for its read-only patch. Merge commits show changes against their first parent. At a shallow boundary, the message stays available and the panel identifies the parent needed to show changes. The latest commits, 50 at a time. Every page starts from the same commit. When the panel detects a new branch tip, History reloads from that tip. If fetching more ancestry changes the order of an existing page in a shallow clone, History restarts at the first page. **Load more** waits for the page in flight, so a double click never lists a
  commit twice or skips one.

Git shows the latest operation result for each repository beside the controls that started it. Expand **Git output** there to read the transcript when the command printed one.

## Staging and committing

- **Stage and unstage** with the **+** and **−** button on each file, or **Stage all** / **Unstage all** on a group. Folders of
  untracked files stage as a whole. A conflicted file has a **✓** that marks it resolved. Only the files you can see are acted
  on: when the list is cut off at 5,000 files, the group-wide buttons are disabled rather than doing half the job.
- **Several files at once.** Ctrl+click (Cmd+click on macOS) adds a file to the selection or takes it out, and Shift+click selects
  every file from the last one clicked to this one in the same group. While two or more are selected, a bar above the list
  says how many and offers **Stage** (or **Unstage**), **Discard** and **Clear**, and a file's own **+**, **−** or **↶** acts on
  the whole selection when that file is part of it. Changed and untracked files can be selected together; staged files are a
  selection of their own, and conflicts are marked resolved one at a time. Discard still asks first, and leaves out a selected
  file it does not apply to (the bar then says **Discard 2**, for example).
- **Commit** takes the message you type (Ctrl+Enter also commits) and records exactly that text, whatever it contains. It is
  refused, with a reason, when nothing is staged, the message is empty or conflicts are unresolved.
- **Commit selected staged files…** confirms the paths selected in **Staged** and creates a local commit with their staged
  versions and the message in the box. Other staged versions and unstaged edits stay available. Approved hooks can make
  their usual edits. If the commit lands and Desktop cannot safely synchronize the index afterward, it shows the commit
  and asks you to review the staged files.
- Git has to know who you are. If `user.name` or `user.email` is missing the panel says so and shows the two commands to run;
  it never changes your Git configuration.
- **Hooks.** A commit can run hooks from Git settings and hook files (`pre-commit`, `commit-msg`, and the few others a commit can
  trigger). A repository can arrive with hooks you have never seen, so the first commit lists them and waits for you to allow
  them. The approval prompt applies to the repository, branch, and staged changes shown when you asked Git to commit.
  If those change or you switch repositories, review the changes and click Commit again. Your approval is remembered for
  the hook files and configured commands, including global settings. Changes to either require fresh approval.
  A configured command may call an external program whose contents Desktop cannot check. Staging never runs hooks.
  Desktop also counts disabled event registrations for approval and pre-push checks. An empty event list clears a registration.
  On Git 2.54, conditional includes can change the hooks when switching branches or creating worktrees. Desktop refuses
  these operations when it cannot suppress hooks safely. Use Git 2.55 or later in that case.
- While a commit runs, expand **Live Git output** under the message box to follow the hooks. **Cancel** stops the whole process tree. If
  Git left a lock file behind after a cancel, the message says which file to delete; the panel never deletes it for you.
- Writes happen one at a time per repository. If another program (Copilot, an editor) is using the repository, the panel waits up
  to ten seconds for its `index.lock` and then says that another Git process is busy.
- Every write quotes the file list you were looking at. If the list changed in the meantime, the request is refused and the
  list refreshes, so a click can never stage or unstage a different file than the one you meant.

## Amending the last commit

**Amend last commit…** (or the **Amend the last commit** checkbox in the commit box) replaces the last commit with a new one that has
what is staged and the message in the box. The box is filled with the last message so it can be edited. It keeps the commit's
parent and author, and the history is no longer.

- **Only for a commit that exists only on this computer.** If any remote branch already contains it (`origin/main`, say), Amend is
  disabled and says so: rewriting it would need a force push, which the panel never does. Make a new commit instead. A merge commit
  is not amended from the panel either.
- **For the commit on screen.** Like a pull or a branch switch, an amend names the commit it was asked for. If another terminal
  or Copilot has committed or switched since, it is refused and nothing is rewritten, and the commit, the branch and the "not
  published" test are checked again right before Git runs, including after every wait for `index.lock`.
- **Hooks are treated like a commit's** and need the same approval, and `post-rewrite` (which Git runs after an amend) is among the
  hooks that are listed and approved.
- **If Git cannot answer, the answer is no.** A failed, timed-out or cut-short read of "is it published?" (or of whether the commit is a
  merge) refuses the amend rather than assuming the commit is local; the Amend control shows the error. A remote branch whose name merely
  ends in `HEAD` (`origin/feature/HEAD`) counts as a published branch. Only the remote's own `HEAD` pointer is ignored.
  In a single-branch clone, the fetch settings may omit another branch you publish. If Git cannot map its upstream
  to a tracking ref, Amend stays unavailable for that tip and its ancestors, even on another branch. You can still
  make a new commit and publish it. A tracking ref that is mapped but absent, as in a newly cloned empty repository,
  does not by itself block Amend.
- **The message is loaded whole or not at all.** The box is prefilled with the complete last message; one longer than the 100,000
  characters an amend accepts is refused ("too long to edit here") instead of being shortened and then silently saved that way.
- It needs something to change: stage files or change the message. A message-only amend works with nothing staged. Git's refusal
  to make a commit empty stays, except that an already-empty commit can have its message changed.
- The same checks as a commit apply: unresolved conflicts, an unseen staged submodule update, and Git needing to know who you are.

## Fetch, pull and push

In a WSL workspace the panel runs Git in the selected distribution, in the repository or linked worktree
shown in the header. Fetch, pull, push, publish, branch changes and amend use that distribution’s Git
configuration and repository approvals. Set up noninteractive credentials there. If Git needs you to
sign in or accept an SSH host key, do that in the distribution’s terminal, then retry.
If Desktop loses contact during a write, rescan and check the local and remote branches before retrying.
Cancelling a push cannot undo changes already accepted by the remote.

Switching branches opens a confirmation in Desktop and checks again for active sessions before changing
files. Git refuses to switch to a branch checked out in another worktree. To resolve a failed pull or
merge conflict with a writable WSL Copilot session, open the docked panel and choose **Add resolution
request to prompt**. [Review and send the request yourself](#resolve-with-copilot).

Under the branch name are **Fetch**, **Pull** and **Push**. Expand **Live Git output** beside these controls to follow a running command. **Cancel** stops the whole process tree. Two minutes is the limit.

- **Fetch** updates the remote-tracking branches from the branch's remote (or `origin`, or the only remote). It changes no file in
  your folder, never prunes (whatever `fetch.prune` says) and writes no tags. A fetch applies every `remote.<name>.fetch` setting
  the repository has, so one that would write anywhere but under `refs/remotes/<name>/` (a local branch, a tag, another remote's
  branches) is refused, and says which setting. The `↑` and `↓` counts update afterwards.
- **Pull** is fetch followed by a **fast-forward only** merge of the upstream, so it is available whenever the branch has an
  upstream, without a Fetch first; when the fetch finds nothing new the panel says "Already up to date." If the branches have
  each moved on, nothing changes and the panel says so. Git itself refuses a pull that would overwrite local changes. In both cases the panel offers
  a [resolution request](#resolve-with-copilot) for Copilot.
- **Push** sends the confirmed commit of the current branch to the branch of the same name on its upstream, with an explicit refspec,
  so a push the remote would have to overwrite is refused (the panel never forces, and ignores a configured `+` refspec). A branch that tracks a
  differently named branch is not pushed from the panel.
- **Publish…** replaces Push when Git cannot determine the upstream. Choose a remote and confirm to send the branch
  and set its upstream. A restricted fetch mapping may leave the upstream unresolved even after a successful publish.
  With a known upstream and no ahead count, Push remains available for the first commit in a clone of an empty remote.
- **A click is for the branch and commit on screen.** Pull, Push and the Publish confirmation carry the branch and its commit; if
  another terminal or Copilot has switched branches or committed since, the request is refused and nothing is sent, so a
  confirmation for one branch can never publish another. The check is repeated while the command runs: a pull looks again after
  its fetch and before every merge attempt, and merges the confirmed branch's own upstream rather than whatever is current; a push
  sends the confirmed commit by id, so a commit added a moment later stays local and shows as still to push.
- **Credentials are never collected.** Git runs with prompts off, so a remote that wants a password or a key passphrase fails
  within seconds with "Authentication required", and the message says to run `git fetch` once in a terminal. Credentials Git has
  saved (Credential Manager, an SSH agent) are used as usual. Unless you have set `core.sshCommand`, `GIT_SSH_COMMAND` or `GIT_SSH`
  yourself, SSH runs in batch mode, so an unknown host key or a passphrase fails instead of waiting.
- **Addresses are checked first, every time.** A repository chooses its own remote address, so before contacting one the panel
  resolves it (after any `insteadOf` rewrite) and refuses a network share (`\\server\share`, `//server/share`, `file://server/...`),
  a `name::address` helper such as `ext::`, an unknown protocol and a host that starts with `-`. Network commands may use only
  `http`, `https`, `ssh`, `git` and `file`.
- **Hooks are not run.** Fetch, pull and push run with the repository's hooks switched off. A repository with a `pre-push` hook is
  not pushed from the panel at all, so a check you rely on is never skipped silently; push from a terminal.
- Remote addresses are redacted (user names with passwords, tokens) before they reach the panel, a result or a log.

## Resolve with Copilot

The panel can prepare a request when a pull stops because the branches have diverged or local changes are in the way,
or when a merge stops on conflicts. The button is unavailable for a cherry-pick, revert or rebase. Those operations
have no `MERGE_HEAD` and need their own steps to finish.

**In WSL**, choose **Add resolution request to prompt** in the docked panel with a writable Copilot session active.
This adds an editable draft. Review and send the request yourself. Desktop does not lock the repository while
Copilot works. See [why confirmation alone is insufficient](wsl-task-prompts.md).

1. Pause other sessions and Git operations that could change the same work. Check the folder, branch, upstream
   and conflicts against the draft. Check `git status` and `git diff --cached` for unrelated staged changes.
   If the state changed, discard the stale draft, refresh the panel and prepare a new request.
2. Check that the terminal is waiting for a prompt, read the whole draft, then press Enter. If Copilot stops to
   ask a question, check the repository again before continuing.
3. Before pushing, check the final status, the files in the merge commit and the test results. An idle session
   can still have an unfinished merge.

**In a local session outside WSL**, the button is **Resolve with Copilot**.

- **The task** names the repository's folder, the branch, its upstream and what Git printed (redacted). It tells Copilot to:
  - merge (never rebase, force, `reset --hard`, discard or push);
  - stop and ask you before stashing, committing or discarding uncommitted changes that are in the way;
  - resolve every conflict, keeping the intent of both sides;
  - run the project's quick checks and commit the merge;
  - say what it kept from each side in every conflicted file.

  The panel names the folder because the repository you selected (often the main worktree) may not be the session's own folder.
  When it is outside, the button says so: Copilot may ask for permission to work there.
- **Sending.** Desktop checks for an idle, empty prompt and recent input before automatic submission. It waits
  briefly before sending Enter and then passes on keys you pressed during the wait. If the panel leaves a draft, review it and
  press Enter when Copilot is ready.
- **Which session.** The active session in this window, so the model is the one it runs. The button is disabled, with the reason,
  when there is no session here, or the session is read-only, a side chat, remote or not running.
- **While Copilot works**, Desktop blocks the panel's own writes to that folder, even if you reopen the panel.
  For a sent task, the block starts immediately and expires after a minute if no turn starts. For a draft it
  starts only when Desktop observes the turn. The block ends when that turn goes idle or the session closes.
  Other sessions, editors and terminals can still change the repository. Review the result before pushing.

## Discarding changes

Each row in **Changes** and **Untracked** has a **↶** button, and each group has **Discard all**. Discarding is the one action in the
panel that destroys work, so it is built around three promises:

- **You are asked first, in a native window** that lists the files (up to twelve, then a count) and says what will happen. Cancel is
  the default. Nothing is discarded unless you press **Discard**.
- **Desktop keeps recoverable copies.** In a WSL workspace, look in `~/.copilot-desktop-git-discarded`
  inside the distribution. Each folder has a `manifest.json` with the original location and a `files` folder
  with the saved contents. Copy them back manually to recover your work. Both tracked copies and untracked
  items stay there until you remove them. Desktop needs a private Linux home and a recovery folder outside
  the workspace. Untracked moves require the same filesystem, so a selection containing an untracked file
  on a Windows drive such as `/mnt/c` is refused before confirmation. The filename restrictions below
  also apply in Linux, including names like `con.txt`, colons and trailing dots or spaces.
- **In local workspaces** the recovery location depends on the file.
  - A tracked file goes back to its staged (or committed) version, and **a copy of what was on disk is saved first** under the app's
    data folder (`git-discarded`, in a folder named by the date and the repository, with a `manifest.json`). The message names the
    folder. The newest 30 copies are kept. The copy is taken from the file as it is when the discard runs, so work that was added
    after you looked is saved too. A file that changes while its copy is being made stops the discard.
  - Untracked files and folders go to the **Recycle Bin**, never deleted outright.
- **It is refused when it cannot be done safely**, with nothing changed:
  - while a Copilot session is working in the project (and re-checked after you answer, because a session may have started);
  - for a file that is too large to copy (25 MB, 200 MB in total), a link, a name Windows could misread (a reserved device name, a
    stream, `..`), or a path that resolves outside the repository. A **link or junction in any folder above** a file counts too
    (Git does not notice a Windows junction, so a restore through one would overwrite a file outside the repository);
  - for an untracked **folder that contains a git repository** (that would delete a whole history), a folder with more than 20,000
    items, and anything inside a `.git` folder. One failed preflight check stops the whole request. If a later move fails, check the result message for items already moved.
- **Waiting for another Git process does not weaken any of this.** A restore can wait for `index.lock` for seconds, so before every
  attempt the repository's settings, the session, and the paths are checked again, and the saved copy is renewed if a file changed
  (a copy made earlier is never trusted over newer work). Each untracked item is checked once more right before it is moved.
- Only the working-tree change is discarded: a file that is also staged keeps its staged version. Conflicted files, submodules and
  files that were only added with `git add -N` have no Discard button. The file list you were looking at is part of the request, so
  a list that changed (including while the window was open) is refused.
- If one untracked item cannot be moved (it is in use, say), the others still are, and the message says which failed. If Git cannot
  restore a tracked file, the message says so and names the saved copy.

## Turns

The **Turns** tab lists the prompts sent in Copilot sessions that worked in the repository, newest first. Open one to see
the files that changed between the start and the end of that turn, and open a file to see its diff.

![The Turns tab with one turn open, its two changed files, and the diff of one](turn-checkpoints.png)

- **Where the data comes from.** Desktop snapshots the working tree when Copilot records a prompt and again when
  the session becomes idle. It keeps the prompt’s first line and both snapshots outside the repository. Your commits,
  refs, objects and index stay intact. Reading a diff uses only the saved snapshots.
- **Linux projects in WSL.** Select the repository or the active session’s linked worktree in **Git → Turns**.
  Each distribution and workspace keeps its own history, grouped by working tree and session. Linux Git runs
  in the selected distribution. Its private store is under `~/.copilot-desktop-checkpoints`, outside the project
  and its worktrees. Use a physical Linux home directory owned by you. **Settings → Local storage** measures
  Desktop’s host data, including the host `checkpoints` folder. Linux snapshots are excluded from that total.
- **What a diff means.** It is everything that changed in the folder between the two snapshots, so the tab says
  "changes observed during this turn". Edits you or another session made at the same time are part of it. Edits made
  between two turns belong to neither.
- **What is in a snapshot.** Tracked files, and untracked files that are not ignored, as the bytes on disk (no
  line-ending conversion, and no filter program runs). Links, anything behind a linked folder, files over 25 MB,
  submodules and embedded repositories are left out; a turn says how many paths were left out. A file left out of
  only one of a turn's two snapshots (it grew past 25 MB during the turn, say) is listed as **not compared**, never
  as added or deleted. A change to the executable bit alone (`chmod +x`) does not change the saved file contents.
- **When a turn has no diff.** It is still running; the app closed or the session ended during it; another prompt
  started before its end was captured; or no snapshot could be taken. The reasons for the last one: the
  repository's Git settings need review (accept them in this panel first), it uses a sparse checkout, it has more
  than 60,000 files or 500 MB to snapshot, Git is older than 2.32, or the snapshot took over two minutes.
- **Missed Linux captures.** Desktop follows new prompts in the running CLI’s log. It does not delay input or
  reconstruct earlier turns. A fast turn may reach tool execution or finish while Desktop is still reading files.
  In that case, or if a later prompt overtakes the end snapshot, expand the turn for an explanation. An interrupted
  turn has no comparison. Stay in the selected checkout. Moving into another repository with `/cwd` can prevent
  capture. Desktop follows the conversation it launched. If you use `/new` or `/resume` inside the CLI, open the
  new conversation from **New tab → Sessions** to capture future turns. After a Linux connection is lost,
  restart the session to resume capture.
- **While a repository needs review.** The other tabs wait for you to accept its Git settings; Turns stays in view
  below the review card, because it reads the app's own store and not the repository. A turn taken meanwhile shows
  why it has no snapshot.
- **Which sessions.** Local Copilot sessions, including worktree sessions. Not side chats, remote sessions or other
  CLIs' tabs, and not a repository above the project folder.
- **How long turns are kept.** The newest 50 turns of a session and 200 of a repository, for 30 days, within 1 GiB
  for a repository. Turns of a session Copilot no longer stores are removed. In WSL, cleanup waits while the
  distribution is stopped or the account that saved the snapshots is unavailable.
- **Changing Linux accounts.** Each Linux user ID and home folder has its own history. After changing either,
  reconnect the workspace to start using the new history. Switching back reopens the previous history unless
  you requested deletion. If you moved your home folder, older snapshots can remain in
  `~/.copilot-desktop-checkpoints` under the new path. That folder can also contain current history for other
  workspaces. Deleting it by hand removes all of those snapshots.
- **Turning it off.** Clear **Settings → Turn checkpoints** to delete snapshots, including those in WSL.
  This can start a stopped distribution. If an account is unavailable, Desktop keeps its deletion request
  pending. To retry, restore the original distribution, default Linux user and home folder path, then turn
  checkpoints on and off again. Desktop also retries pending deletion before reusing that account's store
  and during routine cleanup. There are no background retries while checkpoints are off.
- There is no restore: Copilot's conversation cannot be rewound, so putting files back would leave it believing its
  edits still exist. Use the diff to copy what you need, or Git itself.

## Branches

The **Branches** tab lists the local branches of the selected repository, newest commit first: the current one is marked, and each
shows its upstream (`↑` commits to push, `↓` to pull, "no upstream", or "upstream gone") and its last commit.

- **Suggest name** fills the editable branch field from the first line of the repository's commit draft outside amend mode. If
  the draft cannot supply a name, enter a short **Task title** and click **Suggest from title**. The suggestion uses an established
  prefix when the local branches make it clear and checks for conflicts with local branch names. Draft names are kept per repository.
- **Create and switch** makes a branch at the current commit, without tracking anything, and moves to it. No file changes, so
  nothing is asked. The name is checked by the panel and then by Git (`check-ref-format`); a name that starts with `-`, contains
  spaces or `~ ^ : ? * [ \ .. @{`, ends in `.lock` or `/`, or already exists creates nothing.
- **Switch** changes the files in your folder to another local branch. Because that rewrites files, it is:
  - **refused while a Copilot session is working in the project** (one that is working, starting, waiting for you to approve
    something, or, with no activity signal, was active in the last minute), and you are not even asked;
  - **confirmed in a native window** that names the branches and how many uncommitted changes stay in the folder, and checked again
    after you answer, because a session may have started working while the window was open;
  - **refused by Git, with nothing changed,** if your uncommitted changes would be overwritten. The panel never passes `--force`,
    `--merge` or `--discard-changes`, and never creates a branch from a remote one by accident (`--no-guess`).
- Like a pull or push, a branch change is for the branch and commit on screen. If another terminal or Copilot has switched or
  committed since, it is refused and nothing moves, and it is re-checked right before Git runs (after the confirmation and on every
  wait for `index.lock`).
- The repository's hooks are not run by a switch (`post-checkout` is skipped), and submodules are not touched.
- Remote branches are not listed, and branches cannot be deleted or renamed here yet.

## Giving context to Copilot

Click a code line in the diff, then type a question such as **“Why is this code needed?”** in the CLI and press
Enter. The selected line is highlighted, and **CLI context** below the diff identifies it. Your next question automatically
includes the repository folder, file, staged/working-tree side, old/new line number and a short excerpt around that line.
To ask about a block, drag across the code instead. Desktop highlights and includes the selected rows with their
old and new line ranges, including in WSL Copilot sessions. Partial lines count as whole lines. Long excerpts are
shortened. Detached Git windows do not attach context.
Moving the pointer or scrolling keeps the selected reference. It clears after the CLI confirms that the excerpt was attached,
so later prompts do not reuse it. If context cannot be attached, the panel says so and keeps the reference selected.
**Clear**, closing the panel, changing files, repositories, sessions,
views or branches, or a changed diff clears it. No inline comment is required. Credential-like values and private keys are
redacted, and contents of files named for secrets are withheld, just as with **Add to prompt**.

Automatic context accompanies ordinary prompts in an idle Copilot CLI with bracketed paste enabled. Slash commands, shell
commands (`!`), approvals, the resume picker, and empty Enter presses keep their normal behavior. If prompt navigation or an
unrecognized editing key makes the caret position uncertain, that submission is left alone; a fresh prompt can attach context.

In WSL, the docked Git panel uses the active session in the same workspace and distribution. Desktop must recognize
an idle Linux Copilot prompt on screen before attaching a line. During a turn, or if the prompt is uncertain after a
command, Enter goes through unchanged. Use **Add to prompt** beside the selected line to paste the excerpt manually
when the CLI is ready. Other WSL CLIs always use that manual action. All eligible WSL sessions can paste diffs,
comments and commit-message requests for review. Send free-form tasks and conflict drafts yourself.
[Scheduled prompts](scheduled-prompts.md) and [Keep going](keep-going.md) have separate Copilot checks. **Ask**,
**Confirm & Send**, **This is wrong**, **Add notes** and **Explain all changes** send directly to an idle, empty prompt
of every CLI in a docked WSL session.

- **Add to prompt** puts the selected diff in the prompt box of the active session. Nothing is sent: review it and press
  Enter. The text is kept under 11,000 characters and says how many lines were left out. With **Whole file** on, it still
  adds the changes with their usual context, not the whole file.
- **Ask about one line.** Select **+** beside an added, deleted or context line, type your question and choose **Ask** or press Enter.
  Shift+Enter or Alt+Enter starts a new line. Esc cancels the edit.
  Desktop sends the question with the file, line number and nearby code to the active session, whichever CLI it runs. It uses the old
  number for a deletion. You can also open **✎** and ask without changing the saved comment. The question and answer
  appear under that line, in an existing matching thread if there is one. Choose **Ask follow-up** to continue or
  **Remove** to delete the thread. Desktop keeps these conversations in its app data, outside your repository.
  If a running session has no Git notes helper, **Ask** is disabled. When the shortcut says to read the
  reply in the CLI, Enter sends there directly. That shortcut does not create an inline conversation.
- **If Ask cannot send.** Use a docked Git panel with a running session on this computer or in WSL. Desktop checks the
  displayed diff and waits for the paste to appear in an idle, empty prompt before pressing Enter. If the prompt is
  busy or already contains text, your draft stays in the editor for **Retry**. If the diff changes, copy the draft
  and select the line again. If the panel says **Submission unconfirmed**, check the CLI prompt before retrying.
  A copy may already be there. Retry uses the original question so a late answer can still reach it.
- **After a WSL slash command.** Let the command finish and close any open menu. If Desktop can see an empty
  prompt but is unsure which conversation is active, **Ask** checks the running Linux session again. If the
  check fails, review the reason in the Git panel, return to the original conversation and choose **Retry**.
  Desktop never repeats the question automatically. The app log records which checks failed without including
  your question, notes, code or terminal text.
- **Review a question before sending.** Choose **Add to prompt** in the line editor to save a comment and put it with
  the selected code in the CLI prompt. Press Enter there to send. **Add comments to prompt** includes this comment
  again along with the others saved for the file.
- **Comments on diff lines.** Choose **Save** or press Ctrl+Enter (Cmd+Enter on Mac) to collect comments for later.
  A blank edit cannot overwrite a comment. Choose **Remove** to delete it.
  An existing comment shows **✎** and can be edited or removed. Comments collect under
  the diff with a count, **Add comments to prompt** and **Clear**. **Add comments to prompt** puts a numbered list in the
  prompt box, each item naming its line ("Line 45" in the new file, "Old line 12" for a deleted line) and quoting the diff
  line as it was shown. Nothing is sent. Choosing another file keeps the comments until you return. When a file moves
  between staged and working-tree changes, the selection and comments follow it. A comment with no unique matching
  line is shown below the diff and added to the prompt without a line number. Comments are dropped when the file is
  no longer changed. If the diff changes under
  them (Copilot edits the file, say), the bar says so and the line numbers may no longer match: check them before
  sending. Lines past the panel's 4,000-line display cap cannot be commented on. The list stays under the same 11,000
  character limit: the quoted lines are dropped first, then trailing comments, and the prompt says how many were left out.
- **Draft commit message with Copilot** (shown when files are staged) puts a prompt in the box asking for a
  conventional-commit message. It reads up to 30 staged diffs and shares the space between them; every other staged file is
  still named and counted in the prompt, and a note says if the file list itself was cut off, so a message is never drafted
  from part of a commit without saying so.
- Files that look like they hold secrets (`.env*`, `*.pem`, `*.key`, `id_rsa`, `secrets*`, `.npmrc` and similar) are named
  but their contents are never added, and comments on their lines are sent without the quoted line. Values that look like
  credentials in other files are replaced with `[REDACTED]`, in quoted comment lines too.
  This is a safeguard for the common shapes, not a guarantee.
- If the active session is open in its own window, the buttons are disabled: the panel lives in the main window.
- In a Git tab opened in its own window (↗ in the tools panel), these buttons and the resolve request first ask
  "Add this text to “session”?" in that window. Desktop then puts the text into the session's prompt box and never
  sends it: review it there and press Enter. This works for a session on this computer and in a
  [WSL workspace](../README.md#wsl-workspaces). For a WSL session, Desktop adds the text only while it sees an idle Linux
  prompt with no menu, approval or folder trust question open, and tells you to try again otherwise.

## AI Diff Notes (Notebook mode)

For notebook-style code review without cluttering source files with excessive comments, Desktop's Git diff panel lets
an eligible CLI session attach explanatory **AI Notes** directly to changed lines or small code blocks, stored outside
your repository under Desktop's app data. By default, Desktop asks the CLI to write in plain English. It asks for new
and refreshed notes to explain why the code matters first, and for replies to answer your question before giving reasons.

- **Add notes from the CLI or diff header.** Open a file in the Git diff panel and either ask the CLI (for example,
  *“add notes to the current file”*) or click **Add notes** in the diff header. The CLI inspects the diff via
  `COPILOT_DESKTOP_GIT_NOTES_HELPER` (`list` with the ID of your request, or `current`), adds focused notes for each
  distinct changed hunk or logical block (up to 50 notes per `add` call, splitting larger diffs across additional calls),
  skips code ranges that already have a current AI note, and leaves source files untouched. Line questions can coexist with AI notes on the same code.
- **Explain all changes.** Choose **Explain all changes** above the file list, or ask in the chat, for example *“explain all my
  uncommitted changes in the Git panel”*. No file has to be open. The session writes a short summary and notes for each file, staged and
  unstaged. **What changed** then shows the summary and how many changes the notes explain. One change is one unbroken run of
  added and deleted lines. **Not explained** lists the rest by file, also binary, withheld and too large files with the reason. Click a
  file to open it. The count comes from Desktop, not from the session. If the files change later, the summary says so. Staging alone does not count
  as a change, except for a renamed file, one that also has unstaged changes, or a new text file that Git treats as binary or that is
  close to the size limit of 512 KB. An edited binary or too large file, or one past the
  limit, is only seen by its size and time, so the summary then says that the files may have changed.
  From the chat, a session that runs in a linked worktree starts with that worktree. One request covers up to 300 files. With
  more than 50 changed files, choose **Check files** to count them.
- **Explain a commit.** In **History**, select a commit. It has its own **What changed** with a summary, a count and **Explain this
  commit**. You can also ask in the chat, for example *“explain the last commit in the Git panel”*. The chat can reach the last 10 commits of the
  repository that the session works in, and the button any commit. Open a file of the commit to read its notes on the diff and to ask about them.
  - Notes written before the commit move to it, with their conversations, when you open the commit in **History** or a session opens it. A
    note moves only if the commit contains its lines in exactly one place, no other note of the commit covers them, and they are no longer
    uncommitted, staged or not. In a file whose changes are longer than 4,000 lines this cannot be told. Others stay under **Changes**.
    The summary of the uncommitted changes does not move, because it can describe more than one commit.
  - Notes belong to one commit ID. An amended or rebased commit starts without the notes of the old one.
  - Each commit has its own notes limits. With more than 200 explained commits in a workspace, those untouched for the longest time lose their
    notes, but never one with a conversation or one that you opened since Desktop started.
- **Long diffs are read in pages.** The session is told how many pages there are and can only add notes to pages it has read.
- **Written for reading without the code.** Each note is asked to say in plain words what behaves differently now, what
  could break or who is affected, and which test or command was run with its result, or “Not tested”. The session that
  made the change knows this best. Another session can only report what it can see.
- **Look at something else meanwhile.** A request stays on the file, side and view you clicked. You can open another file,
  switch session, hide the Git panel or close its tab, also in WSL, and the notes are still saved for that file. The
  request ends when the session ends, when the workspace is removed or its WSL setup changes, or after 30 minutes without use.
- **Add notes sends the request for you.** The session writes the notes, so the request appears in its terminal like any
  prompt, and its usual approvals apply. In a docked panel Desktop types it and presses Enter by itself, for Copilot, Claude Code,
  Codex and Antigravity, on this computer and in WSL. It does so only when the session is idle
  with an empty prompt box, and only after it sees the request in that box. Otherwise the request is left in the prompt box
  and a message says why: the session is busy, the box already has text, the prompt could not be recognized, or the Git tab is
  in its own window. Press Enter to send it. If you switch session before Desktop presses Enter, nothing is submitted.
  Keys you type during this moment are passed on after the request, or shown above the terminal to copy if it could not be confirmed.
- **Find a conversation after an edit.** A note stays with its code when Desktop can verify the original lines or
  find a single exact match. Other conversations appear in collapsed groups below the diff. Expand a group to
  scroll through it separately. **Outside this view** offers **Show in Whole file** when Desktop can verify the
  original location. This jump leaves your saved view preference and any draft follow-up intact.
- **Reattach a conversation.** Expand **Check location** for changed or ambiguous code, or **Archive · missing code**
  for ranges that could no longer be found. Choose **Reattach**, select new or deleted lines, enter the first and last
  line numbers and check the preview. **Confirm reattachment** keeps the explanation and conversation together.
  After staging or unstaging, look for a group labelled with the previous side if a thread could not move with its code.
- **Outdated explanations are replaced.** When the explained code changed, a new note for those lines takes the old one's
  place and keeps the old text under **Previous explanations** (up to five). A note with a question, or whose code moved elsewhere,
  is never replaced. Reattach that one yourself.
- **Refresh notes** asks the session to explain uncovered additions and deletions. Current notes and possible matches are skipped.
  To update one explanation, reattach it first if needed, then choose **Regenerate** on the inline note. Questions
  and answers stay in place. **Previous explanations** holds up to five earlier versions. At that limit Desktop
  disables regeneration to keep every version. The same terminal checks apply as for **Add notes**. Start a new
  refresh if the diff changes or 30 minutes pass.
- **Clear notes and questions** asks you to confirm the count for the current side, including hidden conversations,
  archived notes and earlier explanations. The separate clear button for the previous side affects only that group.
- **Ask follow-up questions inline.** Click **Ask** or **Ask follow-up** on an AI Note, type your question and press
  Enter or choose **Confirm & Send**. Ctrl+Enter (Cmd+Enter on Mac) also confirms. Shift+Enter or Alt+Enter starts
  a new line. Esc cancels the question. The same checks apply as for a line question. **Add to prompt** is offered in
  a Git tab in its own window, on this computer and in WSL, and beside **Confirm & Send** for Claude Code, Codex and Antigravity. Use it if Desktop cannot
  recognize the prompt box of a newer version.
- **Say what is wrong.** Choose **This is wrong** on an AI Note or a question, write what should happen instead, and choose **Ask for a fix**.
  The session checks your point, changes the code only if you are right, runs the tests that cover it and answers on the note. It is told not to
  commit or stage. The note then moves to the changed lines with a new explanation, and the earlier one stays under **Previous explanations**.
  Desktop only moves a note to lines that the current diff shows. If the answer names no such lines, the conversation stays readable below the diff.
  - This works for every CLI on this computer and in WSL.
  - A session that can only read files refuses, such as a **Restricted** one, one started in plan mode, a side chat or a reviewer.
    Desktop does not see a mode that you change inside the CLI.
  - On a commit, the fix is made in your current files. The commit and its note stay as they are.
- **Keep a draft.** A follow-up you have typed stays on its note while you look at other files.
- **Waiting for a reply.** A sent question stays pending until the CLI calls the Git notes helper’s `reply` command
  with the thread and question IDs. A reply printed only in the terminal cannot update the panel. If the helper fails,
  you can ask the same session to retry the helper call or remove the pending question. If that session's tab is closed,
  the question says so. Remove it and ask again.
- **New conversations in WSL.** **Add notes** and **Ask** keep working in the same tab after `/new`, `/clear` or `/cwd`. Browser,
  terminal and desktop tools still need the original conversation there.
- **When the limit is reached.** A workspace holds 500 notes and a file 100. A new note then takes the place of the oldest AI
  note without a conversation in another file. Conversations are never removed for you. If only those are left, the panel
  says so, and **Review conversations** shows them by file, where you can clear them.
- **Only you remove a conversation.** The CLI can delete its own explanations when asked, but not a note with questions.
- **Host and WSL workspaces.** Supported for eligible sessions of Copilot, Claude Code, Codex and Antigravity on this computer
  and in WSL, where the CLI must be a Linux version. A Git tab in its own window puts its requests into the prompt box
  for you to send, for WSL sessions as on this computer.
  - Codex in WSL and on Windows uses its own notes tools, because it blocks the shell helper or asks before each use. If Codex
    did not accept them when it started, the panel says so in WSL, and on Windows Codex falls back to the helper. Update Codex
    or check its MCP support, then restart the session. Deleting a note needs your approval.
  - Notes do not work in WSL with Claude Code’s shell sandbox (`/sandbox`) or Antigravity’s `--sandbox` option, or in a
    session that started in plan mode or with a read-only sandbox.
- **Privacy and safety.** Notes never modify source files. Sensitive paths (`.env*`, `*.pem`, `*.key`, etc.) and
  multiline private keys (classified independently across old and new file streams) are withheld/redacted from diff
  excerpts, stored quotes, note text, and prompts. All note content is rendered as plain text.
- **Large files.** Leave **Whole file** off to annotate a small change anywhere in a large tracked file. Host and WSL
  verify the changes and their context against a separate whole-file Git read. The panel still reads up to 512 KiB
  and shows up to 4,000 lines. Verification reads up to 8 MiB, with at most 512 KiB per line and fewer than one
  million rows. Each scan has a 15-second Git timeout. Queued note requests can wait for a scan and its cleanup.
  Untracked files use the same preview in both modes. If the selected diff is too large, try staging a smaller change.
- **When code is withheld.** The panel explains why. The helper's `current` result has `diff: null` and a
  `withheldReason` such as `whole-file-truncated` or `snapshot-mismatch`. Only a sensitive path sets `sensitive`.
  A display, verification or annotated-output limit sets `truncated`. Never guess missing anchors. Previously
  redacted notes have no saved quote. They stay on their original lines while those lines remain visible and
  redacted. Desktop can compare a masked quote in place, but it never uses one to move a conversation automatically.
- **Retry verification.** If Git could not read the file or the two reads disagree, choose **Rescan repositories**
  (↻) to retry even if the file has not changed. A staged copy and its modified source can share line numbers.
  In that case the helper reports `ambiguous-lines` because a note could point to either file.

## Worktree sessions

A session started with **Start in: A new Git worktree** in the new-session dialog runs in a separate
worktree. The choice starts from the project setting **New sessions work in an isolated Git worktree by default**,
and each new session can choose either way. **Start in** also lists the repository's existing linked worktrees,
read from `<repo>\.git\worktrees` without running git (each must pass the checks below, and the project folder
itself is left out); a session started in one runs there with no new worktree, and its restarts and restores go
back there while the folder is still one of the repository's worktrees (otherwise they start in the project
folder). A session in a new worktree runs in a
linked worktree beside the repository (`<repo>.worktrees\<name>`; the desktop names it
`desktop-<session title>-<6 hex>`, which is also its branch). The desktop learns where a session runs from
the session's own event log and checks it on disk, without running git: the folder's `.git` must be a file
naming a git directory under `<repo>\.git\worktrees\<name>`, and `<repo>` must lie inside the workspace
folder. Then:

- The session's tab and sidebar row show the branch as a chip (**⎇ name**); the tooltip has the folder.
- The Git panel lists the worktree as a repository of its own, marked **(worktree)**, with its own changes,
  diffs, commits and branches, and selects it when that session is active. The main repository stays in the
  list; choose either. A worktree is listed for as long as a session reports it and the folder is still a
  worktree of a listed repository; a removed worktree drops out at the next refresh.
- The **Branches** tab ends with the repository's worktrees (`git worktree list`): branch, folder, and
  whether one is the main worktree, detached, locked or prunable, and which session uses it.
- **Remove** requires a clean, unused linked worktree with a verified merge. The row shows why it is eligible
  or what blocks it. An ordinary merge is verified by ancestry against the default branch (`origin/HEAD`,
  else a local `main` or `master`). The confirmation for this path warns that ignored files, such as build
  output, `node_modules` and local `.env` files, will also be deleted.
- For a named checkout whose original commit is outside the default branch's ancestry, the panel can verify a
  merged PR on its GitHub origin. The PR must match the checkout's exact tip and branch, belong to the same
  GitHub repository, and have landed in the verified default branch. The row links the PR and its target branch.
  Use **Check GitHub** to prioritize a row the automatic lookup could not verify.
  This path requires GitHub CLI access and a current origin tracking ref. Fetch origin and check again if the
  tracking ref is stale. Missing or conflicting evidence, an explicit revert of the merge, and untracked or
  ignored files block this path. For a verified PR, move any local files you want to keep before checking again.
- The main worktree, the worktree shown in the panel, locked or prunable worktrees, and worktrees in use are
  blocked. An unknown session folder can also block removal. The confirmation is explicit in both cases.
  The panel rechecks the checkout and its files after confirmation, and Git removal is never forced.
  Removing the worktree keeps its branch and saved session history.
- Closing the tab of a session the desktop started in a new worktree removes that worktree as
  **Settings → General → When a worktree session closes** says. By default: without asking when it has no
  uncommitted changes (files Git ignores do not count, and are deleted with it), deleting its `desktop-*` branch
  too when every commit on it is also on another local or remote-tracking branch and keeping it otherwise; after a
  confirmation when it has changes, moving the folder to the Recycle Bin. A locked worktree, an existing worktree
  the session was started in, and one another open tab runs in or was started in are left alone.
- On Windows, macOS and Linux, a clean file list can still hide a paused rebase, patch application, merge,
  cherry-pick, revert or bisect. Desktop checks the session worktree's own Git metadata and relevant shared
  locks, including after a confirmation or a wait for cleanup. If an operation appears unfinished or the
  check is inconclusive, Desktop skips removal. Run `git status` in the indicated worktree and decide whether
  to finish or abort the operation. Stop other programs writing to the checkout before closing it.
  Those programs can still change Git state between a check and removal. If cleanup stops after a move
  to the Trash or Recycle Bin, check the reported registration and restore the folder to its original
  location before resuming work.

A worktree shares the main repository's settings and hooks but is reviewed on its own: if the
repository's config names programs, the worktree asks for the same review before it is read.

### Inspect storage and recover selected worktree caches

In a WSL workspace, inspection is read-only and runs in Linux. It needs an open connection to the
distribution and never starts one. Linux refuses a checkout that an open session of the same workspace
runs in. The panel also hides the button for a checkout used by a saved tab or a session of another
workspace. A linked checkout with Git settings of its own must match the reviewed repository,
or the report asks for a review.

**A complete WSL report does not mean the folders are idle.** Inspection does not check Desktop's
WSL terminals. An external build can close a dependency between steps and open it again after a
check. In [tests with a running build](wsl-worktree-cache-check.md), Linux allowed a move while a
file was open. The next write went into recovery and the next compile failed at the old path.
Confirming the folder and its size cannot prevent that race. Desktop leaves WSL caches in place.

On this computer, an open WSL session or a session
whose folder is unknown can also block a check, even for a different workspace.
On macOS and Linux, inspection is read-only. Moving caches requires Git 2.36 or newer and
a local fixed NTFS drive on x64 Windows. Git 2.30–2.35 still supports read-only inspection.
A typical pnpm or workspace installation that uses junctions or
links to a shared store stays read-only.

Select the repository in **Branches → Worktrees**, then choose **Inspect storage** on an inactive
linked checkout. It can have local changes or an unmerged branch. Inspection only runs on request.
**Cancel** stops a scan and **Dismiss** hides a snapshot. Inspection never moves or changes files.
**Remove** is a separate operation that removes the entire eligible checkout.

The report checks **top-level directories only**. It skips directories tracked in either HEAD or
the index and requires Git to ignore the directory itself. An internal `.gitignore` that ignores
the contents alone does not qualify. The two types of candidate are

- `node_modules` beside a `package.json`, with a local npm, pnpm or Yarn install marker
  (`.package-lock.json`, `.modules.yaml`, `.yarn-integrity` or `.yarn-state.yml`). Recreating
  dependencies requires the project's package manager.
- Other directories with a regular `CACHEDIR.TAG` starting with the standard 43-byte signature.
  Check that the tool can rebuild the data. A tag alone cannot prove this.

Expand **Excluded** to see why other folders, including untagged build output, were left out.
Sizes estimate logical file data per folder. Hard links count once per folder and may share
storage elsewhere. Links and junctions are skipped without counting their targets. These
estimates cannot predict free space. Unknown reparse points, nested repositories, unreadable
entries and unsupported files prevent a full measurement of the affected folder. The scan
is bounded to 256 top-level folders, 250,000 entries, 64 levels and 60 seconds. A partial
report is marked incomplete. A failed verification or timeout can prevent a report entirely.

#### Move selected caches to recovery

1. Close shells, editors and any other processes using the worktree. Desktop checks known
   sessions, terminals and reviewer locations. It checks directory use and open files again
   before a move, but cannot detect every external process or loaded module.
2. Inspect storage and select up to eight folders you know how to rebuild. Nothing is
   selected by default. An incomplete scan, a link or junction inside the candidate, a
   file with a hard link outside the candidate, an environment file or an ambiguous name
   prevents a move. Multiple hard links entirely within one cache count once.
3. Choose **Move selected to recovery…**. Check the checkout, selected folders, sizes and
   recovery path in the confirmation window. **Cancel** is the default. A selection expires
   in five minutes and can be used only once, even if you cancel.
4. Desktop rechecks checkout registration, Git trust, HEAD, the index, ignore rules,
   ownership and the selected files. It refuses an uncertain result or a worktree that is
   busy, locked or changed. Recovery requires space beside the checkout, outside any
   enclosing repository and away from a drive root. It stops at the first failure. Check the
   list of moved and remaining folders, then inspect again before another attempt.

**Recovery does not immediately free disk space.** Desktop moves each selected folder intact
into a new `Desktop cache recovery-…` folder beside the worktree. The recovery folder has
private permissions. Moved files retain their existing permissions. The panel shows the logical
bytes moved and lets you copy the path. There is no automatic reinstall, deletion or cleanup
of recovery folders, even if the worktree itself is later removed.

To restore, close any tools using the checkout, open the recovery folder and move the original
folders back. Never overwrite newly generated files. To reclaim disk space, verify that you
can rebuild what you moved, then dispose of those recovery files yourself. You can find
previous recovery paths by inspecting the same checkout again or looking beside it in
File Explorer. The `restore.jsonl` journal records the checkout and planned folders before any
move, then records each success. After an interruption, check which folders are actually present
in both locations. A planned entry alone cannot tell you whether the move finished.

## Repositories that need review

A repository's own settings (`.git/config`) can make Git run programs: clean filters, `core.sshCommand`, credential
helpers, hook settings, a custom excludes or attributes file, includes, URL rewrites and similar. Because opening a repository you did not
create can then run something, the panel does not read such a repository until you have looked at those settings.

It lists them **in full** and offers **Trust this repository**. Trusting accepts the whole value of every setting, so nothing is
shortened: a long run of spaces, a line break or an invisible character is spelled out in ⟦ ⟧ marks, so a command cannot hide
behind padding. A setting longer than 8,000 characters cannot be trusted from the panel at all; inspect it in a terminal. Your choice is remembered for that folder and those exact settings; if
they change, you are asked again. The standard Git LFS settings do not need review.

A repository whose `.git` points at a network share, links elsewhere, or names objects outside local storage is shown as an
error and is never opened. This is checked again before every command, not only when the panel opens.

## Requirements and limits

- **Git for Windows 2.30 or newer** on the machine. Without it the panel says so and the rest of the app is unaffected.
- The panel runs Git only while it is open and its window is visible. Hiding the window to the tray, minimizing it, or
  closing the panel stops all of it; a Git tab in its own window keeps refreshing while that window is on screen.
- A session popped out to its own window has no panel. The Git tab itself can open in its own window (↗ in the tools
  panel). Its commit message drafts move with it, however that window is closed, and so do saved diff comments and Amend.
  Amend stays only for the commit and branch it was turned on for: if either changed while the tab moved (another
  terminal committed, or switched to another branch at the same commit), Amend turns off and says so. While a commit,
  sync or other Git write runs, the tab does not move and its window does not close.
- A very narrow window gives the panel the whole area instead of squeezing the terminal; closing it returns the session.
- A sidebar summary is not in the panel (it would need
  Git to run in the background while the panel is closed, which the panel deliberately does not do).
- Pull changes the files in your folder. The panel does not check whether a Copilot session is working there; a fast-forward only
  touches files that differ between the two commits, and Git refuses it when a local change is in the way.
- Git reads your identity from its configuration, not from `GIT_AUTHOR_NAME`-style environment variables, which the panel
  deliberately does not pass on to Git.
- Submodules are not listed (reading them would run Git inside another repository). If a submodule update is staged, Commit is refused
  with the paths named, instead of including changes the list never showed; unstage it or commit from a terminal.

## Checks

- `pnpm git:check` runs the real main process and the real bridge against throwaway repositories.
- `pnpm git-panel:check` renders the real panel in Electron against a real service and saves screenshots under
  `test-results/git-panel/`.
- After building, `node scripts/git-panel-check.mjs --refresh-notes` checks long threads, independent scrolling,
  view changes, reattachment, regeneration and selective clearing with a simulated CLI response.
- After building, run `node scripts/git-panel-app-check.mjs --questions` for local Copilot or
  `node scripts/wsl-workspace-check.mjs Rocky10 --git-questions` for WSL Copilot. Both checks use a local model fixture
  and the real reply helper for added, deleted and context lines and a follow-up. Replace `Rocky10` with your distribution.
  The WSL check also resumes a conversation and asks again after a slash command. Use a CLI without background
  workflow polling, such as Copilot CLI 1.0.128, for that regression check.
- On Windows, `node scripts/wsl-cli-notes-check.mjs Rocky10 claude` checks **Ask**, **Add notes**, **Explain all changes** and
  **This is wrong** with the installed Linux Claude Code, and `… codex on-request` or `… codex never` with Codex. Use `Windows`
  instead of the distribution for the CLI on this computer. Only the model is a stand-in.
- On Windows, `node scripts/wsl-workspace-check.mjs Rocky10 --git-prompts` checks cursor context and **Add to prompt**
  with Linux Copilot and a local model fixture.
- `pnpm git-panel-app:check` starts the whole app with a real Copilot CLI session and checks the header button,
  `Ctrl+Shift+G` with the terminal focused, persistence across a reload, the narrow-window takeover, and that the terminal is
  never remounted. It starts a real session, so like the other real-session checks it is run by hand.

