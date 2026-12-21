#!/usr/bin/env python3
"""Tests of bin/features.py (ACCOUNT FEATURES: every automatic account feature starts off).
Run: python3 -B bin/test-features.py"""
import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import features as F  # noqa: E402


class Features(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = Path(self.dir.name) / "rotation/config.json"
        self.patch = patch.object(F, "CONFIG", self.path)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.dir.cleanup()

    def cli(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = F.main(["features.py", *args])
        return code, out.getvalue().strip()

    def test_off_without_a_file_a_key_or_a_true(self):
        self.assertFalse(F.on("claude", "enabled"))
        self.assertEqual(F.as_json(), {h: {f: False for f in fs} for h, fs in F.FEATURES.items()})
        self.path.parent.mkdir(parents=True)
        for text in ("not json", "[]", json.dumps({"claude": {"enabled": "yes", "resume": 1}})):
            self.path.write_text(text)
            self.assertFalse(F.on("claude", "enabled") or F.on("claude", "resume"), text)

    def test_set_keeps_the_other_keys(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_text(json.dumps({"claude": {"enabled": False}, "other": 1}))
        self.assertEqual(self.cli("set", "claude", "resume", "on")[0], 0)
        self.assertEqual(json.loads(self.path.read_text()), {"claude": {"enabled": False, "resume": True}, "other": 1})
        self.assertEqual(self.cli("get", "claude", "resume"), (0, "on"))
        self.assertEqual(self.cli("get", "claude", "enabled"), (1, "off"))
        self.assertEqual(self.cli("set", "claude", "resume", "off")[0], 0)
        self.assertEqual(self.cli("get", "claude", "resume"), (1, "off"))

    def test_unknown_features_are_refused(self):
        self.assertEqual(self.cli("set", "codex", "ccSwitch", "on")[0], 2, "Claude only")
        self.assertEqual(self.cli("set", "claude", "nope", "on")[0], 2)
        self.assertEqual(self.cli("get", "codex", "approveMoves")[0], 2)
        self.assertFalse(self.path.exists())


if __name__ == "__main__":
    unittest.main()
