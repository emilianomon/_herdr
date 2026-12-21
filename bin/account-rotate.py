#!/usr/bin/env python3
"""Subscription rotation: keeps every stored Claude and Codex subscription account under its usage limits by
making another account of the SAME harness live (never another provider), then moves the running agents to it.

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
- Projected use = used + burn rate x HORIZON. Tier A: every short (5h) window under SOFT_SHORT (95) and every long
  (weekly) window under SOFT_LONG (80). B: only a short window at SOFT_SHORT or more. C: a long window at SOFT_LONG
  or more. Excluded: stale or failed read, pending login, a gating window at HARD (a switch never lands there:
  extra usage would charge or the account is blocked).
- The live account stays while in tier A (each switch drops every running agent's prompt cache). Out of A: the best
  A (preferred() first: under PREFER_SHORT / PREFER_LONG; then soonest weekly reset, a running 5h window, lowest
  weekly), else the lowest 5h of B, else the lowest weekly of C. A lateral move (B -> B: 3 points, C -> C: 10)
  needs no DWELL. Proactive: with no agent of that harness working and no DWELL, an A account with every window
  under PREFER_LONG whose weekly resets within a day with 30+ points unused, before the live one's. A manual switch
  (the card's Use) holds until that account leaves tier A.
- After a switch the agents of that harness that ran before it move. Claude agents follow the live login by
  themselves (CLAUDE_MOVES "refresh"): the ones a limit stopped are told to continue; when the old account still rises
  after FOLLOW_GRACE, the move escalates to a relaunch. Codex agents (and an escalated move): idle ones are
  resumed in place now, working ones when their turn ends, or stopped and resumed at once when the old account is out
  of tier A; agents a limit stopped are resumed and told to continue.
- Nothing better and the live account at HARD with extra usage on: its working agents are stopped (never paid use).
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

SOFT_SHORT, SOFT_LONG = 95.0, 80.0   # a short (5h) / long (weekly) window leaves tier A here
PREFER_SHORT, PREFER_LONG = 85.0, 70.0   # an A account under both is preferred
HOT_SHORT, HOT_LONG = 80.0, 65.0     # the live account is probed more often from here
HARD = 99.5
LATERAL_SHORT, LATERAL_LONG = 3.0, 10.0   # points a B -> B (5h from 95 up) / C -> C move must gain
MINUTE = 60_000
DWELL = 20 * MINUTE                  # after a switch: no proactive or lateral move
STALE = 15 * MINUTE                  # an older reading does not count
SNAP_FRESH = 6 * MINUTE              # the live account is probed when its reading is older
PARKED_GAP = 13 * MINUTE             # a parked account is probed when its reading is older (the mod's: every minute)
HOT_GAP = {"short": MINUTE, "long": 4 * MINUTE, "pending": 2 * MINUTE}   # probe gaps of a hot account
HISTORY = 30 * MINUTE                # burn-rate readings kept
MIN_SPAN = 3 * MINUTE                # shortest span a burn rate is taken over
HORIZON = 3.0                        # minutes ahead: next tick + read + moving the agents
PROACTIVE_WITHIN = 24 * 60 * MINUTE
PROACTIVE_UNUSED = 30.0
PENDING_MAX = 6 * 60 * MINUTE        # a move still pending after this is dropped
RELAUNCH_GAP = 10 * 60               # s between two relaunches of one terminal
SHORT_MINS = 24 * 60                 # a window this long or shorter is "short" (5h)
# How running Claude agents take a new login. Seen once: a session started on one account kept answering after
# the user's switch while that account sat at its 5h limit, and its prompt cache was read in full on the first turn
# after the switch (the accounts share one organization), so they follow the live slot by themselves: "refresh".
# "relaunch" resumes them in place like Codex. In refresh mode a move escalates to relaunch when the old
# account still rises FOLLOW_RISE points FOLLOW_GRACE after the switch; it ends FOLLOW_DONE after the switch.
CLAUDE_MOVES = "refresh"
FOLLOW_GRACE = 8 * MINUTE
FOLLOW_RISE = 3.0
FOLLOW_DONE = 20 * MINUTE

PROVIDERS = {
    "claude": {"label": "Claude", "script": [str(BIN / "claude-account.py")]},
    "codex": {"label": "Codex", "script": [str(BIN / "agent-account.py"), "codex"]},
}
MOVED_MESSAGE = ("Your turn was stopped to move this session to another subscription account before the current one "
                 "reached its usage limit. Continue exactly where you left off, and run again any subagent or command "
                 "that was cut short.")
ACCOUNT_MESSAGE = ("A message sent to you was not delivered: this session moved to another subscription account of the "
                   "same organization, and the move is approved now. Continue where you left off. If you were waiting "
                   "for an answer or a message, say so in one line and stop.")
LIMIT_MESSAGE = ("This session now runs on another subscription account, so the usage limit no longer blocks it. "
                 "Continue the work the limit stopped, from where it stopped, and run again any subagent or command it "
                 "cut short. If that work was already finished, reply in one line and stop.")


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
    the snapshot is read instead (a Reading dated when it was fetched); with none usable it raises, so
    the last reading stays."""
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


def remember(ps, aid, reading, now):
    """Keeps (time, used per window) for the burn rate."""
    hist = ps.setdefault("history", {}).setdefault(aid, [])
    t = reading.get("checkedAt")
    if not num(t) or (hist and hist[-1][0] >= t):
        return
    hist.append([t, {w["id"]: w.get("used", 0) for w in reading.get("windows") or [] if isinstance(w, dict)}])
    ps["history"][aid] = [h for h in hist if now - h[0] <= HISTORY]


def rate(hist, wid, now):
    """Points per minute of one window over the kept readings since its last drop (a reset)."""
    pts = [(t, u[wid]) for t, u in hist or [] if wid in u and now - t <= HISTORY]
    for i in range(len(pts) - 1, 0, -1):
        if pts[i][1] < pts[i - 1][1]:
            pts = pts[i:]
            break
    if len(pts) < 2 or pts[-1][0] - pts[0][0] < MIN_SPAN:
        return 0.0
    return max(0.0, (pts[-1][1] - pts[0][1]) / ((pts[-1][0] - pts[0][0]) / MINUTE))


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


def view(provider, a, ps, now, fams):
    """One account as decide() sees it."""
    r = (ps.get("readings") or {}).get(a["id"]) or {}
    v = {"id": a["id"], "label": a.get("label") or a["id"], "live": bool(a.get("live")), "tier": None,
         "short": 0.0, "long": 0.0, "shortUsed": 0.0, "longUsed": 0.0, "peak": 0.0, "shortReset": None,
         "longReset": None, "shortRunning": False,
         "extra": False, "raw": 0.0, "checkedAt": r.get("checkedAt"), "why": None}
    windows = r.get("windows")
    if a.get("pending"):
        v["why"] = "sign-in pending"
    elif not num(r.get("checkedAt")) or not isinstance(windows, list):
        v["why"] = r.get("error") or "not read yet"
    elif now - r["checkedAt"] > STALE:
        v["why"] = "reading too old" + (f" ({r['error']})" if r.get("error") else "")
    if v["why"]:
        return v
    v["extra"] = any(isinstance(w, dict) and w.get("id") == "monthly_spend" for w in windows)
    gate = gating(provider, windows, fams)
    if not gate:
        v["why"] = "no limits reported"
        return v
    hist = (ps.get("history") or {}).get(a["id"])
    at_hard = False
    for w in gate:
        u = used_now(w, now)
        v["raw"] = max(v["raw"], u)
        at_hard = at_hard or u >= HARD
        p = min(100.0, u + rate(hist, w["id"], now) * HORIZON)
        reset = w["resetsAt"] if num(w.get("resetsAt")) and w["resetsAt"] > now else None
        if is_short(w):
            v["short"] = max(v["short"], p)
            v["shortUsed"] = max(v["shortUsed"], u)
            v["shortReset"] = reset if v["shortReset"] is None or (reset and reset < v["shortReset"]) else v["shortReset"]
            v["shortRunning"] = v["shortRunning"] or (reset is not None and u > 0)
        else:
            v["long"] = max(v["long"], p)
            v["longUsed"] = max(v["longUsed"], u)
            v["longReset"] = reset if v["longReset"] is None or (reset and reset < v["longReset"]) else v["longReset"]
    v["peak"] = max(v["short"], v["long"])
    if at_hard:
        v["why"] = "at its limit"
    elif v["long"] >= SOFT_LONG:
        v["tier"] = "C"
    elif v["short"] >= SOFT_SHORT:
        v["tier"] = "B"
    else:
        v["tier"] = "A"
    return v


# ---------------------------------------------------------------- the decision

ORDER = {"A": 0, "B": 1, "C": 2, None: 3}
INF = float("inf")


def preferred(v):
    return v["short"] < PREFER_SHORT and v["long"] < PREFER_LONG


def rank(v):
    if v["tier"] == "A":
        return (0, 0 if preferred(v) else 1, v["longReset"] or INF, 0 if v["shortRunning"] else 1, v["long"],
                v["short"])
    if v["tier"] == "B":
        return (1, v["short"], v["shortReset"] or INF)
    return (2, v["long"], v["longReset"] or INF)


def pct(x):
    return f"{round(x)}%"


def why_out(v):
    if v["tier"] is None:
        return v["why"] or "unusable"
    return f"weekly {pct(v['long'])}" if v["tier"] == "C" else f"5h {pct(v['short'])}"


def decide(views, ps, now, working=lambda: False):
    """{action: stay | switch | wait | alert, to, reason, kind, stop}. views: view() of each stored account; working():
    True when an agent of that harness works (asked only before a proactive move)."""
    live = next((v for v in views if v["live"]), None)
    if live is None:
        return {"action": "wait", "reason": "no stored account is live"}
    if live["why"] and live["tier"] is None and live["why"] != "at its limit":
        return {"action": "wait", "reason": f"{live['label']}: {live['why']}"}
    others = sorted((v for v in views if not v["live"] and v["tier"]), key=rank)
    since = now - ((ps.get("lastSwitch") or {}).get("at") or 0)
    dwell = since < DWELL
    if live["tier"] == "A":
        if ps.get("hold") == live["id"]:
            return {"action": "stay", "reason": "manual choice held"}
        if dwell:
            return {"action": "stay", "reason": "under the limits"}
        soon = [v for v in others if v["tier"] == "A" and v["peak"] < PREFER_LONG and v["longReset"]
                and v["longReset"] - now <= PROACTIVE_WITHIN and 100 - v["long"] >= PROACTIVE_UNUSED
                and (live["longReset"] is None or v["longReset"] < live["longReset"])]
        if soon and working():
            return {"action": "stay", "reason": "under the limits (agents working)"}
        if soon:
            t = min(soon, key=lambda v: v["longReset"])
            return {"action": "switch", "to": t["id"], "kind": "proactive",
                    "reason": f"{t['label']}'s weekly resets soon with {pct(100 - t['long'])} unused"}
        return {"action": "stay", "reason": "under the limits"}
    best = others[0] if others else None
    out = why_out(live)
    if best and ORDER[best["tier"]] < ORDER[live["tier"]]:
        return {"action": "switch", "to": best["id"], "kind": "limit", "reason": f"{live['label']} {out}"}
    # A lateral gain counts against the live account's current use too: a parked account has no burn projected.
    if best and best["tier"] == live["tier"] and not dwell and (
            (live["tier"] == "B" and best["short"] <= min(live["short"], live["shortUsed"]) - LATERAL_SHORT)
            or (live["tier"] == "C" and best["long"] <= min(live["long"], live["longUsed"]) - LATERAL_LONG)):
        return {"action": "switch", "to": best["id"], "kind": "fallback", "reason": f"{live['label']} {out}"}
    stop = live["tier"] is None and live["extra"]
    return {"action": "alert", "stop": stop,
            "reason": f"{live['label']} {out}, no better account" + ("; extra usage would charge" if stop else "")}


# ---------------------------------------------------------------- agents

def harness_terminals(provider):
    """Live terminals running that harness: [(address, hc get record)], the caller left out. None: hc down."""
    live = S.hc_live()
    if live is None:
        return None
    me = os.environ.get("HC_TERMINAL_ID")
    addrs = [t.get("address") for t in live if t.get("address") and t.get("address") != me]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        gets = list(pool.map(S.hc_get, addrs))
    return [(a, g) for a, g in zip(addrs, gets) if g and S.harness_of_terminal(g) == provider]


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
    old = next((v for v in views if v["id"] == pend.get("from")), None)
    urgent = old is None or old["tier"] != "A"
    done, rows = pend.setdefault("done", {}), []
    mode = "relaunch" if pend.get("escalated") else moves(provider)
    if mode == "refresh" and old is not None and now - pend.get("at", 0) >= FOLLOW_GRACE \
            and old["raw"] >= (pend.get("fromRaw") or 0) + FOLLOW_RISE:
        # The old account still rises: the agents did not follow the switch.
        pend["escalated"] = True
        mode = "relaunch"
        if not dry:
            log({"provider": provider, "action": "escalate", "from": pend.get("from"), "raw": old["raw"]})
    alive = {a for a, _ in terms}
    for addr in [a for a in pend.get("terminals", []) if a not in done]:
        if addr not in alive:
            done[addr] = "gone"
            continue
        g = next(g for a, g in terms if a == addr)
        status = (g.get("status") or {}).get("state")
        if in_transfer(addr):
            rows.append({"terminal": addr, "action": "wait", "why": "in a transfer"})
            continue
        if status == "blocked":
            rows.append({"terminal": addr, "action": "wait", "why": "waiting on the user"})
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
            # a turn still charging an account over its limits is stopped.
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


def probe_targets(provider, accounts, ps, now, hot):
    """Accounts to probe now: the live one when stale, parked ones when old, a hot one (hot: {id: gap}) once its
    reading is older than its gap; failures back off."""
    if provider not in PROBES:
        return []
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
    accounts, blocked = accounts_of(provider)
    stored = [a for a in accounts if not a.get("pending")]
    if not accounts and blocked is None:
        return None  # nothing stored: this provider does not rotate here
    report = {"provider": provider, "enabled": enabled(provider), "rows": []}
    live = next((a for a in accounts if a.get("live")), None)
    if blocked or not report["enabled"] or len(stored) < 2 or live is None:
        report["decision"] = {"action": "idle", "reason": blocked or ("off" if not report["enabled"] else
                              "fewer than 2 accounts" if len(stored) < 2 else "no stored account is live")}
        ps["decision"] = {**report["decision"], "at": now_ms()}
        ps["lastLive"] = live["id"] if live else None
        return report
    now = now_ms()
    # A manual switch (the card's Use): hold it while it stays in tier A.
    if ps.get("lastLive") and ps["lastLive"] != live["id"]:
        ps["hold"] = live["id"]
    if ps.get("hold") and ps["hold"] != live["id"]:
        ps.pop("hold", None)
    merge(ps, from_snapshot(provider, snap, accounts))
    fams = families()
    # Hot: the live account near its limits (a 5h window every round, a weekly one every 4 min) and the account a move
    # is pending from (every 2 min; in Claude's refresh mode only once its reading counts, after FOLLOW_GRACE).
    hot, pend = {}, ps.get("pending") or {}
    for a in accounts:
        v = view(provider, a, ps, now, fams)
        if a.get("live") and v["short"] >= HOT_SHORT:
            hot[a["id"]] = HOT_GAP["short"]
        elif a.get("live") and v["long"] >= HOT_LONG:
            hot[a["id"]] = HOT_GAP["long"]
        if pend.get("from") == a["id"] and (pend.get("escalated") or moves(provider) == "relaunch"
                                            or now - pend.get("at", 0) >= FOLLOW_GRACE - MINUTE):
            hot[a["id"]] = min(hot.get(a["id"], INF), HOT_GAP["pending"])
    targets = accounts if force_read else probe_targets(provider, accounts, ps, now, hot)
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
    for aid, r in (ps.get("readings") or {}).items():
        remember(ps, aid, r, now)
    views = [view(provider, a, ps, now, fams) for a in accounts]
    report["accounts"] = views
    if ps.get("hold") and next((v["tier"] for v in views if v["live"]), None) != "A":
        ps.pop("hold", None)  # held only while it stays in tier A
    terms = None

    def working():
        nonlocal terms
        terms = harness_terminals(provider)
        return terms is None or any((g.get("status") or {}).get("state") == "working" for _, g in terms)

    d = decide(views, ps, now, working)
    report["decision"] = d
    if d["action"] == "switch":
        target = next(v for v in views if v["id"] == d["to"])
        frm = next(v for v in views if v["live"])
        if not dry:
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
                ps["lastLive"] = target["id"]
                try:
                    terms = harness_terminals(provider) if terms is None else terms
                except Exception:  # noqa: BLE001 (the switch stands; no agents to move this time)
                    terms = []
                ps["pending"] = {"from": frm["id"], "to": target["id"], "at": now_ms(), "fromRaw": frm["raw"],
                                 "terminals": [a for a, _ in terms or []], "done": {}}
                ps.pop("hold", None)
                ps["lastLive"] = target["id"]
                for v in views:
                    v["live"] = v["id"] == target["id"]
                label = PROVIDERS[provider]["label"]
                notify(f"{label}: {frm['label']} → {target['label']}", d["reason"])
                log({"provider": provider, "action": "switch", "from": frm["id"], "to": target["id"],
                     "kind": d["kind"], "reason": d["reason"]})
                if persist:
                    persist()
    elif d["action"] == "alert":
        # Once per situation (live account, its tier, a stop), not per changing percent.
        live_v = next((v for v in views if v["live"]), {})
        key = f"{live_v.get('id')}:{live_v.get('tier')}:{bool(d.get('stop'))}"
        if ps.get("alert") != key and not dry:
            notify(f"{PROVIDERS[provider]['label']}: no account to rotate to", d["reason"])
            log({"provider": provider, "action": "alert", "reason": d["reason"]})
            ps["alert"] = key
        if d.get("stop"):
            report["rows"] += stop_working(provider, dry)
    if d["action"] != "alert" and not dry:
        ps.pop("alert", None)
    if d["action"] != "switch" or not dry:
        ps["lastLive"] = next((v["id"] for v in views if v["live"]), ps.get("lastLive"))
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

    def one(addr):
        try:
            g = S.hc_get(addr)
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
        reading = live_reading(p, ps, snap, accounts, login, since)
        last = ps.get("resumeProbedAt") or 0  # a probe from before a reset (`since`) never holds back a new one
        if p in PROBES and login and (not reading or now - reading["checkedAt"] > RESUME_FRESH) \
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
            # it. A reset used after that message (since) frees it again.
            sent_at = mark.get("sentAt", mark.get("at"))
            again = (num(row.get("limit_at")) and num(sent_at) and 0 <= row["limit_at"] - sent_at <= RESUME_BOUNCE
                     and not (since and sent_at * 1000 < since))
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
        if info["nextReset"] == INF:
            info["nextReset"] = None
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


def num_text(s):
    try:
        float(s)
        return True
    except ValueError:
        return False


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
    """One round. save (with dry: `read`): only the readings and their history are kept.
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
                for k in ("readings", "history"):
                    if k in ps:
                        dst[k] = ps[k]
            write(STATE, kept)
        return {"providers": reports}
    finally:
        lock.__exit__(None, None, None)


# ---------------------------------------------------------------- runner (the Usage block, while Herdr is open)

def runner():
    return {"lastTick": read(STATE, {}).get("lastTick")}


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
    out = {"runner": runner(), "providers": {}}
    for p, ps in (state.get("providers") or {}).items():
        if p in PROVIDERS:
            out["providers"][p] = {"enabled": enabled(p), "decision": ps.get("decision"),
                                   "lastSwitch": ps.get("lastSwitch"), "pending": ps.get("pending"), "hold": ps.get("hold")}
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
            lines.append(f"   {'●' if v['live'] else '○'} {v['label']:<12} tier {v['tier'] or '-'}  5h {pct(v['short'])}"
                         f" ({when(v['shortReset'])})  weekly {pct(v['long'])} ({when(v['longReset'])})"
                         + (f"  {v['why']}" if v["why"] else "") + ("  extra" if v["extra"] else ""))
        for row in r.get("rows") or []:
            lines.append(f"   ↳ {row['terminal']}: {row['action']}" + (f" ({row['why']})" if row.get("why") else ""))
    return "\n".join(lines) or "no provider with stored accounts"


def main(argv):
    since = None
    if "--since" in argv:  # resume --since <ms>: readings taken before it do not count (a reset was used then)
        i = argv.index("--since")
        since = float(argv[i + 1]) if i + 1 < len(argv) and num_text(argv[i + 1]) else None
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
