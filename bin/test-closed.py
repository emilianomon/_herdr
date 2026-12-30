#!/usr/bin/env python3
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("closed", Path(__file__).with_name("closed.py"))
C = importlib.util.module_from_spec(spec)
spec.loader.exec_module(C)
S = C.S
S.HC = S.HERDR_APP = "/nonexistent"


def entry(eid="e1", kind="tab", terms=("t1",)):
    return {"id": eid, "kind": kind, "closed_at": "2026-11-27T10:00:00",
            "space": {"name": "work", "folder": "/w", "task": False},
            "tabs": [{"name": "build", "numbered": False, "index": 2, "pinned": True,
                      "terminals": [{"address": a, "kind": "shell", "cwd": "/w"} for a in terms]}]}


class ClosedTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        d = self.dir.name
        paths = {"STACK": os.path.join(d, "closed.json"), "DIR": os.path.join(d, "closed"),
                 "PENDING": os.path.join(d, "closed", "pending"), "LOCK": os.path.join(d, "closed", "lock"),
                 "LOG": os.path.join(d, "closed", "last.log")}
        self.patches = [patch.object(C, k, v) for k, v in paths.items()]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.dir.cleanup()

    def test_push_pop_newest_first_and_cap(self):
        for i in range(C.KEEP + 3):
            C.push(entry(f"e{i}"))
        stack = C.entries()
        self.assertEqual(len(stack), C.KEEP)
        self.assertEqual(stack[0]["id"], f"e{C.KEEP + 2}")
        self.assertEqual(C.pop()["id"], f"e{C.KEEP + 2}")
        self.assertEqual(C.entries()[0]["id"], f"e{C.KEEP + 1}")

    def test_pop_empty(self):
        self.assertIsNone(C.pop())

    def test_dropped_entries_lose_their_screens(self):
        d = os.path.join(C.DIR, "old")
        os.makedirs(d)
        Path(d, "t1.txt").write_text("x")
        C.push(entry("old"))
        for i in range(C.KEEP):
            C.push(entry(f"n{i}"))
        self.assertFalse(os.path.exists(d))

    def test_a_screen_that_cannot_go_does_not_keep_the_others(self):
        d = Path(C.DIR, "old")
        (d / "b.txt" / "folder").mkdir(parents=True)
        for name in ("a.txt", "c.txt"):
            (d / name).write_text("x")
        C.drop_screens({"id": "old"})
        self.assertEqual(os.listdir(d), ["b.txt"])
        for no_screens in ({"id": "gone"}, {"id": None}, {}):
            C.drop_screens(no_screens)
        self.assertEqual(os.listdir(C.DIR), ["old"])

    def test_tree_takes_descendants_and_tty_never_others(self):
        rows = [(1, 0, "??"), (100, 50, "ttys001"), (101, 100, "ttys001"), (102, 101, "??"), (103, 1, "ttys001"),
                (200, 50, "ttys002"), (201, 200, "ttys002"), (os.getpid(), 1, "ttys001")]
        self.assertEqual(C.tree_pids([100], rows), {100, 101, 102, 103})
        self.assertEqual(C.tree_pids([None, 0, 1], rows), set())

    def test_entry_snapshot_is_one_space(self):
        snap = C.entry_snapshot(entry())
        self.assertEqual(len(snap["spaces"]), 1)
        tab = snap["spaces"][0]["tabs"][0]
        self.assertEqual(tab["name"], "build")
        self.assertNotIn("index", tab)
        self.assertTrue(tab["pinned"])

    def test_record_classifies_pushes_and_ends_everything(self):
        live = {"t1": {"address": "t1", "pid": 100, "state": "live"}, "t2": {"address": "t2", "pid": 200, "state": "live"}}
        ended = []
        raw = json.dumps({"kind": "tab", "space": {"id": "sp", "name": "work", "folder": "/w", "task": False},
                          "tabs": [{"id": "tb", "name": "build", "named": True, "index": 3, "pinned": False, "terminals": ["t1", "t2"]}]})
        calls = []
        with patch.object(S, "do", side_effect=lambda c, **a: calls.append((c, a))), \
                patch.object(S, "herdr_ls", return_value={"spaces": [{"id": "sp", "tabs": [{"id": "tb"}]}]}), \
                patch.object(S, "hc_ask", return_value=[{}]), patch.object(S, "hc_get", side_effect=lambda a: live.get(a)), \
                patch.object(S, "app_records", return_value={}), \
                patch.object(S, "classify", side_effect=lambda g, where, reg, orc, me: {"address": g["address"], "kind": "claude", "session": "s"}), \
                patch.object(C, "process_table", return_value=[(100, 1, "ttys1"), (101, 100, "ttys1"), (200, 1, "ttys2")]), \
                patch.object(C, "end_terminals", side_effect=lambda a, p: ended.append((a, set(p)))):
            C.record(raw)
        self.assertEqual(calls, [("terminal.park", {"terminal": "t1"}), ("terminal.park", {"terminal": "t2"}),
                                 ("tab.close", {"id": "tb", "confirmed": True})])
        self.assertEqual(ended, [(["t1", "t2"], {100, 101, 200})])
        e = C.entries()[0]
        self.assertEqual([t["address"] for t in e["tabs"][0]["terminals"]], ["t1", "t2"])
        self.assertEqual(e["tabs"][0]["index"], 3)
        self.assertFalse(e["tabs"][0]["numbered"])
        self.assertEqual(os.listdir(C.PENDING), [])

    def test_record_ends_terminals_even_when_classify_fails(self):
        ended = []
        raw = json.dumps({"kind": "pane", "space": {"name": "w"}, "tabs": [{"name": "x", "terminals": ["t9"]}]})
        with patch.object(S, "do"), patch.object(S, "hc_ask", return_value=[{}]), \
                patch.object(S, "hc_get", side_effect=RuntimeError("hc down")), \
                patch.object(C, "end_terminals", side_effect=lambda a, p: ended.append(a)):
            with self.assertRaises(RuntimeError):
                C.record(raw)
        self.assertEqual(ended, [["t9"]])
        self.assertEqual(C.entries(), [])

    def test_record_skips_terminals_another_record_holds(self):
        S.write_json(os.path.join(C.PENDING, "other.json"), {"terminals": ["t1"]})
        raw = json.dumps({"kind": "tab", "space": {"name": "w"}, "tabs": [{"name": "x", "terminals": ["t1"]}]})
        with patch.object(S, "do") as do, patch.object(C, "end_terminals") as end:
            self.assertEqual(C.record(raw), 0)
        do.assert_not_called()
        end.assert_not_called()

    def test_sweep_ends_parked_terminals_of_a_stale_record(self):
        S.write_json(os.path.join(C.PENDING, "old.json"), {"terminals": ["t1", "t2", "t3"]})
        os.utime(os.path.join(C.PENDING, "old.json"), (time.time() - 60, time.time() - 60))
        S.write_json(os.path.join(C.PENDING, "new.json"), {"terminals": ["t4"]})
        gets = {"t1": {"state": "live", "pid": 10, "labels": {}},
                "t2": {"state": "live", "pid": 20, "labels": {"herdr.space": "sp"}},
                "t3": {"state": "finished"}}
        ended = []
        with patch.object(S, "hc_get", side_effect=lambda a: gets.get(a)), \
                patch.object(C, "process_table", return_value=[(10, 1, "??"), (11, 10, "??")]), \
                patch.object(C, "end_terminals", side_effect=lambda a, p: ended.append((a, set(p)))):
            C.sweep()
        self.assertEqual(ended, [(["t1"], {10, 11})])
        self.assertEqual(os.listdir(C.PENDING), ["new.json"])

    def test_one_classify_failure_keeps_the_others(self):
        e = {"id": "e", "space": {"name": "w"}, "tabs": [{"name": "x", "named": True, "terminals": ["t1", "t2"]}]}
        details = {"t1": {"address": "t1", "state": "live", "cwd": "/a"}, "t2": {"address": "t2", "state": "live", "cwd": "/b"}}

        def classify(g, *_):
            if g["address"] == "t1":
                raise ValueError("odd session file")
            return {"address": "t2", "kind": "claude", "session": "s"}
        with patch.object(S, "app_records", return_value={}), patch.object(S, "classify", side_effect=classify), \
                patch.object(C, "save_screen", return_value=None):
            tabs = C.classify_entry(e, details)
        self.assertEqual([(t["address"], t["kind"]) for t in tabs[0]["terminals"]], [("t1", "shell"), ("t2", "claude")])
        self.assertEqual(tabs[0]["terminals"][0]["cwd"], "/a")

    def test_reopen_waits_for_a_close_still_recording(self):
        S.write_json(os.path.join(C.PENDING, "now.json"), {"terminals": ["t1"]})
        start = time.time()
        C.wait_records(timeout=0.5)
        self.assertGreaterEqual(time.time() - start, 0.4)
        os.utime(os.path.join(C.PENDING, "now.json"), (time.time() - 60, time.time() - 60))
        start = time.time()
        C.wait_records(timeout=0.5)
        self.assertLess(time.time() - start, 0.2)

    def test_terminals_that_failed_to_start_stay_reopenable(self):
        e = entry(terms=("t1", "t2"))
        with patch.object(S, "app_records", return_value={}):
            r = C.Reopen(e)
        self.assertIsNone(r.left())
        with patch.object(S.Restore, "run_terminal", side_effect=RuntimeError("name taken")):
            with self.assertRaises(RuntimeError):
                r.run_terminal(e["tabs"][0]["terminals"][1], "sp", None, "/w", False)
        left = r.left()
        self.assertEqual([t["address"] for tab in left["tabs"] for t in tab["terminals"]], ["t2"])

    def test_sweep_leaves_a_live_record_alone(self):
        path = os.path.join(C.PENDING, "slow.json")
        S.write_json(path, {"terminals": ["t1"], "pid": os.getppid()})
        os.utime(path, (time.time() - 60, time.time() - 60))
        with patch.object(C, "end_terminals") as end:
            C.sweep()
        end.assert_not_called()
        self.assertTrue(os.path.exists(path))

    def test_reopen_joins_the_tab_only_for_a_pane(self):
        with patch.object(S, "app_records", return_value={}):
            tab = C.Reopen(entry(kind="tab"))
            pane = C.Reopen(entry(kind="pane"))
        with patch.object(S.Restore, "find_tab", return_value="tb1"):
            self.assertIsNone(tab.find_tab("sp", "build"))
            self.assertEqual(pane.find_tab("sp", "build"), "tb1")

    def test_reopen_shell_prints_its_screen(self):
        screen = os.path.join(self.dir.name, "t1.txt")
        Path(screen).write_text("old\n")
        with patch.object(S, "app_records", return_value={}):
            r = C.Reopen(entry())
        cmd = r.command_for({"kind": "shell", "screen": screen})
        self.assertEqual(cmd[:2], ["/bin/sh", "-c"])
        self.assertEqual(cmd[-1], screen)
        self.assertIsNone(r.command_for({"kind": "shell", "screen": screen + ".gone"}))
        self.assertEqual(r.command_for({"kind": "claude", "session": "abc", "flags": []})[-2:], ["--resume", "abc"])

    def test_reopen_keeps_the_entry_when_nothing_starts(self):
        C.push(entry("e1"))
        rows = []

        class Fake:
            def __init__(self, e):
                self.rows = rows

            def run(self):
                pass

            def place_tabs(self):
                pass

            def show(self):
                pass

            def left(self):
                return None

        with patch.object(C, "Reopen", Fake), patch.object(S, "login_path", return_value=None), patch.object(C, "wait_records"), \
                patch.object(C, "take_restore_lock", return_value=True), patch.object(S, "release_restore_lock"), \
                patch.object(S, "exit_on"), patch("os.dup2"):
            self.assertEqual(C.reopen(), 1)
            self.assertEqual(C.entries()[0]["id"], "e1")
            rows.append(("🚀", "work / build: shell", "shell"))
            self.assertEqual(C.reopen(), 0)
            self.assertEqual(C.entries(), [])

    def test_reopen_waits_for_a_running_restore_then_keeps_the_entry(self):
        C.push(entry("e1"))
        with patch.object(C, "wait_records"), patch.object(C, "take_restore_lock", return_value=False), patch("os.dup2"):
            self.assertEqual(C.reopen(), 2)
        self.assertEqual(C.entries()[0]["id"], "e1")


if __name__ == "__main__":
    unittest.main()
