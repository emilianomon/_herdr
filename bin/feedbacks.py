#!/usr/bin/env python3
"""ORCHESTRATOR FEEDBACKS (herdr-dev skill, references/panels.md): warnings of Orchestrators about decisions that looked
obvious and are costly to undo, one card each in the Feedbacks panel (mod herdr-feedbacks), and the user's feedback on
one, sent back to its Orchestrator. A warning blocks nobody and is no question: it never reaches the Questions feed.

  feedbacks.py post [--file <json>] [--json]     an Orchestrator adds a card (JSON on stdin or in the file); several can
                                                 be open at once; the same open decision posted again keeps its card
  feedbacks.py list [--json]                     the calling Orchestrator's open cards
  feedbacks.py withdraw <id>                     take one of its own cards back
  feedbacks.py scan [--keep <id,...>]            the panel: every open card as JSON, with what its Orchestrator is now
                                                 (--keep: cards that hold the user's typed text, never tidied away)
  feedbacks.py send --id <id> --text <text>      the panel: the user's feedback to the card's Orchestrator, now or once
                                                 it can take it; the card closes when the line arrived
  feedbacks.py unhold --id <id>                  the panel: a held feedback back to the user (prints its text)
  feedbacks.py dismiss --id <id>                 the panel: close the card
  feedbacks.py deliver                           the detached worker that sends the held feedbacks

A card: {"decision", "why", "undo", "agent", "links": [{"label", "url"}]} (LIMITS; decision, why and undo are required).
Only a live agent in the Settings Orchestrator folder (owners.is_orchestrator) posts, lists and withdraws.

State: <HERDR_STATE>/.session/feedbacks/<id>.json, one file per open card, changed only under the folder's lock;
closed/ keeps the closed ones and <id>.feedback.md a long feedback, both for KEEP_CLOSED. Nothing here is lost with a
closed Orchestrator: its card stays, and a held feedback goes out when the same Orchestrator (its terminal, else its
session, e.g. after a restore) is live again. A feedback is marked "sending" before it is typed: when that process
dies, the card says it may have arrived and only the user sends it again.

Exit codes: 0 done, 1 hc does not answer, 2 bad input, 3 refused.
"""
import argparse
import contextlib
import fcntl
import functools
import glob
import importlib.util
import json
import os
import re
import secrets
import subprocess
import sys
import time

CALLER = os.environ.pop("HC_TERMINAL_ID", None)  # before session.py reads the env: a send carries no <hc from=...> wrapper
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import integration  # noqa: E402
import owners  # noqa: E402
import session as S  # noqa: E402

DIR = os.path.join(S.SESSION_DIR, "feedbacks")
LINE_MAX = 300
LIMITS = {"decision": 200, "why": 600, "undo": 600, "agent": 80}
REQUIRED = ("decision", "why", "undo")
LINKS_MAX, LABEL_MAX, URL_MAX = 5, 80, 500
OPEN_MAX = 20            # open cards of one Orchestrator
TEXT_MAX = 20_000        # the user's feedback
KEEP_CLOSED = 30 * 86400
WITHDRAWN_FOR = 60       # a card taken back stays this long before a scan tidies it (the user may be typing on it)
SENDING_FOR = 300        # a "sending" older than this has no live sender, whatever its pid says
POLL, POLL_SLOW, SLOW_AFTER = 5, 15, 600
HC_DOWN_FOR = 600        # the worker ends when hc stays silent this long; the next scan starts it again
CARD_ID = re.compile(r"^f[0-9a-f]{6}$")
# hc send refusals that come before anything is typed; any other failure may have typed the line.
NOT_TYPED = re.compile(r"nothing was typed|is blocked|is still starting")
NOT_TYPED_KINDS = ("not_found", "finished")
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


class Refused(Exception):
    pass


class HcDown(Exception):
    pass


# ---------------------------------------------------------------- cards on disk

@contextlib.contextmanager
def lock():
    os.makedirs(DIR, exist_ok=True)
    with open(os.path.join(DIR, "lock"), "a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def card_path(cid):
    if not CARD_ID.match(cid or ""):
        raise Refused(f"no card {cid!r}")
    return os.path.join(DIR, f"{cid}.json")


def load(cid):
    card = S.read_json(card_path(cid))
    if not isinstance(card, dict):
        raise Refused(f"card {cid} is closed")
    return card


def save(card):
    S.write_json(card_path(card["id"]), card)


def cards():
    found = [S.read_json(p) for p in glob.glob(os.path.join(DIR, "f*.json"))]
    return sorted((c for c in found if isinstance(c, dict) and CARD_ID.match(str(c.get("id")))
                   and isinstance(c.get("at"), int) and isinstance(c.get("orc"), dict)), key=lambda c: c["at"])


def close(card, how):
    S.write_json(os.path.join(DIR, "closed", f"{card['id']}.json"), {**card, "closed": how, "closed_at": now_ms()})
    os.remove(card_path(card["id"]))


def tidy(keep):
    """Under the lock: closed cards past KEEP_CLOSED, and cards taken back that hold no text of the user."""
    old = time.time() - KEEP_CLOSED
    for path in glob.glob(os.path.join(DIR, "closed", "*.json")):
        if S.mtime(path) < old:
            os.remove(path)
    for path in glob.glob(os.path.join(DIR, "*.feedback.md")):
        if S.mtime(path) < old:
            os.remove(path)
    for card in cards():
        if card.get("withdrawn") and not card.get("feedback") and card["id"] not in keep \
                and now_ms() - card["withdrawn"] > WITHDRAWN_FOR * 1000:
            close(card, "withdrawn")


def now_ms():
    return int(time.time() * 1000)


# ---------------------------------------------------------------- Orchestrators

def live_rows():
    rows = S.hc_live()
    if rows is None:
        raise HcDown("hc does not answer")
    return {r["address"]: r for r in rows if r.get("address")}


def session_of(g):
    """The session id of an agent terminal (hc get), or None: what finds it again after a restore."""
    fg, kind = g.get("foreground") or {}, S.agent_exe(g)
    if kind == "claude":
        return S.claude_session(fg, include_mode=False)["session"]
    return S.codex_session(fg, g.get("title")) if kind == "codex" else None


def identity(addr, row):
    g = S.hc_get(addr)
    if not g:
        raise HcDown("hc does not answer")
    return {"address": addr, "session": session_of(g), "created_ms": g.get("created_ms"),
            "overseer": row.get("name") == owners.OVERSEER, "where": place(row),
            "space": (g.get("labels") or {}).get("herdr.space")}


def place(row):
    """"<space> / <tab>" of a live terminal; the permanent Orchestrator has neither: the app calls it the Overseer."""
    return "overseer / overseer" if row.get("name") == owners.OVERSEER else row.get("where") or ""


def caller(live):
    row = live.get(CALLER) if CALLER else None
    if not integration.ORC_HOMES:
        raise Refused("no Orchestrator folder set (Settings (mods) > Orchestrator)")
    if not owners.is_orchestrator(row):
        raise Refused("only an Orchestrator (a live agent in the Settings Orchestrator folder) has warnings; "
                      "a worker tells its Orchestrator, which names it in \"agent\"")
    return row


class Finder:
    """The live terminal of a card's Orchestrator, over one hc ls: its address, else its session. `silent`: hc gave no
    answer about one of them, so a card not found is not known to be gone."""

    def __init__(self, live):
        self.live = {a: r for a, r in live.items() if owners.is_orchestrator(r)}
        self._get, self._session, self.silent = {}, {}, False

    def get(self, addr):
        if addr not in self._get:
            self._get[addr] = S.hc_get(addr) or {}
            self.silent = self.silent or not self._get[addr]
        return self._get[addr]

    def session(self, addr):
        if addr not in self._session:
            self._session[addr] = session_of(self.get(addr))
        return self._session[addr]

    def warm(self):
        """Ask hc about every open card before the lock is taken: a slow hc never holds the lock."""
        for card in cards():
            addr = self.find(card["orc"])
            if addr:
                self.session(addr)
        return self

    def find(self, orc):
        addr, session = orc.get("address"), orc.get("session")
        if addr in self.live:
            made = self.get(addr).get("created_ms")
            if not made or not orc.get("created_ms") or made == orc["created_ms"] \
                    or (session and self.session(addr) == session):
                return addr
        if orc.get("overseer"):
            return next((a for a, r in self.live.items() if r.get("name") == owners.OVERSEER), None)
        return next((a for a in self.live if self.session(a) == session), None) if session else None


def adopt(card, finder):
    """The live address of the card's Orchestrator or None; a new address, session (/clear) or place is kept in the
    card. Under the lock."""
    addr = finder.find(card["orc"])
    if addr:
        row, orc = finder.live[addr], dict(card["orc"])
        orc["address"], orc["created_ms"] = addr, finder.get(addr).get("created_ms") or orc.get("created_ms")
        orc["session"] = finder.session(addr) or orc.get("session")
        orc["where"] = place(row) or orc.get("where")
        if orc != card["orc"]:
            card["orc"] = orc
            save(card)
    return addr


# ---------------------------------------------------------------- an Orchestrator's own commands

def clean(name, value, limit, required=False):
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ValueError(f"{name} must be a text")
    text = CONTROL.sub("", value.replace("\r\n", "\n")).strip()
    if required and not text:
        raise ValueError(f"{name} is missing")
    if len(text) > limit:
        raise ValueError(f"{name} has {len(text)} characters, at most {limit}")
    return text


def normalize(data):
    if not isinstance(data, dict):
        raise ValueError("a card is a JSON object")
    unknown = set(data) - set(LIMITS) - {"links"}
    if unknown:
        raise ValueError(f"unknown field: {', '.join(sorted(unknown))}")
    out = {k: clean(k, data.get(k), n, k in REQUIRED) for k, n in LIMITS.items()}
    out["decision"], out["agent"] = " ".join(out["decision"].split()), " ".join(out["agent"].split())
    links = data.get("links") or []
    if not isinstance(links, list) or len(links) > LINKS_MAX:
        raise ValueError(f"links is a list of at most {LINKS_MAX}")
    out["links"] = []
    for link in links:
        link = {"url": link} if isinstance(link, str) else link
        if not isinstance(link, dict):
            raise ValueError("a link is {\"label\", \"url\"}")
        url = clean("link url", link.get("url"), URL_MAX, True)
        if not re.match(r"^https?://[^\s]+$", url):
            raise ValueError(f"a link url starts with http:// or https://: {url[:80]}")
        out["links"].append({"label": " ".join(clean("link label", link.get("label"), LABEL_MAX).split()), "url": url})
    return out


def own_cards(finder):
    """Under the lock: the caller's open cards, those it took back left out."""
    return [c for c in cards() if not c.get("withdrawn") and adopt(c, finder) == CALLER]


def post(data):
    """(card, True when new)."""
    fields = normalize(data)
    live = live_rows()
    me = identity(CALLER, caller(live))
    finder = Finder(live).warm()
    with lock():
        mine = own_cards(finder)
        same = next((c for c in mine if c["decision"].lower() == fields["decision"].lower()), None)
        if same:
            return same, False
        if len(mine) >= OPEN_MAX:
            raise Refused(f"{OPEN_MAX} warnings are open already: withdraw one first")
        cid = next(c for c in iter(lambda: f"f{secrets.token_hex(3)}", None)
                   if not os.path.exists(card_path(c)) and not os.path.exists(os.path.join(DIR, "closed", f"{c}.json")))
        card = {"id": cid, "at": now_ms(), **fields, "orc": me}
        save(card)
    return card, True


def withdraw(cid):
    live = live_rows()
    caller(live)
    finder = Finder(live).warm()
    with lock():
        card = next((c for c in own_cards(finder) if c["id"] == cid), None)
        if not card:
            raise Refused(f"you have no open warning {cid}")
        card["withdrawn"] = now_ms()
        save(card)


# ---------------------------------------------------------------- the user's feedback

def compose(card, text):
    """The one line the Orchestrator gets; a long text, or one with several lines, goes to a file the line names."""
    def line(rest):
        head = f"Feedback from the user on your warning {card['id']}"
        room = LINE_MAX - len(f'{head} "": {rest}')
        d = card["decision"]
        d = d if len(d) <= room else d[:max(0, room - 1)].rstrip() + "…"
        return f'{head} "{d}": {rest}', room >= min(len(card["decision"]), 40)

    out, fits = line(text)
    if "\n" not in text and fits:
        return out
    path = os.path.join(DIR, f"{card['id']}.feedback.md")
    with open(path, "w", encoding="utf-8") as f:
        f.write(f"# Feedback from the user on warning {card['id']}\n\nDecision: {card['decision']}\n\n{text}\n")
    out, fits = line(path)
    return out if len(out) <= LINE_MAX else f"Feedback from the user on your warning {card['id']}: {path}"


def sender_alive(fb):
    if now_ms() - fb.get("since", 0) > SENDING_FOR * 1000:
        return False
    try:
        os.kill(fb["pid"], 0)
    except (OSError, KeyError, TypeError):
        return False
    return True


def feedback_state(fb):
    """held | sending | maybe (its sender died while it typed: nobody knows whether the line arrived)."""
    if fb["state"] == "sending" and not sender_alive(fb):
        return "maybe"
    return fb["state"]


def not_in_flight(card):
    if card.get("feedback") and feedback_state(card["feedback"]) == "sending":
        raise Refused("its feedback is being sent")
    return card


@functools.lru_cache(maxsize=1)
def _review_chat():
    spec = importlib.util.spec_from_file_location("review_chat", os.path.join(S.HERDR_DIR, "bin", "review-chat.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def blocked_by(chat, addr):
    """Why the Orchestrator cannot take a line now (what try_send checks): dialog | working | draft, else None."""
    g = S.hc_get(addr) or {}
    status, harness = (g.get("status") or {}).get("state"), chat.harness_of(g)
    dialog = status == "blocked" or (status in ("idle", "done") and chat.dialog_open(addr))
    if chat.plan_for(status, harness, dialog) == "wait":
        return "dialog" if dialog else "working"
    return "draft" if harness and S.typed_draft(addr, harness) else None


def load_orc(cid):
    try:
        return load(cid)["orc"]
    except Refused:
        return {}


def not_typed(error):
    """hc's own JSON error only: a timeout's text quotes the command, with the user's words in it."""
    try:
        e = json.loads(error)["error"]
        return e.get("kind") in NOT_TYPED_KINDS or bool(NOT_TYPED.search(f"{e.get('message')} {e.get('hint')}"))
    except (ValueError, KeyError, TypeError, AttributeError):
        return False


def attempt(cid, finder):
    """One try for a held feedback: "sent", or why it still waits: gone | dialog | draft | working | error | maybe; None when
    the card holds none any more."""
    chat, why = _review_chat(), None
    addr = finder.find(load_orc(cid))
    if addr:
        finder.session(addr)  # asked before the lock, as adopt needs it
        why = blocked_by(chat, addr)  # asked before the card is marked, so a long wait writes nothing
    with lock():
        try:
            card = load(cid)
        except Refused:
            return None
        fb = card.get("feedback")
        if not fb or fb["state"] != "held":
            return None
        addr = adopt(card, finder)
        if not addr:
            return "gone"
        if why:
            if fb.get("why") != why:
                card["feedback"] = {**fb, "why": why}
                save(card)
            return why
        mark = {"state": "sending", "pid": os.getpid(), "since": now_ms()}
        card["feedback"] = {**fb, **mark}
        save(card)
    sent = False
    try:
        sent = bool(chat.try_send(addr, compose(card, fb["text"])))
        why = None if sent else "dialog"  # it was free a moment ago: a dialog or a turn came between
    except OSError:
        why = "error"  # its queue folder: before anything is typed
    except chat.Fail as e:
        why = "error" if not_typed(str(e)) else "maybe"
    with lock():
        try:
            card = load(cid)
        except Refused:
            card = {}
        now = card.get("feedback") or {}
        if any(now.get(k) != v for k, v in mark.items()):  # so slow that it read as "maybe" and the user went on
            return "sent" if sent else None
        if sent:
            close(card, "sent")
            return "sent"
        card["feedback"] = {**card["feedback"], "pid": None} if why == "maybe" else {**fb, "why": why}
        save(card)
    return why


def send(cid, text):
    text = clean("the feedback", text, TEXT_MAX, True)
    with lock():
        card = not_in_flight(load(cid))
        card["feedback"] = {"text": text, "state": "held", "at": now_ms()}
        save(card)
    try:
        why = attempt(cid, Finder(live_rows()))
    except HcDown:
        why = "hc"
    if why == "sent":
        return {"ok": True, "state": "sent"}
    start_worker()
    return {"ok": True, "state": "maybe" if why == "maybe" else "held", "why": why}


def unhold(cid):
    with lock():
        card = not_in_flight(load(cid))
        text = (card.pop("feedback", None) or {}).get("text", "")
        if card.get("withdrawn"):
            card["withdrawn"] = now_ms()  # WITHDRAWN_FOR again: the panel has yet to keep the text as a draft
        save(card)
    return {"ok": True, "text": text}


def dismiss(cid):
    with lock():
        close(not_in_flight(load(cid)), "dismissed")
    return {"ok": True}


# ---------------------------------------------------------------- the worker

@contextlib.contextmanager
def worker_lock():
    os.makedirs(DIR, exist_ok=True)
    with open(os.path.join(DIR, "worker.lock"), "a") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            yield False
            return
        yield True


def start_worker():
    subprocess.Popen([sys.executable, os.path.realpath(__file__), "deliver"], stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


def waiting():
    held = [c for c in cards() if (c.get("feedback") or {}).get("state") == "held"]
    return sorted(held, key=lambda c: c["feedback"]["at"])


def deliver():
    """Send the held feedbacks, oldest first, until none is left whose Orchestrator is live. A feedback held just as the
    worker ends is picked up by the next look (`again`)."""
    again = True
    while again:
        with worker_lock() as mine:
            if not mine:
                return
            work()
        again = bool(waiting()) and reachable()


def reachable():
    try:
        finder = Finder(live_rows())
    except HcDown:
        return False
    return any(finder.find(c["orc"]) for c in waiting())


def work():
    started = answered = time.time()
    while True:
        held = waiting()
        if not held:
            return
        try:
            live = live_rows()
            answered = time.time()
        except HcDown:
            if time.time() - answered > HC_DOWN_FOR:
                return
            time.sleep(POLL)
            continue
        finder, results, stuck = Finder(live), [], set()
        for card in held:
            addr = card["orc"]["address"]
            if addr in stuck:  # one at a time to an Orchestrator, in order
                continue
            if (live.get(addr) or {}).get("status") == "blocked":
                why = "dialog"
            else:
                why = attempt(card["id"], finder)
            results.append(why)
            if why not in ("sent", None):
                stuck.add(addr)
        if all(why == "gone" for why in results):
            return
        if stuck:
            time.sleep(POLL if time.time() - started < SLOW_AFTER else POLL_SLOW)


# ---------------------------------------------------------------- the panel

def scan(keep=()):
    """Every open card for the panel, oldest first. hc silent: `gone` is None (unknown), never True."""
    try:
        finder = Finder(live_rows()).warm()
    except HcDown:
        finder = None
    items, held = [], False
    with lock():
        tidy(set(keep))
        for card in cards():
            addr = adopt(card, finder) if finder else None
            orc, fb = card["orc"], card.get("feedback")
            if fb and fb["state"] == "held" and addr:
                held = True
            items.append({"id": card["id"], "at": card["at"], "terminal": orc["address"], "space": orc.get("space"),
                          "where": orc.get("where") or "", "gone": None if not finder or (not addr and finder.silent) else not addr,
                          **{k: card.get(k) or "" for k in LIMITS}, "links": card.get("links") or [],
                          "withdrawn": bool(card.get("withdrawn")),
                          "feedback": {"text": fb["text"], "state": feedback_state(fb), "why": fb.get("why")} if fb else None})
    if held:
        with worker_lock() as free:
            pass
        if free:
            start_worker()
    return items


# ---------------------------------------------------------------- cli

def main(argv=None):
    p = argparse.ArgumentParser(prog="feedbacks.py")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("post")
    c.add_argument("--file")
    c.add_argument("--json", action="store_true")
    c = sub.add_parser("list")
    c.add_argument("--json", action="store_true")
    c = sub.add_parser("withdraw")
    c.add_argument("id")
    c = sub.add_parser("scan")
    c.add_argument("--keep", default="")
    for name in ("send", "unhold", "dismiss"):
        c = sub.add_parser(name)
        c.add_argument("--id", required=True)
        if name == "send":
            c.add_argument("--text", required=True)
    sub.add_parser("deliver")
    a = p.parse_args(argv)
    panel = a.cmd in ("send", "unhold", "dismiss")
    try:
        if a.cmd == "post":
            if a.file:
                with open(a.file, encoding="utf-8") as f:
                    data = json.load(f)
            else:
                data = json.load(sys.stdin)
            card, new = post(data)
            print(json.dumps({"id": card["id"], "new": new}) if a.json else
                  f"warning {card['id']} {'posted' if new else 'is open already'}: the user sees it in the Feedbacks panel")
        elif a.cmd == "list":
            live = live_rows()
            caller(live)
            finder = Finder(live).warm()
            with lock():
                mine = own_cards(finder)
            if a.json:
                print(json.dumps([{k: x[k] for k in ("id", "at", *LIMITS, "links")} for x in mine], ensure_ascii=False))
            else:
                print("\n".join(f"{x['id']}  {x['decision']}" for x in mine) or "no open warnings")
        elif a.cmd == "withdraw":
            withdraw(a.id)
            print(f"warning {a.id} taken back")
        elif a.cmd == "scan":
            print(json.dumps({"items": scan(k for k in a.keep.split(",") if k)}, ensure_ascii=False))
        elif a.cmd == "deliver":
            deliver()
        else:
            out = send(a.id, a.text) if a.cmd == "send" else (unhold if a.cmd == "unhold" else dismiss)(a.id)
            print(json.dumps(out, ensure_ascii=False))
        return 0
    except Refused as e:
        code, text = 3, f"refused: {e}"
    except HcDown as e:
        code, text = 1, str(e)
    except (OSError, ValueError) as e:
        code, text = 2, f"bad input: {e}"
    print(json.dumps({"ok": False, "error": text}, ensure_ascii=False) if panel else text)
    return code


if __name__ == "__main__":
    sys.exit(main())
