#!/usr/bin/env python3
"""PERMANENT ORCHESTRATOR (AGENTS.md; herdr-dev skill, references/system.md): one Orchestrator Herdr starts and keeps alive.

  overseer.py tick                                   start it, bring it back, tell it what changed; JSON on stdout
  overseer.py status [--json]                        its terminal and what holds it, read-only
  overseer.py end                                    end it (a shutdown only: refused while `session.py freeze` is off)
  overseer.py ending --space <id|name> [--clear]     the space's task is closing: no urgent line when its Orchestrator goes

It runs in the Settings Orchestrator folder on p1Model, hc name `herdr-overseer`, label `herdr.overseer=1`, with no
parent and no tab: the Notes view shows it. `tick` is run by the space-notes controller copy while the app is open (NO OS
BACKGROUND JOBS): when its terminal is missing, when the sessions changed, while a line waits and when a look for conflicts is due.
  start    its saved session resumed; a fresh start sends the provider's `overseer-prompt`, else PROMPT. Repeated quick
           ends back off. Never while a shutdown is frozen, a restore runs or an auto restore is due.
  watch    one line at most every WATCH_EVERY s with what changed since the last one told; a live task whose space lost
           its Orchestrator is told at once, once per loss. Never typed into a dialog or over a draft (review-chat.py
           try_send); what waits is worked out again at the next tick, so waiting changes become one line.
  conflict one line for agents of different Orchestrators on the same files or branch (bin/conflicts.py), looked for
           every LOOK_EVERY s while such agents share a repo (`look_at` of the reply). A case is told once; more files of
           a told one at most every WATCH_EVERY s.
State: .session/overseer/state.json, ending.json, edits.json.
"""
import argparse
import contextlib
import fcntl
import importlib.util
import json
import os
import shlex
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import conflicts  # noqa: E402
import integration  # noqa: E402
import models  # noqa: E402
import owners  # noqa: E402
import session as S  # noqa: E402

NAME = owners.OVERSEER
LABEL = "herdr.overseer"
SUGGESTION_LABEL = "herdr.suggestion"  # on the Orchestrator of an approved card (bin/suggestions.py)
DIR = os.path.join(S.SESSION_DIR, "overseer")
STATE = os.path.join(DIR, "state.json")
ENDING = os.path.join(DIR, "ending.json")
TRANSFER = os.path.join(S.SESSION_DIR, "transfer")
QUICK_END = 180        # an end this soon after its start counts as a quick one
FRESH_AFTER = 3        # quick ends in a row before the saved session is given up
BACKOFF_MAX = 300
WATCH_EVERY = 600
LOOK_EVERY = 120       # between two looks for conflicts
CASE_FOR = 3600        # a told conflict that is gone this long counts as new when it comes back
UNKNOWN_GRACE = 300    # a task whose Orchestrator was never seen (a space just made, a restore) is told after this
ENDING_FOR = 7200
RESTORE_DUE_FOR = 600  # an auto restore that never clears its lost entries holds the start this long
TASK_FOR = 600
TRANSFER_FRESH = 900
LINE_MAX = 300
WATCH = "Herdr watch (not the user): "
PROMPT = (
    "You are the permanent Orchestrator of this Herdr window. Herdr started you, keeps you alive and shows you in the "
    "Overseer panel. Your job: know every session, keep the Orchestrator of each live task alive, and suggest workflow "
    "steps to the user as cards in that panel. Follow the rules of this folder first. "
    "Look around now: `hc ls` lists the sessions, `herdr-app ls` the spaces. Lines that start with \"Herdr watch (not the "
    "user):\" are facts from Herdr. On an URGENT line, bring the lost Orchestrator of that space back (`python3 {session} "
    "find` finds its session) and give it its live workers. On a CONFLICT line, list the cases with `python3 {conflicts} "
    "--json` and warn each Orchestrator named there with one `hc send` line. "
    "SUGGESTIONS: one card per suggestion, with `python3 {suggestions} post` and the JSON {{\"title\", \"text\", \"space\", "
    "\"links\": [{{\"label\", \"url\"}}]}} on stdin; the text tells a new Orchestrator all it needs. Run `python3 {suggestions} "
    "list --json` first: change an open card with `update <id>`, take back one that no longer holds with `withdraw <id>`, "
    "and never suggest a declined one again unless its facts changed. The user edits, approves or declines each card. "
    "A line that starts with \"Herdr suggestion (the user clicked):\" is the user's answer. On APPROVED, run `list --json`: only "
    "when that card's state is `approved`, start ONE new Orchestrator for it, also when its task already has one, with this "
    "folder's own way to start one, else with `hc run --json --bg --no-parent --no-notify --cwd {home} --label "
    "herdr.space=<id of the space it goes in> --label {label}=<card id> --label agent.harness={harness} -- {launcher} "
    "\"Read <the card's file> and handle it as the Orchestrator of this task.\"`; its terminal must carry the label "
    "{label}=<card id>. Then run `python3 {suggestions} started <card id> --terminal <its address>`, or `failed <card id> "
    "--why <text>` when it did not start. The approval starts the work; it permits no commit, push, merge, deletion or "
    "migration. At your start and on each Herdr line, do the same for every card that `list --json` shows as `approved`: "
    "it has no Orchestrator yet. Leave a `failed` card to the user's Retry. "
    "The note under the cards is the user's: write in it (`python3 {note} append`) only when the user asks. Take no "
    "project work, start no workers and no other Orchestrators, and commit, push or close nothing. Then wait.")


class Fail(Exception):
    pass


def load_state():
    data = S.read_json(STATE)
    return data if isinstance(data, dict) else {}


def save_state(st):
    S.write_json(STATE, st)


@contextlib.contextmanager
def lock(wait=0):
    """One writer of the state and one starter at a time; yields False when another holds it for `wait` seconds."""
    os.makedirs(DIR, exist_ok=True)
    with open(os.path.join(DIR, "tick.lock"), "a") as f:
        end = time.time() + wait
        while True:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.time() >= end:
                    yield False
                    return
                time.sleep(0.5)
        yield True


def is_overseer(g):
    return bool(g) and g.get("state") == "live" and (g.get("labels") or {}).get(LABEL) == "1"


def find(rows):
    """hc get of the live permanent Orchestrator, or None (hc ls gives its unique name, not its label)."""
    row = next((r for r in rows if r.get("name") == NAME), None)
    g = S.hc_get(row["address"]) if row else None
    if row and not g:
        raise Fail("hc does not answer")  # it is listed: never taken for ended
    return g if is_overseer(g) else None


def held(st, now):
    """Why it must not start now, or None."""
    if os.path.exists(S.FROZEN) and not S.frozen_by_dead_restore():
        return "shutdown"
    if os.path.isdir(S.RESTORE_LOCK) and not S.restore_lock_stale():
        return "restore"
    if S.auto_restore_due():
        if now - st.setdefault("due_since", now) < RESTORE_DUE_FOR:
            return "restore due"
    else:
        st.pop("due_since", None)
    return None


def remember(st, g):
    """Keep what brings its conversation back (session.resume_argv)."""
    entry = S.classify(g, None, {}, None, None)
    if entry.get("kind") in S.AGENT_KINDS and S.resumable(entry)[0]:
        st["entry"] = {k: entry.get(k) for k in ("kind", "session", "session_cwd", "mode", "flags")}


def first_prompt():
    reply = integration.provider_json(["overseer-prompt"], default={}, timeout=20)
    text = reply.get("prompt") if isinstance(reply, dict) else None
    if isinstance(text, str) and text.strip():
        return text
    harness = models.load()["p1Model"]["harness"]
    return PROMPT.format(
        session=shlex.quote(launcher("session.py")), note=shlex.quote(launcher("space-note.py")),
        conflicts=shlex.quote(launcher("conflicts.py")), suggestions=shlex.quote(launcher("suggestions.py")),
        home=shlex.quote(integration.ORCHESTRATOR_DIR), harness=harness, label=SUGGESTION_LABEL,
        launcher=shlex.quote(launcher(models.HARNESSES[harness]["launcher"])))


def launcher(name):
    return os.path.join(S.HERDR_DIR, "bin", name)


def start(st, now):
    """Start it: its saved session, else fresh. Its address."""
    home = integration.ORCHESTRATOR_DIR
    entry = st.get("entry")
    if entry and not S.resumable(entry)[0]:
        entry = st["entry"] = None
    if entry:
        argv = S.resume_argv(entry)
        argv[0], cwd = launcher(argv[0]), entry.get("session_cwd") or home
    else:
        argv, cwd = [launcher(models.HARNESSES[models.load()["p1Model"]["harness"]]["launcher"]), first_prompt()], home
        for key in ("told", "told_at", "lost", "orcs", "conflicts"):
            st.pop(key, None)
    if not os.path.isdir(cwd):
        cwd = home
    cli = os.path.basename(argv[0]).removeprefix("herdr-")
    # Asked only after a quick end, in a login shell as the launcher starts it in. No clear answer (a slow shell): it starts.
    look = 'command -v "$1" >/dev/null || echo herdr-no-cli'
    if st.get("quick") and "herdr-no-cli" in S.sh(["zsh", "-lic", look, "zsh", cli], timeout=20)[1].split():
        raise Fail(f"{cli} is not installed")
    code, out, err = S.sh([S.HC, "run", "--json", "--bg", "--no-parent", "--no-notify", "--cwd", cwd, "--label", f"{LABEL}=1",
                           "--label", f"agent.harness={models.harness_of_app(cli)}",
                           "--name", NAME, "--", *argv], timeout=25)
    try:
        reply = json.loads(out) if code == 0 else {}
    except ValueError:
        reply = {}
    addr = reply.get("address") or reply.get("terminal")
    if not isinstance(addr, str):
        raise Fail((err or out).strip()[:200] or "hc run gave no terminal")
    st.update(address=addr, started_at=now, folder=home)
    st.pop("why", None)
    return addr


def stop(addr):
    S.sh([S.HC, "kill", addr], timeout=15)
    S.sh([S.HC, "rm", addr], timeout=15)


def ended(st, now):
    """Its terminal is gone: count a quick end and set when it may start again."""
    if not st.pop("address", None):
        return
    st["quick"] = st.get("quick", 0) + 1 if now - st.get("started_at", 0) < QUICK_END else 0
    st["retry_at"] = now + min(30 * 2 ** st["quick"], BACKOFF_MAX) if st["quick"] else 0
    if st["quick"] >= FRESH_AFTER and st.get("entry"):
        st["previous"] = st.pop("entry")


# ---------------------------------------------------------------- watch

def endings(now):
    data = S.read_json(ENDING)
    return {k: v for k, v in data.items() if isinstance(v, (int, float)) and now - v < ENDING_FOR} if isinstance(data, dict) else {}


def handing_off(addr, now):
    """A Handoff replaces the agent of this terminal right now (bin/transfer.py)."""
    if not addr:
        return False
    try:
        with open(os.path.join(TRANSFER, f"{addr}.lock")) as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except FileNotFoundError:
        pass
    except OSError:
        return True
    data = S.read_json(os.path.join(TRANSFER, f"{addr}.json"))
    return (isinstance(data, dict) and data.get("step") not in (None, "done", "failed")
            and now - float(data.get("updated") or 0) < TRANSFER_FRESH)


def task_name(st, space, now):
    """The task the provider names for a space, asked at most every TASK_FOR s."""
    cache = st.setdefault("tasks", {})
    key = f"{space[0]} {space[1]}"
    if key not in cache or now - cache[key][0] >= TASK_FOR:
        info = integration.provider_json(["space-info", "--space", space[1]], default={}, timeout=20)
        slug = info.get("task") if isinstance(info, dict) else None
        cache[key] = [now, slug if isinstance(slug, str) else None]
        save_state(st)  # a slow provider can use up the tick: the next one goes on from here
    return cache[key][1]


def losses(st, own, me, now):
    """Live tasks whose space has no Orchestrator, kept in st["lost"]; each is due once two ticks in a row agree.
    (the due ones, whether a Handoff holds one back)."""
    lost, orcs, ending, ids = st.setdefault("lost", {}), st.setdefault("orcs", {}), endings(now), set()
    moving = False
    for space in own.spaces():
        sid, name, terminals = space
        ids.add(sid)
        orc = None if name.lower() in integration.ORC_SPACES else own.of_space(space)
        if orc:
            orcs[sid] = orc
        if orc or name.lower() in integration.ORC_SPACES or sid in ending:
            lost.pop(sid, None)
            continue
        agents = [a for a in terminals if a != me and owners.is_agent(own.live.get(a))]
        orphans = [a for a in agents if own.live[a].get("parent") and own.live[a]["parent"] not in own.live]
        gone = orcs.get(sid) or next((own.live[a]["parent"] for a in orphans), None)
        task = task_name(st, space, now)
        replaced = bool(task or orphans) and handing_off(gone, now)
        moving = moving or replaced
        if not (task or orphans) or replaced:
            lost.pop(sid, None)
            continue
        e = lost.setdefault(sid, {"since": now, "ticks": 0, "told": False})
        e.update(ticks=e["ticks"] + 1, orc=gone, task=task, name=name, workers=agents)
        e["due"] = e["ticks"] >= 2 and (bool(gone) or now - e["since"] >= UNKNOWN_GRACE)
    for known in (lost, orcs):
        for sid in [s for s in known if s not in ids]:
            del known[sid]
    keys = {f"{s[0]} {s[1]}" for s in own.spaces()}
    st["tasks"] = {k: v for k, v in st.get("tasks", {}).items() if k in keys}
    return [(sid, e) for sid, e in lost.items() if e.get("due") and not e["told"]], moving


def fit(parts, room):
    """As many of the parts as fit, then how many more there are."""
    out = ""
    for i, part in enumerate(parts):
        more = f"; {len(parts) - i} more changes"
        add = ("; " if out else "") + part
        last = i == len(parts) - 1
        if len(out) + len(add) + (0 if last else len(more)) > room:
            return (out + more) if out else part[:room - 1] + "…"
        out += add
    return out


def one_line(text):
    return " ".join(str(text or "").split())


def urgent_line(sid, e, live):
    names = [f"{a} {live[a].get('name') or ''}".strip() for a in e["workers"] if a in live]
    head = (f"{WATCH}URGENT task {one_line(e['task']) or 'unknown'} in \"{one_line(e['name'])[:60]}\" ({sid}) lost its "
            f"Orchestrator {e['orc'] or 'unknown'}; live workers: ")
    shown = ", ".join(names) or "none"
    return (head + shown if len(head + shown) <= LINE_MAX else (head + shown)[:LINE_MAX - 1] + "…")


def picture(own, me):
    """What a watch line compares: local spaces, and the agents with their space, turn and whether the user is asked."""
    where = {a: s[1] for s in own.spaces() for a in s[2]}
    agents = {}
    for addr, row in own.live.items():
        if addr == me or not owners.is_agent(row) or owners.is_review_chat(row):
            continue
        orc = own.leads(addr)
        agents[addr] = {"name": row.get("name") or "", "space": where.get(addr, ""), "orc": orc,
                        "asks": orc and row.get("status") == "blocked",
                        "turn": row.get("turn") if orc and row.get("status") in ("idle", "done") else None}
    return {"spaces": {s[0]: s[1] for s in own.spaces()}, "agents": agents}


def changes(told, now):
    """What changed between two pictures, as short parts; [] when nothing did."""
    def who(addr, a):
        return one_line(f"{addr} {a['name']}") + (f" in \"{one_line(a['space'])[:40]}\"" if a["space"] else "")

    old, new, parts = told["spaces"], now["spaces"], []
    parts += [f"new space \"{one_line(n)[:60]}\"" for i, n in new.items() if i not in old]
    parts += [f"space \"{one_line(n)[:60]}\" closed" for i, n in old.items() if i not in new]
    parts += [f"space \"{one_line(old[i])[:40]}\" is now \"{one_line(n)[:40]}\"" for i, n in new.items() if i in old and old[i] != n]
    was, are = told["agents"], now["agents"]
    parts += [f"{'Orchestrator' if a['orc'] else 'agent'} {who(k, a)} started" for k, a in are.items() if k not in was]
    parts += [f"{'Orchestrator' if a['orc'] else 'agent'} {who(k, a)} ended" for k, a in was.items() if k not in are]
    for k, a in are.items():
        b = was.get(k)
        if b and a["asks"] and not b["asks"]:
            parts.append(f"{who(k, a)} waits on the user")
        elif b and a["turn"] is not None and a["turn"] != b["turn"] and not a["asks"]:
            parts.append(f"{who(k, a)} finished a turn")
    return parts


def seen(told, now):
    """The picture as told: an agent at work keeps the turn it was last told with, so its next stop is a change."""
    for k, a in now["agents"].items():
        if a["turn"] is None and k in told["agents"]:
            a["turn"] = told["agents"][k]["turn"]
    return now


def look(st, own, now):
    """Look for conflicts when it is time: st["conflicts"] = {at, look_at, open: the cases, why: the last look failed,
    told: {case: {files, at, seen}}}. True when it looked."""
    c = st.setdefault("conflicts", {})
    told = c.setdefault("told", {})
    if now - c.get("at", 0) < LOOK_EVERY:
        c["look_at"] = c["at"] + LOOK_EVERY  # what changed now is looked at then
        return False
    cache = S.read_json(conflicts.CACHE)
    cache = cache if isinstance(cache, dict) else {}
    c["at"] = now
    save_state(st)  # a look the controller cuts off is not started again at once
    try:
        found, shared = conflicts.find(own, cache)
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:  # a record it cannot read holds no other line back
        c.update(look_at=now + LOOK_EVERY, open=[], why=f"{type(e).__name__}: {e}"[:300])
        return True
    S.write_json(conflicts.CACHE, cache)
    c.update(look_at=now + LOOK_EVERY if shared else None, open=found, why=None)
    for case in found:
        if case_key(case) in told:
            told[case_key(case)]["seen"] = now
    for key in [k for k, t in told.items() if now - t["seen"] >= CASE_FOR]:
        del told[key]
    return True


def case_key(case):
    sides = [a["address"] for a in case["agents"]] if case["kind"] == "files" else sorted({a["orchestrator"] for a in case["agents"]})
    return json.dumps([case["kind"], case["folders"], case["branch"], sides])


def fresh_cases(st):
    """[(case, its files not told yet)], a new case first."""
    c = st["conflicts"]
    fresh = []
    for case in c.get("open") or []:
        told = c["told"].get(case_key(case))
        files = [f for f in case["files"] if not told or f not in told["files"]]
        if files or not told:
            fresh.append((bool(told), case, files))
    return [(case, files) for _, case, files in sorted(fresh, key=lambda f: (f[0], -len(f[2])))]


def conflict_line(fresh):
    case, files = fresh[0]
    tail = f"; {len(fresh) - 1} more case{'s' if len(fresh) > 2 else ''}" if len(fresh) > 1 else ""
    tail += ": conflicts.py lists them" if tail or len(files) > 1 else ""
    head = f"{WATCH}CONFLICT in {one_line(conflicts.describe(case, files))}"
    return (head if len(head + tail) <= LINE_MAX else head[:LINE_MAX - len(tail) - 1] + "…") + tail


def tell_conflicts(st, me, now):
    """Tell the open cases that are new: "told", None when there is none, else the time they wait for (0: a free moment)."""
    fresh, told = fresh_cases(st), st["conflicts"]["told"]
    if not fresh:
        return None
    due_at = min(told[k]["at"] + WATCH_EVERY if k in told else 0 for k in (case_key(case) for case, _ in fresh))
    if now < due_at:
        return due_at
    g = S.hc_get(me)
    if ((g or {}).get("status") or {}).get("state") not in ("idle", "done") or not deliver(me, conflict_line(fresh), g):
        return 0
    for case, _ in fresh:
        told[case_key(case)] = {"files": case["files"], "at": now, "seen": now}
    save_state(st)
    return "told"


def deliver(addr, line, g):
    """True when the line was typed in (bin/review-chat.py try_send: never into a dialog or over a draft)."""
    chat = _review_chat()
    try:
        return bool(chat.try_send(addr, line, g))
    except chat.Fail:
        return False


def _review_chat():
    spec = importlib.util.spec_from_file_location("review_chat", os.path.join(S.HERDR_DIR, "bin", "review-chat.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def watch(st, rows, g, now):
    """Tell it what is due: {waiting, again_at?, looked, look_at?}; while something waits the controller ticks again, not before again_at;
    look_at: when to look for conflicts again."""
    ls = S.herdr_ls()
    if ls is None:
        return {"waiting": True}
    me = g["address"]
    if st.get("message"):  # relaunch could not send it
        if not deliver(me, st["message"], S.hc_get(me)):
            return {"waiting": True}
        del st["message"]
        save_state(st)
    own = owners.Owners(rows, lambda: ls["spaces"])
    due, moving = losses(st, own, me, now)
    pic = picture(own, me)
    if not isinstance(st.get("told"), dict):
        st.update(told=pic, told_at=now)
    for sid, e in due:
        if not deliver(me, urgent_line(sid, e, own.live), S.hc_get(me)):
            return {"waiting": True}
        e["told"] = True
        save_state(st)
    looked = look(st, own, now)
    conflict = tell_conflicts(st, me, now)
    parts = changes(st["told"], pic)
    due_at = st.get("told_at", 0) + WATCH_EVERY
    if parts and now >= due_at and conflict != "told" and (g.get("status") or {}).get("state") in ("idle", "done"):
        if deliver(me, WATCH + fit(parts, LINE_MAX - len(WATCH)), S.hc_get(me)):
            st.update(told=seen(st["told"], pic), told_at=now)
            parts = []
    waits = [0] if moving or any(not e["told"] for e in st["lost"].values()) else []  # a Handoff that fails changes no row
    waits += [due_at] if parts else []
    waits += [conflict] if isinstance(conflict, (int, float)) else []
    reply = {"waiting": bool(waits), "looked": looked}
    if waits and min(waits) > now:
        reply["again_at"] = min(waits)
    if st["conflicts"].get("look_at"):
        reply["look_at"] = st["conflicts"]["look_at"]
    if st["conflicts"].get("why"):
        reply["why"] = f"no look for conflicts: {st['conflicts']['why']}"  # the controller logs it
    return reply


# ---------------------------------------------------------------- commands

def tick(now=None):
    now = now or time.time()
    with lock() as mine:
        if not mine:
            return {"state": "busy", "waiting": True}
        st = load_state()
        rows = S.hc_live()
        if rows is None:
            return {"state": "unknown", "waiting": True}
        try:
            g = find(rows)
        except Fail:
            return {"state": "unknown", "waiting": True}
        home = integration.ORCHESTRATOR_DIR
        reply = {"state": "live", "waiting": False}
        try:
            if home != st.get("folder", home) and (g or home):  # another Orchestrator folder (or none): not its agent
                if g:
                    stop(g["address"])
                    g = None
                st.clear()
            if not home:
                return {"state": "off", "waiting": False}
            why = held(st, now)
            if g:
                st.update(address=g["address"], folder=home)
                remember(st, g)
                reply["address"] = g["address"]
                if why:
                    reply["held"] = why
                else:
                    reply.update(watch(st, rows, g, now))
                return reply
            if why:
                return {"state": "held", "held": why, "waiting": True}
            ended(st, now)
            if now < st.get("retry_at", 0):
                return {"state": "waiting", "waiting": True, "retry_at": st["retry_at"], "why": st.get("why")}
            return {"state": "started", "address": start(st, now), "waiting": True}
        except (Fail, ValueError, KeyError, OSError) as e:
            st["quick"] = st.get("quick", 0) + 1
            st["retry_at"] = now + min(30 * 2 ** st["quick"], BACKOFF_MAX)
            st["why"] = (str(e) if isinstance(e, Fail) else f"{type(e).__name__}: {e}")[:300]
            return {"state": "failed", "waiting": True, "retry_at": st["retry_at"], "why": st["why"]}
        finally:
            save_state(st)


def relaunch(addr, message=None, interrupt=False):
    """Its agent ended and its session resumed in a new terminal (session.relaunch: no shell comes back in the old one).
    interrupt: a running turn is stopped first, only once nothing holds the restart. (ok, note, stopped)."""
    with lock(wait=30) as mine:
        if not mine:
            return False, S.OVERSEER_BUSY, False
        st, now = load_state(), time.time()
        if held(st, now):
            return False, S.OVERSEER_HELD, False
        g = S.hc_get(addr)
        if not is_overseer(g):
            return False, "terminal gone", False
        if integration.ORCHESTRATOR_DIR != st.get("folder", integration.ORCHESTRATOR_DIR):
            return False, "its folder changed: Herdr starts it there", False
        st["address"] = addr
        remember(st, g)
        if not st.get("entry"):
            return False, "no session to resume", False
        if interrupt:
            S.sh([S.HC, "interrupt", addr, "--timeout", "10"], timeout=20)
        stop(addr)
        try:
            new = start(st, now)
        except (Fail, ValueError, KeyError, OSError) as e:
            st.pop("address", None)
            if message:
                st["message"] = message
            save_state(st)
            return False, f"Herdr starts it again in a moment ({e})", True
        save_state(st)
    S.settle_agent(new, st["entry"]["kind"])
    if message:
        S.send_submitted(new, message)
    return True, f"resumed {st['entry']['session'][:8]} in {new}", True


def status():
    st = load_state()
    rows = S.hc_live()
    g = find(rows or [])
    return {"address": g["address"] if g else None, "state": "live" if g else "off" if not integration.ORCHESTRATOR_DIR else "down",
            "held": held(dict(st), time.time()), "session": (st.get("entry") or {}).get("session"), "retry_at": st.get("retry_at"),
            "lost": sorted((st.get("lost") or {}))}


def end():
    if not os.path.exists(S.FROZEN):
        raise Fail("refused: no shutdown runs (session.py freeze first); Herdr would start it again")
    with lock(wait=30) as mine:
        if not mine:
            raise Fail("its tick still runs: try again")
        st = load_state()
        rows = S.hc_live()
        if rows is None:
            raise Fail("hc does not answer")
        g = find(rows)
        if not g:
            return "not running"
        remember(st, g)
        save_state(st)
        stop(g["address"])
        return f"ended {g['address']}"


def ending(space, clear=False):
    ls = S.herdr_ls()
    if ls is None:
        raise Fail("herdr-app does not answer")
    hits = [s for s in ls["spaces"] if s.get("id") == space] or [s for s in ls["spaces"] if s.get("name") == space]
    if len(hits) != 1:
        raise Fail(f"{len(hits) or 'no'} space{'s' if len(hits) > 1 else ''} with id or name {space!r}")
    now = time.time()
    with lock(wait=30) as mine:
        if not mine:
            raise Fail("its tick still runs: try again")
        marks = {k: v for k, v in endings(now).items() if any(s.get("id") == k for s in ls["spaces"])}
        marks.pop(hits[0]["id"], None)
        if not clear:
            marks[hits[0]["id"]] = now
        S.write_json(ENDING, marks)
    return f"{hits[0].get('name')}: " + ("watched again" if clear else "its task is closing, no urgent line")


def main(argv=None):
    ap = argparse.ArgumentParser(description="The permanent Orchestrator: start, watch, status, end.")
    sub = ap.add_subparsers(dest="command", required=True)
    sub.add_parser("tick")
    sub.add_parser("status").add_argument("--json", action="store_true")
    sub.add_parser("end")
    p = sub.add_parser("ending")
    p.add_argument("--space", required=True)
    p.add_argument("--clear", action="store_true")
    a = ap.parse_args(argv)
    S.CLEAN_ENV.pop("HC_TERMINAL_ID", None)  # its lines come from Herdr, never wrapped as another agent's
    try:
        if a.command == "tick":
            print(json.dumps(tick()))
        elif a.command == "status":
            s = status()
            print(json.dumps(s) if a.json else f"{s['state']} {s['address'] or ''}".strip() + (f" (held: {s['held']})" if s["held"] else ""))
        elif a.command == "end":
            print(end())
        else:
            print(ending(a.space, a.clear))
    except Fail as e:
        print(f"overseer: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
