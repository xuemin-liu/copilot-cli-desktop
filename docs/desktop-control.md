# Desktop control

Desktop control lets a Copilot session see your screen and use the mouse and keyboard in other apps on your Windows
computer, for tasks that files, shell commands and the session's Debug browser can't do. It is off by default, it is
turned on per session, and every app Copilot touches needs your approval first.

Windows 10 and 11 only. On macOS and Linux the setting is shown but can't be turned on.

## Turning it on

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
the session, after 30 minutes without an action, or when the computer sleeps. Turning it on in one session turns it off
in any other: only one session controls the desktop at a time.

## What Copilot can do

Copilot uses a helper script in the session (`desktop.ps1`, through its shell tool, so your shell approvals still
apply to running it):

| Command | Does |
|---|---|
| `status` | Whether control is on, the stop key, approved apps and the displays |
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
screenshot. Physical desktop control still belongs to one session at a time. Other sessions can keep running
tests that interact directly with their own application.

Every input names the screenshot it was planned from. Before acting, the app checks that the screenshot is less than
30 seconds old when the input request starts and that the screen hasn't locked or changed since. Time spent in the
approval dialog is excluded for that request's final age check. For a point, it also checks that the window under
the point is still the same app and window, and that the pixels around the point (about 64×64 px) still match the
screenshot. If anything changed, Copilot is told to take a new screenshot. So a dialog that appears after the
screenshot, or a sheet drawn inside the window, isn't clicked by mistake.

## Approvals

The first screenshot of an app, or the first input to it, asks you: **Deny**, **Allow once** or **Allow for this
session**. Desktop programs are matched by their program's full path; packaged (Store) apps by their app ID, never by
window title. Apps that can start programs or open files (browsers, Office, editors) show a warning: approving them lets
Copilot start programs from them, outside Copilot CLI's shell approvals. A full-screen screenshot is a separate grant,
which you can also give in the panel.

The session's **Desktop control** panel lists the approved apps (with × to stop allowing one) and the recent actions,
including every refusal.

## What is always blocked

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

## Other safeguards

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

## Limits

- An app you approve that can start programs (a browser's downloads, Office, an editor's terminal, an Open dialog)
  can be used to start programs. The block list covers Windows' own launch surfaces; the approval prompt warns about
  the rest. Approve only what the task needs.
- The screen check compares the window and the pixels around the point. A change elsewhere in the window isn't caught.
- Apps that ignore or detect synthetic input (some games, anti-cheat, remote desktop clients) won't respond.
- Some security software may flag synthetic mouse and keyboard input.

## Checking it

`npm run desktop-control:check` runs a real check on your desktop. It opens its own small test window, clicks and types
in it, and checks the refusals and the stop key. Leave the mouse and keyboard alone for the 30 seconds it takes.
