#!/usr/bin/env python3
"""Tell an Orchestrator which child agents stopped while its own dialog was open.

  held-notes.py --terminal <address> --since <ms> [--until <ms>] [--dry-run] [--json]

Run by the tab-namer mod when an Orchestrator leaves `blocked` (herdr-dev skill, references/system.md, HELD CHILD
NOTES). While an Orchestrator shows a dialog (question, plan, permission), `hc send` refuses every worker report to
it, so a child that ends its turn then would leave its report (and its questions) unseen.

`--since`: when the Orchestrator turned `blocked` (ms); `--until`: when it left it (default: now). The child agents of
the terminal (hc `parent`, Claude / Codex) whose status changed in that span and is now done, idle, blocked or error
are named in ONE line typed into the Orchestrator (without HC_TERMINAL_ID: no `<hc from=...>` wrapper, so the line
says it is a Herdr note), which then reads them.
Nothing is sent while the Orchestrator is still blocked or when no child stopped. A send hc refuses (the Orchestrator
turned blocked again), a run that finds it blocked again and a run hc does not answer keep the span in
.session/held-notes/<address>.json; the next run starts from it.
Log: .session/held-notes.log.
"""
import argparse
import json
import os
import shlex
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import session as S  # noqa: E402  (bin/session.py)

LOG = os.path.join(S.SESSION_DIR, "held-notes.log")
PENDING = os.path.join(S.SESSION_DIR, "held-notes")
QUESTIONS = os.path.join(S.HERDR_DIR, "bin", "questions.py")
AGENTS = ("claude-code", "codex")
STOPPED = ("done", "idle", "blocked", "error")
SEND_ENV = {k: v for k, v in S.CLEAN_ENV.items() if k != "HC_TERMINAL_ID"}


def log(msg):
    os.makedirs(S.SESSION_DIR, exist_ok=True)
    with open(LOG, "a") as f:
        f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}\n")


def pending_path(orc):
    return os.path.join(PENDING, f"{orc.replace('/', '_')}.json")


def pending_since(orc):
    try:
        with open(pending_path(orc)) as f:
            return int(json.load(f).get("since") or 0) or None
    except (OSError, ValueError, AttributeError):
        return None


def set_pending(orc, since):
    path = pending_path(orc)
    if since is None:
        try:
            os.remove(path)
        except OSError:
            pass
        return
    os.makedirs(PENDING, exist_ok=True)
    with open(path, "w") as f:
        json.dump({"since": since}, f)


def clock(ms, now=None):
    t = time.localtime(ms / 1000)
    today = time.localtime(now / 1000 if now else time.time())
    return time.strftime("%H:%M" if t[:3] == today[:3] else "%m-%d %H:%M", t)


def stopped_children(orc, rows, details, since, until):
    """The children of `orc` (rows of hc ls; details: address -> hc get) that stopped in [since, until]."""
    out = []
    for r in rows:
        if r.get("parent") != orc or r.get("agent") not in AGENTS:
            continue
        g = details.get(r.get("address")) or {}
        status = (g.get("status") or {}).get("state") or r.get("status")
        at = g.get("status_ms") or 0
        if status in STOPPED and since <= at <= until:
            out.append({"address": r["address"], "name": r.get("name") or r["address"], "status": status, "at": at})
    return sorted(out, key=lambda c: c["at"])


def note(children, since, until):
    names = ", ".join(f"{c['name']} ({c['address']}) {c['status']} {clock(c['at'])}" for c in children)
    return (f"Herdr note (not the user): while your dialog was open ({clock(since)}-{clock(until)}) these children "
            f"stopped; hc refuses reports while a dialog is open, so theirs may not have reached you: {names}. "
            f"Read each (hc read, its report file) and relay any open question it has "
            f"(python3 {shlex.quote(QUESTIONS)} scan --children --json).")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--terminal", required=True)
    ap.add_argument("--since", type=int, required=True)
    ap.add_argument("--until", type=int)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    until = a.until or int(time.time() * 1000)
    me = S.hc_get(a.terminal)
    if not me or me.get("state") != "live":
        print("skip: terminal gone")
        return 0
    orc = me.get("address") or a.terminal
    since = min(a.since, pending_since(orc) or a.since)
    if (me.get("status") or {}).get("state") == "blocked":
        if not a.dry_run:
            set_pending(orc, since)  # blocked again before this run: the next run starts from this span
        print("skip: still blocked")
        return 0
    rows = S.hc_live()
    if rows is None:
        if not a.dry_run:
            set_pending(orc, since)
        print("skip: hc does not answer")
        return 1
    kids = [r for r in rows if r.get("parent") == orc and r.get("agent") in AGENTS]
    details = {r["address"]: S.hc_get(r["address"]) or {} for r in kids}
    children = stopped_children(orc, kids, details, since, until)
    if not children:
        if not a.dry_run:
            set_pending(orc, None)
        print("skip: no child stopped")
        return 0
    text = note(children, since, until)
    if a.json:
        print(json.dumps({"terminal": orc, "children": children, "note": text}))
    if a.dry_run:
        if not a.json:
            print(text)
        return 0
    try:
        p = subprocess.run([S.HC, "send", orc, text], capture_output=True, text=True, env=SEND_ENV, timeout=90)
        code, err = p.returncode, (p.stderr or p.stdout).strip()
    except (subprocess.TimeoutExpired, OSError) as e:
        code, err = 1, str(e)
    names = " ".join(c["address"] for c in children)
    set_pending(orc, None if code == 0 else since)
    log(f"{orc} since={since} until={until} children={names} send={code} {err[:200] if code else ''}".rstrip())
    if not a.json:
        print("sent" if code == 0 else f"send failed ({code}): {err[:200]}")
    return 0 if code == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
