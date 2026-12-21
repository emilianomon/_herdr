#!/usr/bin/env python3
"""Keep the user's focus when an agent or a script opens a terminal.

Herdr shows a new space, tab or pane at once (`space.new`, `tab.new`, `pane.split`, `terminal.keep`), so a terminal
an agent opened jumped in front of the terminal the user was working in. Terminals the user opens (keys, clicks,
Cmd+P, the sidebar) do not go through this file and take the focus as usual.

  focus-guard.py run <herdr-app> do <command> [args...]
      Run the command, then put the focus back (space, tab, pane) each time it moved in the next 0.7 s.
      Used by bin/shim/herdr-app, the herdr-app on every agent's PATH (bin/herdr-claude / herdr-codex).
  focus-guard.py quiet <herdr-app> do <command> [args...]
      Open it in the BACKGROUND: the tab-namer mod runs the command and puts the focus back in the same UI turn
      (request file in ~/.config/herdr-app/data/tab-namer/quiet/, key command tab-namer.quiet), so the new space /
      tab never shows. Prints the new ids as Herdr does. Falls back to `run` when the mod does not answer in 3 s,
      for the `command:value` shorthand, or with HERDR_QUIET=0. Used by bin/shim/herdr-app.
  focus-guard.py save <herdr-app>
      Print the focus as JSON {space, tab, pane}.
  focus-guard.py restore <herdr-app> '<json>' [--if-tab <tab id>,...]
      Put that focus back; with --if-tab only while the focus is in one of those tabs (the user did not go
      somewhere else meanwhile). Used by bin/_lib.sh own_tab, which moves the focus to move a terminal.
"""
import json
import os
import subprocess
import sys
import time
import uuid

POLL = (0.0, 0.1, 0.2, 0.35, 0.5, 0.7)  # seconds after the command; Herdr can move the focus late (new pane).


def focus(app):
    try:
        r = subprocess.run([app, "status"], capture_output=True, text=True, timeout=5)
        d = json.loads(r.stdout)
        return {"space": d.get("space"), "tab": d.get("tab"), "pane": d.get("focused_pane")}
    except Exception:
        return None


def do(app, command, args):
    subprocess.run([app, "do", command, json.dumps(args)], capture_output=True, timeout=5)


def put_back(app, before, now):
    """Select the space, tab and pane of `before` again; each step only when it differs."""
    try:
        if before.get("space") and now.get("space") != before["space"]:
            do(app, "space.select", {"id": before["space"]})
        if before.get("tab") and now.get("tab") != before["tab"]:
            do(app, "tab.select", {"id": before["tab"]})
        if before.get("pane") and now.get("pane") != before["pane"]:
            do(app, "pane.focus", {"pane": before["pane"]})
    except Exception:
        pass


def run(app, argv):
    before = focus(app)
    code = subprocess.run([app, *argv]).returncode
    if not before:
        return code
    start = time.monotonic()
    for at in POLL:
        wait = start + at - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        now = focus(app)
        if now and now != before:
            put_back(app, before, now)
    return code


QUIET_DIR = os.path.expanduser("~/.config/herdr-app/data/tab-namer/quiet")
QUIET_WAIT = 3.0  # seconds for the tab-namer mod to answer


def parse_args(rest):
    """`do` arguments as Herdr takes them: one JSON object, or --key value pairs (JSON for arrays / objects)."""
    if len(rest) == 1 and rest[0].lstrip().startswith("{"):
        args = json.loads(rest[0])
        return args if isinstance(args, dict) else None
    args, i = {}, 0
    while i < len(rest):
        key = rest[i]
        if not key.startswith("--") or i + 1 >= len(rest):
            return None
        value = rest[i + 1]
        if value[:1] in "[{":
            try:
                value = json.loads(value)
            except ValueError:
                pass
        args[key[2:]] = value
        i += 2
    return args


def quiet(app, argv):
    """Ask the tab-namer mod to open it in the background; None = not handled (caller falls back to `run`)."""
    if os.environ.get("HERDR_QUIET") == "0" or len(argv) < 2 or argv[0] != "do" or ":" in argv[1]:
        return None
    args = parse_args(argv[2:])
    if args is None:
        return None
    rid = uuid.uuid4().hex[:12]
    req, out = os.path.join(QUIET_DIR, rid + ".json"), os.path.join(QUIET_DIR, rid + ".out.json")
    try:
        os.makedirs(QUIET_DIR, exist_ok=True)
        with open(req + ".tmp", "w") as f:
            json.dump({"id": rid, "command": argv[1], "args": args}, f)
        os.replace(req + ".tmp", req)
        subprocess.run([app, "do", "tab-namer.quiet"], capture_output=True, timeout=5)
    except Exception:
        return None
    deadline = time.monotonic() + QUIET_WAIT
    while time.monotonic() < deadline:
        if os.path.exists(out):
            try:
                with open(out) as f:
                    res = json.load(f)
            except ValueError:
                time.sleep(0.05)
                continue
            os.remove(out)
            if res.get("error"):
                print(json.dumps({"error": res["error"]}, indent=2))
                return 1
            res.pop("ok", None)
            print(json.dumps(res or {"ok": True}, indent=2))
            return 0
        time.sleep(0.05)
    if os.path.exists(req):  # never picked up (mod not loaded): run it the old way
        os.remove(req)
        return None
    print(json.dumps({"ok": True}, indent=2))  # picked up, answer late: the command ran
    return 0


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    cmd, app = sys.argv[1], sys.argv[2]
    if cmd == "run":
        sys.exit(run(app, sys.argv[3:]))
    if cmd == "quiet":
        code = quiet(app, sys.argv[3:])
        sys.exit(run(app, sys.argv[3:]) if code is None else code)
    if cmd == "save":
        print(json.dumps(focus(app) or {}))
        return
    if cmd == "restore":
        before = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
        tabs = set()
        if "--if-tab" in sys.argv:
            tabs = {t for t in sys.argv[sys.argv.index("--if-tab") + 1].split(",") if t}
        now = focus(app)
        if not before or not now or now == before:
            return
        if tabs and now.get("tab") not in tabs:
            return
        put_back(app, before, now)
        return
    sys.exit(__doc__)


if __name__ == "__main__":
    main()
