#!/usr/bin/env python3
"""Freeze recorder: what the agent process of one terminal and herdr-core do while the user types there.

Usage: freeze-recorder.py --terminal <hc address> [--minutes M]
Every 100 ms it reads the process table once and writes a line to ~/.config/herdr-app/data/lag/recorder.log
(over 1 MB at start: moved to recorder.log.1) only for an event, between a `start terminal=<t> pid=<pid>` and an
`end terminal=<t> reason=time|process-gone` line:
  <ISO time> cpu agent=<ms> core=<ms> terminal=<t>  the agent process (the terminal's foreground program) or the
                                                    herdr-core (holders, main process) used 50 ms CPU or more in that slot
  <ISO time> child pid=<pid> ppid=<ppid> terminal=<t> cmd=<command>
                                                    a new process under the agent process
  <ISO time> hc latency=<ms> terminal=<t>            `hc ls` (run every 0.5 s) took 100 ms or more
The user presses Cmd+Shift+M right after each typing freeze; `bin/delivery-log.py --marks` shows these lines
around each mark. Stops after M minutes (default 10) or when the agent process ends.
"""
import argparse
import os
import re
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import session as S  # bin/session.py: hc_get, with the clean hc env (AGENTS.md, TRANSCRIPTS)

APP_HOME = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")
LOG = os.path.join(APP_HOME, "data/lag/recorder.log")
TICK = 0.1
CPU_MIN_MS = 50
HC_MIN_MS = 100
HC_EVERY = 0.5
# herdr-core's terminal holders and its main process (not `herdr-core connect`, the app's client); the executable path may
# hold spaces (".../Herdr Core.app/Contents/MacOS/herdr-core hold ...").
CORE_MATCH = re.compile(r"(^|/)herdr-core (hold|--hc-launchd)\b")
HC_TIMEOUT = 10
CMD_CHARS = 200
LOG_MAX = 1048576


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def write(line):
    with open(LOG, "a") as stream:
        stream.write(f"{now()} {line}\n")


def agent_pid(terminal):
    return ((S.hc_get(terminal) or {}).get("foreground") or {}).get("pid")


def seconds(cputime):
    """ps TIME ("m:ss.cc", "h:mm:ss" or "d-hh:mm:ss") in seconds."""
    days, _, clock = cputime.rpartition("-")
    total = 0.0
    for part in clock.split(":"):
        total = total * 60 + float(part)
    return total + int(days or 0) * 86400


def table():
    """{pid: (ppid, cpu seconds, command)} of every process; {} when ps fails."""
    result = subprocess.run(["ps", "-Ao", "pid=,ppid=,time=,command="], capture_output=True, text=True)
    rows = {}
    for line in result.stdout.splitlines() if result.returncode == 0 else []:
        parts = line.split(None, 3)
        try:
            rows[int(parts[0])] = (int(parts[1]), seconds(parts[2]), parts[3])
        except (IndexError, ValueError):
            continue
    return rows


def descendants(rows, root):
    kids, found, todo = {}, set(), [root]
    for pid, (ppid, _, _) in rows.items():
        kids.setdefault(ppid, []).append(pid)
    while todo:
        for child in kids.get(todo.pop(), []):
            if child not in found:
                found.add(child)
                todo.append(child)
    return found


def watch_hc(terminal, stop):
    while not stop.is_set():
        started, start = now(), time.monotonic()
        try:
            subprocess.run([S.HC, "ls"], capture_output=True, env=S.CLEAN_ENV, timeout=HC_TIMEOUT)
        except subprocess.TimeoutExpired:
            pass
        took = (time.monotonic() - start) * 1000
        if took >= HC_MIN_MS:
            write(f"hc latency={took:.0f} started={started} terminal={terminal}")
        stop.wait(HC_EVERY)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--terminal", required=True)
    parser.add_argument("--minutes", type=float, default=10)
    args = parser.parse_args()
    pid = agent_pid(args.terminal)
    if not pid:
        print(f"no foreground process in {args.terminal}", file=sys.stderr)
        return 1
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    if os.path.exists(LOG) and os.path.getsize(LOG) >= LOG_MAX:
        os.replace(LOG, LOG + ".1")
    write(f"start terminal={args.terminal} pid={pid} minutes={args.minutes:g}")
    stop = threading.Event()
    threading.Thread(target=watch_hc, args=(args.terminal, stop), daemon=True).start()
    own = os.getpid()
    rows = table()
    if pid not in rows:
        write(f"end terminal={args.terminal} reason=process-gone")
        return 1
    seen = descendants(rows, pid)
    end = time.monotonic() + args.minutes * 60
    while time.monotonic() < end:
        time.sleep(TICK)
        cur = table()
        if not cur:
            continue  # ps failed this tick: keep the last table
        if pid not in cur:
            write(f"end terminal={args.terminal} reason=process-gone")
            break
        agent = (cur[pid][1] - rows[pid][1]) * 1000
        core = sum(cur[p][1] - rows[p][1] for p in cur if p in rows and CORE_MATCH.search(cur[p][2])) * 1000
        if agent >= CPU_MIN_MS or core >= CPU_MIN_MS:
            write(f"cpu agent={agent:.0f} core={core:.0f} terminal={args.terminal}")
        kids = descendants(cur, pid) - descendants(cur, own) - {own}  # not this recorder (it may run under the agent)
        for child in sorted(kids - seen):
            write(f"child pid={child} ppid={cur[child][0]} terminal={args.terminal} cmd={cur[child][2][:CMD_CHARS]}")
        seen, rows = kids, cur
    else:
        write(f"end terminal={args.terminal} reason=time")
    stop.set()
    return 0


if __name__ == "__main__":
    sys.exit(main())
