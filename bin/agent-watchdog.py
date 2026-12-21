#!/usr/bin/env python3
"""Find agent terminals that lost their connection, resume them in place and tell them to continue.

  agent-watchdog.py [--dry-run] [--terminal <hc name|address>] [--json]

Run every 30 s by the tab-namer mod (`--json`: one toast per row). herdr-dev skill, references/system.md, AGENT WATCHDOG.

Checks every live Claude or Codex terminal that is not `working` / `blocked` (Herdr shows a dead Codex as `idle`).
It reads the screen (`hc read --lines 0`: with history, hc read can hang), just above the input box:
  Codex, connection gone   `Reconnect failed`, `Automatic reconnect could not restore this session`, `Automatic
                           reconnect timed out` (the TUI lost the shared app-server daemon and cannot recover):
                           quit it (Ctrl+C, else SIGTERM), start `herdr-codex --no-daemon <flags> resume <session>` in
                           the same terminal, answer its start prompts, then send the continue message when the turn
                           was cut (`Conversation interrupted`).
  Codex, turn cut          `■ stream disconnected before completion`, `■ error sending request`, ...: the TUI still
                           works, so only the continue message.
  Claude, turn cut         `API Error: Connection error` / `Request timed out` / `fetch failed` / `overloaded` ...
                           (Claude's own retries are over): only the continue message.
Guards: nothing while a shutdown snapshot is frozen (.session/frozen) or the terminal is in a transfer
(.session/transfer/<address>.json); one run at a time (.session/watchdog/lock); per terminal at most one recovery
in 3 min and 3 in an hour, never twice for the same screen (.session/watchdog/state.json). A Codex draft left in
the input box is saved to .session/watchdog/<address>-draft.txt first. Log: .session/watchdog/watchdog.log.
"""
import argparse
import fcntl
import hashlib
import json
import os
import re
import shlex
import signal
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import models  # noqa: E402  (bin/models.py: the harness list)
import session as S  # noqa: E402  (bin/session.py)

OUT = os.path.join(S.SESSION_DIR, "watchdog")
STATE = os.path.join(OUT, "state.json")
LOG = os.path.join(OUT, "watchdog.log")
TRANSFERS = os.path.join(S.SESSION_DIR, "transfer")
COOLDOWN = 180          # s between two recoveries of one terminal
HOURLY_MAX = 3          # recoveries of one terminal per hour; then the user decides

CODEX_DEAD = re.compile(r"Reconnect failed|Automatic reconnect could not restore|Automatic reconnect timed out")
CODEX_CUT = re.compile(r"(?i)^■ .*(stream disconnected|error sending request|connection (reset|refused|closed|failed)"
                       r"|network error|timed out)")
CODEX_INTERRUPTED = re.compile(r"Conversation interrupted")
CLAUDE_RETRYING = re.compile(r"(?i)retrying in|attempt \d+/\d+")
CHROME = re.compile(r"^[\s─━│╭╮╰╯▔▁]*$|Back to bottom|^\[hc\]")
MOUSE_JUNK = re.compile(r"\x1b?\[<\d+;\d+;\d+[Mm]")
PLACEHOLDER = re.compile(r"^(Ask Codex to do anything|Try \"|Implement \{feature\})")  # empty Codex input box

# hc send without HC_TERMINAL_ID: from an hc terminal the text would be wrapped in <hc from=...> tags, which a shell
# cannot run.
SEND_ENV = {k: v for k, v in S.CLEAN_ENV.items() if k != "HC_TERMINAL_ID"}


def log(msg):
    os.makedirs(OUT, exist_ok=True)
    with open(LOG, "a") as f:
        f.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}\n")


def send_shell(addr, text):
    p = subprocess.run([S.HC, "send", addr, text], capture_output=True, text=True, env=SEND_ENV, timeout=15)
    return p.returncode, (p.stderr or p.stdout).strip()


def screen_parts(screen, kind):
    """(the last content lines above the input box, the text in the input box)."""
    lines = screen.splitlines()
    prompt = "›" if kind == "codex" else "❯"
    box = max((i for i, line in enumerate(lines) if line.lstrip().startswith(prompt)), default=len(lines))
    draft = lines[box].lstrip()[1:].strip() if box < len(lines) else ""
    content = [line.strip() for line in lines[:box] if line.strip() and not CHROME.search(line.strip())]
    draft = MOUSE_JUNK.sub("", draft).strip()
    return content[-8:], "" if PLACEHOLDER.search(draft) else draft


def diagnose(screen, kind):
    """None, or {"what": "dead" | "cut", "interrupted": bool, "line": <matched line>, "draft": <input text>}."""
    tail, draft = screen_parts(screen, kind)
    if kind == "codex":
        dead = [line for line in tail if CODEX_DEAD.search(line)]
        if dead:
            return {"what": "dead", "interrupted": any(CODEX_INTERRUPTED.search(x) for x in tail),
                    "line": dead[-1], "draft": draft, "tail": tail}
        cut = last_error(tail, lambda x: CODEX_CUT.search(x), "•")
    else:
        cut = last_error(tail, lambda x: S.CLAUDE_CUT.search(x) and not CLAUDE_RETRYING.search(x), "⏺")
    return {"what": "cut", "interrupted": True, "line": cut, "draft": draft, "tail": tail} if cut else None


def last_error(tail, is_error, message_mark):
    """The error line when it is the agent's last word: no message line (`•` Codex, `⏺` Claude) after it."""
    hits = [i for i, line in enumerate(tail) if is_error(line)]
    if not hits:
        return None
    later = [i for i, line in enumerate(tail) if i > hits[-1] and line.startswith(message_mark)]
    return None if later else tail[hits[-1]]


def in_transfer(addr):
    s = S.read_json(os.path.join(TRANSFERS, f"{addr}.json")) or {}
    return s.get("step") not in (None, "done", "failed") and time.time() - (s.get("updated") or 0) < 1800


def load_state():
    s = S.read_json(STATE)
    return s if isinstance(s, dict) else {}


def save_state(state):
    os.makedirs(OUT, exist_ok=True)
    now = time.time()
    for v in state.values():
        v["times"] = [t for t in v.get("times", []) if now - t < 3600]
    S.write_json(STATE, {k: v for k, v in state.items() if v.get("times") or now - v.get("seen", 0) < 86400})


def wait_shell(addr, pid, seconds=10):
    end = time.time() + seconds
    while time.time() < end:
        g = S.hc_get(addr) or {}
        if S.is_shell(g):
            return True
        time.sleep(0.5)
    return False


def restart_codex(addr, g, sid, row):
    """Quit the dead Codex TUI and start the same session again in this terminal."""
    fg = g.get("foreground") or {}
    flags = [f for f in S.launch_flags(fg.get("argv") or [], S.CODEX_VALUE_FLAGS, set(), set()) if f != "--no-daemon"]
    cmd = ["herdr-codex", "--no-daemon"] + flags + ["resume", sid]
    for _ in range(2):
        S.sh([S.HC, "keys", addr, "ctrl+c"])
        if wait_shell(addr, fg.get("pid"), 4):
            break
    else:
        if fg.get("pid"):
            try:
                os.kill(int(fg["pid"]), signal.SIGTERM)
            except (OSError, ValueError):
                pass
        if not wait_shell(addr, fg.get("pid"), 8):
            return False, "Codex did not quit (Ctrl+C, SIGTERM)"
    time.sleep(1)  # the login shell prints its prompt
    code, err = send_shell(addr, shlex.join(cmd))
    if code != 0:
        return False, f"relaunch not sent: {err[:120]}"
    log(f"{addr}: {shlex.join(cmd)}")
    S.settle_agent(addr, "codex", lambda emoji, note: row(emoji, note))
    g2 = S.hc_get(addr) or {}
    if os.path.basename(((g2.get("foreground") or {}).get("argv") or [""])[0]) != "codex":
        return False, f"Codex did not start again ({shlex.join(cmd)})"
    return True, f"resumed {sid}"


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--terminal")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    rows = []

    def emit(emoji, where, note, addr=None, ok=None):
        rows.append({"emoji": emoji, "where": where, "note": note, "terminal": addr, "ok": ok})
        if not a.dry_run:
            log(f"{emoji} {addr or '-'} {where}: {note}")

    if os.path.exists(S.FROZEN) and not a.terminal:
        return finish(rows, a)
    os.makedirs(OUT, exist_ok=True)
    lock = open(os.path.join(OUT, "lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return finish(rows, a)  # another run is busy

    live = S.hc_live() or []
    me = os.environ.get("HC_TERMINAL_ID")
    if a.terminal:
        live = [t for t in live if a.terminal in (t.get("address"), t.get("name"))]
        if not live:
            emit("⚠️", a.terminal, "no live terminal with that name or address")
    state = load_state()
    now = time.time()
    for t in live:
        addr, kind = t.get("address"), models.harness_of_app(t.get("agent"))
        if not kind or addr == me or t.get("status") in ("working", "blocked"):
            continue
        where = t.get("where") or addr
        _, screen, _ = S.sh([S.HC, "read", addr, "--lines", "0"], timeout=10)
        d = diagnose(screen, kind)
        if not d:
            continue
        st = state.setdefault(addr, {})
        fp = hashlib.sha1("\n".join(d["tail"]).encode()).hexdigest()
        st["seen"] = now
        if st.get("fp") == fp and not a.terminal:
            continue  # this screen was handled (or reported) already
        times = [x for x in st.get("times", []) if now - x < 3600]
        if in_transfer(addr):
            continue
        if times and now - times[-1] < COOLDOWN and not a.terminal:
            continue
        if len(times) >= HOURLY_MAX and not a.terminal:
            st["fp"] = fp
            emit("🟡", where, f"keeps losing its connection ({len(times)} recoveries in the last hour): "
                 f"not resumed again; check it", addr, False)
            continue
        g = S.hc_get(addr) or {}
        sid = S.codex_session(g.get("foreground") or {}, g.get("title")) if d["what"] == "dead" else None
        plan = (f"Codex lost its connection ({d['line'][:60]}): restart, resume {sid}"
                + (", continue" if d["interrupted"] else "")) if d["what"] == "dead" \
            else f"turn cut ({d['line'][:60]}): continue"
        if a.dry_run:
            emit("🔁", where, plan + ("" if sid or d["what"] != "dead" else "  🟡 no session id found"), addr)
            continue
        st["fp"] = fp
        if d["what"] == "dead":
            if not sid:
                emit("🟡", where, "Codex lost its connection; its session id was not found: relaunch it by hand "
                     "(Ctrl+C, then herdr-codex --no-daemon resume)", addr, False)
                continue
            if d["draft"]:
                with open(os.path.join(OUT, f"{addr}-draft.txt"), "w") as f:
                    f.write(d["draft"] + "\n")
            st["times"] = times + [now]
            save_state(state)
            ok, note = restart_codex(addr, g, sid, lambda e, n: emit(e, where, n, addr))
            if not ok:
                emit("⚠️", where, note, addr, False)
                continue
            if d["draft"]:
                note += f"; draft saved to .session/watchdog/{addr}-draft.txt"
        else:
            st["times"] = times + [now]
            save_state(state)
            note = "turn cut by a connection error"
        if d["interrupted"]:
            code, err = S.send_submitted(addr, S.CUT_CONTINUE)
            note += ", told to continue" if code == 0 else f"; continue message not sent ({err.strip()[:80]})"
        emit("✅", where, note, addr, True)
    if not a.dry_run:
        save_state(state)
    return finish(rows, a)


def finish(rows, a):
    if a.json:
        print(json.dumps(rows, ensure_ascii=False))
    elif rows:
        for r in rows:
            print(f"{r['emoji']} {r['where']}: {r['note']}")
    else:
        print("✅ no agent lost its connection")
    return 0


if __name__ == "__main__":
    sys.exit(main())
