"""What the scripts read about an agent without starting a program: its process (macOS `sysctl`), the end of its session
file and the plan dialog on its screen. bin/session.py passes `ANSI`, `alive`, `plan_dialog` and `proc_info` on;
bin/agent-effort.py, which runs every 5 s, loads this module and not session.py."""
import json
import os
import re
import sys

CHUNK = 256 * 1024
TAIL = 2 * 1024 * 1024


# ---------------------------------------------------------------- processes

def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


CTL_KERN, KERN_PROC, KERN_PROC_PID, KERN_PROCARGS2 = 1, 14, 1, 49


def _sysctl(*name):
    import ctypes
    sysctl, size = ctypes.CDLL(None).sysctl, ctypes.c_size_t()
    try:
        mib = (ctypes.c_int * (len(name) + 1))(CTL_KERN, *name)
    except TypeError:
        return b""
    if sysctl(mib, len(mib), None, ctypes.byref(size), None, ctypes.c_size_t(0)):
        return b""
    data = ctypes.create_string_buffer(size.value)
    if sysctl(mib, len(mib), data, ctypes.byref(size), None, ctypes.c_size_t(0)):
        return b""
    return data.raw[:size.value]


def proc_start(pid):
    """Start time of a process (epoch s), None when gone."""
    info = _sysctl(KERN_PROC, KERN_PROC_PID, pid)
    return int.from_bytes(info[:8], sys.byteorder) + int.from_bytes(info[8:12], sys.byteorder) / 1e6 if info else None


def proc_info(pid):
    """(start time in epoch seconds or 0, the few env vars we need) of a process."""
    data = _sysctl(KERN_PROCARGS2, pid)
    argc, strings = int.from_bytes(data[:4], sys.byteorder), data[4:].partition(b"\0")[2].lstrip(b"\0").split(b"\0")
    env = dict(x.decode("utf-8", "replace").split("=", 1) for x in strings[argc:]
               if x.startswith((b"CLAUDE_CODE_CHILD_SESSION=", b"CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=")))
    return proc_start(pid) or 0, env


# ---------------------------------------------------------------- session files

def newest_lines(path, limit=0):
    """The lines of a file, last one first, reading it backwards in chunks. limit: only its last `limit` bytes (a cut
    first line is dropped)."""
    with open(path, "rb") as f:
        end = f.seek(0, 2)
        first, tail = max(0, end - limit) if limit else 0, b""
        while end > first:
            start = max(first, end - CHUNK)
            f.seek(start)
            lines = (f.read(end - start) + tail).split(b"\n")
            tail = lines.pop(0) if start > 0 else b""  # maybe cut; joined with the next chunk
            yield from reversed(lines)
            end = start


def newest_entries(path):
    """The JSON objects of a session file's last TAIL bytes, newest first."""
    try:
        for line in newest_lines(path, TAIL):
            try:
                d = json.loads(line.decode("utf-8", "replace"))
            except ValueError:
                continue
            if isinstance(d, dict):
                yield d
    except OSError:
        return


# ---------------------------------------------------------------- plan dialogs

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
