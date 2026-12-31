#!/usr/bin/env python3
"""Checks of bin/task-mark.py (TASK MARKS). Run: python3 -B bin/test-task-mark.py"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import types
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("task_mark", Path(__file__).with_name("task-mark.py"))
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)

HOME = "/work/orchestrator"
ROWS = {
    "t1": {"name": "lead", "agent": "claude-code", "cwd": HOME, "where": "[a] task / orc"},
    "t2": {"name": "worker", "agent": "codex", "cwd": "/work/api", "parent": "t1"},
    "t3": {"agent": "zsh", "cwd": "/work/api"},
    "t4": {"agent": "claude-code", "cwd": "/work/.review-chat/s1"},
    "t5": {"agent": "claude-code", "cwd": HOME, "parent": "t1"},
    "t6": {"agent": "claude-code", "cwd": "/work/other"},
}


class MarkTests(unittest.TestCase):
    def setUp(self):
        self.labels = {a: {} for a in ROWS}
        self.fail = False
        homes = patch.object(M.owners.integration, "in_orchestrator_home", lambda cwd: cwd == HOME)
        fakes = [patch.object(M.S, "hc_live", lambda: None if self.fail else [self.row(a) for a in ROWS]),
                 patch.object(M.S, "hc_get", self.get), patch.object(M.S, "jcall", self.ls), patch.object(M.S, "sh", self.sh),
                 patch.object(M, "time", types.SimpleNamespace(time=lambda: 1700.5, strftime=lambda *_: "today", localtime=lambda s: s)),
                 patch.dict(os.environ, {"HC_TERMINAL_ID": "t1"}), homes]
        for p in fakes:
            p.start()
            self.addCleanup(p.stop)

    def row(self, addr):
        return {"address": addr, "state": "live", **ROWS[addr]}

    def get(self, term):
        addr = next((a for a, r in ROWS.items() if term in (a, r.get("name"))), None)
        if term == "t9":
            return {"address": "t9", "state": "finished"}
        return {"address": addr, "state": "live", "labels": self.labels[addr]} if addr else {"error": {"kind": "not_found"}}

    def ls(self, args):
        if self.fail:
            return None
        key, value = args[args.index("--label") + 1].split("=")
        return {"terminals": [self.row(a) for a, labels in self.labels.items() if labels.get(key) == value]}

    def sh(self, args):
        if self.fail:
            return 1, "", "core is away"
        self.assertEqual(args[1], "label")
        for pair in args[3:]:
            key, value = pair.split("=")
            if value:
                self.labels[args[2]][key] = value
            else:
                self.labels[args[2]].pop(key, None)
        return 0, "", ""

    def run_main(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = M.main(list(args))
        return code, (out if code == 0 else err).getvalue().strip()

    def test_one_mark_per_terminal_own_by_default(self):
        self.assertEqual(self.run_main("set", "ready"), (0, "set: t1 -> ready"))
        self.assertEqual(self.labels["t1"], {"herdr.mark": "ready", "herdr.mark-at": "1700500"})
        self.assertEqual(self.run_main("set", "done", "--terminal", "lead"), (0, "set: t1 -> done"))
        self.assertEqual(self.labels["t1"]["herdr.mark"], "done")
        for _ in range(2):
            self.assertEqual(self.run_main("set", "none"), (0, "set: t1 -> none"))
            self.assertEqual(self.labels["t1"], {})

    def test_another_orchestrator_can_be_marked(self):
        for addr in ("t5", "t6"):  # one started by an Orchestrator; an agent with no Orchestrator folder of its own
            self.assertEqual(self.run_main("set", "ready", "--terminal", addr), (0, f"set: {addr} -> ready"))

    def test_refusals(self):
        for term, why in (("t2", "t2 is a worker of t1: mark its Orchestrator"), ("t3", "t3 runs no agent"),
                          ("t4", "t4 is a Review chat"), ("t9", "no live terminal 't9'"), ("nobody", "no live terminal 'nobody'"),
                          ("box/t1", "marks are for terminals of this computer")):
            for mark in M.S.MARKS:
                self.assertEqual(self.run_main("set", mark, "--terminal", term), (1, f"task-mark: {why}"))
        self.assertEqual(self.labels, {a: {} for a in ROWS})
        self.assertEqual(self.run_main("set", "none", "--terminal", "t2"), (0, "set: t2 -> none"))
        with patch.dict(os.environ):
            del os.environ["HC_TERMINAL_ID"]
            self.assertEqual(self.run_main("set", "ready"), (1, "task-mark: no --terminal, and the caller runs in no hc terminal"))

    def test_hc_away(self):
        self.fail = True
        self.assertEqual(self.run_main("set", "ready"), (1, "task-mark: hc ls did not answer"))
        self.assertEqual(self.run_main("set", "none"), (1, "task-mark: hc label failed: core is away"))
        self.assertEqual(self.run_main("list"), (1, "task-mark: hc ls --label did not answer"))

    def test_wrong_arguments(self):
        for args in (("set", "ok"), ("set",), ()):
            with self.assertRaises(SystemExit) as e:
                self.run_main(*args)
            self.assertEqual(e.exception.code, 2)

    def test_list(self):
        self.assertEqual(self.run_main("list"), (0, ""))
        self.labels["t1"] = {"herdr.mark": "done", "herdr.mark-at": "9000"}
        self.labels["t6"] = {"herdr.mark": "ready"}
        code, out = self.run_main("list", "--json")
        self.assertEqual((code, json.loads(out)), (0, [
            {"mark": "ready", "terminal": "t6", "name": "", "where": "", "at": None},
            {"mark": "done", "terminal": "t1", "name": "lead", "where": "[a] task / orc", "at": 9000}]))
        self.assertEqual(self.run_main("list")[1].splitlines(), ["ready t6     -  -  -", "done  t1     lead  [a] task / orc  today"])


if __name__ == "__main__":
    unittest.main()
