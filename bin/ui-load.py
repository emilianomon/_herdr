#!/usr/bin/env python3
"""UI load: where the Herdr UI thread spends its time (typing lag check).

Usage: ui-load.py [--seconds N] [--json] [--keep FILE]
Runs macOS `sample` on the Herdr app for N seconds (default 6) and prints the share of the UI (main) thread each part
took, in percent of the sampled time:
  busy      everything but the wait for the next event
  draw      Window::draw: one whole-window redraw per frame (spinner step, terminal output, typed key, a mod notify)
  grid      the shown terminal painted again (its screen changed)
  sprites   the box-line and block characters of that terminal, painted one quad each (tables, dialogs)
  replay    unchanged views put back into the frame (Scene::replay)
  bounds    BoundsTree::insert: the draw order of every quad, inside grid and replay
  render    mod views rebuilt in JavaScript
  layout    layout of the rebuilt views
  timers    mod timers and tasks (JavaScript outside a redraw)
  events    keys and pointer events
It also prints the state the numbers belong to: the focused terminal, the box-line characters on its screen and the
agents that work. Compare runs only in the same state. Typed keys wait behind every redraw: a busy share over about
50% while agents work shows as typing lag. `sample` stops the app for an instant at each sample, so the app is a
little slower while it runs. draw=0 with agents working = the window is not shown: the run says nothing about lag.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import session as S  # bin/session.py: hc and herdr-app calls with the clean hc env (AGENTS.md, TRANSCRIPTS)

# share name -> text that marks its frame in the call tree
PARTS = (
    ("draw", "gpui::window::Window::draw"),
    ("grid", "terminal::paint_grid"),
    ("sprites", "sprites::paint"),
    ("replay", "Scene::replay"),
    ("bounds", "BoundsTree"),
    ("render", "ScriptView$u20$as$u20$gpui..element..Render"),
    ("layout", "request_layout"),
    ("timers", "quickjs::scheduler"),
    ("events", "sendEvent"),
)
IDLE = "mach_msg2_trap"
MAIN = "com.apple.main-thread"
THREAD = re.compile(r"^\s+(\d+) Thread_")
FRAME = re.compile(r"^(\s*[+!:| ]*?)(\d+) (.*)$")
BOX_FIRST, BOX_LAST = 0x2500, 0x259F  # box drawing and block elements
SAMPLE_GRACE_S = 60


def main_rows(text):
    """[(depth, samples, frame)] of the main thread of a `sample` report; [] when it has none."""
    rows, inside = [], False
    for line in text.splitlines():
        if inside and not line.strip():
            break  # the call graph of the last thread ends at a blank line (totals follow)
        if THREAD.match(line):
            if inside:
                break
            inside = MAIN in line
            if not inside:
                continue
        if not inside:
            continue
        m = FRAME.match(line.rstrip())
        if m:
            rows.append((len(m.group(1)), int(m.group(2)), re.sub(r"  \(in .*", "", m.group(3))))
    return rows


def inclusive(rows, mark):
    """Samples under the outermost frames whose name holds `mark`."""
    total, stack = 0, []
    for depth, samples, name in rows:
        while stack and stack[-1][0] >= depth:
            stack.pop()
        hit = mark in name
        if hit and not any(s[1] for s in stack):
            total += samples
        stack.append((depth, hit))
    return total


def shares(text):
    """{name: percent of the main thread} of a `sample` report, or None when it has no main thread."""
    rows = main_rows(text)
    total = rows[0][1] if rows else 0
    if not total:
        return None
    out = {"samples": total, "busy": round(100 * (total - inclusive(rows, IDLE)) / total, 1)}
    for name, mark in PARTS:
        out[name] = round(100 * inclusive(rows, mark) / total, 1)
    return out


def box_chars(screen):
    return sum(1 for c in screen if BOX_FIRST <= ord(c) <= BOX_LAST)


def state():
    """The state a profile belongs to: focused terminal, its box-line characters, the working agents."""
    status = S.jcall([S.HERDR_APP, "status"]) or {}
    focus = status.get("agent")
    live = S.hc_live() or []
    working = sorted(t["address"] for t in live if t.get("status") == "working")
    where = next((t.get("where") for t in live if t.get("address") == focus), None)
    boxes = None
    if focus:
        code, out, _ = S.sh([S.HC, "read", focus, "--lines", "0"])
        boxes = box_chars(out) if code == 0 else None
    return {"focus": focus, "where": where, "boxes": boxes, "working": working}


def herdr_pid():
    r = subprocess.run(["pgrep", "-x", "Herdr"], capture_output=True, text=True)
    pids = r.stdout.split()
    return int(pids[0]) if pids else None


def profile(pid, seconds, keep=None):
    """The text of a `sample` report of `pid`; OSError when `sample` fails."""
    path = keep
    if not path:
        handle, path = tempfile.mkstemp(prefix="herdr-sample-", suffix=".txt")
        os.close(handle)
    try:
        done = subprocess.run(["sample", str(pid), str(seconds), "1", "-file", path], capture_output=True, text=True,
                              timeout=seconds + SAMPLE_GRACE_S)
        if done.returncode != 0:
            raise OSError((done.stderr or done.stdout).strip() or f"exit {done.returncode}")
        with open(path, errors="replace") as stream:
            return stream.read()
    finally:
        if not keep:
            try:
                os.unlink(path)
            except OSError:
                pass


def main():
    ap = argparse.ArgumentParser(description="Where the Herdr UI thread spends its time (typing lag check).")
    ap.add_argument("--seconds", type=int, default=6)
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--keep", metavar="FILE", help="keep the raw `sample` report in FILE")
    args = ap.parse_args()
    pid = herdr_pid()
    if not pid:
        print("ui-load: Herdr is not running", file=sys.stderr)
        return 1
    before = state()
    try:
        text = profile(pid, max(1, args.seconds), args.keep)
    except (OSError, subprocess.TimeoutExpired) as error:
        print(f"ui-load: sample failed: {error}", file=sys.stderr)
        return 1
    result = shares(text)
    if not result:
        print("ui-load: the sample has no main thread", file=sys.stderr)
        return 1
    after = state()
    result["state"] = before
    result["moved"] = after["focus"] != before["focus"]  # the user changed terminal during the run
    if args.json:
        print(json.dumps(result))
        return 0
    print(f"focus={before['focus'] or '-'} ({before['where'] or '?'})  boxes={before['boxes']}  "
          f"working={','.join(before['working']) or '-'}" + ("  (focus moved during the run)" if result["moved"] else ""))
    print("  ".join(f"{name}={result[name]}%" for name in ("busy",) + tuple(n for n, _ in PARTS)))
    if not result["draw"] and before["working"]:
        print("no redraw with agents working: the Herdr window is not shown (hidden, covered, another Space, display off)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
