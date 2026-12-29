#!/usr/bin/env python3
"""Checks of bin/feedbacks.py (ORCHESTRATOR FEEDBACKS). Run: python3 -B bin/test-feedbacks.py"""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import feedbacks as F  # noqa: E402

ORC = "/w/orchestrator"  # the Settings Orchestrator folder of these checks
CARD = {"decision": "Keep the old column", "why": "Every reader still uses it", "undo": "A migration on every database"}
HC = {"tO": ("claude-code", ORC, None), "tO2": ("claude-code", ORC, None), "tW": ("claude-code", "/w/web-1", "tO"),
      "tS": ("zsh", ORC, None), "tC": ("claude-code", "/w/.review-chat/sp1", None)}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.rows = {a: {"address": a, "agent": agent, "cwd": cwd, "parent": parent, "state": "live", "status": "idle",
                         "where": f"task / tab {a}"} for a, (agent, cwd, parent) in HC.items()}
        self.made = {a: 1 for a in self.rows}
        self.sessions = {a: f"s-{a}" for a in self.rows}
        self.sent, self.drafts, self.dialogs, self.down = [], {}, set(), False
        self.chat = F.C.review_chat()
        home = lambda p: bool(p) and (p == ORC or p.startswith(ORC + "/"))
        for p in (patch.object(F, "DIR", os.path.join(self.tmp.name, "feedbacks")),
                  patch.object(F.integration, "ORC_HOMES", (ORC,)),
                  patch.object(F.integration, "in_orchestrator_home", side_effect=home),
                  patch.object(F.S, "hc_live", side_effect=lambda: None if self.down else list(self.rows.values())),
                  patch.object(F.S, "hc_get", side_effect=self.get),
                  patch.object(F, "session_of", side_effect=lambda g: self.sessions.get(g.get("address"))),
                  patch.object(F.S, "typed_draft", side_effect=lambda a, h, screen=None: self.drafts.get(a, "")),
                  patch.object(F.S, "send_submitted", side_effect=self.typed),
                  patch.object(self.chat, "dialog_open", side_effect=lambda a: a in self.dialogs),
                  patch.object(self.chat, "queue_dir", side_effect=lambda a: os.path.join(self.tmp.name, "queue", a)),
                  patch.object(F, "start_worker"), patch.object(F.C.time, "sleep", side_effect=self.sleep)):
            p.start()
            self.addCleanup(p.stop)
        self.worker = F.start_worker
        self.naps = []

    def get(self, a):
        r = self.rows.get(a)
        return r and {"address": a, "state": "live", "created_ms": self.made[a], "labels": {"herdr.space": "sp1"},
                      "status": {"state": r["status"], "app": r["agent"]}, "foreground": {"argv": ["claude"]}}

    def typed(self, addr, line):
        self.sent.append((addr, line))
        return 0, ""

    def sleep(self, _s):
        if not self.naps:
            raise AssertionError("the worker waits with nothing left to change")
        self.naps.pop(0)()

    def as_(self, caller):
        return patch.object(F, "CALLER", caller)

    def post(self, caller="tO", **fields):
        with self.as_(caller):
            return F.post({**CARD, **fields})[0]["id"]

    def cli(self, *argv, caller="tO", stdin=""):
        out = io.StringIO()
        with self.as_(caller), contextlib.redirect_stdout(out), patch.object(sys, "stdin", io.StringIO(stdin)):
            return F.main(list(argv)), out.getvalue()

    def restart(self, old, new):
        """The Orchestrator is back in another terminal with the same session, as after a restore."""
        self.rows[new] = {**self.rows.pop(old), "address": new}
        self.sessions[new], self.made[new] = self.sessions[old], 2


class PostTests(Base):
    def test_only_an_orchestrator_posts(self):
        for caller in ("tW", "tS", "tC", "gone", None):
            code, out = self.cli("post", caller=caller, stdin=json.dumps(CARD))
            self.assertEqual((code, out.startswith("refused: only an Orchestrator")), (3, True), caller)
        self.assertEqual(F.scan(), [])

    def test_refused_without_an_orchestrator_folder(self):
        with patch.object(F.integration, "ORC_HOMES", ()):
            code, out = self.cli("post", stdin=json.dumps(CARD))
        self.assertEqual(code, 3)
        self.assertIn("no Orchestrator folder set", out)

    def test_several_open_cards_list_and_withdraw_only_its_own(self):
        a, b, other = self.post(), self.post(decision="Drop the flag"), self.post("tO2")
        _, out = self.cli("list", "--json")
        self.assertEqual({c["id"] for c in json.loads(out)}, {a, b})
        self.assertEqual(self.cli("withdraw", other)[0], 3)
        self.assertEqual(self.cli("withdraw", a)[0], 0)
        self.assertEqual([c["id"] for c in json.loads(self.cli("list", "--json")[1])], [b])
        self.assertEqual({i["id"]: i["withdrawn"] for i in F.scan()}, {a: True, b: False, other: False})

    def test_the_same_open_decision_keeps_its_card(self):
        a = self.post()
        code, out = self.cli("post", "--json", stdin=json.dumps({**CARD, "decision": "keep the  old column"}))
        self.assertEqual((code, json.loads(out)), (0, {"id": a, "new": False}))

    def test_limits_name_the_field_and_cut_nothing(self):
        for bad, words in (({"decision": "x" * 201}, "decision has 201 characters, at most 200"), ({"why": ""}, "why is missing"),
                           ({"undo": 3}, "undo must be a text"), ({"owner": "x"}, "unknown field: owner"),
                           ({"links": [{"url": "file:///etc/passwd"}]}, "http"), ({"links": ["https://a.b"] * 6}, "at most 5")):
            code, out = self.cli("post", stdin=json.dumps({**CARD, **bad}))
            self.assertEqual(code, 2, bad)
            self.assertIn(words, out)
        self.assertEqual(self.cli("post", stdin="{")[0], 2)
        with patch.object(F, "OPEN_MAX", 1):
            self.post()
            self.assertEqual(self.cli("post", stdin=json.dumps({**CARD, "decision": "another"}))[0], 3)

    def test_a_card_holds_what_the_panel_shows(self):
        cid = self.post(agent="web-robin", links=[{"label": "PR", "url": "https://git.example/1"}, "https://git.example/2"])
        item = F.scan()[0]
        self.assertEqual((item["id"], item["terminal"], item["space"], item["where"], item["gone"], item["agent"]),
                         (cid, "tO", "sp1", "task / tab tO", False, "web-robin"))
        self.assertEqual([x["url"] for x in item["links"]], ["https://git.example/1", "https://git.example/2"])

    def test_the_permanent_orchestrator_is_called_overseer(self):
        self.rows["tO"].update(name=F.owners.OVERSEER, where=None)
        self.post()
        self.assertEqual(F.scan()[0]["where"], "overseer / overseer")


class KeptTests(Base):
    def test_cards_after_a_restart(self):
        cid = self.post()
        self.restart("tO", "t99")
        item = F.scan()[0]
        self.assertEqual((item["id"], item["terminal"], item["gone"]), (cid, "t99", False))
        self.assertEqual([c["id"] for c in json.loads(self.cli("list", "--json", caller="t99")[1])], [cid])

    def test_an_address_used_again_by_another_orchestrator_is_not_its_own(self):
        self.post()
        self.made["tO"], self.sessions["tO"] = 5, "another"
        self.assertTrue(F.scan()[0]["gone"])

    def test_a_cleared_conversation_in_the_same_terminal_keeps_its_cards(self):
        self.post()
        self.sessions["tO"] = "after-clear"
        self.assertFalse(F.scan()[0]["gone"])
        self.restart("tO", "t99")
        self.assertEqual((F.scan()[0]["gone"], F.scan()[0]["terminal"]), (False, "t99"))
        self.made["t99"] = 3  # the same terminal and session, made again
        self.assertFalse(F.scan()[0]["gone"])
        self.sessions["t99"] = "after-another-clear"
        self.assertFalse(F.scan()[0]["gone"])

    def test_a_terminal_hc_does_not_answer_for_is_not_known_gone(self):
        self.post()
        self.restart("tO", "t99")
        with patch.object(F.S, "hc_get", return_value=None):
            self.assertIsNone(F.scan()[0]["gone"])
            with self.assertRaises(F.HcDown):
                self.post("tO2")
        self.assertFalse(F.scan()[0]["gone"])

    def test_hc_is_never_asked_under_the_lock(self):
        self.post()
        self.restart("tO", "t99")
        held, real, ask = [], F.lock, self.get

        @contextlib.contextmanager
        def lock():
            with real():
                held.append(1)
                yield
                held.pop()

        def get(a):
            self.assertEqual(held, [])
            return ask(a)
        with patch.object(F, "lock", lock), patch.object(F.S, "hc_get", side_effect=get):
            F.scan()
            F.send(self.post("tO2"), "stop")

    def test_gone_orchestrator_keeps_card_and_text(self):
        cid = self.post()
        del self.rows["tO"]
        self.assertEqual(F.send(cid, "not like that"), {"ok": True, "state": "held", "why": "gone"})
        self.worker.reset_mock()
        item = F.scan()[0]
        self.assertTrue(item["gone"])
        self.assertEqual((item["feedback"]["text"], item["feedback"]["state"]), ("not like that", "held"))
        self.worker.assert_not_called()
        F.deliver()  # ends at once: nobody to send it to
        self.assertEqual(self.sent, [])
        self.assertEqual(F.unhold(cid)["text"], "not like that")
        self.assertIsNone(F.scan()[0]["feedback"])

    def test_gone_orchestrator_back_gets_the_held_text_once(self):
        cid = self.post()
        row = self.rows.pop("tO")
        F.send(cid, "not like that")
        self.rows["t99"] = {**row, "address": "t99"}
        self.sessions["t99"], self.made["t99"] = "s-tO", 2
        self.worker.reset_mock()
        F.scan()
        self.worker.assert_called_once()
        F.deliver()
        self.assertEqual([a for a, _ in self.sent], ["t99"])
        self.assertEqual(F.scan(), [])

    def test_hc_silent_is_not_gone(self):
        cid = self.post()
        self.down = True
        self.assertIsNone(F.scan()[0]["gone"])
        self.assertEqual(F.send(cid, "wait")["why"], "hc")
        self.assertEqual(F.scan()[0]["feedback"]["text"], "wait")

    def test_withdrawn_cards_go_unless_they_hold_the_users_text(self):
        a, b, c = self.post(), self.post(decision="two"), self.post(decision="three")
        self.dialogs.add("tO")
        F.send(b, "held text")
        for cid in (a, b, c):
            self.assertEqual(self.cli("withdraw", cid)[0], 0)
        self.assertEqual(len(F.scan()), 3)  # not at once
        with patch.object(F, "WITHDRAWN_FOR", -1):
            self.assertEqual({i["id"] for i in F.scan(keep=[c])}, {b, c})
        old = F.load(b)
        old["withdrawn"] = 1
        F.save(old)
        F.unhold(b)
        self.assertIn(b, {i["id"] for i in F.scan()})  # the panel has yet to keep its text

    def test_closed_cards_go_after_a_month(self):
        F.dismiss(self.post())
        closed = next(Path(F.DIR, "closed").iterdir())
        F.scan()
        self.assertTrue(closed.exists())
        os.utime(closed, (time.time() - F.KEEP_CLOSED - 60,) * 2)
        F.scan()
        self.assertFalse(closed.exists())


class SendTests(Base):
    def test_sent_now_closes_the_card(self):
        cid = self.post()
        self.assertEqual(F.send(cid, "use the new one"), {"ok": True, "state": "sent"})
        self.assertEqual(self.sent, [("tO", f'Feedback from the user on your warning {cid} "Keep the old column": use the new one')])
        self.assertEqual(F.scan(), [])
        self.assertEqual(self.cli("send", "--id", cid, "--text", "again")[0], 3)
        self.worker.assert_not_called()

    def test_a_text_file_that_cannot_be_written_keeps_the_feedback_held(self):
        cid = self.post()
        with patch.object(F, "compose", side_effect=OSError("disk full")):
            code, out = self.cli("send", "--id", cid, "--text", "a\nb")
        self.assertEqual((code, json.loads(out)["state"], json.loads(out)["why"], self.sent), (0, "held", "error", []))
        self.worker.assert_called()

    def test_held_in_a_dialog_then_sent_once(self):
        cid = self.post()
        self.rows["tO"]["status"] = "blocked"
        self.assertEqual(F.send(cid, "stop"), {"ok": True, "state": "held", "why": "dialog"})
        self.worker.assert_called_once()
        self.assertEqual(F.scan()[0]["feedback"], {"text": "stop", "state": "held", "why": "dialog"})
        self.naps = [lambda: None, lambda: self.rows["tO"].update(status="idle")]
        F.deliver()
        F.deliver()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(F.scan(), [])

    def test_never_over_the_users_draft_and_a_wait_writes_nothing(self):
        cid = self.post()
        self.drafts["tO"] = "half a sentence"
        self.assertEqual(F.send(cid, "stop")["why"], "draft")
        path = Path(F.card_path(cid))
        before = path.stat().st_mtime_ns
        self.naps = [lambda: self.assertEqual(path.stat().st_mtime_ns, before), self.drafts.clear]
        F.deliver()
        self.assertEqual(len(self.sent), 1)

    def test_one_orchestrator_in_a_dialog_holds_back_no_other(self):
        a, b = self.post(), self.post("tO2")
        self.rows["tO"]["status"] = self.rows["tO2"]["status"] = "blocked"
        F.send(a, "first")
        F.send(b, "second")
        self.naps = [lambda: self.rows["tO2"].update(status="idle"), lambda: self.rows["tO"].update(status="idle")]
        F.deliver()
        self.assertEqual([addr for addr, _ in self.sent], ["tO2", "tO"])

    def test_a_silent_hc_is_waited_for_and_then_left_to_the_next_scan(self):
        cid = self.post()
        self.rows["tO"]["status"] = "blocked"
        F.send(cid, "stop")
        self.down, now = True, [time.time()]

        def later():
            now[0] += F.C.HC_DOWN_FOR
        answers = lambda: setattr(self, "down", False)
        silent = lambda: setattr(self, "down", True)
        self.naps = [later, answers, silent, later, later]
        with patch.object(F.C.time, "time", side_effect=lambda: now[0]):
            F.deliver()
            self.assertEqual((self.naps, self.sent), ([], []))
            self.naps = [answers, lambda: self.rows["tO"].update(status="idle")]
            F.deliver()
        self.assertEqual(len(self.sent), 1)

    def test_a_sender_that_died_is_never_repeated(self):
        cid = self.post()
        with patch.object(self.chat, "try_send", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            F.send(cid, "stop")
        self.assertEqual(F.scan()[0]["feedback"]["state"], "sending")  # this process still lives
        with self.assertRaises(F.Refused):
            F.dismiss(cid)
        with patch.object(F.os, "kill", side_effect=ProcessLookupError):
            self.assertEqual(F.scan()[0]["feedback"]["state"], "maybe")
            F.deliver()
            self.assertEqual(self.sent, [])
            self.assertEqual(F.send(cid, "stop")["state"], "sent")  # the user's own click

    def test_a_send_cut_by_its_timeout_may_have_arrived(self):
        cid = self.post()
        for error in ("Command '['hc', 'send', 't1', 'the release is blocked, nothing was typed']' timed out after 30 seconds", "", "the core closed the connection",
                      '{"error":{"hint":"it may still have been typed; check with hc read before retrying"}}'):
            with patch.object(F.S, "send_submitted", return_value=(1, error)):
                self.assertEqual(F.send(cid, "stop")["state"], "maybe", error)
            self.assertEqual(F.scan()[0]["feedback"]["state"], "maybe")
            F.deliver()
        self.assertEqual(self.sent, [])

    def test_a_refusal_before_typing_is_tried_again(self):
        cid = self.post()
        for error in ('{"error":{"hint":"nothing was typed; check hc read tO"}}', '{"error":{"kind":"finished","message":"tO has finished"}}'):
            with patch.object(F.S, "send_submitted", return_value=(1, error)):
                self.assertEqual(F.send(cid, "stop"), {"ok": True, "state": "held", "why": "error"})
        F.deliver()
        self.assertEqual(len(self.sent), 1)

    def test_a_slow_sender_never_touches_what_the_user_did_meanwhile(self):
        cid = self.post()

        def slow(_addr, _line):
            with patch.object(F, "SENDING_FOR", -1):
                F.dismiss(cid)
            return 1, "killed"
        with patch.object(F.S, "send_submitted", side_effect=slow):
            F.send(cid, "stop")
        self.assertEqual(F.scan(), [])

    def test_a_text_that_starts_with_a_dash(self):
        self.assertEqual(self.cli("send", "--id", self.post(), "--text=-nope\n-b")[0], 0)

    def test_the_line_is_one_line_of_at_most_300_characters(self):
        cid = self.post(decision="d" * 200)
        card = F.load(cid)
        short = F.compose(card, "no, take the other one")
        self.assertTrue(short.endswith(": no, take the other one"))
        for text in ("x" * 250, "two\nlines", "y" * 5000):
            line = F.compose(card, text)
            path = os.path.join(F.DIR, f"{cid}.feedback.md")
            self.assertTrue(line.endswith(path), line)
            self.assertIn(text, Path(path).read_text())
            self.assertLessEqual(len(line), 300)
            self.assertNotIn("\n", line)
        for n in range(1, 300):
            self.assertLessEqual(len(F.compose(card, "z" * n)), 300)

    def test_escape_codes_never_reach_the_terminal(self):
        cid = self.post()
        F.send(cid, "stop\x1b[201~\x03 now")
        self.assertTrue(self.sent[0][1].endswith(": stop[201~ now"))

    def test_an_empty_feedback_is_refused(self):
        code, out = self.cli("send", "--id", self.post(), "--text", "  ")
        self.assertEqual((code, json.loads(out)["ok"]), (2, False))


if __name__ == "__main__":
    unittest.main()
