# DeepSeek Harness Desktop feature parity

This document audits Copilot CLI Desktop against the sibling DeepSeek Harness Desktop application and its embedded official Harness Web UI. “Equivalent” means the user-facing capability is present using the integration surface GitHub Copilot CLI actually exposes. It does not mean terminal output is reimplemented as an unrelated HTML chat client.

## Desktop shell and navigation

Settings also provides Windows setup migration through a ZIP archive, import
previews, workspace mapping, and recovery backups. See [migration.md](migration.md)
for supported categories and the separate history compatibility gate.

| DeepSeek Harness capability | Copilot CLI Desktop equivalent | Status |
| --- | --- | --- |
| Persistent AI-tool sidebar | Copilot-branded sidebar with workspace groups and sessions | Equivalent |
| Collapsible sidebar rail | Sidebar collapse/expand control with a compact action rail | Equivalent |
| New Session action | + beside each workspace, Ctrl+T, the File menu and the tray ask for a session name (the project's name by default), then start a PTY-backed Copilot CLI session there using its default resume mode | Equivalent |
| Workspace list | Recent path-keyed workspace profiles | Equivalent |
| Workspace/session search | Sidebar search filters names, paths, live session titles and session IDs | Equivalent |
| Group/order view options | Workspace vs one-list grouping and manual vs last-activity ordering | Equivalent |
| Add workspace | Native directory picker | Equivalent |
| Session list and native tabs | Sidebar session rows plus top tabs, lifecycle indicators, close/activate shortcuts | Equivalent |
| Generated session titles | Fresh sessions receive `--name`; desktop titles can also be renamed locally | Equivalent at creation; later local renames do not interrupt an active prompt to inject `/rename` |
| Settings anchored in sidebar | Persistent Settings action | Equivalent |
| Multiple Harness windows sharing one web server | Not enabled for PTY sessions | Not safely applicable: a ConPTY has one authoritative viewport; independently resized terminal renderers would corrupt layout and input ownership |

## Agent interaction

| DeepSeek Harness capability | Copilot CLI Desktop equivalent | Status |
| --- | --- | --- |
| Rich Chat view | Real Copilot terminal/TUI rendered by xterm.js | Equivalent upstream UI |
| Trajectory/tool-call view | Copilot CLI renders its own tool execution and approval UI in the terminal; the sidebar row adds a live line naming the running tools (allowlisted titles, file names only) with an elapsed clock | Equivalent upstream TUI plus a sidebar summary; ACP now offers a public-preview structured stream for a future hybrid frontend |
| Message composer | Copilot CLI interactive prompt | Equivalent upstream UI |
| File attachments | “New Session with Attachments…” passes official `--attachment` arguments | Equivalent |
| Model selector | Per-workspace initial model/reasoning/context settings plus Copilot's native `/model` picker | Equivalent |
| Plan/execute modes | Per-workspace interactive, plan, autopilot, and plan-then-autopilot defaults plus native Shift+Tab switching | Equivalent |
| Session history/resume | Deterministic UUIDs, Copilot names, auto-resume, continue, interactive picker, and remote connect | Equivalent |
| Forked side discussion | Independent, resizable right-hand PTY with read/search-only tools; original keeps running | Implemented via isolated snapshot + Copilot fork RPC (CLI 1.0.82+); confirm source UUID after native session switches; not an OS sandbox |
| Token/tool metrics | Copilot CLI status/usage rendering and upstream OpenTelemetry export | Equivalent upstream; a native metrics dashboard is optional rather than required for parity |
| Computer use (screen, mouse and keyboard in other apps) | Per-session desktop control helper over a token-protected loopback endpoint; per-app approval, a fixed block list, frame and pixel checks, a banner and a stop key ([docs/desktop-control.md](desktop-control.md)) | Windows only, off by default; macOS and Linux not yet |

## Workspaces, permissions, and process access

| DeepSeek Harness capability | Copilot CLI Desktop equivalent | Status |
| --- | --- | --- |
| Named recent workspace profiles | Named profiles keyed by normalized folder path | Equivalent |
| Read-only permission | Restricted preset uses `--available-tools=view,glob,grep,ask_user` | Explicit allowlist; mutating, network, extension, memory, and delegated-agent tools are unavailable to the model |
| Workspace/default permission | Copilot-default mode (honors upstream `defaultPermissionMode`) and trusted-directory mode | Equivalent; the UI does not overstate the safety of an upstream allow-all default |
| Full computer access | Official Copilot `--allow-all` mode | Equivalent |
| Per-session permission changes | Profile permission initializes new sessions; structured Copilot permission events update and persist each tab's approval mode independently | Equivalent; launch-time tool/path restrictions remain explicit and are preserved separately from the runtime mode |
| Permission shown in Settings/tray | Settings access card, session-owned sidebar badge, and active-session tray label | Equivalent |
| Windows elevation warning | Detects integrity level and warns when sessions inherit administrator rights | Equivalent |
| Native browse support | Electron’s native directory picker | Equivalent; no embedded Web UI patch is required |

## Credentials and providers

| DeepSeek Harness capability | Copilot CLI Desktop equivalent | Status |
| --- | --- | --- |
| Windows DPAPI protected vault | Electron `safeStorage` vault with no plaintext fallback | Equivalent |
| Multiple provider credentials | Official `COPILOT_PROVIDER_API_KEY`, `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, and `GITHUB_TOKEN` variables | Equivalent to Copilot’s supported credential surface |
| Provider endpoint/model/type | Global BYOK provider settings for OpenAI-compatible, Azure, and Anthropic endpoints | Equivalent |
| Offline provider mode | Official `COPILOT_OFFLINE=true` setting | Equivalent |
| Inherited environment precedence | Inherited values override protected/configured values and are shown read-only | Equivalent |
| Prevent secrets reaching tools | Authenticated sessions and fork helpers receive `--secret-env-vars`; vault credentials are withheld from resource and unrelated helpers | Copilot-specific additional protection |
| Migrate Harness plaintext credential YAML | No equivalent plaintext desktop store exists | Not applicable |

## Lifecycle, recovery, and operating-system integration

| DeepSeek Harness capability | Copilot CLI Desktop equivalent | Status |
| --- | --- | --- |
| Runtime supervision | One supervised PTY process per session with restart/crash handling | Equivalent |
| Startup checkpoints for local HTTP server | CLI resolution diagnostics plus per-tab starting/running/crashed states | Equivalent to CLI lifecycle; HTTP URL/readiness stages are not applicable |
| Recent output and diagnostics | Bounded session backlog, private rotating session/app logs, and copyable redacted diagnostics | Equivalent |
| Restart runtime | Restart active/crashed Copilot session from UI, menu, or tray | Equivalent per-session model |
| Tray/background behavior | Configurable tray, close-to-tray, status, actions, and explicit quit | Equivalent |
| Native notifications | Approval, completion, and crash notifications route to the relevant tab | Equivalent; approval/session recognition uses documented terminal heuristics |
| Launch at login | Installed-build login registration | Equivalent |
| Global show/hide shortcut | Optional Ctrl+Alt+H registration | Equivalent |

## Updates, releases, packaging, and automation

| DeepSeek Harness capability | Copilot CLI Desktop equivalent | Status |
| --- | --- | --- |
| Electron update center | Check, download progress, install/restart, releases link | Equivalent |
| Previous release rollback link | Opens the previously recorded version’s release | Equivalent |
| Signed public releases | The [Windows workflow](../.github/workflows/release.yml) checks Authenticode on the app and installer. Without a signing certificate it marks the draft unsigned. | Signing depends on the release configuration |
| Packaged dependency audit | Verifies ASAR, executable, native node-pty addon, Electron fuses, and exclusion of tests/maps/fixtures | Equivalent to Copilot’s runtime shape |
| Runtime compatibility schedule | [CI](../.github/workflows/ci.yml) tests pushes, pull requests from forks, manual runs and the daily release. The separate [compatibility check](workflow-capabilities.md) exercises an installed CLI against a local mock model. | No weekly CLI compatibility run |
| Dependency update automation | Dependabot for npm and GitHub Actions | Equivalent |
| Copilot CLI install/update | Native install, repair, update, version, and capability status | Equivalent plus recovery workflow |
| Extension management | Native plugin/skill/MCP discovery and management backed by official Copilot commands | Equivalent |
| Background control CLI | Token-protected controller plus official programmatic `run --prompt` workflow | Equivalent |

## Architectural boundary

DeepSeek Harness publishes a complete Web UI and a local HTTP server, so its desktop wrapper embeds structured routes, sessions, messages, and trajectories. GitHub Copilot CLI publishes three applicable supported surfaces: its terminal UI, programmatic prompt mode, and the public-preview Agent Client Protocol (ACP) server.

The production desktop continues to use the full upstream TUI because terminal-only dialogs such as diff, resume, tasks, login, and settings are not all available through ACP. ACP does provide streamed agent messages, permission requests, session IDs, and authoritative command discovery, so a future rich chat/tool-card view should use ACP with a TUI fallback. Parsing terminal escape sequences into an HTML chat view remains explicitly out of scope.

Copilot's OpenTelemetry export is the supported structured source for token, cost, latency, tool-call, and code-change metrics. The app does not claim that these metrics are unavailable simply because they are not duplicated in the desktop renderer.
