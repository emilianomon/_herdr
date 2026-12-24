#!/usr/bin/env python3
"""Tell an Orchestrator which of its agents stopped while its own dialog was open, or that an adopted one stopped.

  held-notes.py --terminal <address> --since <ms> [--until <ms>] [--dry-run] [--json]
  held-notes.py --adopted <address> --since <ms> [--dry-run] [--json]

Run by the tab-namer mod when an Orchestrator leaves `blocked` (herdr-dev skill, references/system.md, HELD CHILD
NOTES). While an Orchestrator shows a dialog (question, plan, permission), `hc send` refuses every worker report to
it, so a child that ends its turn then would leave its report (and its questions) unseen.

`--since`: when the Orchestrator turned `blocked` (ms); `--until`: when it left it (default: now). The agents of the
terminal (its hc children and those it owns, bin/owners.py; Claude / Codex) whose status changed in that span and is
now done, idle, blocked or error are named in ONE line typed into the Orchestrator (without HC_TERMINAL_ID: no
`<hc from=...>` wrapper, so the line says it is a Herdr note), which then reads them.
Nothing is sent while the Orchestrator is still blocked or when no child stopped. A send hc refuses (the Orchestrator
turned blocked again), a run that finds it blocked again and a run hc does not answer keep the span in
.session/held-notes/<address>.json; the next run starts from it.
`--adopted`: an agent whose hc parent is gone stopped at `--since` (hc tells only the dead parent): its owner gets one
line. An agent that never had a parent and has no hc name counts only while it asks a question, which the Questions
panel leaves to its owner. Each stop is told once per owner (.session/held-notes/adopted/). An owner in a dialog gets
it with the note above, once it leaves the dialog (kept by address: it never widens the span). Nothing during a shutdown or restore (.session/frozen).
Log: .session/held-notes.log.
"""
import argparse
import contextlib
import fcntl
import json
import os
import shlex
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import owners  # noqa: E402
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


@contextlib.contextmanager
def state_lock():
    """One writer at a time for the pending spans and the told records: several adopted agents can stop at once."""
    os.makedirs(PENDING, exist_ok=True)
    with open(os.path.join(PENDING, ".lock"), "a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def pending(orc):
    data = S.read_json(pending_path(orc))
    return data if isinstance(data, dict) else {}


def pending_since(orc):
    try:
        return int(pending(orc).get("since") or 0) or None
    except (ValueError, TypeError):
        return None


def keep_pending(orc, since=None, adopted=()):
    """Keep the span from `since` (or the earlier one kept already) and the adopted agents to name after the dialog."""
    with state_lock():
        since = min((x for x in (since, pending_since(orc)) if x), default=None)
        adopted = sorted({*(pending(orc).get("adopted") or []), *adopted})
        S.write_json(pending_path(orc), {"since": since, "adopted": adopted, "written": time.time_ns()})


def clear_pending(orc, kept):
    """Drop what a run just told, unless an adopted agent's run kept something new meanwhile."""
    with state_lock():
        if pending(orc) == kept:
            with contextlib.suppress(FileNotFoundError):
                os.remove(pending_path(orc))


def drop_adopted(orc, addr):
    """A retried send reached the owner: its next dialog does not name that stop again."""
    with state_lock():
        kept = pending(orc)
        if addr not in (kept.get("adopted") or []):
            return
        kept["adopted"] = [x for x in kept["adopted"] if x != addr]
        if kept["adopted"] or kept.get("since"):
            S.write_json(pending_path(orc), kept)
        else:
            os.remove(pending_path(orc))


def clock(ms, now=None):
    t = time.localtime(ms / 1000)
    today = time.localtime(now / 1000 if now else time.time())
    return time.strftime("%H:%M" if t[:3] == today[:3] else "%m-%d %H:%M", t)


def owners_of(rows):
    return owners.Owners(rows, lambda: (S.herdr_ls() or {}).get("spaces"))


def kids_of(orc, rows):
    """The agents `orc` started or owns (rows of hc ls)."""
    owned = owners_of(rows)
    return [r for r in rows if r.get("agent") in AGENTS and r["address"] != orc
            and (r.get("parent") == orc or owned.owner(r["address"]) == orc)]


def counts(row, status):
    """An agent the user started (no parent, no hc name) reports to nobody: it counts only while it asks a question."""
    asks = status.get("state") == "blocked" and status.get("kind") != "permission"
    return bool(asks or row.get("parent") or row.get("name"))


def stopped_children(kids, details, since, until, adopted=()):
    """The kids_of rows that stopped in [since, until], and the kept `adopted` ones whenever they stopped (details:
    address -> hc get)."""
    out = []
    for r in kids:
        g = details.get(r.get("address")) or {}
        status = (g.get("status") or {}).get("state") or r.get("status")
        at = g.get("status_ms") or 0
        if status in STOPPED and (since <= at <= until or r["address"] in adopted) and counts(r, g.get("status") or {}):
            out.append({"address": r["address"], "name": r.get("name") or r["address"], "status": status, "at": at})
    return sorted(out, key=lambda c: c["at"])


def note(children, since, until):
    names = ", ".join(f"{c['name']} ({c['address']}) {c['status']} {clock(c['at'])}" for c in children)
    return (f"Herdr note (not the user): while your dialog was open ({clock(since)}-{clock(until)}) these children "
            f"stopped; hc refuses reports while a dialog is open, so theirs may not have reached you: {names}. "
            f"Read each (hc read, its report file) and relay any open question it has "
            f"(python3 {shlex.quote(QUESTIONS)} scan --children --json).")


def adopted_note(child):
    return (f"Herdr note (not the user): {child['name']} ({child['address']}) {child['status']} {clock(child['at'])}; it "
            f"has no live parent, so it reports to you. Read it (hc read {child['address']}) and relay any open question it has "
            f"(python3 {shlex.quote(QUESTIONS)} scan --children --json).")


def send(orc, text):
    """(exit code, error) of one line typed into the Orchestrator."""
    try:
        p = subprocess.run([S.HC, "send", orc, text], capture_output=True, text=True, env=SEND_ENV, timeout=90)
        return p.returncode, (p.stderr or p.stdout).strip()
    except (subprocess.TimeoutExpired, OSError) as e:
        return 1, str(e)


def told_path(addr):
    return os.path.join(PENDING, "adopted", f"{addr.replace('/', '_')}.json")


def mark_told(addr, stop, live):
    """Remember the stop an owner was told of, and drop the records of agents that ended."""
    folder = os.path.dirname(told_path(addr))
    os.makedirs(folder, exist_ok=True)
    with state_lock():
        S.write_json(told_path(addr), stop)
        keep = {os.path.basename(told_path(x)) for x in live}
        for f in os.listdir(folder):
            if f not in keep:
                os.remove(os.path.join(folder, f))


def adopted(a):
    if os.path.exists(S.FROZEN):
        print("skip: shutdown or restore")
        return 0
    rows = S.hc_live()
    if rows is None:
        print("skip: hc does not answer")
        return 1
    owned = owners_of(rows)
    row = owned.live.get(a.adopted)
    orc = owned.owner(a.adopted)
    if not orc or orc == row.get("parent"):
        print("skip: not adopted")
        return 0
    g = S.hc_get(a.adopted)
    if not g:
        print("skip: hc does not answer")
        return 1
    status = g.get("status") or {}
    state = status.get("state")
    if state not in STOPPED or not counts(row, status):
        print("skip: nothing to tell")
        return 0
    stop = [orc, state, g.get("status_ms")]
    if S.read_json(told_path(a.adopted)) == stop:
        print("skip: told before")
        return 0
    child = {"address": a.adopted, "name": row.get("name") or a.adopted, "status": state, "at": g.get("status_ms") or a.since}
    text = adopted_note(child)
    if a.json:
        print(json.dumps({"terminal": orc, "children": [child], "note": text}))
    if a.dry_run:
        if not a.json:
            print(text)
        return 0
    held = owned.live[orc].get("status") == "blocked"
    code, err = (1, "in a dialog") if held else send(orc, text)
    if code != 0:
        keep_pending(orc, adopted=[a.adopted])
        if held and (((S.hc_get(orc) or {}).get("status") or {}).get("state")) != "blocked":
            print("the owner left its dialog: tried again")
            return 1
    else:
        drop_adopted(orc, a.adopted)
    if held or code == 0:  # a failed send is tried again (tab-namer tellOwner)
        mark_told(a.adopted, stop, owned.live)
    log(f"{orc} adopted={a.adopted} {state} send={'held' if held else code} {err[:200] if code else ''}".rstrip())
    if not a.json:
        print("held" if held else "sent" if code == 0 else f"send failed ({code}): {err[:200]}")
    return 0 if held or code == 0 else 1


def main():
    ap = argparse.ArgumentParser()
    who = ap.add_mutually_exclusive_group(required=True)
    who.add_argument("--terminal")
    who.add_argument("--adopted")
    ap.add_argument("--since", type=int, required=True)
    ap.add_argument("--until", type=int)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    if a.adopted:
        return adopted(a)
    until = a.until or int(time.time() * 1000)
    me = S.hc_get(a.terminal)
    if not me or me.get("state") != "live":
        print("skip: terminal gone")
        return 0
    orc = me.get("address") or a.terminal
    kept = pending(orc)
    since = min(a.since, pending_since(orc) or a.since)
    if (me.get("status") or {}).get("state") == "blocked":
        if not a.dry_run:
            keep_pending(orc, since)  # blocked again before this run: the next run starts from this span
        print("skip: still blocked")
        return 0
    rows = S.hc_live()
    if rows is None:
        if not a.dry_run:
            keep_pending(orc, since)
        print("skip: hc does not answer")
        return 1
    kids = kids_of(orc, rows)
    details = {r["address"]: S.hc_get(r["address"]) or {} for r in kids}
    children = stopped_children(kids, details, since, until, kept.get("adopted") or [])
    if not children:
        if not a.dry_run:
            clear_pending(orc, kept)
        print("skip: no child stopped")
        return 0
    text = note(children, since, until)
    if a.json:
        print(json.dumps({"terminal": orc, "children": children, "note": text}))
    if a.dry_run:
        if not a.json:
            print(text)
        return 0
    code, err = send(orc, text)
    names = " ".join(c["address"] for c in children)
    if code == 0:
        clear_pending(orc, kept)
    else:
        keep_pending(orc, since)
    log(f"{orc} since={since} until={until} children={names} send={code} {err[:200] if code else ''}".rstrip())
    if not a.json:
        print("sent" if code == 0 else f"send failed ({code}): {err[:200]}")
    return 0 if code == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
