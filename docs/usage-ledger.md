# Monthly token usage

Open **Settings → Monthly token usage** to select a month, reporting timezone,
and session scope. Input means uncached input; cache reads and writes are counted
separately. Reasoning is displayed separately because its overlap with output is
unverified. App scope includes whole sessions observed by the desktop, including
requests made elsewhere in those sessions.

The app collects surviving local request records at startup, every 30 seconds,
and on session exit. Shutdown snapshots fill gaps provisionally. Usage spanning
months without enough timing information is shown as unallocated. Missing history,
unknown fork ancestry, and unsupported CLI formats produce coverage warnings.
Collection cannot recover unobserved records already deleted by Copilot, remote
usage, or usage from other computers; these totals are not account-wide billing.

## Windows Subsystem for Linux

While a regular WSL session is running, Desktop reads the distribution's Linux
Copilot `session-store.db` (`assistant_usage_events`) through the existing Linux
worker. It checks on launch, every 30 seconds, on refresh and at exit. Multiple
projects and worktrees in one distribution share a checkpoint. The Sessions
table shows the distribution name and part of its registration ID. Reinstalling
a distribution creates a separate source. Usage describes all surviving requests
in that store, including earlier accounts. App scope uses Linux Copilot session
IDs observed in that distribution.

Only direct Linux Copilot requests count. Desktop skips copied fork histories
and shutdown estimates in WSL. Other Linux agents do not supply this request
format. A scan reads up to 4,000 rows per distribution and continues on the
next scan. Missing or incompatible stores, invalid rows, disconnected sessions
and unfinished imports can leave gaps. Saved data remains available offline.
Resume a session to collect again. A background refresh never starts WSL.

With CLI usage enabled, live Linux Copilot and Codex sessions report limits
via their native quota RPCs. Each distribution and CLI has its own in-memory
reading. Desktop checks for account file changes every 30 seconds and across
each probe, using file metadata only (Copilot `config.json`, Codex `auth.json`).
Changes outside those files may only become visible on the next full refresh
(every five minutes or manually). A refresh keeps the last reading while the
account file is unchanged. A failed probe clears it and waits for the next full
refresh or an account file change. Missing account files, unsupported RPCs
and disconnection leave no live limits.

Live Linux Claude Code and Antigravity sessions have no quota RPC. Desktop runs
their own usage command in the distribution instead (`claude -p /usage`,
`agy usage --json`), through the session's connection. This sends no prompt to
a model. One check is four or five short processes and may take up to 45
seconds, so it runs when a session starts, when you select **Refresh**, and
every 15 minutes while the main Desktop window is visible. Several sessions of one CLI
in a distribution share one check and one reading. A check without an answer is
tried again after five minutes. Desktop does not watch these CLIs' account
files: after you sign in or switch accounts inside a running session, select
**Refresh** or wait for the next check. Claude Code older than 2.1.356, and an
account that uses an API key or another provider, report no limits. The reading
goes with the last session of that CLI in the distribution.

Windows quota never fills a gap in Linux coverage.

## Saved data and backups

Collected records live in `usage.sqlite` under Electron's existing user-data
directory, outside the installation, Copilot history, and pruned session logs.
SQLite transactions commit records together with import progress. A worker handles
collection so large imports do not block the desktop. No prompt contents or
credentials are stored in the ledger.

Verified backups under `usage-backups/` retain 30 daily and 12 monthly copies per
ledger generation. Locked old copies may temporarily exceed retention; cleanup
retries during later backup rotations. Failed backup refreshes remain visible
across restarts. Routine retries happen at most once per 10 minutes; update and
quit flushes can retry immediately. Portable copies exclude local retry state.

**Export backup** saves a portable copy to another folder. **Restore backup**
merges valid records without deleting newer saved usage. A committed restore remains
successful if its backup refresh fails; the backup warning stays visible for retry.
Keep an export outside the app-data directory to protect against loss of that entire
directory.

## Recovery

A missing ledger starts fresh in a new backup generation. Earlier generations
remain available without rotation, and a warning offers explicit restore when
earlier backups exist. Corruption recovers from a verified local backup while
preserving damaged originals. Future database versions are never silently reset.

An interrupted recovery resumes the verified, durable copy named in its journal,
including a user's explicitly selected backup. If that copy is damaged, parked
originals are restored first; ambiguous files or temporary access failures retain
the recovery evidence for retry. A completed journal never reinstalls parked
corrupt originals after a later ledger deletion. Temporary-file cleanup failures
do not conceal a successful restore.

## Updates and shutdown

The installer stops sessions and waits for collection to commit. Backup-only
failures produce a warning and get another attempt during quit. An already
unavailable usage worker is logged without blocking updates; live collection
failures still prevent installation. Failed or no-op installers resume collection.

Shutdown has a 30-second overall deadline. Already committed data survives a
forced worker stop, although records not collected before the deadline may be
missing. Repeated worker failures stop automatic replacement until the app
restarts. Portable exports remain the protection against losing the entire
app-data directory.

## Verification

Run `npm run usage:check` to build and exercise the production usage worker in
Electron, including backup creation and restart after source-history deletion.
The check uses temporary data and does not start a model or show a window.
