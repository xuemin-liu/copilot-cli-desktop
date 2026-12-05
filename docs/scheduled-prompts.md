# Scheduled prompts

A scheduled prompt types a message of yours into a Copilot session at a set time, once or repeatedly: "check the CI run
in 30 minutes", "every hour, pull and rerun the failing tests until they pass". It is sent only while Desktop is running
and the session is idle.

## Scheduling

Open the ⟳ control in a Copilot session's header and choose **Schedule a prompt…**. Write the message (up to 4,000
characters; credentials are masked before it is saved), then choose:

- **In** a number of minutes, or **At** a time of day (today, or tomorrow if that time has passed).
- **Every** N minutes (5 minutes to a week), ending:
  - **until the agent says done**: each prompt asks the agent to end its final answer with `KEEP-GOING: DONE` when the
    work is finished, and the schedule ends when it does;
  - after **a number of times**;
  - **until a time**; or
  - **with no end**, until you delete it.

A session can have 10 active schedules, and Desktop 50 in all; each schedule keeps the record of its latest 20
prompts. A prompt the session recorded counts towards **a number of times** even if its answer failed. Schedules
belong to the conversation: they follow it if its tab is reopened, and are listed in the session's bar with **Delete**.

Scheduled prompts have the same requirements as [keep going](keep-going.md): a local Copilot session on the verified
CLI version, whose conversation the desktop has bound. A schedule also stays tied to the folder, CLI version and
permissions the session had when it was created.

## Sending

When a prompt is due, Desktop waits until the session is idle with an empty prompt and nothing else to type, then
types the message with a first line such as `[Copilot CLI Desktop · scheduled · 3f9c1a2b7d4e]`, so its answer can be
told from anything else. It waits, rather than sends, while automatic work is paused, the session is in a review
meeting, or the conversation is not yet bound. A repeat that comes round while the previous prompt is still waiting or
being answered is skipped, never queued up.

A prompt is held for you, in **Needs you** and the session's bar with **Send now** and **Discard**, when:

- **Scheduled prompt missed**: a one-shot's time passed more than two minutes ago, because Desktop was closed or the
  computer slept. A repeat skips missed times instead and continues at the next one.
- **Scheduled prompt not sent**: its conversation is not open in exactly one tab, or the session changed folder, CLI
  version or permissions, or can no longer take scheduled prompts.

Needs you names each held prompt by its first line and due time. **Send now** sends it at the next safe moment. If the
session changed since the prompt was scheduled, Send now first shows its folder, CLI version and permissions as they
are now and asks whether to send this prompt, and the later repeats, there; if the conversation is not open in exactly
one tab, or still cannot take prompts, it says why and the prompt stays held. **Discard** settles that occurrence and
ends the schedule if no slots are left. For two minutes after Desktop starts, a prompt whose session is not open yet waits for the saved
sessions to be restored instead of being held.

## Restarts and uncertain prompts

Schedules and their pending prompts are saved in `workflow-schedules.sqlite` in the app's data folder, and every
prompt goes through the [handoff journal](workflow-deliveries.md) before it is typed. After a restart, a prompt that
was not yet typed is sent (or held, if it is now late). A prompt that may have been typed is never sent again by
itself. Check the linked session in Handoffs, then use **Discard handoff** to settle that occurrence. A prompt recorded
in the session counts toward the schedule, and a done marker in its completed answer still applies. Discard can therefore
end a one-time schedule or a repeat that has reached its end condition. Deleting a schedule while its prompt is being
answered lets that answer finish.
