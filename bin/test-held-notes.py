#!/usr/bin/env python3
"""Checks of bin/held-notes.py (HELD CHILD NOTES): which children count, the note, the refused-send span."""
import importlib.util
import os
import shlex
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.realpath(__file__))
spec = importlib.util.spec_from_file_location("held_notes", os.path.join(HERE, "held-notes.py"))
H = importlib.util.module_from_spec(spec)
spec.loader.exec_module(H)

T0 = 1_800_000_000_000


def row(addr, parent="t1", agent="claude-code", name=None):
    return {"address": addr, "parent": parent, "agent": agent, "name": name or addr, "state": "live"}


def get(state, at, addr="t9"):
    return {"address": addr, "state": "live", "status": {"state": state}, "status_ms": at}


class StoppedChildren(unittest.TestCase):
    def test_only_children_that_stopped_in_the_span(self):
        rows = [row("a", name="beta"), row("b"), row("c"), row("d", parent="t2"), row("e", agent="zsh"), row("f")]
        details = {"a": get("done", T0 + 50), "b": get("working", T0 + 50), "c": get("done", T0 - 1),
                   "d": get("done", T0 + 50), "e": get("done", T0 + 50), "f": get("blocked", T0 + 10)}
        got = H.stopped_children("t1", rows, details, T0, T0 + 100)
        self.assertEqual([c["address"] for c in got], ["f", "a"])  # oldest first
        self.assertEqual(got[1]["name"], "beta")

    def test_after_the_span_does_not_count(self):
        got = H.stopped_children("t1", [row("a")], {"a": get("done", T0 + 200)}, T0, T0 + 100)
        self.assertEqual(got, [])


class Note(unittest.TestCase):
    def test_note_names_each_child_and_says_it_is_herdr(self):
        text = H.note([{"address": "t3w2", "name": "beta", "status": "done", "at": T0}], T0 - 60000, T0 + 60000)
        self.assertTrue(text.startswith("Herdr note (not the user)"))
        self.assertIn("beta (t3w2) done", text)
        self.assertIn(f"relay any open question it has (python3 {shlex.quote(H.QUESTIONS)} scan --children --json).", text)
        self.assertTrue(os.path.isabs(H.QUESTIONS))
        self.assertTrue(os.path.isfile(H.QUESTIONS))
        self.assertLess(len(text), 400)

    def test_clock_adds_the_date_on_another_day(self):
        now = time.mktime((2026, 12, 16, 18, 0, 0, 0, 0, -1)) * 1000
        yesterday = time.mktime((2026, 12, 15, 21, 24, 0, 0, 0, -1)) * 1000
        self.assertEqual(H.clock(yesterday, now), "12-15 21:24")
        self.assertEqual(H.clock(now - 60000, now), "17:59")


class Main(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.patches = [mock.patch.object(H, "PENDING", os.path.join(self.tmp.name, "held")),
                        mock.patch.object(H, "LOG", os.path.join(self.tmp.name, "log"))]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def run_main(self, orc_state, kids, send_code=0, since=T0, until=T0 + 100):
        gets = {"t1": get(orc_state, T0 + 100, "t1"), **kids}
        sent = []

        def fake_run(args, **kw):
            sent.append(args)
            return mock.Mock(returncode=send_code, stdout="", stderr="blocked" if send_code else "")
        argv = ["held-notes.py", "--terminal", "t1", "--since", str(since), "--until", str(until)]
        with mock.patch.object(H.S, "hc_get", side_effect=lambda t: gets.get(t)), \
                mock.patch.object(H.S, "hc_live", return_value=[row(a) for a in kids]), \
                mock.patch.object(H.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(sys, "argv", argv), mock.patch("builtins.print"):
            code = H.main()
        return code, sent

    def test_sends_one_line_without_the_caller_id(self):
        code, sent = self.run_main("working", {"a": get("done", T0 + 50)})
        self.assertEqual(code, 0)
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0][1:3], ["send", "t1"])

    def test_nothing_while_still_blocked_or_no_child_stopped(self):
        self.assertEqual(self.run_main("blocked", {"a": get("done", T0 + 50)})[1], [])
        self.assertEqual(self.run_main("idle", {"a": get("working", T0 + 50)})[1], [])
        self.assertIsNone(H.pending_since("t1"))  # the idle run found no child and cleared the span

    def test_blocked_again_before_the_run_keeps_the_span(self):
        self.assertEqual(self.run_main("blocked", {"a": get("done", T0 + 50)})[1], [])
        self.assertEqual(H.pending_since("t1"), T0)
        _, sent = self.run_main("working", {"a": get("done", T0 + 50)}, since=T0 + 500, until=T0 + 600)
        self.assertEqual(len(sent), 1)
        self.assertIsNone(H.pending_since("t1"))

    def test_a_refused_send_keeps_its_span_for_the_next_run(self):
        code, _ = self.run_main("working", {"a": get("done", T0 + 50)}, send_code=9)
        self.assertEqual(code, 1)
        self.assertEqual(H.pending_since("t1"), T0)
        # Next window starts later, yet the child that stopped in the first one is still named.
        _, sent = self.run_main("working", {"a": get("done", T0 + 50)}, since=T0 + 500, until=T0 + 600)
        self.assertEqual(len(sent), 1)
        self.assertIsNone(H.pending_since("t1"))


if __name__ == "__main__":
    unittest.main()
