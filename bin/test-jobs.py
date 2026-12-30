#!/usr/bin/env python3
import contextlib
import datetime as dt
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, Mock

import jobs as J


def setUpModule():
    patch.object(J, "command", side_effect=AssertionError("this test would start a real program")).start()


def stamp(value):
    return dt.datetime.fromisoformat(value).timestamp()


class CalendarTests(unittest.TestCase):
    def test_daily_and_weekdays(self):
        spec = {"kind": "daily", "zone": "Europe/Berlin", "time": "09:00"}
        self.assertEqual(J.occurrence(spec, stamp("2026-11-07T07:00:00+00:00")), stamp("2026-11-07T08:00:00+00:00"))
        spec.update(kind="weekly", weekdays=[1])
        self.assertEqual(J.occurrence(spec, stamp("2026-11-07T07:00:00+00:00")), stamp("2026-11-09T08:00:00+00:00"))

    def test_monthly_skips_invalid_dates(self):
        spec = {"kind": "monthly", "zone": "UTC", "time": "09:00", "day": 31}
        self.assertEqual(J.occurrence(spec, stamp("2026-01-31T09:00:00+00:00")), stamp("2026-03-31T09:00:00+00:00"))

    def test_dst_missing_and_repeated_time(self):
        spec = {"kind": "daily", "zone": "America/New_York", "time": "02:30"}
        self.assertEqual(J.occurrence(spec, stamp("2026-03-08T00:00:00+00:00")), stamp("2026-03-09T06:30:00+00:00"))
        spec["time"] = "01:30"
        self.assertEqual(J.occurrence(spec, stamp("2026-11-01T05:30:00+00:00")), stamp("2026-11-02T06:30:00+00:00"))

    def test_cron_ranges_steps_and_day_or(self):
        spec = {"kind": "cron", "zone": "UTC", "cron": "*/15 9-10 * * 1-5"}
        self.assertEqual(J.occurrence(spec, stamp("2026-11-06T10:45:00+00:00")), stamp("2026-11-09T09:00:00+00:00"))
        spec["cron"] = "0 9 15 * 1"
        self.assertEqual(J.occurrence(spec, stamp("2026-11-07T00:00:00+00:00")), stamp("2026-11-09T09:00:00+00:00"))

    def test_interval_once_and_validation(self):
        spec = {"kind": "interval", "zone": "UTC", "minutes": 10, "anchor": 1000}
        self.assertEqual(J.occurrence(spec, 1600), 2200)
        self.assertEqual(J.occurrence(spec, 1600, -1), 1600)
        self.assertIsNone(J.occurrence(spec, 1001, -1))
        once = {"kind": "once", "zone": "UTC", "at": "2026-11-07T09:00"}
        self.assertIsNone(J.occurrence(once, stamp("2026-11-07T09:00:00+00:00")))
        for cron in ["0 90 * * *", "*/0 * * * *", "* *", "a * * * *"]:
            with self.assertRaises(ValueError):
                J.validate_spec({"kind": "cron", "zone": "UTC", "cron": cron}, 0)


class ManualTests(unittest.TestCase):
    """MANUAL JOBS: no schedule; only Run now starts a run."""

    def test_no_occurrence_preview_or_due_run(self):
        spec = J.validate_spec({"kind": "manual", "zone": "UTC"}, 1000)
        self.assertIsNone(J.occurrence(spec, 1000))
        self.assertIsNone(J.occurrence(spec, 1000, -1))
        self.assertEqual(J.preview(spec, 1000), [])
        self.assertEqual(J.describe_timing(spec), "manual (Run now only)")
        job = {"enabled": True, "created": 1000, "timing": spec}
        for online, continuous in ((True, True), (False, True), (True, False)):
            runtime, start = {}, Mock()
            J.process_due(job, runtime, 99999, online, continuous, start)
            self.assertNotIn("pending", runtime)
            self.assertFalse(start.called)


class DueTests(unittest.TestCase):
    def setUp(self):
        self.job = {"enabled": True, "created": 1000, "timing": {"kind": "interval", "zone": "UTC", "anchor": 1000, "minutes": 1}}

    def test_closed_windows_never_accumulate(self):
        runtime = {}
        start = Mock()
        for now in [1060, 1120, 1180]:
            J.process_due(self.job, runtime, now, False, True, start)
        self.assertEqual(runtime["pending"], 1180)
        self.assertFalse(start.called)
        J.process_due(self.job, runtime, 1240, True, True, start)
        self.assertEqual(runtime["pending"], 1240)
        self.assertFalse(start.called)

    def test_reopen_and_sleep_require_decision(self):
        for online, continuous, now in [(True, False, 1060), (True, False, 1660)]:
            runtime = {}
            start = Mock()
            J.process_due(self.job, runtime, now, online, continuous, start)
            self.assertEqual(runtime["pending"], now)
            self.assertFalse(start.called)

    def test_a_replaced_script_engine_is_no_app_start(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(J, "DATA", Path(folder)), patch.object(J, "REGISTRY", Path(folder) / "registry.json"), \
                patch.object(J, "STATE", Path(folder) / "state.json"), patch.object(J, "command", return_value=type("R", (), {"returncode": 0})()), \
                patch.object(J, "process_due") as due:
            store = J.Store()
            store.registry["jobs"] = [{**self.job, "id": str(J.uuid.uuid4())}]
            with patch.object(J.os, "getppid", return_value=42):
                self.assertTrue(store.tick(True))
                self.assertFalse(due.call_args[0][4])
                self.assertFalse(J.Store().tick(True), "the app is kept in state.json")
                self.assertFalse(store.tick(True))
                self.assertTrue(due.call_args[0][4], "same app: a due job still runs")
                store.state["checked"] -= 200
                store.tick(True)
                self.assertFalse(due.call_args[0][4], "a real gap still asks")
            with patch.object(J.os, "getppid", return_value=43):
                self.assertTrue(store.tick(True))
                self.assertFalse(due.call_args[0][4])

    def test_single_delivery_and_busy_skip(self):
        runtime = {}
        start = Mock()
        J.process_due(self.job, runtime, 1060, True, True, start)
        J.process_due(self.job, runtime, 1060, True, True, start)
        self.assertEqual(start.call_count, 1)
        runtime["active"] = "run"
        J.process_due(self.job, runtime, 1120, True, True, start)
        self.assertEqual(runtime["history"][0]["status"], "skipped")
        self.assertNotIn("pending", runtime)

    def test_disabled_does_not_create_backlog(self):
        runtime = {}
        self.job["enabled"] = False
        J.process_due(self.job, runtime, 1180, False, False, Mock())
        self.assertEqual(runtime, {"cursor": 1180})

    def test_grok_job_is_never_due(self):
        """GROK REMOVED: a stored grok job never starts and never offers a missed window."""
        self.job["harness"] = "grok"
        runtime, start = {"pending": 1000}, Mock()
        for now, online, continuous in ((1060, True, True), (1120, False, False), (1180, True, True)):
            J.process_due(self.job, runtime, now, online, continuous, start)
        start.assert_not_called()
        self.assertEqual(runtime, {"cursor": 1180})

    def test_clock_moving_back_does_not_repeat_an_occurrence(self):
        runtime = {}
        start = Mock()
        for now in (1060, 1000, 1060):
            J.process_due(self.job, runtime, now, True, True, start)
        self.assertEqual(start.call_count, 1)


class StorageTests(unittest.TestCase):
    def test_any_provider_model_is_independent_of_agent_defaults(self):
        catalog = {"claude": [], "codex": []}
        with patch.object(J, "model_catalog", return_value=catalog):
            for harness in catalog:
                selected = J.model_settings({"harness": harness, "model": "custom/provider-model", "effort": "custom"})
                self.assertEqual(selected, {"harness": harness, "model": "custom/provider-model", "effort": "custom"})

    def test_catalog_lists_only_claude_and_codex(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(J, "DATA", Path(folder)), \
                patch.object(J.Path, "home", return_value=Path(folder)):
            self.assertEqual(sorted(J.model_catalog(force=True)), ["claude", "codex"])

    def test_claude_efforts_skip_the_badges_sidecar(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(J, "DATA", Path(folder)), \
                patch.object(J.Path, "home", return_value=Path(folder)):
            cache = Path(folder, ".claude/cache/model-catalog")
            cache.mkdir(parents=True)
            full = cache / "x-cc.json"
            full.write_text(json.dumps({"catalog": {"config": {"models": [
                {"id": "claude-opus-5-5", "name": "Opus 5.5", "runtime": {"effort_levels": ["low", "high", "max"]}},
                {"id": "claude-old", "thinking": {"effort_options": [{"id": "medium"}]}}]}}}))
            badges = cache / "x-cc.badges.json"
            badges.write_text(json.dumps({"catalog": {"config": {"models": [{"id": "claude-opus-5-5", "section": "a"}]}}}))
            os.utime(full, (1, 1))
            self.assertEqual(J.model_catalog(force=True)["claude"],
                             [{"id": "claude-opus-5-5", "name": "Opus 5.5", "efforts": ["", "low", "high", "max"]},
                              {"id": "claude-old", "name": "claude-old", "efforts": ["", "medium"]}])
            badges.rename(cache / "y-cc.json")
            self.assertEqual(J.model_catalog(force=True)["claude"][0]["efforts"], ["", "low", "high", "max"])
            for models in ([{"id": "a", "runtime": {"effort_levels": ["xhigh"]}}, "junk"],
                           [{"id": "a", "runtime": {"effort_levels": ["xhigh"]}}, {"runtime": {}}], [[1]], ["runtime"]):
                (cache / "y-cc.json").write_text(json.dumps({"catalog": {"config": {"models": models}}}))
                self.assertEqual(J.model_catalog(force=True)["claude"][0]["efforts"], ["", "low", "high", "max"])
            (cache / "y-cc.json").write_text("[]")
            self.assertEqual(len(J.model_catalog(force=True)["claude"]), 2)

    def test_model_aliases_are_refused(self):
        with patch.object(J, "model_catalog", return_value={"claude": [], "codex": []}):
            for alias in ("opus", "Sonnet", "best", "default"):
                with self.assertRaisesRegex(ValueError, "specific model version"):
                    J.model_settings({"harness": "claude", "model": alias, "effort": ""})
            self.assertEqual(J.model_settings({"harness": "claude", "model": "claude-opus-5-5", "effort": ""})["model"], "claude-opus-5-5")

    def test_unchanged_poll_does_not_write_and_outputs_are_archived(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(J, "DATA", Path(folder)), patch.object(J, "REGISTRY", Path(folder) / "registry.json"), patch.object(J, "STATE", Path(folder) / "state.json"):
            store = J.Store()
            with patch.object(J, "atomic") as write:
                store.persist()
                write.assert_not_called()
            identity, run_id = str(J.uuid.uuid4()), str(J.uuid.uuid4())
            store.state["jobs"][identity] = {"history": [{"id": run_id, "status": "completed", "config": {"prompt": "task"}, "output": "x" * 24000}]}
            store.persist()
            self.assertLess(J.STATE.stat().st_size, 1000)
            archive = json.loads((Path(folder) / "runs" / identity / (run_id + ".json")).read_text())
            self.assertEqual(len(archive["output"]), 24000)
            with patch.object(J, "atomic") as write:
                store.persist()
                write.assert_not_called()

    def test_invalid_model_stays_visible(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(J, "REGISTRY", Path(folder) / "registry.json"), patch.object(J, "STATE", Path(folder) / "state.json"):
            store = J.Store()
            store.registry["jobs"] = [{"id": "broken", "harness": "unknown", "model": "missing", "enabled": False}]
            listing = store.list()
            self.assertTrue(listing["jobs"][0]["configuration_error"])

    def test_lock_rejects_overlap(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(J, "DATA", Path(folder)):
            with J.locked():
                with self.assertRaises(BlockingIOError):
                    with J.locked():
                        pass

    def test_stale_revision_does_not_write(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(J, "REGISTRY", Path(folder) / "registry.json"), patch.object(J, "STATE", Path(folder) / "state.json"):
            store = J.Store()
            with self.assertRaisesRegex(ValueError, "changed"):
                store.save({"revision": 4})
            self.assertEqual(list(Path(folder).iterdir()), [])

    def test_history_is_bounded(self):
        runtime = {}
        for n in range(120):
            J.append_run(runtime, {"id": str(n)})
        self.assertEqual(len(runtime["history"]), 100)
        self.assertEqual(runtime["history"][0]["id"], "20")

    def test_active_record_survives_many_skipped_occurrences(self):
        runtime = {"active": "active", "history": [{"id": "active", "at": 0}]}
        for n in range(200):
            J.append_run(runtime, {"id": str(n), "at": n + 1, "status": "skipped"})
        self.assertEqual(len(runtime["history"]), 100)
        self.assertEqual(runtime["history"][0]["id"], "active")


class ChatTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        root = Path(self.folder.name)
        self.patches = [patch.object(J, "DATA", root), patch.object(J, "REGISTRY", root / "registry.json"),
                        patch.object(J, "STATE", root / "state.json"),
                        patch.object(J, "model_catalog", return_value={"claude": [], "codex": []}),
                        patch.object(J, "local_zone", return_value="UTC")]
        for item in self.patches:
            item.start()
        self.root = root

    def tearDown(self):
        for item in self.patches:
            item.stop()
        self.folder.cleanup()

    def run_chat(self, *argv):
        return J.chat(J.Store(), J.parse(list(argv)))

    def add(self, name="Nightly", *extra):
        return self.run_chat("add", "--name", name, "--harness", "claude",
                             "--model", "claude-opus-5-5", "--prompt", "Do it", "--daily", "09:00", *extra)

    def test_runs_start_new_orchestrators_and_keep_the_old_ones(self):
        _, job = self.add("Weekly deps")
        identity = job["id"]
        store = J.Store()
        job, runtime = store.item(identity)
        runtime.update(terminal="old")
        with patch.object(store.agent, "start") as start, patch.object(store.agent, "stop") as stop:
            store.start(job, runtime, 1)
        start.assert_called_once()
        stop.assert_not_called()
        self.assertEqual(runtime["history"][-1]["status"], "awaiting-status")
        with self.assertRaisesRegex(ValueError, "active run"):
            store.start(job, runtime, 2)

    def test_a_run_uses_the_jobs_own_harness_model_and_effort(self):
        _, job = self.add("Nightly", "--effort", "high")
        store = J.Store()
        job, runtime = store.item(job["id"])
        launched = Mock(returncode=0, stdout='{"address":"t9"}')
        with patch.object(store.agent, "orchestrator_space", return_value="sp1"), patch.object(store.agent, "place"), \
                patch.object(J, "command", return_value=launched) as command:
            store.start(job, runtime, 1)
        argv = [str(x) for x in command.call_args.args[0]]
        self.assertTrue(any(x.endswith("/herdr-claude") for x in argv))
        self.assertEqual([argv[argv.index(flag) + 1] for flag in ("--model", "--effort")], ["claude-opus-5-5", "high"])
        run = runtime["history"][-1]
        self.assertEqual(run["profile_settings"], {"harness": "claude", "model": "claude-opus-5-5", "effort": "high"})
        self.assertEqual((run["status"], runtime["terminal"], runtime["active"]), ("awaiting-status", "t9", run["id"]))

    def test_a_run_is_stored_before_its_launch_and_a_failure_leaves_it_for_review(self):
        _, job = self.add()
        store = J.Store()
        job, runtime = store.item(job["id"])
        old, stored = {"id": "old", "at": 1, "status": "completed"}, []
        runtime.clear()
        runtime.update(pending=5, history=[old])

        def launch(*_args):
            stored.append(json.loads(J.STATE.read_text())["jobs"][job["id"]])
            raise RuntimeError("no window")
        with patch.object(store.agent, "start", side_effect=launch), patch.object(J.time, "time", return_value=9):
            store.start(job, runtime, 7)
        run = runtime["history"][-1]
        self.assertEqual({key: run[key] for key in ("at", "started", "status", "reason", "config")},
                         {"at": 7, "started": 9, "status": "needs-review", "reason": "no window", "config": job})
        self.assertEqual(stored, [{"active": run["id"], "history": [old, {**{k: v for k, v in run.items() if k != "reason"}, "status": "starting"}]}])
        with self.assertRaisesRegex(ValueError, "already has an active run"):
            store.start(job, runtime, 8)
        with patch.object(store.agent, "reconcile", side_effect=OSError("hc is gone")):
            store.reconcile()
        self.assertEqual((run["status"], run["reason"], runtime["active"], old["status"]), ("needs-review", "hc is gone", run["id"], "completed"))

    def test_only_an_active_run_or_a_start_loads_the_launcher(self):
        _, job = self.add()
        with patch.object(J, "load_agent") as load, patch.object(J, "command", return_value=Mock(returncode=0)):
            store = J.Store()
            for bootstrap in (True, False):
                store.tick(bootstrap)
            store.action("skip", job["id"])
            store.save({**job, "name": "Renamed", "revision": store.registry["revision"]})
            store.list()
            load.assert_not_called()
            store.start(*store.item(job["id"]), 1)
            store.reconcile()
            load.assert_called_once_with()

    def test_a_launcher_that_cannot_load_changes_no_run(self):
        """bin/job-agent.py or session.py half saved: the command fails, the next one goes on where this one stood."""
        for name in ("Running", "Due"):
            self.add(name)
        store, now, run = J.Store(), J.time.time(), str(J.uuid.uuid4())
        running, due = store.registry["jobs"]
        due["timing"] = {"kind": "interval", "zone": "UTC", "minutes": 1, "anchor": now - 90}
        J.atomic(J.REGISTRY, store.registry)
        active = {running["id"]: {"active": run, "terminal": "t1", "history": [
            {"id": run, "at": 1, "started": 1, "status": "working", "config": {"timeout": 0}}]}}
        for jobs, calls in ((active, (["poll"], ["tick"], ["stop", "--id", running["id"]])),
                            ({}, (["tick"], ["run", "--id", due["id"]]))):
            J.atomic(J.STATE, {"jobs": {due["id"]: {"cursor": now - 90}, **jobs}, "online": True, "checked": now - 30})
            before = J.STATE.read_text()
            for argv in calls:
                out = io.StringIO()
                with self.subTest(argv=argv, active=bool(jobs)), patch.object(J, "load_agent", side_effect=SyntaxError("half saved")), \
                        patch.object(J, "command", return_value=Mock(returncode=0)), \
                        patch.object(J.sys, "argv", ["jobs.py", *argv]), contextlib.redirect_stdout(out):
                    self.assertEqual((J.main(), json.loads(out.getvalue())), (1, {"error": "half saved"}))
                    self.assertEqual(J.STATE.read_text(), before)

    def test_delete_keeps_the_orchestrators_of_past_runs(self):
        self.add()
        store = J.Store()
        identity = store.registry["jobs"][0]["id"]
        store.state["jobs"][identity] = {"history": [{"id": str(J.uuid.uuid4()), "status": "completed", "terminal": "t1"}]}
        store.persist()
        with patch.object(J.Store, "reconcile"), patch.object(store.agent, "stop") as stop:
            store.action("delete", identity)
        stop.assert_not_called()
        self.assertEqual(store.registry["jobs"], [])

    def test_folder_fresh_and_refresh_are_gone(self):
        _, job = self.add()
        self.assertNotIn("folder", job)
        self.assertNotIn("fresh", job)
        for argv in (["add", "--folder", "/tmp"], ["add", "--fresh"], ["edit", "--job", "nightly", "--refresh"],
                     ["refresh", "--job", "nightly"], ["detail", "--id", "x"]):
            with self.subTest(argv=argv), self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                J.parse(argv)
        store = J.Store()
        store.registry["jobs"][0].update(folder="/old", fresh=True)
        data = J.flag_job(store, J.parse(["edit", "--job", "nightly", "--timeout", "5"]), store.registry["jobs"][0])
        job = store.build(data, J.time.time())[0]
        self.assertNotIn("folder", job)
        self.assertNotIn("fresh", job)
        self.assertEqual(job["timeout"], 5)

    def test_lookup_by_id_name_and_prefix(self):
        jobs = [{"id": "aaaaaaaa-1111", "name": "Daily STATE cleanup"}, {"id": "bbbbbbbb-2222", "name": "Daily report"},
                {"id": "cccccccc-3333", "name": "Weekly"}]
        self.assertEqual(J.find_job(jobs, "bbbbbbbb-2222")["name"], "Daily report")
        self.assertEqual(J.find_job(jobs, "daily report")["id"], "bbbbbbbb-2222")
        self.assertEqual(J.find_job(jobs, "week")["id"], "cccccccc-3333")
        self.assertEqual(J.find_job(jobs, "cccccccc")["name"], "Weekly")
        with self.assertRaisesRegex(ValueError, "More than one"):
            J.find_job(jobs, "daily")
        with self.assertRaisesRegex(ValueError, "No job matches"):
            J.find_job(jobs, "monthly")
        with self.assertRaisesRegex(ValueError, "Name the job"):
            J.find_job(jobs, None)

    def test_timing_flags(self):
        def timing(*argv, old=None):
            return J.flag_timing(J.parse(["add", *argv]), old)
        self.assertEqual(timing("--daily", "09:00"), {"kind": "daily", "zone": "UTC", "time": "09:00"})
        self.assertEqual(timing("--weekly", "5,1@10:30", "--zone", "Europe/Berlin"),
                         {"kind": "weekly", "zone": "Europe/Berlin", "weekdays": [1, 5], "time": "10:30"})
        self.assertEqual(timing("--monthly", "1@08:00"), {"kind": "monthly", "zone": "UTC", "day": 1, "time": "08:00"})
        self.assertEqual(timing("--every", "60"), {"kind": "interval", "zone": "UTC", "minutes": 60})
        self.assertEqual(timing("--once", "2026-12-01T10:00")["at"], "2026-12-01T10:00")
        self.assertEqual(timing("--cron", "0 9 * * 1-5")["cron"], "0 9 * * 1-5")
        self.assertEqual(timing("--manual"), {"kind": "manual", "zone": "UTC"})
        old = {"kind": "daily", "zone": "Europe/Lisbon", "time": "07:00"}
        self.assertEqual(timing("--every", "5", old=old)["zone"], "Europe/Lisbon")
        self.assertEqual(timing("--manual", old=old), {"kind": "manual", "zone": "Europe/Lisbon"})
        self.assertEqual(timing(old=old), old)
        for argv, message in ((["--daily", "09:00", "--every", "5"], "one timing"), (["--manual", "--daily", "09:00"], "one timing"),
                              ([], "Choose a timing"),
                              (["--weekly", "1,3"], "Weekly"), (["--monthly", "1,2@09:00"], "Monthly"),
                              (["--once", "tomorrow"], "Once")):
            with self.assertRaisesRegex(ValueError, message):
                timing(*argv)

    def test_a_job_without_options_is_enabled_with_normal_permission_and_no_limit(self):
        _, job = self.add()
        self.assertEqual([J.Store().item(job["id"])[0][key] for key in ("enabled", "permission", "timeout", "effort")], [True, "normal", 0, ""])

    def test_add_edit_merge_and_dry_run(self):
        self.add("Draft", "--dry-run")
        self.assertFalse(J.REGISTRY.exists())
        self.add()
        before = json.loads(J.REGISTRY.read_text())
        self.run_chat("edit", "--job", "night", "--weekly", "1@10:00", "--dry-run")
        self.assertEqual(json.loads(J.REGISTRY.read_text()), before)
        self.run_chat("edit", "--job", "night", "--weekly", "1@10:00", "--timeout", "30")
        after = json.loads(J.REGISTRY.read_text())
        job = after["jobs"][0]
        self.assertEqual(after["revision"], before["revision"] + 1)
        self.assertEqual((job["prompt"], job["model"], job["timeout"], job["created"]),
                         ("Do it", "claude-opus-5-5", 30, before["jobs"][0]["created"]))
        self.assertEqual(job["timing"], {"kind": "weekly", "zone": "UTC", "weekdays": [1], "time": "10:00"})
        with self.assertRaisesRegex(ValueError, "needs --model"):
            self.run_chat("edit", "--job", "night", "--harness", "codex")

    def test_manual_jobs(self):
        manual = ("add", "--name", "Probe", "--harness", "claude", "--model", "claude-opus-5-5", "--prompt", "Do it", "--manual")
        with self.assertRaisesRegex(ValueError, "no schedule to pause"):
            self.run_chat(*manual, "--disabled")
        text, job = self.run_chat(*manual)
        self.assertEqual((job["timing"], job["enabled"], job["next"]), ({"kind": "manual", "zone": "UTC"}, True, []))
        self.assertIn("manual (Run now only)", text)
        for action in ("enable", "disable"):
            with self.assertRaisesRegex(ValueError, "no schedule to pause"):
                self.run_chat(action, "--job", "probe")
        store = J.Store()
        with self.assertRaisesRegex(ValueError, "no schedule to pause"):
            store.action("pause", job["id"])
        text, _ = self.run_chat("ls")
        self.assertIn("manual", text.splitlines()[1])
        self.add()
        self.run_chat("disable", "--job", "nightly")
        _, edited = self.run_chat("edit", "--job", "nightly", "--manual")
        self.assertEqual((edited["timing"]["kind"], edited["enabled"]), ("manual", True), "a paused job made manual is enabled")
        _, back = self.run_chat("edit", "--job", "nightly", "--daily", "08:00")
        self.assertEqual((back["timing"]["kind"], back["enabled"], len(back["next"])), ("daily", True, 3))

    def test_enable_and_disable_are_idempotent(self):
        self.add()
        for action, enabled in (("disable", False), ("disable", False), ("enable", True), ("enable", True)):
            _, job = self.run_chat(action, "--job", "nightly")
            self.assertIs(job["enabled"], enabled)
            self.assertIs(json.loads(J.REGISTRY.read_text())["jobs"][0]["enabled"], enabled)

    def test_stored_grok_job_loads_paused_and_never_runs(self):
        """GROK REMOVED: kept as stored, shown paused with the reason, never run, editable."""
        self.add()
        registry = json.loads(J.REGISTRY.read_text())
        registry["jobs"][0].update(harness="grok", model="grok-4.7", effort="high")
        J.REGISTRY.write_text(json.dumps(registry))
        reason = "Grok is no longer a Herdr harness"
        store = J.Store()
        listed = store.list()["jobs"][0]
        self.assertEqual((listed["enabled"], listed["configuration_error"], listed["next"], listed["harness"]),
                         (False, reason, [], "grok"))
        self.assertTrue(store.registry["jobs"][0]["enabled"], "the stored job is not rewritten")
        text, _ = self.run_chat("ls")
        self.assertIn("paused", text)
        self.assertIn(reason, text)
        text, _ = self.run_chat("show", "--job", "nightly")
        self.assertIn(reason, text)
        agent = Mock()
        with patch.object(J, "load_agent", return_value=agent):
            with self.assertRaisesRegex(ValueError, reason):
                self.run_chat("run", "--job", "nightly")
            with self.assertRaisesRegex(ValueError, reason):
                self.run_chat("enable", "--job", "nightly")
        agent.start.assert_not_called()
        self.assertEqual(J.Store().state["jobs"].get(store.registry["jobs"][0]["id"], {}).get("history", []), [])
        _, job = self.run_chat("edit", "--job", "nightly", "--harness", "claude", "--model", "claude-opus-5-5")
        self.assertEqual((job["harness"], job["enabled"], job["configuration_error"]), ("claude", True, None))

    def test_list_and_delete_text(self):
        self.add()
        text, _ = self.run_chat("ls")
        self.assertIn("Nightly", text)
        self.assertIn("daily 09:00 (UTC)", text)
        self.assertIn("Runner (Herdr app, each minute while open): ", text)
        text, _ = self.run_chat("delete", "--job", "nightly")
        self.assertIn("Deleted job Nightly", text)
        self.assertEqual(json.loads(J.REGISTRY.read_text())["jobs"], [])

    def test_chat_lock_waits_then_reports_busy(self):
        with J.locked():
            started = J.time.monotonic()
            with self.assertRaisesRegex(J.RunnerBusy, "busy"):
                with J.locked(0.3):
                    pass
            self.assertGreaterEqual(J.time.monotonic() - started, 0.3)


    def test_blank_lookup_unused_flags_and_pending_window_are_refused(self):
        self.add()
        with self.assertRaisesRegex(ValueError, "Name the job"):
            self.run_chat("show", "--job", "  ")
        for argv in (["delete", "--job", "nightly", "--dry-run"], ["edit", "--job", "nightly", "--disabled"], ["pause", "--job", "nightly"]):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                J.parse(argv)
        store = J.Store()
        store.state["jobs"].setdefault(store.registry["jobs"][0]["id"], {})["pending"] = 123
        store.persist()
        for action in (("disable",), ("edit", "--name", "Other")):
            with self.assertRaisesRegex(ValueError, "missed window"):
                self.run_chat(action[0], "--job", "nightly", *action[1:])

    def test_interval_anchor_survives_same_minutes_and_model_change_resets_effort(self):
        self.add("Every", "--effort", "high")
        self.run_chat("edit", "--job", "every", "--every", "30")
        anchor = json.loads(J.REGISTRY.read_text())["jobs"][0]["timing"]["anchor"]
        self.run_chat("edit", "--job", "every", "--every", "30", "--name", "Every 30")
        job = json.loads(J.REGISTRY.read_text())["jobs"][0]
        self.assertEqual(job["timing"]["anchor"], anchor)
        self.run_chat("edit", "--job", "every", "--model", "claude-sonnet-5-5")
        self.assertEqual(json.loads(J.REGISTRY.read_text())["jobs"][0]["effort"], "")

    def test_no_fallback_runs_on_the_job_harness_only(self):
        """NO AUTO HARNESS SWITCH: no fallback field, flag or usage-based profile."""
        self.add("Nightly")
        registry = json.loads(J.REGISTRY.read_text())
        self.assertNotIn("fallback", registry["jobs"][0])
        registry["jobs"][0]["fallback"] = {"harness": "codex", "model": "gpt-6.2-astra", "effort": ""}
        J.REGISTRY.write_text(json.dumps(registry))
        self.assertNotIn("fallback", J.Store().registry["jobs"][0], "a saved fallback is dropped on load")
        self.run_chat("edit", "--job", "nightly", "--name", "Nightly 2")
        self.assertNotIn("fallback", json.loads(J.REGISTRY.read_text())["jobs"][0], "and gone after the next save")
        for flags in (["--fallback-model", "gpt-6.2-sol"], ["--no-fallback"]):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                J.parse(["add", "--name", "x", "--prompt", "y", "--daily", "09:00", *flags])
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            J.parse(["ls", "--timeout", "0"])

if __name__ == "__main__":
    unittest.main()
