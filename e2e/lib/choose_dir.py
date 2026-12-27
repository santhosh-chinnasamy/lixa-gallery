#!/usr/bin/env python3
"""Activate a GTK file chooser that is already open.

Sets the location entry to the path given on argv and invokes the Open button
through AT-SPI. Used because xdotool Return does not confirm this chooser on Xvfb.

Note: rfd/GTK3 may open with the location bar hidden until Ctrl+L. If no path
entry is exposed through AT-SPI, this helper sends Ctrl+L to the focused dialog
and re-scans for the entry.
"""

from __future__ import annotations

import subprocess
import sys
import time

import pyatspi

DIALOG_ROLES = {"dialog", "file chooser"}
DIALOG_NAME_HINTS = ("select folder", "open", "pick", "choose")


def walk(root):
    yield root
    try:
        count = root.childCount
    except Exception:
        return
    for i in range(count):
        try:
            child = root.getChildAtIndex(i)
        except Exception:
            continue
        yield from walk(child)


def find_dialog():
    desktop = pyatspi.Registry.getDesktop(0)
    seen = []
    for app in desktop:
        for node in walk(app):
            try:
                role = (node.getRoleName() or "").lower()
                name = node.name or ""
            except Exception:
                continue
            if role in DIALOG_ROLES:
                seen.append((role, name))
                if any(hint in name.lower() for hint in DIALOG_NAME_HINTS):
                    return node, seen
    return None, seen


def find_entry_and_button(dialog):
    entry = None
    button = None
    for node in walk(dialog):
        try:
            role = (node.getRoleName() or "").lower()
            name = node.name or ""
        except Exception:
            continue
        if role in {"text", "entry"} and entry is None:
            entry = node
        if role == "push button" and name.lower() in {"open", "select", "choose"}:
            button = node
    return entry, button


def main() -> int:
    target = sys.argv[1]
    dialog = None
    seen = []
    for _ in range(40):
        dialog, seen = find_dialog()
        if dialog is not None:
            break
        time.sleep(0.1)
    if dialog is None:
        print("NO_DIALOG")
        if seen:
            for role, name in sorted(set(seen)):
                print(f"SEEN role={role!r} name={name!r}", file=sys.stderr)
        else:
            print("SEEN no dialog/file chooser roles", file=sys.stderr)
        return 1
    entry, button = find_entry_and_button(dialog)
    if entry is None:
        # rfd/GTK3 can keep the location bar hidden until Ctrl+L.
        try:
            subprocess.run(
                ["xdotool", "key", "--clearmodifiers", "ctrl+l"],
                timeout=2,
                check=False,
            )
            time.sleep(0.3)
        except Exception as err:
            print(f"CTRL_L {type(err).__name__}", file=sys.stderr)
        entry, button = find_entry_and_button(dialog)
    if entry is None:
        print("NO_ENTRY")
        return 4
    entry_set = False
    try:
        entry.setTextContents(target)
        entry_set = True
    except Exception:
        # Some entries only accept editable-text.
        try:
            entry.queryEditableText().setTextContents(target)
            entry_set = True
        except Exception as err:
            print("ENTRY", type(err).__name__, file=sys.stderr)
    if not entry_set:
        return 4
    if button is None:
        print("NO_BUTTON")
        return 2
    time.sleep(0.2)
    try:
        button.doAction(0)
    except Exception as err:
        print("ACTION", type(err).__name__, file=sys.stderr)
        return 3
    print("OPENED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
