#!/usr/bin/env python3
"""Subscription rotation: keeps the stored Claude or Codex subscription account whose weekly window ends first live,
another account of the SAME harness (never another provider) while that one is at a limit, and moves the running
agents along.

  account-rotate.py tick [--dry-run] [--spaced] [--json]  one round (t3-limits runs it with --spaced every 60 s while Herdr
                                                       is open: skipped when a round started < 55 s ago)
  account-rotate.py status [--json]              each provider's live account, last decision, pending moves
  account-rotate.py read [<provider>] [--json]   reads every account now (own probes), no decision, no switch
  account-rotate.py enable|disable <provider>    the "Auto rotate" switch (Settings > Subscriptions; default off)
  account-rotate.py resume-on|resume-off <provider>   the "Auto resume" switch (default off)
  account-rotate.py feature <provider> <feature> on|off   any ACCOUNT FEATURES switch (bin/features.py)
  account-rotate.py resume [<provider>] [--dry-run] [--json]   only the auto resume step, now (after a reset credit)
  account-rotate.py uninstall                    removes the legacy LaunchAgent (com.herdr.account-rotate)

Rules: AGENTS.md, SUBSCRIPTION ROTATION. Spec: herdr-dev skill, references/system.md, SUBSCRIPTION ROTATION.
- Gating windows: the 5h window, the weekly window, and the weekly window of each Claude model family models.json
  runs (Codex: primary / secondary). Monthly spend only marks extra usage.
- An account is free while every gating window is under LIMIT (99) in its last reading; a window past its reset time
  counts empty, so a cleared 5h window frees its account at once. An unread account (stale or failed read, pending
  login) is never picked.
- Each round makes the free account with the soonest weekly reset live, also while agents work: the live one at LIMIT
  moves to the next soonest, and once the earlier one's window clears it is live again. Resets within SAME_RESET
  count as equal: the live account stays, else the lowest weekly use. An account with no weekly reset time
  (no weekly window, or one that has not started) comes last.
  A deactivated account (Settings > Subscriptions) is never picked and not counted; Codex agents still on it are moved
  once.
  A manual switch (the card's Use) lasts until the next round. An unread live account is left only when its last
  reading's weekly reset is still ahead and a free account's comes sooner.
- After a switch the agents of that harness that ran before it move. Claude agents follow the live login by
  themselves (CLAUDE_MOVES "refresh"): the ones a limit stopped are told to continue; when the old account still rises
  after the switch settled (FOLLOW_SETTLE), the move escalates to a relaunch at FOLLOW_GRACE. Codex agents (and an escalated move): idle ones are
  resumed in place now, working ones when their turn ends, or stopped and resumed at once when the old account is not
  free; agents a limit stopped are resumed and told to continue.
- No free account and the live one at HARD with extra usage on: its working agents are stopped (never paid use).
- AUTO RESUME (each round, after the rotation): every live Claude / Codex session whose session file shows its last
  turn stopped on a usage limit (bin/limit-resume.py; never a working or blocked terminal, never a screen guess) is
  sent the continue message once its harness is free: the limit's own reset time passed, or a fresh reading of the
  live login, taken after the limit hit, is under HARD on every gating window. Once per limit; a terminal in a
  pending rotation move is the move's.
Reads: the t3-limits mod's snapshot (usage.json) when fresh, else its own probes (Claude `get_usage`, no model call;
Codex `codex app-server`).
"""
import concurrent.futures
import contextlib
import fcntl
import importlib.util
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import features as F  # noqa: E402  (bin/features.py: ACCOUNT FEATURES)
import session as S  # noqa: E402  (bin/session.py)

ROOT = Path(__file__).resolve().parent.parent
BIN = ROOT / "bin"
DATA = Path.home() / ".config/herdr-app/data/t3-limits"
SNAPSHOT = DATA / "usage.json"
OUT = DATA / "rotation"
STATE = OUT / "state.json"
CONFIG = OUT / "config.json"
LOG = OUT / "log.jsonl"
# The legacy LaunchAgent (removed, NO OS BACKGROUND JOBS): the Usage block (t3-limits) ticks while Herdr is open.
LABEL = "com.herdr.account-rotate"
PLIST = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")
MODELS = ROOT / "models.json"

LIMIT = 99.0                         # a gating window from here on: the account is not free
HOT_SHORT, HOT_LONG = 80.0, 65.0     # the live account is probed more often from here
HARD = 99.5                          # the account is out: a turn would be blocked or charge extra usage
MINUTE = 60_000
SAME_RESET = 10 * MINUTE             # weekly resets this close count as equal (the reported times move a little)
STALE = 15 * MINUTE                  # an older reading does not count
SNAP_FRESH = 6 * MINUTE              # the live account is probed when its reading is older
PARKED_GAP = 13 * MINUTE             # a parked account is probed when its reading is older (the mod's: every minute)
HOT_GAP = {"short": MINUTE, "long": 4 * MINUTE, "pending": 2 * MINUTE}   # probe gaps of a hot account
PENDING_MAX = 6 * 60 * MINUTE        # a move still pending after this is dropped
RELAUNCH_GAP = 10 * 60               # s between two relaunches of one terminal
SHORT_MINS = 24 * 60                 # a window this long or shorter is "short" (5h)
WEEK_MINS = 7 * 24 * 60              # a longer one (a monthly limit) gates but does not set the order
# How running Claude agents take a new login. Seen once: a session started on one account kept answering after
# the user's switch while that account sat at its 5h limit, and its prompt cache was read in full on the first turn
# after the switch (the accounts share one organization), so they follow the live slot by themselves: "refresh".
# "relaunch" resumes them in place like Codex. In refresh mode a move escalates to relaunch when, FOLLOW_GRACE
# after the switch, the old account rose FOLLOW_RISE points (or to 100, near the cap) or its extra usage rose since its
# first reading FOLLOW_SETTLE after the switch (turns running at the switch have ended up in that one); it ends
# FOLLOW_DONE after the switch.
CLAUDE_MOVES = "refresh"
FOLLOW_SETTLE = 2 * MINUTE
FOLLOW_GRACE = 8 * MINUTE
FOLLOW_RISE = 3.0
FOLLOW_DONE = 20 * MINUTE

PROVIDERS = {
    "claude": {"label": "Claude", "script": [str(BIN / "claude-account.py")]},
    "codex": {"label": "Codex", "script": [str(BIN / "agent-account.py"), "codex"]},
}
MOVED_MESSAGE = ("Your turn was stopped to move this session to another subscription account. "
                 "Continue exactly where you left off, and run again any subagent or command "
                 "that was cut short.")
ACCOUNT_MESSAGE = ("A message sent to you was not delivered: this session moved to another subscription account of the "
                   "same organization, and the move is approved now. Continue where you left off. If you were waiting "
                   "for an answer or a message, say so in one line and stop.")
CONTINUE = ("Continue the work the limit stopped, from where it stopped, and run again any subagent or command it cut "
            "short. If that work was already finished, reply in one line and stop.")
LIMIT_MESSAGE = ("This session now runs on another subscription account, so the usage limit no longer blocks it. "
                 f"{CONTINUE}")
FREE_MESSAGE = f"This session's subscription account is free again, so the usage limit no longer blocks it. {CONTINUE}"


def now_ms():
    return int(time.time() * 1000)


def read(path, default):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def write(path, value):
    S.write_json(str(path), value)


def log(entry):
    OUT.mkdir(parents=True, exist_ok=True)
    with LOG.open("a") as f:
        f.write(json.dumps({"at": now_ms(), **entry}, ensure_ascii=False) + "\n")


def env_for(extra=None):
    """A clean environment for the CLIs: no Claude session, no other login or home."""
    drop = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "AI_AGENT", "HC_TERMINAL_ID",
            "CODEX_THREAD_ID", "CODEX_HOME")
    env = {k: v for k, v in os.environ.items() if not k.startswith("CLAUDE") and k not in drop}
    path = env.get("PATH", "").split(":")
    for p in (str(Path.home() / ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"):
        if p not in path:
            path.append(p)
    env["PATH"] = ":".join(x for x in path if x)
    env.update(extra or {})
    return env


def run(args, timeout=30, env=None, stdin=None):
    try:
        p = subprocess.run([str(a) for a in args], input=stdin, capture_output=True, text=True, timeout=timeout,
                           env=env or env_for())
    except (subprocess.TimeoutExpired, FileNotFoundError, OSError) as e:
        return 1, "", str(e)
    return p.returncode, p.stdout, p.stderr


def iso_ms(s):
    if not isinstance(s, str) or not s:
        return None
    try:
        t = re.sub(r"([+-]\d{2})(\d{2})$", r"\1:\2", s.strip().replace("Z", "+00:00"))
        t = re.sub(r"\.(\d+)", lambda m: "." + (m.group(1) + "000000")[:6], t)  # Python 3.9 wants 6 digits
        d = datetime.fromisoformat(t)
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=timezone.utc)
    return int(d.timestamp() * 1000)


def num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and x == x and abs(x) != float("inf")


def win(wid, label, used, resets, mins):
    return {"id": wid, "label": label, "used": max(0.0, min(100.0, float(used))) if num(used) else 0.0,
            "resetsAt": resets if num(resets) else None, "mins": mins}


# ---------------------------------------------------------------- readers (the t3-limits mod's, in Python)

def claude_windows(r):
    """Claude's get_usage reply, as the mod's claudeWindows(). None: no subscription windows."""
    if not isinstance(r, dict) or not r.get("rate_limits_available") or not isinstance(r.get("rate_limits"), dict):
        return None
    rl, out = r["rate_limits"], []
    for wid, label, mins in (("five_hour", "5h", 300), ("seven_day", "Weekly", 10080)):
        w = rl.get(wid) or {}
        if num(w.get("utilization")):
            out.append(win(wid, label, w["utilization"], iso_ms(w.get("resets_at")), mins))
    for e in rl.get("model_scoped") if isinstance(rl.get("model_scoped"), list) else []:
        if not isinstance(e, dict) or not isinstance(e.get("display_name"), str) or not num(e.get("utilization")):
            continue
        wid = "seven_day_" + re.sub(r"[^a-z0-9]+", "_", e["display_name"].lower())
        out.append(win(wid, "Weekly · " + e["display_name"], e["utilization"], iso_ms(e.get("resets_at")), 10080))
    spend = claude_spend(rl)
    if spend is not None:
        out.append(win("monthly_spend", "Monthly spend", spend, None, None))
    return out


def claude_spend(rl):
    def ratio(used, limit):
        return used / limit * 100 if num(used) and num(limit) and used >= 0 and limit > 0 else None
    s = rl.get("spend") or {}
    used, limit = s.get("used") or {}, s.get("limit") or {}
    cur = (used.get("currency") or "").strip() if isinstance(used.get("currency"), str) else ""
    if s.get("enabled") is True and cur and cur == (limit.get("currency") or "").strip() \
            and used.get("exponent") == limit.get("exponent"):
        p = ratio(used.get("amount_minor"), limit.get("amount_minor"))
        if p is not None:
            return p
    x = rl.get("extra_usage") or {}
    if x.get("is_enabled") is not True:
        return None
    p = ratio(x.get("used_credits"), x.get("monthly_limit"))
    p = x.get("utilization") if p is None else p
    return p if num(p) and p >= 0 else None


CLAUDE_PROBE = ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                "--no-session-persistence", "--settings", '{"disableAllHooks":true}', "--strict-mcp-config",
                "--mcp-config", '{"mcpServers":{}}']
CLAUDE_INPUT = ('{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}\n'
                '{"type":"control_request","request_id":"usage","request":{"subtype":"get_usage","skip_behaviors":true}}\n')


class NoLimits(RuntimeError):
    """get_usage answered from Claude Code's snapshot and the snapshot was not usable: not a broken login, so no
    long backoff (the next probe after SNAP_FRESH tries again)."""


class Reading(list):
    """Windows read from Claude Code's own usage snapshot; `at`: when Claude Code fetched it (ms)."""
    at = None


CLAUDE_SNAPSHOT_AGE = 10 * MINUTE


def claude_snapshot_windows(cfg, now):
    """Claude Code's snapshot ({account: oauthAccount.accountUuid, cache: cachedUsageUtilization}) as a Reading,
    as the mod's claudeSnapshotWindows(): None when missing, older than 10 min or another account's. Its model
    limits are only in `limits` (kind weekly_scoped)."""
    c = (cfg or {}).get("cache") if isinstance(cfg, dict) else None
    u = c.get("utilization") if isinstance(c, dict) else None
    if not isinstance(u, dict) or not num(c.get("fetchedAtMs")) or now - c["fetchedAtMs"] > CLAUDE_SNAPSHOT_AGE \
            or c["fetchedAtMs"] > now + MINUTE:
        return None
    if not isinstance(cfg.get("account"), str) or not cfg["account"] or c.get("accountUuid") != cfg["account"]:
        return None
    scoped = [{"display_name": x["scope"]["model"]["display_name"], "utilization": x.get("percent"),
               "resets_at": x.get("resets_at")}
              for x in (u.get("limits") if isinstance(u.get("limits"), list) else [])
              if isinstance(x, dict) and x.get("kind") == "weekly_scoped"
              and isinstance(((x.get("scope") or {}).get("model") or {}).get("display_name"), str)]
    ws = claude_windows({"rate_limits_available": True, "rate_limits": {
        **u, "model_scoped": u["model_scoped"] if isinstance(u.get("model_scoped"), list) else scoped}})
    if not ws:
        return None
    out = Reading(ws)
    out.at = c["fetchedAtMs"]
    return out


def claude_config(folder=None):
    """The two keys of Claude Code's .claude.json the snapshot needs. The live home, as Claude Code (and
    claude-account.py): a non-empty legacy ~/.claude/.config.json wins over ~/.claude.json."""
    legacy = Path.home() / ".claude/.config.json"
    f = Path(folder) / ".claude.json" if folder else \
        legacy if legacy.is_file() and legacy.stat().st_size > 0 else Path.home() / ".claude.json"
    d = read(f, {})
    d = d if isinstance(d, dict) else {}
    return {"account": (d.get("oauthAccount") or {}).get("accountUuid"), "cache": d.get("cachedUsageUtilization")}


def probe_claude(folder=None):
    """The windows of the live account (folder None) or of a parked one in its own CLAUDE_CONFIG_DIR. While a Claude
    session keeps Claude Code's own usage snapshot fresh, get_usage answers from it with `rate_limits: null`:
    the snapshot is read instead (a Reading dated when it was fetched). It answers the same way after a 429, which
    Claude Code remembers for that login for 300 s. With no usable snapshot it raises, so the last reading stays."""
    extra = {"ENABLE_CLAUDEAI_MCP_SERVERS": "false", "CLAUDE_CODE_AUTO_CONNECT_IDE": "0",
             "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL": "1"}
    if folder:
        extra["CLAUDE_CONFIG_DIR"] = folder
    _, out, err = run(CLAUDE_PROBE, timeout=45, env=env_for(extra), stdin=CLAUDE_INPUT)
    for line in out.splitlines():
        if '"request_id":"usage"' not in line:
            continue
        d = (json.loads(line) or {}).get("response") or {}
        if d.get("subtype") != "success":
            raise RuntimeError(str(d.get("error") or "Claude did not answer"))
        r = d.get("response") or {}
        if r.get("rate_limits_available") is True and r.get("rate_limits") is None:
            got = claude_snapshot_windows(claude_config(folder), now_ms())
            if got is None:
                raise NoLimits("Claude answered without its limits")
            return got
        return claude_windows(r)
    raise RuntimeError((err or "Claude did not answer").strip()[:120])


def codex_windows(snap):
    """A Codex app-server snapshot, as the mod's codexWindows()."""
    if not isinstance(snap, dict) or (snap.get("limitId") and snap.get("limitId") != "codex"):
        return []
    monthly, out = snap.get("planType") in ("free", "go"), []
    for wid, w, fallback in (("primary", snap.get("primary"), 43200 if monthly else 300),
                             ("secondary", snap.get("secondary"), 10080)):
        if not isinstance(w, dict) or not num(w.get("usedPercent")):
            continue
        mins = w["windowDurationMins"] if num(w.get("windowDurationMins")) else fallback
        label = "Monthly" if mins >= 43200 else "Weekly" if mins >= 10080 else f"{round(mins / 60)}h"
        out.append(win(wid, label, w["usedPercent"], w["resetsAt"] * 1000 if num(w.get("resetsAt")) else None, mins))
    ind = snap.get("individualLimit")
    if isinstance(ind, dict) and num(ind.get("remainingPercent")):
        out.append(win("individual", "Monthly credit limit", 100 - ind["remainingPercent"],
                       ind["resetsAt"] * 1000 if num(ind.get("resetsAt")) else None, 43200))
    return out


CODEX_PROBE = "\n".join([
    "command -v codex >/dev/null 2>&1 || exit 127",
    'd=$(mktemp -d) || exit 1',
    'mkfifo "$d/in" || exit 1',
    'codex app-server <"$d/in" >"$d/out" 2>/dev/null &',
    "pid=$!",
    'stop() { kill "$pid" 2>/dev/null; rm -rf "$d"; }',
    "trap stop EXIT",
    "trap 'exit 1' TERM INT HUP",
    'exec 3>"$d/in"',
    "printf '%s\\n' "
    + "'{\"id\":1,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"t3-limits\",\"title\":\"t3-limits\","
      "\"version\":\"1.0.0\"}}}' '{\"method\":\"initialized\"}' '{\"id\":2,\"method\":\"account/rateLimits/read\"}' >&3",
    "i=0; while [ $i -lt 100 ] && ! grep -q '\"id\":2' \"$d/out\"; do sleep 0.1; i=$((i+1)); done",
    "grep '\"id\":2' \"$d/out\"",
])


def probe_codex(folder=None):
    _, out, _ = run(["sh", "-c", CODEX_PROBE], timeout=30, env=env_for({"CODEX_HOME": folder} if folder else None))
    line = next((x for x in out.splitlines() if '"id":2' in x), None)
    reply = json.loads(line) if line else {}
    if isinstance(reply.get("result"), dict):
        r = reply["result"]
        return codex_windows(((r.get("rateLimitsByLimitId") or {}).get("codex")) or r.get("rateLimits"))
    raise RuntimeError(str((reply.get("error") or {}).get("message") or "Codex did not report usage")[:120])


PROBES = {"claude": probe_claude, "codex": probe_codex}


# ---------------------------------------------------------------- accounts, readings

def accounts_of(provider):
    """(accounts, why): the account script's list; why is set when the provider cannot rotate."""
    _, out, err = run([sys.executable, *PROVIDERS[provider]["script"], "list"], timeout=60)
    try:
        d = json.loads(out)
    except ValueError:
        return [], (err or out or "no answer").strip()[:120]
    if not d.get("ok"):
        return [], str(d.get("error") or "list failed")[:120]
    if d.get("blocked"):
        return d.get("accounts") or [], str(d["blocked"])[:120]
    if d.get("unknownLive"):
        return d.get("accounts") or [], "live login not stored (Save it as an account)"
    return d.get("accounts") or [], None


def from_snapshot(provider, snap, accounts):
    """{account id: reading} from the mod's usage.json. Every reading names its account (the live key: the account
    live when it was read; one read before a switch has none and is left out by the mod). A live-key reading counts
    only for the account live now: the mod can tag a read made just after a switch with the account before it."""
    out, ids = {}, {a["id"] for a in accounts}
    live = next((a["id"] for a in accounts if a.get("live")), None)
    for key, r in ((snap or {}).get("readings") or {}).items():
        if not isinstance(r, dict) or not num(r.get("checkedAt")) or not isinstance(r.get("windows"), list):
            continue
        p, _, suffix = key.partition("@")
        aid = r.get("account")
        if p != provider or aid not in ids or (suffix and suffix != aid) or (not suffix and aid != live):
            continue
        out[aid] = {"windows": r["windows"], "checkedAt": r["checkedAt"]}
    return out


def merge(ps, readings):
    for aid, r in readings.items():
        old = ps.setdefault("readings", {}).get(aid)
        if not old or (old.get("checkedAt") or 0) < r["checkedAt"]:
            ps["readings"][aid] = {**(old or {}), **r, "error": None, "failures": 0}


def families():
    """Claude model families models.json runs (opus, sonnet, haiku)."""
    fams = set()
    for v in (read(MODELS, {}) or {}).values():
        m = re.match(r"claude-(opus|sonnet|haiku|fable)", str((v or {}).get("model") if isinstance(v, dict) else ""))
        if m:
            fams.add(m.group(1))
    return fams or {"opus", "sonnet", "haiku"}


def gating(provider, windows, fams):
    out = []
    for w in windows or []:
        if not isinstance(w, dict) or w.get("id") == "monthly_spend":
            continue
        wid = w.get("id") or ""
        if provider == "claude" and wid.startswith("seven_day_") and not any(wid.startswith("seven_day_" + f)
                                                                            for f in fams):
            continue
        out.append(w)
    return out


def is_short(w):
    return num(w.get("mins")) and w["mins"] <= SHORT_MINS


def used_now(w, now):
    return 0.0 if num(w.get("resetsAt")) and w["resetsAt"] <= now else float(w.get("used") or 0)


def reset_of(w, checked, now):
    """When a running window resets, else None: no time reported, passed, or not started (an unused Codex window
    reports the reading's time plus its whole length, so its time moves with every reading)."""
    at = w.get("resetsAt")
    if not num(at) or at <= now:
        return None
    if not w.get("used") and num(w.get("mins")) and at - checked >= (w["mins"] - 1) * MINUTE:
        return None
    return at


def weekly_reset(gate, checked, now):
    """The soonest reset of the running 7-day windows, else None."""
    weekly = [w for w in gate if not is_short(w) and num(w.get("mins")) and w["mins"] <= WEEK_MINS]
    return min(filter(None, (reset_of(w, checked, now) for w in weekly)), default=None)


def view(provider, a, ps, now, fams):
    """One account as decide() sees it. state: free, limit (a gating window at LIMIT or more) or None (unread: why; a
    reading too old still gives longReset)."""
    r = (ps.get("readings") or {}).get(a["id"]) or {}
    v = {"id": a["id"], "label": a.get("label") or a["id"], "live": bool(a.get("live")),
         "deactivated": bool(a.get("deactivated")), "state": None,
         "short": 0.0, "long": 0.0, "raw": 0.0, "shortReset": None, "longReset": None, "hard": False, "extra": False,
         "spend": 0.0,
         "checkedAt": r.get("checkedAt"), "why": None}
    windows = r.get("windows")
    if a.get("pending"):
        v["why"] = "sign-in pending"
    elif not num(r.get("checkedAt")) or not isinstance(windows, list):
        v["why"] = r.get("error") or "not read yet"
    elif now - r["checkedAt"] > STALE:
        v["why"] = "reading too old" + (f" ({r['error']})" if r.get("error") else "")
        v["longReset"] = weekly_reset(gating(provider, windows, fams), r["checkedAt"], now)
    if v["why"]:
        return v
    spend = next((w for w in windows if isinstance(w, dict) and w.get("id") == "monthly_spend"), None)
    v["extra"], v["spend"] = spend is not None, float((spend or {}).get("used") or 0)
    gate = gating(provider, windows, fams)
    if not gate:
        v["why"] = "no limits reported"
        return v
    short, long = [w for w in gate if is_short(w)], [w for w in gate if not is_short(w)]
    for key, ws in (("short", short), ("long", long)):
        v[key] = max((used_now(w, now) for w in ws), default=0.0)
    v["shortReset"] = min(filter(None, (reset_of(w, r["checkedAt"], now) for w in short)), default=None)
    v["longReset"] = weekly_reset(gate, r["checkedAt"], now)
    v["raw"] = max(v["short"], v["long"])
    v["hard"] = v["raw"] >= HARD
    v["state"] = "limit" if v["raw"] >= LIMIT else "free"
    return v


# ---------------------------------------------------------------- the decision

INF = float("inf")


def pct(x):
    return f"{round(x)}%"


def soonest(views):
    """The free account whose weekly window ends first, or None; never a deactivated one. Resets within SAME_RESET
    count as equal: the live account stays, else the lowest weekly use."""
    free = [v for v in views if v["state"] == "free" and not v["deactivated"]]
    if not free:
        return None
    first = min(v["longReset"] or INF for v in free)
    return min((v for v in free if (v["longReset"] or INF) <= first + SAME_RESET),
               key=lambda v: (not v["live"], v["long"], v["short"]))


def decide(views):
    """{action: stay | switch | wait | alert, to, reason, kind, stop}. views: view() of each stored account."""
    live = next((v for v in views if v["live"]), None)
    if live is None:
        return {"action": "wait", "reason": "no stored account is live"}
    best = soonest(views)
    if best is live:
        return {"action": "stay", "reason": "no free account's weekly window ends sooner"}
    if live["deactivated"] and best:
        return {"action": "switch", "to": best["id"], "kind": "deactivated", "reason": f"{live['label']} is deactivated"}
    if live["deactivated"] and live["state"] != "limit":
        return {"action": "wait", "reason": f"{live['label']} is deactivated, no free account"}
    if live["state"] is None and not (best and live["longReset"]
                                      and (best["longReset"] or INF) + SAME_RESET < live["longReset"]):
        return {"action": "wait", "reason": f"{live['label']}: {live['why']}"}
    if live["state"] != "limit":
        return {"action": "switch", "to": best["id"], "kind": "preferred",
                "reason": f"{best['label']}'s weekly window ends first"}
    out = f"{live['label']} " + (f"weekly {pct(live['long'])}" if live["long"] >= LIMIT else f"5h {pct(live['short'])}")
    if best:
        return {"action": "switch", "to": best["id"], "kind": "limit", "reason": out}
    stop = live["hard"] and live["extra"]
    return {"action": "alert", "stop": stop,
            "reason": f"{out}, no free account" + ("; extra usage would charge" if stop else "")}


# ---------------------------------------------------------------- agents

def harness_terminals(provider):
    """Live terminals running that harness: [(address, hc get record)], the caller left out. None: hc down."""
    live = S.hc_live()
    if live is None:
        return None
    me = os.environ.get("HC_TERMINAL_ID")
    gets = S.hc_records([t.get("address") for t in live if t.get("address") and t.get("address") != me])
    return [(a, g) for a, g in gets.items() if g and S.harness_of_terminal(g) == provider]


def agents_now(provider):
    """harness_terminals(), None also when it fails: a switch stands without its agents."""
    try:
        return harness_terminals(provider)
    except Exception:  # noqa: BLE001
        return None


_LIMITS = []


def limit_resume():
    """bin/limit-resume.py as a module (loaded once)."""
    if not _LIMITS:
        spec = importlib.util.spec_from_file_location("limit_resume", BIN / "limit-resume.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _LIMITS.append(mod)
    return _LIMITS[0]


def limited(g):
    """True when the terminal's agent stopped on a usage limit (bin/limit-resume.py)."""
    return bool(limit_resume().detect(g)[2])


def refused(addr):
    """True when the terminal's Claude refused its last message after an account move (session.py)."""
    code, screen, _ = S.sh([S.HC, "read", addr, "--lines", "0"], timeout=15)
    return code == 0 and S.claude_account_refused(screen)


def in_transfer(addr):
    s = S.read_json(os.path.join(S.SESSION_DIR, "transfer", f"{addr}.json")) or {}
    return s.get("step") not in (None, "done", "failed") and time.time() - (s.get("updated") or 0) < 1800


def moves(provider):
    return CLAUDE_MOVES if provider == "claude" else "relaunch"


def origins(provider, known, frm, urgent, terms):
    """{terminal: {on: the account its agent runs on, pid, urgent}} at a switch off frm (urgent: frm is at a limit).
    A relaunched harness's agent keeps the account it started on: one a move before did not get to (known), still the
    same process, is where it was."""
    out = {}
    for addr, g in terms:
        pid = (g.get("foreground") or {}).get("pid")
        old = (known or {}).get(addr) or {}
        same = pid and old.get("pid") == pid and moves(provider) == "relaunch"
        out[addr] = old if same else {"on": frm, "pid": pid, "urgent": urgent}
    return out


def record_use(provider, ps, was, live, limits, terms, off):
    """origins after a switch made outside this script (the card's Use) from was to live. The agents stay on was; one
    started since was last seen live (or at an unknown time) can be on either, so it counts as on live: at worst one
    relaunch, never left behind. When was is deactivated (off) it counts as on was, for the same reason."""
    seen, known = ps.get("lastLiveAt") or 0, dict(ps.get("origins") or {})
    for addr, g in terms:
        pid = (g.get("foreground") or {}).get("pid")
        if pid and (known.get(addr) or {}).get("pid") != pid and (off or 0 < S.proc_info(pid)[0] * 1000 < seen):
            known[addr] = {"on": was, "pid": pid, "urgent": was in limits}
    ps["origins"] = origins(provider, known, live, live in limits, terms)


def leave_deactivated(provider, ps, accounts, live, now):
    off = {a["id"] for a in accounts if a.get("deactivated") and not a.get("live")}
    on = {t: o for t, o in (ps.get("origins") or {}).items() if o.get("on") in off - set(ps.get("left") or [])}
    if on:
        terms = agents_now(provider)
        if terms is None:
            return
        pids = {t: (g.get("foreground") or {}).get("pid") for t, g in terms}
        stay = [t for t, o in on.items() if o.get("pid") and pids.get(t) == o["pid"]]
        if stay:
            pend = ps.get("pending")
            if not pend or now - pend.get("at", 0) > PENDING_MAX:
                pend = {"from": on[stay[0]]["on"], "terminals": [], "done": {}}
            ps["pending"] = {**pend, "to": live["id"], "at": now,
                             "terminals": [*pend["terminals"], *(t for t in stay if t not in pend["terminals"])],
                             "done": {t: how for t, how in pend["done"].items() if t not in stay}}
    ps["left"] = sorted(off)


def still_used(pend, old, now):
    """True when the old account rose after the switch settled: agents did not follow the new login."""
    if old["state"] is None or old["checkedAt"] < pend.get("at", 0) + FOLLOW_SETTLE:
        return False
    base = pend.setdefault("base", {"raw": old["raw"], "spend": old["spend"]})
    return now - pend.get("at", 0) >= FOLLOW_GRACE and (
        old["raw"] > base["raw"] and old["raw"] >= min(100.0, base["raw"] + FOLLOW_RISE) or old["spend"] > base["spend"])


def migrate(provider, ps, views, state, now, dry, persist=None):
    """Moves the agents that ran before the last switch. Returns report rows."""
    pend = ps.get("pending")
    if not pend:
        return []
    if now - pend.get("at", 0) > PENDING_MAX:
        ps.pop("pending", None)
        return [{"terminal": "-", "action": "dropped", "why": "move pending too long"}]
    terms = harness_terminals(provider)
    if terms is None:
        return [{"terminal": "-", "action": "wait", "why": "hc did not answer"}]
    by_id = {v["id"]: v for v in views}
    old = by_id.get(pend.get("from"))
    done, rows = pend.setdefault("done", {}), []
    mode = "relaunch" if pend.get("escalated") else moves(provider)
    if mode == "refresh" and old is not None and still_used(pend, old, now):
        pend["escalated"] = True
        mode = "relaunch"
        if not dry:
            log({"provider": provider, "action": "escalate", "from": pend.get("from"), "raw": old["raw"]})
    alive = {a for a, _ in terms}
    live = next((v for v in views if v.get("live")), None)
    for addr in [a for a in pend.get("terminals", []) if a not in done]:
        if addr not in alive:
            done[addr] = "gone"
            continue
        g = next(g for a, g in terms if a == addr)
        entry = ps.setdefault("origins", {}).setdefault(addr, {"on": pend.get("from")})
        origin = by_id.get(entry["on"])
        if origin and origin["state"]:
            entry["urgent"] = origin["state"] != "free"  # kept while the account cannot be read
        urgent = origin is None or entry.get("urgent", True)
        status = (g.get("status") or {}).get("state")
        # Its account is live again before it left: nothing to move. One a limit stopped is told to continue below, or
        # by auto resume when that is on (never by both).
        back = live and entry["on"] == live["id"] and moves(provider) == "relaunch"
        if back and (status == "working" or resume_enabled(provider) or not limited(g)):
            done[addr] = "there"
            continue
        if in_transfer(addr):
            rows.append({"terminal": addr, "action": "wait", "why": "in a transfer"})
            continue
        if status == "blocked":
            rows.append({"terminal": addr, "action": "wait", "why": "waiting on the user"})
            continue
        if back:
            why = ("its account is not free" if live["state"] != "free" else
                   "a draft is in its input box" if S.typed_draft(addr, provider) else "")
            if not why and not dry:
                if S.send_submitted(addr, FREE_MESSAGE)[0] == 0:
                    done[addr] = "continued"
                else:
                    why = "the message was not sent"
            rows.append({"terminal": addr, "action": "wait" if why else "would continue" if dry else "continued",
                         "why": why or "limit"})
            continue
        if provider == "claude" and status != "working" and refused(addr):
            # Claude Code dropped a message because the session started on the old account (ACCOUNT MOVES
            # PRE-APPROVED): approve the move again, then tell the agent; a dialog left is agent-notify.py's. With
            # the "Answer account-move dialogs" switch off (ACCOUNT FEATURES) the move stays the user's to approve.
            if not F.on("claude", "approveMoves", CONFIG):
                rows.append({"terminal": addr, "action": "wait", "why": "account moves off"})
                continue
            if not dry:
                run([sys.executable, *PROVIDERS[provider]["script"], "approve-moves"], timeout=30)
                S.send_submitted(addr, ACCOUNT_MESSAGE)
                done[addr] = "continued"
            rows.append({"terminal": addr, "action": "would continue" if dry else "continued", "why": "account"})
            continue
        stopped = limited(g) if status != "working" else False
        if mode != "relaunch":
            # The agents take the new login by themselves; only the ones a limit stopped are told to continue.
            if stopped:
                if not dry:
                    S.send_submitted(addr, LIMIT_MESSAGE)
                    done[addr] = "continued"
                rows.append({"terminal": addr, "action": "would continue" if dry else "continued", "why": "limit"})
            continue
        recent = [t for t in state.setdefault("relaunched", {}).get(addr, []) if time.time() - t < RELAUNCH_GAP]
        if recent:
            rows.append({"terminal": addr, "action": "wait", "why": "relaunched a moment ago"})
            continue
        if status == "working" and not urgent:
            rows.append({"terminal": addr, "action": "wait", "why": "turn running"})
            continue
        interrupt = status == "working"
        message = MOVED_MESSAGE if interrupt else LIMIT_MESSAGE if stopped else None
        if dry:
            rows.append({"terminal": addr, "action": "would " + ("stop and resume" if interrupt else "resume"),
                         "why": "limit" if stopped else ""})
            continue
        ok, note, stopped_now = S.relaunch(addr, message=message, interrupt=interrupt, urgent=urgent)
        if ok:
            done[addr] = "relaunched"
        elif note == S.NO_SHELL:
            # It cannot be resumed in place (the agent IS the terminal): it stays, the user resumes it when needed;
            # a turn still running on an account at its limit is stopped.
            done[addr] = "skipped"
            if interrupt:
                S.sh([S.HC, "interrupt", addr, "--timeout", "10"], timeout=20)
            notify(f"{PROVIDERS[provider]['label']}: an agent was not resumed",
                   f"{g.get('name') or addr} ({addr}) runs without a shell behind it"
                   f"{'; its turn was stopped' if interrupt else ''}: resume it by hand to move it",
                   group=f"herdr-rotation-{addr}")  # one per terminal: a shared group keeps only the last
            log({"provider": provider, "action": "relaunch-skipped", "terminal": addr, "why": note})
        elif stopped_now:
            # The agent process is gone and did not come back: the user resumes it (the note names the command).
            done[addr] = "failed"
            notify(f"{PROVIDERS[provider]['label']}: an agent did not resume", note)
            log({"provider": provider, "action": "relaunch-failed", "terminal": addr, "why": note})
        elif note not in S.HOLD_REASONS:
            done[addr] = "skipped"  # nothing to resume (no session yet, not an agent): it stays as it is
            log({"provider": provider, "action": "relaunch-skipped", "terminal": addr, "why": note})
        if stopped_now:
            state["relaunched"][addr] = recent + [time.time()]
        if persist:
            persist()
        rows.append({"terminal": addr, "action": "relaunched" if ok else "failed" if stopped_now else
                     "skipped" if done.get(addr) == "skipped" else "wait", "why": note})
    if all(a in done for a in pend.get("terminals", [])) or (mode == "refresh" and now - pend.get("at", 0) >= FOLLOW_DONE):
        ps.pop("pending", None)
    return rows


def stop_working(provider, dry):
    """Interrupts every working agent of the harness (the live account would charge extra usage)."""
    rows = []
    for addr, g in harness_terminals(provider) or []:
        if (g.get("status") or {}).get("state") != "working":
            continue
        if not dry:
            S.sh([S.HC, "interrupt", addr, "--timeout", "10"], timeout=20)
        rows.append({"terminal": addr, "action": "would stop" if dry else "stopped", "why": "extra usage"})
    return rows


def notify(title, message, group="herdr-rotation"):
    S.mac_notify(title, message, group=group)


# ---------------------------------------------------------------- one round

def enabled(provider):
    return F.on(provider, "enabled", CONFIG)  # ACCOUNT FEATURES: off until the user turns it on


def probe_targets(accounts, ps, now, hot):
    """Accounts to probe now: the live one when stale, parked ones when old, a hot one (hot: {id: gap}) once its
    reading is older than its gap; failures back off."""
    out = []
    for a in accounts:
        if a.get("pending") or (not a.get("live") and not a.get("readDir")):
            continue
        r = (ps.get("readings") or {}).get(a["id"]) or {}
        age = now - max(r.get("checkedAt") or 0, r.get("probedAt") or 0)
        if (r.get("nextAt") or 0) > now:
            continue
        if age > (SNAP_FRESH if a.get("live") else PARKED_GAP) or age >= hot.get(a["id"], INF):
            out.append(a)
    return out


def probe_all(provider, targets, ps):
    def one(a):
        try:
            return a, PROBES[provider](None if a.get("live") else a.get("readDir")), None
        except NoLimits as e:
            return a, NoLimits, str(e)[:120]
        except Exception as e:  # noqa: BLE001 (a probe failure only delays that account)
            return a, None, str(e)[:120]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(one, targets))
    for a, windows, err in results:
        r = ps.setdefault("readings", {}).setdefault(a["id"], {})
        if err is None:
            # A reading from Claude Code's snapshot counts from when it was fetched; one older than the reading
            # already held keeps that one.
            at = getattr(windows, "at", None) or now_ms()
            if not (r.get("windows") and (r.get("checkedAt") or 0) > at):
                r.update(windows=list(windows or []), checkedAt=at)
            # probedAt: the probe itself, so a snapshot fetched minutes ago is not probed again every round.
            r.update(error=None, failures=0, nextAt=0, probedAt=now_ms())
        elif windows is NoLimits:
            r.update(error=err, failures=0, nextAt=0, probedAt=now_ms())  # the last reading stays; probed again when due
        else:
            r["failures"] = (r.get("failures") or 0) + 1
            r["error"] = err
            r["nextAt"] = now_ms() + min(60 * MINUTE, 2 ** r["failures"] * MINUTE)


def stored_count(provider):
    """Accounts in the provider's store file (no subprocess); None when the file cannot be read."""
    d = read(DATA / "accounts" / provider / "accounts.json", None)
    accts = d.get("accounts") if isinstance(d, dict) else d if isinstance(d, list) else None
    return len(accts) if isinstance(accts, list) else None


def tick_provider(provider, state, snap, dry, force_read=False, persist=None):
    if not stored_count(provider):
        return None  # nothing stored: no list call each round
    ps = state.setdefault("providers", {}).setdefault(provider, {})
    for key in ("history", "hold"):  # kept by older versions
        ps.pop(key, None)
    seen = now_ms()
    accounts, blocked = accounts_of(provider)
    stored = [a for a in accounts if not a.get("pending")]
    if not accounts and blocked is None:
        return None  # nothing stored: this provider does not rotate here
    report = {"provider": provider, "enabled": enabled(provider), "rows": []}
    live = next((a for a in accounts if a.get("live")), None)
    # Also while idle: an account made live by hand, or Auto rotate just turned on, has a reading at once.
    merge(ps, from_snapshot(provider, snap, accounts))
    now, fams, was = now_ms(), families(), ps.get("lastLive")
    used = bool(live and was and was != live["id"] and moves(provider) == "relaunch")  # by hand: the card's Use
    limits = {a["id"] for a in accounts if view(provider, a, ps, now, fams)["state"] == "limit"} if used else set()
    was_off = any(a["id"] == was and a.get("deactivated") for a in accounts)
    if used and (terms := agents_now(provider)) is not None:
        record_use(provider, ps, was, live["id"], limits, terms, was_off)
        used = False
    if accounts and not used:  # else the next round sees the change again
        ps.update(lastLive=live["id"] if live else None, lastLiveAt=seen)
    few = len([a for a in stored if a.get("live") or not a.get("deactivated")]) < 2
    if accounts and ps.get("left"):
        ps["left"] = [a["id"] for a in accounts if a["id"] in ps["left"] and a.get("deactivated") and not a.get("live")]
    if not blocked and report["enabled"] and live and not used and moves(provider) == "relaunch":
        leave_deactivated(provider, ps, accounts, live, now)
    idle = {"action": "idle", "reason": blocked or ("off" if not report["enabled"] else
            "fewer than 2 accounts" if few else "no stored account is live")}
    if blocked or not report["enabled"] or live is None or few and not (len(stored) > 1 and ps.get("pending")):
        report["decision"] = idle
        ps["decision"] = {**idle, "at": now_ms()}
        return report
    # Hot: the live account near its limits (a 5h window every round, a weekly one every 4 min) and the accounts a move
    # is pending from (every 2 min; in Claude's refresh mode only once its reading counts, after FOLLOW_SETTLE).
    hot, pend = {}, ps.get("pending") or {}
    waiting = [t for t in pend.get("terminals", []) if t not in pend.get("done", {})]
    leaving = {pend.get("from"), *(o["on"] for t, o in (ps.get("origins") or {}).items() if t in waiting)}
    for a in accounts:
        v = view(provider, a, ps, now, fams)
        if a.get("live") and v["short"] >= HOT_SHORT:
            hot[a["id"]] = HOT_GAP["short"]
        elif a.get("live") and v["long"] >= HOT_LONG:
            hot[a["id"]] = HOT_GAP["long"]
        if a["id"] in leaving and (pend.get("escalated") or moves(provider) == "relaunch"
                                            or now - pend.get("at", 0) >= FOLLOW_SETTLE):
            hot[a["id"]] = min(hot.get(a["id"], INF), HOT_GAP["pending"])
    targets = accounts if force_read else probe_targets(accounts, ps, now, hot)
    if targets:
        before = json.loads(json.dumps((ps.get("readings") or {}).get(live["id"])))
        probe_all(provider, [a for a in targets if not a.get("pending") and (a.get("live") or a.get("readDir"))], ps)
        if any(a.get("live") for a in targets):
            # The live login is read in the CLI's own home: a switch made meanwhile (the card's Use) would put
            # another account's numbers on this one.
            again, _ = accounts_of(provider)
            if next((a["id"] for a in again if a.get("live")), None) != live["id"]:
                ps["readings"][live["id"]] = before or {}
                report["decision"] = {"action": "wait", "reason": "the live account changed during the read"}
                ps["decision"] = {**report["decision"], "at": now_ms()}
                return report
    now = now_ms()
    views = [view(provider, a, ps, now, fams) for a in accounts]
    report["accounts"] = views
    d = idle if few else decide(views)
    report["decision"] = d
    if d["action"] == "switch":
        target = next(v for v in views if v["id"] == d["to"])
        frm = next(v for v in views if v["live"])
        if not dry:
            if persist:
                persist()  # a round cut off after the switch keeps the readings it was decided on
            _, out, err = run([sys.executable, *PROVIDERS[provider]["script"], "switch", d["to"]], timeout=120)
            try:
                res = json.loads(out)
            except ValueError:
                res = {"ok": False, "error": (err or out).strip()[:120]}
            if not res.get("ok") or res.get("switched") is not True:
                d.update(action="wait", reason=f"switch failed: {res.get('error') or 'no switch'}")
            else:
                ps["lastSwitch"] = {"from": frm["id"], "to": target["id"], "at": now_ms(), "kind": d["kind"],
                                    "reason": d["reason"]}
                terms = agents_now(provider) or []
                if used:  # hc did not answer above
                    record_use(provider, ps, was, frm["id"], limits, terms, was_off)
                ps.update(lastLive=target["id"], lastLiveAt=now_ms())
                ps["origins"] = origins(provider, ps.get("origins"), frm["id"], frm["state"] == "limit", terms)
                ps["pending"] = {"from": frm["id"], "to": target["id"], "at": now_ms(), "done": {},
                                 "terminals": list(ps["origins"])}
                ps["left"] = sorted(v["id"] for v in views if v["deactivated"])
                for v in views:
                    v["live"] = v["id"] == target["id"]
                label = PROVIDERS[provider]["label"]
                notify(f"{label}: {frm['label']} → {target['label']}", d["reason"])
                log({"provider": provider, "action": "switch", "from": frm["id"], "to": target["id"],
                     "kind": d["kind"], "reason": d["reason"]})
                if persist:
                    persist()
    elif d["action"] == "alert":
        # Once per situation (live account, a stop), not per changing percent.
        live_v = next((v for v in views if v["live"]), {})
        key = f"{live_v.get('id')}:{bool(d.get('stop'))}"
        if ps.get("alert") != key and not dry:
            notify(f"{PROVIDERS[provider]['label']}: no account to rotate to", d["reason"])
            log({"provider": provider, "action": "alert", "reason": d["reason"]})
            ps["alert"] = key
        if d.get("stop"):
            report["rows"] += stop_working(provider, dry)
    if d["action"] != "alert" and not dry:
        ps.pop("alert", None)
    report["rows"] += migrate(provider, ps, views, state, now_ms(), dry, persist)
    ps["decision"] = {**{k: v for k, v in d.items() if k != "stop"}, "at": now_ms()}
    return report


# ---------------------------------------------------------------- auto resume (AGENTS.md AUTO RESUME)

RESUME_GRACE = 60            # s after a limit's own reset time before it counts as passed
RESUME_FRESH = 5 * MINUTE    # a live reading at most this old frees a harness; an older one is probed again
RESUME_AGAIN = 5 * 60        # s: a terminal gets at most one continue message in this time
RESUME_KEEP = 24 * 3600      # s a sent mark is kept
RESUME_SHOWN = 60 * MINUTE   # the card shows the last auto resume this long
RESUME_BOUNCE = 120          # s: a limit this soon after the continue message means the session's own account is out


def resume_enabled(provider):
    return F.on(provider, "resume", CONFIG)  # ACCOUNT FEATURES: off until the user turns it on


class Kept(dict):
    """A transcript cache that keeps only the paths looked up this round: misses fall back to last round's cache."""

    def __init__(self, old):
        super().__init__()
        self.old = old if isinstance(old, dict) else {}

    def get(self, key, default=None):
        if key not in self and key in self.old:
            self[key] = self.old[key]
        return super().get(key, default)


def resume_candidates(cache, providers):
    """{provider: [limit-resume row]} of the live sessions a usage limit stopped that may be sent the continue message
    (transcript-confirmed, idle / done / error or a parked job on the limit). None: hc did not answer."""
    live = S.hc_live()
    if live is None:
        return None
    me = os.environ.get("HC_TERMINAL_ID")
    L = limit_resume()
    # Every terminal is read: hc ls's `agent` can name the shell an agent was started from.
    addrs = [t["address"] for t in live if t.get("address") and t["address"] != me]
    [found] = S.hc_ask(addrs, "terminal.get")

    def one(addr):
        try:
            g = found.get(addr) or S.hc_get(addr)
            if not g or g.get("state") != "live" or S.harness_of_terminal(g) not in providers:
                return None
            return L.row_of(g, cache, sendable_only=True)
        except Exception:  # noqa: BLE001 (one unreadable terminal never stops the round)
            return None
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        rows = [r for r in pool.map(one, addrs) if r and r["action"] == "send"]
    out = {}
    for r in rows:
        out.setdefault(r["harness"], []).append(r)
    return out


def live_list(provider):
    """(accounts, live login key) from the account script; ([], None) when it does not answer."""
    _, out, _ = run([sys.executable, *PROVIDERS[provider]["script"], "list"], timeout=60)
    try:
        d = json.loads(out)
    except ValueError:
        return [], None
    return (d.get("accounts") or [], d.get("liveKey")) if d.get("ok") else ([], None)


def live_reading(provider, ps, snap, accounts, login, since=None):
    """The newest reading of the login live now: the rotation's readings of a stored live account, the Usage block's
    snapshot of the live key when it names that login (`login`), or this step's own probe."""
    live = next((a for a in accounts if a.get("live")), None)
    found = []
    if live:
        found.append((ps.get("readings") or {}).get(live["id"]))
        found.append(from_snapshot(provider, snap, accounts).get(live["id"]))
    r = ((snap or {}).get("readings") or {}).get(provider)
    if login and isinstance(r, dict) and r.get("login") == login:
        found.append(r)
    probe = (ps.get("resumeProbe") or {})
    if login and probe.get("login") == login:
        found.append(probe)
    ok = [x for x in found if isinstance(x, dict) and num(x.get("checkedAt")) and isinstance(x.get("windows"), list)
          and (not since or x["checkedAt"] >= since)]
    return max(ok, key=lambda x: x["checkedAt"]) if ok else None


def free_reason(provider, row, reading, now, fams):
    """Why the harness can take the limited session again, else None."""
    reset, at = row.get("reset"), row.get("limit_at")
    if num(reset) and now >= (reset + RESUME_GRACE) * 1000 and row.get("auto") != "auto":
        return "its limit reset"  # a Claude session set to continue automatically does it itself at that time
    if reading and now - reading["checkedAt"] <= RESUME_FRESH and (not num(at) or reading["checkedAt"] >= at * 1000):
        gate = gating(provider, reading["windows"], fams)
        if gate and all(used_now(w, now) < HARD for w in gate):
            return "the account is free"
    return None


def resume_round(state, snap, dry, only=None, since=None):
    """Continues the limited sessions of each harness with Auto resume on, once it is free. Returns report rows."""
    providers = [p for p in PROVIDERS if (not only or p == only) and resume_enabled(p)]
    res = state.setdefault("resume", {})
    if not providers:
        res.pop("cache", None)
        return []
    cache = Kept(res.get("cache"))
    found = resume_candidates(cache, set(providers))
    if found is None:
        return [{"terminal": "-", "action": "wait", "why": "hc did not answer"}]
    res["cache"] = dict(cache)
    sent = {a: m for a, m in (res.get("sent") or {}).items() if time.time() - (m.get("at") or 0) < RESUME_KEEP}
    res["sent"] = sent
    fams, rows, now = families(), [], now_ms()
    for p in providers:
        info = res.setdefault("providers", {}).setdefault(p, {})
        info.update(waiting=0, nextReset=None)
        todo = found.get(p) or []
        if not todo:
            continue
        ps = state.setdefault("providers", {}).setdefault(p, {})
        pend = ps.get("pending") or {}
        moving = {a for a in pend.get("terminals", []) if a not in (pend.get("done") or {})}
        accounts, login = live_list(p)
        home = next((a["id"] for a in accounts if a.get("live")), None)
        reading = live_reading(p, ps, snap, accounts, login, since)
        last = ps.get("resumeProbedAt") or 0  # a probe from before a reset (`since`) never holds back a new one
        if login and (not reading or now - reading["checkedAt"] > RESUME_FRESH) \
                and (now - last > RESUME_FRESH or (since and last < since)):
            ps["resumeProbedAt"] = now_ms()  # every attempt: a failing probe is not repeated every round
            try:
                ws = PROBES[p](None)
                if live_list(p)[1] == login:  # a switch during the read would put another login's numbers here
                    # checkedAt: when the numbers were fetched (a snapshot's own time); probedAt: this probe.
                    ps["resumeProbe"] = {"login": login, "windows": list(ws or []),
                                         "checkedAt": getattr(ws, "at", None) or now_ms()}
            except Exception as e:  # noqa: BLE001 (no reading: only the reset times can free a session)
                rows.append({"terminal": "-", "action": "wait", "why": f"{p} not read: {e}"[:120]})
            reading = live_reading(p, ps, snap, accounts, login, since)
        done, ready = [], []
        for row in todo:
            addr, mark = row["address"], sent.get(row["address"]) or {}
            if addr in moving:
                rows.append({"terminal": addr, "action": "wait", "why": "rotation move pending"})
                continue
            if mark.get("limitAt") == row.get("limit_at") and mark.get("session") == row.get("session"):
                continue  # this limit was sent the message already
            if time.time() - (mark.get("at") or 0) < RESUME_AGAIN:
                rows.append({"terminal": addr, "action": "wait", "why": "sent a moment ago"})
                continue
            # Limited again at once after the last message (within RESUME_BOUNCE): the session runs on another account
            # than the live one (a Codex session keeps the account it started on), so only its own reset time frees
            # it. A reset used after that message (since) frees it again, and so does a rotation switch after it back to
            # the account the session runs on (origins, relaunch harness).
            sent_at = mark.get("sentAt", mark.get("at"))
            again = (num(row.get("limit_at")) and num(sent_at) and 0 <= row["limit_at"] - sent_at <= RESUME_BOUNCE
                     and not (since and sent_at * 1000 < since)
                     and not (moves(p) == "relaunch" and home
                              and ((ps.get("origins") or {}).get(addr) or {}).get("on") == home
                              and sent_at * 1000 < ((ps.get("lastSwitch") or {}).get("at") or 0)))
            why = free_reason(p, row, None if again else reading, now_ms(), fams)
            if not why:
                info["waiting"] += 1
                if num(row.get("reset")):
                    info["nextReset"] = min(info["nextReset"] or INF, row["reset"] * 1000)
                rows.append({"terminal": addr, "action": "wait", "why": "no free account"})
                continue
            if dry:
                rows.append({"terminal": addr, "action": "would resume", "why": why})
                continue
            ready.append((row, why))

        def send(item):
            item[0]["sentAt"] = time.time()  # before the send: it can wait about 10 s for its agent
            try:
                return limit_resume().send(dict(item[0]))
            except Exception as e:  # noqa: BLE001 (one terminal never stops the others)
                return {"action": "failed", "why": str(e)[:120]}
        # Every session of an account that hit its limit is freed in the same round: the sends (each waits up to
        # about 10 s for its agent to start) run side by side, so the round keeps the lock for a short time.
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(send, ready))
        for (row, why), out in zip(ready, results):
            addr = row["address"]
            if out["action"] in ("continued", "sent"):
                sent[addr] = {"at": time.time(), "sentAt": row.get("sentAt"), "limitAt": row.get("limit_at"),
                              "session": row.get("session")}
                done.append(row.get("name") or addr)
            elif out["action"] == "failed":
                sent[addr] = {"at": time.time()}
            rows.append({"terminal": addr, "action": "resumed" if out["action"] in ("continued", "sent") else
                         out["action"], "why": out.get("why") or why})
        if done:
            info["last"] = {"at": now_ms(), "count": len(done), "names": done}
            notify(f"Auto resume · {PROVIDERS[p]['label']}", f"{len(done)} resumed: {', '.join(done)}",
                   group="herdr-resume")
            log({"provider": p, "action": "resume", "terminals": done})
    return rows


@contextlib.contextmanager
def locked():
    OUT.mkdir(parents=True, exist_ok=True)
    with (OUT / "lock").open("a") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


SPACING_MS = 55000  # tick --spaced: one round per minute across the mod copies that run it (NO OS BACKGROUND JOBS)


def resume_now(provider, dry=False, wait=90, since=None):
    """Only the auto resume step of one harness (after a reset credit was used): waits for a running round."""
    end = time.time() + wait
    while True:
        try:
            lock = locked()
            lock.__enter__()
            break
        except BlockingIOError:
            if time.time() > end:
                return {"skipped": "another round is running"}
            time.sleep(1)
    try:
        state = read(STATE, {})
        rows = resume_round(state, read(SNAPSHOT, {}), dry, provider, since)
        if not dry:
            write(STATE, state)
        return {"providers": [{"provider": "resume", "decision": {"action": "resume", "reason": "auto resume"},
                               "rows": rows}]}
    finally:
        lock.__exit__(None, None, None)


def tick(dry=False, only=None, force_read=False, save=False, spaced=False):
    """One round. save (with dry: `read`): only the readings are kept.
    spaced: skip when a round started less than SPACING_MS ago (rotation/started; a stamp ahead of the clock is ignored)."""
    if os.path.exists(S.FROZEN):
        return {"skipped": "session frozen (shutdown)"}
    try:
        lock = locked()
        lock.__enter__()
    except BlockingIOError:
        return {"skipped": "another round is running"}
    try:
        if spaced and not dry:
            started = OUT / "started"
            try:
                last = int(started.read_text().strip() or 0)
            except (OSError, ValueError):
                last = 0
            if 0 <= now_ms() - last < SPACING_MS:
                return {"skipped": "a round started less than a minute ago"}
            started.write_text(str(now_ms()))
        state = read(STATE, {})
        snap = read(SNAPSHOT, {})
        persist = None if dry else (lambda: write(STATE, state))
        reports = []
        for p in PROVIDERS:
            if only and p != only:
                continue
            try:
                r = tick_provider(p, state, snap, dry, force_read, persist)
            except Exception as e:  # noqa: BLE001 (one provider's failure never stops the others or the save)
                log({"provider": p, "action": "error", "why": f"{type(e).__name__}: {e}"[:200]})
                r = {"provider": p, "decision": {"action": "wait", "reason": f"error: {e}"[:120]}, "rows": []}
            if r:
                reports.append(r)
        try:
            rows = resume_round(state, snap, dry, only)
        except Exception as e:  # noqa: BLE001 (the rotation's round is saved whatever happens here)
            log({"action": "resume-error", "why": f"{type(e).__name__}: {e}"[:200]})
            rows = [{"terminal": "-", "action": "wait", "why": f"auto resume error: {e}"[:120]}]
        if rows:
            reports.append({"provider": "resume", "decision": {"action": "resume", "reason": "auto resume"},
                            "rows": rows})
        if not dry:
            state["lastTick"] = now_ms()
            write(STATE, state)
        elif save:
            kept = read(STATE, {})
            for p, ps in (state.get("providers") or {}).items():
                dst = kept.setdefault("providers", {}).setdefault(p, {})
                if "readings" in ps:
                    dst["readings"] = ps["readings"]
            write(STATE, kept)
        return {"providers": reports}
    finally:
        lock.__exit__(None, None, None)


def uninstall():
    """Removes the legacy LaunchAgent of older installs; nothing to do when it is gone."""
    target = f"gui/{os.getuid()}/{LABEL}"
    run(["/bin/launchctl", "bootout", target], timeout=15)
    if run(["/bin/launchctl", "print", target], timeout=15)[0] == 0:
        raise RuntimeError("legacy LaunchAgent still loaded")
    PLIST.unlink(missing_ok=True)
    return {"removed": True}


# ---------------------------------------------------------------- output

def when(ms):
    if not num(ms):
        return "?"
    left = (ms - now_ms()) / MINUTE
    if left <= 0:
        return "now"
    return f"{int(left // 1440)}d" if left >= 1440 else f"{int(left // 60)}h" if left >= 60 else f"{int(left)}m"


def status():
    state = read(STATE, {})
    out = {"runner": {"lastTick": state.get("lastTick")}, "providers": {}}
    for p, ps in (state.get("providers") or {}).items():
        if p in PROVIDERS:
            out["providers"][p] = {"enabled": enabled(p), "decision": ps.get("decision"),
                                   "lastSwitch": ps.get("lastSwitch"), "pending": ps.get("pending")}
    resumed = (state.get("resume") or {}).get("providers") or {}
    for p in PROVIDERS:
        out["providers"].setdefault(p, {"enabled": enabled(p)})
        r = resumed.get(p) or {}
        last = r.get("last") if (r.get("last") or {}).get("at", 0) > now_ms() - RESUME_SHOWN else None
        out["providers"][p]["resume"] = {"enabled": resume_enabled(p), "last": last, "waiting": r.get("waiting") or 0,
                                         "nextReset": r.get("nextReset")}
    return out


def text(res):
    if res.get("skipped"):
        return f"⏸️ {res['skipped']}"
    lines = []
    for r in res.get("providers") or []:
        d = r.get("decision") or {}
        mark = {"switch": "🔁", "stay": "✅", "alert": "⚠️", "wait": "⏳", "idle": "⏸️"}.get(d.get("action"), "·")
        lines.append(f"{mark} {r['provider']}: {d.get('action')}" + (f" → {d.get('to')}" if d.get("to") else "")
                     + f" · {d.get('reason', '')}")
        for v in r.get("accounts") or []:
            lines.append(f"   {'●' if v['live'] else '○'} {v['label']:<12} {v['state'] or '-':<5}  5h {pct(v['short'])}"
                         f" ({when(v['shortReset'])})  weekly {pct(v['long'])} ({when(v['longReset'])})"
                         + (f"  {v['why']}" if v["why"] else "") + ("  extra" if v["extra"] else "")
                         + ("  deactivated" if v["deactivated"] else ""))
        for row in r.get("rows") or []:
            lines.append(f"   ↳ {row['terminal']}: {row['action']}" + (f" ({row['why']})" if row.get("why") else ""))
    return "\n".join(lines) or "no provider with stored accounts"


def main(argv):
    since = None
    if "--since" in argv:  # resume --since <ms>: readings taken before it do not count (a reset was used then)
        i = argv.index("--since")
        with contextlib.suppress(IndexError, ValueError):
            since = float(argv[i + 1])
        argv = argv[:i] + argv[i + 2:]
    args = [a for a in argv[1:] if not a.startswith("--")]
    flags = {a for a in argv[1:] if a.startswith("--")}
    cmd, rest = (args[0], args[1:]) if args else ("", [])
    as_json = "--json" in flags
    if cmd == "tick":
        res = tick(dry="--dry-run" in flags, spaced="--spaced" in flags)
    elif cmd == "read":
        res = tick(dry=True, only=rest[0] if rest else None, force_read=True, save=True)
    elif cmd == "status":
        res = status()
        if not as_json:
            print(json.dumps(res, indent=1))
            return 0
    elif cmd in ("enable", "disable") and rest and rest[0] in PROVIDERS:
        F.save(rest[0], "enabled", cmd == "enable", CONFIG)
        res = {"ok": True, "provider": rest[0], "enabled": cmd == "enable"}
    elif cmd in ("resume-on", "resume-off") and rest and rest[0] in PROVIDERS:
        F.save(rest[0], "resume", cmd == "resume-on", CONFIG)
        res = {"ok": True, "provider": rest[0], "resume": cmd == "resume-on"}
    elif cmd == "feature" and len(rest) == 3 and rest[0] in F.FEATURES and rest[1] in F.FEATURES[rest[0]] \
            and rest[2] in ("on", "off"):
        F.save(rest[0], rest[1], rest[2] == "on", CONFIG)
        res = {"ok": True, "provider": rest[0], "feature": rest[1], "on": rest[2] == "on"}
    elif cmd == "resume" and (not rest or rest[0] in PROVIDERS):
        res = resume_now(rest[0] if rest else None, dry="--dry-run" in flags, since=since)
    elif cmd == "uninstall":
        try:
            res = uninstall()
        except RuntimeError as e:
            print(json.dumps({"ok": False, "error": str(e)}))
            return 1
    else:
        print(__doc__)
        return 2
    print(json.dumps(res, ensure_ascii=False) if as_json or cmd not in ("tick", "read", "resume") else text(res))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
