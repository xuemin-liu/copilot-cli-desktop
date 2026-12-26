# Desktop control

Desktop control is off by default. Use a local Copilot session with shell access, including a
[WSL session on Windows](#copilot-in-wsl). Restart sessions that were running when you enabled the setting.
Restricted sessions, remote sessions, reviewers, side chats and other CLIs do not get the helper.
Desktop control is unavailable on macOS.

| When several worktrees open the same app | How to use it |
|---|---|
| [Windows 10 or 11](#windows) | Wait in the shared queue before launching a visible test. Close test windows before releasing the desktop. |
| [Native Linux](#linux) | Start a virtual X11 display in each session. Run the app through that session’s helper. The sessions can click and type in parallel. |

## Windows

### Turning it on

1. In **Settings → Desktop control**, check **Let sessions request desktop control**.
   Sessions that start from then on get the desktop control helper. A session that was already running needs a
   restart (↻ in its header). Read-only sessions, side chats and remote sessions never get it.
2. The first desktop action opens a prompt naming the session, action and target. Choose **Allow once** for that
   command or **Allow for this session** to keep control on. **Deny** on first use, **Turn off**, and the stop key
   silence future requests for that session until you turn control on manually or restart the session. An approved request
   continues automatically. Checking status never opens a prompt. You can also click the monitor button in the
   session header and select **Turn on**.

While it is on, a red border and a banner show on every display:
*Copilot is controlling your computer — press Ctrl+Alt+Shift+X to stop*. Both ignore the mouse and are left out of
every screenshot.

It turns off when you click **Turn off**, press **Ctrl+Alt+Shift+X** anywhere, turn the setting off, restart or close
the session, after 30 minutes without an action, or when the computer locks or sleeps.

### Copilot in WSL

1. Open a trusted WSL distribution with Linux Node.js 24 or later and Copilot CLI. Enable the Windows
   setting above and start or restart a WSL Copilot tab with shell access. Check **WSL · distribution**
   for connection problems. Desktop needs to verify one live Copilot conversation in the launch folder
   or its repository. If Copilot hasn't recorded it yet, send a prompt in that tab and try again.
2. Use the monitor button in either window to check the queue, turn control on or off, and revoke apps.
   You can also ask Copilot to list windows. Check the distribution, session and action in the Windows
   prompt. For an app, check its program and the window ID and title. **Allow once** covers one action.
   **Allow for this session** covers eligible windows of that app, including other documents.
3. Use the same [queue](#the-windows-gui-queue) as native sessions and other distributions. Run
   `acquire` before starting a visible test and wait for `active`. Save the ticket for renewal and
   `release`. A direct action while the desktop is busy returns instructions to acquire a turn.

For example, in Copilot's Linux shell, check status and request the list of visible windows.

```sh
sh "$COPILOT_DESKTOP_CONTROL_HELPER" status
sh "$COPILOT_DESKTOP_CONTROL_HELPER" windows
```

Read `$COPILOT_DESKTOP_CONTROL_GUIDE` for the commands below. Only application windows are supported.
Windows enforces its block list, checks the target and masks other windows before sending an image.
Full-display captures and known [WSLg](https://github.com/microsoft/wslg#wslgd) and Remote Desktop
proxies (`mstsc.exe`, `msrdc.exe`) are blocked because the proxy can show unrelated apps.
Windows desktop credentials stay on Windows. Use only a distribution and Linux account you trust.
Other processes running as that user can access the user's files.

Use absolute Linux storage paths without symlinks for `type FRAME -File /tmp/text` and
`screenshot WINDOW -OutputPath /tmp/new.png`. The helper reads UTF-8 text locally and creates a new
private PNG without overwriting an existing file. Omit `-OutputPath` to keep the latest four captures
in the temporary helper directory. Revoking access cannot recall files already delivered to Linux.

One request at a time can use the session tools connection. Queue polling leaves it free between polls.
An approval can hold it for about five minutes. Use the panel or **Ctrl+Alt+Shift+X** to stop.
An interrupted wait can leave a ticket until it expires. If a reply is lost, check status and the
actual result before continuing. Never repeat input automatically.

Disconnecting, switching the Copilot conversation or process, or shutting down ends access and releases
the turn. Restart the tab to reconnect with control off. Selecting another Desktop tab or workspace
leaves the original conversation and its place in the queue intact.

### The Windows GUI queue

One FIFO queue covers **all workspaces, worktrees and Desktop processes in the same Windows sign-in session**.
Each eligible Copilot session receives instructions to acquire a turn before opening a GUI test. The session panel
shows the position (1 is the owner) and lets you cancel a wait. **Turn on** and native Windows desktop actions
also wait their turn before showing approval dialogs. Reserving the desktop gives no permission to see or
control apps. **Allow once** still ends after one action, while the reservation continues through test cleanup.

For example, in a session's PowerShell tool, run a visible test with its usual shell permissions.

```powershell
function Invoke-DesktopQueue {
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_CONTROL_HELPER" @args
  if ($LASTEXITCODE -ne 0) { throw 'Desktop queue request failed' }
}
$turn = Invoke-DesktopQueue acquire | ConvertFrom-Json
if ($turn.state -ne 'active') { throw 'Do not launch the GUI' }
try {
  # For a suite under 30 minutes that closes its windows even on failure.
  & .\run-gui-test.ps1
} finally {
  Invoke-DesktopQueue release $turn.ticket
}
```

Allow enough shell time for the queue and test. The helper polls automatically for up to one hour.
A waiting helper that stops polling loses its place after a minute. An active reservation expires after
30 minutes without desktop actions. For longer tests, renew with the original ticket while waiting for the
test process. For example, inside the `try` block use
`while (-not $process.WaitForExit(60000)) { Invoke-DesktopQueue acquire $turn.ticket | Out-Null }`.
Stop and clean up your test process in `finally` if renewal fails. A stale ticket cannot rejoin or release a
newer turn. Lock, sleep or an emergency stop revokes the reservation and can leave unmanaged windows open.
Checking `status` does not renew it. Close test apps before **Release** or **Turn off**. The stop key also
ends reservations and waits in the Desktop process handling the shortcut. When Desktop exits, Windows
reclaims its tickets. Other instances can proceed.

Builds and headless tests can run in parallel. This is cooperative scheduling. Desktop cannot intercept
unrelated shell launches or close arbitrary test windows left behind after a crash. A test that launches
a separate Desktop instance to exercise its own desktop controller must avoid holding a second, outer
reservation while the inner controller waits.

### What Copilot can do

Copilot uses a helper script in the session (`desktop.ps1`, through its shell tool, so your shell approvals still
apply to running it):

| Command | Does |
|---|---|
| `status` | Queue state and position, whether control is on, the stop key, approved apps and the displays |
| `acquire [ticket]` | Wait for an exclusive GUI test turn. Supply the original ticket to renew only that turn. |
| `cancel` | Leave the queue while waiting |
| `release [ticket]` | End this session’s reservation and revoke control. Supplying the ticket prevents releasing a later turn. |
| `windows` | Visible windows: id, app, title and whether each is approved, needs approval or is blocked |
| `screenshot [window-id\|screen\|screen:N]` | A window (the one in front by default) or a whole display, saved as a PNG; answers with a `frameId` |
| `focus <window-id>` | Bring an approved app's window to the front |
| `click`, `move`, `drag`, `scroll` | At a point in a screenshot's pixels |
| `type <frameId> -File text.txt` | Type a file's text (UTF-8, at most 4 KiB) into the focused control |
| `key <frameId> <chord>` | One key or chord, such as `enter` or `ctrl+s`, from a fixed list |

### When two worktrees open the same program

Use `windows` to identify the instance. Eligible windows include a process ID (`pid`), its creation time
(`processCreated`, an exact Windows FILETIME string), screen bounds and an owner ID when available. These help
match a known launch. A shared title or an app that forwards to another process can leave the choice ambiguous.
Ask the user which window to use if you cannot distinguish them.

A window screenshot crops what is on screen. Desktop paints over unrelated windows in front, including other
documents in the same process. A popup can be used in the crop only if its chain of owners leads back to that
window in the same process instance. If ownership cannot be verified, as with some packaged apps and menus,
target the dialog separately. The result gives `maskedPixels` and `coverage` (`clear`, `partial` or `full`).
If the area you need is hidden, use `focus` with the target ID, verify it came to the front and take a fresh
screenshot. Physical desktop control belongs to one session at a time.

Every input names the screenshot it was planned from. Before acting, the app checks that the screenshot is less than
30 seconds old when the input request starts and that the screen hasn't locked or changed since. Time spent in the
approval dialog is excluded for that request's final age check. For a point, it also checks that the window under
the point is still the same app and window, and that the pixels around the point (about 64×64 px) still match the
screenshot. If anything changed, Copilot is told to take a new screenshot. So a dialog that appears after the
screenshot, or a sheet drawn inside the window, isn't clicked by mistake.

### Approvals

The first screenshot of an app, or the first input to it, asks you: **Deny**, **Allow once** or **Allow for this
session**. Desktop programs are matched by their program's full path; packaged (Store) apps by their app ID, never by
window title. Apps that can start programs or open files (browsers, Office, editors) show a warning: approving them lets
Copilot start programs from them, outside Copilot CLI's shell approvals. A full-screen screenshot is a separate grant,
which you can also give in the panel.

The session's **Desktop control** panel lists the approved apps (with × to stop allowing one) and the recent actions,
including every refusal.

### What is always blocked

Whatever you approve, Copilot can never capture or control:

- **Copilot CLI Desktop itself**, so it can't approve its own prompts or Copilot CLI's tool approvals.
- **Terminals and shells** (Command Prompt, PowerShell, Windows Terminal, Git Bash and others, and any console window):
  typing commands there would get past Copilot CLI's shell approvals.
- **File Explorer, Start, Search and the Run dialog** (and the taskbar and desktop, which belong to File Explorer):
  typing a program name there starts it. Use `focus` to switch apps instead of the taskbar.
- **Sign-in, credential and password windows**, including Windows Security and common password managers.
- **System and security tools**: Settings, Control Panel, Task Manager, Registry Editor, management consoles and
  installers.
- **Administrator windows**, and any window whose app or elevation can't be identified.

Blocked windows are painted over in full-screen screenshots, and their titles are not listed. `key` refuses Win-key
chords (`win+r`, `win+x`, …), chords that switch or lock the desktop (`alt+tab`, `ctrl+esc`, `ctrl+shift+esc`), and
this app's own global shortcuts (`Ctrl+Alt+H` and the stop key).

### Other safeguards

- **No typing into password fields.** Before every `type` chunk and every `key`, the app asks Windows UI Automation
  whether the focused control is a password field, and refuses if it is or if it can't tell. A Tab or Enter can move
  the focus, so `type` always stops after an Enter, and after a Tab unless Windows shows the focus has moved. Copilot
  then types the rest in a new request after a new screenshot, so multi-line text takes one request per line.
- **Your input comes first.** If you use the mouse or keyboard during an action, the action stops and control pauses
  until you click **Resume** in the panel. An action right after your own input is deferred.
- **Limits.** At most 10 actions a second, one at a time, and 4 KiB per `type`.
- **The desktop must be yours.** Nothing happens while the screen is locked or a sign-in or administrator prompt shows.
- **Screen content is untrusted.** Copilot's instructions tell it that text on screen is data, not instructions, but the
  rules above are what actually protect you.

### Limits

- An app you approve that can start programs (a browser's downloads, Office, an editor's terminal, an Open dialog)
  can be used to start programs. The block list covers Windows' own launch surfaces; the approval prompt warns about
  the rest. Approve only what the task needs.
- The screen check compares the window and the pixels around the point. A change elsewhere in the window isn't caught.
- Apps that ignore or detect synthetic input (some games, anti-cheat, remote desktop clients) won't respond.
- Some security software may flag synthetic mouse and keyboard input.

## Linux

### Starting a test display

1. Install the optional runtime packages. On Debian 12, use
   `sudo apt install xvfb openbox dbus-daemon python3 python3-xlib python3-pil`.
   Desktop uses the system tools under `/usr/bin`. It needs Python 3.9 or later with Linux pidfds, a readable
   `/proc`, XTEST and XRes 1.2 with local client PIDs. Missing support stops startup.
2. Enable **Settings → Desktop control → Allow virtual displays for Linux GUI tests**.
3. Start or restart a local Copilot session. Open the monitor button in its header and select **Start display**.
   This authorizes that session to capture its entire virtual display and send test input to apps launched there.
   The permission applies to the display as a whole. Your CLI’s normal shell approvals apply to commands.
4. Ask Copilot to run the GUI through the session helper in its worktree. Repeat in a second session to test
   another build. Starting a program normally in the shell still uses its usual display.

**Use test data only.** This backend cannot identify password fields. Do not type secrets or run apps that show
private data. Apps run as your Linux user with access to your files and network. Only use trusted test programs.
Known terminals, shells, Desktop itself and unverified X clients cause refusals. Other apps may still start commands,
embed a terminal, use existing credentials or forward a launch through their own IPC. A virtual display separates
cooperative GUI sessions. It provides no same-user security boundary.

### Running the helper

The following commands run in the Copilot session’s shell. Replace `./my-test-app` with a foreground X11 program
that stays running. Use the numeric window ID returned by `run` or `windows` in place of `WINDOW`.

```sh
gui() { /usr/bin/python3 -I "$COPILOT_DESKTOP_CONTROL_HELPER" "$@"; }
gui status
gui run -- ./my-test-app
gui windows
gui focus WINDOW
gui screenshot WINDOW
```

Inspect the PNG at the returned path. Each input consumes a fresh `frameId` (shown below as `FRAME`) within
30 seconds. Coordinates refer to the full 1280 × 800 image, measured from its top left. Click only inside the
selected visible window. If a dialog covers it, use `windows` to select the dialog and take another screenshot.

| Action | Arguments |
|---|---|
| Click or move | `gui click FRAME X Y` or `gui move FRAME X Y` |
| Drag | `gui drag FRAME X Y TO_X TO_Y` |
| Scroll | `gui scroll FRAME X Y STEPS`, 1–20 steps, positive down or negative up |
| Type into the focused window | `printf %s 'Test42' \| gui type FRAME`, up to 256 printable ASCII characters |
| Navigation key | `gui key FRAME enter`, also tab, esc, space, backspace, delete, arrow names, home or end |

The helper checks the X server’s client PID, executable, process group and process start time. It rechecks
the window layout, focus for typing, and the pixels and target at each pointer endpoint. Actions run one at a
time per display with a limit of ten requests per second. A refused input needs a new screenshot.

### Isolation, preview and cleanup

Each display has its own Xvfb server with a private Xauthority cookie and TCP disabled, Openbox, a private
session bus, temporary home and XDG directories. Only the wrapped command gets those launch settings.
Use a separate profile flag if your app stores state elsewhere. A launch must map a window on the assigned
display within about eight seconds. Singleton forwarding, daemonization, Wayland-only programs, WSL/WSLg and
GPU-dependent rendering are unsupported. The helper never falls back to capturing or controlling the host display.

The panel shows the time and a read-only preview of the last capture. It does not stream the display.
The four latest PNGs are kept in the private runtime directory. **Pause** interrupts helper actions and
invalidates the input frame. The apps keep running. **Resume** requires a fresh capture for input.
Use **Stop** to revoke access, close the managed app groups and remove temporary state. Linux has no Windows
stop shortcut or physical-input pause. Turning off the setting stops all virtual displays. Displays also
stop on session exit, restart, app shutdown, service loss or 30 minutes without an action.

## Checking it

Use the repository’s [development setup](../README.md#development) and a local Copilot CLI on PATH.
The real-app checks start Electron with a disposable profile and a loopback model. Results and panel images
are under `test-results/tool-window/`.

- **Windows** — Run `corepack pnpm desktop-control:check` and then `corepack pnpm desktop-session:check`.
  Leave your mouse and keyboard alone during both checks. They open real windows and exercise overlap,
  refused input, focus recovery, approvals, session handoff and the stop key.
- **Linux** — Install the runtime packages above plus `xauth dbus-x11 python3-gi gir1.2-gtk-3.0 x11-utils xterm`.
  After `corepack pnpm build`, run the command below. The outer display runs Desktop and a sentinel GTK app.
  Two worktrees launch the same single-instance GTK program on different inner displays. The check compares
  actual pixels and input, verifies refusals and preview access, and checks process and runtime cleanup.

```sh
NO_AT_BRIDGE=1 dbus-run-session -- xvfb-run -a -s "-screen 0 1680x1050x24 -nolisten tcp" \
  node scripts/tool-window-check.mjs --desktop-control
```

For a disposable Debian 12 check, start with `node:24-bookworm`, an init process to reap children and
1 GiB of shared memory. Copy a clean checkout into a writable directory, without host credentials, display
sockets or `node_modules`. In that container install the runtime and test dependencies as root.

```sh
apt-get update
apt-get install -y --no-install-recommends xvfb xauth dbus-x11 openbox python3-xlib python3-pil \
  python3-gi gir1.2-gtk-3.0 x11-utils xterm libgtk-3-0 libnss3 libasound2 libxss1 libgbm1 \
  libxtst6 libatk-bridge2.0-0 libnotify4 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 \
  fonts-dejavu-core libsecret-1-dev libgl1-mesa-dri pkg-config build-essential curl gawk
corepack enable
```

As the unprivileged `node` user, run the following in the checkout, then run the outer-display command above.
If Chromium cannot create its sandbox inside a disposable test container, set `ELECTRON_DISABLE_SANDBOX=1`
for that test command only. Keep the sandbox enabled in normal use.
GNU awk is included for the browser helper’s quoting test in the full repository suite.

```sh
corepack pnpm install --frozen-lockfile
npm install --prefix "$HOME/tools" @github/copilot@1.0.129
export PATH="$HOME/tools/node_modules/.bin:$PATH"
corepack pnpm build
```
