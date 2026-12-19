"""Shell-side helper. Only this side, subject to the CLI's shell approvals, can launch an app."""

import http.client
import json
import os
import select
import signal
import subprocess
import sys
import time


def request(state, command, body):
    connection = http.client.HTTPConnection("127.0.0.1", state["port"], timeout=20)
    try:
        connection.request("POST", "/desktop/" + command, json.dumps(body), {
            "Content-Type": "application/json", "Authorization": "Bearer " + state["token"]})
        response = connection.getresponse()
        result = json.loads(response.read())
        if response.status != 200:
            raise ValueError(result.get("message", "Display action was refused."))
        return result
    finally:
        connection.close()


def keep_app(state, monitor, env, args, output):
    # A launcher outside the interactive terminal survives its command returning. Keep
    # the group leader unreaped until cleanup, so a recycled PID cannot target another group.
    os.setsid()
    with open(os.devnull, "r+b", buffering=0) as null:
        for fd in (0, 1, 2):
            os.dup2(null.fileno(), fd)
    app = None
    try:
        if select.select([monitor], [], [], 0)[0]:
            raise ValueError("The virtual display has stopped.")
        app = subprocess.Popen(args, env=env, start_new_session=True)
        child = os.pidfd_open(app.pid)
        mapped = request(state, "mapped", {"pid": app.pid, "ticket": env["WORKTREE_GUI_LAUNCH"]})
        os.write(output, json.dumps(mapped).encode())
        os.close(output)
        output = None
        select.select([monitor, child], [], [])
    except (OSError, ValueError, http.client.HTTPException) as exc:
        if output is not None:
            os.write(output, json.dumps({"error": str(exc)}).encode())
    finally:
        if app is not None:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(app.pid, sig)
                except ProcessLookupError:
                    break
                if sig == signal.SIGTERM:
                    time.sleep(0.25)
            app.wait()


def launch(state, args):
    binding = request(state, "launch", {})
    # The worker owns the display for its entire lifetime. A pidfd stays bound to
    # this exact worker even after a crash, PID reuse, or an immediate restart.
    monitor = os.pidfd_open(binding["worker"])
    if request(state, "status", {})["worker"] != binding["worker"]:
        raise ValueError("The virtual display changed. Start again.")
    # Keep the worktree's build environment, but drop ambient control sockets,
    # CLI providers and display/session settings before applying the private binding.
    prefixes = ("COPILOT_", "GITHUB_", "GH_", "OPENAI_", "ANTHROPIC_", "CODEX_", "CLAUDE_", "VSCODE_", "SSH_",
                "WAYLAND_", "DBUS_", "XDG_", "AT_SPI_", "ELECTRON_", "GDK_", "GTK_", "QT_", "GIO_LAUNCHED_")
    env = {k: v for k, v in os.environ.items() if not k.startswith(prefixes)
           and k not in ("DISPLAY", "XAUTHORITY", "SESSION_MANAGER", "ICEAUTHORITY", "XAUTHLOCALHOSTNAME",
                         "DESKTOP_STARTUP_ID", "XMODIFIERS", "MOZ_ENABLE_WAYLAND", "GNOME_KEYRING_CONTROL",
                         "GIT_ASKPASS", "XENVIRONMENT", "BROWSER")}
    env.update(binding["environment"])
    if not env.get("DISPLAY", "").startswith(":") or not env.get("XAUTHORITY") or not env.get("WORKTREE_GUI_LAUNCH"):
        raise ValueError("The private display settings are incomplete. Stop and restart the virtual display.")
    read, write = os.pipe()
    if os.fork() == 0:
        os.close(read)
        try:
            keep_app(state, monitor, env, args, write)
        finally:
            os._exit(0)
    os.close(write)
    with os.fdopen(read) as pipe:
        result = json.load(pipe)
    if "error" in result:
        raise ValueError(result["error"])
    return result


def main():
    command, *args = sys.argv[1:] or ["status"]
    try:
        with open(os.environ["COPILOT_DESKTOP_CONTROL_STATE"]) as stream:
            state = json.load(stream)
    except FileNotFoundError:
        if command == "status":
            return {"enabled": False}
        raise ValueError("Start the virtual display from this session's Desktop control panel first.")
    if command == "run" and len(args) >= 2 and args[0] == "--":
        return launch(state, args[1:])
    if command in ("status", "windows") and not args:
        return request(state, command, {})
    if command in ("screenshot", "focus") and len(args) == 1:
        return request(state, command, {"window": int(args[0])})
    if command == "type" and len(args) == 1:
        return request(state, command, {"frameId": args[0], "text": sys.stdin.read(257)})
    if command == "key" and len(args) == 2:
        return request(state, command, {"frameId": args[0], "key": args[1]})
    sizes = {"click": 3, "move": 3, "scroll": 4, "drag": 5}
    if command in sizes and len(args) == sizes[command]:
        return request(state, command, {"frameId": args[0], "points": [int(v) for v in args[1:]]})
    raise ValueError("Use status, run -- COMMAND, windows, focus ID, screenshot ID, click|move FRAME X Y, "
                     "drag FRAME X Y TO_X TO_Y, scroll FRAME X Y STEPS, key FRAME KEY or type FRAME < FILE.")


try:
    print(json.dumps(main()))
except (ValueError, OSError, KeyError, http.client.HTTPException) as problem:
    sys.exit(str(problem))
