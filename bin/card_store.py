"""What the cards of an Orchestrator have in common (herdr-dev skill, references/panels.md): bin/feedbacks.py (ORCHESTRATOR
FEEDBACKS) and bin/suggestions.py (OVERSEER SUGGESTIONS). One JSON file per card in a folder of the runtime state, changed
only under the folder's lock; the checks of a card's texts and links; one line typed into an Orchestrator; and the worker
that sends the waiting ones.

A caller takes HC_TERMINAL_ID out of the env before it imports this module (session.py reads the env): a line it sends
carries no <hc from=...> wrapper.
"""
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

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import session as S  # noqa: E402

LINE_MAX = 300
LINKS_MAX, LABEL_MAX, URL_MAX = 5, 80, 500
SENDING_FOR = 300        # a "sending" older than this has no live sender, whatever its pid says
POLL, POLL_SLOW, SLOW_AFTER = 5, 15, 600
HC_DOWN_FOR = 600        # a worker ends when hc stays silent this long; the next scan starts it again
# hc send refusals that come before anything is typed; any other failure may have typed the line.
NOT_TYPED = re.compile(r"nothing was typed|is blocked|is still starting")
NOT_TYPED_KINDS = ("not_found", "finished")
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


class Refused(Exception):
    pass


class HcDown(Exception):
    pass


def now_ms():
    return int(time.time() * 1000)


# ---------------------------------------------------------------- cards on disk

def lock(folder):
    return S.file_lock(os.path.join(folder, "lock"))


@contextlib.contextmanager
def worker_lock(folder):
    """True for the one worker of the folder, False while another one runs."""
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, "worker.lock"), "a") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            yield False
            return
        yield True


def start_worker(script):
    subprocess.Popen([sys.executable, os.path.realpath(script), "deliver"], stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


def new_id(folder, letter):
    while True:
        cid = f"{letter}{secrets.token_hex(3)}"
        if not any(os.path.exists(os.path.join(folder, sub, f"{cid}.json")) for sub in ("", "closed")):
            return cid


def close(folder, card, how):
    S.write_json(os.path.join(folder, "closed", f"{card['id']}.json"), {**card, "closed": how, "closed_at": now_ms()})
    os.remove(os.path.join(folder, f"{card['id']}.json"))


def remove_old(folder, pattern, keep_for):
    old = time.time() - keep_for
    for path in glob.glob(os.path.join(folder, pattern)):
        if S.mtime(path) < old:
            os.remove(path)


# ---------------------------------------------------------------- what a card holds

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


def clean_links(value):
    links, out = value or [], []
    if not isinstance(links, list) or len(links) > LINKS_MAX:
        raise ValueError(f"links is a list of at most {LINKS_MAX}")
    for link in links:
        link = {"url": link} if isinstance(link, str) else link
        if not isinstance(link, dict):
            raise ValueError("a link is {\"label\", \"url\"}")
        url = clean("link url", link.get("url"), URL_MAX, True)
        if not re.match(r"^https?://[^\s]+$", url):
            raise ValueError(f"a link url starts with http:// or https://: {url[:80]}")
        out.append({"label": " ".join(clean("link label", link.get("label"), LABEL_MAX).split()), "url": url})
    return out


def clean_fields(data, limits, required, one_line, some=False):
    if not isinstance(data, dict):
        raise ValueError("a card is a JSON object")
    unknown = set(data) - set(limits) - {"links"}
    if unknown:
        raise ValueError(f"unknown field: {', '.join(sorted(unknown))}")
    out = {k: clean(k, data.get(k), n, k in required) for k, n in limits.items() if k in data or not some}
    out.update({k: " ".join(out[k].split()) for k in one_line if k in out})
    if "links" in data or not some:
        out["links"] = clean_links(data.get("links"))
    if not out:
        raise ValueError("nothing to change")
    return out


def read_card(path):
    if not path:
        return json.load(sys.stdin)
    with open(path, encoding="utf-8") as f:
        return json.load(f)


# ---------------------------------------------------------------- one line to an Orchestrator

def live_rows():
    rows = S.hc_live()
    if rows is None:
        raise HcDown("hc does not answer")
    return {r["address"]: r for r in rows if r.get("address")}


def quoted_line(head, name, rest):
    """(`<head> "<name>": <rest>` with the name cut to LINE_MAX, whether enough of the name is left)."""
    room = LINE_MAX - len(f'{head} "": {rest}')
    cut = name if len(name) <= room else name[:max(0, room - 1)].rstrip() + "…"
    return f'{head} "{cut}": {rest}', room >= min(len(name), 40)


def sender_alive(mark, sending_for=SENDING_FOR):
    if now_ms() - mark.get("since", 0) > sending_for * 1000:
        return False
    try:
        os.kill(mark["pid"], 0)
    except (OSError, KeyError, TypeError):
        return False
    return True


@functools.lru_cache(maxsize=1)
def review_chat():
    spec = importlib.util.spec_from_file_location("review_chat", os.path.join(S.HERDR_DIR, "bin", "review-chat.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def blocked_by(chat, addr):
    """Why the Orchestrator cannot take a line now (what try_send checks): dialog | working | draft, else None."""
    g = S.hc_get(addr) or {}
    status, harness = (g.get("status") or {}).get("state"), S.harness_of_terminal(g)
    dialog = status == "blocked" or (status in ("idle", "done") and chat.dialog_open(addr))
    if chat.plan_for(status, harness, dialog) == "wait":
        return "dialog" if dialog else "working"
    return "draft" if harness and S.typed_draft(addr, harness) else None


def not_typed(error):
    """hc's own JSON error only: a timeout's text quotes the command, with the user's words in it."""
    try:
        e = json.loads(error)["error"]
        return e.get("kind") in NOT_TYPED_KINDS or bool(NOT_TYPED.search(f"{e.get('message')} {e.get('hint')}"))
    except (ValueError, KeyError, TypeError, AttributeError):
        return False


def type_line(chat, addr, line):
    """sent | dialog | error (nothing was typed) | maybe (nobody knows)."""
    try:
        return "sent" if chat.try_send(addr, line) else "dialog"  # it was free a moment ago: a dialog or a turn came between
    except OSError:
        return "error"  # its queue folder: before anything is typed
    except chat.Fail as e:
        return "error" if not_typed(str(e)) else "maybe"


def deliver(folder, waiting, step, reachable):
    """Send what `waiting()` lists, one worker per folder, until none is left or `step(held, live)` gives only "gone":
    nobody to send to. One held just as the worker ends is picked up by the next look (`again`)."""
    again = True
    while again:
        with worker_lock(folder) as mine:
            if not mine:
                return
            work(waiting, step)
        try:
            again = bool(waiting()) and reachable(live_rows())
        except HcDown:
            return


def work(waiting, step):
    began = answered = time.time()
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
        results = step(held, live)
        if all(why == "gone" for why in results):
            return
        if any(why not in ("sent", None) for why in results):
            time.sleep(POLL if time.time() - began < SLOW_AFTER else POLL_SLOW)
