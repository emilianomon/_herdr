#!/usr/bin/env python3
"""Back up and restore the user's own Herdr app state (`/herdr-setup` skill).

  herdr-backup.py backup                       archive the user-owned files of the app home
  herdr-backup.py list                         the backups, newest first
  herdr-backup.py restore [--from F] [--dry-run]
                                               write a backup back (default: the newest); refused while Herdr runs

App home: $HERDR_APP_HOME, else ~/.config/herdr-app. Backups: $HERDR_BACKUP_DIR, else $WORKSPACE/.herdr-backups
(outside git, like .clone-backups), named herdr-app-<YYYYmmdd-HHMMSS>.tgz; the newest KEEP are kept. A restore first
saves the files it would replace to <backups>/pre-restore/ (also KEEP kept; restoring that archive puts them back,
files the restore added stay), then writes file by file over what is there (files the backup does not hold stay).

Saved: settings.json, keys.json, shared.json, themes/, layouts/, data/. Left out: what bin/install.sh regenerates or
Herdr ships (mods/, the shipped layouts named in installed.json, layouts/herdr.json, frame/, icons/, installed.json),
window state (view.json, window.json, seen.json), the subscription accounts and rotation state
(data/t3-limits/accounts, data/t3-limits/rotation: logins bound to this machine's keychain), temp files, locks, sockets
and symlinks. A file that vanishes while the backup runs (mod caches rotate) is left out.
Exit 1 with the error on stderr.
"""
import argparse
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import time

HERDR_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
WORKSPACE = os.path.dirname(HERDR_DIR)
KEEP = 10
INCLUDE = ("settings.json", "keys.json", "shared.json", "themes", "layouts", "data")
NAME = re.compile(r"^herdr-app-\d{8}-\d{6}(-\d+)?\.tgz$")
# Subscription logins and rotation state: machine-bound (keychain items, refresh tokens, rotation writes); accounts
# are added again in Settings > Subscriptions (claude-account.py / agent-account.py add).
SKIP_DIRS = ("data/t3-limits/accounts", "data/t3-limits/rotation")
SKIP_NAME = re.compile(r"(\.tmp(\.|$)|\.lock$|\.sock$|^\.DS_Store$)")


class BackupError(Exception):
    pass


def app_home():
    return os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")


def backup_dir():
    return os.environ.get("HERDR_BACKUP_DIR") or os.path.join(WORKSPACE, ".herdr-backups")


def herdr_running():
    return subprocess.run(["pgrep", "-x", "Herdr"], capture_output=True).returncode == 0


def shipped_layouts(home):
    """Layout file names Herdr ships (installed.json `layout:<name>`) plus herdr.json, which install.sh rebuilds."""
    names = {"herdr.json"}
    try:
        with open(os.path.join(home, "installed.json")) as f:
            installed = json.load(f)
    except (OSError, ValueError):
        installed = {}
    for key in installed if isinstance(installed, dict) else ():
        if key.startswith("layout:"):
            names.update({key[7:] + ".json", key[7:] + ".svg"})
    return names


def collect(home):
    """Relative paths of the regular files to save, sorted."""
    skip_layouts = shipped_layouts(home)
    out = []
    for top in INCLUDE:
        path = os.path.join(home, top)
        if os.path.islink(path):
            continue
        if os.path.isfile(path):
            out.append(top)
            continue
        if not os.path.isdir(path):
            continue
        for root, dirs, files in os.walk(path):
            dirs[:] = sorted(d for d in dirs if not os.path.islink(os.path.join(root, d)) and not SKIP_NAME.search(d)
                             and os.path.relpath(os.path.join(root, d), home) not in SKIP_DIRS)
            for name in sorted(files):
                full = os.path.join(root, name)
                rel = os.path.relpath(full, home)
                if SKIP_NAME.search(name) or os.path.islink(full) or not os.path.isfile(full):
                    continue
                if top == "layouts" and os.path.dirname(rel) == "layouts" and name in skip_layouts:
                    continue
                out.append(rel)
    return sorted(out)


def archives(folder):
    """Backup archives in `folder`, newest first."""
    try:
        names = [n for n in os.listdir(folder) if NAME.match(n)]
    except FileNotFoundError:
        return []
    return [os.path.join(folder, n) for n in sorted(names, key=sort_key, reverse=True)]


def sort_key(name):
    m = re.match(r"^herdr-app-(\d{8}-\d{6})(?:-(\d+))?\.tgz$", os.path.basename(name))
    return (m.group(1), int(m.group(2) or 0)) if m else ("", 0)


def new_path(folder):
    stamp = time.strftime("%Y%m%d-%H%M%S")
    path, n = os.path.join(folder, f"herdr-app-{stamp}.tgz"), 1
    while os.path.exists(path):
        path, n = os.path.join(folder, f"herdr-app-{stamp}-{n}.tgz"), n + 1
    return path


def write_archive(home, folder, files):
    """Archive `files` (relative to `home`) into a new file of `folder`, check it, prune to KEEP.
    Returns (path, number of files stored); a file gone before it was read is left out."""
    os.makedirs(folder, exist_ok=True)
    path = new_path(folder)
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".partial-", suffix=".tgz")
    os.close(fd)
    try:
        added = []
        with tarfile.open(tmp, "w:gz") as tar:
            for rel in files:
                try:
                    with open(os.path.join(home, rel), "rb") as f:
                        data = f.read()
                        info = tar.gettarinfo(arcname=rel, fileobj=f)
                except FileNotFoundError:
                    continue
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
                added.append(rel)
        if not added:
            raise BackupError("every file vanished before it was read")
        with tarfile.open(tmp, "r:gz") as tar:
            stored = [m.name for m in tar.getmembers() if m.isfile()]
        if sorted(stored) != sorted(added):
            raise BackupError(f"archive check failed: {len(stored)} of {len(added)} files stored")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    for old in archives(folder)[KEEP:]:
        os.unlink(old)
    return path, len(added)


def safe_members(tar):
    """The archive's members when every one is a regular file or folder under INCLUDE; else BackupError."""
    members = tar.getmembers()
    for m in members:
        name = m.name
        parts = name.split("/")
        if (name.startswith("/") or "\\" in name or any(p in ("", ".", "..") for p in parts)
                or parts[0] not in INCLUDE or not (m.isfile() or m.isdir())):
            raise BackupError(f"unsafe or unknown entry in archive: {name!r}")
    names = [m.name for m in members]
    if len(set(names)) != len(names):
        raise BackupError("archive holds the same entry twice")
    parents = {"/".join(n.split("/")[:i]) for n in names for i in range(1, n.count("/") + 1)}
    clash = next((m.name for m in members if m.isfile() and m.name in parents), None)
    if clash:
        raise BackupError(f"archive holds {clash!r} as a file and as a folder")
    return members


def skipped_dir(rel):
    return any(rel == d or rel.startswith(d + "/") for d in SKIP_DIRS)


def no_links(home, rel, is_dir):
    """BackupError when a part of `rel` under `home` is a symlink, or the file to write is not a regular file."""
    parts = rel.split("/")
    for i in range(1, len(parts) + 1):
        path = os.path.join(home, *parts[:i])
        if os.path.islink(path):
            raise BackupError(f"{path} is a symlink: move it away first")
        if not os.path.lexists(path):
            return
        last = i == len(parts)
        if (not last or is_dir) and not os.path.isdir(path):
            raise BackupError(f"{path} is not a folder: move it away first")
        if last and not is_dir and not os.path.isfile(path):
            raise BackupError(f"{path} is not a regular file: move it away first")


def human(size):
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024 or unit == "GB":
            return f"{size:.0f} {unit}" if unit == "B" else f"{size:.1f} {unit}"
        size /= 1024


def cmd_backup(_args):
    home = app_home()
    if not os.path.isdir(home):
        raise BackupError(f"no Herdr app home at {home}")
    files = collect(home)
    if not files:
        raise BackupError(f"nothing to back up in {home}")
    path, count = write_archive(home, backup_dir(), files)
    print(f"✅ {path} · {count} files · {human(os.path.getsize(path))}")
    return 0


def cmd_list(_args):
    found = archives(backup_dir())
    if not found:
        print(f"no backups in {backup_dir()}")
        return 0
    for path in found:
        try:
            with tarfile.open(path, "r:gz") as tar:
                count = sum(1 for m in tar.getmembers() if m.isfile())
            note = f"{count} files"
        except (OSError, tarfile.TarError) as e:
            note = f"⚠️ unreadable: {e}"
        print(f"{path} · {human(os.path.getsize(path))} · {note}")
    return 0


def cmd_restore(args):
    home = app_home()
    source = args.source or next(iter(archives(backup_dir())), None)
    if not source:
        raise BackupError(f"no backups in {backup_dir()}")
    if not os.path.isfile(source):
        raise BackupError(f"no backup file {source}")
    if not args.dry_run and herdr_running():
        raise BackupError("Herdr is running: quit the Herdr app first (it rewrites shared.json while it runs)")
    with tarfile.open(source, "r:gz") as tar:
        members = safe_members(tar)
        skipped = [m for m in members if m.isfile() and skipped_dir(m.name)]
        members = [m for m in members if not skipped_dir(m.name)]
        files = [m for m in members if m.isfile()]
        replaced = [m.name for m in files if os.path.lexists(os.path.join(home, m.name))]
        tops = {}
        for m in files:
            tops[m.name.split("/")[0]] = tops.get(m.name.split("/")[0], 0) + 1
        label = "DRY RUN " if args.dry_run else ""
        print(f"{label}restore {source} -> {home}")
        for top in INCLUDE:
            if top in tops:
                print(f"  {top}: {tops[top]} file(s)")
        print(f"  {len(replaced)} existing file(s) replaced, {len(files) - len(replaced)} new")
        if skipped:
            print(f"  {len(skipped)} file(s) of {', '.join(SKIP_DIRS)} left out (bound to the machine that made the backup)")
        for m in members:
            no_links(home, m.name, m.isdir())
        if args.dry_run:
            if herdr_running():
                print("⚠️ Herdr is running: quit it before the real restore")
            return 0
        if replaced:
            saved, _ = write_archive(home, os.path.join(backup_dir(), "pre-restore"), replaced)
            print(f"✅ current files saved: {saved}")
        os.makedirs(home, exist_ok=True)
        for m in members:
            target = os.path.join(home, m.name)
            if m.isdir():
                os.makedirs(target, exist_ok=True)
                continue
            parent = os.path.dirname(target)
            os.makedirs(parent, exist_ok=True)
            data = tar.extractfile(m).read()
            fd, tmp = tempfile.mkstemp(dir=parent, prefix=".restore-")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                os.chmod(tmp, (m.mode & 0o777) or 0o644)
                os.replace(tmp, target)
            finally:
                if os.path.exists(tmp):
                    os.unlink(tmp)
    if any(m.name.startswith("data/space-notes/") for m in files):
        subprocess.run([sys.executable, os.path.join(HERDR_DIR, "bin", "space-note.py"), "migrate"], check=False,
                       env={**os.environ, "HERDR_APP_HOME": home})  # a backup from before the one note
    print(f"✅ restored {len(files)} files. Next: open Herdr, then bin/setup-check.sh --fix")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="Back up and restore the user's own Herdr app state.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("backup")
    sub.add_parser("list")
    restore = sub.add_parser("restore")
    restore.add_argument("--from", dest="source")
    restore.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    try:
        return {"backup": cmd_backup, "list": cmd_list, "restore": cmd_restore}[args.cmd](args)
    except (BackupError, OSError, tarfile.TarError) as e:
        print(f"❌ {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
