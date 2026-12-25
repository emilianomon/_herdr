#!/usr/bin/env python3
"""Checks of bin/suggestions.py (OVERSEER SUGGESTIONS). Run: python3 -B bin/test-suggestions.py"""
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
import suggestions as G  # noqa: E402

ORC = "/w/orchestrator"  # the Settings Orchestrator folder of these checks
CARD = {"title": "Review the open change", "text": "It waits since Monday.", "space": "web task", "links": ["https://git.example/1"]}


def row(addr, name=None, cwd=ORC, agent="claude-code"):
    return {"address": addr, "agent": agent, "cwd": cwd, "parent": None, "state": "live", "status": "idle", "name": name}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.rows = {r["address"]: r for r in (row("tV", G.owners.OVERSEER), row("tO"), row("tW", cwd="/w/web-1"), row("tS", agent="zsh"))}
        self.labels, self.sent, self.drafts, self.dialogs, self.down, self.naps = {}, [], {}, set(), False, []
        self.chat = G.C.review_chat()
        home = lambda p: bool(p) and (p == ORC or p.startswith(ORC + "/"))
        for p in (patch.object(G, "DIR", os.path.join(self.tmp.name, "suggestions")),
                  patch.object(G, "CALLER", "tV"),
                  patch.object(G.integration, "ORC_HOMES", (ORC,)),
                  patch.object(G.integration, "in_orchestrator_home", side_effect=home),
                  patch.object(G.S, "hc_live", side_effect=lambda: None if self.down else list(self.rows.values())),
                  patch.object(G.S, "hc_get", side_effect=self.get),
                  patch.object(G.S, "typed_draft", side_effect=lambda a, h, screen=None: self.drafts.get(a, "")),
                  patch.object(G.S, "send_submitted", side_effect=self.typed),
                  patch.object(self.chat, "dialog_open", side_effect=lambda a: a in self.dialogs),
                  patch.object(self.chat, "queue_dir", side_effect=lambda a: os.path.join(self.tmp.name, "queue", a)),
                  patch.object(G, "start_worker"), patch.object(G.time, "sleep", side_effect=self.sleep)):
            p.start()
            self.addCleanup(p.stop)
        self.worker = G.start_worker

    def get(self, a):
        r = self.rows.get(a)
        return r and {"address": a, "state": "live", "labels": self.labels.get(a, {}),
                      "status": {"state": r["status"], "app": r["agent"]}, "foreground": {"argv": ["claude"]}}

    def typed(self, addr, line):
        self.sent.append((addr, line))
        return 0, ""

    def sleep(self, _s):
        if not self.naps:
            raise AssertionError("the worker waits with nothing left to change")
        self.naps.pop(0)()

    def post(self, **fields):
        return G.post({**CARD, **fields})[0]["id"]

    def approved(self, **fields):
        cid = self.post(**fields)
        G.approve(cid, 1)
        return cid

    def cli(self, *argv, caller="tV", stdin=""):
        out = io.StringIO()
        with patch.object(G, "CALLER", caller), contextlib.redirect_stdout(out), patch.object(sys, "stdin", io.StringIO(stdin)):
            return G.main(list(argv)), out.getvalue()

    def items(self):
        return {i["id"]: i for i in G.scan()["items"]}

    def listed(self):
        return {i["id"]: i for i in G.listed()}

    def move(self, new, old="tV"):
        """The permanent Orchestrator is back in another terminal."""
        self.rows[new] = {**self.rows.pop(old), "address": new}


class CommandTests(Base):
    def test_only_the_permanent_orchestrator_has_cards(self):
        cid = self.post()
        for caller in ("tO", "tW", "tS", "gone", None):
            for argv in (("post",), ("list",), ("update", cid), ("withdraw", cid), ("started", cid, "--terminal", "tO"), ("failed", cid, "--why", "x")):
                code, out = self.cli(*argv, caller=caller, stdin=json.dumps(CARD))
                self.assertEqual((code, out.startswith("refused: only the permanent")), (3, True), (caller, argv))

    def test_refused_without_an_orchestrator_folder(self):
        with patch.object(G.integration, "ORC_HOMES", ()):
            code, out = self.cli("post", stdin=json.dumps(CARD))
        self.assertEqual(code, 3)
        self.assertIn("no Orchestrator folder set", out)

    def test_hc_silent(self):
        cid = self.post()
        self.down = True
        self.assertEqual(self.cli("list")[0], 1)
        self.assertEqual(list(self.items()), [cid])

    def test_a_card_holds_what_the_panel_and_the_list_show(self):
        cid = self.post(links=[{"label": "PR", "url": "https://git.example/1"}])
        item, line = self.items()[cid], self.listed()[cid]
        for x in (item, line):
            self.assertEqual((x["state"], x["title"], x["text"], x["space"], x["links"], x["edited"]),
                             ("open", CARD["title"], CARD["text"], "web task", [{"label": "PR", "url": "https://git.example/1"}], False))
        self.assertEqual((item["rev"], item["answer"], line["file"]), (1, None, None))

    def test_limits_name_the_field(self):
        for bad, words in (({"title": "x" * 121}, "title has 121 characters, at most 120"), ({"text": ""}, "text is missing"),
                           ({"owner": "x"}, "unknown field: owner"), ({"links": ["file:///etc/passwd"]}, "http")):
            code, out = self.cli("post", stdin=json.dumps({**CARD, **bad}))
            self.assertEqual(code, 2, bad)
            self.assertIn(words, out)
        self.assertEqual(self.cli("post", stdin="{")[0], 2)
        with patch.object(G, "OPEN_MAX", 1):
            self.post()
            self.assertEqual(self.cli("post", stdin=json.dumps({**CARD, "title": "another"}))[0], 3)

    def test_the_same_title_keeps_its_card(self):
        cid = self.post()
        code, out = self.cli("post", "--json", stdin=json.dumps({**CARD, "title": "review the  open change"}))
        self.assertEqual((code, json.loads(out)), (0, {"id": cid, "new": False, "state": "open"}))
        G.decline(cid)
        self.assertNotEqual(self.post(), cid)

    def test_update_changes_only_what_it_names(self):
        cid = self.post()
        self.assertEqual(self.cli("update", cid, stdin=json.dumps({"text": "New facts."}))[0], 0)
        item = self.items()[cid]
        self.assertEqual((item["title"], item["text"], item["rev"]), (CARD["title"], "New facts.", 2))
        G.update(cid, {"text": "New facts."})
        self.assertEqual(self.items()[cid]["rev"], 2)
        self.assertEqual(self.cli("update", cid, stdin="{}")[0], 2)

    def test_withdraw(self):
        cid = self.post()
        self.assertEqual(self.cli("withdraw", cid)[0], 0)
        self.assertEqual((self.items(), self.listed()), ({}, {}))
        self.assertIn("is withdrawn", self.cli("withdraw", cid)[1])
        self.assertEqual(self.cli("withdraw", "../x")[0], 3)


class EditTests(Base):
    def test_the_users_text_stays(self):
        cid = self.post()
        self.assertEqual(G.edit(cid, "My words."), {"ok": True, "rev": 2})
        for data in ({"text": "again"}, {"title": "again"}):
            self.assertEqual(self.cli("update", cid, stdin=json.dumps(data))[0], 3)
        self.assertEqual(self.cli("withdraw", cid)[0], 3)
        G.update(cid, {"space": "other", "links": []})
        item = self.items()[cid]
        self.assertEqual((item["text"], item["space"], item["edited"]), ("My words.", "other", True))

    def test_a_save_without_a_change_is_no_edit(self):
        cid = self.post()
        G.edit(cid, CARD["text"])
        self.assertEqual((self.items()[cid]["edited"], self.items()[cid]["rev"]), (False, 1))

    def test_a_card_taken_back_while_the_user_writes_comes_back(self):
        cid = self.post()
        G.withdraw(cid)
        G.edit(cid, "My words.")
        item = self.items()[cid]
        self.assertEqual((item["state"], item["text"], item["edited"]), ("open", "My words.", True))
        self.assertEqual(self.cli("withdraw", cid)[0], 3)
        self.assertEqual(list(Path(G.DIR, "closed").iterdir()), [])

    def test_only_an_open_card_is_edited(self):
        cid = self.approved()
        code, out = self.cli("edit", "--id", cid, "--text", "late")
        self.assertEqual((code, json.loads(out)["ok"]), (3, False))
        self.assertEqual(self.cli("edit", "--id", self.post(title="two"), "--text", " ")[0], 2)
        self.assertEqual(self.cli("edit", "--id", self.post(title="three"), "--text=-a\n-b")[0], 0)


class ApproveTests(Base):
    def test_one_line_and_the_final_text(self):
        cid = self.post()
        G.edit(cid, "My words.")
        self.assertEqual(G.approve(cid, 2), {"ok": True, "state": "approved"})
        self.worker.assert_called_once()
        self.assertEqual(self.items()[cid]["answer"]["state"], "held")
        G.deliver()
        G.deliver()
        path = G.text_path(cid)
        [(addr, line)] = self.sent
        self.assertEqual(addr, "tV")
        self.assertTrue(line.startswith(f'Herdr suggestion (the user clicked): APPROVED {cid} "Review the'), line)
        self.assertTrue(line.endswith(f'": start a new Orchestrator with {path}'), line)
        text = Path(path).read_text(encoding="utf-8")
        for part in (f"# {CARD['title']}", cid, "Space: web task", "\nMy words.\n", "- https://git.example/1"):
            self.assertIn(part, text)
        self.assertNotIn(CARD["text"], text)
        item, entry = self.items()[cid], self.listed()[cid]
        self.assertEqual((item["state"], item["answer"]["state"], entry["state"], entry["file"], entry["terminal"]),
                         ("approved", "sent", "approved", path, None))

    def test_a_second_approve_sends_nothing(self):
        cid = self.approved()
        self.assertEqual(G.approve(cid, 1)["state"], "approved")
        G.deliver()
        self.assertEqual(G.approve(cid, 1)["state"], "approved")
        G.started(cid, "tO")
        self.assertEqual(G.approve(cid, 1)["state"], "started")
        G.deliver()
        self.assertEqual(len(self.sent), 1)

    def test_a_card_that_changed_since_the_user_read_it_is_refused(self):
        cid = self.post()
        G.update(cid, {"text": "Something else."})
        code, out = self.cli("approve", "--id", cid, "--rev", "1")
        self.assertEqual((code, json.loads(out)["ok"]), (3, False))
        self.assertEqual(self.items()[cid]["state"], "open")

    def test_only_an_approved_card_starts_and_only_once(self):
        cid = self.post()
        self.assertEqual(self.cli("started", cid, "--terminal", "tO")[0], 3)
        self.assertEqual(self.cli("failed", cid, "--why", "x")[0], 3)
        G.approve(cid, 1)
        for bad in ("gone", "tV"):
            self.assertEqual(self.cli("started", cid, "--terminal", bad)[0], 3)
        self.assertEqual(self.cli("started", cid, "--terminal", "tO")[0], 0)
        self.assertEqual(self.cli("started", cid, "--terminal", "tO")[0], 0)
        self.rows["tN"] = row("tN")
        self.assertEqual(self.cli("started", cid, "--terminal", "tN")[0], 3)
        self.assertEqual(self.cli("failed", cid, "--why", "x")[0], 3)
        self.assertEqual((self.items()[cid]["state"], self.items()[cid]["terminal"]), ("started", "tO"))
        G.deliver()
        self.assertEqual(self.sent, [])  # it started from the list before its line went out

    def test_a_started_card_leaves_with_its_terminal_or_after_a_day(self):
        a, b = self.approved(), self.approved(title="two")
        self.rows["tN"] = row("tN")
        G.started(a, "tO")
        G.started(b, "tN")
        del self.rows["tO"]
        self.down = True
        self.assertEqual(set(self.items()), {a, b})
        self.down = False
        self.assertEqual(set(self.items()), {b})
        with patch.object(G, "STARTED_FOR", -1):
            self.assertEqual(self.items(), {})

    def test_a_failed_start_and_its_retry(self):
        cid = self.approved()
        G.deliver()
        self.assertEqual(G.retry(cid)["state"], "approved")  # still being started: nothing goes out
        G.deliver()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.cli("failed", cid, "--why", "no  launcher")[0], 0)
        self.assertEqual((self.items()[cid]["state"], self.items()[cid]["why"], self.items()[cid]["answer"]), ("failed", "no launcher", None))
        G.retry(cid)
        G.deliver()
        self.assertEqual((len(self.sent), self.items()[cid]["state"], self.items()[cid]["why"]), (2, "approved", None))

    def test_an_answer_nobody_acts_on_can_be_sent_again(self):
        cid = self.approved()
        G.deliver()
        with patch.object(G, "STALE_FOR", -1):
            G.retry(cid)
        G.deliver()
        self.assertEqual(len(self.sent), 2)


class RestartTests(Base):
    def test_the_panel_looks_again_while_a_line_is_typed_and_after_a_dead_sender(self):
        cid = self.approved()
        seen = []
        with patch.object(G.C, "type_line", side_effect=lambda *_a: seen.append(G.scan()["waiting"]) or sys.exit(1)):
            self.assertRaises(SystemExit, G.deliver)
        self.assertEqual(seen, [True])
        self.worker.reset_mock()
        with patch.object(G.C, "sender_alive", return_value=False):
            self.assertTrue(G.scan()["waiting"])
            self.worker.assert_called_once()
            G.deliver()
        self.assertEqual((len(self.sent), self.items()[cid]["answer"]["state"], G.scan()["waiting"]), (1, "sent", False))

    def test_the_panel_looks_again_until_a_restart_is_seen(self):
        self.approved()
        G.deliver()
        self.move("t99")
        self.down = True
        self.assertTrue(G.scan()["waiting"])
        self.down = False
        G.scan()
        G.deliver()
        self.assertEqual([a for a, _ in self.sent], ["tV", "t99"])

    def test_a_restart_before_the_start_brings_the_line_again(self):
        cid = self.approved()
        G.deliver()
        self.worker.reset_mock()
        G.scan()
        self.worker.assert_not_called()
        self.move("t99")
        G.scan()
        self.worker.assert_called_once()
        G.deliver()
        self.assertEqual([a for a, _ in self.sent], ["tV", "t99"])
        with patch.object(G, "CALLER", "t99"):
            G.started(cid, "tO")
        self.move("t100", old="t99")
        G.scan()
        G.deliver()
        self.assertEqual(len(self.sent), 2)

    def test_a_labelled_terminal_is_the_cards_orchestrator(self):
        cid = self.approved()
        G.deliver()
        self.labels["tO"] = {G.LABEL: cid}
        self.move("t99")
        G.scan()
        G.deliver()
        self.assertEqual(len(self.sent), 1)
        self.assertEqual((self.items()[cid]["state"], self.items()[cid]["terminal"]), ("started", "tO"))

    def test_the_list_finds_a_labelled_terminal(self):
        cid = self.approved()
        self.labels["tO"] = {G.LABEL: cid}
        self.assertEqual((self.listed()[cid]["state"], self.listed()[cid]["terminal"]), ("started", "tO"))

    def test_a_failed_start_that_runs_after_all_is_started(self):
        cid = self.approved()
        self.labels["tO"] = {G.LABEL: cid}
        self.assertEqual(self.cli("failed", cid, "--why", "timed out")[0], 3)
        self.assertEqual(self.items()[cid]["state"], "started")


class SendTests(Base):
    def test_decline_closes_at_once_and_is_told_once(self):
        cid = self.post()
        self.dialogs.add("tV")
        G.decline(cid)
        self.assertEqual(G.scan(), {"items": [], "waiting": True})
        self.assertEqual(self.listed()[cid]["state"], "declined")
        self.assertFalse({"text", "links"} & set(self.listed()[cid]))
        self.naps = [self.dialogs.clear]
        G.deliver()
        G.deliver()
        self.assertEqual(self.sent, [("tV", f'Herdr suggestion (the user clicked): DECLINED {cid} "{CARD["title"]}": do not suggest it again')])
        self.assertEqual((G.scan(), self.listed()[cid]["state"]), ({"items": [], "waiting": False}, "declined"))
        self.assertEqual(self.cli("approve", "--id", cid, "--rev", "1")[0], 3)

    def test_held_by_a_dialog_a_draft_and_a_missing_overseer(self):
        cid = self.approved()
        self.rows["tV"]["status"] = "blocked"
        whys = []

        def then(change):
            def nap():
                whys.append(self.items()[cid]["answer"]["why"])
                change()
            return nap
        self.naps = [then(lambda: (self.rows["tV"].update(status="idle"), self.drafts.update(tV="half a sentence"))),
                     then(lambda: self.rows.update(gone=self.rows.pop("tV")) or self.rows["gone"].update(name=None))]
        G.deliver()  # ends: nobody to send it to
        whys.append(self.items()[cid]["answer"]["why"])
        self.assertEqual((whys, self.sent), (["dialog", "draft", "gone"], []))
        self.rows["t99"] = row("t99", G.owners.OVERSEER)
        self.worker.reset_mock()
        G.scan()
        self.worker.assert_called_once()
        G.deliver()
        self.assertEqual([a for a, _ in self.sent], ["t99"])

    def test_a_waiting_answer_writes_nothing(self):
        cid = self.approved()
        self.drafts["tV"] = "half a sentence"
        path = Path(G.card_path(cid))
        seen = []
        self.naps = [lambda: seen.append(path.stat().st_mtime_ns), lambda: (seen.append(path.stat().st_mtime_ns), self.drafts.clear())]
        G.deliver()
        self.assertEqual((len(set(seen)), len(self.sent)), (1, 1))

    def test_a_sender_that_died_sends_again(self):
        cid = self.approved()
        with patch.object(self.chat, "try_send", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            G.deliver()
        self.assertEqual(self.items()[cid]["answer"]["state"], "sending")
        with patch.object(G.os, "kill", side_effect=ProcessLookupError):
            G.deliver()
        self.assertEqual((len(self.sent), self.items()[cid]["answer"]["state"]), (1, "sent"))

    def test_a_send_that_may_have_arrived_goes_out_once_more(self):
        cid, tries = self.approved(), []
        self.naps = [lambda: None]
        with patch.object(G.S, "send_submitted", side_effect=lambda a, m: tries.append(m) or (1, "timed out")):
            G.deliver()
        self.assertEqual((len(tries), self.items()[cid]["answer"]["state"]), (2, "sent"))

    def test_a_refusal_before_typing_is_tried_until_it_works(self):
        self.approved()
        error = '{"error":{"hint":"nothing was typed; check hc read tV"}}'
        answers = [(1, error)] * 3
        self.naps = [lambda: None] * 3
        with patch.object(G.S, "send_submitted", side_effect=lambda a, m: answers.pop() if answers else self.typed(a, m)):
            G.deliver()
        self.assertEqual(len(self.sent), 1)

    def test_answered_while_its_line_goes_out(self):
        cid = self.approved()

        def quick(a, m):
            G.started(cid, "tO")
            return self.typed(a, m)
        with patch.object(G.S, "send_submitted", side_effect=quick):
            G.deliver()
        self.assertEqual((self.items()[cid]["state"], len(self.sent)), ("started", 1))

    def test_hc_is_never_asked_under_the_lock(self):
        cid = self.approved()
        held, real, ask = [], G.lock, self.get

        @contextlib.contextmanager
        def lock():
            with real():
                held.append(1)
                yield
                held.pop()

        def outside(value):
            self.assertEqual(held, [])
            return value
        with patch.object(G, "lock", lock), patch.object(G.S, "hc_get", side_effect=lambda a: outside(ask(a))), \
                patch.object(G.S, "hc_live", side_effect=lambda: outside(list(self.rows.values()))):
            G.scan()
            G.deliver()
            G.listed()
            G.failed(cid, "x")
            G.retry(cid)
            G.deliver()
            G.started(cid, "tO")

    def test_the_line_is_at_most_300_characters(self):
        card = G.load(self.approved(title="t" * 120))
        self.assertLessEqual(len(G.compose(card)), 300)
        with patch.object(G, "DIR", "/" + "d" * 170):
            self.assertLessEqual(len(G.compose(card)), 300)

    def test_escape_codes_never_reach_the_terminal(self):
        self.approved(title="stop\x1b[201~\x03 now")
        G.deliver()
        self.assertIn('"stop[201~ now"', self.sent[0][1])

    def test_closed_cards_and_texts_go_after_a_month(self):
        cid = self.approved()
        G.started(cid, "tO")
        with patch.object(G, "STARTED_FOR", -1):
            G.scan()
        old = [Path(G.card_path(cid, "closed")), Path(G.text_path(cid))]
        for path in old:
            self.assertTrue(path.exists())
            os.utime(path, (time.time() - G.KEEP_CLOSED - 60,) * 2)
        G.scan()
        self.assertFalse(any(path.exists() for path in old))


if __name__ == "__main__":
    unittest.main()
