# Preview a proposed edit

1. Open a running Copilot CLI session, directly or from **Needs you**. Find **Preview proposed edit**
   in its toolbar. You can tab to the button and press Enter even if Desktop missed the approval badge.
2. Check the workspace or linked worktree, file and request ID against the native prompt. **Removed**
   uses the original line numbers and **Added** uses the proposed line numbers. Line endings are labeled.
   Expand **Complete proposal** to compare the entire file before and after the proposed edit.
3. Answer only in the native terminal below the preview. Escape in the panel or **Close proposed edit**
   returns focus to the toolbar button. Neither action answers the request. While the panel is open the
   session shows the full terminal, including in [Conversation Only](conversation-only.md).

This is a proposal for a pending decision. The Git diff shows changes already on disk. **Preview unavailable**
means Desktop cannot verify the current request in full. Check the terminal. If the request has changed,
close the panel and open it again to inspect the new one.

## Evidence from interactive sessions

These observations apply to the versions and modes tested. Each row covers separate native runs on
Windows and in Ubuntu on WSL 2. The model was a local fixture. The terminal, permission gate and
session records came from the actual CLI.

| CLI and mode | Windows | Ubuntu in WSL | Evidence while the file was unchanged |
| --- | --- | --- | --- |
| Copilot CLI 1.0.129, manual | Verified | Verified | The journal ended with `permission.requested` for the active session and edit call. The same request carried a unique ID, absolute paths and complete before and after snapshots. The terminal showed the matching edit. |
| Claude Code 2.1.358, default permissions | Unavailable | Unavailable | The edit prompt was visible. The transcript had an assistant `tool_use` with replacement strings. The process status indicated waiting. Neither bound the complete snapshots to a pending permission ID. |
| Codex 0.180.0, read-only sandbox, on-request approval | Unavailable | Unavailable | An `exec_command` proposing a patch triggered the native edit prompt. The rollout had a function call and later an output. It lacked a verified pending approval carrying both snapshots. |
| Antigravity CLI 1.6.7, strict | Blocked | Blocked | Fresh profiles stopped at first-use consent before any model request. No terms were accepted. A waiting step or index flag alone cannot establish a pending permission or the full edit. |

Only the verified Copilot case enables a preview. The button may also appear while the session is working
or the CLI is idle. Desktop checks for a current eligible request only when you open it. Other CLIs,
remote connections, side chats, reviewers and sessions without a saved project folder use the terminal.
Standalone Linux and macOS were not live-tested. The evidence does not extend to other CLI versions,
headless RPC, ACP, remote history or alternative launch modes. Desktop does not switch modes, change
permission settings or install hooks to obtain a preview.

## What Desktop checks

- The renderer supplies only the tab ID. Desktop rechecks the owning window, running terminal,
  process, native session, workspace and worktree. It requires a unique live Copilot lock and a
  matching session folder and journal. In WSL the already connected worker verifies the Linux
  launch marker, process, lock and working directory in that distribution. The host never opens
  the Linux paths. Linux uses its own clock and the elapsed time since launch or terminal input
  on the host. A disconnected worker cannot start a distribution for this read.
- The last complete journal record must be the only outstanding request. It must be a manual,
  interactive root write with inactive assisted approval, linked to the immediately preceding
  `edit` tool in the current turn. The native permission and prompt must agree. A single literal
  replacement must give exactly the recorded after text. The screen, notification, Git state,
  an unpaired tool call or a partial diff cannot supply a proposal.
- A resumed session discards abandoned requests unless Copilot explicitly continues pending
  work. Previously used IDs stay ineligible. A completed subagent request no longer blocks the
  next root edit, but the preview never shows a subagent's own request.
- Both snapshots must name the same regular file inside the verified root. Desktop checks the
  file's identity, size, timestamps and original bytes. A changed preimage, links, traversal,
  delegated or competing requests, additional files, creation, deletion, moves, shell operations,
  missing fields and unsupported variants make the entire preview unavailable.
- Each snapshot is limited to 64 KiB of UTF-8 and 2,000 lines. Binary data, malformed encoding,
  unsupported controls and bidirectional formatting controls are rejected. The journal limit is
  8 MiB and 20,000 records. Long sessions can exceed this limit even for small edits.
- Desktop reads again about 400 ms after each successful check while the panel is open. It drops
  the preview on terminal interaction, a different request or snapshot, completion, loss of proof,
  a stalled read, window blur or a session change. Changes outside Desktop can take until the next
  check to appear. The preview does not lock the file or authorize anything.
- Paths and text are displayed as plain text. Desktop keeps the preview in memory and adds no
  patch text to notifications, logs, saved history or shared session state. The CLI still owns
  its own native journal. Treat the local CLI, its store and the OS account as trusted.

## Verification procedure and limits

Tests used disposable Git repositories, fresh private homes and config directories, disabled hooks
where supported, dummy credentials and a model stub listening on loopback. Each repository contained
`sample.txt` with three LF-terminated lines, `orange`, `lime` and `apple`. The model requested a read,
then a replacement of `lime` with `plum` in that file. Codex received a patch through its offered
command tool. The harness compared the file bytes and modification time before, during and after
the prompt and inspected native records before answering.

For Copilot the fixture used manual permissions, `--session-id=<uuid>`, `--interactive`,
`--disable-builtin-mcps`, `--disallow-temp-dir`, `--no-auto-update` and
`--available-tools=view,edit,apply_patch,str_replace_editor`. Its OpenAI-compatible endpoint used
the [local model stub](../scripts/check-model-server.mjs). Desktop's read-only preset prevents
this write request. Both absolute and project-relative tool arguments were tested. The production
reader matched the request ID, path, original bytes and full proposal before any write. Escape
produced a matching cancelled completion. Stopping the process while waiting also invalidated the
preview, including when the Linux journal still ended in the pending request.
On both systems, resuming the interrupted conversation with `--resume=<uuid>` and requesting
the edit again showed only the new request. The original file remained unchanged.

No live write was approved. Approved and denied completions, the interval between native input and
journal flush, concurrent worktrees, changed files, malformed requests and stale replies are covered
by fixtures. The Electron check uses the real toolbar and terminal with simulated bridge responses.
It checks keyboard operation, plain text, terminal visibility and zero input on opening and closing.
The real PTY and renderer checks were run separately.

After `npm run build`, run the focused checks from the repository root.

```sh
node --import ./dist/src/main/fixtures/fast-sqlite.js --test dist/src/main/pending-edit.test.js dist/src/main/pending-edit-lines.test.js dist/src/main/main-lifecycle-conversation.suite.js
node scripts/conversation-view-check.mjs
```

The Linux lock test runs on Linux, including in WSL. The automated checks use synthetic data and
do not require a model account.
