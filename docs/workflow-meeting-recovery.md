# Meeting handoffs and journal recovery

Local meeting prompts now share the workflow journal and destination arbiter with GitHub task follow-ups and
rule-created tasks. Each new meeting prompt has a stable UUID stored in its existing version-1 meeting snapshot.
The outbox waits for that snapshot to be written, verifies the current CLI recipient, and commits journal intent
before pasting. The journal holds an app-defined summary, never an executable copy of the proposal. The meeting's
original text is delivered unchanged within its existing meeting-size caps; credential-like code identifiers are
not rewritten by audit redaction. It checks authorization again before delayed Enter. Drafts, pickers and held person input retain
the same protection as other desktop-composed tasks. Idempotent `/add-dir` setup retains the existing command path;
an unresolved workflow submission blocks that path too.
Identity changes are distinct from a temporary inventory failure: ordinary manual submissions preserve their Enter and
held keys when identity is unchanged, while automatic meeting/rule hooks still require a verified recipient before Enter.

An observed matching live desktop turn can supply a meeting reply. The journal marks it answered only after the
meeting's reply/round snapshot has finished writing. A write failure, native session switch, interrupted turn,
closed process or restart leaves possibly submitted input uncertain. A manual prompt cannot answer an automatic
meeting turn. The person can inspect the linked session and choose Send again or Discard in Handoffs. Discarding a
handoff does not manufacture a reviewer reply; the meeting keeps its normal timeout/person controls.

Typed input can also be lost without any error: in meeting W7A4 the post was submitted, but the reviewer's CLI never
recorded it, and the person's later "why are you stuck?" turn was taken as the reply. A Desktop-typed prompt is now
confirmed only by a recorded `user.message` whose text matches what was typed (or carries the meeting marker or an
older CLI's paste placeholder). A non-matching prompt is the person's: it settles the expectation and leaves the
delivery uncertain. If no matching prompt is recorded within 60 seconds, the delivery also becomes uncertain and the
session's later turns are not attributed to it. Uncertain deliveries are never typed again automatically.

A prompt the person types after the session recorded the delivery proves it arrived, so the delivery is settled, not
uncertain: leaving it uncertain blocked every later message of that meeting. The turn is theirs now, so 15 seconds after the
session is free, what it still owes goes in again as a new delivery. A message going in again is dropped instead of typed if
it is no longer owed by then, such as a digest whose host's post landed from a command that was still running.

A model call that fails (a provider's error, an exhausted balance) ends its turn with no final answer and then records
`session.error`, with the CLI back at its prompt. In real logs (CLI 1.0.104 to 1.0.106) it never went on by itself after
one. Desktop reads that as the turn's end: the delivery is settled because it arrived, and the failure is neither a reply
nor a host's silence. What the session still owes goes in again 15 seconds later, at most twice, as a new delivery. After
that the person gets a notification, the meeting's chip flags the problem and its details show the model's error, a host's meeting pauses, and a reviewer's round
runs out as usual. A host that posted its round before its model failed owes nothing, so the replies reach it as usual.

The new delivery's identity is saved in the meeting before the old receipt is settled, since a restart drops a settled
receipt. A restart during a wait therefore types what is owed at once, and its marker comes back with it, so a message no
longer owed by then is still dropped.

On upgrade, outstanding prompts in old meeting files lack submission receipts. Desktop creates a bounded-format
recovery identity deterministically from the meeting, durable recipient, round, kind and body. Such a prompt becomes
uncertain and needs a person's decision before replay. Repeated restarts preserve the same identity and decision.
A redacted `meeting.pre-journal.json` backup is written atomically before the first old snapshot is upgraded. The
meeting format remains readable and its existing rounds, roles, guest seats and timeout semantics are retained.
Older Desktop releases do not consult this journal; downgrading cannot preserve the new resend guarantees.

Guest delivery continues to use its existing durable, authenticated mailbox rather than PTY input. A local uncertain
delivery blocks competing automatic input even when its source was a meeting. Global/project pause stops future local
meeting dispatch and requests interruption only when the same live session is still the recipient. A native session
switch invalidates the old delivery; it does not authorize Ctrl+C against the newly bound conversation.

Queued handoffs can be inspected and discarded, including when a crash left a queue entry without a restored meeting.
Closed meeting scopes are retired when the in-memory outbox has no work and no turn is still running. An entry left
uncertain is discarded then: a closed meeting takes no more replies, so it can no longer matter, and keeping it would block
that session from every later meeting. In an open meeting uncertain evidence is retained, and the meeting's details and a
notification say so. Choosing Send again in Handoffs re-queues a still-owed meeting delivery that has already left the
outbox and pumps it at once; choosing Discard also pumps work waiting behind it. If a host answers its round directly
(`round` or `propose-close`, for instance after reading the reply file), Desktop waits for the new round's durable
snapshot before clearing any superseded queued or uncertain digest/reminder for that host in the meeting — preserving
recovery if the snapshot write fails or the app exits beforehand, and otherwise unblocking later rounds and the closing
vote. If the app exits after that new-round snapshot lands on disk and before the journal clears the old digest, restore
retires only the superseded host digest/reminder once the restored snapshot proves the round has advanced (leaving
current-round digests, reviewer handoffs, and other meetings untouched). Storage failure disables automatic meeting input while ordinary terminals remain usable.
An individual intake rejection is shown as a waiting handoff and leaves other destinations and recovery actions usable;
it is distinct from an unavailable/corrupt journal.

A message that cannot be typed is never silent. After 15 seconds the person gets one notification and the meeting's details
say which session and why: text in its prompt box, an open session picker, a second session held by its CLI, an earlier
handoff awaiting a decision, a menu or dialog possibly open. A prompt recalled from history holds nothing the person wrote,
so after 5 quiet seconds the desktop clears it with Ctrl+C. Right after a command a dialog may have the keyboard, and typed
text would go into it, so nothing is typed until the prompt's footer is the last thing on screen. A round does not time out
while a reviewer's message is waiting to be typed, or was typed and never confirmed. One waiting behind a running turn does
not hold the round, and is reported after 5 minutes.

Validation uses real SQLite reopen/retry/discard tests, legacy identity fixtures, existing meeting/guest round tests,
and production lifecycle fixtures for recipient switching, no-lock initial delivery and draft/Enter protection.
No live model or production meeting is required for the fixtures.

This finishes the local meeting migration in Phase 3 of the [workflow plan](task-workflows-plan.md), following the
[journal foundation](workflow-deliveries.md), [task follow-ups](workflow-followups.md) and
[preview rules](workflow-automations.md).
