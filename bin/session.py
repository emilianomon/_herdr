#!/usr/bin/env python3
"""Save and restore the Herdr session (spaces, tabs, agents and their sessions, app terminals, shells).

  session.py snapshot [--reason auto|shutdown|manual] [--print] [--starting]
                                               --starting (with auto): the first save of an app start; waits until
                                               the window shows its terminals again (first_snapshot)
  session.py check [<file>]                    sessions in <file> (default: latest) that cannot be resumed
  session.py preflight                         now: what a restore would bring back and what not (shutdown dry run)
  session.py diff [<file>]                     what <file> (default: latest) has that is not live now; exit 1 if any
  session.py restore [--dry-run] [--from <file>] [--only "<space>"] [--no-apps | --apps-only] [--no-chrome]
                                               --no-apps: spaces, agents, shells, Chrome only; --apps-only: apps
                                               only, by the provider's `restore-apps` (both may run at once: a --no-apps
                                               and an --apps-only restore share the restore lock)
  session.py restore --session <id> [--dry-run] [--from <file>]
                                               only that agent session, in its saved space / tab (newest snapshot
                                               holding it; in none: a new tab built from its transcript)
  session.py restore --auto                    app start (tab-namer): restore latest.json only when it marks agents
                                               or apps lost; silent no-op when frozen, nothing lost or a restore runs
  session.py find <words | id prefix | terminal> [--days N] [--limit N] [--json]
                                               agent sessions (snapshots + transcripts of the last N days, default
                                               7) matching all the words: live or not, where, title, prompts
  session.py freeze | unfreeze                 stop / resume the autosave of latest.json
  session.py relaunch <terminal> [--cwd <dir>] [--message <text>] [--interrupt] [--urgent]
                                               quit the agent there and resume its session in place (--cwd: in
                                               that folder; a Claude transcript must be in its project already)
  session.py plan-mode <terminal> [--harness claude|codex]
                                               put an agent terminal in plan mode (/plan typed as keys when its
                                               footer does not show it); exit 0 when plan mode shows, else 1
  session.py plans-off <terminal>              REVIEW THE PLAN FIRST: auto-approve plans off for this terminal (a
                                               request file tab-namer adopts into shared herdr-plans.off within 3 s;
                                               agent-notify.py honours it at once); prints the address
  session.py plans-on <terminal>               auto-approve plans back on for this terminal, only on the user's
                                               request (a request file tab-namer adopts, dropping the address from
                                               herdr-plans.off; a plan already waiting is then approved)

Wrappers: bin/snapshot.sh (snapshot), bin/restore.sh (restore).

A snapshot records, in order: every Herdr space and tab (names, folders, pinned tabs, the focused tab), every
terminal shown in a tab (Claude or Codex agents with their session id, last permission mode, model and effort;
app terminals with their command; plain shells), the hidden debug Chrome and its page URLs. App facts and the
restore of apps and debug Chrome tabs come from the Orchestrator provider
(<Orchestrator folder>/bin/herdr-provider: classify-app, restore-apps, clone-info); with no folder set in the mods
Settings they are skipped.

Files in <HERDR_STATE>/.session/ (git-ignored; HERDR_STATE: bin/integration.py, the main checkout of this repo):
  latest.json            the newest snapshot (autosave every 30 s from the tab-namer mod, and `snapshot --reason shutdown`)
  history/<ts>.json      the last 50 distinct layouts (a change of status alone adds none)
  shutdown-<ts>.json     one per shutdown
  restore-source-<ts>.json  the snapshot a restore started from (retry with --from it)
  autosave.json          what the autosave sees while latest.json is frozen
  frozen                 set by `freeze` (a shutdown), cleared by a full restore (or `unfreeze`): latest.json keeps the
                         shutdown state until it is restored
  restore.lock           held while a restore runs (one at a time: the app-start auto restore or a manual one;
                         its mode in restore.lock/mode: an --apps-only restore runs beside a --no-apps one)
  arrange.lock           held while a script changes the window (new space or tab, place, move or rename a tab),
                         so restores and scripts that start terminals in parallel do it one at a time
                         (ARRANGE LOCK in bin/_lib.sh)
  restore-auto.log       the output of the last auto restore
"""
import concurrent.futures
import fcntl
import glob
import json
import os
import re
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import termios
import threading
import time
import unicodedata

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import integration  # noqa: E402  (bin/integration.py: state folder, the Settings Orchestrator folder and its provider)
import models  # noqa: E402  (bin/models.py: the harness list)

HERDR_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))  # Herdr's code (launchers, shim)
WORKSPACE = os.path.dirname(HERDR_DIR)
HERDR_STATE = integration.HERDR_STATE  # runtime state (the main checkout of this repo)
SESSION_DIR = integration.SESSION_DIR
LATEST = os.path.join(SESSION_DIR, "latest.json")
AUTOSAVE = os.path.join(SESSION_DIR, "autosave.json")
PENDING = os.path.join(SESSION_DIR, "pending.json")
HISTORY = os.path.join(SESSION_DIR, "history")
FROZEN = os.path.join(SESSION_DIR, "frozen")
LOCK = os.path.join(SESSION_DIR, "lock")
RESTORE_LOCK = os.path.join(SESSION_DIR, "restore.lock")
ARRANGE_LOCK = os.path.join(SESSION_DIR, "arrange.lock")
START_POLL, START_STILL, START_MAX = 1, 10, 25  # s: the first snapshot of an app start (first_snapshot)
START_FAILS = 3  # failed provider calls that end its round
SHELL_READY = 15  # s: a restore waits this long in all for recovered shells that still run their start files
RESTORE_LOCK_STALE = 7200  # s: a full restore can take ~25 min; older = left by a killed run (fallback)
AUTO_LOG = os.path.join(SESSION_DIR, "restore-auto.log")
APP_HOME = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")
HOME = os.path.expanduser("~")
HC = shutil.which("hc") or os.path.join(HOME, ".local/bin/hc")
# Herdr's own herdr-app, never bin/shim/herdr-app (on agents' PATH): a restore places every terminal itself and
# selects the saved tab at the end, so it needs no focus guard.
HERDR_APP = os.environ.get("HERDR_APP_REAL") or next(
    (p for p in (os.path.join(HOME, ".local/bin/herdr-app"), shutil.which("herdr-app") or "")
     if p and os.access(p, os.X_OK) and os.path.dirname(os.path.realpath(p)) != os.path.join(HERDR_DIR, "bin", "shim")),
    "herdr-app")
APP_SPACE_PREFIXES = tuple(integration.VALUES["appSpacePrefixes"])  # spaces that hold only app terminals (workflow)


def is_app_space(name):
    """A space that holds only app terminals: its name starts with one of the workflow's appSpacePrefixes."""
    return any((name or "").startswith(p) for p in APP_SPACE_PREFIXES)


ORC_SPACES = tuple(integration.ORC_SPACES)
PLACEHOLDER_TAB = "_new"
HIDDEN = ("chrome-debug",)  # hidden hc terminals worth recording (restored by their own scripts)
DEBUG_PORT = int(os.environ.get("CHROME_DEBUG_PORT", "9222"))
HISTORY_KEEP = 50
SHELLS = {"zsh", "bash", "sh", "fish", "-zsh", "-bash", "login"}
# Fields that change while agents work: a change in them alone rewrites latest.json but adds no history entry.
VOLATILE = ("status", "status_msg", "title", "taken_at", "reason", "orchestrator", "focus")
CLAUDE_MODES = {"acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"}
MODE_ALIASES = {"default": "manual"}
TRUST_RE = re.compile(r"(?i)(do you trust|trust this folder|trust the (files|contents))")
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
# A Claude turn cut by a lost connection (Claude's own retries are over): AGENT WATCHDOG reads it on the screen, the
# RESUME LIMITED BUTTON (bin/limit-resume.py) in the transcript. Real Claude Code texts (from ~/.claude/projects
# transcripts): "went to sleep mid-response", "Connection lost mid-response", "The response
# stopped arriving", "Can't reach the API server ... (ENOTFOUND)", "Connection refused ... (ECONNREFUSED)",
# "529 Overloaded".
CLAUDE_CUT = re.compile(r"(?i)API Error.*(mid-response|connection (error|lost|refused)|stopped arriving|"
                        r"reach the API server|timed? ?out|fetch failed|socket hang up|ECONNRESET|ECONNREFUSED|"
                        r"ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|overloaded|internal server error|server_error|terminated|"
                        r"\b5\d\d\b)")
CUT_CONTINUE = ("The connection to the model was lost and your last turn stopped before it finished. "
                "Continue exactly where you left off.")


# ---------------------------------------------------------------- helpers

# A Claude session's env must not reach hc: a new hc holder takes the env of the call that starts it, and every
# terminal it makes later inherits it (bin/env-guard.zsh). HC_TERMINAL_ID and the other HC_* stay.
CLAUDE_ENV = ("CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED",
              "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_ENTRYPOINT",
              "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SSE_PORT", "CLAUDE_PID", "CLAUDE_EFFORT", "AI_AGENT")
CLEAN_ENV = {k: v for k, v in os.environ.items() if k not in CLAUDE_ENV
             and not (k == "GIT_EDITOR" and v == "true") and not (k == "COREPACK_ENABLE_AUTO_PIN" and v == "0")}


def sh(args, timeout=30):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, env=CLEAN_ENV)
    except (subprocess.TimeoutExpired, FileNotFoundError, OSError) as e:
        return 1, "", str(e)
    return p.returncode, p.stdout, p.stderr


def shell_send(addr, text):
    """Type a command into a terminal's shell. Without HC_TERMINAL_ID: from an hc terminal (an Orchestrator's
    restore) a plain hc send wraps the text in <hc from=...> tags, which a shell cannot run."""
    env = {k: v for k, v in CLEAN_ENV.items() if k != "HC_TERMINAL_ID"}
    try:
        p = subprocess.run([HC, "send", addr, text], capture_output=True, text=True, timeout=30, env=env)
    except (subprocess.TimeoutExpired, FileNotFoundError, OSError) as e:
        return 1, "", str(e)
    return p.returncode, p.stdout, p.stderr


def jcall(args, timeout=30):
    code, out, _ = sh(args, timeout)
    if code != 0 or not out.strip():
        return None
    try:
        return json.loads(out)
    except ValueError:
        return None


def herdr_ls():
    d = jcall([HERDR_APP, "ls"])
    return d if isinstance(d, dict) and isinstance(d.get("spaces"), list) else None


def hc_get(t):
    d = jcall([HC, "get", t, "--json"], timeout=10)
    return d.get("terminal", d) if isinstance(d, dict) else None


def hc_live():
    """Live hc terminals, or None when hc does not answer (never an empty list by mistake)."""
    d = jcall([HC, "ls", "--json"])
    if not isinstance(d, dict) or not isinstance(d.get("terminals"), list):
        return None
    return [t for t in d["terminals"] if t.get("state") == "live"]


def do(command, **args):
    code, out, err = sh([HERDR_APP, "do", command, json.dumps(args)])
    if code != 0:
        raise RuntimeError(f"{command}: {(out or err).strip()}")
    try:
        return json.loads(out)
    except ValueError:
        return {}


def http_json(url, timeout=2):
    code, out, _ = sh(["curl", "-s", "-m", str(timeout), url], timeout=timeout + 2)
    if code != 0 or not out.strip():
        return None
    try:
        return json.loads(out)
    except ValueError:
        return None


def port_open(port):
    return sh(["nc", "-z", "127.0.0.1", str(port)], timeout=3)[0] == 0


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1)
        f.write("\n")
    os.replace(tmp, path)


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def stamp():
    return time.strftime("%Y%m%d-%H%M%S")


def mtime(path):
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0


def last_match(path, pattern):
    """Last regex match in a (maybe large) file: the tail first, the whole file only when the tail has none."""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            for start in sorted({max(0, size - 262144), 0}, reverse=True):
                f.seek(start)
                found = re.findall(pattern, f.read().decode("utf-8", "replace"))
                if found:
                    return found[-1]
    except OSError:
        pass
    return None


def proc_info(pid):
    """(start time in epoch seconds or 0, the few env vars we need) of a process."""
    code, out, _ = sh(["ps", "eww", "-o", "etime=,command=", "-p", str(pid)], timeout=5)
    env, start = {}, 0
    if code == 0 and out.strip():
        m = re.match(r"\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s", out)
        if m:
            d, h, mi, se = (int(x) if x else 0 for x in m.groups())
            start = time.time() - (((d * 24 + h) * 60 + mi) * 60 + se)
        for m in re.finditer(r"(?:^|\s)(CLAUDE_CODE_CHILD_SESSION|CLAUDE_CODE_FORCE_SESSION_PERSISTENCE)=(\S*)", out):
            env[m.group(1)] = m.group(2)
    return start, env


def exe_of(g):
    argv = ((g or {}).get("foreground") or {}).get("argv") or []
    return os.path.basename(argv[0]) if argv else ""


def is_shell(g):
    """True when the terminal shows an idle shell: no program, or a shell that is not running a command line
    (`zsh -lic "<cmd>"` while an app or launcher starts is busy, not idle)."""
    argv = ((g or {}).get("foreground") or {}).get("argv") or []
    if not argv:
        return True
    if os.path.basename(argv[0]) not in SHELLS:
        return False
    return not any(a.startswith("-") and not a.startswith("--") and "c" in a for a in argv[1:])


def idle_shell(g):
    """is_shell for a terminal that must have come back: no program at all (hc did not answer, or the recovery is not
    done) is not a shell yet."""
    return bool(((g or {}).get("foreground") or {}).get("argv")) and is_shell(g)


SHELL_AFTER = re.compile(r"(?:^|[;&|]\s*)exec\s+\S+(?:\s+-[A-Za-z]*i[A-Za-z]*)+\s*$")


def shell_returns(g):
    """True when a shell takes over the terminal once its program quits: the terminal's own command (hc `argv`) is an
    interactive shell, or a shell whose `-c` line ends by starting one (`...; exec "$0" -li`, Orchestrators and app
    terminals). A terminal that runs the agent itself (`herdr-claude ...`, `sh -c "herdr-claude ..."`)
    finishes with it."""
    argv = (g or {}).get("argv") or []
    if not argv or os.path.basename(argv[0]) not in SHELLS:
        return False
    for i, a in enumerate(argv[1:], 1):
        if a.startswith("-") and not a.startswith("--") and "c" in a:
            return i + 1 < len(argv) and bool(SHELL_AFTER.search(argv[i + 1]))
    return True


def numbered(name):
    return bool(re.fullmatch(r"\d+", name or ""))


def nearest_dir(path):
    p = path or WORKSPACE
    while p and not os.path.isdir(p):
        p = os.path.dirname(p)
    return p or WORKSPACE


# ---------------------------------------------------------------- agent sessions

CLAUDE_VALUE_FLAGS = {"--model", "--effort", "--permission-mode", "--resume", "-r", "--session-id", "--add-dir",
                      "--settings", "--mcp-config", "--append-system-prompt", "--system-prompt",
                      "--append-system-prompt-file", "--system-prompt-file", "--allowedTools", "--allowed-tools",
                      "--disallowedTools", "--disallowed-tools", "--agent", "--agents", "--fallback-model", "--name",
                      "-n", "--output-format", "--input-format", "--betas", "--setting-sources", "--plugin-dir",
                      "--tools", "--debug-file", "--environment", "--from-pr", "--teleport", "--permission-prompts"}
CLAUDE_BOOL_FLAGS = {"--verbose", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--ide",
                     "--chrome", "--no-chrome", "--strict-mcp-config", "--continue", "-c", "--fork-session",
                     "--safe-mode", "--disable-slash-commands", "--ax-screen-reader", "--debug", "-d"}
CLAUDE_DROP = {"--resume", "-r", "--continue", "-c", "--permission-mode", "--session-id", "--fork-session",
               "--name", "-n", "--print", "-p", "--from-pr", "--teleport", "--bg", "--background"}
CODEX_VALUE_FLAGS = {"-m", "--model", "-c", "--config", "-s", "--sandbox", "-a", "--ask-for-approval", "-p",
                     "--profile", "-C", "--cd", "-i", "--image", "--enable", "--disable", "--add-dir"}
# Agent kinds of old snapshots that are no longer Herdr harnesses (GROK REMOVED): restore, find, check
# and diff skip their records with this reason and never resume them.
RETIRED_KINDS = {"grok": "Grok is no longer a Herdr harness"}
AGENT_KINDS = tuple(k for k in models.HARNESSES if k not in RETIRED_KINDS)
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def codex_plan_dialog(screen):
    """True when Codex's "Implement this plan?" dialog is the last thing on screen (agent-effort.py's `needs you`,
    plan_dialog)."""
    lines = [line.strip() for line in ANSI.sub("", screen or "").splitlines() if line.strip()][-30:]
    if not lines or not re.fullmatch(r"enter select\s*·\s*esc back", lines[-1]):
        return False
    heading = max((i for i, line in enumerate(lines) if line == "Implement this plan?"), default=None)
    if heading is None:
        return False
    body = "\n".join(lines[heading + 1:-1])
    choices = list(re.finditer(r"(?m)^(›\s*)?(\d+)\.\s+", body))
    numbers = [int(choice.group(2)) for choice in choices]
    if numbers not in ([1, 2], [1, 2, 3]) or sum(bool(choice.group(1)) for choice in choices) != 1:
        return False
    labels = [" ".join(body[choice.end():choices[i + 1].start() if i + 1 < len(choices) else len(body)].split())
              for i, choice in enumerate(choices)]
    expected = ["Yes, implement this plan", "No, stay in Plan mode"]
    if len(choices) == 3:
        expected.insert(1, "Yes, clear context and implement")
    return all(re.match(re.escape(label) + r"(?:\s|$)", text) for label, text in zip(expected, labels))


# The heading may wrap over up to 3 lines in a narrow pane ("... Would you like to" / "proceed?").
CLAUDE_PLAN_HEAD = re.compile(r"(?:^|\s)Would\s+you\s+like\s+to\s+proceed\?\s*$")
CLAUDE_PLAN_TAIL = re.compile(r"proceed\?\s*$")
CLAUDE_OPTION = re.compile(r"^\s*(❯\s*)?(\d)\.\s+(\S.*?)\s*$")
# AUTO-APPROVE PLANS: Claude's choice, in order of preference ("Yes, clear context and ..." is never picked).
CLAUDE_APPROVE = ("Yes, and use auto mode", "Yes, auto-accept edits", "Yes, and auto-accept edits")


def claude_plan_dialog(screen):
    """Claude's plan approval dialog as the last thing on screen: the digit of the option AUTO-APPROVE PLANS picks
    ("Yes, and use auto mode", else "Yes, auto-accept edits"), or None."""
    lines = [line for line in ANSI.sub("", screen or "").splitlines() if line.strip()][-30:]
    heading = max((i for i, line in enumerate(lines)
                   if CLAUDE_PLAN_TAIL.search(line) and CLAUDE_PLAN_HEAD.search(" ".join(lines[max(0, i - 2):i + 1]))),
                  default=None)
    if heading is None:
        return None
    options = [m for m in map(CLAUDE_OPTION.match, lines[heading + 1:]) if m]
    if [int(m.group(2)) for m in options] != list(range(1, len(options) + 1)) or len(options) < 2:
        return None
    if sum(bool(m.group(1)) for m in options) != 1:
        return None
    for label in CLAUDE_APPROVE:  # a label may carry a hint after it, e.g. "(shift+tab)"
        digit = next((m.group(2) for m in options if m.group(3) == label or m.group(3).startswith(label + " ")), None)
        if digit:
            return digit
    return None


def plan_dialog(screen):
    """AUTO-APPROVE PLANS: the keys that approve the plan dialog on screen (Claude or Codex), or None."""
    digit = claude_plan_dialog(screen)
    if digit:
        return [digit]
    if codex_plan_dialog(screen):
        return ["1", "enter"]
    return None


# ACCOUNT MOVES PRE-APPROVED (SUBSCRIPTION ROTATION): Claude Code 2.1.339's dialogs for a session that
# started on another account than the live login. The first one picks "Continue, and don't ask again
# for <from> → <to>", the second confirms that the history is shared with that account ("Continue" / "Go Back").
ACCOUNT_HEAD = "This session belongs to another account"
ACCOUNT_OPTION = re.compile(r"^\s*(❯\s*)?(?:\d+\.\s+)?(Exit Claude Code|Change login|Copy to |Continue, and don't ask "
                            r"again for )")
ACCOUNT_FROM = re.compile(r"^\s*Started as\s+(\S+@\S+)")
ACCOUNT_TO = re.compile(r"^\s*(?:Logged in as|Using)\s+(\S+@\S+)")
SHARE_HEAD = re.compile(r"^\s*Continue this session as\s+(\S+@\S+)")
SHARE_FROM = re.compile(r"sessions started as\s+(\S+@\S+)")
SHARE_OPTION = re.compile(r"^\s*(❯\s*)?(?:\d+\.\s+)?(Continue|Go Back)\s*$")
DIALOG_FOOTER = re.compile(r"^\s*Enter to confirm\b")


def claude_account_dialog(screen):
    """Claude Code's account dialog (or its share confirmation) as the last thing on screen: {"kind": "account" |
    "share", "from": <email the session started as>, "to": <live login's email>, "keys": [...]} with the keys that
    pick "Continue, and don't ask again" / "Continue" (up / down from the highlighted row, then enter), or None.
    Only up / down are used: left / right / tab can answer Claude Code dialogs."""
    lines = [line for line in ANSI.sub("", screen or "").splitlines() if line.strip()][-40:]
    footer = max((i for i, line in enumerate(lines) if DIALOG_FOOTER.match(line)), default=None)
    if footer is None or footer < len(lines) - 3:
        return None
    head = max((i for i, line in enumerate(lines[:footer]) if line.strip() == ACCOUNT_HEAD
                or SHARE_HEAD.match(line)), default=None)
    if head is None:
        return None
    body = lines[head:footer]
    if body[0].strip() == ACCOUNT_HEAD:
        kind, option, target = "account", ACCOUNT_OPTION, "Continue, and don't ask again for "
        frm = next((m.group(1) for m in map(ACCOUNT_FROM.match, body) if m), None)
        to = next((m.group(1) for m in map(ACCOUNT_TO.match, body) if m), None)
    else:
        kind, option, target = "share", SHARE_OPTION, "Continue"
        joined = " ".join(" ".join(body).split())
        frm = next((m.group(1) for m in [SHARE_FROM.search(joined)] if m), None)
        to = SHARE_HEAD.match(body[0]).group(1)
        if "shares its history" not in joined:
            return None
    rows = [m for m in map(option.match, body) if m]
    cursor = [i for i, m in enumerate(rows) if m.group(1)]
    goal = [i for i, m in enumerate(rows) if m.group(2) == target]
    if not frm or not to or len(cursor) != 1 or len(goal) != 1:
        return None
    step = goal[0] - cursor[0]
    return {"kind": kind, "from": frm.rstrip(".,?"), "to": to.rstrip(".,?"),
            "keys": ["down" if step > 0 else "up"] * abs(step) + ["enter"]}


# Claude Code 2.1.339 has two forms of the refusal; a narrow pane wraps it over the next lines.
ACCOUNT_REFUSED = re.compile(r"This session belongs to another account(?:, so nothing was sent|\. Send a message to see "
                             r"your options)")


def claude_account_refused(screen):
    """True when Claude Code's last words are its refusal of a message after an account move (ACCOUNT MOVES
    PRE-APPROVED): the message was dropped, the next one goes through once the move is approved."""
    lines = [line for line in ANSI.sub("", screen or "").splitlines() if line.strip()]
    at, in_reply, tail = None, False, len(lines) - 12  # reply blocks are tracked over the whole screen
    for i, line in enumerate(lines):
        if REPLY_LINE.match(line):
            in_reply = True  # an agent's reply (its `⏺` line and its indented text) may quote the refusal
            continue
        if not line[:1].isspace() or DETAIL_LINE.match(line):
            in_reply = False  # a line at column 0 (prompt, rule, notice) or a `⎿` detail is not reply text
        if i >= tail and not in_reply and ACCOUNT_HEAD in line and \
                ACCOUNT_REFUSED.search(" ".join(" ".join(x.split()) for x in lines[i:i + 3])):
            at = i
    return at is not None and not any(REPLY_LINE.match(line) for line in lines[at + 1:])


PLAN_PROMPT = re.compile(r"Implement\s+this\s+plan\?|Would\s+you\s+like\s+to\s+proceed\?|keep\s+planning", re.I)
ASK = re.compile(r"\?\s*$", re.M)
# Claude / Codex prompt lines.
PROMPT_LINE = re.compile(r"^[❯›]")
REPLY_LINE = re.compile(r"^[⏺•]")
DETAIL_LINE = re.compile(r"^\s+[└⎿]")
AGENT_NOTICE = re.compile(r'^⏺ Agent ".*" finished')
TURN_FOOTER = re.compile(r"^✻ \S.* for \d")
RECAP_LINE = re.compile(r"^※ ")
RECAP_WRAP = re.compile(r"^  \S")


def reply_kind(screen, status):
    """What the screen asks of the user (PLAN NOTIFY; agent-notify.py's title, agent-effort.py's `needs you`):
    "Plan waiting", "Answer needed" (blocked, or the last reply has a line ending in `?`) or "Finished"."""
    lines = without_recap([line for line in screen.splitlines() if line.strip()])
    tail = "\n".join(lines[-15:])
    if PLAN_PROMPT.search(tail):
        return "Plan waiting"
    if status == "blocked" or ASK.search("\n".join(last_reply(lines)[-30:])):
        return "Answer needed"
    return "Finished"


def without_recap(lines):
    """The lines without Claude's `※ recap:` summary (its first line and its two-space wrapped lines)."""
    out, recap = [], False
    for line in lines:
        recap = bool(RECAP_LINE.match(line)) or (recap and bool(RECAP_WRAP.match(line)))
        if not recap:
            out.append(line)
    return out


def last_reply(lines):
    """The agent's last reply: the lines after the user's last sent prompt, from the last reply mark on, up to Claude's
    turn footer."""
    marks = [i for i, line in enumerate(lines) if PROMPT_LINE.match(line)]
    if marks:
        lines = lines[marks[-2] + 1 if len(marks) > 1 else 0:marks[-1]]
    starts = [i for i, line in enumerate(lines) if REPLY_LINE.match(line) and not AGENT_NOTICE.match(line)]
    if not starts:
        return lines
    start = starts[-1]
    if start + 1 < len(lines) and DETAIL_LINE.match(lines[start + 1]):
        return []
    reply = lines[start:]
    end = next((i for i, line in enumerate(reply) if TURN_FOOTER.match(line)), len(reply))
    return [line for line in reply[:end] if not AGENT_NOTICE.match(line)]


CLAUDE_PLAN_FOOTER = re.compile(r"plan mode on", re.I)
# Codex footer "Plan mode (⇧tab to cycle)" or "… Plan mode · ⚠ 4 warnings"; its /plan popup ("switch to Plan mode") and
# the "Plan mode unavailable" error do not count.
CODEX_PLAN_FOOTER = re.compile(r"(?:^|\s{2,})Plan mode(?:\s*[·(]|\s*$)", re.M)


def harness_of_terminal(g):
    """claude | codex running in a terminal record (hc get): its foreground program, else its status app
    while no shell is in front. None for anything else."""
    exe = exe_of(g)
    if models.harness_of_app(exe):
        return models.harness_of_app(exe)
    status = (g or {}).get("status")
    app = status.get("app") if isinstance(status, dict) else None
    return models.harness_of_app(app) if exe not in SHELLS else None


def plan_mode_on(screen, harness):
    """True when the footer of a Claude / Codex screen shows plan mode."""
    tail = "\n".join([line for line in (screen or "").splitlines() if line.strip()][-5:])
    return bool((CLAUDE_PLAN_FOOTER if harness == "claude" else CODEX_PLAN_FOOTER).search(tail))


def ensure_plan(term, harness, run=None):
    """Put an agent terminal in plan mode (plan mode on request). Nothing when its footer shows it
    already; else `/plan` typed as keys (hc send would wrap it in <hc> tags, a message instead of the command; Codex
    and Claude get Ctrl+U first, which clears a /plan left in the box) and the footer polled for 10 s. `/plan` only
    enters plan mode in Claude and Codex, so one try is enough (Codex gets a second, as it can drop keys
    right after startup); the footer gets 1.5 s first, so a TUI that is
    still drawing it is not sent /plan. run(*hc args) returns stdout and raises on a failed call. True when the
    footer shows plan mode."""
    if run is None:
        def run(*args):
            code, out, err = sh([HC, *args], timeout=15)
            if code:
                raise RuntimeError(f"hc {args[0]} {term}: {(err or out).strip()}")
            return out
    for i in range(4):
        if plan_mode_on(run("read", term, "--lines", "0"), harness):
            return True
        if i < 3:
            time.sleep(0.5)
    for _ in range(2 if harness == "codex" else 1):  # Codex can drop the keys right after startup
        run("keys", term, "ctrl+u")
        run("keys", term, "/", "p", "l", "a", "n")
        time.sleep(0.5)
        run("keys", term, "enter")
        for _ in range(20):
            time.sleep(0.5)
            if plan_mode_on(run("read", term, "--lines", "0"), harness):
                return True
    return False


# Auto-approve off for one terminal: a script cannot write shared.json (the app keeps it in memory), so it asks for
# auto-approve off with one file per terminal here; tab-namer (adoptPlansOff) adds the address to shared
# herdr-plans.off and removes the file, agent-notify.py (still_on) treats a pending file as off.
PLANS_OFF_DIR = os.path.join(APP_HOME, "data/tab-namer/plans-off")
ADDRESS = re.compile(r"^t[0-9a-z]{1,16}$")


def plans_off_request(addr):
    """Ask tab-namer to turn auto-approve plans off for the terminal at this address. Raises ValueError on a bad address."""
    if not ADDRESS.match(addr or ""):
        raise ValueError(f"not a terminal address: {addr!r}")
    try:  # the newer request wins: a plans-on request still pending for it goes first (before the off file shows)
        os.remove(os.path.join(PLANS_ON_DIR, addr))
    except FileNotFoundError:
        pass
    os.makedirs(PLANS_OFF_DIR, exist_ok=True)
    tmp = os.path.join(PLANS_OFF_DIR, f".tmp{os.getpid()}-{addr}")
    with open(tmp, "w") as f:
        f.write("off\n")
    os.replace(tmp, os.path.join(PLANS_OFF_DIR, addr))


def plans_off_pending(addr):
    """True while a request for this address waits for tab-namer."""
    return bool(ADDRESS.match(addr or "")) and os.path.exists(os.path.join(PLANS_OFF_DIR, addr))


def plans_off(term):
    """plans_off_request for a terminal given by address or hc name, always resolved through hc (a codename such as
    `tern` looks like an address); returns the address. Raises ValueError when hc knows no such terminal."""
    addr = (hc_get(term) or {}).get("address") or ""
    if not addr:
        raise ValueError(f"no terminal {term!r}")
    plans_off_request(addr)
    return addr


# Auto-approve back on (AUTO-APPROVE PLANS): the way back, on the user's request: one file per terminal here;
# tab-namer (adoptPlansOn) drops the address from shared herdr-plans.off, as the pane header button does.
PLANS_ON_DIR = os.path.join(APP_HOME, "data/tab-namer/plans-on")


def plans_on(term):
    """Ask tab-namer to turn auto-approve plans back on for a terminal given by address or hc name (resolved through
    hc); a REVIEW THE PLAN FIRST request still pending for it is dropped. Returns the address. Raises ValueError when
    hc knows no such terminal."""
    addr = (hc_get(term) or {}).get("address") or ""
    if not ADDRESS.match(addr):
        raise ValueError(f"no terminal {term!r}")
    try:
        os.remove(os.path.join(PLANS_OFF_DIR, addr))
    except FileNotFoundError:
        pass
    os.makedirs(PLANS_ON_DIR, exist_ok=True)
    tmp = os.path.join(PLANS_ON_DIR, f".tmp{os.getpid()}-{addr}")
    with open(tmp, "w") as f:
        f.write("on\n")
    os.replace(tmp, os.path.join(PLANS_ON_DIR, addr))
    return addr


def launch_flags(argv, value_flags, bool_flags, drop):
    """The flags of an agent's command line, without the session, mode and first-prompt parts."""
    out, i = [], 1
    while i < len(argv):
        a = argv[i]
        if a in ("resume", "fork"):  # codex subcommand: what follows is the session
            break
        name = a.split("=", 1)[0]
        nxt = argv[i + 1] if i + 1 < len(argv) else None
        if a.startswith("-"):
            takes = "=" not in a and nxt is not None and (
                name in value_flags or (name not in bool_flags and not nxt.startswith("-")
                                        and len(nxt) < 200 and "\n" not in nxt))
            if name not in drop:
                out.append(a)
                if takes:
                    out.append(nxt)
            i += 2 if takes else 1
        else:
            i += 1  # a positional first prompt: not part of the launch
    return out


def set_flag(flags, name, value):
    out, i = [], 0
    while i < len(flags):
        if flags[i] == name:
            i += 2
            continue
        if flags[i].startswith(name + "="):
            i += 1
            continue
        out.append(flags[i])
        i += 1
    return out + [name, value] if value else out


def claude_transcript(sid, cwd=None):
    if not sid:
        return None
    if cwd:
        guess = os.path.join(HOME, ".claude/projects", re.sub(r"[^A-Za-z0-9]", "-", cwd), f"{sid}.jsonl")
        if os.path.exists(guess):
            return guess
    hits = glob.glob(os.path.join(HOME, ".claude/projects", "*", f"{sid}.jsonl"))
    return hits[0] if hits else None


def flag_value(argv, name):
    """The value after `name` in an argv list, else None."""
    argv = [str(x) for x in argv or []]
    return argv[argv.index(name) + 1] if name in argv and argv.index(name) + 1 < len(argv) else None


def claude_job(pid, started=0):
    """The background job a running Claude Code parked its session in (`parkedJobId` in ~/.claude/sessions/<pid>.json,
    a record newer than the process), read from ~/.claude/jobs/<id>/state.json, else None. The terminal then only
    views the job: the job's session holds the conversation, its state stands in for the status Herdr no longer gets
    and its `respawnFlags` carry the live model and effort."""
    p = os.path.join(HOME, ".claude/sessions", f"{pid}.json")
    info = read_json(p) or {}
    job = info.get("parkedJobId")
    if not (isinstance(job, str) and re.fullmatch(r"[0-9A-Za-z_-]+", job)) or mtime(p) < started - 5:
        return None
    state = read_json(os.path.join(HOME, ".claude/jobs", job, "state.json"))
    if not isinstance(state, dict):
        return None
    sid = state.get("sessionId")
    sid = sid if isinstance(sid, str) and re.fullmatch(UUID, sid) else None
    cwd = state.get("cwd") or info.get("cwd")
    path = state.get("linkScanPath")
    if not (sid and isinstance(path, str) and os.path.basename(path) == f"{sid}.jsonl" and os.path.exists(path)):
        path = claude_transcript(sid, cwd)
    flags = state.get("respawnFlags") if isinstance(state.get("respawnFlags"), list) else []
    return {"id": job, "state": state.get("state"), "detail": str(state.get("detail") or ""),
            "tempo": state.get("tempo"), "session": sid, "transcript": path, "cwd": cwd,
            "model": flag_value(flags, "--model"), "effort": flag_value(flags, "--effort")}


def claude_session(fg, include_mode=True):
    """Session facts of a running Claude Code: id, cwd, transcript path, mode, live model / effort, unsaved, and the
    background job (`job`, claude_job) when the session is parked in one."""
    pid = fg.get("pid")
    argv = fg.get("argv") or []
    started, env = proc_info(pid)
    found = []  # (mtime, session id, cwd, transcript, model, effort)
    # Records older than the process belong to an earlier process with the same pid: ignored.
    p = os.path.join(HOME, ".claude/sessions", f"{pid}.json")
    info = read_json(p) or {}
    if info.get("sessionId") and mtime(p) >= started - 5:
        found.append((mtime(p), info["sessionId"], info.get("cwd"), None, None, None))
    # bin/statusline.sh writes or touches this on every status line refresh (it follows /clear, /resume, /model, /effort).
    p = os.path.join(APP_HOME, "data/agent-effort/live", f"{pid}.json")
    live = read_json(p) or {}
    if live.get("session_id") and mtime(p) >= started - 5:
        found.append((mtime(p), live["session_id"], live.get("cwd"), live.get("transcript"),
                      live.get("model"), live.get("effort")))
    r = {"session": None, "session_cwd": None, "transcript": None, "mode": None, "model": None, "effort": None,
         "job": None}
    # A session parked as a background job goes on under the job's session id; the pid records keep the old one.
    job = claude_job(pid, started) if pid else None
    if job and job["session"] and job["transcript"]:
        r["job"] = job
        found.append((float("inf"), job["session"], job["cwd"], job["transcript"],
                      job["model"] or live.get("model"), job["effort"] or live.get("effort")))
    if found:
        _, r["session"], r["session_cwd"], path, _, _ = max(found, key=lambda x: x[0])
        if found[-1][4] or found[-1][5]:
            r["model"], r["effort"] = found[-1][4], found[-1][5]
    else:
        for flag in ("--resume", "-r", "--session-id"):
            if flag in argv and argv.index(flag) + 1 < len(argv) and re.fullmatch(UUID, argv[argv.index(flag) + 1]):
                r["session"] = argv[argv.index(flag) + 1]
        path = None
    r["session_cwd"] = r["session_cwd"] or fg.get("cwd")
    if r["session"]:
        if not (path and os.path.exists(path)):
            path = claude_transcript(r["session"], r["session_cwd"])
        r["transcript"] = path
        if include_mode:
            mode = last_match(path, r'"permissionMode":"([A-Za-z]+)"') if path else None
            if not mode and "--permission-mode" in argv and argv.index("--permission-mode") + 1 < len(argv):
                mode = argv[argv.index("--permission-mode") + 1]
            mode = MODE_ALIASES.get(mode, mode)
            r["mode"] = mode if mode in CLAUDE_MODES else None
    # A Claude that inherited CLAUDE_CODE_CHILD_SESSION saves no transcript (bin/env-guard.zsh).
    r["unsaved"] = env.get("CLAUDE_CODE_CHILD_SESSION") == "1" and env.get("CLAUDE_CODE_FORCE_SESSION_PERSISTENCE") != "1"
    return r


def codex_session(fg, title=None, *, process_only=False):
    argv = fg.get("argv") or []
    code, out, _ = sh(["lsof", "-nP", "-Fn", "-p", str(fg.get("pid"))], timeout=10)
    if code == 0:
        m = re.findall(r"rollout-[^/\n]*?(" + UUID + r")\.jsonl", out)
        if m:
            if process_only:
                roots = {codex_parent(sid) for sid in set(m)}
                return roots.pop() if len(roots) == 1 else None
            # A sub-thread (e.g. a Guardian review) cannot be resumed: use its parent session.
            return codex_parent(m[-1])
    if "resume" in argv and argv.index("resume") + 1 < len(argv):
        return argv[argv.index("resume") + 1]
    # A Codex attached to the shared app-server daemon (no --no-daemon) holds no rollout file itself.
    return None if process_only else codex_thread_by_title(fg.get("cwd"), title)


def codex_thread_by_title(cwd, title):
    """The newest root Codex thread of <cwd> named like the terminal title ("<thread name> | <folder>")."""
    name = (title or "").rsplit(" | ", 1)[0].strip()
    paths = sorted(glob.glob(os.path.join(HOME, ".codex", "state_*.sqlite")),
                   key=lambda p: int(re.search(r"state_(\d+)", p).group(1)))
    if not (cwd and name and paths):
        return None
    try:
        import sqlite3
        db = sqlite3.connect(f"file:{paths[-1]}?mode=ro", uri=True, timeout=1)
        try:
            rows = db.execute("select id, source from threads where archived = 0 and cwd = ? and (name = ? or title = ?) "
                              "order by recency_at desc", (cwd.rstrip("/"), name, name)).fetchall()
        finally:
            db.close()
    except Exception:  # noqa: BLE001 - no state db / other schema: no session
        return None
    return next((r[0] for r in rows if not (r[1] or "").startswith("{")), None)


def codex_parent(sid):
    """The resumable session of a Codex rollout id: its parent when the rollout is a sub-thread."""
    f = codex_transcript(sid)
    try:
        with open(f) as fh:
            meta = json.loads(fh.readline())
        p = meta.get("payload", meta)
        if p.get("parent_thread_id") and (p.get("source") or {}).get("subagent") is not None:
            return p["parent_thread_id"]
    except (OSError, TypeError, ValueError, AttributeError):
        pass
    return sid


def codex_transcript(sid):
    if not sid:
        return None
    hits = glob.glob(os.path.join(HOME, ".codex/sessions", "*", "*", "*", f"rollout-*{sid}.jsonl"))
    return hits[0] if hits else None


def settle_agent(addr, kind, row=lambda emoji, note: None):
    """After an agent starts: answer the trust dialog, skip a Codex update prompt, report a Codex hooks review."""
    sh([HC, "wait", addr, "--timeout", "60"], timeout=75)
    for _ in range(2):
        _, screen, _ = sh([HC, "read", addr, "--lines", "0"], timeout=15)
        if TRUST_RE.search(screen):
            keys = ["1"] if kind == "codex" else ["down", "enter"]
            sh([HC, "keys", addr] + keys)
            sh([HC, "wait", addr, "--timeout", "45"], timeout=60)
            row("🔓", "trust dialog answered")
        elif kind == "codex" and re.search(r"(?i)update available", screen):
            sh([HC, "keys", addr, "2"])
            sh([HC, "wait", addr, "--timeout", "45"], timeout=60)
        elif kind == "codex" and re.search(r"(?i)hooks? need review", screen):
            row("🟡", "Codex asks to review hooks: answer it in its tab")
            break
        else:
            break


def send_submitted(addr, msg):
    """hc send, then make sure the text was submitted: a just-started agent can keep it in its input box
    (Claude prompt `❯`, Codex prompt `›`)."""
    code, _, err = sh([HC, "send", addr, msg])
    if code != 0:
        return code, err
    probe = re.sub(r"\s+", " ", msg)[:40]
    for _ in range(10):
        time.sleep(1)
        g = hc_get(addr) or {}
        if (g.get("status") or {}).get("state") == "working":
            return 0, ""
        _, screen, _ = sh([HC, "read", addr, "--lines", "0"], timeout=15)
        if any(line.lstrip()[:1] in ("❯", "›") and probe[:25] in re.sub(r"\s+", " ", line) for line in screen.splitlines()):
            sh([HC, "keys", addr, "enter"])
            return 0, ""
    return 0, ""


# ---------------------------------------------------------------- app terminals

APP_LINE = re.compile(r"^cd (.+?) && (.*); exec zsh -li$", re.S)


def agent_exe(g):
    """"claude" / "codex" when that agent runs in front of a terminal (hc get), else None."""
    fg = g.get("foreground") or {}
    fargv = fg.get("argv") or []
    app = (g.get("status") or {}).get("app") or ""
    exe = os.path.basename(fargv[0]) if fargv else ""
    if exe == "claude" or (app == "claude-code" and exe not in SHELLS):
        return "claude"
    if exe == "codex" or (app == "codex" and exe not in SHELLS):
        return "codex"
    return None


def app_line(g):
    """(folder, command) of an app terminal started (`zsh -lic "cd <dir> && <cmd>; exec zsh -li"`)."""
    argv = g.get("argv") or []
    m = APP_LINE.match(argv[2]) if len(argv) >= 3 and argv[1] == "-lic" else None
    return (m.group(1).strip("'\""), m.group(2)) if m else (None, None)


def app_folder(g):
    return (g.get("labels") or {}).get("app.dir") or app_line(g)[0] or g.get("cwd")


class ProviderError(RuntimeError):
    """The Orchestrator provider is there and failed."""


def app_records(gs, strict=False):
    """{address: record} for the terminals that may be apps (app.* labels or a name; no agent), from ONE
    call of the Orchestrator provider (`classify-app`). Record: registered (known to the provider), cmd,
    instance, repo, stage, task. No candidate or no provider: {}. A failed call: {}, or
    with strict a ProviderError (an autosave then skips its round, a shutdown stops before closing anything, instead
    of saving app terminals as shells)."""
    items = [{"address": g["address"], "name": g.get("name"), "dir": app_folder(g)} for g in gs
             if g and g.get("address") and ((g.get("labels") or {}).get("app.cmd") or g.get("name")) and not agent_exe(g)]
    if not items:
        return {}
    code, out, err = integration.provider(["classify-app"], timeout=20, input=json.dumps({"terminals": items}))
    if code == 127:
        return {}
    try:
        data = json.loads(out) if code == 0 else None
    except ValueError:
        data = None
    if not isinstance(data, dict):
        if strict:
            raise ProviderError(f"app classification failed (provider classify-app exit {code}): {(err or out).strip()[:200]}")
        return {}
    return {a: r for a, r in data.items() if isinstance(r, dict)}


def app_info(g, where, rec):
    """App terminal fields from its app.* labels, its command line, or its provider record."""
    labels = g.get("labels") or {}
    rec = rec or {}
    line_dir, line_cmd = app_line(g)
    launched = line_dir is not None
    cmd = labels.get("app.cmd") or line_cmd or rec.get("cmd")
    if not cmd:
        return None
    space = labels.get("app.space") or (where[0] if where else None)
    tab = labels.get("app.instance") or (where[1] if where else None) or rec.get("instance")
    folder = labels.get("app.dir") or line_dir or g.get("cwd")
    repo = labels.get("app.repo") or rec.get("repo") or os.path.basename((folder or "").rstrip("/"))
    task = labels.get("app.task") or rec.get("task")
    running = not is_shell(g)  # False: its command had ended (a one-shot, or stopped by hand)
    return {"cmd": cmd, "repo": repo, "instance": tab, "space": space, "dir": folder, "task": task,
            "argv": g.get("argv") or [], "running": running, "launched": launched}


# ---------------------------------------------------------------- snapshot

def is_orc(g, cwd, where, orc_space):
    """An unnamed agent in the Orchestrator space, or with its folder in an Orchestrator home in any space (an
    Orchestrator that moved into its task space)."""
    if g.get("name") or where is None:
        return False
    return where[0] == orc_space or integration.in_orchestrator_home(cwd)


def classify(g, where, apps, orc_space, me):
    """A snapshot entry for one terminal (hc get). apps: {address: record} of app_records() (may be {})."""
    fg = g.get("foreground") or {}
    fargv = fg.get("argv") or []
    status = g.get("status") or {}
    labels = g.get("labels") or {}
    e = {"address": g.get("address"), "name": g.get("name"), "cwd": g.get("cwd") or fg.get("cwd"),
         "parent": g.get("parent"), "status": status.get("state"), "status_msg": status.get("msg"),
         "title": g.get("title"), "tpid": g.get("pid"),  # tpid: hc keep recovery starts a new process
         "created": g.get("created_ms")}  # stays the same through a recovery (same_terminal)
    if not fargv:
        e["nofg"] = True  # between a program's death and its recovery: carry_over keeps the previous entry
    if me and g.get("address") == me:
        e["self"] = True  # the Orchestrator that took this snapshot (never told to continue after a restore)
    exe = os.path.basename(fargv[0]) if fargv else ""
    agent = agent_exe(g)
    if agent == "claude":
        s = claude_session(fg)
        flags = launch_flags(fargv, CLAUDE_VALUE_FLAGS, CLAUDE_BOOL_FLAGS, CLAUDE_DROP)
        if s["model"]:
            flags = set_flag(flags, "--model", s["model"])
        if s["effort"]:
            flags = set_flag(flags, "--effort", s["effort"])
        e.update(kind="claude", session=s["session"], session_cwd=s["session_cwd"], transcript=bool(s["transcript"]),
                 mode=s["mode"], flags=flags, unsaved=s["unsaved"],
                 orc=is_orc(g, e["cwd"], where, orc_space))
        return e
    if agent == "codex":
        sid = codex_session(fg, g.get("title"))
        e.update(kind="codex", session=sid, transcript=bool(codex_transcript(sid)),
                 flags=launch_flags(fargv, CODEX_VALUE_FLAGS, set(), set()))
        return e
    rec = (apps or {}).get(g.get("address")) or {}
    if labels.get("app.cmd") or rec.get("registered") or (where and is_app_space(where[0]) and g.get("name")):
        info = app_info(g, where, rec)
        if info:
            e.update(kind="app", **info)
            return e
    e.update(kind="shell")
    if fargv and exe not in SHELLS:
        e["running"] = fargv  # shown in the report; restored as a plain shell, never rerun
    return e


def take_snapshot(reason="auto", me=None):
    ls = herdr_ls()
    if not ls:
        raise RuntimeError("herdr-app ls failed (is the Herdr window open?)")
    live = hc_live()
    if live is None:
        raise RuntimeError("hc ls failed (is herdr-core running?)")
    addrs = [t["address"] for t in live]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        details = dict(zip(addrs, pool.map(hc_get, addrs)))
    reg = app_records(details.values(), strict=reason in ("auto", "shutdown"))  # at most one provider call per snapshot
    shared = read_json(os.path.join(APP_HOME, "shared.json")) or {}
    pins = shared.get("herdr-tabs.pinned") or {}
    # SPACE ORDER (herdr-mods/tab-pins.js): the order the user dragged in the Spaces list, by name.
    space_order = [e["name"] for e in shared.get("herdr-spaces.order") or []
                   if isinstance(e, dict) and isinstance(e.get("name"), str) and e["name"]]
    me = me or os.environ.get("HC_TERMINAL_ID")

    names = {s.get("name") for s in ls["spaces"]}
    orc_space = next((n for n in ORC_SPACES if n in names), None)  # the first Orchestrator space name that exists
    if orc_space is None:  # no Orchestrator space: the space of the Orchestrator taking the snapshot
        for s in ls["spaces"]:
            for tab in s.get("tabs", []):
                if me and any(x.get("terminal") == me for x in tab.get("terminals", [])):
                    orc_space = s["name"]
    snap = {"version": 1, "taken_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "reason": reason,
            "orchestrator": me, "orchestrator_space": orc_space, "focus": None, "spaces": [], "hidden": [],
            "debug_chrome": None, "space_order": space_order}
    shown = set()
    for s in ls["spaces"]:
        space = {"name": s.get("name"), "folder": s.get("folder"), "machine": s.get("machine"), "tabs": []}
        for tab in s.get("tabs", []):
            if s.get("active") and tab.get("active"):
                snap["focus"] = {"space": s.get("name"), "tab": tab.get("name")}
            entry = {"name": tab.get("name"), "numbered": numbered(tab.get("name")), "pinned": tab.get("id") in pins,
                     "terminals": []}
            for x in tab.get("terminals", []):
                addr = x.get("terminal")
                g = details.get(addr)
                if not g:
                    continue
                shown.add(addr)
                entry["terminals"].append(classify(g, (s.get("name"), tab.get("name")), reg, orc_space, me))
            # The throwaway shell tab a new space opens with (bin/_lib.sh ensure_space) is not worth restoring.
            if tab.get("name") == PLACEHOLDER_TAB and all(t["kind"] == "shell" and not t.get("name") and not t.get("running")
                                                          for t in entry["terminals"]):
                continue
            if entry["terminals"]:
                space["tabs"].append(entry)
        if space["tabs"]:
            snap["spaces"].append(space)
    for addr, g in details.items():
        if g and addr not in shown and g.get("name") in HIDDEN:
            snap["hidden"].append({"name": g.get("name"), "address": addr})
    snap["_live"] = {a: g.get("created_ms") for a, g in details.items() if g}  # for carry_over only; dropped before saving
    pages = http_json(f"http://127.0.0.1:{DEBUG_PORT}/json/list")
    if isinstance(pages, list):
        urls = []
        for p in pages:
            u = p.get("url") or ""
            if p.get("type") == "page" and not re.match(r"^(devtools|chrome|chrome-extension|about|data):", u) and u not in urls:
                urls.append(u)
        snap["debug_chrome"] = {"urls": urls}
    return snap


def iter_terminals(snap):
    for s in snap.get("spaces", []):
        for tab in s.get("tabs", []):
            for t in tab.get("terminals", []):
                yield s, tab, t


def count_terminals(snap):
    return sum(1 for _ in iter_terminals(snap)) if snap else 0


def reused(saved, created):
    """True when the address of a saved entry now belongs to another terminal (both creation times known)."""
    return bool(saved.get("created") and created) and saved["created"] != created


def same_terminal(saved, created, cwd):
    """True when the live terminal at a saved entry's address is the saved one. Its creation time decides: it stays the
    same through a recovery, while the folder changes when the session in it moved. Without one (an older snapshot, or
    an hc that does not give it) the folder must be the saved one or the session's."""
    if saved.get("created") and created:
        return not reused(saved, created)
    return cwd == saved.get("cwd") or bool(cwd and cwd == saved.get("session_cwd"))


def carry_over(snap, prev):
    """Keep what a terminal ran before when this snapshot sees it only half (crash, kept recovery, lost view).

    hc keep recovery replaces a lost program (crash, reboot, killed holder) with a shell in a NEW process at the same
    address; a program that ends on purpose (/exit, Ctrl+C) leaves the same process. So "lost" = new process id.
    Only for the same terminal (same_terminal): a reused address never takes over the entry of the terminal before it.
    0. A terminal seen between its program's death and its recovery (no foreground) keeps its previous entry.
    1. A terminal that came back as a bare shell keeps its previous agent / app entry, lost=True (until restored).
    2. An app terminal whose command is no longer running in a new process is marked to run again.
    3. A terminal that is still live but no longer shown in any tab (the window lost its view) keeps its place.
    A running program in the new shell means the user works there (or the app runs again), so the old entry is let go;
    except in the addresses first_snapshot gives in `_starting`, whose shells still run their start files.
    """
    live, starting = snap.pop("_live", None) or {}, snap.pop("_starting", None) or ()
    if not prev:
        return snap
    old = {}
    for s, tab, t in iter_terminals(prev):
        if t.get("kind") not in RETIRED_KINDS:  # never carried over: the live terminal's own entry stands
            old[t.get("address")] = (s, tab, t)
    for s, tab, t in iter_terminals(snap):
        o = (old.get(t.get("address")) or (None, None, None))[2]
        if not o or o.get("name") != t.get("name") or reused(o, t.get("created")):
            continue
        idx = tab["terminals"].index(t)
        if t.get("nofg"):
            tab["terminals"][idx] = dict(o)
            continue
        if not o.get("lost") and not same_terminal(o, t.get("created"), t.get("cwd")):
            continue
        new_process = bool(t.get("tpid")) and t.get("tpid") != o.get("tpid")
        if t["kind"] == "shell" and o.get("kind") not in ("shell", None) and ("running" not in t or t["address"] in starting) \
                and (new_process or o.get("lost")):
            # keeps its last status ("working" gets the continue message) and its old tpid (stays lost until restored)
            tab["terminals"][idx] = dict(o, lost=True)
        elif t["kind"] == "app" and o.get("kind") == "app" and (not t.get("running") or t["address"] in starting) and \
                (o.get("running") or o.get("lost")) and (new_process or o.get("lost")):
            t["running"], t["lost"], t["tpid"] = True, True, o.get("tpid")
    seen = {t.get("address") for _, _, t in iter_terminals(snap)}
    for addr, (s, tab, t) in old.items():
        if addr in seen or addr not in live or reused(t, live[addr]) or is_app_space(s["name"]):
            continue  # app spaces: only their app terminals count (restore_apps)
        cs = next((x for x in snap["spaces"] if x["name"] == s["name"]), None)
        if cs is None:
            cs = {"name": s["name"], "folder": s.get("folder"), "machine": s.get("machine"), "tabs": []}
            snap["spaces"].append(cs)
        ct = next((x for x in cs["tabs"] if x["name"] == tab["name"]), None)
        if ct is None:
            ct = {"name": tab["name"], "numbered": tab.get("numbered"), "pinned": tab.get("pinned"), "terminals": []}
            cs["tabs"].append(ct)
        ct["terminals"].append(dict(t, unshown=True))
    return snap


def stable(snap):
    def strip(o):
        if isinstance(o, dict):
            return {k: strip(v) for k, v in o.items() if k not in VOLATILE}
        if isinstance(o, list):
            return [strip(v) for v in o]
        return o
    return json.dumps(strip(snap), sort_keys=True)


def same(a, b):
    return json.dumps(dict(a, taken_at=None, reason=None), sort_keys=True) == \
        json.dumps(dict(b, taken_at=None, reason=None), sort_keys=True)


def take_lock(wait):
    os.makedirs(SESSION_DIR, exist_ok=True)
    end = time.time() + wait
    while True:
        try:
            os.mkdir(LOCK)
            return True
        except FileExistsError:
            if time.time() - mtime(LOCK) > 120:  # left by a killed run
                try:
                    os.rmdir(LOCK)
                except OSError:
                    pass
                continue
            if time.time() >= end:
                return False
            time.sleep(0.3)


def drop_lock():
    try:
        os.rmdir(LOCK)
    except OSError:
        pass


class ArrangeLock:
    """ARRANGE LOCK (same lock as arrange_lock in bin/_lib.sh): window changes (space.new, hc run into a tab,
    terminal.keep, tab.rename / move / close) happen one at a time across this process's threads and the scripts
    (the Orchestrator provider) a restore runs in parallel. Long waits (ready text, URLs, agents settling,
    placeholder shells) stay outside it; only the few seconds until a new tab shows count. Re-entrant per process.
    Taken over when its pid is gone, after 5 min, or after 1 min without a pid; after 2 min of waiting the caller
    goes on without it."""

    def __init__(self):
        self.rlock = threading.RLock()
        self.depth = 0
        self.owned = False

    @staticmethod
    def stale():
        age = time.time() - mtime(ARRANGE_LOCK)
        try:
            with open(os.path.join(ARRANGE_LOCK, "pid")) as f:
                pid = int(f.read().strip())
        except (OSError, ValueError):
            return age > 60
        if age > 300:
            return True
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            pass
        return False

    @classmethod
    def take(cls, wait=120):
        os.makedirs(SESSION_DIR, exist_ok=True)
        end = time.time() + wait
        while True:
            try:
                os.mkdir(ARRANGE_LOCK)
                try:
                    with open(os.path.join(ARRANGE_LOCK, "pid"), "w") as f:
                        f.write(str(os.getpid()))
                except OSError:
                    continue  # removed under us by a stale takeover: try again
                return True
            except FileExistsError:
                if cls.stale():
                    shutil.rmtree(ARRANGE_LOCK, ignore_errors=True)
                    continue
                if time.time() >= end:
                    return False
                time.sleep(0.2)

    def __enter__(self):
        self.rlock.acquire()
        try:
            if self.depth == 0:
                self.owned = self.take()
        except BaseException:
            self.rlock.release()
            raise
        self.depth += 1
        return self

    def __exit__(self, *exc):
        self.depth -= 1
        if self.depth == 0 and self.owned:
            shutil.rmtree(ARRANGE_LOCK, ignore_errors=True)
            self.owned = False
        self.rlock.release()
        return False


arrange = ArrangeLock()


def boot_time():
    m = re.search(r"sec = (\d+)", sh(["sysctl", "-n", "kern.boottime"], timeout=5)[1])
    return int(m.group(1)) if m else 0


def restore_lock_owner():
    """The pid in restore.lock/pid, or None (no lock, or a lock taken a moment ago)."""
    try:
        with open(os.path.join(RESTORE_LOCK, "pid")) as f:
            return int(f.read().strip())
    except (OSError, ValueError):
        return None


def restore_lock_stale():
    """A lock left by a killed run: its pid is gone, it is older than the last boot, or older than 2 h."""
    age = time.time() - mtime(RESTORE_LOCK)
    if age > RESTORE_LOCK_STALE or mtime(RESTORE_LOCK) < boot_time():
        return True
    pid = restore_lock_owner()
    if pid is None:
        return age > 60  # mkdir done, pid not written yet: give the owner a minute
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        pass
    return False


def restore_lock_mode():
    """The mode of the restore holding restore.lock: full, no-apps or apps-only."""
    try:
        with open(os.path.join(RESTORE_LOCK, "mode")) as f:
            return f.read().strip() or "full"
    except OSError:
        return "full"


def take_restore_lock(mode="full"):
    os.makedirs(SESSION_DIR, exist_ok=True)
    for _ in range(2):
        try:
            os.mkdir(RESTORE_LOCK)
            with open(os.path.join(RESTORE_LOCK, "mode"), "w") as f:
                f.write(mode)
            with open(os.path.join(RESTORE_LOCK, "pid"), "w") as f:
                f.write(str(os.getpid()))
            return True
        except FileExistsError:
            if not restore_lock_stale():
                return False
            drop_restore_lock()
    return False


def join_restore_lock(mode):
    """The other half of a split restore (--no-apps / --apps-only) joins the lock its partner holds: its pid and
    mode in restore.lock/partner, so the lock stays until the last half ends (release_restore_lock)."""
    try:
        with open(os.path.join(RESTORE_LOCK, "partner"), "w") as f:
            f.write(f"{os.getpid()} {mode}")
        return True
    except OSError:
        return False  # the owner ended meanwhile: take the lock itself


def release_restore_lock():
    """End of a restore: the owner hands the lock to a live partner, else drops it; a partner leaves it."""
    me = os.getpid()
    try:
        with open(os.path.join(RESTORE_LOCK, "partner")) as f:
            ppid, pmode = f.read().split()
            ppid = int(ppid)
    except (OSError, ValueError):
        ppid, pmode = None, None
    if restore_lock_owner() == me:
        alive = False
        if ppid and ppid != me:
            try:
                os.kill(ppid, 0)
                alive = True
            except ProcessLookupError:
                pass
            except PermissionError:
                alive = True
        if alive:
            with open(os.path.join(RESTORE_LOCK, "mode"), "w") as f:
                f.write(pmode)
            with open(os.path.join(RESTORE_LOCK, "pid"), "w") as f:
                f.write(str(ppid))
            try:
                os.remove(os.path.join(RESTORE_LOCK, "partner"))
            except OSError:
                pass
            return
        drop_restore_lock()
    elif ppid == me:
        try:
            os.remove(os.path.join(RESTORE_LOCK, "partner"))
        except OSError:
            pass


def drop_restore_lock():
    for f in ("pid", "mode", "partner"):
        try:
            os.remove(os.path.join(RESTORE_LOCK, f))
        except OSError:
            pass
    try:
        os.rmdir(RESTORE_LOCK)
    except OSError:
        pass


def exit_on(*signals):
    """End with SystemExit on these signals, so a `finally` drops the restore lock (SIGKILL still cannot)."""
    for sig in signals:
        signal.signal(sig, lambda num, _frame: sys.exit(128 + num))


def lost_entries(snap):
    """(agents, apps) a snapshot marks lost: hc keep recovery gave their terminal a new shell (crash, reboot)."""
    snap = snap if isinstance(snap, dict) else {}
    terms = [t for s in snap.get("spaces") or [] for tab in s.get("tabs") or [] for t in tab.get("terminals") or []]
    terms += [t for t in snap.get("hidden") or [] if isinstance(t, dict)]
    lost = [t for t in terms if isinstance(t, dict) and t.get("lost")]
    return sum(t.get("kind") in AGENT_KINDS for t in lost), sum(t.get("kind") == "app" for t in lost)


def unsettled(snap, prev):
    """What an app start has not brought back yet of the terminals in prev: ([addresses not shown], [addresses whose
    program is between its end and its recovery, or whose new shell still runs its start files])."""
    now = {t.get("address"): t for _, _, t in iter_terminals(snap)}
    missing, busy = [], []
    for _, _, o in iter_terminals(prev or {}):
        addr = o.get("address")
        t = now.get(addr)
        if t is None:
            if not o.get("unshown"):
                missing.append(addr)
        elif t.get("nofg") or (o.get("kind") in (*AGENT_KINDS, "app") and t["kind"] in ("shell", "app")
                               and t.get("running") and t.get("tpid") != o.get("tpid")):
            busy.append(addr)
    return missing, busy


def first_snapshot():
    """The first snapshot of an app start, taken as soon as the window is ready: a snapshot every START_POLL s until one
    shows every terminal of latest.json, none of them busy (unsettled: carry_over would take a busy new shell for one
    the user works in and forget its agent). Terminals that herdr-core no longer has for START_STILL s are gone. After
    START_MAX s the snapshot counts as it is; `_starting` then names the busy terminals, which count as lost. A provider
    that fails START_FAILS times ends the round (each try costs a whole snapshot); the next autosave starts over."""
    prev = read_json(LATEST)
    start = time.monotonic()
    picture, since, failed = None, start, 0
    while True:
        last = time.monotonic() - start >= START_MAX
        try:
            snap = take_snapshot("auto")
        except RuntimeError as e:  # window or herdr-core still starting
            failed += isinstance(e, ProviderError)
            if last or failed >= START_FAILS:
                raise
            picture = None
        else:
            missing, busy = unsettled(snap, prev)
            now = time.monotonic()
            if (missing, count_terminals(snap)) != picture:
                picture, since = (missing, count_terminals(snap)), now
            gone = now - since >= START_STILL and not any(a in snap["_live"] for a in missing)
            if last or (not busy and (not missing or gone)):
                snap["_starting"] = busy
                return snap
        time.sleep(START_POLL)


def save_snapshot(reason, me=None, starting=False):
    """Write the snapshot. Returns a one-line result. starting: the first autosave of an app start (first_snapshot;
    it waits before the lock, so another snapshot never waits for it)."""
    first = first_snapshot() if starting else None
    if not take_lock(0 if reason == "auto" else 20):
        return "busy: another snapshot is running"
    try:
        prev = read_json(LATEST)
        snap = carry_over(first or take_snapshot(reason, me), prev)
        n = count_terminals(snap)
        if reason == "auto":
            if os.path.exists(FROZEN):
                # latest.json holds the shutdown state until a restore; keep a separate copy of what runs now.
                old = read_json(AUTOSAVE)
                if not old or not same(old, snap):
                    write_json(AUTOSAVE, snap)
                return f"frozen: latest.json kept for restore; current state in {AUTOSAVE}"
            if n == 0:
                return "skip: no terminal in any tab (window still starting?)"
            pn = count_terminals(prev)
            if prev and pn >= 4 and n < pn / 2:
                # A big drop must hold for two autosaves (>= 25 s) before it replaces latest.json.
                pend = read_json(PENDING)
                if not pend or time.time() - pend.get("at", 0) > 300:
                    write_json(PENDING, {"at": time.time(), "count": n})
                    return f"held: {pn} -> {n} terminals; confirm on the next autosave"
                if time.time() - pend["at"] < 25:
                    return "held: waiting to confirm a big drop"
            if os.path.exists(PENDING):
                os.remove(PENDING)
            if prev and same(prev, snap):
                return "unchanged"
        if prev and stable(prev) != stable(snap):
            base, i = os.path.join(HISTORY, stamp()), 0
            while os.path.exists(f"{base}-{i:02d}.json"):
                i += 1
            write_json(f"{base}-{i:02d}.json", prev)
            for f in sorted(glob.glob(os.path.join(HISTORY, "*.json")))[:-HISTORY_KEEP]:
                os.remove(f)
        write_json(LATEST, snap)
        out = LATEST
        if reason == "shutdown":
            out = os.path.join(SESSION_DIR, f"shutdown-{stamp()}.json")
            write_json(out, snap)
        return f"saved: {out} ({len(snap['spaces'])} spaces, {n} terminals)"
    finally:
        drop_lock()


def resume_argv(t, fresh=False):
    """The launcher command that starts an agent entry (classify()) again: its session resumed unless fresh."""
    if t["kind"] == "claude":
        argv = ["herdr-claude"] + list(t.get("flags") or [])
        if t.get("mode"):
            argv += ["--permission-mode", t["mode"]]
        if t.get("session") and not fresh:
            argv += ["--resume", t["session"]]
        return argv
    if t["kind"] == "codex":
        argv = ["herdr-codex"] + list(t.get("flags") or [])
        if "--no-daemon" not in argv:
            argv.insert(1, "--no-daemon")
        if t.get("session") and not fresh:
            argv += ["resume", t["session"]]
        return argv
    return None


INPUT_MARK = {"claude": "❯", "codex": "›"}
EMPTY_INPUT = re.compile(r'^(Try "|Ask Codex to do anything|Implement \{feature\})')


def input_draft(screen, kind):
    """Text left in an agent's input box (Claude `❯`, Codex `›`: the last such line); "" when empty or unknown."""
    mark = INPUT_MARK.get(kind)
    rows = [ANSI.sub("", x).strip() for x in (screen or "").splitlines()]
    box = [x for x in rows if mark and x.startswith(mark)]
    text = box[-1][1:].strip() if box else ""
    return "" if EMPTY_INPUT.search(text) else text


# A first paint from `hc attach --observe` ends with the core's status fact (OSC 7501), sent right after the cursor.
PAINT_END = re.compile(rb"\x1b\]7501;[^\x07\x1b]*(?:\x07|\x1b\\)")
QUERY_ANSWERS = (b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\\x1b]11;rgb:0000/0000/0000\x1b\\\x1b]12;rgb:ffff/ffff/ffff\x1b\\"
                 b"\x1b[6;20;10t\x1b[?62;22c")


def styled_screen(addr, cols=None, rows=None, timeout=1.5):
    """The first paint of a live terminal with its colours and cursor (`hc attach --observe`: watch only, it never
    types or resizes), as bytes; None when it cannot be read. hc gets a pty of the terminal's own size."""
    if not cols or not rows:
        g = hc_get(addr) or {}
        cols, rows = g.get("cols") or 160, g.get("rows") or 50
    env = {k: v for k, v in CLEAN_ENV.items() if k != "HC_TERMINAL_ID"}
    try:
        master, slave = os.openpty()
    except OSError:
        return None
    p, buf, answered = None, b"", False
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", int(rows), int(cols), 0, 0))
        p = subprocess.Popen([HC, "attach", "--observe", addr], stdin=slave, stdout=slave, stderr=slave, env=env,
                             start_new_session=True, close_fds=True)
        os.close(slave)
        slave = None
        end = time.time() + timeout
        while time.time() < end:
            r, _, _ = select.select([master], [], [], 0.05)
            if r:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                buf += chunk
                if not answered and b"\x1b[c" in buf:
                    # hc asks its own terminal for colours, cell size and device attributes first and waits ~0.5 s
                    # for answers: give them at once (an observer types nothing into the program).
                    os.write(master, QUERY_ANSWERS)
                    answered = True
                if b"\x1b[2J" in buf and PAINT_END.search(buf, buf.find(b"\x1b[2J")):
                    break
            elif p.poll() is not None:
                break
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    finally:
        if p and p.poll() is None:
            p.kill()  # a watch-only client: its connection simply ends (SIGTERM takes hc ~0.6 s)
            p.wait()
        for fd in (master, slave):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
    start = buf.find(b"\x1b[2J")
    if start < 0:
        return None
    m = PAINT_END.search(buf, start)
    return buf[:m.end()] if m else None


ESC_SEQ = re.compile(r"\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)?|P[^\x1b]*(?:\x1b\\)?|[()*+].|.)",
                     re.S)


def paint_screen(paint):
    """A first paint (styled_screen) laid out: ({row: {col: (char, fg, dim)}}, (cursor row, cursor col)), 1-based.
    fg is None for the default colour, else ("rgb", r, g, b) / ("idx", n). Only what a paint uses: CUP, CHA, CUF /
    CUB / CUU / CUD, CR, LF, ED / EL clears and SGR; other sequences are skipped."""
    s = paint.decode("utf-8", "replace") if isinstance(paint, bytes) else paint
    cells, row, col, fg, dim = {}, 1, 1, None, False
    i = 0
    while i < len(s):
        ch = s[i]
        if ch == "\x1b":
            m = ESC_SEQ.match(s, i)
            if not m:
                i += 1
                continue
            i = m.end()
            if m.group(2) is None:
                continue
            raw, final = m.group(1), m.group(2)
            if raw and raw[0] in "?<=>":
                continue
            nums = [int(x) if x.isdigit() else 0 for x in raw.split(";")] if raw else []
            n = nums[0] if nums and nums[0] else 1
            if final in "Hf":
                row, col = (nums[0] if nums and nums[0] else 1), (nums[1] if len(nums) > 1 and nums[1] else 1)
            elif final == "G":
                col = n
            elif final == "C":
                col += n
            elif final == "D":
                col = max(1, col - n)
            elif final == "A":
                row = max(1, row - n)
            elif final == "B":
                row += n
            elif final == "J" and nums[:1] in ([2], [3]):
                cells = {}
            elif final == "K":
                mode = nums[0] if nums else 0
                line = cells.get(row, {})
                for c in [c for c in line if mode == 2 or (c >= col if mode == 0 else c <= col)]:
                    del line[c]
            elif final == "m":
                fg, dim = sgr(nums or [0], fg, dim)
            continue
        i += 1
        if ch == "\r":
            col = 1
        elif ch == "\n":
            row += 1
        elif ch == "\b":
            col = max(1, col - 1)
        elif ch >= " " or ch == "\xa0":
            cells.setdefault(row, {})[col] = (ch, fg, dim)
            col += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return cells, (row, col)


def sgr(nums, fg, dim):
    """The foreground and dim state after one SGR sequence."""
    k = 0
    while k < len(nums):
        x = nums[k]
        if x == 0:
            fg, dim = None, False
        elif x == 2:
            dim = True
        elif x == 22:
            dim = False
        elif x == 39:
            fg = None
        elif 30 <= x <= 37 or 90 <= x <= 97:
            fg = ("idx", x - 30 if x < 90 else x - 82)
        elif x in (38, 48) and k + 1 < len(nums):
            if nums[k + 1] == 2 and k + 4 < len(nums):
                if x == 38:
                    fg = ("rgb", nums[k + 2], nums[k + 3], nums[k + 4])
                k += 4
            elif nums[k + 1] == 5 and k + 2 < len(nums):
                if x == 38:
                    fg = ("idx", nums[k + 2])
                k += 2
        k += 1
    return fg, dim


def greyed(fg, dim):
    """A cell drawn as a hint (Claude Code's grey prompt suggestion, rgb 153,153,153): dim, or a mid grey. Black,
    white and near-black stay text (a light or ANSI theme may draw typed text in them)."""
    if dim:
        return True
    if not fg:
        return False
    if fg[0] == "rgb":
        r, g, b = fg[1:]
        return max(r, g, b) - min(r, g, b) <= 24 and 100 <= max(r, g, b) <= 180
    return fg[1] == 8 or 242 <= fg[1] <= 250


# Chips Claude Code puts in the box for pasted text or images: a draft whatever their colour.
DRAFT_CHIP = re.compile(r"\[(Pasted text|Image)\b")


def paint_input(paint, kind):
    """The text of the input box in a first paint and whether it is only a grey suggestion: (text, suggestion).
    The suggestion test: every character but the one under the cursor is greyed (that one may carry the cursor's
    look); a text of one character is judged by its own colour. A pasted-text or image chip is always a draft."""
    mark = INPUT_MARK.get(kind)
    if not mark or not paint:
        return "", False
    cells, (crow, ccol) = paint_screen(paint)
    for row in sorted(cells, reverse=True):
        line = cells[row]
        cols = sorted(line)
        first = next((c for c in cols if line[c][0] not in " \xa0"), None)
        if first is None or line[first][0] != mark:
            continue
        body = [c for c in cols if c > first]
        text = "".join(line[c][0] for c in body).replace("\xa0", " ").strip()
        if not text:
            return "", False
        if DRAFT_CHIP.search(text):
            return text, False
        chars = [c for c in body if line[c][0] not in " \xa0"]
        judged = [c for c in chars if not (row == crow and c == ccol)] or chars
        return text, all(greyed(line[c][1], line[c][2]) for c in judged)
    return "", False


def typed_draft(addr, kind, screen=None):
    """Text the person left in an agent's input box: input_draft of its screen, without Claude Code's grey prompt
    suggestion (sessions started before NO PROMPT SUGGESTIONS show one; `hc read` has no colours, so the styled
    first paint of `hc attach --observe` decides). When that read fails the plain text counts, as before."""
    if screen is None:
        _, screen, _ = sh([HC, "read", addr, "--lines", "0"], timeout=15)
    draft = input_draft(screen, kind)
    if not draft or kind != "claude":
        return draft
    paint = styled_screen(addr)
    if paint is None:
        return draft
    text, suggestion = paint_input(paint, kind)
    if not text or EMPTY_INPUT.search(text):
        return ""  # the box is empty now
    return "" if suggestion else text


def wait_until(addr, test, seconds):
    """The terminal record once test(record) holds, polled every 0.5 s for `seconds`; None when it never does."""
    end = time.time() + seconds
    while time.time() < end:
        g = hc_get(addr) or {}
        if test(g):
            return g
        time.sleep(0.5)
    return None


OVERSEER_BUSY, OVERSEER_HELD = "its tick runs", "a shutdown or restore runs"  # bin/overseer.py relaunch
HOLD_REASONS = ("a draft is in its input box", "turn running", "waiting on the user", OVERSEER_BUSY, OVERSEER_HELD)
NO_SHELL = "no shell comes back when the agent quits (the terminal runs it directly): left running"


def claude_project_file(sid, cwd):
    """Where Claude Code keeps the transcript of session `sid` for the folder `cwd` (its project folder)."""
    return os.path.join(HOME, ".claude/projects", re.sub(r"[^A-Za-z0-9]", "-", cwd), f"{sid}.jsonl")


def relaunch(addr, message=None, interrupt=False, urgent=False, cwd=None):
    """Quit the agent in a terminal and resume its session in place (same flags, mode, model, folder), so it starts on
    the login that is live now (bin/account-rotate.py). cwd: resume it in that folder instead (an Orchestrator that
    moves to another home; a Claude transcript must already be in that folder's project, copied there first).
    interrupt: a running turn is stopped first (hc interrupt);
    message: sent once it is back; a draft in its input box holds it unless urgent. (ok, note, stopped): stopped is
    True once the agent process was ended (a failure then leaves a shell: the note names the resume command); a note in
    HOLD_REASONS means try again later. The permanent Orchestrator: a new terminal, never another cwd
    (bin/overseer.py relaunch)."""
    g = hc_get(addr)
    if not g or g.get("state") != "live":
        return False, "terminal gone", False
    status = (g.get("status") or {}).get("state")
    if status == "blocked":
        return False, "waiting on the user", False
    if status == "working" and not interrupt:
        return False, "turn running", False
    t = classify(g, None, {}, None, None)
    kind = t.get("kind")
    if kind not in AGENT_KINDS:
        return False, "no agent runs there", False
    ok, why = resumable(t)
    if not ok:
        return False, why, False
    if cwd:
        cwd = os.path.realpath(os.path.expanduser(cwd))
        if not os.path.isdir(cwd):
            return False, f"folder {cwd} is missing", False
        if kind == "claude" and not os.path.exists(claude_project_file(t["session"], cwd)):
            return False, f"no transcript of {t['session'][:8]} for {cwd}: copy it to {claude_project_file(t['session'], cwd)} first", False
    _, screen, _ = sh([HC, "read", addr, "--lines", "0"], timeout=15)
    if not urgent and typed_draft(addr, kind, screen):
        return False, "a draft is in its input box", False
    cmd = shlex.join(resume_argv(t))
    cwd = cwd or t.get("session_cwd") or t.get("cwd") or (g.get("foreground") or {}).get("cwd")
    pid = (g.get("foreground") or {}).get("pid")
    if not isinstance(pid, int) or pid <= 1:
        return False, "no agent process", False
    if not shell_returns(g):
        import overseer  # noqa: PLC0415  (bin/overseer.py imports this module: loaded only here)
        if not overseer.is_overseer(g):
            return False, NO_SHELL, False
        if cwd != (t.get("session_cwd") or t.get("cwd") or (g.get("foreground") or {}).get("cwd")):
            return False, "the permanent Orchestrator stays in its folder", False
        return overseer.relaunch(addr, message, interrupt)  # PERMANENT ORCHESTRATOR: its terminal ends with it, Herdr starts a new one
    sh([HC, "keep", addr], timeout=10)
    if not (hc_get(addr) or {}).get("keep"):
        return False, "hc keep is off: the terminal would close with the agent", False
    if interrupt:
        sh([HC, "interrupt", addr, "--timeout", "10"], timeout=20)

    def new_shell(x):
        fg = x.get("foreground") or {}
        return x.get("state") == "live" and fg.get("pid") not in (None, pid) and bool(fg.get("argv")) and is_shell(x)

    shell = None
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pid, sig) if os.getpgid(pid) == pid else os.kill(pid, sig)
        except ProcessLookupError:
            pass
        except OSError as e:
            return False, f"cannot stop the agent: {e}", False
        shell = wait_until(addr, new_shell, 10)
        if shell:
            break
    by_hand = f"resume it by hand in {addr}: {cmd}"
    if not shell:
        return False, f"the agent did not quit or no shell came back; {by_hand}", True
    import transfer  # noqa: PLC0415  (bin/transfer.py imports this module: loaded only here)
    try:
        transfer.reset_modes(shell)
    except transfer.Fail as e:
        return False, f"{e}; {by_hand}", True
    code, _, err = shell_send(addr, f": ; cd -- {shlex.quote(cwd)} && {cmd}" if cwd else cmd)
    if code:
        return False, f"resume not sent ({(err or '').strip()[:80]}); {by_hand}", True
    settle_agent(addr, kind)
    if harness_of_terminal(hc_get(addr) or {}) != kind:
        return False, f"{kind} did not start again; {by_hand}", True
    if message:
        send_submitted(addr, message)
    return True, f"resumed {t['session'][:8]}", True


# ---------------------------------------------------------------- check / diff

def resumable(t):
    """(True, "") or (False, why) for an agent entry."""
    if t["kind"] == "claude":
        if not t.get("session"):
            return False, "no session id found"
        if claude_transcript(t["session"], t.get("session_cwd")):
            return True, ""
        if t.get("unsaved"):
            return False, "transcript saving off (inherited CLAUDE_CODE_CHILD_SESSION): conversation not on disk"
        return False, "no transcript yet (no prompt sent)"
    if t["kind"] == "codex":
        if t.get("session") and codex_transcript(t["session"]):
            return True, ""
        return False, "no Codex session file found"
    if t["kind"] in RETIRED_KINDS:
        return False, RETIRED_KINDS[t["kind"]]
    return True, ""


def check(path):
    snap = read_json(path)
    if not snap:
        print(f"error: cannot read {path}", file=sys.stderr)
        return 2
    bad = 0
    for s, tab, t in iter_terminals(snap):
        if t["kind"] in RETIRED_KINDS:
            print(f"⏭️ {s['name']} / {tab['name']}: {t.get('name') or t['kind']} ({t.get('address')}): skipped: "
                  f"{RETIRED_KINDS[t['kind']]}")
        elif t["kind"] in AGENT_KINDS:
            ok, why = resumable(t)
            if not ok:
                bad += 1
                print(f"⚠️ {s['name']} / {tab['name']}: {t.get('name') or t['kind']} ({t.get('address')}, {t.get('status') or '-'}): {why}")
    if not bad:
        print("✅ every agent session can be resumed")
    return 1 if bad else 0


def preflight():
    """For a shutdown dry run: what a restore will bring back, and what it cannot."""
    snap = take_snapshot("manual")
    covered = {t.get("address") for _, _, t in iter_terminals(snap)} | {h["address"] for h in snap["hidden"]}
    snap.pop("_live", None)
    n = count_terminals(snap)
    print(f"== Restore after shutdown: {n} terminals in {len(snap['spaces'])} spaces are saved (bin/restore.sh)")
    bad = 0
    for s, tab, t in iter_terminals(snap):
        if t["kind"] in AGENT_KINDS:
            ok, why = resumable(t)
            if not ok:
                bad += 1
                print(f"  ⚠️ {s['name']} / {tab['name']}: {t.get('name') or t['kind']} ({t.get('address')}, "
                      f"{t.get('status') or '-'}): comes back as a NEW session: {why}")
        elif t["kind"] == "shell" and t.get("running"):
            print(f"  ℹ️ {s['name']} / {tab['name']}: {t.get('address')} runs {shlex.join(t['running'])}: comes back as a shell only")
    me = os.environ.get("HC_TERMINAL_ID")
    import owners  # noqa: PLC0415  (only this report needs it)
    for t in hc_live() or []:
        if t.get("name") == owners.OVERSEER:
            print(f"  ✅ {t['address']} {t['name']}: Herdr brings it back itself, with its conversation")
        elif t["address"] not in covered and t["address"] != me:
            print(f"  ℹ️ {t['address']} {t.get('name') or '-'} ({t.get('agent') or '-'}) has no tab: not restored")
    if not bad:
        print("  ✅ every agent session can be resumed")
    return 1 if bad else 0


def keys_of(snap):
    out = {}
    for s in snap["spaces"]:
        out[f"space {s['name']}"] = None
        for tab in s["tabs"]:
            if not tab.get("numbered"):
                out[f"tab {s['name']} / {tab['name']}"] = None
            for t in tab["terminals"]:
                if t["kind"] in RETIRED_KINDS:
                    continue  # never restored: not missing
                if t["kind"] in AGENT_KINDS and t.get("session"):
                    k = f"{t['kind']} {t.get('name') or ''} session {t['session']}"
                elif t.get("name"):
                    k = f"{t['kind']} {t['name']}"
                else:
                    k = f"{t['kind']} in {s['name']} at {t.get('cwd')}"
                out[k] = f"{s['name']} / {tab['name']}"
    return out


def diff(path):
    want = read_json(path)
    if not want:
        print(f"error: cannot read {path}", file=sys.stderr)
        return 2
    now = carry_over(take_snapshot("manual"), None)
    have = keys_of(now)
    # A resumed Claude session can carry a new id only if it was not resumable; match those by name / place.
    missing = [(k, v) for k, v in keys_of(want).items() if k not in have]
    for s in want["spaces"]:
        cur = next((x for x in now["spaces"] if x["name"] == s["name"]), None)
        if cur:
            a = [t["name"] for t in s["tabs"] if not t.get("numbered")]
            b = [t["name"] for t in cur["tabs"] if t["name"] in a]
            if [x for x in a if x in b] != b:
                missing.append((f"tab order in {s['name']}", " > ".join(a)))
    for k, v in missing:
        print(f"❌ {k}" + (f"  ({v})" if v else ""))
    if not missing:
        print("✅ nothing missing")
    return 1 if missing else 0


# ---------------------------------------------------------------- find (one agent session)

FIND_SKIP = ("<system-reminder", "<command-", "<local-command", "<task-notification", "[Request interrupted", "Caveat:")
PASTED_TAG = re.compile(r"</?pasted_content[^>]*>")


def live_sessions():
    """(live hc terminals, {address: hc get}, {session id: address}) of the agents running now."""
    live = hc_live()
    if live is None:
        raise RuntimeError("hc ls failed (is herdr-core running?)")
    addrs = [t["address"] for t in live]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        details = dict(zip(addrs, pool.map(hc_get, addrs)))
    sessions = {}
    for addr, g in details.items():
        if not g:
            continue
        fg = g.get("foreground") or {}
        exe = exe_of(g)
        if exe == "claude":
            sid = claude_session(fg)["session"]
        elif exe == "codex":
            sid = codex_session(fg, g.get("title"))
        else:
            continue
        if sid:
            sessions[sid] = addr
    return live, details, sessions


def snapshot_files():
    """Every saved snapshot, newest first: latest.json, autosave.json, history/ and shutdown-*.json."""
    files = [LATEST, AUTOSAVE]
    files += glob.glob(os.path.join(HISTORY, "*.json")) + glob.glob(os.path.join(SESSION_DIR, "shutdown-*.json"))
    return sorted((f for f in files if os.path.isfile(f)), key=mtime, reverse=True)


def prompt_text(content):
    """The user's own words in a transcript message (tool results, reminders and command echoes dropped)."""
    if isinstance(content, list):
        content = "\n".join(x.get("text", "") for x in content if isinstance(x, dict) and x.get("type") == "text")
    if not isinstance(content, str):
        return ""
    text = PASTED_TAG.sub("", content).strip()
    return "" if not text or text.startswith(FIND_SKIP) else text


def claude_facts(path):
    """Title, cwd and user prompts of a Claude transcript (only the lines that can hold them are parsed)."""
    r = {"title": None, "last": None, "cwd": None, "prompts": []}
    try:
        with open(path, errors="replace") as f:
            for line in f:
                if '"ai-title"' not in line and '"last-prompt"' not in line and \
                        ('"type":"user"' not in line or '"tool_result"' in line):
                    continue
                try:
                    d = json.loads(line)
                except ValueError:
                    continue
                kind = d.get("type")
                if kind == "ai-title":
                    r["title"] = d.get("aiTitle") or r["title"]
                elif kind == "last-prompt":
                    r["last"] = d.get("lastPrompt") or r["last"]
                elif kind == "user" and not d.get("isMeta"):
                    r["cwd"] = r["cwd"] or d.get("cwd")
                    text = prompt_text((d.get("message") or {}).get("content"))
                    if text:
                        r["prompts"].append(text[:2000])
    except OSError:
        pass
    return r


def codex_threads(since_ms=None, ids=()):
    """{id: facts} of the root Codex threads updated since since_ms, plus the threads named in ids."""
    paths = sorted(glob.glob(os.path.join(HOME, ".codex", "state_*.sqlite")),
                   key=lambda p: int(re.search(r"state_(\d+)", p).group(1)))
    if not paths:
        return {}
    ids = list(ids)
    try:
        import sqlite3
        db = sqlite3.connect(f"file:{paths[-1]}?mode=ro", uri=True, timeout=1)
        try:
            where = "updated_at_ms >= ?" if since_ms is not None else "0"
            if ids:
                where += f" or id in ({','.join('?' * len(ids))})"
            rows = db.execute(f"select id, cwd, name, title, first_user_message, updated_at_ms, source from threads "
                              f"where archived = 0 and ({where})",
                              ([since_ms] if since_ms is not None else []) + ids).fetchall()
        finally:
            db.close()
    except Exception:  # noqa: BLE001 - no state db / other schema: no Codex threads
        return {}
    out = {}
    for sid, cwd, name, title, first, updated, source in rows:
        if (source or "").startswith("{"):
            continue  # a sub-thread (review, subagent): not resumable on its own
        first = prompt_text(first or "")
        out[sid] = {"title": name or title or None, "last": None, "cwd": cwd, "prompts": [first[:2000]] if first else [],
                    "mtime": (updated or 0) / 1000}
    return out


def transcript_of(kind, sid, cwd=None):
    if kind == "claude":
        return claude_transcript(sid, cwd)
    if kind == "codex":
        return codex_transcript(sid)
    return None


def session_records(days):
    """{session id: record} of every agent session in the snapshots and the transcripts of the last <days> days."""
    recs = {}

    def rec(sid, kind):
        return recs.setdefault(sid, {"session": sid, "kind": kind, "cwd": None, "title": None, "last": None,
                                     "prompts": [], "mtime": 0, "transcript": None, "seen": None, "addresses": []})

    for f in snapshot_files():
        snap = read_json(f)
        if not snap or not isinstance(snap.get("spaces"), list):
            continue
        for s, tab, t in iter_terminals(snap):
            if (t.get("kind") not in AGENT_KINDS and t.get("kind") not in RETIRED_KINDS) or not t.get("session"):
                continue  # retired kinds stay findable: find shows them as skipped
            r = rec(t["session"], t["kind"])
            if t.get("address") and t["address"] not in r["addresses"]:
                r["addresses"].append(t["address"])
            if not r["seen"]:
                r["seen"] = {"file": f, "taken_at": snap.get("taken_at"), "space": s.get("name"), "tab": tab.get("name"),
                             "address": t.get("address"), "title": t.get("title")}
                r["cwd"] = t.get("session_cwd") or t.get("cwd")
                r["mtime"] = max(r["mtime"], mtime(f))
    since = time.time() - days * 86400
    for path in glob.glob(os.path.join(HOME, ".claude/projects", "*", "*.jsonl")):
        if mtime(path) >= since:
            rec(os.path.basename(path)[:-6], "claude")["transcript"] = path
    codex = codex_threads(int(since * 1000), [sid for sid, r in recs.items() if r["kind"] == "codex"])
    for sid in codex:
        rec(sid, "codex")
    for sid, r in recs.items():
        path = r["transcript"] or transcript_of(r["kind"], sid, r["cwd"])
        r["transcript"] = path
        if r["kind"] == "codex":
            facts = codex.get(sid) or {}
        elif path and r["kind"] == "claude":
            facts = claude_facts(path)
        else:
            facts = {}
        for key in ("title", "last", "cwd"):
            r[key] = facts.get(key) or r[key]
        r["prompts"] = facts.get("prompts") or []
        r["mtime"] = max(r["mtime"], facts.get("mtime") or (mtime(path) if path else 0))
    return recs


def match_score(r, query):
    """0 = no match. A session id prefix or a terminal address scores highest, then words found in the title, tab
    or last prompt, then words found only in the other prompts."""
    q = query.strip().lower()
    if not q:
        return 0
    if re.fullmatch(r"[0-9a-f-]{6,}", q) and r["session"].startswith(q):
        return 100
    if q in r["addresses"]:
        return 90
    seen = r["seen"] or {}
    strong = " ".join(x or "" for x in (r["title"], seen.get("tab"), seen.get("title"), r["last"])).lower()
    hay = strong + " " + " ".join(r["prompts"]).lower()
    words = q.split()
    if not all(w in hay for w in words):
        return 0
    return 10 + sum(w in strong for w in words)


def clip(text, n=120):
    text = " ".join((text or "").split())
    return text if len(text) <= n else text[:n - 1] + "…"


def when(ms):
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(ms / 1000)) if ms else "?"


def find(argv):
    def arg(flag, default):
        if flag in argv:
            i = argv.index(flag)
            if i + 1 >= len(argv):
                raise SystemExit(f"{flag} needs a value")
            value = argv[i + 1]
            del argv[i:i + 2]
            return value
        return default
    try:
        days, limit = float(arg("--days", 7)), int(arg("--limit", 10))
    except ValueError:
        print("--days and --limit need numbers", file=sys.stderr)
        return 2
    as_json = "--json" in argv
    query = " ".join(a for a in argv if a != "--json")
    if not query:
        print("usage: session.py find <words | session id prefix | terminal address> [--days N] [--limit N] [--json]",
              file=sys.stderr)
        return 2
    recs = session_records(days)
    try:
        _, _, live = live_sessions()
    except RuntimeError as e:
        print(f"⚠️ {e}: live state unknown, do not restore until hc answers", file=sys.stderr)
        live = {}
    me = os.environ.get("HC_TERMINAL_ID")
    hits = [(match_score(r, query), r) for r in recs.values()]
    hits = [(s, r) for s, r in hits if s]
    hits.sort(key=lambda x: (bool(me) and live.get(x[1]["session"]) == me, -x[0], -x[1]["mtime"]))
    rows = []
    for score, r in hits[:limit]:
        seen = r["seen"] or {}
        addr = live.get(r["session"])
        state = {"live": bool(addr), "address": addr, "this_terminal": bool(addr and addr == me)}
        if not addr and seen.get("address"):
            g = hc_get(seen["address"]) or {}
            if g.get("state") == "finished":
                state.update(ended=when(g.get("finished_ms")), reason=g.get("reason"))
        prompts = r["prompts"]
        rows.append({"session": r["session"], "harness": r["kind"], "score": score,
                     "skipped": RETIRED_KINDS.get(r["kind"]),
                     "title": r["title"] or seen.get("title"), "cwd": r["cwd"],
                     "where": f"{seen['space']} / {seen['tab']}" if seen else None,
                     "last_seen": seen.get("taken_at"), "snapshot": seen.get("file"), "old_address": seen.get("address"),
                     "addresses": r["addresses"], "transcript": r["transcript"], "state": state,
                     "first_prompt": clip(prompts[0]) if prompts else None,
                     "last_prompt": clip(r["last"] or (prompts[-1] if prompts else None))})
    if as_json:
        print(json.dumps(rows, indent=1))
        return 0 if rows else 1
    if not rows:
        print(f"no session matches {query!r} (snapshots + transcripts of the last {days:g} days; try fewer words "
              f"or --days 30)")
        return 1
    for i, x in enumerate(rows, 1):
        st = x["state"]
        if x["skipped"]:
            mark = f"⏭️ skipped: {x['skipped']}"
        elif st["live"]:
            mark = f"✅ live {st['address']}" + (" (this terminal)" if st["this_terminal"] else "")
        else:
            mark = "🛑 not running" + (f" (ended {st['ended']}, {st['reason']})" if st.get("ended") else "")
        print(f"{i}. {mark} · {x['harness']} {x['session']}")
        print(f"   title: {x['title'] or '-'}")
        if x["where"]:
            print(f"   tab:   {x['where']} (last seen {x['last_seen']}, {os.path.relpath(x['snapshot'], SESSION_DIR)}"
                  + (f", was {x['old_address']}" if x["old_address"] else "") + ")")
        else:
            print("   tab:   - (in no snapshot: restore puts it in a new tab)")
        print(f"   cwd:   {x['cwd'] or '-'}")
        if x["first_prompt"]:
            print(f"   first: {x['first_prompt']}")
        if x["last_prompt"] and x["last_prompt"] != x["first_prompt"]:
            print(f"   last:  {x['last_prompt']}")
        if not st["live"] and not x["skipped"]:
            print(f"   restore: python3 bin/session.py restore --session {x['session']} --dry-run")
    return 0


def session_snapshot(snap, sid):
    """snap cut down to the one agent terminal of session sid (its space and tab kept), or None."""
    for s, tab, t in iter_terminals(snap):
        if (t.get("kind") in AGENT_KINDS or t.get("kind") in RETIRED_KINDS) and t.get("session") == sid:
            one = {k: v for k, v in snap.items() if k not in ("spaces", "hidden", "debug_chrome", "focus")}
            one.update(spaces=[dict(s, tabs=[dict(tab, terminals=[t])])], hidden=[], debug_chrome=None, focus=None)
            return one
    return None


def resolve_session(query, files):
    """The full session id for an id or a unique id prefix (snapshots, then transcript file names)."""
    q = query.strip().lower()
    if re.fullmatch(UUID, q):
        return q, None
    if not re.fullmatch(r"[0-9a-f-]{6,}", q):
        return None, f"{query!r} is not a session id (find it with: session.py find <words>)"
    found = set()
    for f in files:
        for _, _, t in iter_terminals(read_json(f) or {}):
            if (t.get("session") or "").startswith(q):
                found.add(t["session"])
    for pattern in (os.path.join(HOME, ".claude/projects", "*", f"{q}*.jsonl"),
                    os.path.join(HOME, ".codex/sessions", "*", "*", "*", f"rollout-*{q}*.jsonl")):
        for path in glob.glob(pattern):
            m = re.search(UUID, os.path.basename(path))
            if m and m.group(0).startswith(q):
                found.add(m.group(0))
    if len(found) == 1:
        return found.pop(), None
    return None, (f"no session starts with {q}" if not found else
                  f"{q} matches {len(found)} sessions: {', '.join(sorted(found))}")


def synth_snapshot(sid):
    """A one-terminal snapshot built from the transcript of a session that is in no snapshot: its folder, mode,
    the models.json flags of its harness, the space whose folder is its cwd (else the Orchestrator space), a tab
    named after it."""
    kind, path = next(((k, p) for k in AGENT_KINDS for p in [transcript_of(k, sid)] if p), (None, None))
    if not kind:
        return None
    facts = claude_facts(path) if kind == "claude" else codex_threads(ids=[sid]).get(sid) or {}
    home = integration.ORCHESTRATOR_DIR or HOME
    cwd = facts.get("cwd") or home
    mode = None
    if kind == "claude":
        mode = last_match(path, r'"permissionMode":"([A-Za-z]+)"')
        mode = MODE_ALIASES.get(mode, mode)
        mode = mode if mode in CLAUDE_MODES else None
    spaces = (herdr_ls() or {}).get("spaces", [])
    clone = clone_of(cwd)
    space = next((s for s in spaces if clone and s.get("name") == clone[0]), None) or \
        next((s for s in spaces if (s.get("folder") or "").rstrip("/") == cwd.rstrip("/")
              and not is_app_space(s.get("name", ""))), None)
    space = {"name": space["name"], "folder": space.get("folder")} if space else \
        {"name": clone[0], "folder": cwd} if clone else \
        {"name": ORC_SPACES[0] if ORC_SPACES and integration.in_orchestrator_home(cwd) else
         (os.path.basename(cwd.rstrip("/")) or "restored").lower(), "folder": cwd}
    words = " ".join(re.findall(r"[a-z0-9]+", (facts.get("title") or "").lower())[:3]) or "resumed session"
    name = f"[{clone[1]}] {words}" if clone and clone[1] else words
    taken = {tab.get("name") for s in spaces if s.get("name") == space["name"] for tab in s.get("tabs", [])}
    base, n = name, 2
    while name in taken:  # never join a tab that already holds terminals
        name, n = f"{base} {n}", n + 1
    t = {"address": None, "name": None, "cwd": cwd, "session_cwd": cwd, "parent": None, "status": "done",
         "title": facts.get("title"), "kind": kind, "session": sid, "mode": mode, "flags": models.harness_args(kind),
         "orc": integration.in_orchestrator_home(cwd)}
    tab = {"name": name, "terminals": [t]}
    return {"taken_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "reason": "built from the transcript", "orchestrator": None,
            "spaces": [dict(space, tabs=[tab])], "hidden": [], "debug_chrome": None, "focus": None}


CLONE_INFO = {}  # clone-info answers of this run, one provider call per folder


def clone_info(cwd, since=None):
    """The Orchestrator provider's facts on a folder (`clone-info --path <dir> [--since <time>]`): {"space": task space,
    "role": tab prefix word, "released": why the folder no longer holds the task saved at <time>}; {} with none."""
    args = ["clone-info", "--path", os.path.realpath(cwd)] + (["--since", str(since)] if since else [])
    key = tuple(args)
    if key not in CLONE_INFO:
        data = integration.provider_json(args, default={}, timeout=30)
        CLONE_INFO[key] = data if isinstance(data, dict) else {}
    return CLONE_INFO[key]


def clone_of(cwd):
    """(task space, role word or None) of a task folder, from the Orchestrator provider, else None."""
    info = clone_info(cwd)
    return (info["space"], info.get("role") or None) if isinstance(info.get("space"), str) and info["space"] else None


def clone_released(cwd, taken_at):
    """Why a saved agent's folder no longer holds its task (e.g. reused for another one), from the provider, else None.
    taken_at: when the snapshot was saved."""
    why = clone_info(cwd, taken_at).get("released")
    return why if isinstance(why, str) and why else None


def session_source(query, src=None):
    """(one-terminal snapshot, where it came from, error) for restore --session."""
    files = [src] if src else snapshot_files()
    sid, err = resolve_session(query, files)
    if err:
        return None, None, err
    for f in files:
        snap = read_json(f)
        one = session_snapshot(snap, sid) if snap and isinstance(snap.get("spaces"), list) else None
        if one:
            return one, f, None
    if src:
        return None, None, f"session {sid} is not in {src}"
    one = synth_snapshot(sid)
    if not one:
        return None, None, f"session {sid}: no transcript found (Claude or Codex)"
    return one, f"transcript {transcript_of(one['spaces'][0]['tabs'][0]['terminals'][0]['kind'], sid)}", None


# ---------------------------------------------------------------- restore

class Restore:
    def __init__(self, snap, dry=False, only=None, apps=True, chrome=True, select=True, single=False, apps_only=False):
        self.snap, self.dry, self.only, self.apps, self.chrome, self.select = snap, dry, only, apps, chrome, select
        self.single = single  # restore --session: one terminal, the other tabs keep their order
        self.apps_only = apps_only  # restore --apps-only: apps (the provider's `restore-apps`); no spaces, agents or Chrome
        self.lock = threading.Lock()  # rows and shared sets: apps, agents and placeholders restore in parallel
        self.placeholders = []  # space ids whose placeholder tab goes at the end (drop_placeholders)
        self.me = os.environ.get("HC_TERMINAL_ID")
        self.old_me = snap.get("orchestrator")
        self.rows = []
        self.procs = []  # provider runs (restore-apps) still going
        self.started = []  # (address, entry, resumed) of agents started or resumed here
        self.repins = {}
        self.used_tabs = set()
        self.space_ids = {}
        self.sid_of = {}
        self.live_addrs = set()
        self.shells_by = None  # when the wait for busy recovered shells ends (ready_shell)

    def kept_parent(self, t):
        """restore --session: a worker goes back to its saved Orchestrator while that one is live."""
        return self.single and t.get("parent") and t["parent"] != self.me and t["parent"] in self.live_addrs

    def row(self, emoji, what, note=""):
        with self.lock:
            self.rows.append((emoji, what, note))
            print(f"{emoji} {what}" + (f"  {note}" if note else ""), flush=True)

    def parallel(self, fn, items, workers=8, label=str):
        """fn(item) for every item at once (at most `workers` threads); a failure is a ❌ row named label(item),
        the rest go on."""
        items = list(items)
        if len(items) <= 1:
            pool = None
        else:
            pool = concurrent.futures.ThreadPoolExecutor(max_workers=min(workers, len(items)))
        try:
            futures = [(i, pool.submit(fn, i)) if pool else (i, None) for i in items]
            for i, f in futures:
                try:
                    if f:
                        f.result()
                    else:
                        fn(i)
                except Exception as e:  # noqa: BLE001 - report every failure, go on with the rest
                    self.row("❌", label(i)[:80], f"{e}")
        finally:
            if pool:
                pool.shutdown(wait=True)

    # -- live state
    def live_index(self):
        live, details, sessions = live_sessions()
        names = {t["name"]: t["address"] for t in live if t.get("name")}
        self.sid_of = {a: sid for sid, a in sessions.items()}
        self.live_addrs = set(details)
        shown = {}
        for s in (herdr_ls() or {}).get("spaces", []):
            for tab in s.get("tabs", []):
                for x in tab.get("terminals", []):
                    shown[x.get("terminal")] = (s["id"], tab["id"], s.get("name"), tab.get("name"))
        return names, sessions, details, shown

    # -- apps, proxies, debug Chrome: the Orchestrator provider (restore-apps), rows streamed into this report
    def provider_stage(self, part, label, names, details):
        """`<provider> restore-apps --part <part> --json`, fed this restore's snapshot and live view on stdin; each
        of its rows becomes a row here. No provider registered: one ⏭️ row, nothing restored."""
        if not integration.has_provider():
            self.row("⏭️", label, "no Orchestrator provider registered: not restored")
            return
        payload = json.dumps({"snapshot": self.snap, "dry": self.dry, "only": self.only, "names": names,
                              "details": details}, ensure_ascii=False)
        try:
            proc = subprocess.Popen([integration.PROVIDER, "restore-apps", "--part", part, "--json"],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, encoding="utf-8", errors="replace")
        except OSError as e:
            self.row("❌", label, f"provider restore-apps did not start: {e}")
            return
        with self.lock:
            self.procs.append(proc)
        tail = []
        try:
            try:
                proc.stdin.write(payload)
                proc.stdin.close()
            except BrokenPipeError:
                pass
            for line in proc.stdout:
                try:
                    row = json.loads(line).get("row")
                except (ValueError, AttributeError):
                    row = None
                if isinstance(row, list) and len(row) == 3:
                    self.row(*(str(x) for x in row))
                elif line.strip():
                    tail = (tail + [line.strip()])[-5:]
            code = proc.wait()
        except BaseException:  # a signal or failure here: the provider run ends with this restore
            if proc.poll() is None:
                proc.terminate()
            raise
        finally:
            proc.stdout.close()
            with self.lock:
                self.procs.remove(proc)
        if code != 0:
            self.row("❌", label, f"provider restore-apps failed (exit {code}): " + " / ".join(tail)[-200:])

    def restore_apps(self, names, details):
        """App terminals in the start order of the Orchestrator provider's `restore-apps`."""
        self.provider_stage("apps", "apps", names, details)

    def stop_procs(self):
        """A restore that ends early (SIGTERM / SIGINT through exit_on) ends its provider runs too."""
        with self.lock:
            procs = list(self.procs)
        for proc in procs:
            try:
                proc.terminate()
            except OSError:
                pass

    # -- agents, shells
    def command_for(self, t, fresh=False):
        return resume_argv(t, fresh)

    @staticmethod
    def folder_for(t, fresh):
        """The folder an entry starts in: a resumed Claude session's own one, else the terminal's."""
        return t.get("session_cwd") if t["kind"] == "claude" and not fresh and t.get("session_cwd") else t.get("cwd")

    def line_in_place(self, t, g, cmd, fresh):
        """The line typed into a live shell to start cmd there, from the entry's folder when the shell is elsewhere."""
        line, folder, here = shlex.join(cmd), self.folder_for(t, fresh), g.get("cwd")
        if not os.path.isdir(folder or "") or (here and os.path.realpath(here) == os.path.realpath(folder)):
            return line
        return f": ; cd -- {shlex.quote(folder)} && {line}"

    def ready_shell(self, addr, g):
        """hc get of a lost agent's terminal once its new shell is idle: it may still run its start files. All of them
        share one wait of SHELL_READY s."""
        if self.dry or idle_shell(g) or agent_exe(g):
            return g
        self.shells_by = self.shells_by or time.time() + SHELL_READY
        left = self.shells_by - time.time()
        return (wait_until(addr, idle_shell, left) if left > 0 else hc_get(addr)) or g

    @staticmethod
    def own_terminal(t, g):
        """True when the live unnamed terminal at an unnamed entry's address is the entry's own and can stand for it. An
        agent entry whose terminal moved to another folder and now runs something else gets a new terminal."""
        if g.get("name") or not same_terminal(t, g.get("created_ms"), g.get("cwd")):
            return False
        if t["kind"] not in AGENT_KINDS or g.get("cwd") == t.get("cwd") or is_shell(g):
            return True
        return bool(t.get("lost")) and not agent_exe(g)  # its new shell may still run its start files (ready_shell)

    def ensure_space(self, s):
        name = s["name"]
        if name in self.space_ids:
            return self.space_ids[name]
        for x in (herdr_ls() or {}).get("spaces", []):
            if x.get("name") == name:
                self.space_ids[name] = x["id"]
                return x["id"]
        if self.dry:
            return None
        with arrange:  # looked up again under the lock: a script running beside the restore may have made it
            for x in (herdr_ls() or {}).get("spaces", []):
                if x.get("name") == name:
                    self.space_ids[name] = x["id"]
                    return x["id"]
            folder = s.get("folder") if s.get("folder") and os.path.isdir(s["folder"]) else WORKSPACE
            do("space.new", name=name, folder=folder, tab=PLACEHOLDER_TAB)
            for _ in range(30):
                for x in (herdr_ls() or {}).get("spaces", []):
                    if x.get("name") == name:
                        self.space_ids[name] = x["id"]
                        return x["id"]
                time.sleep(0.3)
        raise RuntimeError(f"space {name} not found after creating it")

    def find_tab(self, sid, name):
        """An existing, not yet used tab with this name (never by number: numbers shift)."""
        if not sid or numbered(name):
            return None
        for s in (herdr_ls() or {}).get("spaces", []):
            if s["id"] == sid:
                for tab in s.get("tabs", []):
                    if tab.get("name") == name and tab["id"] not in self.used_tabs:
                        return tab["id"]
        return None

    @staticmethod
    def tab_of(addr):
        for s in (herdr_ls() or {}).get("spaces", []):
            for tab in s.get("tabs", []):
                if any(x.get("terminal") == addr for x in tab.get("terminals", [])):
                    return s["id"], tab["id"]
        return None, None

    def wait_tab(self, addr):
        for _ in range(30):
            sid, tid = self.tab_of(addr)
            if tid:
                return sid, tid
            time.sleep(0.3)
        return None, None

    def run_terminal(self, t, sid, tid, cwd, fresh):
        args = [HC, "run", "--bg", "--json", "--keep", "--cwd", cwd, "--label", f"herdr.space={sid}"]
        if tid:
            args += ["--label", f"herdr.tab={tid}"]
        if t.get("name"):
            args += ["--name", t["name"]]
        # no self.me (bin/closed.py reopen, started by a mod): a named agent still goes back under its live parent
        child = t["kind"] in AGENT_KINDS and t.get("name") and (self.me or self.kept_parent(t))
        if child and self.kept_parent(t):
            args += ["--parent", t["parent"], "--outlive-parent"]
        else:
            args += ["--outlive-parent"] if child else ["--no-parent"]
        if t["kind"] in AGENT_KINDS:
            args += ["--label", f"agent.harness={t['kind']}"]
        cmd = self.command_for(t, fresh)
        if cmd:
            args += ["--"] + cmd
        code, out, err = sh(args, timeout=60)
        if code != 0:
            raise RuntimeError((err or out).strip()[-300:])
        m = re.search(r'"address"\s*:\s*"([^"]+)"', out)
        if not m:
            raise RuntimeError(f"no address in hc run output: {out.strip()[:200]}")
        return m.group(1)

    def show_terminal(self, addr, sid, tid):
        """Give a live terminal that has no pane a place again: right of a terminal in its tab, else a new tab."""
        anchor = None
        for s in (herdr_ls() or {}).get("spaces", []):
            if s["id"] != sid:
                continue
            for tab in s.get("tabs", []):
                if tid and tab["id"] != tid:
                    continue
                if tab.get("terminals"):
                    anchor = tab["terminals"][0].get("terminal")
                    break
        if not anchor:
            return False
        try:
            do("pane.focus", terminal=anchor)
            do("terminal.keep", terminal=addr, place="right" if tid else "tab")
        except RuntimeError:
            try:
                do("terminal.keep", terminal=addr)
            except RuntimeError:
                return False
        return True

    def restore_space(self, s, names, sessions, details, shown):
        if is_app_space(s["name"]):
            return  # app terminals only: restore_apps
        if s.get("machine"):
            self.row("⚠️", f"space {s['name']}", f"on machine {s['machine']}: not restored (remote), start it by hand")
            return
        sid = self.space_ids.get(s["name"])
        for tab in s["tabs"]:
            where = f"{s['name']} / {tab['name']}"
            tid = None
            for t in tab["terminals"]:
                label = t.get("name") or ("orc session" if t.get("orc") else t["kind"])
                if t.get("self"):
                    label += " (Orchestrator at snapshot time)"
                if t["kind"] == "app":
                    continue
                if t["kind"] in RETIRED_KINDS:
                    self.row("⏭️", f"{where}: {label}", f"skipped: {RETIRED_KINDS[t['kind']]}")
                    continue
                # 1. Already running (same session anywhere, or the same named terminal with its program).
                if t["kind"] in AGENT_KINDS and t.get("session") in sessions:
                    addr = sessions[t["session"]]
                    self.row("✅", f"{where}: {label}", f"already running ({addr})")
                    if addr in shown and shown[addr][2] == s["name"]:
                        tid = tid or shown[addr][1]
                    continue
                addr = names.get(t["name"]) if t.get("name") else None
                if not addr and not t.get("name") and t.get("address") in details:
                    g = details[t["address"]] or {}
                    w = (g.get("labels") or {}).get("where", "")
                    if self.own_terminal(t, g) and (w == where or t.get("unshown") or t.get("lost")):
                        addr = t["address"]
                if addr:
                    g = details.get(addr) or {}
                    cmd = self.command_for(t)
                    was_shown = addr in shown
                    if not was_shown:
                        if self.dry:
                            self.row("👁", f"{where}: {label}", f"{addr} runs without a pane: show it again")
                        else:
                            sid = sid or self.ensure_space(s)
                            with arrange:
                                ok = self.show_terminal(addr, sid, tid)
                                if ok:
                                    nsid, ntid = self.wait_tab(addr)
                                    shown[addr] = (nsid, ntid, s["name"], tab["name"])
                                    if not tid and ntid and not tab.get("numbered"):
                                        try:
                                            do("tab.rename", id=ntid, name=tab["name"])
                                        except RuntimeError:
                                            pass
                            self.row("👁" if ok else "⚠️", f"{where}: {label}",
                                     f"{addr} shown again" if ok else f"{addr} runs without a pane (herdr-app do terminal.keep --terminal {addr})")
                    if cmd and t.get("lost"):
                        g = self.ready_shell(addr, g)
                    if cmd and (idle_shell(g) if t.get("lost") else is_shell(g)):
                        ok, why = resumable(t)
                        line = self.line_in_place(t, g, self.command_for(t, fresh=not ok), fresh=not ok)
                        if self.dry:
                            self.row("🔁", f"{where}: {label}", ("resume in place: " if ok else f"NEW session in place ({why}): ") + line)
                        else:
                            shell_send(addr, line)
                            self.started.append((addr, t, ok))
                            self.row("🔁", f"{where}: {label}", f"resumed in place ({t.get('mode') or 'default mode'})" if ok
                                     else f"🟡 NEW session in place: {why}; brief it again")
                    elif t["kind"] in AGENT_KINDS and t.get("session") and self.sid_of.get(addr) \
                            and self.sid_of[addr] != t["session"]:
                        self.row("⚠️", f"{where}: {label}", f"name {t['name']} is used by another live session "
                                 f"({addr}, {self.sid_of[addr]}); saved session {t['session']} not restored")
                    elif cmd and t.get("lost") and not agent_exe(g):
                        ok, _ = resumable(t)
                        self.row("⚠️", f"{where}: {label}", f"not resumed: no idle shell in {addr} (it runs "
                                 f"{exe_of(g) or 'nothing yet'}). From {self.folder_for(t, not ok)} run: "
                                 + shlex.join(self.command_for(t, fresh=not ok)))
                    elif was_shown:
                        self.row("✅", f"{where}: {label}", f"already running ({addr})")
                    if addr in shown and shown[addr][2] == s["name"]:
                        tid = tid or shown[addr][1]
                    continue
                # 2. Start it.
                fresh = False
                if t["kind"] in AGENT_KINDS:
                    ok, why = resumable(t)
                    fresh = not ok
                    note = (f"resume {t['session']}" + (f", {t['mode']}" if t.get("mode") else "")) if ok else \
                        f"🟡 NEW session: {why}; brief it again"
                else:
                    note = "shell" + (f" (was running: {shlex.join(t['running'])}; not rerun)" if t.get("running") else "")
                cwd = self.folder_for(t, fresh)
                if not os.path.isdir(cwd or ""):
                    alt = nearest_dir(cwd)
                    note += f"  ⚠️ folder {cwd} is gone: starts in {alt}"
                    cwd = alt
                elif t["kind"] in AGENT_KINDS and (moved := clone_released(cwd, self.snap.get("taken_at"))):
                    note += f"  ⚠️ {moved}"
                if self.dry:
                    self.row("🚀", f"{where}: {label}", note)
                    continue
                try:
                    sid = sid or self.ensure_space(s)
                    with arrange:
                        tid = tid or self.find_tab(sid, tab["name"])
                        new = self.run_terminal(t, sid, tid, cwd, fresh)
                        if not tid:
                            _, tid = self.wait_tab(new)
                            if tid and not tab.get("numbered"):
                                try:
                                    do("tab.rename", id=tid, name=tab["name"])
                                except RuntimeError as e:
                                    self.row("⚠️", where, f"tab rename failed: {e}")
                except Exception as e:  # noqa: BLE001 - report every failure, go on with the rest
                    self.row("❌", f"{where}: {label}", str(e))
                    continue
                if t["kind"] in AGENT_KINDS:
                    self.started.append((new, t, not fresh))
                self.row("🚀", f"{where}: {label}", note)
            if tid:
                self.used_tabs.add(tid)
                if tab.get("pinned"):
                    self.repins[tid] = sid
        if sid and not self.dry and sid not in self.placeholders:
            self.placeholders.append(sid)  # dropped at the end, all spaces at once (drop_placeholders)

    def drop_placeholders(self):
        self.parallel(self.drop_placeholder, self.placeholders, label=lambda sid: f"placeholder tab of {sid}")

    def drop_placeholder(self, sid):
        """Same as drop_placeholder_tab in _lib.sh: the placeholder shell opens in the space folder, where the
        ~/.zshrc start hook may be running; a tab.close (SIGHUP) mid-run can leave the files it writes half done.
        Each shell gets ` exit` typed (it runs at the prompt, after the hook); tab.close only for a tab left
        open once its shells ended. A shell still live after 60 s keeps its tab."""
        for s in (herdr_ls() or {}).get("spaces", []):
            if s["id"] != sid or len(s.get("tabs", [])) < 2:
                continue
            for tab in s["tabs"]:
                terms = [x.get("terminal") for x in tab.get("terminals", []) if x.get("terminal")]
                if tab.get("name") != PLACEHOLDER_TAB or not all(
                        not x.get("name") and not x.get("app") for x in tab.get("terminals", [])):
                    continue
                for t in terms:
                    sh([HC, "keys", t, "space", "e", "x", "i", "t", "enter"])
                end = time.time() + 60 * max(1, len(terms))
                while time.time() < end and any((hc_get(t) or {}).get("state") == "live" for t in terms):
                    time.sleep(0.3)
                if any((hc_get(t) or {}).get("state") == "live" for t in terms):
                    return
                with arrange:
                    if any(x["id"] == tab["id"] for sp in (herdr_ls() or {}).get("spaces", []) for x in sp.get("tabs", [])):
                        try:
                            do("tab.close", id=tab["id"], confirmed=True)
                        except RuntimeError:
                            pass
                return

    def settle_agents(self):
        """Trust dialogs and Codex update prompts of the agents started here, all at once (each waits up to 60 s)."""
        def settle(x):
            addr, t, _ = x
            who = t.get("name") or addr
            settle_agent(addr, t["kind"], lambda e, note: self.row(e, who, note))
        self.parallel(settle, self.started, label=lambda x: x[1].get("name") or x[0])

    def finish_agents(self):
        """The continue message for agents that were working (after settle_agents and the apps), and notes."""
        for addr, t, resumed in self.started:
            who = t.get("name") or addr
            if not resumed:
                continue
            if t.get("status") == "working" and not t.get("self"):
                msg = "Your session was interrupted by a restart and has been resumed. Pick up exactly where you left off."
                if t.get("name") and self.me and not t.get("orc") and not self.kept_parent(t):
                    msg += f' The Orchestrator is now {self.me}: report with hc send {self.me} "<one line, at most 300 characters; longer results in your report file, its path at the end>" when done or stuck.'
                code, err = send_submitted(addr, msg)
                if code == 0:
                    self.row("▶️", who, "was working: told to continue")
                else:
                    self.row("🟡", who, f"was working; continue message not sent ({err.strip()[:120]}): tell it by hand")
            elif t.get("status") == "blocked":
                self.row("🟡", who, f"was waiting on you: {t.get('status_msg') or 'blocked'} (plan / permission: in its tab; question: Questions relay)")
            if t.get("name") and self.old_me and self.me and self.old_me != self.me and t.get("status") != "working" \
                    and not self.kept_parent(t) \
                    and t.get("parent") == self.old_me:
                self.row("ℹ️", who, f"reports to the old Orchestrator address {self.old_me}: tell it {self.me} with your next message")

    def reorder(self):
        with arrange:
            self.reorder_now()

    def reorder_now(self):
        want = [s["name"] for s in self.snap["spaces"]]
        saved = [n for n in self.snap.get("space_order") or [] if isinstance(n, str)]
        if saved:  # SPACE ORDER: the dragged order first, spaces it does not name after them in snapshot order
            rank = {n: i for i, n in reversed(list(enumerate(saved)))}
            want.sort(key=lambda n: rank.get(n, len(saved)))
        if not self.only:
            for i, name in enumerate(want):
                s = next((x for x in (herdr_ls() or {}).get("spaces", []) if x.get("name") == name), None)
                if s:
                    try:
                        do("space.move", id=s["id"], index=i + 1)
                    except RuntimeError:
                        pass
        for ws in self.snap["spaces"]:
            if self.only and ws["name"] != self.only:
                continue
            s = next((x for x in (herdr_ls() or {}).get("spaces", []) if x.get("name") == ws["name"]), None)
            if not s:
                continue
            ids, seen = [], set()
            for wt in ws["tabs"]:
                if wt.get("numbered"):
                    continue
                for t in s.get("tabs", []):
                    if t.get("name") == wt["name"] and t["id"] not in seen:
                        ids.append(t["id"])
                        seen.add(t["id"])
                        break
            for i, tid in enumerate(ids):
                try:
                    do("tab.move", id=tid, index=i + 1)
                except RuntimeError:
                    pass

    def hand_order(self):
        """SPACE ORDER: tab-namer takes these names as the Spaces list order when its shared order is empty (a fresh
        install or a reset shared.json) and drops the file (herdr-mods/tab-namer/main.js adoptOrder)."""
        saved = [n for n in self.snap.get("space_order") or [] if isinstance(n, str)]
        if not saved:
            return
        write_json(os.path.join(APP_HOME, "data/tab-namer/space-order.json"), {"names": saved})
        self.row("↕️", f"space order ({len(saved)})", "tab-namer keeps it")

    def repin(self):
        if not self.repins:
            return
        path = os.path.join(APP_HOME, "data/tab-namer/repin.json")
        cur = read_json(path) or {}
        cur.update(self.repins)
        write_json(path, cur)
        self.row("📌", f"{len(self.repins)} pinned tab(s)", "tab-namer pins them within 3 s")

    def restore_chrome(self):
        """The debug Chrome and its saved tabs, by the Orchestrator provider."""
        if not self.snap.get("debug_chrome") or self.only:
            return
        self.provider_stage("chrome", "debug Chrome", {}, {})

    def focus(self):
        with arrange:
            self.focus_now()

    def focus_now(self):
        f = self.snap.get("focus")
        if not f or self.only:
            return
        for s in (herdr_ls() or {}).get("spaces", []):
            if s.get("name") == f.get("space"):
                for tab in s.get("tabs", []):
                    if tab.get("name") == f.get("tab"):
                        try:
                            do("space.select", id=s["id"])
                            do("tab.select", id=tab["id"])
                        except RuntimeError:
                            pass
                        return

    def apps_thread(self, names, details):
        try:
            self.restore_apps(names, details)
        except Exception as e:  # noqa: BLE001 - report it, the agents go on
            self.row("❌", "apps", str(e))

    def run(self):
        """Apps (proxies first) in a thread beside the spaces and agents; window changes take turns (ARRANGE
        LOCK). Then the agents settle at once, placeholders go, the apps finish, the order, pins, the continue
        messages (agents that were working resume with their apps up) and the saved tab."""
        try:
            self.run_all()
        except BaseException:
            self.stop_procs()
            raise

    def run_all(self):
        names, sessions, details, shown = self.live_index()
        if self.apps_only:
            self.restore_apps(names, details)
            return
        apps = None
        if self.apps:
            if self.dry:  # same rows in the same order as a real restore plans them
                self.restore_apps(names, details)
            else:
                apps = threading.Thread(target=self.apps_thread, args=(names, details), daemon=True)
                apps.start()
        try:
            for s in self.snap["spaces"]:
                if self.only and s["name"] != self.only:
                    continue
                try:
                    self.restore_space(s, names, sessions, details, shown)
                except Exception as e:  # noqa: BLE001
                    self.row("❌", f"space {s['name']}", str(e))
            if self.chrome:
                self.restore_chrome()
            if self.dry:
                return
            self.settle_agents()
            self.drop_placeholders()
        except Exception:
            if apps:
                apps.join()  # a step above failed: no app start is left half done
            raise
        # SystemExit (SIGTERM / SIGINT through exit_on) ends at once: the apps thread is a daemon
        if apps:
            apps.join()
        if not self.single:
            self.reorder()
            self.hand_order()
        self.repin()
        self.finish_agents()
        if self.select:
            self.focus()


def restore(argv):
    if "--auto" in argv:
        return restore_auto()
    if "--dry-run" in argv:
        return run_restore(argv)[0]
    if "--apps-only" in argv and "--no-apps" in argv:
        print("--apps-only and --no-apps exclude each other", file=sys.stderr)
        return 2
    mode = "apps-only" if "--apps-only" in argv else "no-apps" if "--no-apps" in argv else "full"
    # The two halves of a restore run at once (agents, and the apps beside them): an
    # --apps-only restore runs beside a --no-apps one (it joins its lock), never beside a full or auto restore.
    if not take_restore_lock(mode):
        for _ in range(10):  # the owner writes its mode file right after mkdir
            if os.path.exists(os.path.join(RESTORE_LOCK, "mode")) or not os.path.isdir(RESTORE_LOCK):
                break
            time.sleep(0.1)
        if {mode, restore_lock_mode()} != {"apps-only", "no-apps"} or \
                not (join_restore_lock(mode) or take_restore_lock(mode)):
            print(f"another restore is running (pid {restore_lock_owner()}, lock {RESTORE_LOCK}; an auto restore logs "
                  f"to {AUTO_LOG})", file=sys.stderr)
            return 2
    exit_on(signal.SIGTERM, signal.SIGHUP, signal.SIGINT)
    try:
        return run_restore(argv)[0]
    finally:
        release_restore_lock()


def login_path():
    """The PATH of a login shell: the Herdr app (and so a mod's exec) runs with /usr/bin:/bin:/usr/sbin:/sbin only,
    where gcloud and the other tools a restore checks are missing."""
    code, out, _ = sh(["/bin/zsh", "-lc", 'printf "\\n%s" "$PATH"'], timeout=20)
    last = out.strip().splitlines()[-1] if code == 0 and out.strip() else ""
    return last or None


def mac_notify(title, message, group="herdr-restore"):
    """One macOS notification: the Herdr Notify Orchestrator bundle as bin/agent-notify.py uses it, else osascript."""
    tool = os.path.join(APP_HOME, "data/herdr-notify", "Herdr Notify Orchestrator.app", "Contents/MacOS/terminal-notifier")
    if os.access(tool, os.X_OK):
        args = [tool, "-title", title, "-message", message, "-group", group, "-execute", "open -b dev.herdr.app"]
    else:
        args = ["osascript", "-e", f"display notification {json.dumps(message, ensure_ascii=False)} "
                f"with title {json.dumps(title, ensure_ascii=False)}"]
    sh(args, timeout=30)


def frozen_by_dead_restore():
    """True when .session/frozen was left by a restore that died (killed, power loss): `restore <pid>` in the file and
    that pid gone, or the file older than the last boot. A shutdown's freeze (empty file) is never left over."""
    try:
        with open(FROZEN) as f:
            text = f.read().strip()
    except OSError:
        return False
    m = re.fullmatch(r"restore (\d+)", text)
    if not m:
        return False
    if mtime(FROZEN) < boot_time():
        return True
    try:
        os.kill(int(m.group(1)), 0)
    except ProcessLookupError:
        return True
    except PermissionError:
        pass
    return False


def auto_restore_due():
    """(agents, apps) lost in latest.json, or None when the auto restore has nothing to do (a shutdown froze it)."""
    if os.path.exists(FROZEN) and not frozen_by_dead_restore():
        return None
    agents, apps = lost_entries(read_json(LATEST))
    return (agents, apps) if agents or apps else None


def restore_auto():
    """App start (tab-namer, after its first autosave): restore latest.json when it marks agents or apps lost.
    Silent no-op while a shutdown froze it (the user restores by hand), when nothing is lost or a restore runs.
    Unattended: no debug Chrome and no tab selection at the end (QUIET AGENT TERMINALS)."""
    if not auto_restore_due() or not take_restore_lock():
        return 0
    exit_on(signal.SIGTERM)  # started under nohup: SIGHUP stays ignored
    try:
        due = auto_restore_due()  # again under the lock: a restore that just ended has cleared it
        if not due:
            return 0
        agents, apps = due
        snap = read_json(LATEST)  # now: an autosave before run_restore freezes it may let a busy terminal go
        if frozen_by_dead_restore():
            os.remove(FROZEN)
        path = login_path()
        if path:
            os.environ["PATH"] = CLEAN_ENV["PATH"] = path
        sys.stdout.flush()
        sys.stderr.flush()
        fd = os.open(AUTO_LOG, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
        os.dup2(fd, 1)
        os.dup2(fd, 2)
        os.close(fd)
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
        print(f"== auto restore {time.strftime('%Y-%m-%dT%H:%M:%S')}: {agents} agents, {apps} apps lost", flush=True)
        code, rows = run_restore([], auto=True, snap=snap)
        sys.stdout.flush()
        log = os.path.relpath(AUTO_LOG, HERDR_STATE)
        if code == 2:
            mac_notify("Herdr session not restored", f"see {log}")
        else:
            bad = sum(1 for r in rows if r[0] == "❌")
            wait = sum(1 for r in rows if r[0] in ("🟡", "⚠️") or "🟡" in r[2])
            msg = f"{agents} agents, {apps} apps restored" + (f" · {wait} need you" if wait else "") + \
                (f" · {bad} failed" if bad else "") + f" · {log}"
            mac_notify("Herdr session restored", msg)
        return code
    finally:
        drop_restore_lock()


def recent_restore_source(max_age=3 * 3600):
    """The newest restore-source-*.json of the last hours: an --apps-only restore beside a running --no-apps one
    (without --from) reads the snapshot that restore started from, not latest.json, which the autosave rewrites once
    it unfreezes (apps a shutdown closed are gone from it by then)."""
    files = sorted(glob.glob(os.path.join(SESSION_DIR, "restore-source-*.json")), key=mtime)
    return files[-1] if files and time.time() - mtime(files[-1]) < max_age else None


def run_restore(argv, auto=False, snap=None):
    """The restore itself: (exit code, the Restore rows). auto: unattended (no debug Chrome, no tab selection). snap:
    latest.json as the caller read it."""
    def arg(flag):
        if flag in argv:
            i = argv.index(flag)
            if i + 1 < len(argv):
                return argv[i + 1]
            raise SystemExit(f"{flag} needs a value")
        return None
    dry = "--dry-run" in argv
    session = arg("--session")
    if session:
        snap, src, err = session_source(session, arg("--from"))
        if err:
            print(f"error: {err}", file=sys.stderr)
            return 2, []
        only = snap["spaces"][0]["name"]
    else:
        src = arg("--from") or ("--apps-only" in argv and restore_lock_mode() == "no-apps" and recent_restore_source()) \
            or LATEST
        only = arg("--only")
        snap = snap or read_json(src)
    if not snap or not isinstance(snap.get("spaces"), list):
        print(f"no snapshot at {src}: nothing to restore", file=sys.stderr)
        return 2, []
    print(f"== restore from {src} (taken {snap.get('taken_at')}, {snap.get('reason')})" + (" DRY RUN" if dry else ""), flush=True)
    if not herdr_ls():
        print("error: herdr-app ls failed: open the Herdr window first", file=sys.stderr)
        return 2, []
    apps_only = "--apps-only" in argv and not session
    r = Restore(snap, dry=dry, only=only, apps="--no-apps" not in argv and not session,
                chrome="--no-chrome" not in argv and not auto and not session and not apps_only,
                select=not auto and not apps_only, single=bool(session), apps_only=apps_only)
    os.makedirs(SESSION_DIR, exist_ok=True)
    was_frozen = os.path.exists(FROZEN)
    copy = None
    if apps_only:  # apps only: the freeze belongs to the restore of the agents (a --no-apps one may run beside it)
        r.run()
        bad = [x for x in r.rows if x[0] == "❌"]
        return (1 if bad else 0), r.rows
    if not dry:
        copy = os.path.join(SESSION_DIR, f"restore-source-{stamp()}.json")
        write_json(copy, snap)
        print(f"== source copy: {copy}", flush=True)
        if not was_frozen:  # no autosave of a half-restored state; `restore <pid>` marks it as ours if we die
            with open(FROZEN, "w") as f:
                f.write(f"restore {os.getpid()}\n")
    try:
        r.run()
    finally:
        if not dry and not (was_frozen and only):
            try:
                os.remove(FROZEN)
            except OSError:
                pass
    bad = [x for x in r.rows if x[0] == "❌"]
    if not dry:
        print(f"== source kept: {copy}" + ("  (retry the failed items: restore.sh --from " + copy + ")" if bad else ""))
        if only and was_frozen:
            print("== autosave still frozen (partial restore); a full restore or `session.py unfreeze` turns it on")
    return (1 if bad else 0), r.rows


def relaunch_cli(rest):
    """session.py relaunch <terminal> [--cwd <dir>] [--message <text>] [--interrupt] [--urgent]"""
    usage = "usage: session.py relaunch <terminal> [--cwd <dir>] [--message <text>] [--interrupt] [--urgent]"
    opts, addr, i = {}, None, 0
    while i < len(rest):
        a = rest[i]
        if a in ("--cwd", "--message"):
            if i + 1 >= len(rest):
                print(usage, file=sys.stderr)
                return 2
            opts[a[2:]] = rest[i + 1]
            i += 2
            continue
        if a in ("--interrupt", "--urgent"):
            opts[a[2:]] = True
        elif a.startswith("-") or addr:
            print(usage, file=sys.stderr)
            return 2
        else:
            addr = a
        i += 1
    if not addr:
        print(usage, file=sys.stderr)
        return 2
    ok, note, _ = relaunch(addr, message=opts.get("message"), interrupt=bool(opts.get("interrupt")),
                           urgent=bool(opts.get("urgent")), cwd=opts.get("cwd"))
    print(("✅ " if ok else "❌ ") + note)
    return 0 if ok else 1


def main(argv):
    if not argv:
        print(__doc__)
        return 2
    cmd, rest = argv[0], argv[1:]
    if cmd == "snapshot":
        reason = rest[rest.index("--reason") + 1] if "--reason" in rest and rest.index("--reason") + 1 < len(rest) else "manual"
        if reason not in ("auto", "shutdown", "manual"):
            print("--reason must be auto, shutdown or manual", file=sys.stderr)
            return 2
        try:
            if "--print" in rest:
                snap = take_snapshot(reason)
                snap.pop("_live", None)
                print(json.dumps(snap, indent=1))
                return 0
            print(save_snapshot(reason, starting=reason == "auto" and "--starting" in rest))
        except RuntimeError as e:
            print(f"skip: {e}", file=sys.stderr)
            return 0 if reason == "auto" else 1
        return 0
    if cmd == "check":
        return check(rest[0] if rest else LATEST)
    if cmd == "plan-mode":
        if len(rest) not in (1, 3) or (len(rest) == 3 and rest[1] != "--harness"):
            print("usage: session.py plan-mode <terminal> [--harness claude|codex]", file=sys.stderr)
            return 2
        harness = rest[2] if len(rest) == 3 else harness_of_terminal(hc_get(rest[0]))
        if harness not in ("claude", "codex"):
            print(f"{rest[0]}: no Claude or Codex in front", file=sys.stderr)
            return 1
        try:
            on = ensure_plan(rest[0], harness)
        except RuntimeError as e:
            print(f"error: {e}", file=sys.stderr)
            return 1
        print("plan" if on else "plan mode off")
        return 0 if on else 1
    if cmd in ("plans-off", "plans-on"):
        if len(rest) != 1:
            print(f"usage: session.py {cmd} <terminal>", file=sys.stderr)
            return 2
        try:
            print((plans_off if cmd == "plans-off" else plans_on)(rest[0]))
        except (ValueError, OSError) as e:
            print(f"error: {e}", file=sys.stderr)
            return 1
        return 0
    if cmd == "relaunch":
        return relaunch_cli(rest)
    if cmd == "preflight":
        try:
            return preflight()
        except RuntimeError as e:
            print(f"error: {e}", file=sys.stderr)
            return 2
    if cmd == "diff":
        return diff(rest[0] if rest else LATEST)
    if cmd == "restore":
        return restore(rest)
    if cmd == "find":
        return find(list(rest))
    if cmd == "freeze":
        os.makedirs(SESSION_DIR, exist_ok=True)
        open(FROZEN, "a").close()
        print("autosave of latest.json off")
        return 0
    if cmd == "unfreeze":
        try:
            os.remove(FROZEN)
        except OSError:
            pass
        print("autosave of latest.json on")
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
