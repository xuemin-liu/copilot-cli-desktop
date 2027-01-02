# Conversation Only

[Using the session toolbar and setting a default](../README.md#conversation-only)

Desktop reads the running CLI's own saved records. It keeps the view in memory and never writes
a second transcript or asks an AI to summarize it. Terminal rows help locate the native input area. Only
the CLI's structured records supply prompts and answers. You may see a short delay after sending a prompt
or receiving a reply. Desktop shows repeated submissions separately when the CLI records them separately.

A long turn can answer your questions before it ends. The reader shows those replies, slightly dimmed, below the prompt
they followed. They are saved assistant messages, not confirmed final answers. Tool output and reasoning stay hidden.

Use **Full Terminal** for an interaction you expected to see, for commands and tool output, or to check an incomplete
turn. The reader needs a recognizable input area with enough space above it. Scrolling back in the terminal,
opening a picker, or a change in CLI layout or language can leave the terminal visible. A question that is
itself a confirmed final answer appears in the reader. Type the reply in the same CLI input.

For a pending Copilot CLI file edit, [Preview proposed edit](pending-edit-preview.md) opens above the
native terminal. Review the request there and respond in the CLI. Closing the preview preserves your
Conversation Only preference. Questions and approvals still use the terminal.

## What each CLI can show

These rules apply to both local and WSL sessions. A missing completion signal leaves the answer unconfirmed,
even if an earlier reply looks like an answer. Earlier replies come from Copilot messages in the same interaction,
Claude Code text before a tool call, Codex commentary and Antigravity planner text. Replies to automated messages that
start their own turn stay hidden. A Claude Code notification that arrives during your turn is hidden, but the turn's
later replies still appear.

| CLI | Evidence for an answer | When to use Full Terminal |
| --- | --- | --- |
| GitHub Copilot CLI | A top-level prompt and non-tool final answer share an interaction ID, and the model call ends. | Older logs without IDs or final-answer markers, split messages without a complete answer, or ambiguous session locks. |
| Claude Code | The active parent chain links a user prompt to a message ending the turn without tools. The reader shows queued prompts and slash skills you invoke, including their arguments. Skill instructions and local commands such as `/model` stay hidden. | Missing parent or compaction links, incomplete skill records, skills with no recorded human origin, synthetic replies, or a missing PID/session record. |
| Codex CLI | A user thread records prompt events, an explicit final answer and a matching turn completion. Several prompts can share a reply. | Rollouts without turn IDs, completion events or final-answer markers, conflicting rollouts, or unclear rollback history. |
| Antigravity CLI | Native SQLite step payloads (`step_payload`, with `conversations_fts` fallback for stores without payload columns) match the trajectory steps. The last step of the turn is a completed non-tool planner reply. The latest turn also needs an idle summary row with no waiting steps and a matching `step_count`. | A legacy `.pb` store, an unsupported `step_format`, an image-only prompt without text, an unknown last step such as type 132, or a stale summary row. |

## Platforms and limits

- **Local Windows, macOS and Linux** use the running session's launch folder, identity and CLI store.
  Codex and Antigravity require proof that the process owns the store. Concurrent launches in the same
  folder can make that proof unavailable. Copilot needs an unambiguous session lock.
- **WSL on Windows** uses the existing Linux worker for the exact workspace or worktree. Linux must
  confirm the launch and the native session. Opening the reader does not start a stopped distribution.
- Remote sessions, side chats, reviewer sessions, stopped sessions and unverified histories use the terminal.
  Very large histories also fall back, including more than 300 turns, a message over 98,304 characters,
  or over 524,288 characters of prompts and final answers (counted in UTF-16 code units).
  Earlier replies use the remaining space, up to 2,000 of them. The oldest are left out first.
  Claude Code histories also fall back above 1,048,576 characters of prompts and replies, including earlier
  replies and abandoned branches.
  JSONL reads are limited to 128 MiB and 100,000 records.
  Antigravity's index and conversation database together are limited to 256 MiB including sidecars,
  with native step payloads limited to 1 MiB per prompt/reply step and 16 MiB in total.
- The reader displays text and code. It leaves embedded HTML as text, replaces images with their descriptions,
  and opens HTTP(S) links only on activation. Hover over or focus a link to check its destination.

## Verification

The feature was exercised with synthetic CLI records and terminal output. No live AI conversations were
submitted. The Windows Electron check uses the real session toolbar, xterm and Markdown renderer. It covers
all four CLI layouts, multiline drafts, multiple turns, working and interrupted states, permission requests,
questions, errors, keyboard input, switching mid-turn and replacing a session. The reader tests use
disposable stores and real child processes on Windows and Ubuntu under WSL. They also exercise the Linux
worker for all four CLIs. macOS and a separate Linux desktop were not tested interactively.

After a build, run `node --test "dist/src/main/conversation-*.test.js" dist/src/main/main-lifecycle-conversation.suite.js`
for the readers, interaction detection and session lifecycle. Run `pnpm conversation:check` for the isolated
Electron check. Screenshots are saved in `test-results/conversation-view/`.
