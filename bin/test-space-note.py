#!/usr/bin/env python3
"""Checks of bin/space-note.py (SPACE NOTES BY AGENTS). Run: python3 -B bin/test-space-note.py"""
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("space_note", Path(__file__).with_name("space-note.py"))
N = importlib.util.module_from_spec(spec)
spec.loader.exec_module(N)


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = patch.object(N.S, "APP_HOME", tmp.name)
        home.start()
        self.addCleanup(home.stop)
        self.folder = Path(tmp.name, "data", "space-notes")

    def run_cli(self, *argv, stdin=""):
        out, err = io.StringIO(), io.StringIO()
        with patch("sys.stdout", out), patch("sys.stderr", err), patch("sys.stdin", io.StringIO(stdin)):
            code = N.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def note(self):
        return (self.folder / "note.md").read_text()


class OneNote(Base):
    def test_append_adds_a_blank_line_and_set_replaces(self):
        self.assertEqual(self.run_cli("append", "- one")[0], 0)
        self.run_cli("append", stdin="- two\n- three\n\n")
        self.assertEqual(self.note(), "- one\n\n- two\n- three\n")
        self.run_cli("set", "# new")
        self.assertEqual(self.run_cli("read")[:2], (0, "# new\n"))

    def test_read_and_path_without_a_note(self):
        self.assertEqual(self.run_cli("read")[:2], (0, ""))
        self.assertEqual(self.run_cli("path")[1].strip(), str(self.folder / "note.md"))
        self.assertFalse(self.folder.exists())

    def test_set_with_a_rev_never_replaces_a_text_changed_meanwhile(self):
        self.run_cli("append", "mine")
        seen = json.loads(self.run_cli("read", "--json")[1])
        self.assertEqual(seen["text"], "mine\n")
        self.run_cli("append", "the user's")
        code, _, err = self.run_cli("set", "--rev", seen["rev"], "over it")
        self.assertEqual(code, 3)
        self.assertIn("changed", err)
        self.assertEqual(self.note(), "mine\n\nthe user's\n")
        rev = json.loads(self.run_cli("read", "--json")[1])["rev"]
        self.assertEqual(self.run_cli("set", "--rev", rev, "both")[0], 0)
        self.assertEqual(self.note(), "both\n")

    def test_a_note_made_since_an_empty_read_is_kept(self):
        rev = json.loads(self.run_cli("read", "--json")[1])["rev"]
        self.run_cli("append", "typed")
        self.assertEqual(self.run_cli("set", "--rev", rev, "x")[0], 3)

    def test_refusals(self):
        self.assertEqual(self.run_cli("append", "   ")[0], 1)
        code, _, err = self.run_cli("set", "a" * (N.MAX_BYTES + 1))
        self.assertEqual(code, 1)
        self.assertIn("1 MiB", err)
        self.assertFalse((self.folder / "note.md").exists())

    def test_empty_set_refused_and_dash_text_after_double_dash(self):
        self.run_cli("append", "keep")
        code, _, err = self.run_cli("set", stdin="")
        self.assertEqual((code, self.note()), (1, "keep\n"))
        self.assertIn("nothing to set", err)
        self.assertEqual(self.run_cli("append", "--", "---")[0], 0)
        self.assertEqual(self.note(), "keep\n\n---\n")

    def test_an_empty_set_with_the_rev_read_leaves_an_empty_note(self):
        for empty in ("", " \n\n"):
            self.run_cli("set", "all of it")
            rev = json.loads(self.run_cli("read", "--json")[1])["rev"]
            code, out, err = self.run_cli("set", "--rev", rev, stdin=empty)
            self.assertEqual((code, out.strip(), err), (0, str(self.folder / "note.md"), ""))
            self.assertEqual((self.folder / "note.md").read_bytes(), b"")
        self.run_cli("append", "next")
        self.assertEqual(self.note(), "next\n")

    def test_an_empty_set_keeps_a_note_changed_since_the_rev(self):
        self.run_cli("append", "mine")
        rev = json.loads(self.run_cli("read", "--json")[1])["rev"]
        self.run_cli("append", "the user's")
        for seen in (rev, ""):
            self.assertEqual(self.run_cli("set", "--rev", seen, stdin="")[0], 3)
        self.assertEqual(self.note(), "mine\n\nthe user's\n")

    def test_crlf_and_mode_kept(self):
        self.folder.mkdir(parents=True)
        note = self.folder / "note.md"
        note.write_bytes("keep\r\nJó ✓\r\n".encode("utf-8"))
        os.chmod(note, 0o600)
        self.run_cli("append", "ação 🔧")
        self.assertEqual(note.read_bytes(), "keep\r\nJó ✓\r\n\nação 🔧\n".encode("utf-8"))
        self.assertEqual(os.stat(note).st_mode & 0o777, 0o600)
        self.assertEqual(sorted(f.name for f in self.folder.iterdir()), [".lock", "note.md"])

    def test_a_new_note_can_be_read_by_others_and_a_failed_write_keeps_the_text(self):
        self.run_cli("append", "one")
        note = self.folder / "note.md"
        self.assertEqual(os.stat(note).st_mode & 0o777, 0o644)
        self.assertEqual(self.run_cli("append", "broken \ud800")[0], 1)
        os.chmod(note, 0o400)
        with patch("os.replace", side_effect=OSError("disk full")):
            code, _, err = self.run_cli("append", "two")
        self.assertEqual((code, err, self.note()), (1, "space-note: disk full\n", "one\n"))
        self.assertEqual(sorted(f.name for f in self.folder.iterdir()), [".lock", "note.md"])
        self.run_cli("append", "three")
        self.assertEqual(self.note(), "one\n\nthree\n")

    def test_the_language_settings_do_not_matter(self):
        code = ("import importlib.util, sys\nspec = importlib.util.spec_from_file_location('note', sys.argv[1])\n"
                "note = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(note)\n"
                "with note.writer():\n    note.write_note(lambda current: 'a\\u00e7\\u00e3o \\u2713\\n')\n")
        env = {**os.environ, "HERDR_APP_HOME": N.S.APP_HOME, "LC_ALL": "en_US.ISO8859-1"}
        subprocess.run([sys.executable, "-B", "-c", code, spec.origin], env=env, check=True)
        self.assertEqual((self.folder / "note.md").read_bytes(), "ação ✓\n".encode("utf-8"))


class Migrate(Base):
    def old(self, **notes):
        self.folder.mkdir(parents=True, exist_ok=True)
        for sid, text in notes.items():
            (self.folder / f"{sid}.md").write_text(text)

    def test_every_space_note_goes_under_its_space_name_and_the_originals_to_the_trash(self):
        self.old(s1="- a\n", s2="b", s3="  \n")
        (self.folder / "index.json").write_text(json.dumps({"s1": {"name": "[acme1] task", "seen": 1}, "s3": {"name": "empty"}}))
        code, out, _ = self.run_cli("migrate")
        self.assertEqual((code, out.strip()), (0, "2 space notes moved into the one note"))
        self.assertEqual(self.note(), "## [acme1] task\n\n- a\n\n## s2\n\nb\n")
        self.assertEqual(sorted(p.name for p in self.folder.iterdir()), [".lock", "note.md", "trash"])
        self.assertEqual(sorted(p.name.split("-")[0] for p in (self.folder / "trash").iterdir()), ["s1", "s2", "s3"])
        self.assertEqual(self.run_cli("migrate")[:2], (0, ""))

    def test_the_note_there_stays_first_and_a_second_restore_adds_nothing_twice(self):
        self.run_cli("append", "mine")
        self.old(s1="a")
        self.run_cli("migrate")
        self.old(s1="a")
        self.run_cli("migrate")
        self.assertEqual(self.note(), "mine\n\n## s1\n\na\n")

    def test_a_text_that_starts_another_note_of_the_same_space_name_is_kept(self):
        self.old(s1="buy milk and bread", s2="buy milk")
        (self.folder / "index.json").write_text(json.dumps({"s1": {"name": "home"}, "s2": {"name": "home"}}))
        self.run_cli("migrate")
        self.assertEqual(self.note(), "## home\n\nbuy milk and bread\n\n## home\n\nbuy milk\n")

    def test_a_note_that_is_no_text_is_a_plain_error(self):
        self.old(s1="a")
        (self.folder / "s1.md").write_bytes(b"\xff\xfe")
        code, _, err = self.run_cli("migrate")
        self.assertEqual(code, 1)
        self.assertIn("space-note:", err)
        self.assertTrue((self.folder / "s1.md").exists())

    def test_too_much_text_keeps_every_original(self):
        self.old(s1="a" * (N.MAX_BYTES - 5))
        self.assertEqual(self.run_cli("migrate")[0], 1)
        self.assertTrue((self.folder / "s1.md").exists())
        self.assertFalse((self.folder / "note.md").exists())

    def test_nothing_there_makes_no_folder(self):
        self.assertEqual(self.run_cli("migrate"), (0, "", ""))
        self.assertFalse(self.folder.exists())


if __name__ == "__main__":
    unittest.main()
