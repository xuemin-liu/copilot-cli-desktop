# Why WSL tasks and conflict prompts still need manual submission

**Keep both manual.** One confirmation lets you review the proposed text. The terminal can change before
it reads Enter, and a merge can pick up someone else's work after you confirm. These are independent
findings from [#983](https://github.com/xuemin-liu/copilot-cli-desktop/issues/983).
See [how to review a resolution request](git-panel.md#resolve-with-copilot).

## Free-form tasks

There is no general one-click task sender on either platform. **Fan out** prepares drafts. The native
task sender used by **Resolve with Copilot** refuses WSL. We tested whether the Git panel's screen
checks could safely submit arbitrary text instead. In the built app we passed harmless text to
`submitGitNotesRequest` at an idle, empty prompt. We let the paste reach the CLI and intercepted
every subsequent write, including Enter.

- **Input during paste.** Inject one Enter through Desktop's input handler before the CLI echoes the
  paste. On Copilot, Claude Code and Codex the order was **paste → automatic Enter → held Enter**.
  With Esc it was **paste → automatic Enter → Esc**. Esc came too late to cancel. A second Enter could
  answer a new question. We observed the writes and never approved a command.
- **Different text.** We deliberately substituted `Compare ab.txt` for `Compare a b.txt` during paste.
  All three displayed the changed filename and Desktop still attempted Enter. The default `pasteLanded`
  comparison removes whitespace. In a simulated terminal it also accepted a bare `[Pasted text #1]` and
  a matching suffix without evidence of clipping. The threshold is 60 non-whitespace characters.
  The default `taskPasteSequence` cut a 13,000-character input to 12,000 before verification.
- **Command syntax.** Pasting `!printf DESKTOPSTATE` switched all three to shell mode and Desktop withheld
  Enter. With `/help` it attempted Enter in Claude Code and Codex, even with Claude's command menu
  visible. It attempted Enter for `# sample` in all three and `& sample` in Claude Code and Codex.

A general sender would need to handle command prefixes, reject truncation, cancel on intervening input
and verify the complete text and recipient at submission. A screen match alone cannot guarantee which
prompt will consume the next key.

### Existing direct sends

- Git questions and fixes, and invitations to WSL Claude Code, Codex and Antigravity, use
  `runNotesRequestSubmit` with purpose-specific wording. It checks readiness before paste, then
  rechecks the recipient and screen. A timeout can leave a draft. A successful Enter gives no proof
  the model received it. Invitations to these three CLIs identify a launch. The conversation can change
  within it. Restart the tab after a typed `/resume`.
- WSL Copilot's direct invitations, [Keep going](keep-going.md) and [scheduled prompts](scheduled-prompts.md)
  use `pasteWslPrompt`. Desktop verifies the version, conversation and folder. It needs both an idle Linux
  log and an empty prompt on screen. The log alone cannot reveal a menu or draft. Before Enter it checks
  visible rows and clipping, the connection, a fresh idle reading at the same log offset, and absence of
  takeover or prior delivery. It then tracks a receipt. Inline Git questions can also require extra Linux
  evidence. At the time of this check, Copilot 1.0.129 fell outside the then-1.0.105 gate; the verified CLI is now
  1.0.129, with live workflow checks required for that version.

## Merge conflicts

In a disposable Ubuntu repository, a merge of `topic` into `main` stopped on `answer.txt`.

- A second Git process staged an unrelated `other.txt` in the same worktree. `HEAD`, `MERGE_HEAD` and the
  conflict list stayed the same. After resolving and staging only `answer.txt`, we ran `git commit --no-edit`.
  **Both files** appeared in `git diff --name-only HEAD^1 HEAD`.
- In a separate run, editing the conflicted file left `git status --short` unchanged. We then aborted and
  started a different merge. The branch and both tips changed, yet the status still read `UU answer.txt`.
- A linked worktree has a separate index but shares branch refs. We verified a branch created there was
  visible in the original worktree.

On Windows the native Copilot resolver checks readiness, waits 300 ms and rechecks the recipient
before Enter. It does not check the echoed text. `GitResolverClaims` blocks new panel writes to that
folder during the observed turn. The first return to idle releases the claim even if Copilot only
asked a question. Other terminals, sessions and editors can still write. WSL inserts an editable draft
from the panel snapshot. Its worker checks session activity for switch and discard and has no resolver
claim. An automatic resolver would need to coordinate writers and detect changes to the distribution,
worktree, branch, both tips, index and files throughout resolution, including before commit.

## Test coverage

Windows Desktop built from `a70b8bfd` ran the installed Linux CLIs in disposable Ubuntu 26.04.1 WSL 2
projects and profiles. Paste experiments used local test providers. For busy and permission checks
we also ran Qwen2.5-0.5B-Instruct locally. A test adapter sent the fixture question to the model and
translated only an exact, harmless marker command into a CLI tool call. The first three CLIs each
displayed an answer and a permission question in separate turns. We sampled readiness without
answering the question.

| Linux CLI | During inference | At a permission question | Empty Vim prompt |
| --- | --- | --- | --- |
| Copilot 1.0.129 | Blocked | Blocked, no recognized prompt | Blocked after Esc and after `i` |
| Claude Code 2.1.358 | Blocked | Blocked, no recognized prompt | Insert looked ready. Desktop attempted Enter after Esc |
| Codex 0.180.0 | Blocked | Blocked, approval detected | Blocked after Esc and after `i` |
| Antigravity 1.6.6 | Untested | Untested | Untested |

The first three blocked existing drafts and the tested `/model` screens. Antigravity stopped at sign-in,
where Desktop found no prompt. Simulated screens cover all four CLIs, including an approval appearing
after paste. We did not test signed-in cloud models, a second distribution or live Copilot 1.0.105.

### Reproduce without a model

The probe uses the Git line question handler and a simulated WSL terminal to print the actual write
order and decisions for altered displays. The Electron check uses a real stopped merge and a simulated
WSL session to verify a single editable insertion.

```sh
npm run build
node --import ./dist/src/main/fixtures/fast-sqlite.js scripts/wsl-task-prompt-probe.mjs
node scripts/git-panel-check.mjs --active-session
```
