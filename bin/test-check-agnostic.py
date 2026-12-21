#!/usr/bin/env python3
"""Tests of bin/check-agnostic.py (AGNOSTIC REPO guard). Run: python3 -B bin/test-check-agnostic.py"""
import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("check_agnostic", HERE / "check-agnostic.py")
C = importlib.util.module_from_spec(spec)
spec.loader.exec_module(C)


# Hit samples are built from parts, so this file holds none of them whole (the guard scans it too).
U, H, J = "/" + "Users/", "/" + "home/", "jd" + "oe"


class PatternTests(unittest.TestCase):
    def scan(self, text, terms=()):
        return C.scan_line(text, C.term_pattern(list(terms)))

    def test_home_paths(self):
        self.assertEqual(self.scan(f"see {U}{J}/code/x"), f"{U}{J}/")
        self.assertEqual(self.scan(f"cwd {H}{J}/w"), f"{H}{J}/")
        for ok in ("/Users/me/w", "/Users/<you>/w", "/home/$USER/w", "~/w"):
            self.assertIsNone(self.scan(ok), ok)

    def test_home_folders(self):
        folder = "~/" + "code/"
        self.assertEqual(self.scan(f"cd {folder}acme"), folder)
        for hit in ("$HOME/" + "code/", "${HOME}/" + "code/", "~/Documents/" + "acme/"):
            self.assertEqual(self.scan(f"cd {hit}x"), hit)
        for ok in ("~/.claude/settings.json", "~/Library/Logs/x", "~/<repos>/x", "~/$DIR/x", "~/w", "~/Downloads/x.zip",
                   "~/Documents/<name>/x", "$HOME/.codex/config.toml"):
            self.assertIsNone(self.scan(ok), ok)

    def test_emails(self):
        self.assertEqual(self.scan(f"by {J}@corp.io"), f"{J}@corp.io")
        for ok in ("user@example.com", "a@mail.example.org", "t@example.test", "git@github.com:o/r.git",
                   "1+x@users.noreply.github.com", "noreply@anthropic.com", "x@host.invalid"):
            self.assertIsNone(self.scan(ok), ok)

    def test_gh_logins(self):
        self.assertEqual(self.scan(f"gh auth token --user {J}"), f"gh auth token --user {J}")
        self.assertIsNone(self.scan("gh auth token --user <your-gh-user>"))

    def test_app_bundle_paths(self):
        app = "/" + "Applications/Some Tool.app"
        self.assertEqual(self.scan(f'open "{app}/Contents"'), app)
        self.assertIsNone(self.scan("find /" + "Applications/<name>.app by bundle id"))

    def test_machine_terms_match_whole_words_only(self):
        self.assertEqual(self.scan("space [acme1] login", ["acme"]), "acme")
        self.assertEqual(self.scan("repo acme-web-2", ["acme-web"]), "acme-web")
        self.assertIsNone(self.scan("acmeish and xacme", ["acme"]))
        self.assertEqual(self.scan("Acme Web", ["acme web"]), "Acme Web")

    def test_short_terms_are_dropped(self):
        with patch.object(C, "run", return_value=(1, "")), patch.object(C, "sibling_repos", return_value={"ab", "acme"}), \
                patch.dict(os.environ, {"USER": "jd"}):
            terms = C.machine_terms()
        self.assertIn("acme", terms)
        self.assertNotIn("ab", terms)
        self.assertNotIn("jd", terms)

    def test_product_name_is_never_a_term(self):
        with patch.object(C, "run", return_value=(1, "")), \
                patch.object(C, "sibling_repos", return_value={"_orc-home", "acme"}), \
                patch.object(C, "workflow_terms", return_value={"prj", "herdr", "Herdr"}), \
                patch.object(C, "REPO", "/w/_herdr-2"), patch.dict(os.environ, {"USER": "jd"}):
            terms = C.machine_terms()
        self.assertNotIn("herdr", terms)
        self.assertNotIn("Herdr", terms)
        self.assertIn("prj", terms)
        self.assertIn("_orc-home", terms)


class RepoTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        git = lambda *a: subprocess.run(["git", *a], cwd=self.repo, check=True, capture_output=True)
        git("init", "-q")
        git("config", "user.email", "t@example.com")
        git("config", "user.name", "t")
        (self.repo / "a.txt").write_text("clean line\nthe acme project\n")
        (self.repo / "b.bin").write_bytes(b"\0acme")
        git("add", "a.txt", "b.bin")
        git("commit", "-qm", "x")
        (self.repo / "a.txt").write_text("clean line\nthe acme project\nnew acme line\nok\n")
        git("add", "a.txt")
        self.patch = patch.object(C, "REPO", str(self.repo))
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def test_tracked_text_files_only(self):
        found = list(C.hits(C.tracked_lines(), ["acme"]))
        self.assertEqual([(p, n) for p, n, _ in found], [("a.txt", 2), ("a.txt", 3)])

    def test_staged_added_lines_only(self):
        found = list(C.hits(C.staged_lines(), ["acme"]))
        self.assertEqual([(p, n) for p, n, _ in found], [("a.txt", 3)])

    def test_main_exit_codes(self):
        with patch.object(C, "machine_terms", return_value=["acme"]), patch("builtins.print"), \
                patch("sys.stderr"):
            self.assertEqual(C.main(["--staged"]), 1)
        with patch.object(C, "machine_terms", return_value=["zzzz"]), patch("builtins.print"):
            self.assertEqual(C.main([]), 0)

class SiblingTests(unittest.TestCase):
    def test_siblings_count_numbered_copies_once_and_skip_this_repo(self):
        with tempfile.TemporaryDirectory() as w:
            for name in ("acme-web", "acme-web-2", "orc-home", ".hidden", os.path.basename(C.REPO)):
                os.mkdir(os.path.join(w, name))
            names = C.sibling_repos(w)
        self.assertEqual(names, {"acme-web", "orc-home"})


if __name__ == "__main__":
    unittest.main()
