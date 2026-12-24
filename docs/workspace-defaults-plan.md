# Desktop defaults and workspace overrides

Open **Settings → Workspace profiles → Edit defaults** to set launch options
before or after adding your first workspace. Projects and General workspaces
inherit each field independently. **Preview changes** lists affected workspaces
and warns about permissions, remote access, unattended modes, and saved tabs
that may be affected on the next launch. Choose **Save Desktop defaults** to
apply the preview. If a workspace or saved tab changed, preview again.

## Change one workspace

**Use Desktop defaults for this workspace** is checked when you add a workspace.
Checking it hides launch fields and follows Desktop changes. Choose **Save profile** to apply the
switch. Desktop keeps your last saved overrides. Unsaved launch edits survive
toggling back before saving, but saving with the box checked discards those edits.

Uncheck the box to restore saved overrides. Fields you left unpinned follow the
latest defaults. If you have never saved individual settings, you start with
a copy of all current defaults. Saving that copy pins every field, including
permissions and omitted CLI flags. Review access changes before saving.

- Edit a field to override it. **Pin here** keeps the displayed value even if it
  currently matches Desktop. Click **Save profile** to commit these changes.
- Choose **Use Desktop default** to follow that field again. You can keep
  individual settings open even when every field follows Desktop.
- To bypass a Desktop choice and let a CLI decide, choose **Use CLI settings**
  or **Use CLI default** in that workspace. Pin the value if already selected.
  This omits the corresponding launch flag. Check the CLI's own configuration
  before relying on its permission behavior.

For example, set a default Codex model and approval policy. Override the model
in one project and choose **Use Desktop default** for approval. The project follows later approval
changes while continuing to use its own model. Desktop rejects an inherited
Codex **Allow all** that would bypass an explicit workspace sandbox choice.

**Copy from workspace** lists workspaces using individual settings. It starts with only models and reasoning efforts selected.
Choose which saved fields to bring into the Desktop draft. **Copy selected
values** keeps the source project's overrides. **Copy and let this workspace
follow** removes the source overrides for those fields in the same save.
Other projects keep their overrides. Review the preview before committing.

## What changes when

Copilot startup permission, resume mode and launch options can inherit. So can
model, effort, approval and sandbox settings supported by Claude Code, Codex
and Antigravity. Custom agents must exist where used. Creating a worktree
requires a Git repository, which General workspaces may lack.

Running processes keep their settings. Existing non-Copilot tabs keep their
launch snapshots. Copilot preserves its stored model and effort on resume.
Explicit session permissions and worktree choices still win. Older tabs
without such choices can use the workspace values. Options such as mode,
agent and remote access may apply again on restart. Side chats keep their
restrictions. Provider and credential settings stay global. Reviewer lists
and tiered review retain their own scope controls.

## Automatic upgrade and recovery

On Windows, macOS and Linux, the first launch with an older `desktop.json`
uses the existing Electron user data directory. No export or reinstall is
needed. Desktop compares each workspace with the old built-in defaults and
preserves differing fields as overrides. It never copies one project's
permissions to another during upgrade. Older files have no edit history, so
fields deliberately set to the old factory value also follow future Desktop
edits. Pin any such fields before changing Desktop defaults.

Desktop keeps a private, byte-for-byte copy named
`desktop.json.pre-defaults-<hash>` next to the settings file. A different
backup can have a numeric suffix. Keep backups private since they can contain
paths, settings and session metadata. An interrupted upgrade can reuse a
matching backup. If backup or publication fails, Desktop warns and retries on
the next save or launch. A newer or inconsistent format blocks writes to
protect the original.

To restore the previous setup, quit Desktop completely, including its tray
process. Keep a separate copy of the current `desktop.json`. Copy the desired
backup to `desktop.json` in the same directory, then relaunch. This restores
the saved tab list and other settings from the backup too. Desktop keeps
distinct backups until you remove them. An older release can read the
effective values but can discard inheritance information when it writes.
Even older builds supporting version 1 defaults can drop the checkbox state
and saved inactive launch overrides. Back up the file before downgrading.
Upgrading again preserves the resulting settings and reapplies the legacy
comparison.

Windows **Settings → Migration** transfers effective workspace values. The
destination retains its own Desktop defaults. Declining permission import
pins the filtered choices, including omitted CLI flags, so permissive
destination defaults cannot restore the excluded choices.

## Implementation and verification

- `workspace-defaults.ts` defines the shared field list and resolves explicit
  overrides, including absent CLI flags, false, blank and unlimited values.
  The file format stores `workspaceDefaultsVersion: 1`, `workspaceDefaults`
  and each profile's `overriddenFields` alongside concrete launch values.
  Only legacy input uses comparison with the old defaults to infer overrides.
- `desktop-config.ts` checks the resolved profiles against those concrete
  values. Startup, late recovery and archive reload use the same guarded
  write queue. A changed source prevents publishing over a concurrent restore.
- `workspace-settings-save.ts` rechecks preview revisions, model and effort
  combinations, and effective reviewer lists when the save reaches the
  front of the queue. A failed write rolls back the changed settings.
- Run `corepack pnpm typecheck`, `corepack pnpm test` and
  `corepack pnpm other-cli-settings:check`. For packaged verification, run
  `node dist/scripts/package-smoke.js <packaged-executable>` after packaging
  on the target OS. Use a graphical session or a virtual display. It launches
  twice with isolated legacy data and verifies the upgrade and backup.
