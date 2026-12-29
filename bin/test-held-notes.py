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
        with mock.patch.object(H.S, "herdr_ls", return_value=None):
            got = H.stopped_children(H.kids_of("t1", rows), details, T0, T0 + 100)
        self.assertEqual([c["address"] for c in got], ["f", "a"])  # oldest first
        self.assertEqual(got[1]["name"], "beta")

    def test_after_the_span_does_not_count(self):
        got = H.stopped_children([row("a")], {"a": get("done", T0 + 200)}, T0, T0 + 100)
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


class Spans(unittest.TestCase):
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


class Main(Spans):
    def run_main(self, orc_state, kids, send_code=0, since=T0, until=T0 + 100):
        gets = {"t1": get(orc_state, T0 + 100, "t1"), **kids}
        sent = []

        def fake_run(args, **kw):
            self.assertEqual(kw["timeout"], 90)
            sent.append(args)
            return mock.Mock(returncode=send_code, stdout="", stderr="blocked" if send_code else "")
        argv = ["held-notes.py", "--terminal", "t1", "--since", str(since), "--until", str(until)]
        with mock.patch.object(H.S, "hc_get", side_effect=lambda t: gets.get(t)), \
                mock.patch.object(H.S, "hc_live", return_value=[row(a) for a in kids]), \
                mock.patch.object(H.S, "herdr_ls", return_value=None), \
                mock.patch.object(H.S.subprocess, "run", side_effect=fake_run), \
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


class Adopted(Spans):
    """QUESTION OWNERS: an agent whose parent is gone reports to the Orchestrator of its space."""

    def run_adopted(self, child, state="done", kind=None, orc_state="idle", orc=True, frozen=False, home="/w/orc", send_code=0):
        where = "[acme1] task / tab"
        rows = [dict(child, where=where, cwd="/w/repo")]
        if orc:
            rows.append(dict(row("o", parent=None), where=where, cwd="/w/orc", status=orc_state))
        gets = {"c": {"address": "c", "state": "live", "status": {"state": state, "kind": kind}, "status_ms": T0 + 50},
                "o": get(orc_state, T0, "o")}
        sent = []

        def fake_run(args, **kw):
            self.assertEqual(kw["timeout"], 90)
            sent.append(args)
            return mock.Mock(returncode=send_code, stdout="", stderr="blocked" if send_code else "")
        flag = os.path.join(self.tmp.name, "frozen")
        if frozen:
            open(flag, "w").close()
        with mock.patch.object(H.S, "hc_get", side_effect=gets.get), mock.patch.object(H.S, "hc_live", return_value=rows), \
                mock.patch.object(H.S, "herdr_ls", return_value=None), mock.patch.object(H.S, "FROZEN", flag), \
                mock.patch.object(H.owners.integration, "ORCHESTRATOR_DIR", home), \
                mock.patch.object(H.owners.integration, "in_orchestrator_home", lambda p: bool(home) and p == home), \
                mock.patch.object(H.S.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(sys, "argv", ["held-notes.py", "--adopted", "c", "--since", str(T0 + 50)]), \
                mock.patch("builtins.print"):
            H.main()
        return sent

    def test_a_dead_parent_tells_the_orchestrator_of_the_space(self):
        sent = self.run_adopted(row("c", parent="gone", name="beta"))
        self.assertEqual(sent[0][1:3], ["send", "o"])
        self.assertIn("beta (c) done", sent[0][3])

    def test_one_stop_is_told_once(self):
        child = row("c", parent="gone")
        self.assertEqual(len(self.run_adopted(child)), 1)
        self.assertEqual(self.run_adopted(child), [])
        self.assertEqual(len(self.run_adopted(child, state="blocked", kind="question")), 1)

    def test_nobody_to_tell(self):
        self.assertEqual(self.run_adopted(row("c", parent="gone"), orc=False), [])
        self.assertEqual(self.run_adopted(row("c", parent="gone"), home=""), [])
        self.assertEqual(self.run_adopted(row("c", parent="o")), [])  # hc tells a live parent itself
        self.assertEqual(self.run_adopted(row("c", parent="gone"), state="working"), [])
        self.assertEqual(self.run_adopted(row("c", parent="gone"), frozen=True), [])

    def test_an_agent_the_user_started_counts_only_while_it_asks(self):
        mine = dict(row("c", parent=None), name=None)
        self.assertEqual(self.run_adopted(mine), [])
        self.assertEqual(self.run_adopted(mine, state="blocked", kind="permission"), [])
        self.assertEqual(len(self.run_adopted(mine, state="blocked", kind="question")), 1)

    def test_an_owner_in_a_dialog_gets_it_when_the_dialog_closes(self):
        self.assertEqual(self.run_adopted(row("c", parent="gone"), orc_state="blocked"), [])
        self.assertEqual((H.pending_since("o"), H.pending("o")["adopted"]), (None, ["c"]))
        os.remove(H.told_path("c"))
        self.run_adopted(row("c", parent="gone"), send_code=9)  # it turned blocked before the send
        self.assertEqual(H.pending("o")["adopted"], ["c"])

    def test_a_failed_send_is_sent_again(self):
        self.assertEqual(len(self.run_adopted(row("c", parent="gone"), send_code=1)), 1)
        self.assertEqual(len(self.run_adopted(row("c", parent="gone"))), 1)
        self.assertEqual(H.pending("o"), {})  # the next dialog does not name it again
        self.assertEqual(self.run_adopted(row("c", parent="gone")), [])

    def test_a_span_kept_during_a_send_stays(self):
        H.keep_pending("o", T0 + 10)
        kept = H.pending("o")
        H.keep_pending("o", T0 + 90, adopted=["c"])
        H.clear_pending("o", kept)
        self.assertEqual((H.pending_since("o"), H.pending("o")["adopted"]), (T0 + 10, ["c"]))
        H.clear_pending("o", H.pending("o"))
        self.assertEqual(H.pending("o"), {})

    def test_a_kept_adopted_agent_never_widens_the_span(self):
        kids = [row("kid", parent="o"), row("lost", parent="gone"), dict(row("mine", parent=None), name=None)]
        gets = {"kid": get("done", T0 - 900, "kid"), "lost": get("blocked", T0 - 5000, "lost"), "mine": get("done", T0 + 5, "mine")}
        out = H.stopped_children(kids, gets, T0, T0 + 10, ["lost"])
        self.assertEqual([c["address"] for c in out], ["lost"])


if __name__ == "__main__":
    unittest.main()
