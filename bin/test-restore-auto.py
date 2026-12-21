#!/usr/bin/env python3
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("session", Path(__file__).with_name("session.py"))
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)


def snap(*terms, hidden=()):
    return {"spaces": [{"name": "s", "tabs": [{"name": "t", "terminals": list(terms)}]}], "hidden": list(hidden)}


class RestoreAutoTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        d = self.dir.name
        self.paths = {"SESSION_DIR": d, "LATEST": os.path.join(d, "latest.json"), "FROZEN": os.path.join(d, "frozen"),
                      "RESTORE_LOCK": os.path.join(d, "restore.lock"), "AUTO_LOG": os.path.join(d, "restore-auto.log")}
        self.patches = [patch.object(S, k, v) for k, v in self.paths.items()]
        self.patches += [patch.object(S, "login_path", return_value=None), patch.object(S, "exit_on"), patch("os.dup2")]
        self.notes = []
        self.patches.append(patch.object(S, "mac_notify", side_effect=lambda t, m: self.notes.append((t, m))))
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.dir.cleanup()

    def write_latest(self, data):
        with open(self.paths["LATEST"], "w") as f:
            json.dump(data, f)

    def test_lost_entries_counts_agents_and_apps(self):
        data = snap({"kind": "claude", "lost": True}, {"kind": "codex", "lost": True}, {"kind": "app", "lost": True},
                    {"kind": "claude"}, {"kind": "shell", "lost": True}, hidden=[{"kind": "claude", "lost": True}, {"kind": "grok", "lost": True}])
        self.assertEqual(S.lost_entries(data), (3, 1), "a retired kind (grok) is never counted as a lost agent")
        self.assertEqual(S.lost_entries(None), (0, 0))

    def test_nothing_lost_is_a_silent_noop(self):
        self.write_latest(snap({"kind": "claude"}, {"kind": "app", "running": True}))
        with patch.object(S, "run_restore") as run:
            self.assertEqual(S.restore(["--auto"]), 0)
        run.assert_not_called()
        self.assertFalse(os.path.exists(self.paths["AUTO_LOG"]))
        self.assertEqual(self.notes, [])

    def test_frozen_is_a_silent_noop(self):
        self.write_latest(snap({"kind": "claude", "lost": True}))
        open(self.paths["FROZEN"], "w").close()
        with patch.object(S, "run_restore") as run:
            self.assertEqual(S.restore(["--auto"]), 0)
        run.assert_not_called()

    def test_frozen_by_a_dead_restore_is_cleared_and_restored(self):
        self.write_latest(snap({"kind": "claude", "lost": True}))
        with open(self.paths["FROZEN"], "w") as f:
            f.write("restore 4194303\n")
        with patch.object(S, "run_restore", return_value=(0, [])) as run, \
                patch.object(S, "boot_time", return_value=0), patch.object(S.os, "kill", side_effect=ProcessLookupError):
            self.assertEqual(S.restore(["--auto"]), 0)
        run.assert_called_once_with([], auto=True)
        self.assertFalse(os.path.exists(self.paths["FROZEN"]))

    def test_held_lock_skips_auto_and_refuses_manual(self):
        self.write_latest(snap({"kind": "claude", "lost": True}))
        os.mkdir(self.paths["RESTORE_LOCK"])
        with patch.object(S, "run_restore") as run:
            self.assertEqual(S.restore(["--auto"]), 0)
            self.assertEqual(S.restore([]), 2)
            run.assert_not_called()
            run.return_value = (0, [])
            self.assertEqual(S.restore(["--dry-run"]), 0)
        self.assertTrue(os.path.isdir(self.paths["RESTORE_LOCK"]))

    def test_stale_lock_is_taken(self):
        os.mkdir(self.paths["RESTORE_LOCK"])
        old = os.path.getmtime(self.paths["RESTORE_LOCK"]) - S.RESTORE_LOCK_STALE - 60
        os.utime(self.paths["RESTORE_LOCK"], (old, old))
        self.assertTrue(S.take_restore_lock())

    def lock_with_pid(self, pid):
        os.mkdir(self.paths["RESTORE_LOCK"])
        with open(os.path.join(self.paths["RESTORE_LOCK"], "pid"), "w") as f:
            f.write(str(pid))

    def test_lock_of_a_live_pid_is_held(self):
        self.lock_with_pid(os.getpid())
        self.assertFalse(S.take_restore_lock())
        self.assertEqual(S.restore_lock_owner(), os.getpid())

    def test_lock_of_a_dead_pid_is_taken(self):
        self.lock_with_pid(2 ** 22 + 12345)
        with patch.object(S.os, "kill", side_effect=ProcessLookupError):
            self.assertTrue(S.take_restore_lock())
        self.assertEqual(S.restore_lock_owner(), os.getpid())

    def test_lock_from_before_the_last_boot_is_taken(self):
        self.lock_with_pid(os.getpid())
        with patch.object(S, "boot_time", return_value=int(os.path.getmtime(self.paths["RESTORE_LOCK"])) + 60):
            self.assertTrue(S.take_restore_lock())

    def test_lost_runs_restore_notifies_and_releases_lock(self):
        self.write_latest(snap({"kind": "claude", "lost": True}, {"kind": "app", "lost": True}))
        rows = [("🔁", "a", ""), ("🟡", "b", "waits"), ("❌", "c", "failed"), ("🔁", "d", "🟡 NEW session in place")]
        with patch.object(S, "run_restore", return_value=(1, rows)) as run:
            self.assertEqual(S.restore(["--auto"]), 1)
        run.assert_called_once_with([], auto=True)
        self.assertFalse(os.path.exists(self.paths["RESTORE_LOCK"]))
        self.assertEqual(len(self.notes), 1)
        title, msg = self.notes[0]
        self.assertEqual(title, "Herdr session restored")
        self.assertIn("1 agents, 1 apps restored", msg)
        self.assertIn("2 need you", msg)
        self.assertIn("1 failed", msg)

    def test_manual_restore_takes_and_releases_lock(self):
        seen = []
        with patch.object(S, "run_restore", side_effect=lambda a, **_: (seen.append(os.path.isdir(self.paths["RESTORE_LOCK"])), (0, []))[1]):
            self.assertEqual(S.restore([]), 0)
        self.assertEqual(seen, [True])
        self.assertFalse(os.path.exists(self.paths["RESTORE_LOCK"]))



class RetiredGrokTests(unittest.TestCase):
    """GROK REMOVED: a saved kind "grok" record never crashes and is skipped with its reason."""
    REASON = "Grok is no longer a Herdr harness"
    SID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.grok = {"kind": "grok", "name": None, "address": "t9", "session": self.SID, "cwd": "/w",
                     "title": "port the parser", "status": "idle"}
        self.snap = snap({"kind": "claude", "session": "c1", "address": "t1"}, self.grok)
        self.snap.update(taken_at="2026-12-10 10:00")
        self.file = os.path.join(self.dir.name, "latest.json")
        with open(self.file, "w") as f:
            json.dump(self.snap, f)

    def test_grok_is_not_an_agent_kind(self):
        self.assertNotIn("grok", S.AGENT_KINDS)
        self.assertEqual(S.resumable(self.grok), (False, self.REASON))

    def test_restore_skips_it_with_the_reason(self):
        with patch.object(S, "app_records", return_value={}):
            r = S.Restore(self.snap, dry=True)
            with patch("sys.stdout", new=__import__("io").StringIO()):
                r.restore_space(snap(self.grok)["spaces"][0], {}, {}, {}, {})
        self.assertEqual(r.rows, [("⏭️", "s / t: grok", "skipped: " + self.REASON)])

    def test_restore_session_keeps_it_and_skips_it(self):
        one = S.session_snapshot(self.snap, self.SID)
        self.assertEqual([t["kind"] for _, _, t in S.iter_terminals(one)], ["grok"])

    def test_find_lists_it_as_skipped_without_a_restore_line(self):
        import contextlib
        import io
        with patch.object(S, "snapshot_files", return_value=[self.file]), patch.object(S, "HOME", self.dir.name), \
                patch.object(S, "codex_threads", return_value={}), \
                patch.object(S, "live_sessions", return_value=({}, {}, {})), patch.object(S, "hc_get", return_value={}), \
                patch.object(S, "SESSION_DIR", self.dir.name):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(S.find([self.SID[:8], "--json"]), 0)
            rows = json.loads(out.getvalue())
            self.assertEqual([(r["harness"], r["skipped"]) for r in rows], [("grok", self.REASON)])
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(S.find(["port", "parser"]), 0)
            self.assertIn("⏭️ skipped: " + self.REASON, out.getvalue())
            self.assertNotIn("restore --session", out.getvalue())

    def test_check_reports_it_as_skipped_not_bad(self):
        import contextlib
        import io
        out = io.StringIO()
        with patch.object(S, "claude_transcript", return_value="/x.jsonl"), contextlib.redirect_stdout(out):
            self.assertEqual(S.check(self.file), 0)
        self.assertIn("skipped: " + self.REASON, out.getvalue())

    def test_carry_over_never_brings_it_back(self):
        live_shell = {"kind": "shell", "name": None, "address": "t9", "cwd": "/w", "tpid": 2, "running": ["grok"]}
        now = S.carry_over(dict(snap(live_shell), _live=["t9"]), dict(snap(dict(self.grok, tpid=1))))
        self.assertEqual([t["kind"] for _, _, t in S.iter_terminals(now)], ["shell"])
        moved = S.carry_over(dict(snap(), _live=["t9"]), dict(snap(dict(self.grok, tpid=1))))
        self.assertEqual(list(S.iter_terminals(moved)), [], "an unshown live Grok is not kept as a saved agent")

    def test_diff_does_not_count_it_as_missing(self):
        keys = S.keys_of(self.snap)
        self.assertFalse([k for k in keys if k.startswith("grok")], keys)
        self.assertTrue([k for k in keys if k.startswith("claude ")], keys)


if __name__ == "__main__":
    unittest.main()
