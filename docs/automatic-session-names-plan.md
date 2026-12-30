# Automatic names for new sessions

Agreed in review meeting DCWB with Claude Code and Antigravity CLI.

## When to name a tab

Name an eligible tab once, after the first useful request finishes and the session returns to idle.
Until then, show the project or CLI name. A long first turn keeps that placeholder. For example,
“hello there” can wait. After “Fix login redirects” finishes, **Fix login redirects** is a useful label.

Opening a tab can precede the request by hours. Enter can answer an approval or select a command.
Use the completed turn and verified history instead. Run the wand's local extraction and validation,
with a stricter filter for greetings and generic fragments. Ranking and filtering are heuristic.
The manual wand remains available for a different title, including optional model assistance.

## Launch and lifetime

- Only **New session** can opt in, including attachment and worktree variants. Require a blank
  original name and a fresh launch. A typed name matching the placeholder is still deliberate.
  Copilot's default `auto-resume` qualifies when it starts a new conversation without a stored ID.
- Never opt in automation, including scheduled runs, rules started manually, workflow deliveries
  or reviewers. Exclude workspace startup, fan-out, remote, side chat, import, agent switch, explicit
  resume picker and restored sessions. Keep intent out of saved tabs and shared dialog options.
- Track the running process and its first conversation. An explicit rename or wand request takes
  priority, including a same-text edit. Stop on success, conversation switch or process exit. Save
  the chosen label. Restarting before the first useful request ends the attempt as well.

## Timing and verification

1. On host Copilot use the completed user turn from the event log. A failure or abort can report
   idle without a final answer. On other CLIs and WSL require observed work followed by idle.
   Preserve the work signal across approval pauses. A turn too quick to observe may have to wait
   for the next one.
2. Wait for the first conversation ID. Coalesce activity notifications, allow a short settling
   interval and retry a missing transcript or transient binding once. When an edit or recalled
   prompt might have submitted a command, wait out the existing two-second rename guard before
   checking the conversation. An explicit resume or changed ID ends naming. A newer turn
   invalidates the old request. Window changes and transient failures leave later turns eligible.
3. Verify the live tab, workspace, CLI, process and conversation before and after reading history.
   On WSL use only an existing worker for the right launch and verify linked worktree membership.
   Only the validated title returns from Linux.
4. Apply a Desktop label of up to three words and 40 characters. Copilot's native name takes
   precedence whenever available. Keep the existing Copilot name polling active so even a late
   native name replaces the fallback. Automatic naming never sends `/rename`, queues a command,
   clears input, changes a branch name or consumes model quota.

## Checks

Use the automatic title coordinator and lifecycle tests for launch eligibility, delayed discovery,
turn timing, manual preemption, restart, close, and host and WSL support across all four CLIs.
Exercise local-only selection with the title and summary tests. Run the WSL client and Linux session
tests in a distribution to verify worker behavior against a live, isolated Linux process.
