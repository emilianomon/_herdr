#!/usr/bin/env python3
"""Checks of bin/herdr-backup.py (/herdr-setup skill). Run: python3 -B bin/test-herdr-backup.py"""
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("herdr_backup", Path(__file__).with_name("herdr-backup.py"))
B = importlib.util.module_from_spec(spec)
spec.loader.exec_module(B)


def write(path, text="x"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


class HerdrBackupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.home, self.backups = root / "app", root / "backups"
        self.env = patch.dict(os.environ, {"HERDR_APP_HOME": str(self.home), "HERDR_BACKUP_DIR": str(self.backups)})
        self.env.start()
        self.running = patch.object(B, "herdr_running", return_value=False)
        self.running.start()
        h = self.home
        write(h / "settings.json", '{"theme": "mine"}')
        write(h / "keys.json", '{"cmd-p": "mod.open:herdr-picker"}')
        write(h / "shared.json", '{"herdr-tabs.pinned": []}')
        write(h / "themes" / "mine.json")
        write(h / "installed.json", json.dumps({"agents": {}, "layout:main": {}}))
        write(h / "layouts" / "main.json")
        write(h / "layouts" / "main.svg")
        write(h / "layouts" / "herdr.json")
        write(h / "layouts" / "personal.json")
        write(h / "layouts" / ".state" / "herdr.json")
        write(h / "data" / "space-notes" / "sp1.md", "note")
        write(h / "data" / "space-notes" / ".lock", "")
        write(h / "shared.json.tmp.123.0")
        write(h / "data" / "x" / "cache.json.tmp")
        write(h / "mods" / "tab-namer" / "main.js")
        write(h / "view.json")
        write(h / "data" / "t3-limits" / "usage.json")
        write(h / "data" / "t3-limits" / "accounts" / "codex" / "a1" / "auth.json", "token")
        write(h / "data" / "t3-limits" / "rotation" / "state.json")
        os.symlink(str(h / "settings.json"), str(h / "data" / "link.json"))

    def tearDown(self):
        self.running.stop()
        self.env.stop()
        self.tmp.cleanup()

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with patch("sys.stdout", out), patch("sys.stderr", err):
            code = B.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def test_collect_keeps_user_files_only(self):
        self.assertEqual(B.collect(str(self.home)), [
            "data/space-notes/sp1.md", "data/t3-limits/usage.json", "keys.json", "layouts/.state/herdr.json", "layouts/personal.json",
            "settings.json", "shared.json", "themes/mine.json"])

    def test_round_trip(self):
        code, out, _ = self.run_cli("backup")
        self.assertEqual(code, 0, out)
        [archive] = B.archives(str(self.backups))
        write(self.home / "settings.json", '{"theme": "fresh"}')
        (self.home / "data" / "space-notes" / "sp1.md").unlink()
        write(self.home / "data" / "new.json", "kept")
        code, out, err = self.run_cli("restore")
        self.assertEqual(code, 0, err)
        self.assertEqual((self.home / "settings.json").read_text(), '{"theme": "mine"}')
        self.assertEqual((self.home / "data" / "space-notes" / "note.md").read_text(), "## sp1\n\nnote\n")  # SPACE NOTES: one note
        self.assertEqual((self.home / "data" / "new.json").read_text(), "kept")
        [pre] = B.archives(str(self.backups / "pre-restore"))
        with tarfile.open(pre) as tar:
            self.assertIn("settings.json", tar.getnames())
            self.assertEqual(tar.extractfile("settings.json").read(), b'{"theme": "fresh"}')
        self.assertEqual(B.archives(str(self.backups)), [archive])

    def test_restore_refused_while_herdr_runs(self):
        self.run_cli("backup")
        write(self.home / "settings.json", "changed")
        with patch.object(B, "herdr_running", return_value=True):
            code, out, err = self.run_cli("restore")
            self.assertEqual(code, 1)
            self.assertIn("Herdr is running", err)
            code, out, _ = self.run_cli("restore", "--dry-run")
            self.assertEqual(code, 0)
            self.assertIn("DRY RUN", out)
        self.assertEqual((self.home / "settings.json").read_text(), "changed")
        self.assertFalse((self.backups / "pre-restore").exists())

    def test_unsafe_archives_are_refused(self):
        for name in ("../evil.json", "/abs.json", "mods/x.js", "data/../../evil.json"):
            path = Path(self.tmp.name) / "bad.tgz"
            with tarfile.open(path, "w:gz") as tar:
                data = b"x"
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            code, _, err = self.run_cli("restore", "--from", str(path))
            self.assertEqual(code, 1, name)
            self.assertIn("unsafe or unknown entry", err)
        path = Path(self.tmp.name) / "link.tgz"
        with tarfile.open(path, "w:gz") as tar:
            info = tarfile.TarInfo("data/link")
            info.type, info.linkname = tarfile.SYMTYPE, "/etc/passwd"
            tar.addfile(info)
        code, _, err = self.run_cli("restore", "--from", str(path))
        self.assertEqual(code, 1)
        self.assertIn("unsafe or unknown entry", err)
        self.assertFalse(os.path.lexists(str(self.home / "data" / "link")))

    def test_symlinked_folder_in_home_is_refused(self):
        self.run_cli("backup")
        outside = Path(self.tmp.name) / "outside"
        outside.mkdir()
        os.rename(str(self.home / "data"), str(Path(self.tmp.name) / "data-old"))
        os.symlink(str(outside), str(self.home / "data"))
        code, _, err = self.run_cli("restore")
        self.assertEqual(code, 1)
        self.assertIn("is a symlink", err)
        self.assertEqual(list(outside.iterdir()), [])

    def test_prune_keeps_newest(self):
        self.backups.mkdir()
        for i in range(12):
            write(self.backups / f"herdr-app-20260101-0000{i:02d}.tgz")
        write(self.backups / "other.tgz")
        B.write_archive(str(self.home), str(self.backups), ["settings.json"])
        kept = B.archives(str(self.backups))
        self.assertEqual(len(kept), B.KEEP)
        self.assertNotIn("herdr-app-20260101-000000.tgz", [os.path.basename(p) for p in kept])
        self.assertTrue((self.backups / "other.tgz").exists())

    def test_same_second_names_do_not_collide(self):
        with patch.object(B.time, "strftime", return_value="20260101-000000"):
            a, _ = B.write_archive(str(self.home), str(self.backups), ["settings.json"])
            b, _ = B.write_archive(str(self.home), str(self.backups), ["keys.json"])
        self.assertNotEqual(a, b)
        self.assertEqual(B.archives(str(self.backups))[0], b)

    def test_vanished_file_is_left_out(self):
        path, count = B.write_archive(str(self.home), str(self.backups), ["settings.json", "data/gone.json"])
        self.assertEqual(count, 1)
        with tarfile.open(path) as tar:
            self.assertEqual(tar.getnames(), ["settings.json"])

    def test_file_and_folder_clash_is_refused(self):
        path = Path(self.tmp.name) / "clash.tgz"
        with tarfile.open(path, "w:gz") as tar:
            for name in ("settings.json", "themes", "themes/x.json"):
                info = tarfile.TarInfo(name)
                tar.addfile(info, io.BytesIO(b""))
        before = (self.home / "settings.json").read_text()
        code, _, err = self.run_cli("restore", "--from", str(path))
        self.assertEqual(code, 1)
        self.assertIn("as a file and as a folder", err)
        self.assertEqual((self.home / "settings.json").read_text(), before)

    def test_dry_run_reports_link_refusal(self):
        self.run_cli("backup")
        os.rename(str(self.home / "data"), str(Path(self.tmp.name) / "data-old"))
        os.symlink(str(Path(self.tmp.name) / "data-old"), str(self.home / "data"))
        code, _, err = self.run_cli("restore", "--dry-run")
        self.assertEqual(code, 1)
        self.assertIn("is a symlink", err)

    def test_restore_leaves_out_account_folders(self):
        path = Path(self.tmp.name) / "old.tgz"
        with tarfile.open(path, "w:gz") as tar:
            for name, data in (("settings.json", b"old"), ("data/t3-limits/accounts/codex/a/auth.json", b"token"),
                               ("data/t3-limits/rotation/state.json", b"{}")):
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        code, out, err = self.run_cli("restore", "--from", str(path))
        self.assertEqual(code, 0, err)
        self.assertIn("2 file(s)", out)
        self.assertEqual((self.home / "settings.json").read_text(), "old")
        self.assertFalse((self.home / "data" / "t3-limits" / "accounts" / "codex" / "a").exists())
        self.assertEqual((self.home / "data" / "t3-limits" / "rotation" / "state.json").read_text(), "x")


if __name__ == "__main__":
    unittest.main()
