import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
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


if __name__ == "__main__":
    unittest.main()
