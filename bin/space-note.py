#!/usr/bin/env python3
"""Write or read the Note, one for every space (SPACE NOTES BY AGENTS, AGENTS.md; panel: herdr-mods/space-notes).

  space-note.py append [TEXT ...]              add TEXT (stdin when no TEXT) at the end, after a blank line
  space-note.py set [--rev REV] [TEXT ...]     replace the whole note; with --rev: only while it still is the text read
                                               with that rev, else exit 3 and nothing is written; an empty TEXT then
                                               leaves the note empty (check your text: no copy is kept)
  space-note.py read [--json]                  print the note (nothing when there is none); --json: {"text", "rev"}
  space-note.py path                           print the note's file path
  space-note.py migrate                        move the notes per space of older versions into the one note, each under
                                               its space's name (bin/tab-namer-install.sh and a backup restore run it)

Text that starts with `-` (e.g. `---`): put it after `--`, or pipe it on stdin. An empty TEXT is refused,
except by `set --rev`.
The note is <app home>/data/space-notes/note.md; the panel picks a change up. Exit 1 with the error on stderr.
"""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import session as S  # noqa: E402

MAX_BYTES = 1024 * 1024  # the mod's readTextFile limit


class NoteError(Exception):
    pass


class Changed(NoteError):
    pass


def notes_dir():
    return os.path.join(S.APP_HOME, "data", "space-notes")


def note_path():
    return os.path.join(notes_dir(), "note.md")


def rev(text):
    """The state of the note a reader saw; no file and an empty one are the same."""
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()[:12]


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


@contextlib.contextmanager
def writer():
    """One script writer at a time (the panel's own writes are compare-and-set)."""
    os.makedirs(notes_dir(), exist_ok=True)
    with open(os.path.join(notes_dir(), ".lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def write_note(change):
    """Write change(current text); it runs again when the panel saved meanwhile."""
    path = note_path()
    for _ in range(5):
        current = read_text(path)
        new = change(current)
        if len(new.encode("utf-8")) > MAX_BYTES:
            raise NoteError("the note would pass 1 MiB")
        if read_text(path) != current:
            continue
        write_atomic(path, new)
        return path
    raise NoteError("the note kept changing: try again")


def replaced(text, seen=None):
    def change(current):
        if seen is not None and rev(current) != seen:
            raise Changed("the note changed since that read: read it again, then set")
        if not text.strip():
            return ""
        return text if text.endswith("\n") else text + "\n"
    return change


def migrate():
    """Move the notes per space (`<space id>.md`, names in index.json) into the one note; how many had text."""
    folder = notes_dir()
    try:
        files = sorted(f for f in os.listdir(folder) if f.endswith(".md") and not f.startswith(".") and f != "note.md")
    except FileNotFoundError:
        return 0
    index = os.path.join(folder, "index.json")
    names = S.read_json(index)
    names = names if isinstance(names, dict) else {}
    if not files and not os.path.exists(index):
        return 0
    with writer():
        blocks = []
        for f in files:
            text = read_text(os.path.join(folder, f))
            if text and text.strip():
                e = names.get(f[:-3])
                blocks.append(f"## {(e.get('name') if isinstance(e, dict) else None) or f[:-3]}\n\n" + text.strip("\n"))

        def change(current):
            for block in blocks:
                if not re.search(rf"(?:\A|\n\n){re.escape(block)}(?=\s*\Z|\n\n## )", current or ""):  # a backup restored twice
                    current = joined(current, block)
            return current
        if blocks:
            write_note(change)
        os.makedirs(os.path.join(folder, "trash"), exist_ok=True)
        for f in files:
            os.replace(os.path.join(folder, f), os.path.join(folder, "trash", f"{f[:-3]}-{int(time.time() * 1000)}.md"))
        with contextlib.suppress(FileNotFoundError):
            os.remove(index)
    return len(blocks)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Write or read the Note, one for every space.")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("read").add_argument("--json", action="store_true")
    sub.add_parser("path")
    sub.add_parser("migrate")
    sub.add_parser("append").add_argument("text", nargs="*")
    p = sub.add_parser("set")
    p.add_argument("--rev")
    p.add_argument("text", nargs="*")
    args = parser.parse_args(argv)
    try:
        if args.command == "path":
            print(note_path())
        elif args.command == "read":
            text = read_text(note_path()) or ""
            sys.stdout.write(json.dumps({"text": text, "rev": rev(text)}) + "\n" if args.json else text)
        elif args.command == "migrate":
            moved = migrate()
            if moved:
                print(f"{moved} space note{'' if moved == 1 else 's'} moved into the one note")
        else:
            text = " ".join(args.text) if args.text else sys.stdin.read()
            if not text.strip() and (args.command == "append" or args.rev is None):
                raise NoteError(f"nothing to {args.command}")
            with writer():
                print(write_note(replaced(text, args.rev) if args.command == "set" else lambda current: joined(current, text)))
    except Changed as e:
        print(f"space-note: {e}", file=sys.stderr)
        return 3
    except (NoteError, OSError, UnicodeError) as e:
        print(f"space-note: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
