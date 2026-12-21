#!/usr/bin/env python3
"""Live agent sessions stopped by a usage limit or a lost connection, and the message that continues them
(RESUME LIMITED BUTTON: the sidebar header button left of search, mod herdr-chrome, runs `continue --json --notify`).

  limit-resume.py scan [--json]                       read-only: every live Claude or Codex terminal
                                                      whose last turn ended on a usage limit, or a
                                                      Claude terminal whose last turn a lost connection cut
  limit-resume.py continue [--dry-run] [--json] [--notify] [--terminal <t>]
                                                      send each confirmed one the continue message
                                                      (--notify: one macOS notification with the result)

A limit is read from the session file: Claude's transcript (an `apiError: usage_limit_reached` reply or Claude's own
`Usage limit reached` notice after the last prompt, with nothing after it but notices) and Codex's rollout (a
`task_complete` with `codex_error_info: usage_limit_exceeded` as the last turn). A lost connection is read from
Claude's transcript only (an API error reply `connection_failed` / `computer_slept` / `stream_idle_timeout`, or one
whose text matches session.CLAUDE_CUT, as the last word after the last prompt): such a turn gets the AGENT WATCHDOG's
continue message (session.CUT_CONTINUE), whatever the watchdog's hourly cap; a Codex
rollout records no connection error, so Codex cuts stay with the watchdog. The auto resume round of
bin/account-rotate.py calls detect / row_of without `cuts`: limits only. An agent whose session file is
unknown is read from the bottom of its screen: such a row is a guess, so `continue` never sends to it
(`skip: unconfirmed (screen)`; secure indications only). The reset time is shown, never waited
for: every confirmed limited session is continued when the command runs. A terminal that is
working or waiting on the user (blocked) is never sent anything; the caller ($HC_TERMINAL_ID) is left out.
A Claude session parked as a background job (`parkedJobId`, S.claude_job) reports no status to Herdr and goes on
under the job's session id: its transcript is the job's and its status the job's state, where a job blocked with
the limit text as its detail counts as limited, not as waiting on the user.
"""
import argparse
import concurrent.futures
import datetime
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import session as S  # noqa: E402

TAIL = 2 * 1024 * 1024
SCREEN_TAIL = 12
SENDABLE = ("idle", "done", "error")
JOB_CHECKS = 3  # seconds a parked job gets to show it took the message
MESSAGE = ("Your usage limit no longer blocks this session. Continue the work the limit stopped, from where it "
           "stopped, and run again any subagent or command it cut short. If that work was already finished, reply "
           "in one line and stop.")

KIND = re.compile(r"(?i)hit your ((?:[\w-]+ )?(?:usage )?limit)")
AUTO_AT = re.compile(r"(?i)continu(?:e|ing) automatically at (\d{1,2})(?::(\d{2}))?\s*([ap]m)")
TRY_AGAIN = re.compile(r"try again at ([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) (\d{1,2}):(\d{2}) ([AP]M)")
SCREEN_LIMIT = re.compile(r"(?i)hit your (?:[\w-]+ )?(?:usage )?limit|usage limit (?:reached|exceeded)")
CUT_ERRORS = {"connection_failed", "computer_slept", "stream_idle_timeout"}  # Claude's apiError of a lost connection
ERROR_CODE = re.compile(r"\(([A-Z][A-Z_]{3,})\)")


def tail_entries(path):
    """The JSON lines of a file's last TAIL bytes (a cut first line is dropped)."""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            f.seek(max(0, size - TAIL))
            data = f.read().decode("utf-8", "replace")
    except OSError:
        return []
    lines = data.splitlines()
    if size > TAIL and lines:
        lines = lines[1:]
    out = []
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict):
            out.append(d)
    return out


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(x.get("text") or "" for x in content if isinstance(x, dict) and x.get("type") == "text")
    return ""


def epoch(ts):
    try:
        return datetime.datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def clock_after(at, hour, minute, ampm):
    """The first local `h:mm am/pm` at or after epoch `at`."""
    h = int(hour) % 12 + (12 if ampm.lower() == "pm" else 0)
    base = datetime.datetime.fromtimestamp(at)
    t = base.replace(hour=h, minute=int(minute or 0), second=0, microsecond=0)
    if t.timestamp() < at:
        t += datetime.timedelta(days=1)
    return t.timestamp()


def claude_limit(path):
    """The limit that ended a Claude transcript, else None."""
    state = None
    for d in tail_entries(path):
        if d.get("isSidechain"):
            continue
        kind, msg = d.get("type"), d.get("message") or {}
        if kind == "user":
            if not d.get("isMeta") and S.prompt_text(msg.get("content")):
                state = None
        elif kind == "assistant":
            text = text_of(msg.get("content"))
            if d.get("apiError") == "usage_limit_reached" or (d.get("isApiErrorMessage") and KIND.search(text)):
                q = d.get("quotaLimits") or (d.get("apiErrorParams") or {}).get("rate_limit_info") or {}
                state = state or {"cause": "limit", "auto": None, "reset": None, "kind": "usage limit"}
                state["at"] = epoch(d.get("timestamp"))
                if isinstance(q.get("resetsAt"), (int, float)):
                    state["reset"] = q["resetsAt"]
                m = KIND.search(text)
                if m:
                    state["kind"] = m.group(1)
            elif not d.get("isApiErrorMessage"):
                state = None
        elif kind == "system":
            text = text_of(d.get("content"))
            if text.startswith("Usage limit reached"):
                at = epoch(d.get("timestamp"))
                state = state or {"cause": "limit", "reset": None, "kind": "usage limit"}
                state["at"] = state.get("at") or at
                state["auto"] = "auto" if re.search(r"(?i)continu(?:e|ing) automatically", text) else None
                m = AUTO_AT.search(text)
                if m and not state["reset"] and at:
                    state["reset"] = clock_after(at, *m.groups())
            elif text.startswith("Automatic continue stopped") and state:
                state["auto"] = "stopped"
    return state


def claude_cut(path):
    """The lost connection that cut a Claude transcript's last turn, else None."""
    state = None
    for d in tail_entries(path):
        if d.get("isSidechain"):
            continue
        kind, msg = d.get("type"), d.get("message") or {}
        if kind == "user":
            if not d.get("isMeta") and S.prompt_text(msg.get("content")):
                state = None
        elif kind == "assistant":
            text = text_of(msg.get("content"))
            state = None
            if d.get("isApiErrorMessage") and (d.get("apiError") in CUT_ERRORS or S.CLAUDE_CUT.search(text)):
                m = ERROR_CODE.search(text)
                state = {"cause": "connection", "kind": "lost connection" + (f" ({m.group(1)})" if m else ""),
                         "auto": None, "reset": None, "at": epoch(d.get("timestamp"))}
    return state


def claude_stop(path):
    """A usage limit or a lost connection that ended a Claude transcript, else None."""
    return claude_limit(path) or claude_cut(path)


def codex_reset(message):
    m = TRY_AGAIN.search(message or "")
    if not m:
        return None
    try:
        mon, day, year, h, mi, ap = m.groups()
        return datetime.datetime.strptime(f"{mon} {day} {year} {h}:{mi} {ap}", "%b %d %Y %I:%M %p").timestamp()
    except ValueError:
        return None


def codex_limit(path):
    """The limit that ended a Codex rollout's last turn, else None."""
    state = None
    for d in tail_entries(path):
        kind, p = d.get("type"), d.get("payload") or {}
        if kind == "turn_context":
            state = None
        elif kind == "response_item" and p.get("type") == "message" and p.get("role") == "user":
            state = None
        elif kind == "event_msg":
            pt = p.get("type")
            if pt in ("task_started", "user_message"):
                state = None
            elif pt == "task_complete":
                err = p.get("error") or {}
                state = None
                if err.get("codex_error_info") == "usage_limit_exceeded":
                    state = {"cause": "limit", "auto": None, "kind": "usage limit", "at": epoch(d.get("timestamp")),
                             "reset": codex_reset(err.get("message"))}
    return state


def screen_limit(screen):
    """A limit line in the last SCREEN_TAIL non-empty lines of a screen, else None."""
    lines = [S.ANSI.sub("", x).strip() for x in (screen or "").splitlines()]
    lines = [x for x in lines if x and not x.startswith("[hc]")][-SCREEN_TAIL:]
    for line in reversed(lines):
        if SCREEN_LIMIT.search(line):
            m = KIND.search(line)
            return {"cause": "limit", "auto": None, "kind": m.group(1) if m else "usage limit", "at": None,
                    "reset": None}
    return None


def harness(g):
    exe = S.exe_of(g)
    if not exe:
        return None
    app = (g.get("status") or {}).get("app") or ""
    for kind, app_name in (("claude", "claude-code"), ("codex", "codex")):
        if exe == kind or (app == app_name and exe not in S.SHELLS):
            return kind
    return None


def read_screen(addr):
    _, out, _ = S.sh([S.HC, "read", addr, "--lines", "0"], timeout=15)
    return out


def job_status(job):
    """The status of a Claude session parked as a background job (S.claude_job), which Herdr does not get: `limited`
    while the job is blocked on the usage limit, else blocked / working / done / idle."""
    word = job.get("state")
    if job.get("tempo") == "blocked" or word in ("blocked", "failed"):
        return "limited" if SCREEN_LIMIT.search(job.get("detail") or "") else "blocked"
    if word in ("working", "done"):
        return word
    return "idle"


def cached(path, read, cache):
    """read(path), or the state kept in `cache` ({path: [mtime, size, state]}) while the file is unchanged (the
    auto resume round of bin/account-rotate.py keeps it between rounds)."""
    if cache is None:
        return read(path)
    try:
        st = os.stat(path)
    except OSError:
        return read(path)
    hit = cache.get(path)
    if isinstance(hit, list) and len(hit) == 3 and hit[0] == st.st_mtime and hit[1] == st.st_size:
        return hit[2]
    state = read(path)
    cache[path] = [st.st_mtime, st.st_size, state]
    return state


def detect(g, cache=None, gate=None, cuts=False):
    """(harness, session id, limit state or None, source, parked job or None) of one terminal. `cache`: see cached().
    `gate(job)` (the auto resume round): False for a terminal that could not be sent the message anyway (working,
    blocked), which is then left before its session file is read; no screen fallback (a screen guess is never sent).
    `cuts` (the button): a Claude turn cut by a lost connection counts too."""
    kind = harness(g)
    if not kind:
        return None, None, None, None, None
    fg = g.get("foreground") or {}
    sid = None
    if kind == "claude":
        s = S.claude_session(fg, include_mode=False)
        sid = s.get("session")
        if gate and not gate(s.get("job")):
            return kind, sid, None, None, s.get("job")
        if s.get("transcript"):
            read = claude_stop if cuts else claude_limit
            return kind, sid, cached(s["transcript"], read, cache), "transcript", s.get("job")
    else:
        if gate and not gate(None):
            return kind, None, None, None, None
        sid = S.codex_session(fg, g.get("title"))
        path = S.codex_transcript(sid)
        if path:
            return kind, sid, cached(path, codex_limit, cache), "transcript", None
    if gate:
        return kind, sid, None, None, None
    return kind, sid, screen_limit(read_screen(g.get("address") or "")), "screen", None


def decide(status, source="transcript"):
    if status == "limited":  # a parked job blocked on the limit itself, not on the user
        return ("send", "") if source == "transcript" else ("skip", "unconfirmed (screen)")
    if status == "blocked":
        return "skip", "waiting on the user"
    if status == "working":
        return "skip", "already working"
    if source != "transcript":
        return "skip", "unconfirmed (screen)"
    if status in SENDABLE:
        return "send", ""
    return "skip", f"status {status or '?'}"


def row_of(g, cache=None, sendable_only=False, cuts=False):
    """The limit row of one terminal, or None. sendable_only: only a row that may be sent the message is worth its
    session file read (the auto resume round of bin/account-rotate.py runs every minute). cuts: see detect()."""
    def status_of(job):  # a parked session reports no status to Herdr: its job's state stands in
        return job_status(job) if job else (g.get("status") or {}).get("state")
    gate = (lambda job: decide(status_of(job))[0] == "send") if sendable_only else None
    kind, sid, state, source, job = detect(g, cache, gate, cuts)
    if not state:
        return None
    status = status_of(job)
    action, why = decide(status, source)
    return {"address": g.get("address"), "name": g.get("name"), "where": (g.get("labels") or {}).get("where") or "",
            "harness": kind, "session": sid, "status": status, "cause": state.get("cause"), "kind": state.get("kind"),
            "reset": state.get("reset"), "auto": state.get("auto"), "limit_at": state.get("at"), "source": source,
            "job": job["id"] if job else None, "action": action, "why": why}


def scan(only=None, cuts=False):
    """Rows of the limited live agent terminals (cuts: see detect()), or None when hc does not answer."""
    live = S.hc_live()
    if live is None:
        return None
    me = os.environ.get("HC_TERMINAL_ID")
    addrs = [t.get("address") for t in live if t.get("address") and t.get("address") != me]
    if only:
        addrs = [a for a in addrs if a in only or next((t.get("name") for t in live if t.get("address") == a), None) in only]

    unread = []

    def one(addr):
        try:
            g = S.hc_get(addr)
            if not g:
                unread.append(addr)
                return None
            return row_of(g, cuts=cuts) if g.get("state") == "live" else None
        except Exception:  # noqa: BLE001 - one unreadable terminal never stops the scan
            unread.append(addr)
            return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        rows = [r for r in pool.map(one, addrs) if r]
    if unread:
        print(f"⚠️ {len(unread)} terminal(s) not read: {' '.join(sorted(unread))}", file=sys.stderr)
    return sorted(rows, key=lambda r: (r["where"], r["address"] or ""))


def send(row):
    """Re-check the terminal, then send the continue message. Updates and returns the row."""
    cut = row.get("cause") == "connection"
    g = S.hc_get(row["address"])
    fresh = row_of(g, cuts=cut) if g and g.get("state") == "live" else None
    if not fresh:
        row.update(action="skip", why="no longer stopped")
        return row
    if fresh["action"] != "send":
        row.update(action="skip", why=fresh["why"], status=fresh["status"])
        return row
    code, err = S.send_submitted(row["address"], S.CUT_CONTINUE if fresh["cause"] == "connection" else MESSAGE)
    if code != 0:
        row.update(action="failed", why=(err or "hc send failed").strip()[:80])
        return row
    after = S.hc_get(row["address"]) or {}
    state = (after.get("status") or {}).get("state")
    if fresh.get("job"):
        # The job took the message once its state leaves the limit (its detail becomes the new prompt); after a lost
        # connection it was never on the limit, so only a working job counts.
        cut = fresh["cause"] == "connection"
        pid = (after.get("foreground") or {}).get("pid") or (g.get("foreground") or {}).get("pid")
        took = False
        for check in range(JOB_CHECKS):
            if check:
                time.sleep(1)
            job = S.claude_job(pid)
            took = (bool(job) and job.get("id") == fresh["job"]
                    and (job_status(job) == "working" if cut else job_status(job) != "limited"))
            if took:
                break
        row.update(action="continued" if took else "sent",
                   why="" if took else "job not working yet" if cut else "job still on the limit")
        return row
    row.update(action="continued" if state == "working" else "sent", why="" if state == "working" else f"status {state}")
    return row


def when(ts):
    if not ts:
        return "?"
    t = datetime.datetime.fromtimestamp(ts)
    return t.strftime("%H:%M") if t.date() == datetime.date.today() else t.strftime("%b %d %H:%M")


def summary(rows):
    """One line for the notification and the button tooltip."""
    if not rows:
        return "No session is stopped by a usage limit or a lost connection"
    parts = [f"{sum(r['action'] == 'continued' for r in rows)} resumed"]
    for label, test in (("sent, not working yet", lambda r: r["action"] == "sent"),
                        ("waiting on you", lambda r: r["why"] == "waiting on the user"),
                        ("already working", lambda r: r["why"] == "already working"),
                        ("unconfirmed", lambda r: r["why"].startswith("unconfirmed")),
                        ("failed", lambda r: r["action"] == "failed")):
        n = sum(1 for r in rows if test(r))
        if n:
            parts.append(f"{n} {label}")
    return " · ".join(parts)


EMOJI = {"send": "🟢", "continued": "🚀", "sent": "⚠️", "failed": "❌", "skip": "⏸️"}


def table(rows, dry=False):
    if not rows:
        return "✅ no live agent session is stopped by a usage limit or a lost connection"
    head = ["", "terminal", "where", "harness", "session", "stopped by", "resets", "from", "action"]
    body = []
    for r in rows:
        limit = r["kind"] + (f" ({r['auto']})" if r.get("auto") else "")
        action = {"send": "would send" if dry else "send"}.get(r["action"], r["action"])
        body.append([EMOJI.get(r["action"], "·"), f"{r['address']} {r['name'] or ''}".strip(), r["where"],
                     r["harness"], (r["session"] or "?")[:8], limit, when(r["reset"]), r["source"],
                     action + (f": {r['why']}" if r["why"] else "")])
    widths = [max(len(str(x[i])) for x in [head] + body) for i in range(len(head))]
    return "\n".join("  ".join(str(c).ljust(widths[i]) for i, c in enumerate(x)).rstrip() for x in [head] + body)


def main(argv):
    ap = argparse.ArgumentParser(prog="limit-resume.py")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("scan")
    p.add_argument("--json", action="store_true")
    p = sub.add_parser("continue")
    p.add_argument("--dry-run", action="store_true")
    p.add_argument("--json", action="store_true")
    p.add_argument("--notify", action="store_true")
    p.add_argument("--terminal", action="append", default=[])
    a = ap.parse_args(argv)
    notify = a.cmd == "continue" and a.notify and not a.dry_run
    rows = scan(set(getattr(a, "terminal", None) or []) or None, cuts=True)
    if rows is None:
        print("⚠️ hc does not answer: nothing scanned", file=sys.stderr)
        if notify:
            S.mac_notify("Resume stopped sessions", "hc does not answer: nothing scanned", group="herdr-resume")
        return 1
    dry = a.cmd == "scan" or a.dry_run
    if not dry:
        todo = [r for r in rows if r["action"] == "send"]
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(send, todo))
    if notify:
        S.mac_notify("Resume stopped sessions", summary(rows), group="herdr-resume")
    if a.json:
        print(json.dumps(rows, indent=2))
    else:
        print(table(rows, dry=dry))
    return 2 if any(r["action"] == "failed" for r in rows) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
