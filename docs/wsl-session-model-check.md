# WSL session names and close previews

**Keep both actions offline for now.** In the tests below, Copilot saved prompt text, Claude Code could
change settings on first use, and a stalled Claude close request lost the local fallback. Codex offered
tools and could ignore the configured provider. We couldn't verify a successful Antigravity request in
isolation. These results rule out reusing the tested commands unchanged. They don't establish that every
possible model integration would fail.

## What Desktop does today

| Action | WSL, all four CLIs | Host sessions |
| --- | --- | --- |
| Automatic name | Reads local history or reuses a saved title. No additional model request. | Same |
| **Rename from chat history** | Ranks requests in Linux. Returns a name of up to three words and 40 characters. | Copilot and Claude can ask the model to score candidates. Codex and Antigravity use local text. |
| Close preview | Reads the first usable request and, when available, a distinct recent reply. Returns up to 280 characters. | Copilot and Claude can ask a model. Codex and Antigravity use local text. |

These two WSL history requests return short results to Windows. A result can contain words from the chat.
The [Linux reader](../src/main/wsl-linux-session.ts) verifies the launch and conversation owner before and
after reading. Close and automatic naming use an existing worker and check the linked worktree against the
project. The wand can reconnect after Desktop checks the workspace and worktree. An explicit Copilot rename
can also update the CLI's own name via `/rename` at an idle prompt. Automatic naming never types that command.

The [dialog](../src/renderer/App.tsx) starts a preview when it opens. It lets you close before one arrives.
Only a shown preview supplies a token to save. The [main process](../src/main/main-close-summary.ts) checks
the submitting window and conversation, discards cancelled or stale answers and preserves newer edits.
Shift-click skips confirmation. Automation closes without using a preview. Remote sessions, side chats and
reviewers have no preview. A disconnected worker stays disconnected on close.

## Repeat the offline checks

Use Windows with Node 24, dependencies installed, a user WSL distribution with Linux Node, Git and the native
CLI under test. Substitute the distribution's registered name. Run each check separately from the repo root.

```powershell
corepack pnpm build
node scripts/wsl-workspace-check.mjs Ubuntu --session-history
node scripts/wsl-cli-invite-check.mjs Ubuntu claude --session-history
node scripts/wsl-cli-invite-check.mjs Ubuntu codex --session-history
```

These checks use private Electron data, disposable Linux homes and a loopback provider. They exercise the
built Windows app, live Linux worker and native interactive CLIs with synthetic text. The provider answers
an ordinary turn first. Its counter records no request bodies. The tests then check the wand's actual name,
hold the worker's summary response during Cancel, reopen, confirm the local preview and check the saved text.
The counter must stay unchanged. A second Copilot conversation tests closing before the answer arrives,
preserving a note and checking that only the two expected conversation logs exist.

All three passed on Ubuntu. The delayed response tests delivery to Desktop after cancellation. It cannot
prove that a running model process would stop. The [lifecycle tests](../src/main/main-lifecycle-close-summary.suite.ts)
use a simulated worker for all four CLIs, including Antigravity. They cover confirmed and pending closes.
Linked worktree invalidation, concurrent windows and edits have separate fixture coverage.

## Linux command experiments

Measured against `128377cd3fd26833f4a7c22da3fa504ed6cdb33e` on WSL 2, Ubuntu 26.04.1 LTS,
Node 24.24.0. Each elapsed time is one observation from process start through pipe closure. These were
separate noninteractive probes using private working, home, config and temp directories, no user credentials,
and isolated PID and network namespaces with only loopback. A synthetic request contained a unique marker.
The stand-ins returned fixed text. No paid model was contacted. **Real latency, token use, quota and price
are unknown** for every CLI. Simulated usage values have no billing significance.

To repeat the signed-out and HTTP 429 checks, build first, then run inside the Linux checkout or the
mounted Windows checkout. Use an ordinary user with Linux Node 24, `unshare`, `ip` and the CLIs installed.
The [probe](../scripts/wsl-session-model-probe.mjs) requires private user, network and PID namespaces.
If the distribution disallows them, skip this probe. Avoid running the commands as root.

```sh
for cli in copilot claude codex antigravity; do
  node scripts/wsl-session-model-probe.mjs "$cli" signed-out
done
for cli in copilot claude codex; do
  node scripts/wsl-session-model-probe.mjs "$cli" rate
done
```

The probe counts requests carrying the marker and lists offered tools, files containing the marker and
selected state files. It prints no conversation or CLI output. The success, stall, cancellation and host
helper experiments below were separate runs.

| Linux CLI | No credentials, exit 1 | Loopback success | Writes and tool exposure |
| --- | --- | --- | --- |
| Copilot 1.0.129 | 2.11 s, sign-in required | 1.96 s | Config and locks even when signed out. On success the marker appeared in `session-store.db`, `events.jsonl` and `workspace.yaml` despite `--sync-session=off`. No tools offered with the restricted list below. |
| Claude Code 2.1.358 | 0.20 s, no credential | 0.17 s | Created CLI state and a backup. No marker found or tools offered. See the settings check below. |
| Codex 0.180.0 | 10.26 s, login required | 10.29 s | Created state, logs, goals, queue and memory databases even with `--ephemeral`. No marker found. Offered `message_user`, `view_image` and `goals`. No tool was invoked. |
| Antigravity 1.6.6 | 0.29 s, authentication required | Unverified | Created `conversation_summaries.db`, config, MCP and project files. A background updater and version check in another process group were visible at 200 ms after exit and gone at 1 s. |

No signed-out fixture contained the marker. Searches covered literal bytes in regular fixture files under
25 MB. They cannot exclude encoded, compressed or external records. Changes in disposable homes tell us
nothing conclusive about an established account's history, usage ledger, credential refresh or settings.

### Inputs and failure cases

The starting argument lists were [`reviewArgs(entry, true)`](../src/main/wsl-review-command.ts), with no
model or effort override for the signed-out case. Review and [tiered review](../src/main/wsl-linux-tiered.ts)
are explicit uses of Linux credentials. Their defaults are unsuitable for automatic spending at dialog open.

- Copilot read plain stdin without `--prompt`. Replaced the reviewer's read tools with
  `--available-tools=desktop_no_tools`, added `--no-ask-user` and `--trust-folder` in an empty directory,
  disabled hooks, updates and keytar, and used an isolated GitHub CLI config. The stand-in spoke OpenAI
  Chat Completions with model `test-model`.
- Claude read plain stdin in print mode with `--restricted`, empty tools, strict empty MCP config, hooks
  and slash commands disabled, `--no-session-persistence` and JSON output. The stand-in used the Messages
  API with `claude-opus-5-5`.
- Codex read stdin via `exec … -` with read-only sandbox, approvals set to never, web search and shell
  disabled and JSON events. The Responses stand-in used `gpt-5-codex` and an explicit provider via `-c`.
  Moving that provider into a private `config.toml` worked only after removing `--ignore-user-config`.
  With the flag it reported no login and sent nothing to that endpoint. Additionally disabling
  `view_image`, `goals`, `image_generation`, `defer_async_user_messaging` and `send_message_to_user_async`
  still left `message_user` in the request.
- Antigravity read one newline-terminated `{"event":"user","message":{"content":"…"}}` with
  `--no-server`, strict denial settings, stream JSON input and output and a 6 s print timeout.
  No verified loopback provider was available for this binary. Successful storage, tools, rate limits
  and cancellation during a model turn remain untested.

| Stand-in response | Copilot | Claude | Codex |
| --- | --- | --- | --- |
| HTTP 429 | 3 requests before 20 s cutoff | 6 requests before 20 s cutoff | 1 request, failed in 0.42 s |
| No reply, killed at 15 s | Pipes closed 47 ms later | 27 ms later | 15 ms later |
| Cancel 100 ms after receiving the marker | Pipes closed 57 ms after kill | 25 ms | 11 ms |

The harness sent `SIGKILL` to the detached Linux process group. No live child remained at the 200 ms
check for these three clients. Copilot still retained the prompt after failures. A local 429 exercises
retries, with no evidence about an actual account limit. Stopping a client cannot recall a sent request.

### Can the host helpers be reused?

We also ran the compiled [host functions](../src/main/session-close-summary.ts) directly under Linux Node
with synthetic native history, a matching loopback provider and the installed clients. This exercised
the candidate model path separately from the offline Electron checks. Each successful action sent one
marker-bearing request with no tools. A planted dummy private key was absent from those requests.
The test found no additional marker copies after cleanup. Redaction cannot guarantee removal of all secrets.

| Client | Manual name | Close preview |
| --- | --- | --- |
| Copilot, explicit provider and disposable Copilot home | 2.01 s. Local name on route refusal, repeated 429 or a stall. | 0.79 s. Local preview on refusal, repeated 429 or a stall. |
| Claude, restricted streaming mode | 0.24 s. Local name on refusal, repeated 429 or a stall. | 0.23 s. A refused route returned no preview. Repeated 429s and a stall timed out without a local preview. |
| Codex and Antigravity | [The context reader](../src/main/session-summary-history.ts) returns no model or messages. | Host summaries use only local text. Neither CLI has a host model route to reuse. |

The refused routes used a Copilot providers file or a conflicting Claude endpoint. Neither received a
request. Copilot's GitHub RPC, account selector, keychain, managed policy and GitHub CLI fallback protections
were outside the explicit-provider test. On synthetic HTTP 401, Copilot retried and fell back. Claude
retried to the probe's 12 s cutoff. With a 30 s outer deadline and a stalled provider or repeated 429s,
both names and the Copilot summary fell back around 20 s. The Claude summary reached 30 s.

In a fresh Claude profile seeded with legacy `autoUpdates: false`, the first action migrated
`DISABLE_AUTOUPDATER=1` into `settings.json` and changed CLI state. This occurred with either action first.
With current settings and no legacy value, the first action still wrote state but left the settings intact.
This distinguishes first-use migration from an unconditional settings change on every request.

## Conditions for a model option

1. Prefer **off by default per workspace**, separately for the wand and close preview. Explain before
   opt-in which Linux account can spend quota and which excerpts go to its provider, even if the dialog
   is later cancelled. Keep automatic names offline. Disabled CLIs should never start for these reads.
2. Keep context selection and redaction in Linux. The host path limits message text to 12,000 characters
   across 16 messages, with individual transcript excerpts capped at 3,000. A new provider request would
   disclose more text than the short result Windows receives today. Keep prompts out of diagnostics,
   disable tools, hooks and integrations, and verify the exact executable, account, model and endpoint.
   The worker's current history operations bypass the tool-directory recheck used before CLI launches.
3. Compute the offline result first and keep it on every failure. Recheck ownership before sending and
   before accepting an answer. The host waits at most 30 s for a preview or name. The [WSL client](../src/main/wsl-client.ts)
   allows 30 s for summaries and normally 90 s for names. Some Linux readers use a 25 s signal.
   Discarding a reply doesn't cancel Linux work. A model needs a shorter internal deadline and tested
   cancellation through to process cleanup on Cancel, close, conversation change and worker shutdown.
4. Verify each candidate action in the built app with an authorized signed-in account on Ubuntu and a
   second user distribution. Use only synthetic conversations. Compare history, settings and usage before
   and after each action, including failed requests. Verify the provider, cost, cancellation and offline
   fallback independently. No signed-in model or second distribution was tested here.
