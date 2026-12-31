# Hold or recover a release

When `RELEASE_ON_MAIN` and `RELEASE_AUTO_PUBLISH` are both `true`, a daily CI run publishes
everything merged to main since the last release, after CI and release verification. An urgent
release can be requested at any time. Arrange any required manual review **before merging**. The release owner coordinates the following steps.

## Stop publication

1. Pause merges, tag pushes, manual publication and retries. Record the suspect commit,
   last good version and affected tags. An authorized owner records the previous values
   of both repository variables above and sets both to `false`. Queued work may still
   use earlier values. The next daily run, an urgent run or a rerun of an older daily run can
   ship the same bad commit under a new tag. With either variable off, urgent runs are blocked too.
2. In Actions inspect **CI** on main (scheduled and manual runs), **Windows release** and **macOS and Linux release**.
   Check queued and running jobs for the affected commit and every later candidate
   containing it. Include the tag's version commit, which can differ from the main SHA.
   Stop pending `release-main` jobs and cancel affected Windows runs immediately.
   Check and stop independent Unix uploads too. Confirm cancellation actually completed.
3. Inspect Releases with draft access. Verify each tag is absent from Releases, still
   a draft or already public. Recheck after the jobs settle. If visibility is unclear,
   keep the hold. Preserve links to the runs, tag SHAs and draft status.
4. **Do not run `pnpm release publish <tag>` to inspect a draft.** It can publish despite
   both flags being off, including after a cancelled `finalize` if the other checks pass.
   The GitHub publish button bypasses the repository's build and asset checks.

If the version is public, notify affected users through the project's release channel.
Identify versions, symptoms, whether to defer installation and how to preserve data.
Changing **Latest** cannot recall installed updates. The next publication can reset it
to the highest stable version. Marking a release as a prerelease is unverified as updater
containment. Keep tags and public assets intact and prioritize a corrected higher version.

## Recover without losing data

- Before an upgrade or recovery, save work, quit Desktop including the tray, stop the
  background controller and verify that writers have stopped. Privately copy the **whole**
  active Electron user-data directory containing `desktop.json`, including SQLite databases
  and any `-wal` and `-shm` files. Back up external CLI homes and workspaces separately
  if affected. Keep the originals untouched. Never attach a profile to a public report.
- [Migration](migration.md) exports selected data. Usage snapshots, configuration
  backups and individual database backups cannot restore the whole profile. Some
  upgrades run in place. **Open rollback** opens an older release page. It cannot
  guarantee that build can read current data.
- Fix the defect on main under the hold. A revert must preserve support for schemas
  already written by the faulty build. For example, [workflow](../src/main/workflow-store.ts)
  and [schedule](../src/main/workflow-schedules.ts) stores reject unknown versions.
  Test both the last good and affected profiles on copies, including restart. Verify
  settings, sessions, workflows, schedules and usage. Treat restoration as unverified
  until tested for that version and platform.

## Verify the candidate

Use the [release procedure](../README.md#releases) for ordering, retrying a failed
dispatch, expiring Windows archives and partial drafts. Never move or delete tags or
replace public files. If a candidate is superseded or faulty, use a higher version
from corrected main. Resolve duplicate drafts or an uncertain artifact set before
proceeding. A manual Unix build must use the same release tag for its ref and input.

Match the release commit to its tested parent. Check all three platform runs and
the installer, blockmap, checksum and updater metadata results. Record per-platform
signing evidence separately from digests and provenance.

| Platform | What to check |
| --- | --- |
| Windows | The [Windows build](../.github/workflows/release.yml) checks Authenticode on both the installer and unpacked app against the expected `Valid` or `NotSigned` state. The release title's unsigned suffix covers Windows alone. |
| macOS | Check the [Unix build](../.github/workflows/release-unix.yml) for signing and notarization results. For a signed build verify the actual app with `codesign --verify --deep --strict <app>` and `spctl --assess --type execute <app>` on macOS. Record unsigned builds explicitly. |
| Linux | Compare the downloaded artifact with its entry in `SHA256SUMS-linux.txt`, check the build attestation against the intended repository and tag, and confirm the updater metadata check passed. |

Once the owner clears the corrected candidate, use the documented manual publication
command for that exact tag. Confirm the public files and update path. Check that no
pending job or stale draft can reintroduce the defect before restoring the recorded
settings and resuming merges. Record the incident, regression test and recovery time.

## Rehearse without publishing

Use a disposable checkout and synthetic profile with no real accounts or scheduled work.
Run `node scripts/release-guard.mjs --self-check` and `node --test scripts/release-lib.test.mjs`
after installing dependencies. Walk through a cancelled finalization and an already
public release using the test fixtures. Practice restoring a copy and reopening it
twice. Record which steps were simulated and any unverified platforms.

The [packaged launch check](../PROJECT_HEALTH.md#packaged-launch) starts the same
binary twice. Rehearse an actual upgrade separately.

1. Verify the source, architecture and checksums of the prior and candidate packages.
   Use an isolated test account or VM. Disable automatic checks and keep the network
   offline. Create a test session with a distinctive message, a workflow and a usage
   sample in the prior version. Quit and wait for all processes to exit.
2. Back up the complete app data and CLI home together. Record hashes, profile
   settings, history and sample counts. Preserve one copy untouched.
3. Open a working copy with the candidate, quit and relaunch. Confirm the same
   settings, sessions and workflows, exactly one sample and an unchanged original
   backup. Record the exit results and any migrations.
4. If testing an older reader, use a separate expendable clone of the upgraded
   data. It can discard newer fields. Never downgrade the working profile in place.
   Restore the untouched backup to a fresh location and reopen with the prior version.
5. Practice rejecting a corrupt copy by checksum before launch. Verify a corrected,
   higher version independently and repeat the upgrade on a fresh clone. Record
   recovery time, data differences and anything still untested.

For an optional tag preview, verify that both URLs from `git remote -v` and the repository
from `gh repo view --json nameWithOwner` identify the intended disposable repository.
Only `corepack pnpm release tag --dry-run` previews tagging. It reads remote state.
Omitting the flag can push a tag. Publication has no dry run. Never dispatch the Unix
release workflow for a rehearsal. It can upload to a real release.
