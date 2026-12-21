#!/usr/bin/env python3
"""Write or read the Notes of a Herdr space (SPACE NOTES BY AGENTS, AGENTS.md; panel: herdr-mods/space-notes).

  space-note.py append [--space S] [TEXT ...]   add TEXT (stdin when no TEXT) at the end, after a blank line
  space-note.py set    [--space S] [TEXT ...]   replace the whole note (only when the user asks to rewrite it)
  space-note.py read   [--space S]              print the note (nothing when there is none)
  space-note.py path   [--space S]              print the note's file path

S = a space id or its exact name; default: the space whose tabs hold $HC_TERMINAL_ID (this terminal).
Text that starts with `-` (e.g. `---`): put it after `--`, or pipe it on stdin. An empty `set` is refused.
The note is <app home>/data/space-notes/<space id>.md, listed in index.json there; the panel picks the change up.
Local spaces only. Prints `space: <name>` on stderr. Exit 1 with the error on stderr.
"""
import argparse
import fcntl
import json
import os
import re
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import session as S  # noqa: E402

MAX_BYTES = 1024 * 1024  # the mod's readTextFile limit
VALID_ID = re.compile(r"^[A-Za-z0-9_-]+$")


class NoteError(Exception):
    pass


def notes_dir():
    return os.path.join(S.APP_HOME, "data", "space-notes")


def find_space(ls, space=None, terminal=None):
    """The space dict for `space` (id or exact name), else the one holding `terminal`."""
    spaces = (ls or {}).get("spaces") or []
    if space:
        hits = [s for s in spaces if s.get("id") == space] or [s for s in spaces if s.get("name") == space]
        if not hits:
            raise NoteError(f"no space with id or name {space!r}")
        if len(hits) > 1:
            raise NoteError(f"{len(hits)} spaces are named {space!r}: pass the space id")
        found = hits[0]
    else:
        if not terminal:
            raise NoteError("HC_TERMINAL_ID is not set: pass --space")
        found = next((s for s in spaces for tab in s.get("tabs") or []
                      if any(t.get("terminal") == terminal for t in tab.get("terminals") or [])), None)
        if not found:
            raise NoteError(f"terminal {terminal} is in no space: pass --space")
    if found.get("machine"):
        raise NoteError("notes are for local spaces")
    if not VALID_ID.match(str(found.get("id") or "")):
        raise NoteError(f"space {found.get('name')!r} has no usable id")
    return found


def read_text(path):
    try:
        with open(path, encoding="utf-8", newline="") as f:
            return f.read()
    except FileNotFoundError:
        return None


def write_atomic(path, text):
    folder = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        try:
            mode = os.stat(path).st_mode & 0o777
        except FileNotFoundError:
            mode = 0o644
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def joined(current, text):
    """`text` after `current`, one blank line between them; always ends with a newline."""
    text = text.strip("\n")
    if not current or not current.strip():
        return text + "\n"
    return current.rstrip("\n") + "\n\n" + text + "\n"


def parse_index(text):
    try:
        value = json.loads(text or "{}")
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def ensure_indexed(space_id, name, now_ms=None):
    """Adds {name, seen} for the space to index.json when missing. The mod writes the index compare-and-set: re-read
    right before the replace and redo when it changed meanwhile."""
    path = os.path.join(notes_dir(), "index.json")
    for _ in range(5):
        disk = read_text(path)
        index = parse_index(disk)
        if isinstance(index.get(space_id), dict):
            return
        index[space_id] = {"name": name or "", "seen": now_ms if now_ms is not None else int(time.time() * 1000)}
        if read_text(path) != disk:
            continue
        write_atomic(path, json.dumps(index))
        return
    raise NoteError("index.json kept changing: try again")


def note_path(space):
    return os.path.join(notes_dir(), f"{space['id']}.md")


def waiting_adoption(index, space, live_ids):
    """After a restore the space has a new id; the controller moves the old note to it within a few seconds. A write
    before that would make an entry for the new id and block the adoption (store.js cleanupPlan)."""
    if space["id"] in index:
        return False
    return any(isinstance(e, dict) and e.get("name") == space.get("name") and sid not in live_ids
               for sid, e in index.items())


def write_note(space, text, mode, live_ids=()):
    os.makedirs(os.path.join(notes_dir(), "trash"), exist_ok=True)
    with open(os.path.join(notes_dir(), ".lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)  # one CLI writer at a time (the panel's own writes are compare-and-set)
        if space.get("name") and waiting_adoption(parse_index(read_text(os.path.join(notes_dir(), "index.json"))),
                                                  space, set(live_ids)):
            raise NoteError("this space's restored note is not moved to it yet (the Notes cleanup adopts it by name): try again in a few seconds")
        return _write_note(space, text, mode)


def _write_note(space, text, mode):
    path = note_path(space)
    for _ in range(5):
        current = read_text(path)
        new = joined(current, text) if mode == "append" else (text if text.endswith("\n") or not text else text + "\n")
        if len(new.encode("utf-8")) > MAX_BYTES:
            raise NoteError("the note would pass 1 MiB")
        if read_text(path) != current:  # the panel saved meanwhile: build on its text
            continue
        write_atomic(path, new)
        ensure_indexed(space["id"], space.get("name"))
        return path
    raise NoteError("the note kept changing: try again")


def main(argv=None):
    parser = argparse.ArgumentParser(description="Write or read the Notes of a Herdr space.")
    parser.add_argument("command", choices=["append", "set", "read", "path"])
    parser.add_argument("--space", help="space id or exact name (default: this terminal's space)")
    parser.add_argument("text", nargs="*")
    args = parser.parse_args(argv)
    try:
        ls = S.herdr_ls()
        if ls is None:
            raise NoteError("herdr-app ls did not answer")
        space = find_space(ls, args.space, os.environ.get("HC_TERMINAL_ID"))
        print(f"space: {space.get('name')}", file=sys.stderr)
        if args.command == "path":
            print(note_path(space))
        elif args.command == "read":
            sys.stdout.write(read_text(note_path(space)) or "")
        else:
            text = " ".join(args.text) if args.text else sys.stdin.read()
            if not text.strip():
                raise NoteError(f"nothing to {args.command}")
            live = [s.get("id") for s in ls.get("spaces") or []]
            print(write_note(space, text, args.command, live))
    except (NoteError, OSError) as e:
        print(f"space-note: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
