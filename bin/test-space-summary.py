import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("space_summary", Path(__file__).with_name("space-summary.py"))
summary = importlib.util.module_from_spec(spec)
spec.loader.exec_module(summary)


class SummaryTests(unittest.TestCase):
    def generate(self, results):
        with patch.object(summary.subprocess, "run", side_effect=results) as run, patch.object(summary, "TOTAL_DEADLINE", 127), patch.object(summary.time, "monotonic", return_value=105):
            return summary.generate("synthetic terminal context"), run

    def codex_result(self, text="Added summary fallback."):
        return subprocess.CompletedProcess([], 0, json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": text}}), "")

    def test_success_does_not_call_fallback(self):
        text, run = self.generate([subprocess.CompletedProcess([], 0, "Summary.", "")])
        self.assertEqual(text, "Summary.")
        self.assertEqual(run.call_count, 1)

    def test_failures_use_configured_gpt_with_same_context(self):
        failures = [subprocess.CompletedProcess([], 1, "You've hit your 5-hour limit", ""),
                    subprocess.CompletedProcess([], 0, "", ""),
                    subprocess.TimeoutExpired("claude", 8), FileNotFoundError("claude")]
        for failure in failures:
            with self.subTest(failure=failure):
                text, run = self.generate([failure, self.codex_result()])
                self.assertEqual(text, "Added summary fallback.")
                first, second = run.call_args_list
                self.assertEqual(first.kwargs["input"], second.kwargs["input"])
                self.assertEqual(second.args[0][:2], ["codex", "exec"])
                config = summary.models.load()
                self.assertIn(config["cheapModel"]["model"], first.args[0])
                self.assertEqual(first.args[0][2:2 + len(summary.models.cheap_args())], summary.models.cheap_args())
                self.assertIn(config["cheapFallbackModel"]["model"], second.args[0])
                self.assertNotIn(config["p2Model"]["model"], second.args[0])
                self.assertIn("model_reasoning_effort=" + json.dumps(config["cheapFallbackModel"]["effort"]), second.args[0])
                self.assertIn("--ephemeral", second.args[0])
                self.assertIn("--ignore-user-config", second.args[0])
                self.assertLessEqual(first.kwargs["timeout"], 8)

    def test_fallback_uses_remaining_deadline(self):
        with patch.object(summary, "TOTAL_DEADLINE", 127), patch.object(summary.time, "monotonic", side_effect=[105, 125]), patch.object(summary.subprocess, "run", side_effect=[subprocess.CompletedProcess([], 1, "limit", ""), self.codex_result()]) as run:
            summary.generate("context")
            self.assertEqual(run.call_args.kwargs["timeout"], 1.5)

    def test_codex_without_final_message_is_not_cached_as_summary(self):
        with self.assertRaisesRegex(RuntimeError, "claude:.*codex:"):
            self.generate([subprocess.CompletedProcess([], 1, "limit", ""),
                           subprocess.CompletedProcess([], 0, '{"type":"thread.started"}', "")])

    def test_environment_keeps_auth_and_removes_session_markers(self):
        with patch.dict(os.environ, {"CLAUDECODE": "1", "CLAUDE_PID": "123", "PATH": "/bin", "ANTHROPIC_API_KEY": "test"}, clear=True):
            self.assertEqual(summary.clean_env(), {"PATH": "/bin", "ANTHROPIC_API_KEY": "test"})

    def test_context_commands_share_remaining_budget(self):
        with patch.object(summary, "CONTEXT_DEADLINE", 105), patch.object(summary.time, "monotonic", return_value=103), patch.object(summary.subprocess, "run") as run:
            run.return_value = subprocess.CompletedProcess([], 0, "context", "")
            self.assertEqual(summary.run(["hc", "ls"]), "context")
            self.assertEqual(run.call_args.kwargs["timeout"], 2)

    def test_expired_context_does_not_start_commands(self):
        with patch.object(summary, "CONTEXT_DEADLINE", 100), patch.object(summary.time, "monotonic", return_value=101), patch.object(summary.subprocess, "run") as run:
            self.assertEqual(summary.run(["git", "log"]), "")
            run.assert_not_called()

    def invoke(self, result=None, error=None, context=False):
        args = ["space-summary.py", "--terminal", "t1", *(["--context"] if context else [])]
        with patch.object(summary.sys, "argv", args), patch.object(summary, "hc_json", return_value={"address": "t1"}), patch.object(summary, "describe", return_value="useful context"), patch.object(summary.signal, "signal"), patch.object(summary.signal, "setitimer") as alarm, patch.object(summary.subprocess, "run", return_value=result, side_effect=error) as run, patch("sys.stdout", new_callable=io.StringIO) as output:
            summary.main()
            return output.getvalue(), run, alarm

    def test_generation_is_bounded_and_output_is_capped(self):
        result = subprocess.CompletedProcess([], 0, " ".join(["word"] * 50), "")
        output, run, alarm = self.invoke(result)
        self.assertLessEqual(len(output.split()), 30)
        self.assertLessEqual(run.call_args.kwargs["timeout"], 20)
        self.assertIn("useful context", run.call_args.kwargs["input"])
        alarm.assert_called_once_with(summary.signal.ITIMER_REAL, 27)

    def test_timeout_is_reported(self):
        with self.assertRaisesRegex(SystemExit, "exceeded its deadline"):
            self.invoke(error=subprocess.TimeoutExpired("claude", 20))

    def test_model_failure_is_reported(self):
        with self.assertRaisesRegex(SystemExit, "unavailable"):
            self.invoke(subprocess.CompletedProcess([], 1, "", "unavailable"))

    def test_context_mode_never_calls_model(self):
        output, run, _alarm = self.invoke(context=True)
        self.assertIn("useful context", output)
        run.assert_not_called()

    def test_sampling_is_bounded_and_keeps_session_ends(self):
        messages = [f"{i}:" + "x" * 490 for i in range(10000)]
        picked = summary.spread(messages, 4500)
        self.assertLessEqual(sum(map(len, picked)), 4500)
        self.assertEqual(picked[0], messages[0])
        self.assertEqual(picked[-1], messages[-1])

    # CARD NOW TEXT (--now)
    LISTED = [{"address": "orc", "state": "live", "status": "done", "where": "s / orc"},
              {"address": "a", "parent": "orc", "state": "live", "status": "working", "where": "s / [api] work"},
              {"address": "b", "parent": "a", "state": "live", "status": "working", "where": "s / helper"},
              {"address": "idle", "parent": "orc", "state": "live", "status": "done"},
              {"address": "ended", "parent": "orc", "state": "exited", "status": "working"},
              {"address": "other", "state": "live", "status": "working"}]

    def test_working_agents_are_the_terminals_and_an_orchestrators_descendants(self):
        def found(addresses, descendants):
            return [t["address"] for t in summary.working_agents(addresses, self.LISTED, descendants)]
        self.assertEqual(found(["orc"], True), ["a", "b"])
        self.assertEqual(found(["b"], True), ["b"])
        self.assertEqual(found(["idle"], True), [])
        self.assertEqual(found(["orc", "a", "ended", "gone"], False), ["a"])
        loop = [{"address": "x", "parent": "y", "state": "live", "status": "working"},
                {"address": "y", "parent": "x", "state": "live", "status": "working"}]
        self.assertEqual(len(summary.working_agents(["x"], loop, True)), 2)

    def turn(self, *entries):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder, "session.jsonl")
            path.write_text("\n".join(json.dumps(e) for e in entries))
            with patch.object(summary, "session_of", return_value=({}, str(path))):
                return summary.current_turn(1)

    def test_current_turn_keeps_its_last_steps_without_commands_or_results(self):
        def user(content, **more):
            return {"type": "user", "message": {"content": content}, **more}
        def tool(name, **given):
            return {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": name, "input": given}]}}
        prompt, steps = self.turn(
            user("Old request"), tool("Bash", command="old", description="Old step"),
            user('<hc from="x">Rules\nMode: PLAN (task brief)\nFix the login</hc>'),
            {"type": "assistant", "message": {"content": [{"type": "text", "text": "Reading the login code."}]}},
            tool("Bash", command="curl -H 'secret-value'", description="Call the login route"),
            user([{"type": "tool_result", "content": "secret-result"}]),
            tool("Bash", command="secret-command"),
            user("Base directory for this skill: /x"), user("Meta", isMeta=True), user("<task-notification>x</task-notification>"),
            tool("Read", file_path="/w/app/login.ts"), tool("Grep", pattern="session"))
        self.assertEqual(prompt, "Mode: PLAN (task brief)\nFix the login")
        self.assertEqual(steps, ["SAYS: Reading the login code.", "DOES: Bash: Call the login route", "DOES: Bash",
                                 "DOES: Read: login.ts", "DOES: Grep: session"])
        many = self.turn(user("Go"), *[tool("Bash", description=f"Step {i}") for i in range(50)])
        self.assertEqual((len(many[1]), many[1][-1]), (summary.NOW_STEPS, "DOES: Bash: Step 49"))

    def test_current_turn_starts_at_a_skill_command_and_an_image_prompt(self):
        def user(content):
            return {"type": "user", "message": {"content": content}}
        old = [user("Old request"), {"type": "assistant", "message": {"content": [{"type": "text", "text": "Done."}]}}]
        command = "<command-message>ship</command-message>\n<command-name>/ship</command-name>"
        self.assertEqual(self.turn(*old, user(command)), ("/ship", []))
        self.assertEqual(self.turn(*old, user(command + "\n<command-args>the login fix</command-args>")), ("/ship the login fix", []))
        self.assertEqual(self.turn(*old, user("[Image #1] fix this dialog")), ("[Image #1] fix this dialog", []))
        for inside in ("[Image: original 10x10]", "<command-name>/plan</command-name>\n<command-message>plan</command-message>"):
            self.assertEqual(self.turn(*old, user(inside)), ("Old request", ["SAYS: Done."]))

    def test_now_asks_no_model_about_agents_it_could_not_read(self):
        def hc(*args):
            return {"terminals": self.LISTED} if args[0] == "ls" else None
        with patch.object(summary, "hc_json", side_effect=hc), patch.object(summary, "run", return_value=""):
            with self.assertRaisesRegex(SystemExit, "could not read"):
                summary.now_context("# Terminal", ["orc"], True)

    def test_now_input_of_one_agent_stays_in_its_budget_and_keeps_the_newest_step(self):
        got = {"status": {"msg": "Running the tests"}, "foreground": {"argv": ["claude"], "pid": 1}}
        steps = [f"DOES: Bash: step {i} " + "x" * 90 for i in range(12)]
        with patch.object(summary, "hc_json", return_value=got), patch.object(summary, "current_turn", return_value=("Go", steps)):
            text = summary.describe_now(self.LISTED[1], 600)
        self.assertLessEqual(len(text), 600)
        self.assertTrue(text.startswith("## Agent in tab [api] work\nstatus message: Running the tests\nPROMPT OF THIS TURN: Go"))
        self.assertTrue(text.endswith(steps[-1]))
        with patch.object(summary, "hc_json", return_value={"foreground": {"argv": ["codex"], "pid": 2}}), patch.object(summary, "run", return_value="Working on it\n"):
            self.assertIn("SCREEN (end):\nWorking on it", summary.describe_now(self.LISTED[1], 600))

    def now(self, target, results=None, listed=LISTED):
        def hc(*args):
            return ({"terminals": listed} if listed is not None else None) if args[0] == "ls" else {"address": args[1]}
        space = {"name": "s", "tabs": [{"terminals": [{"terminal": "orc"}, {"terminal": "a"}]}]}
        with patch.object(summary.sys, "argv", ["space-summary.py", "--now", *target]), patch.object(summary, "hc_json", side_effect=hc), patch.object(summary, "find_space", return_value=space), patch.object(summary, "describe_now", side_effect=lambda agent, budget: f"does {agent['address']}"), patch.object(summary.signal, "signal"), patch.object(summary.signal, "setitimer"), patch.object(summary.subprocess, "run", side_effect=results) as run, patch("sys.stdout", new_callable=io.StringIO) as output:
            summary.main()
            return output.getvalue(), run

    def test_now_of_an_agent_and_overview_of_a_group(self):
        words = subprocess.CompletedProcess([], 0, " ".join(["word"] * 60), "")
        for target, agents, shape, most in [(["--terminal", "b"], ["b"], summary.NOW_ONE, 25),
                                            (["--terminal", "orc"], ["a", "b"], summary.NOW_GROUP, 40),
                                            (["--space", "s"], ["a"], summary.NOW_GROUP, 40)]:
            with self.subTest(target=target):
                output, run = self.now(target, [words])
                self.assertEqual(len(output.split()), most)
                sent = run.call_args
                self.assertEqual([a for a in ("a", "b", "orc", "other") if f"does {a}" in sent.kwargs["input"]], agents)
                self.assertIn(shape, sent.args[0][sent.args[0].index("--system-prompt") + 1])

    def test_now_prints_nothing_while_no_agent_works(self):
        output, run = self.now(["--terminal", "idle"])
        self.assertEqual(output, "")
        run.assert_not_called()

    def test_now_reports_an_unreadable_terminal_list(self):
        with self.assertRaisesRegex(SystemExit, "could not list"):
            self.now(["--terminal", "b"], listed=None)

    def test_now_falls_back_with_its_own_prompt(self):
        output, run = self.now(["--terminal", "b"], [subprocess.CompletedProcess([], 1, "", "limit"), self.codex_result("Fixing it.")])
        self.assertEqual(output.strip(), "Fixing it.")
        instructions = next(a for a in run.call_args.args[0] if a.startswith("developer_instructions="))
        self.assertIn(json.dumps(summary.NOW_ONE)[1:-1], instructions)


if __name__ == "__main__":
    unittest.main()
