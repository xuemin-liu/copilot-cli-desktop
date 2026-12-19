"""A real single-instance GTK application on each display. A forwarded launch increments activations."""
import json
import os
from pathlib import Path
import sys

import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, Gdk, GLib

path = Path(sys.argv[1])
marker = sys.argv[2]
state = {"activations": 0, "clicks": 0, "text": "", "marker": marker, "pid": os.getpid(),
         "home": os.getenv("HOME"), "bus": os.getenv("DBUS_SESSION_BUS_ADDRESS"), "display": os.getenv("DISPLAY"),
         "runtime": os.getenv("XDG_RUNTIME_DIR"), "authority": os.getenv("XAUTHORITY"),
         "wayland": os.getenv("WAYLAND_DISPLAY"),
         "tools": any(k.startswith(("COPILOT_DESKTOP_", "OPENAI_", "VSCODE_")) for k in os.environ)}
app = Gtk.Application(application_id="org.example.WorktreeGuiCheck")


def save():
    pending = path.with_suffix(".tmp")
    pending.write_text(json.dumps(state))
    pending.replace(path)


def key(parent, event):
    if event.keyval == Gdk.KEY_Return:
        dialog = Gtk.Window(transient_for=parent, modal=True, decorated=False)
        dialog.set_default_size(200, 140)
        dialog.set_position(Gtk.WindowPosition.CENTER_ON_PARENT)
        dialog.add(Gtk.Label(label="Covering dialog"))
        dialog.connect("button-press-event", click)
        dialog.connect("key-press-event", lambda w, e: w.destroy() if e.keyval == Gdk.KEY_Escape else None)
        dialog.show_all()
        return True
    if event.string:
        state["text"] += event.string
    save()


def click(*_):
    state["clicks"] += 1
    save()
    return True


def activate(application):
    state["activations"] += 1
    save()
    if application.get_windows():
        return
    window = Gtk.ApplicationWindow(application=application, title="Identical worktree GUI")
    window.set_default_size(420, 240)
    window.set_decorated(False)
    window.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
    window.connect("button-press-event", click)
    window.connect("key-press-event", key)
    css = Gtk.CssProvider()
    color = {"red": "#d92c41", "green": "#0bab82", "outer": "#2743dd"}[marker]
    css.load_from_data(("window { background: " + color + "; }").encode())
    window.get_style_context().add_provider(css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    window.add(Gtk.Label(label="Worktree test " + marker))
    window.show_all()
    if marker == "red":
        # A second surface of the same color can cover the click point without
        # changing a single pixel in its patch or taking the keyboard focus.
        overlay = Gtk.Window(type=Gtk.WindowType.POPUP)
        overlay.set_default_size(120, 80)
        overlay.set_accept_focus(False)
        overlay.set_focus_on_map(False)
        overlay.get_style_context().add_provider(css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        order = path.with_suffix(".stack")
        previous = None

        def restack():
            nonlocal previous
            if not order.exists():
                return True
            action = order.read_text()
            if action == previous:
                return True
            if action == "above":
                x, y = window.get_position()
                overlay.move(x + 45, y + 20)
                overlay.show_all()
                overlay.get_window().raise_()
            elif action == "below":
                overlay.get_window().lower()
            elif action == "close":
                overlay.destroy()
                return False
            previous = action
            return True

        GLib.timeout_add(40, restack)


app.connect("activate", activate)
app.run([])
