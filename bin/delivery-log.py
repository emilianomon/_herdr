#!/usr/bin/env python3
"""hc deliveries into Orchestrators, and freeze marks matched to them (typing freeze check).

herdr-core holds the keys a person types while it pastes a note or an `hc send` into a terminal
(`hc schema`, send). Only Orchestrators receive those deliveries. This lists them from the Claude
transcripts of the Orchestrator folder (Settings > Orchestrator): a message that starts with
`<hc from=` (also inside a `<pasted_content>` wrapper) = one delivery. One that arrives mid-turn is stored
as a queue `enqueue` entry (its arrival time); one that arrives while Claude is idle as a user message.

Usage: delivery-log.py [--hours H] [--marks] [--window S]
  (default)  every delivery of the last H hours (default 24): time, session, sender, characters.
  --marks    every freeze mark (Cmd+Shift+M, a "mark" line in ~/.config/herdr-app/data/lag/lag.log)
             of the last H hours, with the nearest delivery into the marked terminal's session and the
             nearest UI stall (a "late=" line) within S seconds (default 10), and the nearest "load" line
             (many short holds: ticks 20 ms or more late that add up to 0.5 s or more in a 10 s span,
             written at the end of the span) or "slow" line (ten late ticks or more in a row, written at
             their end) within 10 s. A delivery near a mark = the delivery key hold; a stall or load line near it =
             Herdr's UI thread (the `panel=` field says which panel was shown; bin/ui-load.py shows
             where its time goes); a slow line = timers slowed by macOS, or, with the window in use, a UI
             thread held again and again; none = another cause. Under each mark: the lines of
             bin/freeze-recorder.py (recorder.log) and of Claude debug logs (claude-debug-*.log, from
             `--debug-file`) in the lag folder from 5 s before the mark to 1 s after.
"""
import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import integration  # noqa: E402
import session as S  # bin/session.py: hc_get, with the clean hc env (AGENTS.md, TRANSCRIPTS)

APP_HOME = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")
LAG_DIR = os.path.join(APP_HOME, "data/lag")
PROJECTS = os.path.expanduser("~/.claude/projects")
SESSIONS = os.path.expanduser("~/.claude/sessions")
SENDER = re.compile(r'^\s*(?:<pasted_content\b[^>]*>\s*)?<hc from="([^"]*)"')
SESSION_CACHE = {}  # terminal -> Claude session id, for one run
CONTEXT_BEFORE_S, CONTEXT_AFTER_S = 5, 1  # recorder / debug lines shown around a mark
LOAD_SPAN_S = 10  # a "load" line covers the 10 s before it (tab-namer LOAD_SPAN_MS); "slow" lines: as near
LINE_CHARS = 240


def project_dir(path):
    return os.path.join(PROJECTS, re.sub(r"[^A-Za-z0-9]", "-", path))


def parse_time(text):
    try:
        at = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return at if at.tzinfo else None  # only times with a zone (lag, recorder and Claude debug lines are UTC "Z")


def message_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):  # typed text only: a tool result (e.g. `hc wait` printing a note) is no delivery
        return " ".join(part.get("text", "") for part in content if isinstance(part, dict) and part.get("type") == "text")
    return ""


def delivery(entry):
    """(time, text) of a transcript entry that stores an hc delivery, else None."""
    if entry.get("type") == "queue-operation" and entry.get("operation") == "enqueue":
        text = entry.get("content")
    elif entry.get("type") == "user":
        text = message_text((entry.get("message") or {}).get("content"))
    else:
        return None
    at = parse_time(entry.get("timestamp", ""))
    return (at, text) if at and isinstance(text, str) and SENDER.match(text) else None


def deliveries(since):
    """[(time, session id, sender, characters)] of every hc delivery stored since `since`; a queued one that later
    becomes a user message counts once (its arrival)."""
    found = []
    homes = dict.fromkeys(integration.ORC_HOMES)  # Orchestrators run in these folders
    for folder in map(project_dir, homes):
        for path in glob.glob(os.path.join(folder, "*.jsonl")):
            if datetime.fromtimestamp(os.path.getmtime(path), timezone.utc) < since:
                continue
            session = os.path.basename(path)[:-6]
            queued = {}  # text start -> enqueues not yet matched by their user message
            with open(path, errors="replace") as stream:
                for line in stream:
                    if "<hc from=" not in line:
                        continue
                    try:
                        hit = delivery(json.loads(line))
                    except ValueError:
                        continue
                    if not hit:
                        continue
                    at, text = hit
                    key = text.strip()[:200]
                    if '"queue-operation"' in line:
                        queued[key] = queued.get(key, 0) + 1
                    elif queued.get(key):
                        queued[key] -= 1
                        continue  # the user message of a delivery already counted at its enqueue
                    if at >= since:
                        found.append((at, session, SENDER.match(text).group(1), len(text)))
    return sorted(found)


def lag_lines(since):
    """[(time, kind, fields)] of lag.log(.1): kind "mark", "late", "load" or "slow"."""
    found = []
    for name in ("lag.log.1", "lag.log"):
        try:
            with open(os.path.join(LAG_DIR, name), errors="replace") as stream:
                lines = stream.read().splitlines()
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            at = parse_time(parts[0]) if parts else None
            if not at or at < since or len(parts) < 2:
                continue
            fields = dict(p.split("=", 1) for p in parts[1:] if "=" in p)
            kind = parts[1] if parts[1] in ("mark", "load", "slow") else "late" if "late" in fields else None
            if kind:
                found.append((at, kind, fields))
    return found


def context_lines(since):
    """[(time, source, text)] of recorder.log and the Claude debug logs in the lag folder: lines that start with an
    ISO time."""
    found = []
    for path in [os.path.join(LAG_DIR, "recorder.log")] + glob.glob(os.path.join(LAG_DIR, "claude-debug-*.log")):
        try:
            if datetime.fromtimestamp(os.path.getmtime(path), timezone.utc) < since:
                continue
        except OSError:
            continue
        source = "debug" if os.path.basename(path).startswith("claude-debug-") else "recorder"
        try:
            with open(path, errors="replace") as stream:
                for line in stream:
                    at = parse_time(line.split(" ", 1)[0])
                    if at and at >= since:
                        found.append((at, source, line.rstrip()[:LINE_CHARS]))
        except OSError:
            continue
    return sorted(found)


def session_of(terminal):
    """The Claude session id now running in a live terminal, else None."""
    if terminal in SESSION_CACHE:
        return SESSION_CACHE[terminal]
    session = None
    try:
        pid = ((S.hc_get(terminal) or {}).get("foreground") or {}).get("pid")
        if pid:
            with open(os.path.join(SESSIONS, f"{pid}.json")) as stream:
                session = json.load(stream).get("sessionId")
    except (OSError, ValueError):
        session = None
    SESSION_CACHE[terminal] = session
    return session


def local(at):
    return at.astimezone().strftime("%m-%d %H:%M:%S")


def nearest(items, at, window):
    best = None
    for item in items:
        delta = (at - item[0]).total_seconds()
        if abs(delta) <= window and (best is None or abs(delta) < abs(best[0])):
            best = (delta, item)
    return best


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--hours", type=float, default=24)
    parser.add_argument("--marks", action="store_true")
    parser.add_argument("--window", type=float, default=10)
    args = parser.parse_args()
    since = datetime.now(timezone.utc) - timedelta(hours=args.hours)
    sent = deliveries(since)
    if not args.marks:
        for at, session, sender, chars in sent:
            print(f"{local(at)}  {session[:8]}  {sender:<32}  {chars} chars")
        print(f"{len(sent)} deliveries in {args.hours:g} h", file=sys.stderr)
        return 0
    lags = lag_lines(since)
    marks = [(at, fields) for at, kind, fields in lags if kind == "mark"]
    stalls = [(at, fields) for at, kind, fields in lags if kind == "late"]
    loads = [(at, fields, kind) for at, kind, fields in lags if kind in ("load", "slow")]
    if not marks:
        print(f"no freeze marks in {args.hours:g} h (press Cmd+Shift+M right after a freeze)")
        return 0
    context = context_lines(since)
    counts = {"delivery": 0, "stall": 0, "load": 0, "none": 0}
    for at, fields in marks:
        terminal = fields.get("focus", "-")
        session = session_of(terminal) if terminal != "-" else None
        own = [d for d in sent if d[1] == session] if session else sent
        hit = nearest(own, at, args.window)
        stall = nearest([s for s in stalls if s[0] <= at], at, args.window)
        cells = [f"{local(at)}  focus={terminal}"]
        cells.append(f"delivery {hit[0]:+.0f}s from {hit[1][2]} ({hit[1][3]} chars)" if hit else "no delivery")
        cells.append(f"stall {stall[1][1].get('late')}ms {stall[0]:+.0f}s panel={stall[1][1].get('panel', '?')}" if stall else "no stall")
        load = nearest(loads, at, LOAD_SPAN_S)
        cells.append(f"{load[1][2]} held={load[1][1].get('held')}ms max={load[1][1].get('max')}ms {load[0]:+.0f}s" if load else "no load")
        counts["delivery" if hit else "stall" if stall else "load" if load else "none"] += 1
        print("  |  ".join(cells))
        for line_at, source, text in context:
            if -CONTEXT_BEFORE_S <= (line_at - at).total_seconds() <= CONTEXT_AFTER_S:
                print(f"    {source:<8} {text}")
    print(f"{len(marks)} marks: {counts['delivery']} near a delivery, {counts['stall']} near a stall only, "
          f"{counts['load']} near a load or slow line only, {counts['none']} near none",
          file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
