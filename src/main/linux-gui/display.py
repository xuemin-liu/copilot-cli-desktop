"""One X server and controller per enabled Linux tab. Commands arrive only on the parent's pipe."""

import base64
import contextlib
import ctypes
import io
import json
import os
from pathlib import Path
import secrets
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import time

WIDTH, HEIGHT = 1280, 800
DIRECTORY = Path(sys.argv[1])
DESKTOP = os.path.realpath(sys.argv[2])
PARENT = os.getppid()

# The display is for cooperative test apps. Reject known command surfaces even
# inside it. The executable comes from /proc and the client PID from XRes.
BLOCKED = set("""
sh bash dash zsh fish ksh csh tcsh busybox pwsh xterm uxterm rxvt urxvt urxvtd
alacritty kitty foot footclient konsole wezterm-gui gnome-terminal-server
gnome-console kgx ptyxis xfce4-terminal mate-terminal lxterminal qterminal
tilix terminator guake yakuake st sakura x-terminal-emulator x-terminal-emulator.wrapper
gnome-terminal gnome-tweaks gnome-control-center nautilus thunar dolphin
copilot-cli-desktop copilot-desktop 1password keepassxc bitwarden pinentry
""".split())


def emit(data):
    print(json.dumps(data), flush=True)


def check(condition, message):
    if not condition:
        raise ValueError(message)


def load_dependencies():
    global X, XK, Display, protocol, error, Image
    check(hasattr(os, "pidfd_open"), "Linux display control needs Python 3.9+ and Linux pidfd support.")
    os.close(os.pidfd_open(os.getpid()))
    for program in ("Xvfb", "dbus-daemon", "openbox"):
        check(os.access("/usr/bin/" + program, os.X_OK), "Install " + program + " for virtual display control.")
    try:
        from Xlib import X, XK, protocol, error
        from Xlib.display import Display
        from Xlib.ext import res, xtest  # Require the XRes 1.2 and XTEST bindings.
    except ImportError as exc:
        raise ValueError("Install python3-xlib with XRes and XTEST support.") from exc
    try:
        from PIL import Image
    except ImportError as exc:
        raise ValueError("Install python3-pil for virtual display screenshots.") from exc


def process(pid):
    # /proc/PID/stat's comm can contain spaces and parentheses. pgrp and
    # starttime are fields 5 and 22. Preserve the kernel's full integer.
    fields = Path("/proc", str(pid), "stat").read_text().rsplit(")", 1)[1].split()
    check(fields[0] != "Z", "The app exited before it could be verified.")
    return int(fields[2]), fields[19]


def environment():
    home = DIRECTORY / "home"
    folders = {"HOME": home, "XDG_RUNTIME_DIR": DIRECTORY / "runtime", "XDG_CONFIG_HOME": home / ".config",
               "XDG_DATA_HOME": home / ".local/share", "XDG_STATE_HOME": home / ".local/state",
               "XDG_CACHE_HOME": home / ".cache", "TMPDIR": DIRECTORY / "tmp"}
    for folder in folders.values():
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = {name: str(folder) for name, folder in folders.items()}
    env.update(XAUTHORITY=str(DIRECTORY / "authority"), XDG_SESSION_TYPE="x11", GDK_BACKEND="x11",
               QT_QPA_PLATFORM="xcb", SDL_VIDEODRIVER="x11", ELECTRON_OZONE_PLATFORM_HINT="x11",
               OZONE_PLATFORM="x11", NO_AT_BRIDGE="1", DBUS_SESSION_BUS_ADDRESS="unix:path=" + str(DIRECTORY / "bus"))
    return env


def write_authority(path, cookie, number):
    # Xauthority FamilyLocal. An empty display number allows Xvfb to read
    # its cookie before -displayfd reports the allocated display number.
    fields = (socket.gethostname().encode(), number, b"MIT-MAGIC-COOKIE-1", cookie)
    with open(path, "wb") as stream:
        stream.write(struct.pack(">H", 256))
        for data in fields:
            stream.write(struct.pack(">H", len(data)) + data)


class Services:
    def __init__(self):
        self.children = []
        self.env = environment()
        self.epoch = self.interrupts = 0
        os.set_blocking(3, False)
        self.worker = os.getpid()
        self.libc = ctypes.CDLL(None)

    def watch_parent(self):
        # Called between fork and exec in this single-threaded supervisor.
        if self.libc.prctl(1, signal.SIGTERM, 0, 0, 0) or os.getppid() != self.worker:
            os._exit(1)

    def spawn(self, *args, pass_fds=()):
        child = subprocess.Popen(args, pass_fds=pass_fds, start_new_session=True, preexec_fn=self.watch_parent,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.children.append(child)
        return child

    def alive(self):
        if os.getppid() != PARENT or any(p.poll() is not None for p in self.children):
            raise RuntimeError("A virtual display service stopped. Start the display again.")

    def check(self):
        self.alive()
        # fd 3 carries one byte per interruption, even if Pause and Resume
        # both happen before the first request is taken off stdin.
        with contextlib.suppress(BlockingIOError):
            while True:
                data = os.read(3, 4096)
                if not data:
                    raise SystemExit()
                self.interrupts += len(data)
        check(self.interrupts == self.epoch, "The display action was interrupted.")

    def start(self):
        os.environ.update(self.env)
        cookie = secrets.token_bytes(16)
        write_authority(self.env["XAUTHORITY"], cookie, b"")
        read, write = os.pipe()
        try:
            self.xserver = self.spawn("/usr/bin/Xvfb", "-displayfd", str(write), "-auth", self.env["XAUTHORITY"],
                                      "-nolisten", "tcp", "-noreset", "-screen", "0", f"{WIDTH}x{HEIGHT}x24",
                                      pass_fds=(write,))
        finally:
            os.close(write)
        with os.fdopen(read, "rb") as pipe:
            check(select.select([pipe], [], [], 5)[0], "Xvfb did not start in time.")
            number = pipe.readline(12).strip()
        check(number.isdigit(), "Xvfb could not allocate a display.")
        write_authority(self.env["XAUTHORITY"], cookie, number)
        self.env["DISPLAY"] = os.environ["DISPLAY"] = ":" + number.decode()
        d = Display(self.env["DISPLAY"])
        check(d.has_extension("XTEST") and d.has_extension("X-Resource"), "Xvfb requires XTEST and X-Resource.")
        version = d.res_query_version()
        check((version.server_major, version.server_minor) >= (1, 2), "XRes 1.2 is required to identify local windows.")
        check(d.screen().root_depth == 24 and d.display.info.image_byte_order == X.LSBFirst,
              "Unsupported Xvfb pixel format.")
        self.spawn("/usr/bin/dbus-daemon", "--session", "--nofork", "--nopidfile",
                   "--address=" + self.env["DBUS_SESSION_BUS_ADDRESS"])
        # No desktop menu, startup applications or command shortcuts.
        config = DIRECTORY / "wm.xml"
        config.write_text('<openbox_config xmlns="http://openbox.org/3.4/rc"><desktops><number>1</number>'
                          '</desktops><keyboard/><mouse/></openbox_config>')
        self.wm = self.spawn("/usr/bin/openbox", "--sm-disable", "--config-file", str(config))
        wm_check = d.intern_atom("_NET_SUPPORTING_WM_CHECK")
        for _ in range(100):
            self.check()
            if (DIRECTORY / "bus").is_socket() and d.screen().root.get_full_property(wm_check, X.AnyPropertyType):
                return d
            time.sleep(.04)
        raise ValueError("Openbox and the private session bus did not become ready.")

    def close(self):
        for sig in (signal.SIGTERM, signal.SIGKILL):
            for child in reversed(self.children):
                if child.returncode is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, sig)
            if sig == signal.SIGTERM:
                time.sleep(.25)
        for child in self.children:
            child.wait()
        with contextlib.suppress(OSError):
            if os.path.samestat(os.lstat(DIRECTORY), os.stat(".")):
                shutil.rmtree(DIRECTORY)


class PendingClient(ValueError):
    """XRes may list a connecting client before its local PID is available."""


class Controller:
    def __init__(self, services, display):
        self.services = services
        self.d = display
        self.root = display.screen().root
        self.groups = {}
        self.launch = None
        self.frame = None
        self.files = []
        self.refresh_clients()

    def refresh_clients(self):
        # XRes returns resource bases, not arbitrary client-supplied window properties.
        verified = {}
        ids = self.d.res_query_client_ids([dict(client=0, mask=2)]).ids
        pids = {v.spec.client: v.value[0] for v in ids if v.value and v.spec.mask == 2}
        check(os.getpid() in pids.values(), "XRes could not verify local client PIDs.")
        for client in self.d.res_query_clients().clients:
            base = client.resource_base
            pid = pids.get(base)
            if not pid:
                raise PendingClient("XRes could not verify an X11 client.")
            verified[base] = (client.resource_mask, pid)
        self.clients = verified

    def owner(self, window):
        for base, (mask, pid) in self.clients.items():
            if (window.id & ~mask) == base:
                return pid
        raise ValueError("The window owner could not be verified.")

    def identity(self, pid):
        group, start = process(pid)
        check(group in self.groups and process(group) == (group, self.groups[group]),
              "A window is outside this session's verified launches.")
        exe = os.readlink(f"/proc/{pid}/exe")
        check(exe != DESKTOP and not exe.endswith(" (deleted)") and Path(exe).name.lower() not in BLOCKED,
              "A terminal, shell, Desktop or unsupported app is on this display. Stop it before continuing.")
        return pid, start, exe

    def windows(self):
        self.refresh_clients()
        return self.client_windows()

    def client_windows(self):
        # Refuse the whole display if another client (including an embedded
        # terminal) could contribute pixels or intercept the simulated input.
        trusted = {os.getpid(), self.services.xserver.pid, self.services.wm.pid}
        identities = {pid: self.identity(pid) for pid in {item[1] for item in self.clients.values()} - trusted}
        result = {}
        for outer in reversed(self.root.query_tree().children):
            if not self.visible(outer):
                continue
            # Openbox reparents normal clients. Override-redirect menus are direct root children.
            children = outer.query_tree().children if self.owner(outer) == self.services.wm.pid else [outer]
            for window in reversed(children):
                pid = self.owner(window)
                if pid == self.services.wm.pid or not self.visible(window):
                    continue
                check(pid in identities, "Unverified display window.")
                origin = self.root.translate_coords(window, 0, 0)
                geom = window.get_geometry()
                result[window.id] = (identities[pid], origin.x, origin.y, geom.width, geom.height)
        return result

    def same_layout(self, captured):
        # The window map is in front-to-back order. Dict equality alone would
        # miss two unchanged windows swapping places over identical pixels.
        return tuple(captured.items()) == tuple(self.windows().items())

    @staticmethod
    def visible(window):
        attr = window.get_attributes()
        return attr.map_state == X.IsViewable and attr.win_class == X.InputOutput

    @contextlib.contextmanager
    def locked(self):
        self.services.check()
        self.d.grab_server()
        try:
            yield
        finally:
            self.d.ungrab_server()
            self.d.sync()

    def mapped(self, pid, ticket):
        check(type(pid) is int and pid > 1, "Invalid launch PID.")
        check(self.launch and self.launch[0] == ticket and time.monotonic() < self.launch[1],
              "The launch expired or belongs to another display.")
        self.launch = None
        for attempt in range(160):
            if attempt:
                time.sleep(.05)
            with self.locked():
                try:
                    self.refresh_clients()
                except PendingClient:
                    # No pixels or input until every connection can be identified.
                    # Only launch waits through a pending X11 handshake.
                    if attempt == 159:
                        raise
                    continue
                # Only inspect a group that has actually connected to this X server.
                # The single-use marker ties the leader to this specific run.
                if any(os.getpgid(client) == pid for _, client in self.clients.values()):
                    group, start = process(pid)
                    marker = ("WORKTREE_GUI_LAUNCH=" + ticket).encode()
                    check(group == pid and marker in Path(f"/proc/{pid}/environ").read_bytes().split(b"\0"),
                          "The window did not come from this launch.")
                    matched = None
                    self.groups[group] = start
                    try:
                        for window, (identity, *_) in self.client_windows().items():
                            if os.getpgid(identity[0]) == group:
                                matched = {"window": window, "pid": identity[0]}
                                return matched
                    finally:
                        if not matched:
                            self.groups.pop(group, None)
        raise ValueError("No window appeared on this session display. Check X11 support and single-instance forwarding.")

    def focused(self, target):
        focus = self.d.get_input_focus().focus
        for _ in range(32):
            if not hasattr(focus, "id") or focus.id == self.root.id:
                return False
            if focus.id == target:
                return True
            focus = focus.query_tree().parent
        return False

    def focus(self, target):
        with self.locked():
            windows = self.windows()
            check(target in windows, "Select a visible window from this session.")
            event = protocol.event.ClientMessage(window=target, client_type=self.d.intern_atom("_NET_ACTIVE_WINDOW"),
                                                 data=(32, [2, X.CurrentTime, 0, 0, 0]))
            self.root.send_event(event, event_mask=X.SubstructureRedirectMask | X.SubstructureNotifyMask)
        for _ in range(20):
            with self.locked():
                check(self.windows().get(target) == windows[target], "The window changed.")
                if self.focused(target):
                    return {"focused": True}
            time.sleep(.025)
        raise ValueError("The window did not receive focus. Check for a dialog.")

    def capture(self):
        check(self.root.get_geometry().width == WIDTH and self.root.get_geometry().height == HEIGHT,
              "The display size changed. Restart the virtual display.")
        data = self.root.get_image(0, 0, WIDTH, HEIGHT, X.ZPixmap, 0xffffffff)
        return Image.frombytes("RGB", (WIDTH, HEIGHT), data.data, "raw", "BGRX")

    def screenshot(self, target):
        with self.locked():
            windows = self.windows()
            check(target in windows, "Select a visible window from this session.")
            image = self.capture()
            focus = self.d.get_input_focus().focus
        frame = secrets.token_hex(12)
        self.frame = (frame, time.monotonic(), target, windows, focus, image)
        path = DIRECTORY / (frame + ".png")
        with path.open("xb") as file:
            image.save(file, format="PNG")
        self.files.append(path)
        if len(self.files) > 4:
            self.files.pop(0).unlink(missing_ok=True)
        preview = io.BytesIO()
        image.resize((640, 400)).save(preview, format="PNG")
        return {"frameId": frame, "window": target, "path": str(path), "width": WIDTH, "height": HEIGHT,
                "preview": base64.b64encode(preview.getvalue()).decode()}

    def pointer_target(self, target, x, y):
        window = self.root
        for _ in range(32):
            window = window.translate_coords(self.root, x, y).child
            if not window:
                break
            if window.id == target:
                return
        raise ValueError("Another window is under the pointer. Focus the target and capture again.")

    def pointer(self, command, points, target, layout, image):
        count = {"click": 2, "move": 2, "scroll": 3, "drag": 4}[command]
        check(isinstance(points, list) and len(points) == count and all(type(p) is int for p in points),
              "Expected whole pixel coordinates.")
        if command == "scroll":
            check(0 < abs(points[2]) <= 20, "Use 1 to 20 scroll steps.")
        _, left, top, width, height = layout[target]
        coords = [(points[0], points[1])]
        if command == "drag":
            coords.append((points[2], points[3]))
        with self.locked():
            check(self.same_layout(layout), "The display changed. Capture again.")
            current = self.capture()
            for x, y in coords:
                check(0 <= x < WIDTH and 0 <= y < HEIGHT and left <= x < left + width and top <= y < top + height,
                      "The point is outside the selected window.")
                rect = (x - 16, y - 16, x + 16, y + 16)
                check(image.crop(rect).tobytes() == current.crop(rect).tobytes(), "The point changed. Capture again.")
                self.pointer_target(target, x, y)
            self.services.check()
            self.d.xtest_fake_input(X.MotionNotify, x=points[0], y=points[1])
            if command != "move":
                button = (5 if points[2] > 0 else 4) if command == "scroll" else 1
                for _ in range(abs(points[2]) if command == "scroll" else 1):
                    self.d.xtest_fake_input(X.ButtonPress, button)
                    if command == "drag":
                        self.d.xtest_fake_input(X.MotionNotify, x=points[2], y=points[3])
                    self.d.xtest_fake_input(X.ButtonRelease, button)

    def keyboard(self, command, body, target, layout, focus, taken):
        if command == "key":
            names = {"enter": "Return", "tab": "Tab", "esc": "Escape", "escape": "Escape", "space": "space",
                     "backspace": "BackSpace", "delete": "Delete", "up": "Up", "down": "Down",
                     "left": "Left", "right": "Right", "home": "Home", "end": "End"}
            key = body.get("key")
            check(isinstance(key, str) and key in names, "Use a supported navigation key or type printable text.")
            symbols = [XK.string_to_keysym(names[key])]
        else:
            text = body.get("text")
            check(isinstance(text, str) and 0 < len(text) <= 256 and all(32 <= ord(c) <= 126 for c in text),
                  "Type 1 to 256 printable ASCII characters. Send Tab and Enter separately.")
            symbols = [ord(c) for c in text]
        shift = self.d.keysym_to_keycode(XK.XK_Shift_L)
        keys = [self.d.keysym_to_keycodes(symbol) for symbol in symbols]
        strokes = [next(((code, index) for code, index in choices if index < 2), None) for choices in keys]
        check(shift and all(strokes), "The virtual keyboard cannot type this text.")
        for code, shifted in strokes:
            with self.locked():
                check(time.monotonic() - taken < 30 and self.same_layout(layout) and self.focused(target)
                      and self.d.get_input_focus().focus == focus, "Keyboard focus or display changed. Capture again.")
                self.services.check()
                if shifted:
                    self.d.xtest_fake_input(X.KeyPress, shift)
                self.d.xtest_fake_input(X.KeyPress, code)
                self.d.xtest_fake_input(X.KeyRelease, code)
                if shifted:
                    self.d.xtest_fake_input(X.KeyRelease, shift)

    def handle(self, command, body):
        self.services.check()
        if command == "status":
            return {"display": self.services.env["DISPLAY"], "worker": os.getpid(), "backend": "Xvfb",
                    "hardwareAcceleration": False, "passwordDetection": False}
        if command == "launch":
            ticket = secrets.token_hex(16)
            self.launch = (ticket, time.monotonic() + 15)
            return {"environment": dict(self.services.env, WORKTREE_GUI_LAUNCH=ticket), "worker": os.getpid()}
        if command == "mapped":
            return self.mapped(body.get("pid"), body.get("ticket"))
        if command == "windows":
            with self.locked():
                return {"windows": [{"id": wid, "pid": identity[0], "app": Path(identity[2]).name,
                                     "focused": self.focused(wid), "bounds": [x, y, w, h]}
                                    for wid, (identity, x, y, w, h) in self.windows().items()]}
        if command in ("screenshot", "focus"):
            check(type(body.get("window")) is int, "Supply a numeric window id.")
            return self.screenshot(body["window"]) if command == "screenshot" else self.focus(body["window"])
        check(self.frame, "Take a screenshot first.")
        frame, taken, target, layout, focus, image = self.frame
        self.frame = None
        check(frame == body.get("frameId") and time.monotonic() - taken < 30, "Take a fresh screenshot.")
        if command in ("type", "key"):
            self.keyboard(command, body, target, layout, focus, taken)
        else:
            self.pointer(command, body.get("points"), target, layout, image)
        return {"done": True}


def supervise():
    os.umask(0o077)
    services = Services()

    def stop(*_):
        raise SystemExit()

    signal.signal(signal.SIGTERM, stop)
    try:
        load_dependencies()
        controller = Controller(services, services.start())
        while True:
            if not select.select([sys.stdin], [], [], .25)[0]:
                services.alive()
                continue
            line = sys.stdin.readline()
            if not line:
                return
            message = json.loads(line)
            services.epoch = message["epoch"]
            try:
                command = message["command"]
                emit({} if command == "start" else controller.handle(command, message["body"]))
            except ValueError as exc:
                emit({"error": str(exc)})
            except (OSError, error.XError):
                emit({"error": "The app or window changed. Verify that it opened on this display."})
    except (OSError, ValueError, RuntimeError) as exc:
        emit({"error": str(exc)})
    except Exception:
        emit({"error": "The private X11 connection failed. Check Xvfb, XRes and XTEST support."})
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        services.close()


supervise()
