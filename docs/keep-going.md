# Keep going

Some agents stop after one item of a task list and wait, though nothing needs the person. **Keep going** nudges such a
session to continue until the agent says the list is finished, and then stops by itself.

## Turning it on

Open the ⟳ control in a Copilot session's header and choose **Start**. Choose:

- **Wait**: how long after each answer the nudge waits (20 s to 15 min; 60 s by default). Typing anything in that time
  turns keep going off.
- **Nudges**: the most nudges this activation sends (5 to 50; 10 by default). When they run out, keep going stops and
  **Allow 10 more** continues it, up to 50 in all.
- **Extra words** (optional): added to each nudge, for instance "Run the tests after each item."

It works in local Copilot CLI sessions on the verified CLI version (1.0.105) whose conversation the desktop has bound. It
is not offered in side chats, remote sessions, temporary reviewers, other CLIs, or sessions in a review meeting, and it
waits while automatic work is paused. A session is nudged only after a turn it finished while keep going was on: turning
it on in a fresh session sends nothing until the first answer.

## What is sent

Each nudge is typed into the idle prompt and starts with a line of its own, such as
`[Copilot CLI Desktop · keep going · 3f9c1a2b7d4e]`. The desktop knows its nudge from that line: an answer counts only
if the session recorded this exact line. The rest asks the agent to continue with the next unfinished item and, when
every item is done or it is blocked or needs the person, to end its answer with a line saying exactly
`KEEP-GOING: DONE`. A session tracking a task with reporting is also asked to file its task report.

Every nudge goes through the same handoff journal as other automatic input ([handoffs](workflow-deliveries.md)): it is
written down before it is typed, and the desktop types nothing while the prompt has a draft, an approval or another
automatic message.

## When it stops

Keep going stops, and sends nothing more, when:

| Stop | Why |
| --- | --- |
| The agent said it is done | Its final answer has a line `KEEP-GOING: DONE`. |
| The agent reported | It filed a task report (ready, blocked, needs input or failed) for the task it was on when keep going started. |
| No progress | Two nudges in a row were answered without the agent using a tool. |
| A model error | The answer to a nudge ended in an error. |
| Out of nudges | It sent all its nudges. **Allow 10 more** continues it. |
| You took over | You typed in the session, pressed Ctrl+C or Esc, or sent a prompt of your own. |
| The session changed | It switched conversation, folder, CLI version or permissions, joined a meeting, or was closed or stopped. |
| A nudge was lost | A nudge was typed but the session did not record it within a minute. |

Turning keep going off while a nudge is being answered stops the next nudges; the current answer runs to its end.

A stop the person did not cause shows in **Needs you** as "Keep going stopped", with the reason in the bar. A stop on a
task report does not, since the report already shows there. **Dismiss** clears the stopped bar.

## After a restart

Keep going is not saved: after Desktop restarts it is off in every session. A nudge that was being answered then is
listed in Handoffs as uncertain. Check the session, then use **Discard handoff**: a nudge is never sent again from there.
Turn keep going on again to continue.
