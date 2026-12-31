#!/usr/bin/env python3
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, Mock
import jobs as J

A = J.load_agent()


def setUpModule():
    patch.object(J, "command", side_effect=AssertionError("this test would start a real program")).start()


class AgentTests(unittest.TestCase):
    def setUp(self):
        self.job = {"id": "job", "name": "Weekly Acme Server Deps", "prompt": "Verify", "permission": "normal", "harness": "codex",
                    "model": "test-model", "effort": "", "timeout": 0}
        self.run = {"id": "run", "status": "awaiting-status", "config": self.job, "started": 1}
        self.runtime = {"active": "run", "terminal": "t7", "history": [self.run]}
        self.info = {"address": "t7", "labels": {"job.id": "job"}, "state": "live", "status": {"state": "blocked"}, "turn": 6}

    def test_blocked_stays_active(self):
        with patch.object(A, "get", return_value=self.info), patch.object(J, "model_settings", return_value={"harness": "codex"}):
            A.reconcile(self.job, self.runtime)
        self.assertEqual(self.run["status"], "blocked")
        self.assertEqual(self.runtime["active"], "run")

    def test_completion_records_output(self):
        self.info["status"] = {"state": "done"}
        with patch.object(A, "get", return_value=self.info), patch.object(J, "model_settings", return_value={"harness": "codex"}), \
                patch.object(J, "command", return_value=Mock(returncode=0, stdout="result")) as command:
            A.reconcile(self.job, self.runtime)
        command.assert_called_once_with([A.session.HC, "read", "t7", "--lines", "150"], timeout=10)
        self.assertNotIn("active", self.runtime)
        self.assertEqual(self.run["output"], "result")

    def test_terminals_are_asked_through_hc_and_the_window_through_herdr_app(self):
        with patch.object(J, "command", return_value=Mock(returncode=0, stdout='{"address":"t7"}')) as command:
            self.assertEqual([A.get("t7"), A.core("ls"), A.window()], [{"address": "t7"}] * 3)
        self.assertEqual([call.args[0] for call in command.call_args_list],
                         [[A.session.HC, "get", "t7", "--json"], [A.session.HC, "ls", "--json"], [A.session.HERDR_APP, "ls"]])

    def test_idle_codex_waits_for_the_matching_turn_to_finish(self):
        self.run.update(harness="codex", started=100)
        self.info.update(status={"state": "idle"}, turn=7, foreground={"pid": 42})
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "rollout.jsonl"
            def event(kind, turn, when):
                with path.open("a") as log:
                    print(json.dumps({"timestamp": when, "type": "event_msg", "payload": {"type": kind, "turn_id": turn}}), file=log)
            old = "1970-01-01T00:00:50Z"
            new = "1970-01-01T00:02:00Z"
            with patch.object(A, "get", return_value=self.info), patch.object(A.session, "codex_session", return_value="verified"), \
                    patch.object(A.session, "codex_transcript", return_value=str(path)), patch.object(J, "command") as command:
                command.return_value = Mock(returncode=0, stdout="done")
                event("task_started", "old", old)
                event("task_complete", "old", new)
                A.reconcile(self.job, self.runtime)
                event("task_started", "new", new)
                event("task_complete", "other", new)
                A.reconcile(self.job, self.runtime)
                self.assertEqual(self.runtime["active"], "run")
                event("task_complete", "new", new)
                self.info["status"]["state"] = "blocked"
                A.reconcile(self.job, self.runtime)
                self.assertEqual(self.runtime["active"], "run")
                self.info["status"]["state"] = "idle"
                A.reconcile(self.job, self.runtime)
                self.assertNotIn("active", self.runtime)
                self.assertEqual(self.run["status"], "completed")
                self.assertEqual(self.run["output"], "done")

    def test_codex_process_lookup_never_guesses_by_title(self):
        with patch.object(A.session, "sh", return_value=(0, "", "")), patch.object(A.session, "codex_thread_by_title") as lookup:
            self.assertIsNone(A.session.codex_session({"pid": 42}, process_only=True))
            lookup.assert_not_called()

    def test_manual_followup_does_not_replace_an_aborted_job_turn(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "rollout.jsonl"
            events = [("task_started", "job"), ("turn_aborted", "job"), ("task_started", "manual"), ("task_complete", "manual")]
            path.write_text("".join(json.dumps({"timestamp": "1970-01-01T00:00:02Z", "type": "event_msg",
                                                "payload": {"type": kind, "turn_id": turn}}) + "\n" for kind, turn in events))
            with patch.object(A.session, "codex_transcript", return_value=str(path)):
                self.assertEqual(A.codex_turn_outcome(self.run, "verified"), "stopped")

    def test_idle_scan_checkpoints_large_tool_records_and_retries_partial_events(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "rollout.jsonl"
            start = b'{"timestamp":"1970-01-01T00:00:02Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}\n'
            end = b'{"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn"}}'
            path.write_bytes(b'{"type":"response_item","payload":"' + b'x' * (3 * 1024 * 1024) + b'"}\n' + start + end)
            with patch.object(A.session, "codex_transcript", return_value=str(path)):
                self.assertIsNone(A.codex_turn_outcome(self.run, "verified"))
                self.assertEqual(self.run["codex_scan"]["offset"], 2 * 1024 * 1024)
                self.assertIsNone(A.codex_turn_outcome(self.run, "verified"))
                with path.open("ab") as log:
                    log.write(b"\n")
                self.assertEqual(A.codex_turn_outcome(self.run, "verified"), "completed")

    def test_a_run_over_its_limit_is_stopped_and_keeps_the_end_of_its_screen(self):
        self.info["status"], self.job["timeout"], self.run["terminal"], calls = "working", 2, "t7", []

        def command(args, timeout=15):
            calls.append(args)
            return Mock(returncode=0, stdout="x" * 24000 + "end" if args[1] == "read" else "{}")
        with patch.object(A, "get", return_value=self.info), patch.object(J, "command", side_effect=command), \
                patch.object(A.time, "time", return_value=120) as now:
            A.reconcile(self.job, self.runtime)
            self.assertEqual((self.run["status"], self.runtime["active"], calls), ("working", "run", []))
            now.return_value = 121
            A.reconcile(self.job, self.runtime)
        self.assertEqual((self.run["status"], self.run["ended"], "active" in self.runtime), ("timed-out", 121, False))
        self.assertEqual(calls, [[A.session.HC, *words] for words in
                                 (["read", "t7", "--lines", "150"], ["kill", "t7", "--json"], ["rm", "t7", "--json"])])
        self.assertEqual((len(self.run["output"]), self.run["output"][-3:]), (24000, "end"))

    def test_a_run_that_never_works_shows_as_blocked_after_two_minutes(self):
        self.info["status"] = {"state": "idle"}
        self.run["harness"] = "claude"
        with patch.object(A, "get", return_value=self.info), patch.object(A.time, "time", return_value=121) as now:
            A.reconcile(self.job, self.runtime)
            self.assertEqual(self.run["status"], "awaiting-status")
            now.return_value = 122
            self.run["seen_working"] = True
            A.reconcile(self.job, self.runtime)
            self.assertEqual(self.run["status"], "awaiting-status")
            del self.run["seen_working"]
            A.reconcile(self.job, self.runtime)
        self.assertEqual((self.run["status"], self.run["reason"], self.runtime["active"]),
                         ("blocked", "Startup needs inspection in the Orchestrator tab", "run"))

    def test_completion_survives_unavailable_screen_output(self):
        self.info["status"]["state"] = "done"
        with patch.object(A, "get", return_value=self.info), patch.object(J, "command", side_effect=OSError("unavailable")):
            A.reconcile(self.job, self.runtime)
        self.assertNotIn("active", self.runtime)
        self.assertEqual(self.run["output"], "Output unavailable")

    def test_stop_checks_ownership(self):
        self.info["labels"]["job.id"] = "unrelated"
        with patch.object(A, "get", return_value=self.info), patch.object(A, "core") as core:
            with self.assertRaisesRegex(RuntimeError, "another task"):
                A.stop(self.runtime, "job")
            core.assert_not_called()

    def test_uncertain_delivery_never_retries(self):
        self.run["status"] = "needs-review"
        with patch.object(A, "get", return_value=self.info), patch.object(J, "model_settings", return_value={"harness": "codex"}), patch.object(A, "start") as start:
            A.reconcile(self.job, self.runtime)
            start.assert_not_called()
        self.assertEqual(self.run["status"], "needs-review")

    def test_launchers_and_permission_flags(self):
        for harness in ("claude", "codex"):
            preset = {"harness": harness, "model": "provider-model", "effort": ""}
            args = A.argv(self.job, preset)
            self.assertTrue(args[2].endswith("herdr-" + preset["harness"]))
            self.assertIn(preset["model"], args)
            for flag in ("--resume", "resume", "--session-id", "--dangerously-bypass-approvals-and-sandbox"):
                self.assertNotIn(flag, args)

    def test_codex_jobs_approve_prompt_free_mcp_tools_only_with_the_server(self):
        preset = {"harness": "codex", "model": "gpt-6.2-sol", "effort": ""}
        acme = 'mcp_servers.acme-mcp.default_tools_approval_mode="approve"'
        chrome = 'mcp_servers.chrome-devtools.default_tools_approval_mode="approve"'
        with patch.object(A.models, "PROMPT_FREE_MCP", ("acme-mcp", "chrome-devtools")), \
                patch.object(A.models, "codex_has_server", side_effect=lambda name: True):
            args = A.argv(self.job, preset)
            self.assertIn(acme, args)
            self.assertIn(chrome, args)
        with patch.object(A.models, "PROMPT_FREE_MCP", ("acme-mcp", "chrome-devtools")), \
                patch.object(A.models, "codex_has_server", side_effect=lambda name: name == "chrome-devtools"):
            args = A.argv(self.job, preset)
            self.assertNotIn(acme, args)
            self.assertIn(chrome, args)
        with patch.object(A.models, "PROMPT_FREE_MCP", ("acme-mcp", "chrome-devtools")), \
                patch.object(A.models, "codex_has_server", return_value=False):
            args = A.argv(self.job, preset)
            self.assertNotIn(acme, args)
            self.assertNotIn(chrome, args)

    def test_a_job_of_an_unknown_harness_is_never_launched(self):
        job = dict(self.job, harness="other", model="other-1", effort="high")
        with patch.object(J, "command") as command, self.assertRaisesRegex(ValueError, "^Choose Claude or Codex$"):
            A.start(job, self.runtime, self.run)
        command.assert_not_called()

    def test_start_opens_a_new_orchestrator_tab_and_keeps_the_old_one(self):
        self.runtime.pop("active")
        profile = {"harness": "claude", "model": "provider-model", "effort": ""}
        launched = Mock(returncode=0, stdout='{"address":"t8"}')
        with patch.object(A, "orchestrator_space", return_value="sp1"), patch.object(A, "place") as place, \
                patch.object(A, "stop") as stop, patch.object(J, "model_settings", return_value=profile), \
                patch.object(J, "command", return_value=launched) as command:
            A.start(self.job, self.runtime, self.run)
        stop.assert_not_called()
        argv = [str(x) for x in command.call_args.args[0]]
        self.assertEqual(argv[:2], [A.session.HC, "run"])
        self.assertEqual(argv[argv.index("--cwd") + 1], A.integration.ORCHESTRATOR_DIR)
        for label in ("herdr.space=sp1", "job.id=job", "job.run=run", "agent.harness=claude"):
            self.assertIn(label, argv)
        self.assertNotIn("--name", argv)
        self.assertIn("new Orchestrator", argv[-1])
        self.assertTrue(argv[-1].endswith("Verify"))
        place.assert_called_once_with("t8", "weekly acme server")
        self.assertEqual((self.runtime["terminal"], self.run["terminal"]), ("t8", "t8"))

    def test_a_launch_that_runs_out_of_time_names_the_command_and_not_the_prompt(self):
        late = A.subprocess.TimeoutExpired([A.session.HC, "run", self.job["prompt"]], 25)
        with patch.object(A, "orchestrator_space", return_value="sp1"), patch.object(J, "command", side_effect=late), \
                patch.object(J, "model_settings", return_value={"harness": "claude", "model": "provider-model", "effort": ""}), \
                self.assertRaisesRegex(RuntimeError, "^hc run did not answer within 25 s$"):
            A.start(self.job, self.runtime, self.run)

    def test_a_started_run_completes_at_its_first_done(self):
        run = {"id": "run", "status": "starting", "config": self.job, "started": 1}
        runtime = {"active": "run", "history": [run]}
        self.info.update(status={"state": "done"}, turn=0)
        with patch.object(A, "orchestrator_space", return_value="sp1"), patch.object(A, "place"), \
                patch.object(J, "model_settings", side_effect=lambda job: job), patch.object(A, "get", return_value=self.info), \
                patch.object(J, "command", return_value=Mock(returncode=0, stdout='{"address":"t7"}')):
            A.start(self.job, runtime, run)
            A.reconcile(self.job, runtime)
        self.assertEqual((run["status"], run["harness"], run["output"]), ("completed", "codex", '{"address":"t7"}'))
        self.assertNotIn("active", runtime)

    def test_place_names_the_tab_and_drops_the_placeholder(self):
        layout = {"spaces": [{"id": "sp1", "tabs": [
            {"id": "tb0", "name": "_new", "terminals": [{"terminal": "t0"}]},
            {"id": "tb1", "name": "herdr", "terminals": [{"terminal": "t8"}]}]}]}
        with patch.object(A, "window", return_value=layout), patch.object(A, "app") as app:
            A.place("t8", "acme deps")
        self.assertEqual([c.args for c in app.call_args_list],
                         [("do", "tab.rename", "--id", "tb1", "--name", "acme deps"),
                          ("do", "tab.close", "--id", "tb0", "--confirmed", "true")])

    def test_a_tab_that_never_shows_is_reported_on_the_run(self):
        launched = Mock(returncode=0, stdout='{"address":"t8"}')
        with patch.object(A, "orchestrator_space", return_value="sp1"), patch.object(A, "window", return_value={"spaces": []}), \
                patch.object(A.time, "sleep"), patch.object(J, "model_settings", return_value={"harness": "claude", "model": "m", "effort": ""}), \
                patch.object(J, "command", return_value=launched):
            A.start(self.job, self.runtime, self.run)
        self.assertEqual(self.runtime["terminal"], "t8")
        self.assertIn("tab not named", self.run["reason"])

    def test_tab_title_is_lowercase_three_words(self):
        self.assertEqual(A.tab_title("Acme Server Deps Weekly"), "acme server deps")
        self.assertEqual(A.tab_title("  "), "job run")

    def test_launch_without_an_orchestrator_fails_and_unlocks_the_job(self):
        self.runtime.pop("terminal")
        self.run.update(status="needs-review", reason="hc run failed")
        with patch.object(A, "core", return_value={"terminals": []}):
            A.reconcile(self.job, self.runtime)
        self.assertEqual((self.run["status"], self.run["reason"]), ("failed", "hc run failed"))
        self.assertNotIn("active", self.runtime)

    def test_a_launch_cut_off_before_hc_run_fails_and_unlocks_the_job(self):
        self.runtime.pop("terminal")
        self.run["status"] = "starting"
        with patch.object(A, "core", return_value={"terminals": []}):
            A.reconcile(self.job, self.runtime)
        self.assertEqual((self.run["status"], self.run["reason"]), ("failed", "The Orchestrator did not start"))
        self.assertNotIn("active", self.runtime)

    def test_launch_interrupted_after_hc_run_adopts_the_orchestrator(self):
        self.runtime.pop("terminal")
        found = {"address": "t8", "labels": {"job.id": "job", "job.run": "run"}}
        with patch.object(A, "core", return_value={"terminals": [found]}):
            A.reconcile(self.job, self.runtime)
        self.info["status"] = {"state": "done"}
        with patch.object(A, "get", return_value=self.info):
            A.reconcile(self.job, self.runtime)
        self.assertEqual((self.run["status"], self.runtime["terminal"], self.runtime["active"]), ("needs-review", "t8", "run"))
        self.assertIn("interrupted during launch", self.run["reason"])

    def test_completion_leaves_the_orchestrator_open(self):
        self.info["status"] = {"state": "done"}
        with patch.object(A, "get", return_value=self.info), patch.object(A, "stop") as stop, \
                patch.object(J, "command", return_value=Mock(returncode=0, stdout="result")):
            A.reconcile(self.job, self.runtime)
        stop.assert_not_called()
        self.assertNotIn("active", self.runtime)
        self.assertNotIn("terminal", self.runtime)


if __name__ == "__main__":
    unittest.main()
