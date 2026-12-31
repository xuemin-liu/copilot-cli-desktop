# WSL session names and close previews

**WSL names and previews start offline.** In Settings → Workspace profiles → Session history, enable
**Rename from chat history**, **close previews**, or both. Select a Linux sign-in, enter the GitHub
host and username, choose a Copilot model ID or `auto`, and save the profile. Each choice applies only
to this workspace in this registered distribution. Desktop defaults and imported workspaces never grant
permission. Repairing a moved workspace or replacing its distribution clears the setting.

## How the controls work

| Action | WSL, all four CLIs | Host sessions |
| --- | --- | --- |
| Automatic name | Reads local history or reuses a saved title. No additional model request. | Same |
| **Rename from chat history** | Ranks requests locally. With permission, asks Linux Copilot for up to three words and 40 characters. | Copilot and Claude can ask the model to score candidates. Codex and Antigravity use local text. |
| Close preview | Shows a local request and available reply. With permission, replaces that preview with a Linux Copilot summary of up to 280 characters. | Copilot and Claude can ask a model. Codex and Antigravity use local text. |

With either option enabled, the Linux worker can ask the **native GitHub Copilot CLI** to write the name
or summary. It uses the same provider for all four history formats. The source CLI's model, tool settings
and credentials are separate. Disabling Copilot in Desktop also disables the optional model calls.

The [Linux reader](../src/main/wsl-linux-session.ts) checks the launch, conversation, folder and any linked
worktree. It sends short results and status information to Windows. Results can repeat words from the chat.
The wand can reconnect to the Linux worker. An explicit Copilot rename can also update the CLI's own name
via `/rename` at an idle prompt. Automatic naming never types that command.

The [dialog](../src/renderer/App.tsx) starts a preview when it opens. It lets you close before one arrives.
Only a shown preview supplies a token to save. The [main process](../src/main/main-close-summary.ts) checks
the submitting window and conversation, discards cancelled or stale answers and preserves newer edits.
Shift-click skips confirmation. Automation closes without using a preview. Remote sessions, side chats and
reviewers have no preview. A disconnected worker stays disconnected on close.

## What the model can see

- The [history reader](../src/main/session-summary-history.ts) selects short user requests and, when available,
  a recent reply inside Linux. Codex and Antigravity summaries use at most one request and one reply.
  When Linux Antigravity saves only a preview, the request alone may be available. Each excerpt is limited
  to 280 characters, with at most 16 excerpts. The worker filters fenced code and recognizable credentials.
  **Filtering can miss sensitive text.** Leave both options off for conversations you cannot share with
  GitHub Copilot. No additional transcript is sent to Desktop.
- The [model helper](../src/main/session-close-summary.ts) uses native Copilot RPC v4 over pipes with a private
  home and working directory. It checks the selected account, policy, model and empty tool list before
  sending the prompt. Custom providers and managed policies are unsupported. `auto` explicitly delegates
  model choice to Copilot. A named model must match exactly.
- Choose **Copilot CLI** for a saved native Linux account or **GitHub CLI (gh)** for Linux's GitHub CLI
  sign-in. Windows credentials and shell token overrides are not inherited. A native keychain may be
  unavailable to the isolated process. A missing or mismatched sign-in, unsupported CLI, exhausted quota,
  invalid response or timeout leaves the local result in place. Names and summaries can be inaccurate.
- The optional request has up to 20 seconds inside a 30-second host budget. The [WSL client](../src/main/wsl-client.ts)
  rechecks the distribution and consent before disclosure. Cancel, close, timeout and worker shutdown
  stop outstanding work. Cancel cannot undo a request already sent or refund quota. Normal cleanup removes
  the private home, including any history the helper wrote. A crash or forced WSL shutdown can leave
  temporary files in Linux. Provider retention, account activity and credential refresh are outside that cleanup.

## Repeat the app checks

Run on Windows after a build with Linux Node, Git and the CLI under test installed in the chosen
distribution. With `WSL_HISTORY_MODEL` unset, these checks use disposable profiles and loopback
providers. They verify the offline name, Cancel, the confirmed preview and the saved note without
any additional provider calls. A second Copilot session checks closing before the preview arrives.

```powershell
corepack pnpm build
node scripts/wsl-workspace-check.mjs Ubuntu --session-history
node scripts/wsl-cli-invite-check.mjs Ubuntu claude --session-history
node scripts/wsl-cli-invite-check.mjs Ubuntu codex --session-history
node scripts/wsl-cli-invite-check.mjs Ubuntu antigravity --session-history
```

For a **live** check, use a separate PowerShell session and set `WSL_HISTORY_MODEL` (for example `auto`),
`WSL_HISTORY_LOGIN` (the Linux GitHub CLI username), and `WSL_HISTORY_GH_CONFIG` (the absolute Linux
path to its `gh` directory). Rerun these commands with the name of that distribution. This sends synthetic
excerpts to the selected GitHub account and can spend quota. The initial conversation still uses a
loopback provider. The Copilot check enters the settings in the actual profile editor. All four checks
exercise the wand, hold the optional model response to verify that a local preview is already visible,
then release it and compare the saved summary with the displayed model response.

The [Linux tests](../src/main/wsl-history-model.test.ts) exercise process cleanup, account and policy
failures, quota errors, model and tool mismatches, filtered histories and cancellation. The
[lifecycle tests](../src/main/main-lifecycle-close-summary.suite.ts) cover races with Confirm, Cancel,
session changes, linked worktrees, other windows and newer notes.

## Original Linux command experiments

Measured against `128377cd3fd26833f4a7c22da3fa504ed6cdb33e` on WSL 2, Ubuntu 26.04.1 LTS,
Node 24.24.0. Each elapsed time is one observation from process start through pipe closure. These were
separate noninteractive probes using private working, home, config and temp directories, no user credentials,
and isolated PID and network namespaces with only loopback. A synthetic request contained a unique marker.
These standalone experiments used stand-ins and incurred no model charges. Simulated usage values have
no billing significance. The signed-in app checks are reported separately below.

To repeat the signed-out and HTTP 429 checks, build first, then run inside the Linux checkout or the
mounted Windows checkout. Use an ordinary user with Linux Node 24, `unshare`, `ip` and the CLIs installed.
The [probe](../scripts/wsl-session-model-probe.mjs) requires private user, network and PID namespaces.
If the distribution disallows them, skip this probe. Avoid running the commands as root.

```sh
for cli in copilot claude codex antigravity; do
  node scripts/wsl-session-model-probe.mjs "$cli" signed-out
done
for cli in copilot claude codex antigravity; do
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
| Antigravity 1.6.6 | 0.29 s, authentication required | 0.47 s | Wrote the marker to the summary and conversation databases and transcript logs. Offered 15 tools under denial settings. |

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
  A follow-up check used a private `modelProvider: "gemini"` setting, dummy key and loopback
  [custom endpoint](https://antigravity.google/docs/install/?tab=cli). A simulated HTTP 429 led to
  two requests and a zero process exit after 6.50 s. The prompt was still on disk. The CLI exit code
  alone cannot establish success. The provider offered 15 tools. None was invoked.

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

## Built app results

The built Windows app exercised native Linux Copilot, Claude Code, Codex and Antigravity sessions
in both Ubuntu and a temporary Debian 13 distribution. All chats were synthetic. Antigravity ran in
its native stream JSON mode. A separate Ubuntu run also used a live Antigravity turn. No user chats
were used. The source CLIs and the history provider were tested separately.

Both offline and model-enabled checks passed for all four CLIs on both distributions. These are
individual observations of the optional worker request, in seconds, including sign-in checks.
The dialog allowed an immediate close during the local read.

| Native source | Ubuntu Copilot Auto name | Ubuntu Copilot Auto preview | Debian local model name | Debian local model preview |
| --- | ---: | ---: | ---: | ---: |
| Copilot | 4.88 | 3.68 | 0.24 | 0.32 |
| Claude Code | 3.59 | 3.58 | 0.23 | 0.30 |
| Codex | 3.36 | 3.49 | 0.31 | 0.31 |
| Antigravity | 4.48 | 3.32 | 0.28 | 0.39 |

Two additional Debian Codex checks used the built app. A deliberately mismatched account produced
an offline name and summary. With the test adapter stalled after receiving the synthetic prompt,
Cancel took 9 ms and Close took 1.24 s. Both stopped the helper and removed its temporary home.
Cancel left the note untouched. Close saved the visible local preview.

Only Ubuntu used a real GitHub sign-in for model requests. Debian used local Qwen2.5 0.5B Instruct
through a test-only RPC adapter with a simulated account. It exercised actual inference and the app
workflow without copying credentials. It cannot verify Debian GitHub authentication. No test
established exact per-request charges, provider retention, or every version of the CLI and keychain.
