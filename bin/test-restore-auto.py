#!/usr/bin/env python3
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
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
        run.assert_called_once_with([], auto=True, snap=S.read_json(self.paths["LATEST"]))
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

    def released(self, owner, partner=None, error=None):
        """What is left in restore.lock once this process ends its restore (None: no lock)."""
        lock = Path(self.paths["RESTORE_LOCK"])
        shutil.rmtree(lock, ignore_errors=True)
        self.lock_with_pid(owner)
        (lock / "mode").write_text("no-apps")
        if partner:
            (lock / "partner").write_text(partner)
        with patch.object(S.os, "kill", side_effect=error):
            S.release_restore_lock()
        return {p.name: p.read_text() for p in lock.iterdir()} if lock.exists() else None

    def test_the_owner_hands_the_lock_to_a_live_partner(self):
        me = os.getpid()
        for error, left in ((None, {"pid": "77", "mode": "apps-only"}), (PermissionError, {"pid": "77", "mode": "apps-only"}),
                            (ProcessLookupError, None)):
            with self.subTest(error=error):
                self.assertEqual(self.released(me, "77 apps-only", error), left)
        self.assertIsNone(self.released(me, f"{me} apps-only"))
        self.assertIsNone(self.released(me, "broken"))
        self.assertIsNone(self.released(me))

    def test_a_partner_that_ends_leaves_the_lock(self):
        self.assertEqual(self.released(77, f"{os.getpid()} apps-only"), {"pid": "77", "mode": "no-apps"})
        self.assertEqual(self.released(77, "88 apps-only"), {"pid": "77", "mode": "no-apps", "partner": "88 apps-only"})

    def test_lost_runs_restore_notifies_and_releases_lock(self):
        self.write_latest(snap({"kind": "claude", "lost": True}, {"kind": "app", "lost": True}))
        rows = [("🔁", "a", ""), ("🟡", "b", "waits"), ("❌", "c", "failed"), ("🔁", "d", "🟡 NEW session in place")]
        with patch.object(S, "run_restore", return_value=(1, rows)) as run:
            self.assertEqual(S.restore(["--auto"]), 1)
        run.assert_called_once_with([], auto=True, snap=S.read_json(self.paths["LATEST"]))
        self.assertFalse(os.path.exists(self.paths["RESTORE_LOCK"]))
        self.assertEqual(len(self.notes), 1)
        title, msg = self.notes[0]
        self.assertEqual(title, "Herdr session restored")
        self.assertIn("1 agents, 1 apps restored", msg)
        self.assertIn("2 need you", msg)
        self.assertIn("1 failed", msg)

    def test_the_restore_uses_the_snapshot_that_was_due(self):
        due = snap({"kind": "claude", "lost": True})
        self.write_latest(due)
        with patch.object(S, "login_path", side_effect=lambda: self.write_latest(snap({"kind": "shell"}))), \
                patch.object(S, "herdr_ls", return_value=None), patch.object(S, "run_restore", wraps=S.run_restore) as run:
            S.restore(["--auto"])
        self.assertEqual(run.call_args.kwargs["snap"], due)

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
        now = S.carry_over(dict(snap(live_shell), _live={"t9": None}), dict(snap(dict(self.grok, tpid=1))))
        self.assertEqual([t["kind"] for _, _, t in S.iter_terminals(now)], ["shell"])
        moved = S.carry_over(dict(snap(), _live={"t9": None}), dict(snap(dict(self.grok, tpid=1))))
        self.assertEqual(list(S.iter_terminals(moved)), [], "an unshown live Grok is not kept as a saved agent")

    def test_diff_does_not_count_it_as_missing(self):
        keys = S.keys_of(self.snap)
        self.assertFalse([k for k in keys if k.startswith("grok")], keys)
        self.assertTrue([k for k in keys if k.startswith("claude ")], keys)


def agent(**k):
    """A saved Claude agent whose terminal was opened in /home/a and whose session moved to /home/b."""
    return dict({"kind": "claude", "name": None, "address": "t5", "cwd": "/home/a", "session_cwd": "/home/b",
                 "session": "c5", "tpid": 1, "created": 100, "status": "done"}, **k)


def shell(**k):
    return dict({"kind": "shell", "name": None, "address": "t5", "cwd": "/home/b", "tpid": 2, "created": 100}, **k)


def carried(now, before, live=None):
    data = dict(snap(*now), _live=live if live is not None else {t["address"]: t.get("created") for t in now})
    return [t for _, _, t in S.iter_terminals(S.carry_over(data, snap(*before)))]


class SameTerminalTests(unittest.TestCase):
    """AUTO RESTORE: the creation time says which terminal an address is, not its folder."""

    def test_moved_agent_is_lost_after_a_reboot(self):
        self.assertEqual(carried([shell()], [agent()]), [agent(lost=True)])

    def test_without_a_creation_time_the_session_folder_counts(self):
        old = agent(created=None)
        self.assertEqual(carried([shell()], [old]), [dict(old, lost=True)])
        self.assertEqual(carried([shell(created=None)], [agent()]), [agent(lost=True)])
        self.assertEqual(carried([shell(cwd="/other")], [old])[0]["kind"], "shell")

    def test_reused_address_is_never_carried_over(self):
        for before in (agent(cwd="/home/b"), agent(cwd="/home/b", lost=True)):
            self.assertEqual(carried([shell(created=200)], [before]), [shell(created=200)])
            self.assertEqual(carried([shell(created=200, nofg=True)], [before]), [shell(created=200, nofg=True)])
            self.assertEqual(carried([], [before], live={"t5": 200}), [])
        self.assertEqual(carried([], [agent()], live={"t5": 100}), [agent(unshown=True)])

    def test_agent_closed_on_purpose_stays_a_shell(self):
        for cwd in ("/home/a", "/home/b"):
            self.assertEqual(carried([shell(cwd=cwd, tpid=1)], [agent()]), [shell(cwd=cwd, tpid=1)])

    def test_a_shell_still_starting_at_the_limit_keeps_its_agent(self):
        busy = shell(running=["start-hook"])
        self.assertEqual(carried([busy], [agent()]), [busy], "a program in the new shell is the user's")
        now = S.carry_over(dict(snap(busy), _live={"t5": 100}, _starting=["t5"]), snap(agent()))
        self.assertEqual([t for _, _, t in S.iter_terminals(now)], [agent(lost=True)])
        self.assertFalse({"_live", "_starting"} & set(now))
        app = {"kind": "app", "name": None, "address": "t5", "tpid": 1, "created": 100, "running": True}
        now = S.carry_over(dict(snap(dict(app, tpid=2)), _live={"t5": 100}, _starting=["t5"]), snap(app))
        self.assertEqual([t for _, _, t in S.iter_terminals(now)], [dict(app, lost=True)])
        self.assertEqual(carried([dict(app, tpid=2)], [app]), [dict(app, tpid=2)], "an app that runs again is not lost")


class Lock:
    """A stand-in for the arrange lock that says whether it is held."""
    held = 0

    def __enter__(self):
        self.held += 1

    def __exit__(self, *_):
        self.held -= 1


class EnsureSpaceTests(unittest.TestCase):
    def ensure(self, *shown, folder=None, dry=False):
        """(space id or error, spaces made, looks) for space "s"; shown: the names of each look, the last ones again and again."""
        left, made, lock = list(shown), [], Lock()

        def new_space(command, name, folder, tab):
            self.assertTrue(lock.held)
            made.append((command, name, folder, tab))

        def look():
            names = left.pop(0) if len(left) > 1 else left[0]
            return {"spaces": [{"name": n, "id": f"id-{n}"} for n in names]} if names is not None else None
        with patch.object(S, "herdr_ls", side_effect=look) as looks, patch.object(S.time, "sleep"), \
                patch.object(S, "do", side_effect=new_space), patch.object(S, "arrange", lock):
            r = S.Restore(snap(), dry=dry)
            try:
                got = r.ensure_space({"name": "s", "folder": folder})
                self.assertEqual(r.space_ids, {"s": got} if got else {})
                self.assertEqual(r.ensure_space({"name": "s"}), got)
            except RuntimeError as e:
                got = str(e)
        return got, made, looks.call_count

    def test_a_space_that_is_there_is_used(self):
        self.assertEqual(self.ensure(["a", "s"]), ("id-s", [], 1))
        self.assertEqual(self.ensure(["a"], ["a", "s"]), ("id-s", [], 2))

    def test_a_missing_space_is_made_in_its_folder(self):
        made = lambda folder: [("space.new", "s", folder, S.PLACEHOLDER_TAB)]
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(self.ensure(["a"], None, ["a"], None, ["a", "s"], folder=folder), ("id-s", made(folder), 5))
        self.assertEqual(self.ensure([], [], ["s"], folder=folder), ("id-s", made(S.WORKSPACE), 3))
        self.assertEqual(self.ensure([]), ("space s not found after creating it", made(S.WORKSPACE), 32))

    def test_a_dry_run_makes_nothing(self):
        self.assertEqual(self.ensure(["a"], dry=True), (None, [], 2))

    def test_spaces_and_tabs_get_their_order_under_the_lock(self):
        done, lock = [], Lock()
        tabs = [{"name": "one", "id": 1}, {"name": "two", "id": 2}]
        data = {"spaces": [{"name": n, "tabs": [{"name": "two"}, {"name": "one"}]} for n in "ab"], "space_order": ["b"],
                "focus": {"space": "a", "tab": "two"}}
        r = S.Restore(data, apps=False, chrome=False)
        with patch.object(S, "herdr_ls", return_value={"spaces": [{"name": n, "id": n, "tabs": tabs} for n in "ab"]}), \
                patch.object(S, "do", side_effect=lambda command, **k: done.append((lock.held, command, *k.values()))), \
                patch.object(S, "arrange", lock), patch.object(r, "live_index", return_value=({}, {}, {}, {})), \
                patch.multiple(r, **{name: lambda *_: None for name in (
                    "restore_space", "settle_agents", "drop_placeholders", "hand_order", "repin", "finish_agents")}):
            r.run_all()
        moves = [("space.move", "b", 1), ("space.move", "a", 2), *[("tab.move", 2, 1), ("tab.move", 1, 2)] * 2]
        self.assertEqual(done, [(1, *move) for move in [*moves, ("space.select", "a"), ("tab.select", 2)]])


class HelperTests(unittest.TestCase):
    def test_a_file_lock_has_one_holder_at_a_time(self):
        order = []
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "new", "lock")

            def second():
                with S.file_lock(path):
                    order.append("second")
            other = threading.Thread(target=second)
            with S.file_lock(path):
                other.start()
                other.join(0.2)
                order.append("first")
            other.join(10)
        self.assertEqual(order, ["first", "second"])

    def test_one_failure_of_several_is_reported_and_the_rest_goes_on(self):
        for items in (["bad"], ["a", "bad", "b"]):
            done, r = [], S.Restore(snap())
            with contextlib.redirect_stdout(io.StringIO()):
                r.parallel(lambda i: done.append(i) if i != "bad" else 1 / 0, items, label=lambda i: f"item {i}")
            self.assertEqual((sorted(done), r.rows), (sorted(set(items) - {"bad"}), [("❌", "item bad", "division by zero")]))

    def test_a_line_for_a_shell_has_a_time_limit_and_no_sender(self):
        with patch.dict(S.CLEAN_ENV, HC_TERMINAL_ID="me"), \
                patch.object(S.subprocess, "run", side_effect=S.subprocess.TimeoutExpired("hc", 15)) as run:
            self.assertEqual(S.shell_send("t1", "ls", 15), (1, "", "Command 'hc' timed out after 15 seconds"))
            S.shell_send("t1", "ls")
        self.assertEqual([c.kwargs["timeout"] for c in run.call_args_list], [15, 30])
        self.assertNotIn("HC_TERMINAL_ID", run.call_args.kwargs["env"])


class ResumeInPlaceTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.a, self.b = (os.path.join(self.dir.name, x) for x in ("a", "b 2"))
        os.mkdir(self.a), os.mkdir(self.b)
        for k, v in {"SESSION_DIR": self.dir.name, "ARRANGE_LOCK": os.path.join(self.dir.name, "arrange.lock")}.items():
            p = patch.object(S, k, v)
            p.start()
            self.addCleanup(p.stop)

    def restore(self, entry, live, dry=False, later=(), resumable=(True, "")):
        """later: what hc get gives in the wait for a busy shell, one per 0.5 s, the last one again and again."""
        sent, left, clock = [], list(later) or [live], [1000.0]
        with patch.object(S, "shell_send", side_effect=lambda a, line: sent.append((a, line))), \
                patch.object(S, "resumable", return_value=resumable), patch.object(S, "clone_released", return_value=None), \
                patch.object(S, "hc_get", side_effect=lambda a: left.pop(0) if len(left) > 1 else left[0]) as get, \
                patch.object(S.time, "time", side_effect=lambda: clock[0]), \
                patch.object(S.time, "sleep", side_effect=lambda s: clock.__setitem__(0, clock[0] + s)), \
                patch.object(S.Restore, "ensure_space", return_value="s1"), \
                patch.object(S.Restore, "find_tab", return_value="b1"), \
                patch.object(S.Restore, "run_terminal", return_value="t99") as run, patch("builtins.print"):
            r = S.Restore(snap(entry), dry=dry)
            r.restore_space(r.snap["spaces"][0], {}, {}, {"t5": live}, {"t5": ("s1", "b1", "s", "t")})
        self.waited = clock[0] - 1000
        return r, sent, run, get

    def live(self, cwd, created=100, argv=("-zsh",)):
        return {"address": "t5", "cwd": cwd, "created_ms": created, "foreground": {"argv": list(argv), "pid": 9}}

    def entry(self, **k):
        return agent(cwd=self.a, session_cwd=self.b, lost=True, **k)

    def test_moved_agent_resumes_in_its_terminal(self):
        _, sent, run, _ = self.restore(self.entry(), self.live(self.b))
        self.assertEqual(sent, [("t5", "herdr-claude --resume c5")])
        run.assert_not_called()

    def test_only_a_new_session_in_place_loses_its_task_mark(self):
        for ok, marked in ((True, True), (False, True), (False, False)):
            live = dict(self.live(self.b), labels={S.MARK: "ready", S.MARK_AT: "500"} if marked else {})
            with patch.object(S, "sh", return_value=(0, "", "")) as run:
                r, sent, _, _ = self.restore(self.entry(), live, resumable=(ok, ""))
            self.assertEqual([c.args[0][1:] for c in run.call_args_list],
                             [["label", "t5", "herdr.mark=", "herdr.mark-at="]] if marked and not ok else [])
            self.assertEqual((len(sent), len(r.started)), (1, 1))

    def test_it_goes_to_the_session_folder_first(self):
        _, sent, _, _ = self.restore(self.entry(), self.live(self.a))
        self.assertEqual(sent, [("t5", f": ; cd -- '{self.b}' && herdr-claude --resume c5")])

    def test_reused_address_is_not_typed_into(self):
        _, sent, run, _ = self.restore(self.entry(), self.live(self.b, created=200))
        self.assertEqual(sent, [])
        run.assert_called_once()

    def test_a_shell_still_starting_is_waited_for(self):
        busy = self.live(self.b, argv=("start-hook",))
        # hc not answering and a terminal without a program are not a ready shell
        _, sent, _, _ = self.restore(self.entry(), busy, later=[None, self.live(self.b, argv=()), busy, self.live(self.b)])
        self.assertEqual((sent, self.waited), ([("t5", "herdr-claude --resume c5")], 1.5))

    def test_a_shell_that_stays_busy_is_reported(self):
        r, sent, run, _ = self.restore(self.entry(), self.live(self.b, argv=("start-hook",)))
        self.assertEqual((sent, r.started, run.called, self.waited), ([], [], False, S.SHELL_READY))
        self.assertEqual([x[0] for x in r.rows], ["⚠️"])
        self.assertIn(f"(it runs start-hook). From {self.b} run: herdr-claude --resume c5", r.rows[0][2])

    def test_a_moved_terminal_with_another_program_is_left_alone(self):
        for argv, lost in ((("vim",), False), (("claude",), False), (("claude",), True)):
            _, sent, run, _ = self.restore(dict(self.entry(), lost=lost), self.live(self.b, argv=argv))
            self.assertEqual(sent, [])
            run.assert_called_once()

    def test_dry_run_neither_waits_nor_types(self):
        r, sent, run, get = self.restore(self.entry(), self.live(self.b), dry=True)
        self.assertIn("resume in place", r.rows[0][2])
        self.assertEqual((sent, run.called, get.called), ([], False, False))


class TaskMarkTests(unittest.TestCase):
    """TASK MARKS (bin/task-mark.py): the snapshot keeps an agent's mark, a restore gives it to the new terminal."""

    def entry(self, app="codex", **labels):
        g = {"address": "t5", "cwd": "/w", "labels": labels, "status": {"app": app} if app else {},
             "foreground": {"argv": [app or "zsh"], "pid": 1}}
        with patch.object(S, "codex_session", return_value="c5"), patch.object(S, "codex_transcript", return_value="x"):
            return S.classify(g, ("s", "t"), {}, None, None)

    def labels_of(self, t, fresh=False):
        with patch.object(S, "sh", return_value=(0, '{"address": "t99"}', "")) as run:
            self.assertEqual(S.Restore(snap(t)).run_terminal(t, "s1", "b1", "/w", fresh), "t99")
        args = run.call_args.args[0]
        return [args[i + 1] for i, a in enumerate(args) if a == "--label"]

    def test_the_snapshot_keeps_an_agents_mark(self):
        e = self.entry(**{S.MARK: "ready", S.MARK_AT: "500"})
        self.assertEqual((e["mark"], e["mark_at"]), ("ready", "500"))
        for other in (self.entry(), self.entry(**{S.MARK: "odd"}), self.entry(None, **{S.MARK: "done"})):
            self.assertNotIn("mark", other)

    def test_a_restore_gives_it_to_the_new_terminal_of_a_resumed_session(self):
        e = self.entry(**{S.MARK: "done", S.MARK_AT: "500"})
        plain = ["herdr.space=s1", "herdr.tab=b1", "agent.harness=codex"]
        self.assertEqual(self.labels_of(e), plain + ["herdr.mark=done", "herdr.mark-at=500"])
        self.assertEqual(self.labels_of(self.entry(**{S.MARK: "done"})), plain + ["herdr.mark=done"])
        self.assertEqual(self.labels_of(e, fresh=True), plain)
        self.assertEqual(self.labels_of(self.entry()), plain)


class FirstSnapshotTests(unittest.TestCase):
    """--starting: the first save of an app start waits until the window is ready."""

    def first(self, before, *shots, live=None):
        """(snapshot returned, seconds waited); shots: what take_snapshot gives, the last one again and again; live:
        the addresses herdr-core has (default: the shown ones)."""
        clock, left = [0.0], list(shots)

        def take(*_):
            shot = left.pop(0) if len(left) > 1 else left[0]
            if isinstance(shot, Exception):
                raise shot
            return dict(shot, _live=dict.fromkeys(live or [t["address"] for _, _, t in S.iter_terminals(shot)]))
        with patch.object(S, "read_json", return_value=before), patch.object(S, "take_snapshot", side_effect=take), \
                patch.object(S.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(S.time, "sleep", side_effect=lambda s: clock.__setitem__(0, clock[0] + s)):
            got = S.first_snapshot()
        got.pop("_live")
        self.starting = got.pop("_starting")
        return got, clock[0]

    def test_a_ready_window_is_saved_at_once(self):
        for before, now in ((None, snap()), (snap(agent()), snap(agent())), (snap(agent()), snap(shell())),
                            (snap(agent()), snap(shell(tpid=1, running=["vim"])))):
            self.assertEqual(self.first(before, now), (now, 0))

    def test_it_waits_for_the_window_and_every_terminal(self):
        done = snap(shell(), shell(address="t6"))
        before = snap(agent(), agent(address="t6"))
        self.assertEqual(self.first(before, RuntimeError("no window"), snap(shell()), done), (done, 2))

    def test_it_waits_for_recovery_and_start_files(self):
        done = snap(shell())
        self.assertEqual(self.first(snap(agent()), snap(shell(nofg=True)), snap(shell(running=["start-hook"])), done), (done, 2))
        app = {"kind": "app", "address": "t5", "tpid": 1, "running": True}
        self.assertEqual(self.first(snap(app), snap(dict(app, tpid=2)), snap(dict(app, tpid=2, running=False)))[1], 1)

    def test_a_terminal_that_stays_away_is_gone(self):
        self.assertEqual(self.first(snap(agent(), agent(address="t6")), snap(shell()))[1], S.START_STILL)
        self.assertEqual(self.first(snap(agent(), agent(address="t6", unshown=True)), snap(shell()))[1], 0)

    def test_a_live_terminal_not_shown_yet_is_not_gone(self):
        self.assertEqual(self.first(snap(agent(), agent(address="t6")), snap(shell()), live=["t5", "t6"])[1], S.START_MAX)

    def test_it_never_waits_longer_than_the_limit(self):
        self.assertEqual(self.first(snap(agent()), snap(shell(running=["start-hook"])))[1], S.START_MAX)
        self.assertEqual(self.starting, ["t5"])
        with self.assertRaises(RuntimeError):
            self.first(snap(agent()), RuntimeError("no window"))

    def test_a_failing_provider_ends_the_round(self):
        done, error = snap(shell()), S.ProviderError("classify-app")
        self.assertEqual(self.first(snap(agent()), error, error, done), (done, 2))
        with self.assertRaises(S.ProviderError):
            self.first(snap(agent()), *[error] * S.START_FAILS, done)

    def test_only_the_starting_autosave_waits(self):
        with patch.object(S, "save_snapshot", return_value="saved") as save, patch("builtins.print"):
            S.main(["snapshot", "--reason", "auto", "--starting"])
            S.main(["snapshot", "--reason", "auto"])
            S.main(["snapshot", "--reason", "shutdown", "--starting"])
        self.assertEqual([c.kwargs["starting"] for c in save.call_args_list], [True, False, False])


if __name__ == "__main__":
    unittest.main()
