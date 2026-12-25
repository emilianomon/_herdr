#!/usr/bin/env python3
"""Model, reasoning effort and mode of agent terminals, for herdr-spaces: the badges of the hover
cards (model, effort) and of the Spaces list terminal rows (mode).

Usage: agent-effort.py [--screens] <terminal> [<terminal> ...]
  --screens: also read scrollback for effort. Every run reads the current screen for mode; a Claude
  terminal with a fresh LIVE file keeps its last known Ultracode state on light runs.
Prints one JSON object {terminal: {"effort": <level>?, "mode": "plan" | "exec"?, "ultracode": true?,
"parked": "working" | "blocked" | "done" | "idle"?, "needs_input": true?}};
Model IDs and registered family names are included as `model` and `model_name`.
Terminals without a known model, effort, mode, parked job state or pending input are left out. Levels: Claude low / medium / high / xhigh / max; Codex none / minimal / low /
medium / high / xhigh.

Claude Code, first match wins:
  1. LIVE: ~/.config/herdr-app/data/agent-effort/live/<pid>.json, from bin/statusline.sh (the status
     line wrapper), with the session's `effort.level`: written when it changed, and given a new file
     time on every status line update; follows /effort and /model at once. Used when its file time is
     after the process start.
  2. SCREEN: "... with <level> effort" (while it thinks) or "effort level to <level>" (after /effort).
  3. TRANSCRIPT: the effort of the last main-thread API request (`params.output_config.effort`). The
     transcript comes from ~/.claude/sessions/<pid>.json, else `--resume <id>`, else the transcripts of
     the agent's folder started after the process (newest process first, each takes the earliest one not
     taken). Sessions with "Transcript saving is off" have none.
  4. The last level 1-2 found for this process (pid + start), in .../agent-effort/seen.json.
  5. `--effort`, else `modelSettings.<model>.effortLevel` / `effortLevel` in ~/.claude/settings.json.
  Ultracode: "Ultracode on" in the footer (below the last prompt line) of the screen.
  PARKED: a session that Claude Code moved to a background job (`parkedJobId` in
  ~/.claude/sessions/<pid>.json) reports no status to Herdr; `parked` carries the state of
  ~/.claude/jobs/<id>/state.json: blocked (tempo blocked, state blocked or failed), working (with a live
  `bg` worker, else idle), done, else idle. The job's `respawnFlags` (--model / --effort) win over 1-5.
Codex, first match wins:
  1. THREAD: `reasoning_effort` of the agent's thread in ~/.codex/state_5.sqlite (table `threads`, read
     only; follows /model at once, before the next turn). The thread: `resume <id>`, else the root thread
     (no sub-agent / guardian) of the agent's folder whose `name` is the terminal title (Codex sets the
     title to "<thread name> | <folder>").
  2. ROLLOUT: the `effort` of the last turn_context in its session file
     (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl): the thread's rollout, else found by folder + start
     time among root sessions (sub-agent and guardian rollouts skipped).
  3. `-c model_reasoning_effort=...` on the command line, else ~/.codex/config.toml.
needs_input, every harness: Herdr reports `done` or `idle` and a plan approval dialog is the last thing on screen
  (session.claude_plan_dialog / codex_plan_dialog, the check the Questions panel uses; a plan phrase in reply text does
  not count). A question asked only in reply text is no proposed question and sets nothing
  (QUESTIONS ONLY IN THE QUESTION TOOL, AGENTS.md): the badge shows what the Questions panel shows.

ONE CONNECTION: this runs every 5 s for every agent terminal, so all questions to hc go over one `hc connect` (JSON-RPC,
one line each way) and one `ps` lists every process start. Without a working connection each question is its own `hc`
command, and a process missing from the list gets its own `ps`."""
import glob
import json
import os
import re
import select
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone

import session as S  # bin/session.py: codex_plan_dialog, reply_kind

HOME = os.path.expanduser("~")
DATA = f"{HOME}/.config/herdr-app/data/agent-effort"
SEEN = f"{DATA}/seen.json"
CHUNK = 256 * 1024
LEVELS = r"(low|medium|high|xhigh|max)"
SCREEN_EFFORT = re.compile(rf"with {LEVELS} effort|[Ee]ffort(?: level)?(?: set)? to {LEVELS}\b")
ULTRACODE = re.compile(r"Ultracode on\b")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def sh(args, timeout=5):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return r.stdout if r.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""


class HcConnection:
    """One `hc connect` for every question of a run."""
    COMMAND = ["hc", "connect"]
    TIMEOUT = 5  # s for one answer, as for one command (sh)
    UNKNOWN_METHOD = -32601

    def __init__(self):
        self.process, self.usable, self.asked = None, True, 0

    def ask(self, method, **params):
        """(answered, result). answered False: no working connection (also when the first question gets no answer in
        time), or an hc without this method. result None: hc refused (a terminal that is gone) or gave no answer in time."""
        if not self.usable or not (self.process or self.open()):
            return False, None
        self.asked += 1
        try:
            self.process.stdin.write(json.dumps(
                {"jsonrpc": "2.0", "id": self.asked, "method": method, "params": params}).encode() + b"\n")
            line = self.answer()
            if line is None and self.asked == 1:
                raise EOFError("hc connect gives no answers")
            if line is None:
                self.close()  # its late answer would be read as the next one's
                return True, None
            reply = json.loads(line)
            if reply["id"] != self.asked or (reply.get("error") or {}).get("code") == self.UNKNOWN_METHOD:
                raise ValueError(line)
        except (OSError, EOFError, ValueError, KeyError, TypeError, AttributeError):
            self.usable = False
            self.close()
            return False, None
        return True, reply.get("result")

    def open(self):
        try:
            self.process = subprocess.Popen(self.COMMAND, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                            stderr=subprocess.DEVNULL, bufsize=0)
        except OSError:
            self.usable = False
        return self.usable

    def answer(self):
        """One line, None when it is not complete in time."""
        line, until = b"", time.monotonic() + self.TIMEOUT
        while not line.endswith(b"\n"):
            if not select.select([self.process.stdout], [], [], max(0, until - time.monotonic()))[0]:
                return None
            part = self.process.stdout.read(CHUNK)
            if not part:
                raise EOFError("hc connect ended")
            line += part
        return line

    def close(self):
        if not self.process:
            return
        self.process.kill()
        self.process.wait()
        self.process.stdin.close()
        self.process.stdout.close()
        self.process = None


hc = HcConnection()


def hc_get(address):
    answered, info = hc.ask("terminal.get", terminal=address)
    if answered:
        return info or {}
    try:
        return json.loads(sh(["hc", "get", address]) or "{}")
    except ValueError:
        return {}


def hc_read(address, lines):
    """The screen of a terminal below `lines` lines of its history."""
    answered, read = hc.ask("terminal.read", terminal=address, lines=lines)
    if answered:
        return (read or {}).get("text") or ""
    return sh(["hc", "read", address, "--lines", str(lines)])


def screen_mode(screen, program):
    lines = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", screen).splitlines()
    marker = "❯" if program == "claude" else "›"
    prompt = max((i for i, line in enumerate(lines) if line.lstrip().startswith(marker)), default=None)
    if prompt is None:
        return None
    footer = lines[prompt + 1:]
    if program == "claude":
        divider = max((i for i, line in enumerate(footer) if re.fullmatch(r"\s*─{3,}\s*", line)), default=None)
        if divider is None:
            return None
        for line in footer[divider + 1:]:
            m = re.match(r"^[^\w?]*(plan mode on|auto mode on|accept edits on|bypass permissions on)(?:\s+\(|\s{2,}|$)", line, re.I)
            if m:
                return "plan" if m.group(1).lower() == "plan mode on" else "exec"
            if re.match(r"^\s*\? for shortcuts(?:\s{2,}|$)", line):
                return "exec"
        return None
    footer = [line for line in footer if line.strip()]
    if not footer:
        return None
    plan = (r"(?:^|\s{2,}|…\s+)Plan mode(?:\s*\([^)]*(?:tab|cycle)[^)]*\))?"
            r"(?:\s*·\s*⚠\ufe0f?\s*\d+ warnings?(?:\s*·\s*f2 to view)?)?\s*$")
    if re.search(plan, footer[-1]):
        return "plan"
    if not re.match(r"^\s*(?:(?:← for agents\s*·\s*)?\? for shortcuts\b|tab to queue message\b|esc to interrupt\b)", footer[-1]):
        return None
    if len(footer) < 2:
        return None
    return "plan" if re.search(plan, footer[-2]) else "exec"


codex_needs_input = S.codex_plan_dialog


def asks(status, screen):
    """A finished turn (`done`, or `idle` once seen) with a plan approval dialog on screen, the check the Questions
    panel uses (a plan phrase written in reply text is no dialog): the `needs you` badge. Herdr's own `blocked` (a question tool dialog, a permission) already shows it. A question
    in reply text is not a proposed question: no badge (QUESTIONS ONLY IN THE QUESTION TOOL)."""
    return status in ("done", "idle") and bool(S.codex_plan_dialog(screen) or S.claude_plan_dialog(screen))


def flag(argv, name):
    for i, a in enumerate(argv):
        if a == name and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith(name + "="):
            return a.split("=", 1)[1]
    return None


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


_listed = {}  # pid (text) -> its `lstart`, of every process when the run began
_starts = {}


def ps(*args):
    return sh(["env", "LC_ALL=C", "ps", *args])  # lstart in the form proc_start reads, in any locale


def list_processes():
    for line in ps("-A", "-o", "pid=", "-o", "lstart=").splitlines():
        pid, _, lstart = line.strip().partition(" ")
        _listed[pid] = lstart


def proc_start(pid):
    """Start time of a process (epoch s), None when gone."""
    if pid not in _starts:
        lstart = _listed.get(str(pid)) or ps("-o", "lstart=", "-p", str(pid))
        try:
            _starts[pid] = datetime.strptime(" ".join(lstart.split()), "%a %b %d %H:%M:%S %Y").timestamp()
        except ValueError:
            _starts[pid] = None
    return _starts[pid]


def iso_time(s):
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def first_time(path, key=rb'"timestamp":"([^"]+)"'):
    """Time of the first timestamped entry of a JSONL file."""
    try:
        with open(path, "rb") as f:
            for _, line in zip(range(200), f):
                m = re.search(key, line)
                if m:
                    return iso_time(m.group(1).decode())
    except OSError:
        pass
    return None


def last_line(path, match, needle=b"effort"):
    """The last JSON line for which match(dict) gives a value, reading the file backwards in chunks."""
    try:
        with open(path, "rb") as f:
            end = f.seek(0, 2)
            tail = b""
            while end > 0:
                start = max(0, end - CHUNK)
                f.seek(start)
                lines = (f.read(end - start) + tail).split(b"\n")
                tail = lines.pop(0) if start > 0 else b""  # maybe cut; joined with the next chunk
                for line in reversed(lines):
                    if needle not in line:
                        continue
                    try:
                        v = match(json.loads(line))
                    except (ValueError, AttributeError):
                        continue
                    if v:
                        return v
                end = start
    except OSError:
        pass
    return None


def claim(procs, files):
    """procs: [(start, key)], files: [(first time, path)] -> {key: path}. Newest process first, each
    takes the earliest file started after it that is not taken."""
    files = sorted(files)
    out = {}
    for start, key in sorted(procs, reverse=True):
        pick = next((f for f in files if f[0] >= start - 5), None)
        if pick:
            files.remove(pick)
            out[key] = pick[1]
    return out


# ---- Claude ----

def project_dir(cwd):
    return f"{HOME}/.claude/projects/{re.sub(r'[^A-Za-z0-9]', '-', cwd or '')}"


def claude_sessions():
    """{pid file path: its JSON} of ~/.claude/sessions, read once per run."""
    return {path: read_json(path) or {} for path in glob.glob(f"{HOME}/.claude/sessions/*.json")}


def claude_transcripts(agents, sessions):
    """agents: [(address, pid, argv, cwd)], sessions: claude_sessions() -> {address: transcript path}."""
    paths, unknown = {}, {}
    taken = {s.get("sessionId") for s in sessions.values()}
    for address, pid, argv, cwd in agents:
        s = sessions.get(f"{HOME}/.claude/sessions/{pid}.json", {})
        sid = s.get("sessionId") or flag(argv, "--resume") or flag(argv, "-r")
        if sid:
            taken.add(sid)
            paths[address] = f"{project_dir(s.get('cwd') or cwd)}/{sid}.jsonl"
        elif proc_start(pid) is not None:
            unknown.setdefault(cwd, []).append((proc_start(pid), address))
    for cwd, procs in unknown.items():
        oldest = min(s for s, _ in procs)
        files = []
        for path in glob.glob(f"{project_dir(cwd)}/*.jsonl"):
            if os.path.basename(path)[:-6] in taken or os.path.getmtime(path) < oldest:
                continue
            t = first_time(path)
            if t is not None:
                files.append((t, path))
        paths.update(claim(procs, files))
    return paths


def parked_jobs(agents, sessions):
    """agents: [(address, pid, argv, cwd)], sessions: claude_sessions() -> {address: (status, argv flags)} of
    Claude sessions parked as a background job. A `bg` worker counts as live only when its recorded procStart
    (UTC) is the running process's; it is checked only for a job in the `working` state."""
    parked = {}
    for address, pid, _, _ in agents:
        job = sessions.get(f"{HOME}/.claude/sessions/{pid}.json", {}).get("parkedJobId")
        if isinstance(job, str) and re.fullmatch(r"[0-9A-Za-z_-]+", job):
            parked[address] = job
    states = {job: read_json(f"{HOME}/.claude/jobs/{job}/state.json") or {} for job in set(parked.values())}
    working = {job for job, state in states.items() if state.get("state") == "working" and state.get("tempo") != "blocked"}
    workers = set()
    for s in sessions.values():
        if s.get("kind") != "bg" or s.get("jobId") not in working:
            continue
        try:
            recorded = datetime.strptime(" ".join(str(s.get("procStart")).split()), "%a %b %d %H:%M:%S %Y").replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            continue
        if recorded == proc_start(s.get("pid")):
            workers.add(s["jobId"])
    out = {}
    for address, job in parked.items():
        state = states[job]
        word = state.get("state")
        if state.get("tempo") == "blocked" or word in ("blocked", "failed"):
            status = "blocked"
        elif word == "working":
            status = "working" if job in workers else "idle"
        elif word == "done":
            status = "done"
        elif isinstance(word, str):
            status = "idle"
        else:
            continue
        flags = state.get("respawnFlags")
        out[address] = (status, [str(f) for f in flags] if isinstance(flags, list) else [])
    return out


def transcript_effort(d):
    if d.get("type") == "api-request" and d.get("querySource") == "repl_main_thread":
        return ((d.get("params") or {}).get("output_config") or {}).get("effort")
    return None


def transcript_model(d):
    if d.get("type") == "api-request" and d.get("querySource") == "repl_main_thread":
        return (d.get("params") or {}).get("model")
    if d.get("type") == "assistant":
        model = (d.get("message") or {}).get("model")
        return model if model != "<synthetic>" else None
    return None


def live_record(pid):
    """What bin/statusline.sh recorded of this process ({}: nothing, or an earlier process with the same pid)."""
    path, start = f"{DATA}/live/{pid}.json", proc_start(pid)
    try:
        current = start is not None and os.path.getmtime(path) >= start
    except OSError:
        current = False
    return current and read_json(path) or {}


def claude_model(pid, argv, path):
    live = live_record(pid)
    if live.get("model"):
        return live["model"]
    return ((last_line(path, transcript_model, b'"model"') if path else None)
            or flag(argv, "--model") or (read_json(f"{HOME}/.claude/settings.json") or {}).get("model"))


def model_fields(model, names):
    if not isinstance(model, str) or not model.strip():
        return {}
    label = next((name for key, name in names.items()
                  if re.search(r"(?:^|[^a-z0-9])" + re.escape(key) + r"(?:$|[^a-z0-9])", model, re.I)), model)
    return {"model": model, "model_name": label.lower()}


def settings_effort(argv):
    st = read_json(f"{HOME}/.claude/settings.json", {})
    per_model = {m: v.get("effortLevel") for m, v in (st.get("modelSettings") or {}).items() if isinstance(v, dict) and v.get("effortLevel")}
    model = flag(argv, "--model") or st.get("model")
    if model in per_model:
        return per_model[model]
    if st.get("effortLevel"):
        return st["effortLevel"]
    levels = set(per_model.values())  # default model not named: the level all models share
    return levels.pop() if len(levels) == 1 else None


def claude_effort(address, pid, argv, path, seen, screens):
    """(effort, ultracode, mode, screen)."""
    key = f"{pid}@{proc_start(pid)}"
    live = live_record(pid)
    fresh = live.get("effort")
    screen = hc_read(address, 0 if fresh and not screens else 80)
    mode = screen_mode(screen, "claude")
    if fresh and not screens:
        seen[key] = live["effort"]
        return live["effort"], bool(seen.get(f"uc:{key}")), mode, screen
    lines = screen.split("\n")
    prompt = max((i for i, l in enumerate(lines) if l.lstrip().startswith("\u276f")), default=None)
    ultra = prompt is not None and bool(ULTRACODE.search("\n".join(lines[prompt:])))  # footer only
    if ultra:
        seen[f"uc:{key}"] = True
    else:
        seen.pop(f"uc:{key}", None)
    if fresh:
        seen[key] = live["effort"]
        return live["effort"], ultra, mode, screen
    found = SCREEN_EFFORT.findall(screen)
    e = next((a or b for a, b in reversed(found)), None)
    if e:
        seen[key] = e
        return e, ultra, mode, screen
    e = last_line(path, transcript_effort) if path else None
    return e or seen.get(key) or flag(argv, "--effort") or settings_effort(argv), ultra, mode, screen


# ---- Codex ----

def rollout_dirs(since):
    """Codex day folders from `since` (epoch s) to today."""
    day = datetime.fromtimestamp(since).date() - timedelta(days=1)
    today = datetime.now().date() + timedelta(days=1)
    while day <= today:
        yield f"{HOME}/.codex/sessions/{day:%Y/%m/%d}"
        day += timedelta(days=1)


def rollout_meta(path):
    """(id, cwd, start) of a root session; sub-agent, guardian and forked rollouts give Nones."""
    try:
        with open(path) as f:
            p = json.loads(f.readline()).get("payload") or {}
    except (OSError, ValueError):
        return None, None, None
    sid = p.get("id") or p.get("session_id")
    if isinstance(p.get("source"), dict) or p.get("forked_from_id") or (p.get("session_id") or sid) != sid:
        return None, None, None
    return sid, p.get("cwd"), iso_time(p.get("timestamp"))


def codex_threads(agents):
    """agents: [(address, pid, argv, cwd, title)] -> {address: (effort, rollout path, model)} from Codex's state db."""
    paths = sorted(glob.glob(f"{HOME}/.codex/state_*.sqlite"),
                   key=lambda p: int(re.search(r"state_(\d+)", p).group(1)))
    if not paths or not agents:
        return {}
    try:
        db = sqlite3.connect(f"file:{paths[-1]}?mode=ro", uri=True, timeout=1)
        try:
            rows = db.execute("select id, cwd, name, title, reasoning_effort, rollout_path, source, recency_at, model "
                              "from threads where archived = 0").fetchall()
        finally:
            db.close()
    except sqlite3.Error:
        return {}
    roots = [r for r in rows if not (r[6] or "").startswith("{")]
    out = {}
    for address, _, argv, cwd, title in agents:
        ids = UUID.findall(" ".join(argv[argv.index("resume") + 1:])) if "resume" in argv else []
        hit = next((r for r in rows if ids and r[0] == ids[0]), None)
        name = (title or "").rsplit(" | ", 1)[0].strip()
        if not hit and name:
            same = [r for r in roots if r[1] == cwd and name in (r[2], r[3])]
            hit = max(same, key=lambda r: r[7] or 0, default=None)
        if hit:
            out[address] = (hit[4], hit[5], hit[8])
    return out


def codex_rollouts(agents):
    """agents: [(address, pid, argv, cwd)] -> {address: rollout path}."""
    procs = [(a, proc_start(p), argv, cwd) for a, p, argv, cwd in agents if proc_start(p) is not None]
    if not procs:
        return {}
    metas = []
    for d in rollout_dirs(min(s for _, s, _, _ in procs)):
        for path in glob.glob(f"{d}/rollout-*.jsonl"):
            sid, cwd, t = rollout_meta(path)
            if t is not None:
                metas.append((sid, cwd, t, path))
    paths, unknown, taken = {}, {}, set()
    for address, start, argv, cwd in procs:
        ids = UUID.findall(" ".join(argv[argv.index("resume") + 1:])) if "resume" in argv else []
        hit = next((m for m in metas if ids and m[0] == ids[0]), None)
        if hit:
            paths[address] = hit[3]
            taken.add(hit[3])
        else:
            unknown.setdefault(cwd, []).append((start, address))
    for cwd, ps in unknown.items():
        paths.update(claim(ps, [(t, p) for _, c, t, p in metas if c == cwd and p not in taken]))
    return paths


def rollout_info(d):
    if d.get("type") == "turn_context":
        p = d.get("payload") or {}
        settings = ((p.get("collaboration_mode") or {}).get("settings") or {})
        return {"effort": p.get("effort") or settings.get("reasoning_effort"),
                "model": p.get("model") or settings.get("model")}
    return None


def rollout_context(path, known=None):
    context = {key: value for key, value in (known or {}).items() if value}

    def collect(d):
        for key, value in (rollout_info(d) or {}).items():
            if value and key not in context:
                context[key] = value
        return context if context.get("model") and context.get("effort") else None

    last_line(path, collect, b'"turn_context"')
    return context


def codex_config_value(argv, key):
    for i, a in enumerate(argv):
        v = argv[i + 1] if a in ("-c", "--config") and i + 1 < len(argv) else a
        m = re.match(re.escape(key) + r"\s*=\s*['\"]?([^'\"\s]+)", v)
        if m:
            return m.group(1)
    try:
        with open(f"{HOME}/.codex/config.toml") as f:
            for line in f:
                if line.startswith("["):
                    break  # only the top-level key
                m = re.match(r"\s*" + re.escape(key) + r"\s*=\s*['\"]([^'\"]+)['\"]", line)
                if m:
                    return m.group(1)
    except OSError:
        pass
    return None


def main():
    claude, codex, state = [], [], {}
    args = sys.argv[1:]
    screens = "--screens" in args
    # Live records of Claude processes (and their left-over .tmp files), listed before the processes: a Claude that starts
    # in between keeps its new file.
    records = glob.glob(f"{DATA}/live/*.json") + glob.glob(f"{DATA}/live/*.json.tmp")
    list_processes()
    for address in (a for a in args if a != "--screens"):
        info = hc_get(address)
        fg, title = info.get("foreground") or {}, info.get("title")
        st = info.get("status")
        state[address] = st.get("state") if isinstance(st, dict) else st
        argv, pid = fg.get("argv") or [], fg.get("pid")
        prog = os.path.basename(argv[0]) if argv else ""
        if pid and prog == "claude":
            claude.append((address, pid, argv, fg.get("cwd")))
        elif pid and prog == "codex":
            codex.append((address, pid, argv, fg.get("cwd"), title))

    out = {}
    names = (read_json(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "models.json")) or {}).get("modelNames", {})
    seen = read_json(SEEN, {})
    before = dict(seen)
    sessions = claude_sessions()
    transcripts = claude_transcripts(claude, sessions)
    parked = parked_jobs(claude, sessions)
    for address, pid, argv, _ in claude:
        e, ultra, mode, screen = claude_effort(address, pid, argv, transcripts.get(address), seen, screens)
        needs_input = asks(state.get(address), screen)
        model = model_fields(claude_model(pid, argv, transcripts.get(address)), names)
        status, flags = parked.get(address, (None, []))
        e = flag(flags, "--effort") or e
        model = model_fields(flag(flags, "--model"), names) if flag(flags, "--model") else model
        if e or mode or model or status or needs_input:
            out[address] = {**model, **({"effort": e} if e else {}), **({"mode": mode} if mode else {}),
                            **({"ultracode": True} if ultra else {}), **({"parked": status} if status else {}),
                            **({"needs_input": True} if needs_input else {})}
    threads = codex_threads(codex)
    rollouts = codex_rollouts([c[:4] for c in codex if c[0] not in threads])
    rollouts.update({a: t[1] for a, t in threads.items() if t[1]})
    for address, _, argv, _, _ in codex:
        e, _, model = threads.get(address) or (None, None, None)
        if (not e or not model) and address in rollouts:
            context = rollout_context(rollouts[address], {"model": model, "effort": e})
            e, model = e or context.get("effort"), model or context.get("model")
        e = e or codex_config_value(argv, "model_reasoning_effort")
        model = model_fields(model or flag(argv, "--model") or flag(argv, "-m") or codex_config_value(argv, "model"), names)
        screen = hc_read(address, 0)
        mode = screen_mode(screen, "codex")
        needs_input = codex_needs_input(screen) or asks(state.get(address), screen)
        if e or mode or model or needs_input:
            out[address] = {**model, **({"effort": e} if e else {}), **({"mode": mode} if mode else {}),
                            **({"needs_input": True} if needs_input else {})}

    if seen != before:
        live = {f"{pid}@{proc_start(pid)}" for _, pid, _, _ in claude}
        try:
            os.makedirs(DATA, exist_ok=True)
            with open(SEEN, "w") as f:
                json.dump({k: v for k, v in seen.items() if (k[3:] if k.startswith("uc:") else k) in live}, f)
        except OSError:
            pass
    hc.close()
    for path in records:
        pid = os.path.basename(path).split(".")[0]
        if _listed and pid.isdigit() and pid not in _listed:
            try:
                os.remove(path)
            except OSError:
                pass
    print(json.dumps(out))


if __name__ == "__main__":
    main()
