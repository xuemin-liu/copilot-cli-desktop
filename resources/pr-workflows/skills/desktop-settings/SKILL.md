---
name: desktop-settings
description: Find, read, and open Copilot CLI Desktop settings from an interactive session prompt.
user-invocable: true
---

# Copilot CLI Desktop Settings (`desktop-settings`)

Use this skill when the user asks to find, inspect, explain, or open a Copilot CLI Desktop setting (for example notifications, close-to-tray behavior, session tab limits, workspace launch defaults, reviewers, tiered PR review, model provider summary, or worktree cleanup).

## Choose Your Channel

1. **MCP tools (`copilot-desktop-settings` / Codex session tools)** — preferred when available:
   - `settings_search({ query, scope?, limit? })` — search the Desktop settings catalog by keyword, phrase, or synonym (for example `"close to tray"`, `"reviewers"`, `"checkpoints"`, `"model"`).
   - `settings_get({ scope?, keys?, workspaceId?, includeAllWorkspaces?, includeCatalog?, includeModels? })` — read the current live Desktop settings snapshot (strictly redacted: omits raw folder paths, saved tabs, provider base URLs, and account/host identifiers).
   - `settings_open({ key?, query? })` — open and focus the Desktop Settings window pre-filtered to a setting key or search query.
2. **Per-session shell helper (`COPILOT_DESKTOP_SETTINGS_HELPER`)** — used in Antigravity CLI (Local and WSL) and fallback sessions:
   - **Windows (PowerShell)**:
     - `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_SETTINGS_HELPER" search "<query>"`
     - `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_SETTINGS_HELPER" get [scope]`
     - JSON request via stdin: `'{"action":"get","scope":"global","includeCatalog":true}' | powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_SETTINGS_HELPER" json`
     - `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_SETTINGS_HELPER" open "<key-or-query>"`
   - **macOS / Linux / WSL (`sh`)**:
     - `sh "$COPILOT_DESKTOP_SETTINGS_HELPER" search "<query>"`
     - `sh "$COPILOT_DESKTOP_SETTINGS_HELPER" get [scope]` (or `printf '%s' '{"action":"get","scope":"global"}' | sh "$COPILOT_DESKTOP_SETTINGS_HELPER" json`)
     - `sh "$COPILOT_DESKTOP_SETTINGS_HELPER" open "<key-or-query>"`
   - Read `$COPILOT_DESKTOP_SETTINGS_GUIDE` if you need the full helper usage reference.

## When Settings Tools Are Unavailable

Desktop settings access is enabled only for user-initiated interactive sessions (and is excluded from automated, scheduled, reviewer, side-chat, remote, read-only, plan-mode, and legacy saved sessions from older versions).

If neither the `settings_*` MCP tools nor `COPILOT_DESKTOP_SETTINGS_HELPER` are available in this session:
- Tell the user clearly that Desktop settings tools are not attached to this session.
- Suggest opening a new interactive session tab in Copilot CLI Desktop or opening **Settings** directly from Desktop.
- **Never** read or edit `desktop.json` or other Desktop config files directly as a workaround.

## Workflow

1. **Find settings**: start with `settings_search` (or helper `search`) when the user describes a setting in plain words, or call `settings_get` with a narrow `scope` (`global`, `workspaceDefaults`, `workspace`, `tieredReview`, `provider`, or `all`).
2. **Read current values**: call `settings_get` with `keys` or `scope` to show the user's current value, effective/inherited workspace behavior, and whether a setting is UI-only (`cliWrite: "ui-only"`). Pass `includeModels: true` only when the user asks which CLI models are available.
3. **Open Settings for edits**: in this release (read + open), when the user asks to change a setting, show the current value and call `settings_open` with the setting's canonical `key` (for example `app.closeBehavior` or `workspace.launch.model`) so the Desktop Settings window opens straight to that section.
4. **Session restart notice**: if a tool reports that the conversation changed and asks to restart this session, tell the user to restart the session tab to re-enable Desktop settings access.
