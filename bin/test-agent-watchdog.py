#!/usr/bin/env python3
"""Checks of bin/agent-watchdog.py (AGENT WATCHDOG) against a stand-in for hc: which screens it acts on, what it types.
Run: python3 -B bin/test-agent-watchdog.py"""
import contextlib
import fcntl
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("agent_watchdog", Path(__file__).with_name("agent-watchdog.py"))
W = importlib.util.module_from_spec(spec)
spec.loader.exec_module(W)

HC = """#!PYTHON
import json, os, sys
folder = os.path.dirname(os.path.abspath(__file__))
with open(folder + "/terminals.json") as f:
    terminals = json.load(f)
command, *rest = sys.argv[1:]
with open(folder + "/calls", "a") as f:
    f.write(json.dumps([os.environ.get("HC_TERMINAL_ID"), *sys.argv[1:]]) + "\\n")
if command == "ls":
    print(json.dumps({"terminals": [dict(t, address=a, state="live") for a, t in terminals.items()]}))
    sys.exit()
if command == "connect":
    if os.path.exists(folder + "/old"):
        sys.exit(2)
    for q in map(json.loads, sys.stdin):
        print(json.dumps({"jsonrpc": "2.0", "id": q["id"], "result": {"text": terminals[q["params"]["terminal"]]["screen"]}}))
address = rest[0] if rest else next(iter(terminals))
t = terminals[address]
if command == t.get("refuses"):
    sys.exit(address + " is blocked")
if command == "get":
    print(json.dumps({"terminal": {"address": address, "state": "live", "status": {"state": t["status"]},
                                   "foreground": {"argv": t["argv"], "pid": 4242}}}))
if command == "read":
    print(t["screen"])
for other, fields in t["after"].get(command, {}).items():
    terminals[address if other == "self" else other].update(fields)
with open(folder + "/terminals.json", "w") as f:
    json.dump(terminals, f)
"""
CLAUDE_CUT = "❯ go on\n⏺ Reading the file\n  ⎿  API Error: Connection error.\n──────────\n❯ \n──────────"
CLAUDE_DONE = "❯ go on\n  ⎿  API Error: Connection error.\n⏺ Done: the file is read.\n──────────\n❯ \n──────────"
CODEX_CUT = "› go on\n• Reading the file\n■ stream disconnected before completion\n\n› Ask Codex to do anything\n"
CODEX_DEAD = "› go on\n■ Conversation interrupted\n■ Reconnect failed\n\n› half a sentence\n"
CONTINUE = W.S.CUT_CONTINUE


def claude(screen=CLAUDE_CUT, **fields):
    return {"agent": "claude-code", "status": "idle", "argv": ["claude"], "screen": screen, "where": "space / tab",
            "after": {"send": {"self": {"status": "working"}}}, **fields}


def codex(screen=CODEX_CUT, **fields):
    return claude(screen, agent="codex", argv=["codex", "--no-daemon", "-m", "gpt", "resume", "s1"], **fields)


class WatchdogTests(unittest.TestCase):
    ME = "me"

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir, self.now = Path(folder.name), time.time()
        hc = self.dir / "hc"
        hc.write_text(HC.replace("PYTHON", sys.executable))
        hc.chmod(0o755)
        clock = types.SimpleNamespace(time=lambda: self.now, sleep=lambda s: setattr(self, "now", self.now + s), strftime=time.strftime)
        for target, name, value in (
                (W.S, "HC", str(hc)), (W.S, "FROZEN", str(self.dir / "frozen")), (W.S, "time", clock), (W, "time", clock),
                (W, "OUT", str(self.dir)), (W, "STATE", str(self.dir / "state.json")), (W, "LOG", str(self.dir / "log")),
                (W, "TRANSFERS", str(self.dir)), (W.S, "codex_session", lambda fg, title: "s1")):
            self.enter(patch.object(target, name, value))
        for env in (os.environ, W.S.CLEAN_ENV):
            self.enter(patch.dict(env))
            env.pop("HC_TERMINAL_ID", None)
            env.update({"HC_TERMINAL_ID": self.ME} if self.ME else {})

    def enter(self, patcher):
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_main(self, *args, **terminals):
        """(the rows it reports, the calls that type) of one run."""
        (self.dir / "terminals.json").write_text(json.dumps(terminals))
        (self.dir / "calls").write_text("")
        out = io.StringIO()
        with patch.object(sys, "argv", ["agent-watchdog.py", "--json", *args]), contextlib.redirect_stdout(out):
            self.assertEqual(W.main(), 0)
        self.calls = [json.loads(line) for line in (self.dir / "calls").read_text().splitlines()]
        return json.loads(out.getvalue()), [c for c in self.calls if c[1] in ("send", "keys")]

    def test_a_cut_turn_is_continued_once(self):
        rows, typed = self.run_main(a=claude(), b=codex())
        self.assertEqual(typed, [[self.ME, "send", "a", CONTINUE], [self.ME, "send", "b", CONTINUE]])
        self.assertEqual([(r["terminal"], r["emoji"], r["note"]) for r in rows],
                         [(a, "✅", "turn cut by a connection error, told to continue") for a in "ab"])
        self.now += 600
        self.assertEqual(self.run_main(a=claude(), b=codex()), ([], []), "the same screen is never handled twice")

    def test_screens_that_are_no_cut_turn(self):
        retrying = CLAUDE_CUT.replace("Connection error.", "Connection error. Retrying in 5 seconds (attempt 3/10)")
        self.assertEqual(self.run_main(a=claude(CLAUDE_DONE), b=claude(retrying), c=claude("$ ls", agent="zsh"),
                                       d=codex(CODEX_CUT.replace("\n\n›", "\n• Done\n\n›"))), ([], []))

    def test_working_blocked_and_its_own_terminal_are_left_alone(self):
        own = {self.ME: claude()} if self.ME else {}
        self.assertEqual(self.run_main(a=claude(status="working"), b=claude(status="blocked"), **own), ([], []))

    def test_a_screen_that_changed_since_the_run_began_is_left_alone(self):
        first = claude(after={"send": {"self": {"status": "working"}, "b": {"screen": CLAUDE_DONE}, "c": {"screen": CLAUDE_CUT}}})
        self.assertEqual([c[2] for c in self.run_main(a=first, b=claude(), c=claude(CLAUDE_DONE))[1]], ["a", "c"])

    def test_one_recovery_in_three_minutes_and_three_in_an_hour(self):
        for i in range(W.HOURLY_MAX):
            self.assertEqual(len(self.run_main(a=claude(CLAUDE_CUT.replace("Reading", f"Step {i}")))[1]), 1)
            self.assertEqual(self.run_main(a=claude(CLAUDE_CUT.replace("Reading", f"Too soon {i}"))), ([], []))
            self.now += W.COOLDOWN
        rows, typed = self.run_main(a=claude())
        self.assertEqual((len(rows), rows[0]["emoji"], rows[0]["ok"], typed), (1, "🟡", False, []))
        self.assertIn("keeps losing its connection (3 recoveries in the last hour)", rows[0]["note"])
        self.assertEqual(self.run_main(a=claude()), ([], []), "reported once")
        self.now += 3600
        self.assertEqual(len(self.run_main(a=claude(CLAUDE_CUT.replace("Reading", "Later")))[1]), 1)

    def test_a_dead_codex_starts_again_in_its_terminal(self):
        there = codex(CODEX_DEAD, after={"keys": {"a": {"argv": ["-zsh"]}}, "send": {"a": {"argv": ["codex"], "screen": ""}}})
        rows, typed = self.run_main(a=there)
        self.assertEqual(typed, [[self.ME, "keys", "a", "ctrl+c"],
                                 [None, "send", "a", "herdr-codex --no-daemon -m gpt resume s1"],
                                 [self.ME, "send", "a", CONTINUE]])
        self.assertEqual(rows[-1]["note"], "resumed s1; draft saved to .session/watchdog/a-draft.txt, told to continue")
        self.assertEqual((self.dir / "a-draft.txt").read_text(), "half a sentence\n")

    def test_a_refused_relaunch_is_reported(self):
        with patch.object(W.S, "shell_send", wraps=W.S.shell_send) as send:
            rows, typed = self.run_main(a=codex(CODEX_DEAD, refuses="send", after={"keys": {"a": {"argv": ["-zsh"]}}}))
        self.assertEqual((send.call_args.args[2], len(typed)), (15, 2))
        self.assertEqual((rows[-1]["emoji"], rows[-1]["note"]), ("⚠️", "relaunch not sent: a is blocked"))

    def test_a_codex_that_does_not_quit_is_ended_and_reported(self):
        with patch.object(W.os, "kill") as kill:
            rows, typed = self.run_main(a=codex(CODEX_DEAD))
        kill.assert_called_once_with(4242, signal.SIGTERM)
        self.assertEqual([c[1] for c in typed], ["keys", "keys"])
        self.assertEqual(rows[-1]["note"], "Codex did not quit (Ctrl+C, SIGTERM)")

    def test_a_shutdown_a_transfer_another_run_and_a_dry_run_type_nothing(self):
        rows, typed = self.run_main("--dry-run", a=claude())
        self.assertEqual((len(rows), typed), (1, []))
        (self.dir / "a.json").write_text(json.dumps({"step": "prompt", "updated": self.now}))
        self.assertEqual(self.run_main(a=claude()), ([], []))
        (self.dir / "a.json").unlink()
        (self.dir / "frozen").touch()
        self.assertEqual(self.run_main(a=claude()), ([], []))
        (self.dir / "frozen").unlink()
        with open(self.dir / "lock", "w") as other:
            fcntl.flock(other, fcntl.LOCK_EX)
            self.assertEqual(self.run_main(a=claude()), ([], []))
        self.assertEqual(len(self.run_main(a=claude())[1]), 1)


class TimerTests(WatchdogTests):
    """The same, started by the app, which is no terminal of hc."""
    ME = None

    def test_one_question_for_all_screens(self):
        self.run_main(a=claude(CLAUDE_DONE), b=codex(""), c=claude(), d=claude(status="working"))
        self.assertEqual([c[1:3] for c in self.calls][:5],
                         [["ls", "--json"], ["connect"], ["read", "c"], ["get", "c"], ["send", "c"]])

    def test_a_screen_is_read_again_before_it_acts(self):
        self.assertEqual(self.run_main(a=claude(after={"connect": {"self": {"screen": CLAUDE_DONE}}})), ([], []))
        self.assertEqual([c[1] for c in self.calls], ["ls", "connect", "read"])

    def test_an_hc_without_connect(self):
        (self.dir / "old").touch()
        self.assertEqual([c[2] for c in self.run_main(a=claude(CLAUDE_DONE), b=claude())[1]], ["b"])


if __name__ == "__main__":
    unittest.main(warnings="ignore")
