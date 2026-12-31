#!/usr/bin/env python3
"""Checks of the scripts that look at every terminal (autosave, account round, resume scan, Questions scan) against a
stand-in for hc: the same result from one question for all terminals and from one command per terminal.
Run: python3 -B bin/test-hc-batch.py"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

BIN = Path(__file__).resolve().parent
sys.path.insert(0, str(BIN))
import session as S  # noqa: E402


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), BIN / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


R, L, Q = load("account-rotate"), load("limit-resume"), load("questions")


def record(address, program, status="idle", **fields):
    return {"address": address, "state": "live", "created_ms": int(address[-1]), "pid": 100, "cwd": "/w", "labels": {},
            "status": {"state": status}, "foreground": {"argv": [program], "pid": int(address[-1]), "cwd": "/w"}, **fields}


TERMINALS = [record("t9", "claude"), record("t1", "claude", "blocked"), record("t2", "codex"), record("t3", "zsh"),
             record("t4", "zsh", name="chrome-debug"), record("t5", "claude"), record("box/t6", "claude"),
             record("t7", "claude", "working"), record("t8", "claude", "done", state="finished")]
GONE = "t5"  # it ended after hc listed it
SPACES = [{"id": "s1", "name": "work", "folder": "/w", "active": True, "tabs": [
    {"id": "b1", "name": "build", "active": True, "terminals": [{"terminal": a} for a in ("t2", "t1", GONE)]},
    {"id": "b2", "name": "2", "terminals": [{"terminal": a} for a in ("t3", "box/t6", "t7")]}]}]


class Hc:
    """`sh` of session.py with a stand-in for hc and herdr-app. old: an hc without `hc connect`."""

    def __init__(self, old=False):
        self.old, self.calls, self.asked = old, [], set()

    def one(self, method, address):
        found = next((t for t in TERMINALS if t["address"] == address and address != GONE), None)
        return found and (found if method == "terminal.get" else {"text": f"screen of {address}\u2028next line"})

    def __call__(self, args, timeout=30, input=None):
        if args == [S.HERDR_APP, "ls"]:
            return 0, json.dumps({"spaces": SPACES}), ""
        if args[0] != S.HC:
            return 1, "", ""
        self.calls.append(" ".join(args[1:3]))
        if args[1] == "ls":
            rows = [{"address": t["address"], "name": t.get("name"), "status": t["status"]["state"], "state": "live",
                     "agent": {"claude": "claude-code", "codex": "codex"}.get(t["foreground"]["argv"][0], "zsh"),
                     "cwd": t["cwd"], "where": "work / build"} for t in TERMINALS]
            return 0, json.dumps({"terminals": rows}), ""
        if args[1] == "connect":
            answers = []
            for q in [] if self.old else map(json.loads, input.split("\n")[:-1]):
                self.asked.add(q["params"]["terminal"])
                found = self.one(q["method"], q["params"]["terminal"])
                answers.append(json.dumps({"jsonrpc": "2.0", "id": q["id"], **({"result": found} if found else
                                           {"error": {"code": -32000, "message": "no terminal"}})}, ensure_ascii=False) + "\n")
            return (2 if self.old else 0), "".join(answers), ""
        found = self.one(f"terminal.{args[1]}", args[2])
        return (0, json.dumps(found) if args[1] == "get" else found["text"] + "\n", "") if found else (3, "", "no terminal")


class EveryTerminal(unittest.TestCase):
    def ways(self):
        """hc asked by a timer of the app, by an agent in a terminal, and by a timer with an old hc."""
        for way, me, old in (("timer", None, False), ("agent", "t9", False), ("old hc", None, True)):
            hc = Hc(old)
            with self.subTest(way), patch.object(S, "sh", hc), patch.dict(os.environ), patch.dict(S.CLEAN_ENV):
                for env in (os.environ, S.CLEAN_ENV):
                    env.pop("HC_TERMINAL_ID", None)
                    env.update({"HC_TERMINAL_ID": me} if me else {})
                yield me
                alone = {c.split()[1] for c in hc.calls if c.startswith(("get", "read"))}
                self.assertEqual(alone == {GONE, "box/t6"}, way == "timer", "those without an answer are asked alone")

    def test_a_snapshot_of_fixed_records(self):
        shared = {"herdr-tabs.pinned": {"b2": 1}, "herdr-spaces.order": [{"name": "work"}, {}, None]}
        session = {"session": "sid", "session_cwd": "/w", "transcript": "x", "mode": "plan", "model": None, "effort": None,
                   "unsaved": False}
        for me in self.ways():
            with patch.object(S, "read_json", return_value=shared), patch.object(S, "app_records", return_value={}) as apps, \
                    patch.object(S, "claude_session", return_value=session), patch.object(S, "codex_session", return_value="c"), \
                    patch.object(S, "codex_transcript", return_value=None):
                snap = S.take_snapshot()
            self.assertEqual([t and t["address"] for t in apps.call_args.args[0]],
                             ["t9", "t1", "t2", "t3", "t4", None, "box/t6", "t7", "t8"])
            self.assertEqual([(s["name"], tab["name"], tab["pinned"], [(t["address"], t["kind"], t["status"]) for t in tab["terminals"]])
                              for s in snap["spaces"] for tab in s["tabs"]],
                             [("work", "build", False, [("t2", "codex", "idle"), ("t1", "claude", "blocked")]),
                              ("work", "2", True, [("t3", "shell", "idle"), ("box/t6", "claude", "idle"), ("t7", "claude", "working")])])
            self.assertEqual((snap["hidden"], snap["focus"], snap["space_order"], snap["orchestrator"]),
                             ([{"name": "chrome-debug", "address": "t4"}], {"space": "work", "tab": "build"}, ["work"], me))
            self.assertEqual(list(snap["_live"].items()),
                             [("t9", 9), ("t1", 1), ("t2", 2), ("t3", 3), ("t4", 4), ("box/t6", 6), ("t7", 7), ("t8", 8)])

    def test_live_sessions(self):
        for me in self.ways():
            with patch.object(S, "claude_session", side_effect=lambda fg: {"session": f"sid{fg['pid']}"}), \
                    patch.object(S, "codex_session", return_value=None):
                live, details, sessions = S.live_sessions()
            self.assertEqual([t["address"] for t in live], [t["address"] for t in TERMINALS])
            self.assertEqual(details, {t["address"]: None if t["address"] == GONE else t for t in TERMINALS})
            self.assertEqual(sessions, {"sid9": "t9", "sid1": "t1", "sid6": "box/t6", "sid7": "t7", "sid8": "t8"})

    def test_the_terminals_of_an_account_round(self):
        for me in self.ways():
            self.assertEqual([a for a, _ in R.harness_terminals("claude")],
                             ([] if me else ["t9"]) + ["t1", "box/t6", "t7", "t8"])
            self.assertEqual(R.harness_terminals("codex"), [("t2", TERMINALS[2])])

            def row(g, cache, sendable_only):
                if g["address"] == "t1":
                    raise ValueError("bad session file")
                return {"address": g["address"], "harness": S.harness_of_terminal(g), "action": "skip" if g["address"] == "t7" else "send"}
            with patch.object(R, "_LIMITS", [L]), patch.object(L, "row_of", row):
                found = R.resume_candidates({}, {"claude", "codex"})
            self.assertEqual({p: [r["address"] for r in rows] for p, rows in found.items()},
                             {"claude": ([] if me else ["t9"]) + ["box/t6"], "codex": ["t2"]})

    def test_the_resume_scan(self):
        for me in self.ways():
            with patch.object(L, "row_of", side_effect=lambda g, cuts: {"address": g["address"], "where": ""}), \
                    contextlib.redirect_stderr(io.StringIO()) as warning:
                rows = L.scan()
            self.assertEqual([r["address"] for r in rows], ["box/t6", "t1", "t2", "t3", "t4", "t7"] + ([] if me else ["t9"]))
            self.assertEqual(warning.getvalue(), "⚠️ 1 terminal(s) not read: t5\n")

    def test_the_questions_scan(self):
        def item(row, g, screen, allow_child=False):
            return {"id": row["address"], "kind": "plan", "record": g["address"], "screen": screen}
        for me in self.ways():
            with patch.object(Q, "build_item", item), patch.object(Q, "set_item_of", return_value=None):
                items = Q.scan()
            self.assertFalse(S.sh.asked & {"t3", "t4", "t7"}, "a plain shell and a terminal at work are not asked")
            self.assertEqual([(i["id"], i["record"], i["screen"]) for i in items],
                             [(a, a, f"screen of {a}\u2028next line\n") for a in ([] if me else ["t9"]) + ["t1", "t2", "box/t6"]])

    def test_a_broken_answer_of_hc(self):
        lines = ["", "no json", "null", "[]", '{"id": null, "result": 1}', '{"id": 9, "result": 1}', '{"id": 0, "error": {}}',
                 '{"id": 1, "result": {"address": "t2"}}', '{"id": 0, "res']
        cut = UnicodeDecodeError("utf-8", b"\xe2", 0, 1, "unexpected end of data")
        for sh, found in (({"return_value": (0, "\n".join(lines), "")}, {"t2": {"address": "t2"}}), ({"side_effect": cut}, {})):
            with patch.object(S, "sh", **sh), patch.dict(S.CLEAN_ENV):
                S.CLEAN_ENV.pop("HC_TERMINAL_ID", None)
                self.assertEqual(S.hc_ask(["t1", "t2"], "terminal.get"), [found])

    def test_a_terminal_that_never_answers_does_not_cost_the_others_theirs(self):
        sh = S.sh
        with tempfile.TemporaryDirectory() as folder:
            hc = Path(folder, "hc")
            hc.write_text("#!/bin/sh\nread one\n"
                          """echo '{"id": 0, "result": {"address": "t1"}}'\nprintf '{"id": 1, "res\\342\\200'\nexec sleep 30\n""")
            hc.chmod(0o755)
            with patch.object(S, "HC", str(hc)), patch.dict(S.CLEAN_ENV), \
                    patch.object(S, "sh", lambda args, timeout, input: sh(args, timeout=2, input=input)):
                S.CLEAN_ENV.pop("HC_TERMINAL_ID", None)
                self.assertEqual(S.hc_ask(["t1", "t2"], "terminal.get"), [{"t1": {"address": "t1"}}])
            code, out, error = sh(["/bin/sh", "-c", "echo half; exec sleep 30"], timeout=2)
            self.assertEqual((code, out), (1, ""))
            self.assertIn("timed out", error)


if __name__ == "__main__":
    unittest.main()
