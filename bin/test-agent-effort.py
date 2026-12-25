import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("agent_effort", Path(__file__).with_name("agent-effort.py"))
agent_effort = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent_effort)
agent_effort.HcConnection.COMMAND = ["false"]  # no test reaches the running hc: every question becomes a command (sh)


def codex_screen(status, hint="← for agents · ? for shortcuts"):
    return f"› Ask Codex to do anything\n\n  {status}\n  {hint}\n"


class ScreenModeTests(unittest.TestCase):
    def test_codex_truncated_plan_footer(self):
        screen = codex_screen("agent high · /workspace · Show orchestrator tab aliases · Main… Plan mode")
        self.assertEqual(agent_effort.screen_mode(screen, "codex"), "plan")

    def test_codex_ansi_truncated_plan_footer(self):
        screen = codex_screen("agent high · /workspace · Main… \x1b[35mPlan mode\x1b[0m")
        self.assertEqual(agent_effort.screen_mode(screen, "codex"), "plan")

    def test_codex_existing_plan_footers(self):
        for status in ("Plan mode", "agent high  Plan mode", "agent high… Plan mode (shift+tab to cycle)"):
            with self.subTest(status=status):
                self.assertEqual(agent_effort.screen_mode(codex_screen(status), "codex"), "plan")

    def test_codex_plan_footer_with_warnings(self):
        for hint in ("← for agents · ? for shortcuts", "← for agents", "tab to queue message", "esc to interrupt"):
            for warnings in ("⚠ 1 warning", "⚠ 4 warnings · f2 to view", "⚠️ 12 warnings · f2 to view"):
                with self.subTest(hint=hint, warnings=warnings):
                    screen = codex_screen("agent high · /workspace · Main [default]",
                                          f"{hint}                  Plan mode · {warnings}")
                    self.assertEqual(agent_effort.screen_mode(screen, "codex"), "plan")

    def test_codex_ansi_plan_footer_with_warnings(self):
        screen = codex_screen("agent high · /workspace · Main [default]",
                              "← for agents · ? for shortcuts    \x1b[35mPlan mode\x1b[0m · ⚠ 4 warnings · f2 to view")
        self.assertEqual(agent_effort.screen_mode(screen, "codex"), "plan")

    def test_codex_execution_footer_with_warnings(self):
        for hint in ("← for agents · ? for shortcuts", "tab to queue message", "esc to interrupt"):
            with self.subTest(hint=hint):
                screen = codex_screen("agent high · /workspace · Investigate Plan mode · ⚠ 4 warnings · f2 to view",
                                      f"{hint}                  ⚠ 4 warnings · f2 to view")
                self.assertEqual(agent_effort.screen_mode(screen, "codex"), "exec")

    def test_codex_plan_warning_text_outside_footer(self):
        text = "Plan mode · ⚠ 4 warnings · f2 to view"
        self.assertIsNone(agent_effort.screen_mode(text, "codex"))
        self.assertIsNone(agent_effort.screen_mode(f"› {text}", "codex"))
        screen = text + "\n" + codex_screen("agent high · /workspace · Main [default]")
        self.assertEqual(agent_effort.screen_mode(screen, "codex"), "exec")

    def test_codex_execution_footer_and_task_text(self):
        for status in ("agent high · /workspace · Main [default]", "agent high · /workspace · Investigate Plan mode"):
            with self.subTest(status=status):
                self.assertEqual(agent_effort.screen_mode(codex_screen(status), "codex"), "exec")

    def test_codex_body_text_does_not_set_mode(self):
        screen = "Plan mode\n› Explain Plan mode\n\n  agent high · /workspace · Main [default]\n  ? for shortcuts\n"
        self.assertEqual(agent_effort.screen_mode(screen, "codex"), "exec")
        self.assertIsNone(agent_effort.screen_mode("› Plan mode", "codex"))

    def test_claude_mode_footers(self):
        for footer, expected in (("⏸ plan mode on (shift+tab to cycle)", "plan"), ("⏵⏵ auto mode on (shift+tab to cycle)", "exec")):
            with self.subTest(footer=footer):
                screen = f"❯ \n────────────────\n  {footer}\n"
                self.assertEqual(agent_effort.screen_mode(screen, "claude"), expected)


def plan_dialog(selected=1):
    choices = ["Yes, implement this plan          Switch to Default and start coding",
               "Yes, clear context and implement  Start a fresh thread (current context: 49% used)",
               "No, stay in Plan mode             Continue planning with the model"]
    return "\n  Implement this plan?\n\n" + "\n".join(
        f"{'›' if i == selected else ' '} {i}. {label}" for i, label in enumerate(choices, 1)
    ) + "\n\n  enter select · esc back\n"


class CodexInputTests(unittest.TestCase):
    def test_live_plan_dialog_with_each_selection(self):
        for selected in (1, 2, 3):
            with self.subTest(selected=selected):
                self.assertTrue(agent_effort.codex_needs_input(plan_dialog(selected)))

    def test_ansi_and_wrapped_choices(self):
        screen = plan_dialog(2).replace("Implement this plan?", "\x1b[1mImplement this plan?\x1b[0m")
        screen = screen.replace("clear context and implement", "clear context and\n    implement")
        screen = screen.replace("stay in Plan mode", "stay in Plan\n    mode")
        self.assertTrue(agent_effort.codex_needs_input(screen))

    def test_two_choice_dialog(self):
        screen = "Implement this plan?\n› 1. Yes, implement this plan\n  2. No, stay in Plan mode\nenter select · esc back"
        self.assertTrue(agent_effort.codex_needs_input(screen))

    def test_incomplete_or_other_dialogs(self):
        for screen in ("", plan_dialog().replace("Implement this plan?", "Choose a model"),
                       plan_dialog().replace("enter select · esc back", ""),
                       plan_dialog().replace("›", " "),
                       plan_dialog().replace("No, stay in Plan mode", "No, cancel")):
            with self.subTest(screen=screen):
                self.assertFalse(agent_effort.codex_needs_input(screen))

    def test_conversation_text_and_dismissal(self):
        dialog = plan_dialog()
        for screen in ("\n".join("> " + line for line in dialog.splitlines()),
                       "```\n" + dialog + "```\n",
                       dialog + codex_screen("agent high · /workspace · Main [default]"),
                       "Waiting for approval.\n" + codex_screen("agent high  Plan mode")):
            with self.subTest(screen=screen):
                self.assertFalse(agent_effort.codex_needs_input(screen))

    def test_metadata_clears_and_reuses_screen_read(self):
        def shell(args):
            return current_screen if args[:2] == ["hc", "read"] else ""

        info = {"foreground": {"argv": ["codex"], "pid": 42, "cwd": "/workspace"}}
        with patch.object(agent_effort.sys, "argv", ["agent-effort.py", "child"]), \
             patch.object(agent_effort, "hc_get", return_value=info), \
             patch.object(agent_effort, "sh", side_effect=shell) as reads, \
             patch.object(agent_effort, "read_json", return_value={}), \
             patch.object(agent_effort, "claude_sessions", return_value={}), \
             patch.object(agent_effort, "codex_threads", return_value={}), \
             patch.object(agent_effort, "codex_rollouts", return_value={}), \
             patch.object(agent_effort, "codex_config_value", return_value=None), \
             patch.object(agent_effort.glob, "glob", return_value=[]), \
             patch("builtins.print") as output:
            for current_screen, expected in ((plan_dialog(), {"child": {"needs_input": True}}),
                                             (codex_screen("agent high"), {"child": {"mode": "exec"}})):
                reads.reset_mock()
                agent_effort.main()
                self.assertEqual(json.loads(output.call_args.args[0]), expected)
                screen_reads = [call for call in reads.call_args_list if call.args[0][:2] == ["hc", "read"]]
                self.assertEqual(len(screen_reads), 1)


# A stand-in for `hc connect`: answers by terminal name and notes each start in the file argv[1].
CONNECT = """
import json, sys, time
open(sys.argv[1], "a").write("start\\n")
for line in sys.stdin:
    q = json.loads(line)
    name = q["params"]["terminal"]
    if name == "ends":
        sys.exit()
    if name == "late":
        time.sleep(60)
    answer = ({"error": {"code": -32000, "message": "no terminal"}} if name == "gone" else
              {"error": {"code": -32601, "message": "unknown method"}} if name == "old" else
              {"result": {"text": f"{name} {q['params']['lines']}"} if q["method"] == "terminal.read" else {"title": name}})
    print(json.dumps({"jsonrpc": "2.0", "id": q["id"], **answer}), flush=True)
"""


class HcConnectionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.starts, script = Path(folder.name, "starts"), Path(folder.name, "connect.py")
        script.write_text(CONNECT)
        self.connection = agent_effort.HcConnection()
        self.connection.COMMAND = [sys.executable, str(script), str(self.starts)]
        self.addCleanup(self.connection.close)
        for name, value in (("hc", self.connection), ("sh", lambda args: json.dumps({"title": " ".join(args)}))):
            patcher = patch.object(agent_effort, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def started(self):
        return len(self.starts.read_text().split())

    def test_one_connection_answers_every_question(self):
        self.assertEqual(agent_effort.hc_get("a"), {"title": "a"})
        self.assertEqual(agent_effort.hc_read("b", 80), "b 80")
        self.assertEqual(agent_effort.hc_get("gone"), {})
        self.assertEqual(agent_effort.hc_read("gone", 0), "")
        self.assertEqual(agent_effort.hc_get("c"), {"title": "c"})
        self.assertEqual(self.started(), 1)

    def test_commands_when_the_connection_cannot_answer(self):
        for terminal in ("ends", "old"):
            with self.subTest(terminal=terminal):
                self.connection.usable = True
                self.assertEqual(agent_effort.hc_get(terminal), {"title": f"hc get {terminal}"})
                self.assertEqual(agent_effort.hc_get("a"), {"title": "hc get a"})
                self.assertIsNone(self.connection.process)
        self.assertEqual(json.loads(agent_effort.hc_read("a", 80)), {"title": "hc read a --lines 80"})
        self.connection.usable, self.connection.COMMAND = True, [str(self.starts) + "-missing"]
        self.assertEqual(agent_effort.hc_get("a"), {"title": "hc get a"})

    def test_commands_when_the_connection_never_answers(self):
        self.connection.TIMEOUT = 0.2
        self.assertEqual(agent_effort.hc_get("late"), {"title": "hc get late"})
        self.assertEqual(agent_effort.hc_get("a"), {"title": "hc get a"})

    def test_a_late_answer_costs_only_its_own_terminal(self):
        self.assertEqual(agent_effort.hc_read("a", 0), "a 0")
        self.connection.TIMEOUT = 0.2
        self.assertEqual(agent_effort.hc_read("late", 80), "")
        self.connection.TIMEOUT = 5
        self.assertEqual(agent_effort.hc_read("a", 0), "a 0")
        self.assertEqual(self.started(), 2)


class ProcessListTests(unittest.TestCase):
    def test_one_list_for_every_start_and_a_command_for_a_new_process(self):
        asked = []

        def ps(args):
            asked.append(args)
            return "    7 Thu Nov 12 21:45:21 2026    \n  812 Fri Nov 13 08:00:00 2026    \n" if "-A" in args else "Fri Nov 13 09:00:00 2026\n"

        with patch.object(agent_effort, "sh", ps), patch.dict(agent_effort._starts, clear=True), patch.dict(agent_effort._listed, clear=True):
            agent_effort.list_processes()
            starts = [agent_effort.proc_start(pid) for pid in (7, 812, 7)]
            self.assertEqual(starts[1] - starts[0], 10 * 3600 + 14 * 60 + 39)
            self.assertEqual(len(asked), 1)
            self.assertEqual(agent_effort.proc_start(900) - starts[1], 3600)
            self.assertEqual(len(asked), 2)

    def test_starts_are_read_in_any_locale(self):
        with patch.dict(os.environ, {"LC_ALL": "pt_BR.UTF-8"}), patch.dict(agent_effort._starts, clear=True), \
             patch.dict(agent_effort._listed, clear=True):
            self.assertIsNotNone(agent_effort.proc_start(os.getpid()))
            agent_effort._starts.clear()
            agent_effort.list_processes()
            with patch.object(agent_effort, "ps", side_effect=AssertionError("already listed")):
                self.assertIsNotNone(agent_effort.proc_start(os.getpid()))

    def test_live_records_of_ended_processes_go(self):
        for listed, kept in (("  7 Thu Nov 12 21:45:21 2026\n", ["7.json"]), ("", ["7.json", "8.json", "9.json.tmp"])):
            with self.subTest(listed=listed), tempfile.TemporaryDirectory() as data:
                live = Path(data, "live")
                live.mkdir()
                for name in ("7.json", "8.json", "9.json.tmp"):
                    (live / name).write_text("{}")
                with patch.object(agent_effort, "DATA", data), patch.object(agent_effort, "SEEN", f"{data}/seen.json"), \
                     patch.object(agent_effort, "HOME", data), patch.object(agent_effort, "sh", return_value=listed), \
                     patch.dict(agent_effort._listed, clear=True), patch.object(agent_effort.sys, "argv", ["agent-effort.py"]), \
                     patch("builtins.print"):
                    agent_effort.main()
                self.assertEqual(sorted(path.name for path in live.iterdir()), kept)


class AsksTests(unittest.TestCase):
    QUESTION = "❯ check\n⏺ 28 files are deleted. Restore them?\n❯ \n  ? for shortcuts"
    PLAN = ("❯ plan it\n Ready to code?\n Here is Claude's plan:\n 1. Edit the file\n Would you like to proceed?\n"
            " ❯ 1. Yes, and use auto mode\n   2. Yes, manually approve edits\n   3. Tell Claude what to change\n"
            " ctrl-g to edit in VS Code · enter to select · esc to cancel\n")
    PLAN_WORDS = "❯ check\n⏺ All 12 tests pass. Would you like to proceed?\n❯ \n  ? for shortcuts"
    CALLOUT = "❯ status\n⏺ ▎ 🟡 Plan waiting · `acme1-server-heron`\n❯ \n  ? for shortcuts"
    PLAIN = "❯ status\n⏺ All agents done; PRs open.\n❯ \n  ? for shortcuts"

    def test_done_turn_with_a_plan_prompt(self):
        self.assertTrue(agent_effort.asks("done", self.PLAN))
        self.assertTrue(agent_effort.asks("idle", self.PLAN))

    def test_question_in_reply_text_is_no_proposed_question(self):
        # QUESTIONS ONLY IN THE QUESTION TOOL: the badge shows what the Questions panel shows.
        for status in ("done", "idle"):
            for screen in (self.QUESTION, self.PLAN_WORDS):
                with self.subTest(status=status, screen=screen):
                    self.assertFalse(agent_effort.asks(status, screen))

    def test_done_turn_that_does_not_ask(self):
        for screen in (self.PLAIN, self.CALLOUT):
            for status in ("done", "idle"):
                with self.subTest(screen=screen, status=status):
                    self.assertFalse(agent_effort.asks(status, screen))

    def test_other_statuses(self):
        for status in ("working", "blocked", "error", None):
            with self.subTest(status=status):
                self.assertFalse(agent_effort.asks(status, self.QUESTION))

    def test_codex_done_question_in_main(self):
        screen = "› check\n• Read the logs: the job failed twice. Should I restart it?\n" + codex_screen("agent high")
        for status, expected in (({"state": "done"}, {"child": {"mode": "exec"}}),
                                 ({"state": "working"}, {"child": {"mode": "exec"}})):
            info = {"foreground": {"argv": ["codex"], "pid": 42, "cwd": "/workspace"}, "status": status}
            with self.subTest(status=status), \
                 patch.object(agent_effort.sys, "argv", ["agent-effort.py", "child"]), \
                 patch.object(agent_effort, "hc_get", return_value=info), \
                 patch.object(agent_effort, "sh", side_effect=lambda args: screen if args[:2] == ["hc", "read"] else ""), \
                 patch.object(agent_effort, "read_json", return_value={}), \
                 patch.object(agent_effort, "claude_sessions", return_value={}), \
                 patch.object(agent_effort, "codex_threads", return_value={}), \
                 patch.object(agent_effort, "codex_rollouts", return_value={}), \
                 patch.object(agent_effort, "codex_config_value", return_value=None), \
                 patch.object(agent_effort.glob, "glob", return_value=[]), \
                 patch("builtins.print") as output:
                agent_effort.main()
                self.assertEqual(json.loads(output.call_args.args[0]), expected)


class ModelBadgeTests(unittest.TestCase):
    def test_registered_families_and_unknown_ids(self):
        config = json.loads(Path(__file__).resolve().parents[1].joinpath("models.json").read_text())
        names = config["modelNames"]
        for family, name in names.items():
            model = f"provider-{family}-7-2[1m]"
            with self.subTest(family=family):
                self.assertEqual(agent_effort.model_fields(model, names), {"model": model, "model_name": name})
        self.assertEqual(agent_effort.model_fields("custom-model", names)["model_name"], "custom-model")
        self.assertEqual(agent_effort.model_fields("Custom-Model", names), {"model": "Custom-Model", "model_name": "custom-model"})
        self.assertEqual(agent_effort.model_fields(None, names), {})

    def test_claude_live_model_switch_without_effort(self):
        with patch.object(agent_effort, "live_record", return_value={"model": "new-model"}), \
             patch.object(agent_effort, "last_line") as transcript:
            self.assertEqual(agent_effort.claude_model(7, ["claude", "--model", "old-model"], "session"), "new-model")
            transcript.assert_not_called()

    def test_claude_stale_live_model_uses_transcript(self):
        with tempfile.TemporaryDirectory() as data, patch.object(agent_effort, "DATA", data), \
             patch.object(agent_effort, "proc_start", return_value=100), \
             patch.object(agent_effort, "last_line", return_value="session-model"):
            record = Path(data, "live/7.json")
            record.parent.mkdir()
            record.write_text(json.dumps({"model": "live-model"}))
            for file_time, model in ((99, "session-model"), (100, "live-model")):
                os.utime(record, (file_time, file_time))
                self.assertEqual(agent_effort.claude_model(7, ["claude", "--model", "old-model"], "session"), model)

    def test_rollout_model_without_effort_and_synthetic_claude_messages(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "rollout.jsonl")
            path.write_text(json.dumps({"type": "turn_context", "payload": {"model": "custom-model"}}) + "\n")
            self.assertEqual(agent_effort.last_line(path, agent_effort.rollout_info, b'"turn_context"'),
                             {"model": "custom-model", "effort": None})
        self.assertIsNone(agent_effort.transcript_model({"type": "assistant", "message": {"model": "<synthetic>"}}))

    def test_codex_config_model_id_and_effort(self):
        argv = ["codex", "-c", 'model="custom-model-2"', "-c", "model_reasoning_effort=high"]
        self.assertEqual(agent_effort.codex_config_value(argv, "model"), "custom-model-2")
        self.assertEqual(agent_effort.codex_config_value(argv, "model_reasoning_effort"), "high")

    def test_rollout_keeps_latest_model_and_effort_independently(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "rollout.jsonl")
            for payloads in (
                [{"model": "old", "effort": "xhigh"}, {"model": "new"}],
                [{"model": "new", "effort": "low"}, {"effort": "xhigh"}],
            ):
                with self.subTest(payloads=payloads):
                    path.write_text("".join(json.dumps({"type": "turn_context", "payload": p}) + "\n" for p in payloads))
                    self.assertEqual(agent_effort.rollout_context(path), {"model": "new", "effort": "xhigh"})

    def test_rollout_stops_when_database_already_provides_effort(self):
        with patch.object(agent_effort, "last_line") as reader:
            reader.side_effect = lambda path, collect, needle: self.assertEqual(
                collect({"type": "turn_context", "payload": {"model": "new"}}),
                {"model": "new", "effort": "high"})
            self.assertEqual(agent_effort.rollout_context("rollout", {"effort": "high"}),
                             {"model": "new", "effort": "high"})



class ParkedJobTests(unittest.TestCase):
    def run_parked(self, state, worker_start="Thu Nov 12 21:45:21 2026", live_start="Thu Nov 12 21:45:21 2026"):
        with tempfile.TemporaryDirectory() as home:
            sessions, job = Path(home, ".claude/sessions"), Path(home, ".claude/jobs/abc123")
            sessions.mkdir(parents=True)
            job.mkdir(parents=True)
            (sessions / "100.json").write_text(json.dumps({"pid": 100, "kind": "interactive", "parkedJobId": "abc123"}))
            (sessions / "200.json").write_text(json.dumps({"pid": 200, "kind": "bg", "jobId": "abc123", "procStart": worker_start}))
            (job / "state.json").write_text(json.dumps(state))
            started = agent_effort.datetime.strptime(live_start, "%a %b %d %H:%M:%S %Y").replace(tzinfo=agent_effort.timezone.utc).timestamp()
            with patch.object(agent_effort, "HOME", home), patch.object(agent_effort, "proc_start", lambda pid: started if pid == 200 else None):
                return agent_effort.parked_jobs([("t1", 100, ["claude"], "/w")], agent_effort.claude_sessions()).get("t1")

    def test_states(self):
        flags = ["--model", "claude-opus-5-5", "--effort", "high"]
        cases = [({"state": "working", "respawnFlags": flags}, "working"), ({"state": "working", "tempo": "blocked"}, "blocked"),
                 ({"state": "failed"}, "blocked"), ({"state": "done"}, "done"), ({"state": "stopped"}, "idle")]
        for state, status in cases:
            with self.subTest(state=state):
                self.assertEqual(self.run_parked(state)[0], status)
        self.assertEqual(self.run_parked(cases[0][0])[1], flags)

    def test_working_without_live_worker_is_idle(self):
        self.assertEqual(self.run_parked({"state": "working"}, live_start="Thu Nov 12 22:00:00 2026")[0], "idle")
        self.assertEqual(self.run_parked({"state": "blocked"}, live_start="Thu Nov 12 22:00:00 2026")[0], "blocked")

    def test_not_parked(self):
        self.assertIsNone(self.run_parked({}))

if __name__ == "__main__":
    unittest.main()
