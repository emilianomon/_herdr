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
import glob
import json
import os
import re
import sys
import time

CALLER = os.environ.pop("HC_TERMINAL_ID", None)  # before session.py reads the env: a send carries no <hc from=...> wrapper
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import card_store as C  # noqa: E402
import integration  # noqa: E402
import owners  # noqa: E402
import session as S  # noqa: E402
from card_store import (HC_DOWN_FOR, LINE_MAX, POLL, POLL_SLOW, SENDING_FOR, SLOW_AFTER, HcDown, Refused, clean,  # noqa: E402
                        live_rows, now_ms)

DIR = os.path.join(S.SESSION_DIR, "feedbacks")
LIMITS = {"decision": 200, "why": 600, "undo": 600, "agent": 80}
REQUIRED = ("decision", "why", "undo")
OPEN_MAX = 20            # open cards of one Orchestrator
TEXT_MAX = 20_000        # the user's feedback
KEEP_CLOSED = 30 * 86400
WITHDRAWN_FOR = 60       # a card taken back stays this long before a scan tidies it (the user may be typing on it)
CARD_ID = re.compile(r"^f[0-9a-f]{6}$")


# ---------------------------------------------------------------- cards on disk

def lock():
    return C.lock(DIR)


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
    C.close(DIR, card, how)


def tidy(keep):
    """Under the lock: closed cards past KEEP_CLOSED, and cards taken back that hold no text of the user."""
    C.remove_old(DIR, os.path.join("closed", "*.json"), KEEP_CLOSED)
    C.remove_old(DIR, "*.feedback.md", KEEP_CLOSED)
    for card in cards():
        if card.get("withdrawn") and not card.get("feedback") and card["id"] not in keep \
                and now_ms() - card["withdrawn"] > WITHDRAWN_FOR * 1000:
            close(card, "withdrawn")


# ---------------------------------------------------------------- Orchestrators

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

def normalize(data):
    if not isinstance(data, dict):
        raise ValueError("a card is a JSON object")
    unknown = set(data) - set(LIMITS) - {"links"}
    if unknown:
        raise ValueError(f"unknown field: {', '.join(sorted(unknown))}")
    out = {k: clean(k, data.get(k), n, k in REQUIRED) for k, n in LIMITS.items()}
    out["decision"], out["agent"] = " ".join(out["decision"].split()), " ".join(out["agent"].split())
    out["links"] = C.clean_links(data.get("links"))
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
        card = {"id": C.new_id(DIR, "f"), "at": now_ms(), **fields, "orc": me}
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
    head = f"Feedback from the user on your warning {card['id']}"
    out, fits = C.quoted_line(head, card["decision"], text)
    if "\n" not in text and fits:
        return out
    path = os.path.join(DIR, f"{card['id']}.feedback.md")
    with open(path, "w", encoding="utf-8") as f:
        f.write(f"# Feedback from the user on warning {card['id']}\n\nDecision: {card['decision']}\n\n{text}\n")
    out, _ = C.quoted_line(head, card["decision"], path)
    return out if len(out) <= LINE_MAX else f"{head}: {path}"


def feedback_state(fb):
    """held | sending | maybe (its sender died while it typed: nobody knows whether the line arrived)."""
    if fb["state"] == "sending" and not C.sender_alive(fb, SENDING_FOR):
        return "maybe"
    return fb["state"]


def not_in_flight(card):
    if card.get("feedback") and feedback_state(card["feedback"]) == "sending":
        raise Refused("its feedback is being sent")
    return card


def load_orc(cid):
    try:
        return load(cid)["orc"]
    except Refused:
        return {}


def attempt(cid, finder):
    """One try for a held feedback: "sent", or why it still waits: gone | dialog | draft | working | error | maybe; None when
    the card holds none any more."""
    chat, why = C.review_chat(), None
    addr = finder.find(load_orc(cid))
    if addr:
        finder.session(addr)  # asked before the lock, as adopt needs it
        why = C.blocked_by(chat, addr)  # asked before the card is marked, so a long wait writes nothing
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
    try:
        line = compose(card, fb["text"])
    except OSError:
        why = "error"  # its text file: before anything is typed
    else:
        why = C.type_line(chat, addr, line)
    with lock():
        try:
            card = load(cid)
        except Refused:
            card = {}
        now = card.get("feedback") or {}
        if any(now.get(k) != v for k, v in mark.items()):  # so slow that it read as "maybe" and the user went on
            return "sent" if why == "sent" else None
        if why == "sent":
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

def worker_lock():
    return C.worker_lock(DIR)


def start_worker():
    C.start_worker(__file__)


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
