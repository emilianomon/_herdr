#!/usr/bin/env python3
"""Checks of bin/space-priority.py (SPACE PRIORITIES). Run: python3 -B bin/test-space-priority.py"""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("space_priority", Path(__file__).with_name("space-priority.py"))
P = importlib.util.module_from_spec(spec)
spec.loader.exec_module(P)

SPACES = [{"id": "s1", "name": "alpha"}, {"id": "s2", "name": "beta"}, {"id": "s3", "name": "beta"},
          {"id": "s4", "name": "far", "machine": "m1"}]


class PriorityTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.requests = self.home / "data" / "tab-namer" / "space-priority"
        self.now, self.apply = 1000.0, None
        clock = types.SimpleNamespace(time=lambda: self.now, sleep=self.sleep)
        for target, name, value in ((P.S, "APP_HOME", str(self.home)), (P.S, "herdr_ls", lambda: {"spaces": SPACES}), (P, "time", clock)):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def sleep(self, seconds):
        self.now += seconds
        if self.apply:
            self.apply()

    def store(self, **saved):
        (self.home / "shared.json").write_text(json.dumps({P.KEY: saved}))

    def run_main(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = P.main(list(args))
        return code, (out if code == 0 else err).getvalue().strip()

    def pending(self):
        return {p.name: p.read_text() for p in self.requests.iterdir()}

    def test_a_request_is_one_file_for_tab_namer(self):
        self.assertEqual(self.run_main("set", "--space", "alpha", "P2", "--no-wait"), (0, "requested: alpha -> P2"))
        self.assertEqual(self.pending(), {"s1": "2\n"})
        self.assertEqual(self.run_main("set", "--space", "s1", "none", "--no-wait"), (0, "requested: alpha -> no priority"))
        self.assertEqual(self.run_main("set", "--space", "s3", "5", "--no-wait"), (0, "requested: beta -> P5"))
        self.assertEqual(self.pending(), {"s1": "none\n", "s3": "5\n"})

    def test_set_waits_until_tab_namer_did_it(self):
        def applied():
            (self.requests / "s1").unlink()
            self.store(s1={"name": "alpha", "p": 3})
            self.apply = None
        self.apply = applied
        self.assertEqual(self.run_main("set", "--space", "alpha", "3"), (0, "set: alpha -> P3"))
        self.assertEqual(self.now, 1000.5)
        code, error = self.run_main("set", "--space", "alpha", "4")
        self.assertEqual((code, self.pending()), (1, {"s1": "4\n"}))
        self.assertIn("tab-namer did not apply P4 to 'alpha' within 15 s", error)

    def test_what_it_refuses(self):
        for args, error in ((("gone", "1"), "no space with id or name 'gone'"), (("beta", "1"), "2 spaces are named 'beta'"),
                            (("far", "1"), "priorities are for local spaces"), (("alpha", "6"), "priority must be 1 to 5 or none")):
            with self.subTest(args=args):
                code, said = self.run_main("set", "--space", *args)
                self.assertEqual((code, self.requests.exists()), (1, False))
                self.assertIn(error, said)

    def test_list(self):
        self.store(s1={"name": "alpha", "p": 1}, old={"name": "beta", "p": 4})
        self.assertEqual(self.run_main("list"), (0, "P1  alpha  (s1)\nP4  beta  (s2)\nP4  beta  (s3)"))


if __name__ == "__main__":
    unittest.main()
