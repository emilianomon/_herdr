#!/usr/bin/env python3
"""Checks of bin/space-note.py (SPACE NOTES BY AGENTS). Run: python3 -B bin/test-space-note.py"""
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("space_note", Path(__file__).with_name("space-note.py"))
N = importlib.util.module_from_spec(spec)
spec.loader.exec_module(N)

LS = {"spaces": [
    {"id": "spA", "name": "[acme3] mobile layout", "machine": None,
     "tabs": [{"terminals": [{"terminal": "t1"}]}, {"terminals": [{"terminal": "t2"}]}]},
    {"id": "spB", "name": "other", "machine": None, "tabs": [{"terminals": [{"terminal": "t3"}]}]},
    {"id": "spR", "name": "remote", "machine": "box", "tabs": [{"terminals": [{"terminal": "t9"}]}]},
    {"id": "spD1", "name": "dup", "machine": None, "tabs": []},
    {"id": "spD2", "name": "dup", "machine": None, "tabs": []},
]}


class SpaceNoteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = patch.object(N.S, "APP_HOME", self.tmp.name)
        self.home.start()
        self.ls = patch.object(N.S, "herdr_ls", return_value=LS)
        self.ls.start()

    def tearDown(self):
        self.ls.stop()
        self.home.stop()
        self.tmp.cleanup()

    def run_cli(self, *argv, terminal="t2", stdin=""):
        out, err = io.StringIO(), io.StringIO()
        env = {"HC_TERMINAL_ID": terminal} if terminal else {}
        with patch.dict(os.environ, env, clear=False), patch("sys.stdout", out), patch("sys.stderr", err), \
                patch("sys.stdin", io.StringIO(stdin)):
            if not terminal:
                os.environ.pop("HC_TERMINAL_ID", None)
            code = N.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def note(self, sid="spA"):
        return Path(self.tmp.name, "data", "space-notes", f"{sid}.md").read_text()

    def index(self):
        return json.loads(Path(self.tmp.name, "data", "space-notes", "index.json").read_text())

    def test_space_from_this_terminal(self):
        code, _, err = self.run_cli("append", "first")
        self.assertEqual(code, 0)
        self.assertIn("space: [acme3] mobile layout", err)
        self.assertEqual(self.note(), "first\n")

    def test_space_by_id_and_by_name(self):
        self.assertEqual(N.find_space(LS, "spB")["id"], "spB")
        self.assertEqual(N.find_space(LS, "other")["id"], "spB")

    def test_append_adds_a_blank_line_and_set_replaces(self):
        self.run_cli("append", "- one")
        self.run_cli("append", stdin="- two\n- three\n\n")
        self.assertEqual(self.note(), "- one\n\n- two\n- three\n")
        self.run_cli("set", "# new")
        self.assertEqual(self.note(), "# new\n")
        code, out, _ = self.run_cli("read")
        self.assertEqual((code, out), (0, "# new\n"))

    def test_index_entry_added_once_and_others_kept(self):
        folder = Path(self.tmp.name, "data", "space-notes")
        folder.mkdir(parents=True)
        (folder / "index.json").write_text(json.dumps({"spB": {"name": "other", "seen": 5}}))
        self.run_cli("append", "x")
        index = self.index()
        self.assertEqual(index["spB"], {"name": "other", "seen": 5})
        self.assertEqual(index["spA"]["name"], "[acme3] mobile layout")
        seen = index["spA"]["seen"]
        self.run_cli("append", "y")
        self.assertEqual(self.index()["spA"]["seen"], seen)
        self.assertTrue((folder / "trash").is_dir())

    def test_refusals(self):
        self.assertEqual(self.run_cli("append", "x", "--space", "remote")[0], 1)
        self.assertEqual(self.run_cli("append", "x", "--space", "nope")[0], 1)
        code, _, err = self.run_cli("append", "x", "--space", "dup")
        self.assertEqual(code, 1)
        self.assertIn("pass the space id", err)
        self.assertEqual(self.run_cli("append", "x", terminal="t404")[0], 1)
        self.assertEqual(self.run_cli("append", "x", terminal=None)[0], 1)
        self.assertEqual(self.run_cli("append", "   ")[0], 1)
        code, _, err = self.run_cli("set", "a" * (N.MAX_BYTES + 1))
        self.assertEqual(code, 1)
        self.assertIn("1 MiB", err)
        self.assertFalse(Path(self.tmp.name, "data", "space-notes", "spA.md").exists())

    def test_crlf_and_mode_kept(self):
        folder = Path(self.tmp.name, "data", "space-notes")
        folder.mkdir(parents=True)
        note = folder / "spA.md"
        note.write_bytes(b"keep\r\nme\r\n")
        os.chmod(note, 0o644)
        self.run_cli("append", "new")
        self.assertEqual(note.read_bytes(), b"keep\r\nme\r\n\nnew\n")
        self.assertEqual(os.stat(note).st_mode & 0o777, 0o644)

    def test_empty_set_refused_and_dash_text_after_double_dash(self):
        self.run_cli("append", "keep")
        self.assertEqual(self.run_cli("set", stdin="")[0], 1)
        self.assertEqual(self.note(), "keep\n")
        self.assertEqual(self.run_cli("append", "--", "---")[0], 0)
        self.assertEqual(self.note(), "keep\n\n---\n")

    def test_write_waits_for_the_adoption_of_a_restored_note(self):
        folder = Path(self.tmp.name, "data", "space-notes")
        folder.mkdir(parents=True)
        (folder / "index.json").write_text(json.dumps({"old": {"name": "[acme3] mobile layout", "seen": 1}}))
        code, _, err = self.run_cli("append", "x")
        self.assertEqual(code, 1)
        self.assertIn("not moved to it yet", err)
        self.assertEqual(self.run_cli("append", "x", "--space", "other")[0], 0)

    def test_path(self):
        code, out, _ = self.run_cli("path", "--space", "spB")
        self.assertEqual(code, 0)
        self.assertTrue(out.strip().endswith("data/space-notes/spB.md"))


if __name__ == "__main__":
    unittest.main()
