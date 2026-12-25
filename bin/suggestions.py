#!/usr/bin/env python3
"""OVERSEER SUGGESTIONS (herdr-dev skill, references/panels.md): the workflow suggestions of the permanent Orchestrator, one
card each in the Overseer panel (mod space-notes), and the user's answer to each one, sent back to it. An approved card
gets a new Orchestrator, which the permanent Orchestrator starts, never Herdr.

The permanent Orchestrator (hc name `herdr-overseer`) only:
  suggestions.py post [--file <json>] [--json]          add a card (JSON on stdin or in the file); a card with the same
                                                        title that is still in the panel is kept as it is
  suggestions.py list [--json]                          every card: open, approved, failed and started ones, and those
                                                        declined in the last KEEP_CLOSED, without text and links (never suggest
                                                        these again)
  suggestions.py update <id> [--file <json>] [--json]   change fields of an open card (only the ones given)
  suggestions.py withdraw <id>                          take an open or failed card back
  suggestions.py started <id> --terminal <address>      the new Orchestrator of an approved card runs there
  suggestions.py failed <id> --why <text>               it could not be started: the card shows why, with Retry
The panel (JSON on stdout):
  suggestions.py scan                                   the cards to show, and whether a later scan must look at an answer again
  suggestions.py edit --id <id> --text <text>           the user's own text: the card keeps it from now on
  suggestions.py approve --id <id> --rev <n>            refused when the card changed since the user saw revision n
  suggestions.py decline --id <id>
  suggestions.py retry --id <id>                        a failed start, or one not answered for STALE_FOR
  suggestions.py deliver                                the detached worker that sends the answers

The user's answer reaches the permanent Orchestrator as one typed line, `Herdr suggestion (the user clicked): APPROVED <id>
"<title>": start a new Orchestrator with <file>` or `... DECLINED <id> "<title>": do not suggest it again`. On APPROVED it
starts one new Orchestrator with that file, while `list` shows the card as approved, then runs `started` or `failed`.

A card: {"title", "text", "space", "links": [{"label", "url"}]} (LIMITS; title and text are required).
States: open -> approved -> started | failed; open | failed -> declined | withdrawn. approved = no Orchestrator yet.

ONE START PER CARD: approve changes an open card only; started takes one terminal, never a second one. The terminal of the
new Orchestrator carries the hc label herdr.suggestion=<id>: before a line goes out again, and in `list`, a live terminal with
it makes the card started, so an end of the permanent Orchestrator between the start and `started` starts no second one.
NO ANSWER IS LOST: an answer is on disk before it is sent and waits while the permanent Orchestrator is missing, in a dialog
or holds a draft; an approve goes out again when it is back in another terminal and the card has no Orchestrator. A
line may therefore arrive twice: the card's id and `list` decide, not the number of lines.

State: <HERDR_STATE>/.session/suggestions/<id>.json, changed only under the folder's lock; closed/ keeps the closed ones
and approved/<id>.md the final text of an approved one, both for KEEP_CLOSED.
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
from card_store import HcDown, Refused, live_rows, now_ms  # noqa: E402

DIR = os.path.join(S.SESSION_DIR, "suggestions")
LABEL = "herdr.suggestion"
LIMITS = {"title": 120, "text": 2000, "space": 80}
REQUIRED = ("title", "text")
ONE_LINE = ("title", "space")
WHY_MAX = 300
OPEN_MAX = 20
KEEP_CLOSED = 30 * 86400
STARTED_FOR = 86400      # a started card leaves the panel after this, or once its terminal ended
STALE_FOR = 600          # an approve nobody answered this long can be sent again by the user
MAYBE_MAX = 2            # sends that may have arrived before the answer counts as sent
CARD_ID = re.compile(r"^s[0-9a-f]{6}$")
STATES = ("open", "approved", "failed", "started", "declined")


# ---------------------------------------------------------------- cards on disk

def lock():
    return C.lock(DIR)


def card_path(cid, *sub):
    if not CARD_ID.match(cid or ""):
        raise Refused(f"no card {cid!r}")
    return os.path.join(DIR, *sub, f"{cid}.json")


def load(cid):
    card = S.read_json(card_path(cid))
    if not isinstance(card, dict):
        old = S.read_json(card_path(cid, "closed"))
        raise Refused(f"card {cid} is {old['closed']}" if isinstance(old, dict) and old.get("closed") else f"no card {cid}")
    return card


def save(card):
    S.write_json(card_path(card["id"]), card)


def close(card, how):
    C.close(DIR, card, how)


def valid(card):
    return isinstance(card, dict) and CARD_ID.match(str(card.get("id"))) and isinstance(card.get("at"), int) \
        and card.get("state") in STATES


def cards(*sub):
    found = [S.read_json(p) for p in glob.glob(os.path.join(DIR, *sub, "s*.json"))]
    return sorted((c for c in found if valid(c)), key=lambda c: (c["at"], c["id"]))


def text_path(cid):
    return os.path.join(DIR, "approved", f"{cid}.md")


def tidy():
    C.remove_old(DIR, os.path.join("closed", "*.json"), KEEP_CLOSED)
    C.remove_old(DIR, os.path.join("approved", "*.md"), KEEP_CLOSED)


# ---------------------------------------------------------------- the permanent Orchestrator

def overseer_of(live):
    """The address of the live permanent Orchestrator, or None."""
    return next((a for a, r in live.items() if r.get("name") == owners.OVERSEER and owners.is_orchestrator(r)), None)


def caller():
    """The live terminals, for a command of the permanent Orchestrator only."""
    if not integration.ORC_HOMES:
        raise Refused("no Orchestrator folder set (Settings (mods) > Orchestrator)")
    live = live_rows()
    if not CALLER or overseer_of(live) != CALLER:
        raise Refused("only the permanent Orchestrator has suggestions")
    return live


def running(live, cids):
    """{card id: address} of the live terminals that carry the label of one of these cards."""
    found = {}
    if not cids:
        return found
    for addr, row in live.items():
        if row.get("name") == owners.OVERSEER or not integration.in_orchestrator_home(row.get("cwd")):
            continue
        cid = ((S.hc_get(addr) or {}).get("labels") or {}).get(LABEL)
        if cid in cids:
            found.setdefault(cid, addr)
    return found


def pending_ids():
    return {c["id"] for c in cards() if c["state"] in ("approved", "failed")}


def mark_started(card, addr):
    card.pop("why", None)
    card.pop("answer", None)
    card.update(state="started", terminal=addr, state_at=now_ms())
    save(card)


def adopt(found):
    """Under the lock: the cards whose Orchestrator runs already."""
    for card in cards():
        if card["id"] in found and card["state"] in ("approved", "failed"):
            mark_started(card, found[card["id"]])


def fields_of(data, some=False):
    if not isinstance(data, dict):
        raise ValueError("a card is a JSON object")
    unknown = set(data) - set(LIMITS) - {"links"}
    if unknown:
        raise ValueError(f"unknown field: {', '.join(sorted(unknown))}")
    out = {k: C.clean(k, data.get(k), n, k in REQUIRED) for k, n in LIMITS.items() if k in data or not some}
    out.update({k: " ".join(out[k].split()) for k in ONE_LINE if k in out})
    if "links" in data or not some:
        out["links"] = C.clean_links(data.get("links"))
    if not out:
        raise ValueError("nothing to change")
    return out


def post(data):
    """(card, True when new)."""
    fields = fields_of(data)
    caller()
    with lock():
        there = [c for c in cards() if c["state"] != "declined"]
        same = next((c for c in there if c["title"].lower() == fields["title"].lower()), None)
        if same:
            return same, False
        if sum(c["state"] == "open" for c in there) >= OPEN_MAX:
            raise Refused(f"{OPEN_MAX} suggestions are open already: withdraw one first")
        at = now_ms()
        card = {"id": C.new_id(DIR, "s"), "at": at, "state": "open", "state_at": at, "rev": 1, "edited": False, **fields}
        save(card)
    return card, True


def update(cid, data):
    fields = fields_of(data, some=True)
    caller()
    with lock():
        card = load(cid)
        if card["state"] != "open":
            raise Refused(f"card {cid} is {card['state']}: only an open one changes")
        changed = {k: v for k, v in fields.items() if card.get(k) != v}
        if card["edited"] and ("title" in changed or "text" in changed):
            raise Refused(f"the user edited card {cid}: its title and text stay")
        if changed:
            card.update(changed, rev=card["rev"] + 1)
            save(card)
    return card


def withdraw(cid):
    caller()
    with lock():
        card = load(cid)
        if card["state"] not in ("open", "failed"):
            raise Refused(f"card {cid} is {card['state']}")
        if card["edited"]:
            raise Refused(f"the user edited card {cid}: only the user closes it")
        close(card, "withdrawn")


def started(cid, addr):
    live = caller()
    if addr not in live or addr == CALLER:
        raise Refused(f"{addr} is no live terminal of a new Orchestrator")
    with lock():
        card = load(cid)
        if card["state"] == "started":
            if card["terminal"] != addr:
                raise Refused(f"card {cid} has its Orchestrator already: {card['terminal']}")
            return
        if card["state"] not in ("approved", "failed"):
            raise Refused(f"card {cid} is {card['state']}: the user has not approved it")
        mark_started(card, addr)


def failed(cid, why):
    why = " ".join(C.clean("why", why, WHY_MAX, True).split())
    found = running(caller(), {cid})
    with lock():
        adopt(found)
        card = load(cid)
        if card["state"] == "started":
            raise Refused(f"card {cid} has its Orchestrator already: {card['terminal']}")
        if card["state"] not in ("approved", "failed"):
            raise Refused(f"card {cid} is {card['state']}: the user has not approved it")
        card.pop("answer", None)
        card.update(state="failed", why=why, state_at=now_ms())
        save(card)


def listed():
    found = running(caller(), pending_ids())
    with lock():
        adopt(found)
        tidy()
        found = cards() + [c for c in cards("closed") if c["closed"] == "declined"]
    return [{"id": c["id"], "state": c["state"], "at": c["at"], "state_at": c["state_at"], "title": c["title"],
             **({} if c["state"] == "declined" else {"text": c["text"], "links": c.get("links") or []}),
             "space": c.get("space") or "", "edited": c["edited"],
             "file": text_path(c["id"]) if c["state"] in ("approved", "failed", "started") else None,
             "terminal": c.get("terminal"), "why": c.get("why")} for c in found]


# ---------------------------------------------------------------- the user's answer

def write_text(card):
    """The final text of an approved card, for the first prompt or the handoff of its Orchestrator."""
    head = [f"# {card['title']}", "", f"Suggestion {card['id']}, approved by the user on {time.strftime('%Y-%m-%d %H:%M')}."]
    if card.get("space"):
        head.append(f"Space: {card['space']}")
    links = [f"- {link['label']}: {link['url']}" if link["label"] else f"- {link['url']}" for link in card.get("links") or []]
    body = "\n".join([*head, "", card["text"], *(["", "Links:", *links] if links else [])])
    path = text_path(card["id"])
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        f.write(body + "\n")
    os.replace(path + ".tmp", path)


def hold(card, what):
    card["answer"] = {"what": what, "state": "held", "at": now_ms()}


def edit(cid, text):
    text = C.clean("the text", text, LIMITS["text"], True)
    with lock():
        old = S.read_json(card_path(cid, "closed"))
        back = not os.path.exists(card_path(cid)) and isinstance(old, dict) and old.get("closed") == "withdrawn"
        card = {k: v for k, v in old.items() if k not in ("closed", "closed_at", "why")} if back else load(cid)
        if back:  # taken back while the user wrote: the user's text brings it back
            card.update(state="open", state_at=now_ms())
        elif card["state"] != "open":
            raise Refused(f"card {cid} is {card['state']}")
        if back or text != card["text"]:
            card.update(text=text, edited=True, rev=card["rev"] + 1)
            save(card)
        if back:
            os.remove(card_path(cid, "closed"))
    return {"ok": True, "rev": card["rev"]}


def approve(cid, rev):
    with lock():
        card = load(cid)
        if card["state"] in ("approved", "started"):
            return {"ok": True, "state": card["state"]}
        if card["state"] != "open":
            raise Refused(f"card {cid} is {card['state']}")
        if card["rev"] != rev:
            raise Refused("the suggestion changed: read it again")
        write_text(card)
        hold(card, "approve")
        card.update(state="approved", state_at=now_ms())
        save(card)
    start_worker()
    return {"ok": True, "state": "approved"}


def decline(cid):
    with lock():
        card = load(cid)
        if card["state"] not in ("open", "failed", "declined"):
            raise Refused(f"card {cid} is {card['state']}")
        if card["state"] != "declined":
            hold(card, "decline")
            card.update(state="declined", state_at=now_ms())
            save(card)
    start_worker()
    return {"ok": True, "state": "declined"}


def stale(card):
    a = card.get("answer") or {}
    return card["state"] == "approved" and a.get("state") == "sent" and now_ms() - a["sent_at"] > STALE_FOR * 1000


def retry(cid):
    with lock():
        card = load(cid)
        if card["state"] != "failed" and not stale(card):
            return {"ok": True, "state": card["state"]}
        write_text(card)
        hold(card, "approve")
        card.pop("why", None)
        card.update(state="approved", state_at=now_ms())
        save(card)
    start_worker()
    return {"ok": True, "state": "approved"}


# ---------------------------------------------------------------- the worker

def worker_lock():
    return C.worker_lock(DIR)


def start_worker():
    C.start_worker(__file__)


def waits(card):
    """Its answer is still to be sent: held, or its sender died while it typed (sent again: the id decides)."""
    a = card.get("answer") or {}
    return a.get("state") == "held" or (a.get("state") == "sending" and not C.sender_alive(a))


def waiting():
    return sorted((c for c in cards() if waits(c)), key=lambda c: c["answer"]["at"])


def compose(card):
    what, rest = ("APPROVED", f"start a new Orchestrator with {text_path(card['id'])}") \
        if card["answer"]["what"] == "approve" else ("DECLINED", "do not suggest it again")
    head = f"Herdr suggestion (the user clicked): {what} {card['id']}"
    line, _ = C.quoted_line(head, card["title"], rest)
    return line if len(line) <= C.LINE_MAX else f"{head}: {rest}"


def attempt(cid, addr, live):
    """One try for a waiting answer: "sent", or why it still waits: dialog | draft | working | error | maybe; None when the card
    holds none any more."""
    chat = C.review_chat()
    why = C.blocked_by(chat, addr)
    found = {} if why else running(live, {cid} & pending_ids())  # asked before the lock
    with lock():
        card = S.read_json(card_path(cid))
        if not valid(card) or not waits(card):
            return None
        if cid in found:
            mark_started(card, found[cid])
            return None
        answer = {k: v for k, v in card["answer"].items() if k not in ("pid", "since")}
        if why:
            if answer.get("why") != why or card["answer"]["state"] != "held":
                card["answer"] = {**answer, "state": "held", "why": why}
                save(card)
            return why
        mark = {"state": "sending", "pid": os.getpid(), "since": now_ms()}
        card["answer"] = {**answer, **mark}
        save(card)
    why = C.type_line(chat, addr, compose(card))
    with lock():
        card = S.read_json(card_path(cid))
        now = (card.get("answer") if valid(card) else None) or {}
        if any(now.get(k) != v for k, v in mark.items()):  # answered already, or the user went on
            return None
        maybe = answer.get("maybe", 0) + (why == "maybe")
        if why == "sent" or maybe >= MAYBE_MAX:
            if answer["what"] == "decline":
                close(card, "declined")
            else:
                card["answer"] = {"state": "sent", "to": addr, "sent_at": now_ms()}
                save(card)
            return "sent"
        card["answer"] = {**answer, "state": "held", "why": "error" if why == "maybe" else why, "maybe": maybe}
        save(card)
    return why


def deliver():
    """Send the waiting answers, oldest first, until none is left or the permanent Orchestrator is missing (its return
    starts a scan, which starts a worker). One held just as the worker ends is picked up by the next look (`again`)."""
    again = True
    while again:
        with worker_lock() as mine:
            if not mine:
                return
            work()
        try:
            again = bool(waiting()) and bool(overseer_of(live_rows()))
        except HcDown:
            return


def work():
    began = answered = time.time()
    while True:
        held = waiting()
        if not held:
            return
        try:
            live = live_rows()
            answered = time.time()
        except HcDown:
            if time.time() - answered > C.HC_DOWN_FOR:
                return
            time.sleep(C.POLL)
            continue
        addr = overseer_of(live)
        if not addr:
            return
        if attempt(held[0]["id"], addr, live) not in ("sent", None):
            time.sleep(C.POLL if time.time() - began < C.SLOW_AFTER else C.POLL_SLOW)


# ---------------------------------------------------------------- the panel

def scan():
    """The cards the panel shows, oldest first, and whether a later scan must look at an answer again. hc silent: nothing is closed."""
    try:
        live = live_rows()
    except HcDown:
        live = None
    addr = overseer_of(live) if live else None
    items = []
    with lock():
        tidy()
        for card in cards():
            state, answer = card["state"], card.get("answer") or {}
            if state == "started" and ((live is not None and card["terminal"] not in live)
                                       or now_ms() - card["state_at"] > STARTED_FOR * 1000):
                close(card, "started")
                continue
            if addr and state == "approved" and answer.get("state") == "sent" and answer["to"] != addr:
                hold(card, "approve")  # it came back in another terminal and may never have read the line
                save(card)
            if state != "declined":
                items.append(card)
        held = waiting()
        unsure = any(unsettled(c, addr) for c in cards())
    if held and addr:
        with worker_lock() as free:
            pass
        if free:
            start_worker()
    return {"items": [shown(c, live is None or bool(addr)) for c in items], "waiting": bool(held) or unsure}


def unsettled(card, addr):
    """An answer being typed (its sender may end), or sent to a terminal that is not the permanent Orchestrator's now."""
    a = card.get("answer") or {}
    return a.get("state") == "sending" or (a.get("state") == "sent" and a["to"] != addr)


def shown(card, there):
    a = card.get("answer")
    if a:
        why = a.get("why") if there else "gone"
        a = {"state": "held" if waits(card) else a["state"], "why": why if waits(card) else None, "sent_at": a.get("sent_at")}
    return {**{k: card.get(k) for k in ("id", "at", "state", "state_at", "rev", "title", "text", "edited", "terminal", "why")},
            "space": card.get("space") or "", "links": card.get("links") or [], "answer": a}


# ---------------------------------------------------------------- cli

def read_card(path):
    if not path:
        return json.load(sys.stdin)
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def main(argv=None):
    p = argparse.ArgumentParser(prog="suggestions.py")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("post", "update"):
        c = sub.add_parser(name)
        if name == "update":
            c.add_argument("id")
        c.add_argument("--file")
        c.add_argument("--json", action="store_true")
    sub.add_parser("list").add_argument("--json", action="store_true")
    sub.add_parser("withdraw").add_argument("id")
    c = sub.add_parser("started")
    c.add_argument("id")
    c.add_argument("--terminal", required=True)
    c = sub.add_parser("failed")
    c.add_argument("id")
    c.add_argument("--why", required=True)
    sub.add_parser("scan")
    for name in ("edit", "approve", "decline", "retry"):
        c = sub.add_parser(name)
        c.add_argument("--id", required=True)
        if name == "edit":
            c.add_argument("--text", required=True)
        if name == "approve":
            c.add_argument("--rev", type=int, required=True)
    sub.add_parser("deliver")
    a = p.parse_args(argv)
    panel = {"edit": lambda: edit(a.id, a.text), "approve": lambda: approve(a.id, a.rev),
             "decline": lambda: decline(a.id), "retry": lambda: retry(a.id), "scan": scan}
    try:
        if a.cmd in panel:
            print(json.dumps(panel[a.cmd](), ensure_ascii=False))
        elif a.cmd == "post":
            card, new = post(read_card(a.file))
            print(json.dumps({"id": card["id"], "new": new, "state": card["state"]}) if a.json else
                  f"suggestion {card['id']} {'posted' if new else 'is there already'} ({card['state']})")
        elif a.cmd == "update":
            card = update(a.id, read_card(a.file))
            print(json.dumps({"id": card["id"], "rev": card["rev"]}) if a.json else f"suggestion {a.id} updated")
        elif a.cmd == "list":
            items = listed()
            if a.json:
                print(json.dumps(items, ensure_ascii=False))
            else:
                print("\n".join(f"{x['id']}  {x['state']:<8}  {x['title']}" for x in items) or "no suggestions")
        elif a.cmd == "withdraw":
            withdraw(a.id)
            print(f"suggestion {a.id} taken back")
        elif a.cmd == "started":
            started(a.id, a.terminal)
            print(f"suggestion {a.id} started in {a.terminal}")
        elif a.cmd == "failed":
            failed(a.id, a.why)
            print(f"suggestion {a.id} shows the failed start; the user can retry it")
        else:
            deliver()
        return 0
    except Refused as e:
        code, text = 3, f"refused: {e}"
    except HcDown as e:
        code, text = 1, str(e)
    except (OSError, ValueError) as e:
        code, text = 2, f"bad input: {e}"
    print(json.dumps({"ok": False, "error": text}, ensure_ascii=False) if a.cmd in panel else text)
    return code


if __name__ == "__main__":
    sys.exit(main())
