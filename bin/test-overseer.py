#!/usr/bin/env python3
"""bin/overseer.py (PERMANENT ORCHESTRATOR): start, restart, holds, watch lines, ending marks. Run: python3 -B bin/test-overseer.py"""
import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import overseer as V  # noqa: E402

NOW = 1_800_000_000.0
SID = "11111111-2222-3333-4444-555555555555"


def row(addr, parent=None, cwd="/w/repo", agent="claude-code", name=None, status="idle", turn=1):
    return {"address": addr, "parent": parent, "cwd": cwd, "agent": agent, "name": name, "status": status, "turn": turn, "state": "live"}


def space(sid, name, *terminals):
    return {"id": sid, "name": name, "machine": None, "tabs": [{"id": sid + t, "terminals": [{"terminal": t}]} for t in terminals]}


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.home = str(self.root / "orc")
        os.makedirs(self.home)
        self.rows, self.spaces, self.calls, self.sent = [], [], [], []
        self.status, self.accept, self.new, self.task, self.fails = "idle", True, 0, {}, False
        d = self.root / "session"
        entry = {"kind": "claude", "session": SID, "session_cwd": self.home, "cwd": self.home, "mode": "auto", "flags": ["--model", "m"]}
        for p in (patch.multiple(V, DIR=str(d / "overseer"), STATE=str(d / "overseer/state.json"),
                                 ENDING=str(d / "overseer/ending.json"), TRANSFER=str(d / "transfer")),
                  patch.object(V.conflicts, "CACHE", str(d / "overseer/edits.json")),
                  patch.multiple(V.S, FROZEN=str(d / "frozen"), RESTORE_LOCK=str(d / "restore.lock"), sh=self.sh, hc_get=self.get,
                                 hc_live=lambda: self.rows, herdr_ls=lambda: {"spaces": self.spaces},
                                 auto_restore_due=lambda: self.due, classify=lambda *a: dict(entry), resumable=lambda e: self.resumable,
                                 settle_agent=lambda *a: None, send_submitted=lambda a, m: self.sent.append((a, m)) or (0, "")),
                  patch.multiple(V.integration, ORCHESTRATOR_DIR=self.home, ORC_SPACES=("orc",),
                                 in_orchestrator_home=lambda p: (p or "").startswith(self.home),
                                 provider_json=lambda args, default=None, timeout=0: self.provider(args)),
                  patch.object(V, "_review_chat", lambda: types.SimpleNamespace(Fail=RuntimeError, try_send=self.try_send))):
            p.start()
            self.addCleanup(p.stop)
        self.due, self.resumable = None, (True, "")

    def provider(self, args):
        if args[0] == "overseer-prompt":
            return {"prompt": "be the overseer"}
        return {"task": self.task.get(args[2])}

    def sh(self, args, timeout=0):
        self.calls.append(args)
        if args[1] == "run":
            if self.fails:
                return 1, "", "no core"
            self.new += 1
            addr = f"v{self.new}"
            self.rows.append(row(addr, cwd=self.home, name=V.NAME))
            return 0, json.dumps({"address": addr}), ""
        if args[1] == "kill":
            self.rows[:] = [r for r in self.rows if r["address"] != args[2]]
        return 0, "", ""

    def get(self, addr):
        r = next((r for r in self.rows if r["address"] == addr), None)
        return r and {**r, "labels": {V.LABEL: "1"} if r["name"] == V.NAME else {}, "status": {"state": self.status}}

    def try_send(self, addr, line, g):
        if self.accept:
            self.sent.append((addr, line))
        return "send" if self.accept else None

    def runs(self):
        return [c for c in self.calls if c[1] == "run"]

    def kill(self):
        self.rows[:] = [r for r in self.rows if r["name"] != V.NAME]

    def state(self):
        return json.loads(Path(V.STATE).read_text())


class Start(Base):
    def test_a_fresh_start_sends_the_provider_prompt(self):
        reply = V.tick(NOW)
        self.assertEqual((reply["state"], reply["address"]), ("started", "v1"))
        [run] = self.runs()
        for part in ("--no-parent", "--no-notify", "--bg", f"{V.LABEL}=1", V.NAME, self.home, "be the overseer"):
            self.assertIn(part, run)
        self.assertNotIn("--resume", run)

    def test_a_live_one_is_never_started_twice(self):
        V.tick(NOW)
        self.assertEqual(V.tick(NOW + 30)["state"], "live")
        self.assertEqual(len(self.runs()), 1)

    def test_two_ticks_at_once_start_one(self):
        os.makedirs(V.DIR)
        with open(os.path.join(V.DIR, "tick.lock"), "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            self.assertEqual(V.tick(NOW)["state"], "busy")
        self.assertEqual(self.runs(), [])

    def test_it_comes_back_with_its_session(self):
        V.tick(NOW)
        V.tick(NOW + 30)
        self.kill()
        self.assertEqual(V.tick(NOW + 1000)["address"], "v2")
        self.assertEqual(self.runs()[1][-2:], ["--resume", SID])
        self.assertNotIn("be the overseer", self.runs()[1])

    def test_a_session_that_cannot_be_resumed_starts_fresh(self):
        V.tick(NOW)
        V.tick(NOW + 30)
        self.kill()
        self.resumable = (False, "no transcript")
        V.tick(NOW + 1000)
        self.assertEqual(self.runs()[1][-1], "be the overseer")

    def test_quick_ends_back_off_then_start_fresh(self):
        now = NOW
        V.tick(now)
        V.tick(now + 30)
        for quick, wait in ((1, 60), (2, 120), (3, 240), (4, 300)):
            now += 40
            self.kill()
            self.assertEqual(V.tick(now)["state"], "waiting")
            self.assertEqual(V.tick(now + wait - 1)["state"], "waiting")
            now += wait
            self.assertEqual(V.tick(now)["state"], "started")
        self.assertEqual(["--resume" in r for r in self.runs()], [False, True, True, False, False])
        self.assertEqual(self.state()["previous"]["session"], SID)

    def test_a_failed_start_backs_off(self):
        self.fails = True
        self.assertEqual(V.tick(NOW)["state"], "failed")
        self.assertEqual(V.tick(NOW + 30)["state"], "waiting")
        self.fails = False
        self.assertEqual(V.tick(NOW + 61)["state"], "started")

    def test_no_folder_no_permanent_orchestrator(self):
        V.tick(NOW)
        with patch.object(V.integration, "ORCHESTRATOR_DIR", ""):
            self.assertEqual(V.tick(NOW + 30)["state"], "off")
        self.assertEqual(self.rows, [])

    def test_another_folder_starts_a_new_one_there(self):
        V.tick(NOW)
        V.tick(NOW + 30)
        other = str(self.root / "orc2")
        os.makedirs(other)
        with patch.object(V.integration, "ORCHESTRATOR_DIR", other):
            self.assertEqual(V.tick(NOW + 60)["address"], "v2")
        self.assertIn(other, self.runs()[1])
        self.assertNotIn("--resume", self.runs()[1])

    def test_another_folder_while_it_is_down_starts_a_new_one_there(self):
        V.tick(NOW)
        V.tick(NOW + 30)
        self.kill()
        other = str(self.root / "orc2")
        os.makedirs(other)
        with patch.object(V.integration, "ORCHESTRATOR_DIR", other):
            self.assertEqual(V.tick(NOW + 1000)["address"], "v2")
        self.assertIn(other, self.runs()[1])
        self.assertNotIn("--resume", self.runs()[1])

    def test_one_listed_that_hc_get_does_not_answer_for_is_not_taken_for_ended(self):
        V.tick(NOW)
        V.tick(NOW + 30)
        before = self.state()
        with patch.object(V.S, "hc_get", lambda addr: None):
            self.assertEqual(V.tick(NOW + 60), {"state": "unknown", "waiting": True})
        self.assertEqual(self.state(), before)
        self.assertEqual(len(self.runs()), 1)


    def test_a_cli_that_is_not_installed_opens_no_terminal_again(self):
        V.tick(NOW)
        self.kill()
        self.assertEqual(V.tick(NOW + 5)["state"], "waiting")
        sh = self.sh
        with patch.object(V.S, "sh", lambda args, timeout=0: (0, "motd\nherdr-no-cli", "") if args[0] == "zsh" else sh(args)):
            failed, waits = V.tick(NOW + 5000), V.tick(NOW + 5005)
        self.assertEqual((failed["state"], waits["state"]), ("failed", "waiting"))
        for reply in (failed, waits):  # the Notes line shows the reason as long as it waits
            self.assertEqual((reply["why"], reply["retry_at"]), ("claude is not installed", self.state()["retry_at"]))
        self.assertEqual(len(self.runs()), 1)
        with patch.object(V.S, "sh", lambda args, timeout=0: (1, "", "timed out") if args[0] == "zsh" else sh(args)):
            self.assertEqual(V.tick(NOW + 9000)["state"], "started")  # a slow shell says nothing about the CLI
        self.assertNotIn("why", self.state())

    def test_the_built_in_prompt_quotes_the_paths(self):
        with patch.object(V.integration, "provider_json", lambda *a, **k: {}), patch.object(V.S, "HERDR_DIR", "/a b/herdr"):
            text = V.first_prompt()
        self.assertIn("python3 '/a b/herdr/bin/session.py' find", text)
        self.assertIn("python3 '/a b/herdr/bin/space-note.py' append", text)
        self.assertIn("python3 '/a b/herdr/bin/suggestions.py' list --json", text)
        self.assertRegex(text, r"--label herdr\.suggestion=<card id> .*-- '/a b/herdr/bin/herdr-\w+' ")
        self.assertIn('{"title", "text", "space", "links": [{"label", "url"}]}', text)
        self.assertIn("python3 '/a b/herdr/bin/conflicts.py' --json", text)


class Relaunch(Base):
    def setUp(self):
        super().setUp()
        V.tick(NOW)
        V.tick(NOW + 30)
        self.calls.clear()

    def test_a_running_turn_is_stopped_only_when_nothing_holds_it(self):
        os.makedirs(os.path.dirname(V.S.FROZEN), exist_ok=True)
        Path(V.S.FROZEN).write_text("")
        ok, note, stopped = V.relaunch("v1", "go on", interrupt=True)
        self.assertEqual((ok, stopped, self.calls), (False, False, []))
        self.assertIn(note, V.S.HOLD_REASONS)
        os.remove(V.S.FROZEN)
        self.assertEqual(V.relaunch("v1", "go on", interrupt=True)[0], True)
        self.assertEqual([c[1] for c in self.calls][:2], ["interrupt", "kill"])
        self.assertEqual(self.sent, [("v2", "go on")])

    def test_a_failed_start_keeps_the_message_for_the_next_one(self):
        self.fails = True
        ok, _, stopped = V.relaunch("v1", "go on")
        self.assertEqual((ok, stopped, self.sent), (False, True, []))
        self.fails = False
        V.tick(NOW + 5000)
        V.tick(NOW + 5030)
        V.tick(NOW + 5060)
        self.assertEqual([line for _, line in self.sent], ["go on"])


class Held(Base):
    def test_never_started_during_a_shutdown_or_restore(self):
        os.makedirs(os.path.dirname(V.S.FROZEN))
        Path(V.S.FROZEN).write_text("")
        self.assertEqual(V.tick(NOW)["held"], "shutdown")
        os.remove(V.S.FROZEN)
        os.mkdir(V.S.RESTORE_LOCK)
        with patch.object(V.S, "restore_lock_stale", lambda: False):
            self.assertEqual(V.tick(NOW)["held"], "restore")
        os.rmdir(V.S.RESTORE_LOCK)
        self.assertEqual(self.runs(), [])
        self.assertEqual(V.tick(NOW)["state"], "started")

    def test_waits_for_an_auto_restore_but_not_forever(self):
        self.due = (1, 0)
        self.assertEqual(V.tick(NOW)["held"], "restore due")
        self.assertEqual(V.tick(NOW + V.RESTORE_DUE_FOR)["state"], "started")

    def test_end_only_while_frozen(self):
        V.tick(NOW)
        with self.assertRaises(V.Fail):
            V.end()
        Path(V.S.FROZEN).write_text("")
        self.assertEqual(V.end(), "ended v1")
        self.assertEqual(self.rows, [])
        self.assertEqual(V.tick(NOW + 60)["state"], "held")
        os.remove(V.S.FROZEN)
        self.assertEqual(V.tick(NOW + 900)["state"], "started")
        self.assertIn("--resume", self.runs()[1])

    def test_relaunch_moves_it_to_a_new_terminal_with_its_session(self):
        V.tick(NOW)
        ok, note, stopped = V.relaunch("v1", message="go on")
        self.assertTrue(ok and stopped, note)
        self.assertEqual([r["address"] for r in self.rows], ["v2"])
        self.assertIn("--resume", self.runs()[1])
        self.assertEqual(self.sent, [("v2", "go on")])


    def test_session_relaunch_hands_it_over(self):
        V.tick(NOW)
        g = {**self.get("v1"), "argv": ["/x/bin/herdr-claude"], "foreground": {"pid": 4321}}
        with patch.object(V.S, "hc_get", lambda a: g), patch.object(V.S, "typed_draft", lambda *a: ""), \
                patch.dict(sys.modules, {"overseer": V}), patch.object(V, "relaunch", lambda a, m, i: ("over", a, m, i)):
            self.assertEqual(V.S.relaunch("v1", message="go on", interrupt=True), ("over", "v1", "go on", True))
            with patch.object(V.S.os.path, "exists", lambda p: True):
                self.assertEqual(V.S.relaunch("v1", cwd=str(self.root))[1:], ("the permanent Orchestrator stays in its folder", False))


class Watch(Base):
    def up(self, *rows, spaces=()):
        self.rows, self.spaces = list(rows), list(spaces)
        V.tick(NOW)
        self.assertFalse(V.tick(NOW + 30)["waiting"])
        self.assertEqual(self.sent, [])

    def lines(self):
        return [line for _, line in self.sent]

    def test_no_change_no_line(self):
        self.up(row("o", cwd="/x"), spaces=[space("s1", "one", "o")])
        V.tick(NOW + 5000)
        self.assertEqual(self.sent, [])

    def test_changes_are_told_once_and_at_most_every_ten_minutes(self):
        self.up(row("a"), spaces=[space("s1", "one", "a")])
        self.rows.append(row("b", name="helper"))
        self.spaces.append(space("s2", "two", "b"))
        reply = V.tick(NOW + 60)
        self.assertEqual((reply["waiting"], reply["again_at"]), (True, self.state()["told_at"] + V.WATCH_EVERY))
        self.assertEqual(self.sent, [])
        self.rows[:] = [r for r in self.rows if r["address"] != "a"]
        self.assertFalse(V.tick(NOW + 700)["waiting"])
        self.assertEqual(self.lines(), [V.WATCH + 'new space "two"; agent b helper in "two" started; agent a in "one" ended'])
        V.tick(NOW + 5000)
        self.assertEqual(len(self.sent), 1)

    def test_an_orchestrator_that_stops_is_told_a_worker_is_not(self):
        orc, worker = row("o", cwd=self.home, status="working"), row("w", "o", status="working")
        self.up(orc, worker, spaces=[space("s1", "one", "o", "w")])
        orc.update(status="idle", turn=2)
        worker.update(status="idle", turn=9)
        V.tick(NOW + 700)
        self.assertEqual(self.lines(), [V.WATCH + 'o in "one" finished a turn'])
        orc.update(status="working")
        V.tick(NOW + 1400)
        orc.update(status="blocked", turn=3)
        V.tick(NOW + 2100)
        self.assertEqual(self.lines()[1:], [V.WATCH + 'o in "one" waits on the user'])

    def test_a_dialog_or_a_running_turn_holds_the_line(self):
        self.up(spaces=[space("s1", "one")])
        self.spaces.append(space("s2", "two"))
        self.accept = False
        self.assertTrue(V.tick(NOW + 700)["waiting"])
        self.accept, self.status = True, "working"
        self.assertTrue(V.tick(NOW + 730)["waiting"])
        self.status = "idle"
        self.spaces.append(space("s3", "three"))
        self.assertFalse(V.tick(NOW + 760)["waiting"])
        self.assertEqual(self.lines(), [V.WATCH + 'new space "two"; new space "three"'])

    def test_a_line_never_passes_the_limit(self):
        self.up()
        self.spaces += [space(f"s{i}", f"a long space name number {i}") for i in range(40)]
        V.tick(NOW + 700)
        [line] = self.lines()
        self.assertLessEqual(len(line), V.LINE_MAX)
        self.assertRegex(line, r"; \d+ more changes$")


class Conflicts(Base):
    up, lines = Watch.up, Watch.lines

    def setUp(self):
        super().setUp()
        self.found, self.shared, self.looks = [], True, 0

        def find(own, cache):
            self.looks += 1
            cache["read"] = {"x": self.looks}
            self.saved_at = self.state()["conflicts"]["at"]
            if isinstance(self.found, Exception):
                raise self.found
            return json.loads(json.dumps(self.found)), self.shared
        p = patch.object(V.conflicts, "find", find)
        p.start()
        self.addCleanup(p.stop)
        self.up()

    def case(self, *files, kind="files", agents=("a", "b"), folders=("/w/repo",), branch="main"):
        return {"kind": kind, "repo": "repo", "branch": branch, "folders": list(folders), "files": list(files),
                "agents": [{"address": a, "name": "n" + a, "orchestrator": "o" + a, "space": "", "folder": folders[i % len(folders)]} for i, a in enumerate(agents)]}

    def test_a_new_case_is_told_at_once_and_only_once(self):
        self.found = [self.case("x.py")]
        reply = V.tick(NOW + 200)
        self.assertEqual((reply["waiting"], reply["look_at"]), (False, NOW + 200 + V.LOOK_EVERY))
        self.assertEqual(self.lines(), [V.WATCH + "CONFLICT in repo (main): x.py changed by a na (oa) and b nb (ob)"])
        V.tick(NOW + 5000)
        self.assertEqual(len(self.sent), 1)

    def test_more_files_of_a_told_case_wait_ten_minutes(self):
        self.found = [self.case("x.py")]
        V.tick(NOW + 200)
        self.found = [self.case("x.py", "y.py", "z.py")]
        self.assertEqual(V.tick(NOW + 400)["again_at"], NOW + 200 + V.WATCH_EVERY)
        self.assertEqual(len(self.sent), 1)
        self.assertFalse(V.tick(NOW + 801)["waiting"])
        self.assertEqual(self.lines()[1:], [V.WATCH + "CONFLICT in repo (main): y.py and 1 more file changed by a na (oa) and b nb (ob): conflicts.py lists them"])

    def test_a_new_case_comes_first_and_the_others_are_counted(self):
        self.found = [self.case("x.py")]
        V.tick(NOW + 200)
        self.found = [self.case("x.py", "y.py"), self.case(kind="branch", folders=("/w/r1", "/w/r2"), branch="feature/x")]
        V.tick(NOW + 400)
        self.assertEqual(self.lines()[1:], [V.WATCH + "CONFLICT in repo: branch feature/x is checked out in r1 (oa) and r2 (ob); 1 more case: conflicts.py lists them"])
        V.tick(NOW + 5000)
        self.assertEqual(len(self.sent), 2)

    def test_it_looks_at_most_every_two_minutes(self):
        looks = self.looks
        for at, looked in ((160, True), (190, False)):
            reply = V.tick(NOW + at)
            self.assertEqual((reply["looked"], reply["look_at"]), (looked, NOW + 160 + V.LOOK_EVERY))
        self.assertEqual(self.looks, looks + 1)
        self.assertEqual(self.saved_at, NOW + 160, "saved before the look")
        self.shared = False
        self.assertNotIn("look_at", V.tick(NOW + 300))

    def test_a_dialog_or_a_running_turn_holds_it_without_a_new_look(self):
        self.found, self.accept = [self.case("x.py")], False
        self.assertTrue(V.tick(NOW + 200)["waiting"])
        looks, self.accept, self.status = self.looks, True, "working"
        self.assertTrue(V.tick(NOW + 230)["waiting"])
        self.status = "idle"
        self.assertFalse(V.tick(NOW + 260)["waiting"])
        self.assertEqual((len(self.sent), self.looks), (1, looks))

    def test_a_case_gone_for_a_while_is_new_when_it_comes_back(self):
        self.found = [self.case("x.py")]
        V.tick(NOW + 200)
        self.found = []
        V.tick(NOW + 400)
        self.found = [self.case("x.py")]
        V.tick(NOW + 600)
        self.assertEqual(len(self.sent), 1)
        self.found = []
        V.tick(NOW + 600 + V.CASE_FOR)
        self.found = [self.case("x.py")]
        V.tick(NOW + 800 + V.CASE_FOR)
        self.assertEqual(len(self.sent), 2)

    def test_a_fresh_session_is_told_the_open_cases_again(self):
        self.found = [self.case("x.py")]
        V.tick(NOW + 200)
        self.resumable = (False, "gone")
        self.kill()
        V.tick(NOW + 400)
        V.tick(NOW + 430)
        self.assertEqual([line for _, line in self.sent].count(V.WATCH + "CONFLICT in repo (main): x.py changed by a na (oa) and b nb (ob)"), 2)

    def test_the_line_never_passes_the_limit(self):
        self.found = [self.case(f"src/{'deep/' * 60}x.py", *(f"f{i}" for i in range(9)), agents=(a,) + ("b",)) for a in ("a", "c", "d")]
        V.tick(NOW + 200)
        [line] = self.lines()
        self.assertLessEqual(len(line), V.LINE_MAX)
        self.assertTrue(line.endswith("; 2 more cases: conflicts.py lists them"))

    def test_a_look_that_fails_holds_no_other_line_back(self):
        self.found = ValueError("odd record")
        self.spaces.append(space("s2", "two"))
        self.assertEqual(V.tick(NOW + 700)["why"], "no look for conflicts: ValueError: odd record")
        self.assertEqual(self.lines(), [V.WATCH + 'new space "two"'])
        self.found = []
        self.assertNotIn("why", V.tick(NOW + 900))


class Loss(Watch):
    def lose(self, **up):
        self.orc, self.worker = row("o", cwd=self.home), row("w", "o", name="helper")
        self.up(self.orc, self.worker, spaces=[space("s1", "[acme1] task", "o", "w")])
        self.rows.remove(self.orc)

    def test_a_lost_orchestrator_is_told_after_two_ticks_once(self):
        self.task["[acme1] task"] = "acme-task"
        self.lose()
        self.assertTrue(V.tick(NOW + 60)["waiting"])
        self.assertEqual(self.sent, [])
        V.tick(NOW + 90)
        self.assertEqual(self.lines(), [V.WATCH + 'URGENT task acme-task in "[acme1] task" (s1) lost its Orchestrator o; live workers: w helper'])
        V.tick(NOW + 120)
        self.assertEqual(len(self.sent), 1)

    def test_a_second_loss_is_told_again(self):
        self.lose()
        V.tick(NOW + 60), V.tick(NOW + 90)
        self.rows.append(row("o2", cwd=self.home))
        self.spaces[0]["tabs"].append({"id": "x", "terminals": [{"terminal": "o2"}]})
        V.tick(NOW + 120)
        self.rows[:] = [r for r in self.rows if r["address"] != "o2"]
        V.tick(NOW + 150), V.tick(NOW + 180)
        self.assertEqual([line.split("Orchestrator ")[1][:3] for line in self.lines()], ["o; ", "o2;"])

    def test_a_loss_that_ends_before_the_second_tick_is_not_told(self):
        self.lose()
        V.tick(NOW + 60)
        self.rows.append(self.orc)
        self.assertFalse(V.tick(NOW + 90)["waiting"])
        self.assertEqual(self.sent, [])

    def test_a_closing_task_a_handoff_and_a_shutdown_are_silent(self):
        self.lose()
        self.assertIn("closing", V.ending("[acme1] task"))
        with patch.object(V, "endings", lambda now: {"s1": now}):
            V.tick(NOW + 60), V.tick(NOW + 90)
        V.ending("s1", clear=True)
        os.makedirs(V.TRANSFER)
        with open(os.path.join(V.TRANSFER, "o.lock"), "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            V.tick(NOW + 120)
            told = V.tick(NOW + 2000)
            self.assertIn("ended", self.lines().pop())
            self.sent.clear()
            self.assertEqual((told["waiting"], told.get("again_at")), (True, None))  # it may fail with no change of a row
        Path(V.S.FROZEN).write_text("")
        V.tick(NOW + 2030), V.tick(NOW + 2060)
        self.assertEqual(self.sent, [])
        os.remove(V.S.FROZEN)
        V.tick(NOW + 2090), V.tick(NOW + 2120)
        self.assertEqual(len(self.sent), 1)

    def test_a_space_with_no_task_and_no_lost_worker_is_no_loss(self):
        self.up(row("mine"), spaces=[space("s1", "mine", "mine")])
        for i in range(2, 30):
            V.tick(NOW + 30 * i)
        self.assertEqual(self.sent, [])

    def test_a_task_that_never_had_one_is_told_after_the_grace(self):
        self.task["new task"] = "x"
        self.up()
        self.spaces.append(space("s9", "new task"))
        V.tick(NOW + 60), V.tick(NOW + 90)
        self.assertEqual(self.sent, [])
        V.tick(NOW + 60 + V.UNKNOWN_GRACE)
        self.assertIn("lost its Orchestrator unknown; live workers: none", self.lines()[0])

    def test_ending_needs_one_space_and_expires(self):
        self.spaces = [space("s1", "a"), space("s2", "a")]
        for bad in ("a", "zz"):
            with self.assertRaises(V.Fail):
                V.ending(bad)
        V.ending("s1")
        marked = json.loads(Path(V.ENDING).read_text())["s1"]
        self.assertEqual(list(V.endings(marked + 10)), ["s1"])
        self.assertEqual(V.endings(marked + V.ENDING_FOR), {})


if __name__ == "__main__":
    unittest.main()
