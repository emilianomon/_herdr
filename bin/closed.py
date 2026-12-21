#!/usr/bin/env python3
"""Recently closed terminals: Cmd+Shift+T reopens them (CLOSED TERMINALS, herdr-dev skill, references/keys-picker.md).

  closed.py record '<entry json>'   a mod closes a tab, pane or space (tab-pins.js): park its terminals (their panes
                                    go, the programs keep running), close what is left of the tab / space, read their
                                    sessions, screens and process trees, push the entry, then end every process of them
  closed.py reopen                  Cmd+Shift+T: the newest entry back in its space / tab (agents resumed, shells in
                                    their folder with their last screen, apps started again)
  closed.py list                    the entries, newest first
  closed.py sweep                   end parked terminals a crashed `record` left behind

Files in _herdr/.session/ (git-ignored): closed.json (the entries, newest first, at most 20), closed/<entry id>/
(saved shell screens), closed/pending/<id>.json (a record in progress), closed/last.log (the last reopen),
closed/record.log (failed records).
"""
import concurrent.futures
import fcntl
import json
import os
import signal
import sys
import time
import traceback

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import session as S  # noqa: E402

STACK = os.path.join(S.SESSION_DIR, "closed.json")
DIR = os.path.join(S.SESSION_DIR, "closed")
PENDING = os.path.join(DIR, "pending")
LOCK = os.path.join(DIR, "lock")
LOG = os.path.join(DIR, "last.log")
RECORD_LOG = os.path.join(DIR, "record.log")
KEEP = 20
SCREEN_LINES = 200
GRACE = 3
STALE_PENDING = 30
STALE_SCREENS = 300
RESTORE_WAIT = 60
RECORD_WAIT = 15


class StackLock:
    def __enter__(self):
        os.makedirs(DIR, exist_ok=True)
        self.f = open(LOCK, "w")
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        fcntl.flock(self.f, fcntl.LOCK_UN)
        self.f.close()
        return False


def entries():
    data = S.read_json(STACK)
    return [e for e in data if isinstance(e, dict) and e.get("tabs")] if isinstance(data, list) else []


def push(entry):
    with StackLock():
        stack = [entry] + entries()
        S.write_json(STACK, stack[:KEEP])
        for old in stack[KEEP:]:
            drop_screens(old)


def pop():
    with StackLock():
        stack = entries()
        if not stack:
            return None
        S.write_json(STACK, stack[1:])
        return stack[0]


def drop_screens(entry):
    d = os.path.join(DIR, entry.get("id") or "")
    if entry.get("id") and os.path.isdir(d):
        for name in os.listdir(d):
            try:
                os.remove(os.path.join(d, name))
            except OSError:
                pass
        try:
            os.rmdir(d)
        except OSError:
            pass


def process_table():
    code, out, _ = S.sh(["ps", "-A", "-o", "pid=,ppid=,tty="], timeout=10)
    rows = []
    for line in out.splitlines() if code == 0 else []:
        parts = line.split()
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            rows.append((int(parts[0]), int(parts[1]), parts[2] if len(parts) > 2 else "??"))
    return rows


def tree_pids(roots, rows):
    """Every process to end with these terminals: the descendants of their pids and the processes still on their
    ttys (background jobs that left the tree). Other terminals run under their own core holder and tty, never in
    this tree. Never pid 1 or this process."""
    roots = {p for p in roots if p and p > 1}
    kids = {}
    tty_of = {}
    for pid, ppid, tty in rows:
        kids.setdefault(ppid, []).append(pid)
        tty_of[pid] = tty
    keep = {1, os.getpid(), os.getppid()}
    found, todo = set(), [p for p in roots if p not in keep]
    while todo:
        p = todo.pop()
        if p in found or p in keep:
            continue
        found.add(p)
        todo.extend(kids.get(p, []))
    ttys = {tty_of[p] for p in roots if tty_of.get(p) not in (None, "??", "-")}
    found |= {pid for pid, _, tty in rows if tty in ttys and pid not in keep}
    return found


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def end_terminals(addrs, pids):
    """hc kill (hangup), then TERM what is left of their process trees, KILL after GRACE s; hc rm frees the names."""
    for a in addrs:
        S.sh([S.HC, "kill", a], timeout=15)
    time.sleep(0.5)
    left = [p for p in pids if alive(p)]
    for p in left:
        try:
            os.kill(p, signal.SIGTERM)
        except OSError:
            pass
    end = time.time() + GRACE
    while left and time.time() < end:
        time.sleep(0.2)
        left = [p for p in left if alive(p)]
    for p in left:
        try:
            os.kill(p, signal.SIGKILL)
        except OSError:
            pass
    for a in addrs:
        S.sh([S.HC, "rm", a], timeout=15)


def save_screen(addr, entry_id):
    code, out, _ = S.sh([S.HC, "read", addr, "--lines", str(SCREEN_LINES)], timeout=15)
    text = out.rstrip()
    if code != 0 or not text:
        return None
    path = os.path.join(DIR, entry_id, f"{addr}.txt")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text + "\n\033[2m── closed " + time.strftime("%Y-%m-%d %H:%M") + " ──\033[0m\n")
    return path


def park(entry, addrs):
    """Park the terminals (herdr-app do waits for the core: a mod's own park ends a terminal whose tab goes with it),
    then close what is left of a closed tab or space (mod panes), with no "close space?" ask."""
    with S.arrange:
        for a in addrs:
            try:
                S.do("terminal.park", terminal=a)
            except RuntimeError:
                pass
        if entry.get("kind") not in ("tab", "space"):
            return
        spaces = (S.herdr_ls() or {}).get("spaces", [])
        try:
            if entry["kind"] == "space" and any(s["id"] == entry["space"].get("id") for s in spaces):
                S.do("space.close", id=entry["space"]["id"], confirmed=True)
            for tab in entry["tabs"] if entry["kind"] == "tab" else []:
                if any(t["id"] == tab.get("id") for s in spaces for t in s.get("tabs", [])):
                    S.do("tab.close", id=tab["id"], confirmed=True)
        except RuntimeError:
            pass


def classify_entry(entry, details):
    reg = S.app_records([details.get(a) for tab in entry["tabs"] for a in tab["terminals"]
                         if (details.get(a) or {}).get("state") == "live"])
    space = entry["space"]["name"]
    orc = space if space in S.ORC_SPACES else (S.ORC_SPACES[0] if S.ORC_SPACES else None)
    tabs = []
    for tab in entry["tabs"]:
        terms = []
        for addr in tab["terminals"]:
            g = details.get(addr)
            if not g or g.get("state") != "live":
                continue
            try:
                t = S.classify(g, (space, tab.get("name")), reg, orc, None)
            except Exception:  # noqa: BLE001 - this terminal comes back as a shell in its folder; the others keep theirs
                t = {"address": addr, "name": g.get("name"), "cwd": g.get("cwd"), "parent": g.get("parent"),
                     "status": None, "kind": "shell"}
            if t["kind"] == "shell":
                t["screen"] = save_screen(addr, entry["id"])
            terms.append(t)
        if terms:
            tabs.append({"name": tab.get("name"), "numbered": not tab.get("named"), "index": tab.get("index"),
                         "pinned": bool(tab.get("pinned")), "terminals": terms})
    return tabs


def record(raw):
    entry = json.loads(raw)
    entry["id"] = f"{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}"
    entry["closed_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    busy = {a for name in (os.listdir(PENDING) if os.path.isdir(PENDING) else [])
            for a in (S.read_json(os.path.join(PENDING, name)) or {}).get("terminals", [])}
    for tab in entry.get("tabs", []):
        tab["terminals"] = [a for a in tab.get("terminals", []) if a not in busy]
    entry["tabs"] = [tab for tab in entry.get("tabs", []) if tab["terminals"]]
    addrs = [a for tab in entry["tabs"] for a in tab["terminals"]]
    if not addrs:
        return 0
    pending = os.path.join(PENDING, f"{entry['id']}.json")
    S.write_json(pending, {"terminals": addrs, "pid": os.getpid()})
    pids = set()
    try:
        park(entry, addrs)
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            details = dict(zip(addrs, pool.map(S.hc_get, addrs)))
        pids = tree_pids([(g or {}).get("pid") for g in details.values()], process_table())
        tabs = classify_entry(entry, details)
        if tabs:
            entry["tabs"] = tabs
            push(entry)
    finally:
        end_terminals(addrs, pids)
        try:
            os.remove(pending)
        except OSError:
            pass
    sweep()
    return 0


def sweep():
    """Parked terminals of a record that died (pending file older than STALE_PENDING s) end; old screens go."""
    now = time.time()
    for name in os.listdir(PENDING) if os.path.isdir(PENDING) else []:
        path = os.path.join(PENDING, name)
        data = S.read_json(path) or {}
        if now - S.mtime(path) < STALE_PENDING or (data.get("pid") and data["pid"] != os.getpid() and alive(data["pid"])):
            continue
        parked = {}
        for a in data.get("terminals", []):
            g = S.hc_get(a) or {}
            if g.get("state") == "live" and "herdr.space" not in (g.get("labels") or {}):
                parked[a] = g.get("pid")
        if parked:
            end_terminals(list(parked), tree_pids(parked.values(), process_table()))
        try:
            os.remove(path)
        except OSError:
            pass
    ids = {e.get("id") for e in entries()}
    for name in os.listdir(DIR) if os.path.isdir(DIR) else []:
        d = os.path.join(DIR, name)
        if os.path.isdir(d) and name != "pending" and name not in ids and now - S.mtime(d) > STALE_SCREENS:
            drop_screens({"id": name})
    return 0


def entry_snapshot(entry):
    space = dict(entry["space"])
    return {"version": 1, "taken_at": entry.get("closed_at"), "reason": "closed", "orchestrator": None,
            "spaces": [{"name": space["name"], "folder": space.get("folder"), "machine": None,
                        "tabs": [{k: v for k, v in tab.items() if k != "index"} for tab in entry["tabs"]]}],
            "hidden": [], "debug_chrome": None, "focus": None}


class Reopen(S.Restore):
    """A restore of one closed entry: new tabs (a closed pane goes back into its tab when that tab is still there),
    shells print their saved screen, the reopened tab shows as soon as it exists."""

    def __init__(self, entry):
        snap = entry_snapshot(entry)
        apps = any(t.get("kind") == "app" for tab in entry["tabs"] for t in tab["terminals"])
        super().__init__(snap, only=snap["spaces"][0]["name"], apps=apps, chrome=False, select=False, single=True)
        self.entry = entry
        self.failed = []

    def run_terminal(self, t, sid, tid, cwd, fresh):
        try:
            return super().run_terminal(t, sid, tid, cwd, fresh)
        except Exception:
            self.failed.append(t)
            raise

    def left(self):
        """The entry with only the terminals whose start failed (None: all started)."""
        ids = {id(t) for t in self.failed}
        tabs = [dict(tab, terminals=[t for t in tab["terminals"] if id(t) in ids]) for tab in self.entry["tabs"]]
        tabs = [tab for tab in tabs if tab["terminals"]]
        return dict(self.entry, tabs=tabs) if tabs else None

    def find_tab(self, sid, name):
        return super().find_tab(sid, name) if self.entry.get("kind") == "pane" else None

    def command_for(self, t, fresh=False):
        if t["kind"] == "shell" and t.get("screen") and os.path.exists(t["screen"]):
            return ["/bin/sh", "-c", 'cat -- "$1"; rm -f -- "$1"; exec /bin/zsh -li', "sh", t["screen"]]
        return super().command_for(t, fresh)

    def settle_agents(self):
        self.show()
        super().settle_agents()

    def reopened(self):
        """(tab entry, tab id) of the reopened tabs: by name, then unnamed ones in their order in the space."""
        sid = self.space_ids.get(self.entry["space"]["name"])
        tabs = next((s.get("tabs", []) for s in (S.herdr_ls() or {}).get("spaces", []) if s["id"] == sid), [])
        free = [x for x in tabs if x["id"] in self.used_tabs]
        out = []
        for tab in sorted(self.entry["tabs"], key=lambda t: t.get("numbered", False)):
            x = next((x for x in free if tab.get("numbered") or x.get("name") == tab.get("name")), None)
            if x:
                free.remove(x)
                out.append((tab, x["id"]))
        return sorted(out, key=lambda x: self.entry["tabs"].index(x[0]))

    def show(self):
        sid = self.space_ids.get(self.entry["space"]["name"])
        first = next(iter(self.reopened()), None)
        if not sid or not first:
            return
        with S.arrange:
            try:
                S.do("space.select", id=sid)
                S.do("tab.select", id=first[1])
            except RuntimeError:
                pass

    def place_tabs(self):
        if self.entry.get("kind") == "pane":
            return
        with S.arrange:
            for tab, tid in sorted(self.reopened(), key=lambda x: x[0].get("index") or 0):
                if tab.get("index"):
                    try:
                        S.do("tab.move", id=tid, index=tab["index"])
                    except RuntimeError:
                        pass


def take_restore_lock():
    end = time.time() + RESTORE_WAIT
    while not S.take_restore_lock("full"):
        if time.time() > end:
            return False
        time.sleep(0.5)
    return True


def reopen():
    os.makedirs(DIR, exist_ok=True)
    fd = os.open(LOG, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    os.dup2(fd, 1)
    os.dup2(fd, 2)
    os.close(fd)
    wait_records()
    if not take_restore_lock():
        print(f"another restore is running (pid {S.restore_lock_owner()}): press Cmd+Shift+T again later")
        return 2
    S.exit_on(signal.SIGTERM, signal.SIGHUP)
    r = None
    try:
        entry = pop()
        if not entry:
            print("nothing to reopen")
            return 0
        where = f"{entry['space']['name']} / " + ", ".join(t.get("name") or "?" for t in entry["tabs"])
        print(f"== reopen {entry['id']} ({entry.get('kind')} closed {entry.get('closed_at')}): {where}", flush=True)
        path = S.login_path()
        if path:
            os.environ["PATH"] = S.CLEAN_ENV["PATH"] = path
        try:
            r = Reopen(entry)
            r.run()
            r.place_tabs()
            r.show()
        except Exception as e:  # noqa: BLE001 - reported; what did not start stays reopenable
            print(f"❌ {e}")
    finally:
        S.release_restore_lock()
    if not (r and any(x[0] in ("🚀", "🔁", "✅", "👁") for x in r.rows)):
        push(entry)
        print("== nothing started: entry kept")
        return 1
    left = r.left()
    if left:
        push(left)
        print(f"== {sum(len(t['terminals']) for t in left['tabs'])} terminal(s) did not start: kept for the next Cmd+Shift+T")
        return 1
    return 0


def wait_records(timeout=RECORD_WAIT):
    """A close a moment ago is still being recorded (its pending file lives until its terminals ended): wait for it, so
    Cmd+Shift+T right after a close reopens that close."""
    end = time.time() + timeout
    while time.time() < end and any(now_pending()):
        time.sleep(0.2)


def now_pending():
    now = time.time()
    for name in os.listdir(PENDING) if os.path.isdir(PENDING) else []:
        if now - S.mtime(os.path.join(PENDING, name)) < STALE_PENDING:
            yield name


def show_list():
    stack = entries()
    if not stack:
        print("no closed terminals")
    for i, e in enumerate(stack, 1):
        kinds = ", ".join(t.get("name") or t.get("kind", "?") for tab in e["tabs"] for t in tab["terminals"])
        tabs = ", ".join(t.get("name") or "?" for t in e["tabs"])
        print(f"{i:2}. {e.get('closed_at')}  {e.get('kind')}  {e['space']['name']} / {tabs}  [{kinds}]")
    return 0


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    cmd = argv[0]
    if cmd == "record" and len(argv) == 2:
        try:
            return record(argv[1])
        except Exception:  # noqa: BLE001 - started detached: the error goes to closed/record.log
            os.makedirs(DIR, exist_ok=True)
            with open(RECORD_LOG, "a") as f:
                f.write(f"== {time.strftime('%Y-%m-%dT%H:%M:%S')} record failed\n{traceback.format_exc()}")
            return 1
    if cmd == "reopen":
        return reopen()
    if cmd == "list":
        return show_list()
    if cmd == "sweep":
        return sweep()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
