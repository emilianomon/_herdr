import argparse
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("transfer", Path(__file__).with_name("transfer.py"))
T = importlib.util.module_from_spec(spec)
spec.loader.exec_module(T)
T.S.HC = T.S.HERDR_APP = "/nonexistent"


class TransferTests(unittest.TestCase):
    real_reset = staticmethod(T.reset_modes)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.history = self.root / "source.jsonl"
        self.history.write_bytes(b'{"type":"user","text":"finish task"}\n')
        self.events = []
        self.location = {"space_id": "sp1", "space": "_herdr", "tab_id": "tb1",
                         "tab": "[prj] same title", "pane": "p1"}
        self.src = {"address": "t1", "name": "source", "cwd": str(self.root), "state": "live",
                    "parent": "t0", "created_ms": 1, "keep": False,
                    "status": {"app": "claude-code", "state": "working"},
                    "foreground": {"pid": 123, "argv": ["claude"], "cwd": str(self.root)},
                    "labels": {"agent.harness": "claude", "herdr.pinned": "true"}}
        self.current = json.loads(json.dumps(self.src))
        self.records = [{"address": "t0", "state": "live"},
                        {"address": "t5", "parent": "t1", "agent": "claude-code", "state": "live"},
                        {"address": "t6", "parent": "t5", "agent": "codex", "state": "live"},
                        {"address": "t7", "parent": "t1", "agent": "zsh", "state": "live"}]
        (self.root / "templates").mkdir()
        for harness, command in (("claude", "herdr-claude --permission-mode plan"),
                                 ("codex", "herdr-codex --no-daemon --approve-for-me")):
            (self.root / "templates" / f"{harness}-worker.md").write_text(
                f"---\ncommand: {command}\n---\nYou are a worker agent.\n{harness} worker rules\n")
        (self.root / ".session/transfer").mkdir(parents=True)
        for name, value in (("OUT", self.root / ".session/transfer"),
                            ("HANDOFFS", self.root / ".session/handoffs"), ("BRIEFS", self.root / ".session/briefs")):
            self.mock(name, value)
        # INTEGRATION CONTRACT: the Orchestrator home is the test root; templates through the provider (template_text).
        p = patch.object(T.integration, "ORC_HOMES", (str(self.root),))
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(T.integration, "provider", return_value=(127, "", "none"))  # no live provider answers here
        p.start()
        self.addCleanup(p.stop)
        self.mock("template_text", side_effect=lambda h: (self.root / "templates" / f"{h}-worker.md").read_text()
                  if (self.root / "templates" / f"{h}-worker.md").exists() else None)
        self.mock("hc", side_effect=self.hc)
        self.mock("get", side_effect=lambda *args, **kwargs: self.current)
        self.mock("location_of", side_effect=lambda *args: dict(self.location))
        self.mock("source_history", return_value=("sid", self.history))
        self.mock("live_terminals", side_effect=lambda: self.records)
        self.mock("git", return_value="feature/task")
        self.mock("settle", side_effect=lambda *args: self.events.append(("settle", *args)))
        self.mock("verify_plan", side_effect=lambda *args: self.events.append(("plan", *args)))
        self.mock("send_brief", side_effect=lambda *args: self.events.append(("brief", *args)))
        self.mock("reset_modes", side_effect=lambda terminal, deadline: self.events.append(("reset", terminal["address"])))
        self.mock("has_children", return_value=False)
        self.clock = 0
        def advance(seconds):
            self.clock += seconds
        for obj, attr, kwargs in ((T.time, "sleep", {"side_effect": advance}),
                                  (T.time, "monotonic", {"side_effect": lambda: self.clock}), (T.os, "getpgid", {"side_effect": lambda pid: pid}),
                                  (T.os, "killpg", {"side_effect": self.signal})):
            p = patch.object(obj, attr, **kwargs)
            p.start()
            self.addCleanup(p.stop)

    def mock(self, name, value=None, **kwargs):
        p = patch.object(T, name, value) if value is not None else patch.object(T, name, **kwargs)
        result = p.start()
        self.addCleanup(p.stop)
        return result

    def signal(self, pid, sig):
        self.assertEqual(pid, 123)
        self.assertEqual(sig, T.signal.SIGKILL)
        self.events.append(("signal", pid))
        self.current["foreground"] = {"pid": 124, "argv": ["/bin/zsh", "-l"]}
        self.current["status"] = None
        with self.history.open("ab") as stream:
            stream.write(b'{"type":"last_record"}\n')

    def hc(self, *args, **kwargs):
        self.events.append(args)
        self.assertNotIn(args[0], ("run", "kill", "rm"))
        self.assertEqual(args[1], "t1")
        if args[0] == "keep":
            self.current["keep"] = True
        elif args[0] == "label":
            self.current["labels"]["agent.harness"] = args[2].split("=", 1)[1]
        elif args[0] == "send":
            self.assertEqual(self.current["foreground"]["argv"][0], "/bin/zsh")
            harness = "codex" if "herdr-codex" in args[2] else "claude"
            self.current["foreground"] = {"pid": 125, "argv": [harness]}
            self.current["status"] = {"app": harness, "state": "idle"}
        return subprocess.CompletedProcess(args, 0, "{}", "")

    def run_transfer(self, to=None, extra=None, dry=False):
        args = argparse.Namespace(to=to, handoff=extra, dry_run=dry)
        run = T.Run("source", "t1", dry)
        with contextlib.redirect_stdout(io.StringIO()):
            T.transfer(args, self.src, run)
        return run

    def test_both_directions_keep_terminal_pane_name_parent_and_children(self):
        for source, target in (("claude", "codex"), ("codex", "claude")):
            with self.subTest(source=source):
                self.src["foreground"]["argv"] = [source]
                self.src["labels"]["agent.harness"] = source
                self.src["status"]["app"] = source
                self.current = json.loads(json.dumps(self.src))
                self.events = []
                run = self.run_transfer(target)
                self.assertEqual(Path(run.data["history"]).read_bytes(), self.history.read_bytes())
                for key in ("address", "name", "parent", "created_ms"):
                    self.assertEqual(self.current[key], self.src[key])
                self.assertEqual(run.data["new_address"], "t1")
                self.assertEqual(run.data["pane"], "p1")
                self.assertEqual(run.data["step"], "done")
                self.assertEqual(self.current["labels"], {"agent.harness": target, "herdr.pinned": "true"})
                facts = json.loads(Path(run.data["handoff"]).read_text())
                self.assertEqual({c["address"] for c in facts["children"]}, {"t5", "t6", "t7"})
                actions = [e[0] for e in self.events]
                self.assertLess(actions.index("signal"), actions.index("send"))
                self.assertLess(actions.index("plan"), actions.index("brief"))
                self.assertEqual([e[1] for e in self.events if e[0] == "brief"], ["t1"])

    def test_default_target_is_the_next_harness(self):
        self.assertEqual([T.default_target(h) for h in ("claude", "codex")], ["codex", "claude"])
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()), \
                patch("sys.argv", ["transfer.py", "--terminal", "t1", "--to", "grok"]):
            T.main()

    def finish_record(self, **changes):
        prompt = self.root / "prompt.txt"
        prompt.write_text("plan the rest\n")
        record = {"address": "t1", "step": "failed", "failed_step": "plan", "to": "codex", "prompt": str(prompt),
                  "started": 5, **self.location, **changes}
        (self.root / ".session/transfer/t1.json").write_text(json.dumps(record))

    def run_finish(self):
        run = T.Run("source", "t1", False)
        with contextlib.redirect_stdout(io.StringIO()):
            T.finish(argparse.Namespace(dry_run=False), self.current, run, T.finish_record(self.current))
        return run

    def test_finish_through_main_keeps_its_record_until_it_reads_it(self):
        self.finish_record()
        self.current["foreground"] = {"pid": 125, "argv": ["codex"]}
        with patch("sys.argv", ["transfer.py", "--terminal", "t1", "--finish"]), contextlib.redirect_stdout(io.StringIO()):
            T.main()
        record = json.loads((self.root / ".session/transfer/t1.json").read_text())
        self.assertEqual((record["step"], record["to"]), ("done", "codex"))
        self.assertEqual([e[2] for e in self.events if e[0] == "brief"], ["plan the rest"])

    def test_refused_finish_keeps_the_saved_failure_and_names_the_reason(self):
        self.finish_record()
        self.current["foreground"] = {"pid": 125, "argv": ["claude"]}
        before = (self.root / ".session/transfer/t1.json").read_text()
        with patch("sys.argv", ["transfer.py", "--terminal", "t1", "--finish"]), self.assertRaises(SystemExit):
            T.main()
        after = json.loads((self.root / ".session/transfer/t1.json").read_text())
        old = json.loads(before)
        kept = lambda record: {k: v for k, v in record.items() if k not in ("started", "updated", "message", "failure_message")}
        self.assertEqual(kept(after), kept(old), "step, failed step and recovery fields stay")
        self.assertRegex(after["message"], r"^Retry refused: t1 does not run Codex")
        with patch("sys.argv", ["transfer.py", "--terminal", "t1", "--finish"]), self.assertRaises(SystemExit):
            T.main()
        again = json.loads((self.root / ".session/transfer/t1.json").read_text())
        self.assertEqual(again["message"].count("Retry refused"), 1, "a second refusal does not nest the first")
        self.assertGreater(after["started"], old["started"], "newer than the click, so the pane header shows it")

    def test_finish_sends_the_saved_prompt_to_the_started_target(self):
        self.finish_record()
        self.current["foreground"] = {"pid": 125, "argv": ["codex"]}
        run = self.run_finish()
        self.assertEqual(run.data["step"], "done")
        self.assertEqual([e[0] for e in self.events if e[0] in ("plan", "brief")], ["plan", "brief"])
        self.assertEqual([e[2] for e in self.events if e[0] == "brief"], ["plan the rest"])

    def test_finish_refuses_other_harnesses_and_other_failures(self):
        self.current["foreground"] = {"pid": 125, "argv": ["codex"]}
        for record, message in (({"failed_step": "preflight"}, "no handoff to finish"), ({"to": "claude"}, "does not run Claude"),
                                ({"step": "done"}, "no handoff to finish")):
            with self.subTest(record=record):
                self.finish_record(**record)
                with self.assertRaisesRegex(T.Fail, message):
                    self.run_finish()

    def test_modes_are_reset_before_the_start_line(self):
        self.run_transfer("codex")
        kinds = [e[0] for e in self.events]
        self.assertIn("reset", kinds)
        self.assertLess(kinds.index("signal"), kinds.index("reset"))
        self.assertLess(kinds.index("reset"), kinds.index("send"))
        self.assertEqual(kinds[kinds.index("send") - 1], "reset", "the last reset comes right before the start line")

    def test_reset_writes_mode_off_sequences_to_the_tty_then_clears_the_line(self):
        reset, writes = type(self).real_reset, []
        terminal = {"address": "t1", "foreground": {"pid": 124, "argv": ["/bin/zsh", "-l"]}}
        T.get.side_effect = lambda *args, **kwargs: terminal
        with patch.object(T.S, "sh", return_value=(0, "ttys016\n", "")), \
                patch.object(T.os, "open", return_value=7) as opened, \
                patch.object(T.os, "write", side_effect=lambda fd, data: writes.append(data)), \
                patch.object(T.os, "close"):
            reset(terminal)
        self.assertEqual(opened.call_args[0][0], "/dev/ttys016")
        self.assertIn(b"\x1b[?1003l", writes[0])
        self.assertIn(b"\x1b[?1006l", writes[0])
        self.assertNotIn(b"?2004l", writes[0], "bracketed paste belongs to the shell")
        self.assertEqual(self.events[-1], ("keys", "t1", "ctrl+u"))
        with patch.object(T.S, "sh", return_value=(0, "??\n", "")), self.assertRaisesRegex(T.Fail, "no tty"):
            reset(terminal)

    def cli(self, *args):
        with patch("sys.argv", ["transfer.py", "--terminal", "t1", *args]), contextlib.redirect_stdout(io.StringIO()):
            T.main()
        return json.loads((T.OUT / "t1.json").read_text())

    def test_each_project_waits_before_shell_input(self):
        for hook, hook_time in ((False, 0), (True, 16)):
            with self.subTest(hook=hook):
                if hook:
                    (self.root / ".shell-hook").mkdir()
                self.current = json.loads(json.dumps(self.src))
                self.clock = 0
                inputs = []
                T.reset_modes.side_effect = lambda term, deadline: inputs.append(self.clock)
                T.has_children.side_effect = lambda pid, timeout: self.clock < hook_time
                self.run_transfer("codex")
                self.assertEqual(inputs, [max(10, hook_time)])

    def test_busy_shell_timeout_then_retry_uses_one_bundle_and_terminal(self):
        T.has_children.return_value = True
        with self.assertRaisesRegex(SystemExit, "foreground: zsh"):
            self.cli("--to", "codex")
        self.assertEqual(self.clock, 120)
        T.reset_modes.assert_not_called()
        saved = json.loads((T.OUT / "t1.json").read_text())
        log = Path(saved["attempt_log"])
        first = log.read_text()
        self.assertIn("[failed]", first)
        with self.assertRaisesRegex(SystemExit, "use --retry"):
            self.cli("--to", "codex")
        with self.assertRaisesRegex(SystemExit, "foreground: zsh"):
            self.cli("--retry")
        self.assertTrue(log.read_text().startswith(first))
        T.has_children.return_value = False
        done = self.cli("--retry")
        self.assertEqual(done["handoff"], saved["handoff"])
        self.assertEqual(done["step"], "done")
        self.assertIn(str(log), T.send_brief.call_args.args[1])
        self.assertNotIn("Read the full raw session", log.read_text())
        self.assertEqual(len(list(T.HANDOFFS.iterdir())), 1)
        self.assertEqual([e[0] for e in self.events].count("signal"), 1)

    def test_retry_upgrades_a_legacy_bundle_with_the_original_failure(self):
        T.verify_plan.side_effect = T.Fail("plan unavailable")
        with self.assertRaisesRegex(SystemExit, "plan unavailable"):
            self.cli("--to", "codex")
        path = T.OUT / "t1.json"
        saved = json.loads(path.read_text())
        log = Path(saved.pop("attempt_log"))
        log.unlink()
        prompt = Path(saved["prompt"])
        prompt.write_text("legacy continuation")
        path.write_text(json.dumps(saved))
        T.verify_plan.side_effect = None
        T.settle.reset_mock()
        done = self.cli("--finish")
        self.assertEqual(done["step"], "done")
        T.settle.assert_not_called()
        self.assertIn("prior failure: plan unavailable", log.read_text())
        self.assertIn(str(log), T.send_brief.call_args.args[1])

    def test_delayed_shell_gets_its_own_grace_period(self):
        self.signal(123, T.signal.SIGKILL)
        shell = dict(self.current)
        def foreground(*args, **kwargs):
            if self.clock < 12:
                return {**shell, "foreground": {"pid": 300, "argv": ["curl"]}}
            return self.current
        T.get.side_effect = foreground
        inputs = []
        T.reset_modes.side_effect = lambda term, deadline: inputs.append(self.clock)
        run = T.Run("source", "t1", False)
        T.start_harness(self.src, ["herdr-codex"], "codex", self.location, run=run)
        self.assertEqual(inputs, [22])

    def test_initial_prompt_contains_attempt_log(self):
        run = self.run_transfer("codex")
        self.assertIn(run.data["attempt_log"], Path(run.data["prompt"]).read_text())
        self.assertIn(run.data["attempt_log"], T.send_brief.call_args.args[1])

    def test_retry_after_label_failure_reuses_and_labels_the_target(self):
        def fail_label(*args, **kwargs):
            if args[0] == "label":
                raise T.Fail("label unavailable")
            return self.hc(*args, **kwargs)
        T.hc.side_effect = fail_label
        with self.assertRaisesRegex(SystemExit, "label unavailable"):
            self.cli("--to", "codex")
        T.hc.side_effect = self.hc
        done = self.cli("--retry")
        self.assertEqual(done["step"], "done")
        self.assertEqual(self.current["labels"]["agent.harness"], "codex")
        self.assertEqual([e[0] for e in self.events].count("signal"), 1)

    def test_preflight_allows_a_corrected_context_file(self):
        with self.assertRaisesRegex(SystemExit, "missing or empty"):
            self.cli("--to", "codex", "--handoff", str(self.root / "typo"))
        context = self.root / "notes"
        context.write_text("session extras")
        done = self.cli("--to", "codex", "--handoff", str(context))
        self.assertEqual(Path(done["handoff"]).with_name("extra-context.txt").read_text(), "session extras")

    def test_stale_resend_confirmation_cannot_change_saved_handoff(self):
        T.send_brief.side_effect = T.Fail("delivery uncertain")
        with self.assertRaisesRegex(SystemExit, "uncertain"):
            self.cli("--to", "codex")
        path = T.OUT / "t1.json"
        original = path.read_bytes()
        with self.assertRaisesRegex(SystemExit, "record changed"):
            self.cli("--retry", "--resend", "--if-updated", "0")
        T.send_brief.assert_called_once()
        self.assertEqual(original, path.read_bytes())

    def test_uncertain_delivery_needs_explicit_resend_in_running_target(self):
        T.send_brief.side_effect = T.Fail("delivery uncertain")
        with self.assertRaisesRegex(SystemExit, "uncertain"):
            self.cli("--to", "codex")
        before = self.clock
        with self.assertRaisesRegex(SystemExit, "--resend"):
            self.cli("--retry")
        T.send_brief.assert_called_once()
        T.send_brief.side_effect = None
        done = self.cli("--retry", "--resend")
        self.assertEqual(self.clock, before)
        self.assertEqual(done["delivery"], "confirmed")
        self.assertEqual(T.send_brief.call_count, 2)
        self.assertEqual([e[0] for e in self.events].count("signal"), 1)

    def test_capture_retry_checks_source_before_recapturing(self):
        with patch.object(T, "copy_history", side_effect=OSError("disk full")), self.assertRaisesRegex(SystemExit, "disk full"):
            self.cli("--to", "codex")
        self.events.clear()
        self.current["foreground"]["pid"] = 456
        with self.assertRaisesRegex(SystemExit, "source process changed"):
            self.cli("--retry")
        self.assertEqual(self.events, [])
        self.current["foreground"]["pid"] = 123
        self.assertEqual(self.cli("--retry")["step"], "done")
        self.assertEqual(len(list(T.HANDOFFS.iterdir())), 1)

    def test_retry_keeps_fresh_worker_idle_and_updates_brief(self):
        self.fresh_worker()
        T.has_children.return_value = True
        with self.assertRaises(SystemExit):
            self.cli("--to", "claude")
        T.has_children.return_value = False
        self.assertEqual(self.cli("--retry")["step"], "done")
        T.send_brief.assert_not_called()
        self.assertIn("claude worker rules", (T.BRIEFS / "source.md").read_text())

    def test_start_line_is_typed_again_when_it_left_the_idle_shell(self):
        original, sends = self.hc, []
        def junk_first(*args, **kwargs):
            if args[0] == "send":
                sends.append(args[2])
                if len(sends) == 1:
                    self.events.append(args)
                    return T.subprocess.CompletedProcess(args, 0, "{}", "")
            return original(*args, **kwargs)
        T.hc.side_effect = junk_first
        self.run_transfer("codex")
        self.assertEqual(len(sends), 2)
        self.assertEqual(self.current["labels"]["agent.harness"], "codex")
        self.assertEqual([e[0] for e in self.events].count("reset"), 2)

    def test_a_shell_still_running_a_cd_hook_is_not_retyped(self):
        original, sends = self.hc, []
        def slow_hook(*args, **kwargs):
            if args[0] == "send":
                sends.append(args[2])
                return T.subprocess.CompletedProcess(args, 0, "{}", "")
            return original(*args, **kwargs)
        T.hc.side_effect = slow_hook
        T.has_children.side_effect = lambda pid, timeout: bool(sends)
        with self.assertRaisesRegex(T.Fail, "did not start"):
            self.run_transfer("codex")
        self.assertEqual(len(sends), 1)

    def test_start_line_attempts_are_bounded(self):
        original, sends = self.hc, []
        def never_starts(*args, **kwargs):
            if args[0] == "send":
                sends.append(args[2])
                return T.subprocess.CompletedProcess(args, 0, "{}", "")
            return original(*args, **kwargs)
        T.hc.side_effect = never_starts
        with self.assertRaisesRegex(T.Fail, "did not start"):
            self.run_transfer("codex")
        self.assertEqual(len(sends), 3)

    def test_shell_left_by_a_failed_start_is_not_a_source(self):
        self.current["foreground"] = {"pid": 124, "argv": ["/bin/zsh", "-l"]}
        self.current["status"] = None
        with self.assertRaisesRegex(T.Fail, "--retry"):
            T.transfer(argparse.Namespace(to="claude", handoff=None, dry_run=False), self.current, T.Run("s", "t1", False))
        self.assertFalse(any(e[0] in ("signal", "send", "keep") for e in self.events))

    def test_finish_from_the_shell_of_a_failed_start_starts_the_target(self):
        self.finish_record(failed_step="start", to="claude")
        self.src["foreground"] = self.current["foreground"] = {"pid": 124, "argv": ["/bin/zsh", "-l"]}
        self.src["status"] = self.current["status"] = None
        self.src["labels"]["agent.harness"] = self.current["labels"]["agent.harness"] = "codex"
        run = self.run_finish()
        self.assertEqual(run.data["step"], "done")
        kinds = [e[0] for e in self.events]
        self.assertEqual([k for k in kinds if k in ("reset", "send", "label", "plan", "brief")],
                         ["reset", "send", "label", "plan", "brief"])
        self.assertIn("herdr-claude", next(e[2] for e in self.events if e[0] == "send"))
        self.assertNotIn("signal", kinds, "finish never stops a process")
        self.assertEqual(self.current["labels"]["agent.harness"], "claude")

    def test_finish_from_a_shell_needs_a_start_failure(self):
        self.src["foreground"] = self.current["foreground"] = {"pid": 124, "argv": ["/bin/zsh", "-l"]}
        for record in ({"failed_step": "plan", "to": "claude"}, {"failed_step": "continue", "to": "claude"}):
            with self.subTest(record=record):
                self.finish_record(**record)
                with self.assertRaisesRegex(T.Fail, "does not run Claude"):
                    self.run_finish()
        self.current["foreground"] = {"pid": 124, "argv": ["/bin/zsh", "-lic", "sleep 9"]}
        self.finish_record(failed_step="start", to="claude")
        with self.assertRaisesRegex(T.Fail, "does not run Claude"):
            self.run_finish()

    def test_busy_and_blocked_sources_are_allowed(self):
        for status in ("working", "blocked", "idle", "done", "error"):
            self.current = json.loads(json.dumps(self.src))
            self.current["status"]["state"] = status
            self.assertEqual(self.run_transfer().data["step"], "done")

    def test_missing_history_and_failed_capture_do_not_stop_source(self):
        T.source_history.side_effect = T.Fail("missing history")
        with self.assertRaisesRegex(T.Fail, "missing history"):
            self.run_transfer()
        self.assertEqual(self.events, [])
        T.source_history.side_effect = None
        with patch.object(T, "copy_history", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.run_transfer()
        self.assertEqual(self.events, [])

    def test_extra_context_keeps_raw_capture(self):
        extra = self.root / "notes.md"
        extra.write_text("pending question")
        run = self.run_transfer(extra=str(extra))
        facts = json.loads(Path(run.data["handoff"]).read_text())
        self.assertEqual(Path(facts["extra_context"]).read_text(), "pending question")
        self.assertTrue(Path(run.data["history"]).exists())

    def test_dry_run_does_not_write_or_touch_terminals(self):
        shutil.rmtree(self.root / ".session")
        self.run_transfer(dry=True)
        self.assertFalse((self.root / ".session").exists())
        self.assertEqual(self.events, [])

    def test_changed_source_process_or_session_is_not_signalled(self):
        for change in ("pid", "session", "keep"):
            with self.subTest(change=change):
                self.current = json.loads(json.dumps(self.src))
                self.events = []
                if change == "pid":
                    self.current["foreground"]["pid"] = 999
                elif change == "session":
                    T.source_history.side_effect = [("sid", self.history), ("other", self.history)]
                else:
                    T.hc.side_effect = lambda *args, **kwargs: None
                with self.assertRaisesRegex(T.Fail, "changed before shutdown"):
                    self.run_transfer()
                self.assertFalse(any(e[0] == "signal" for e in self.events))
                T.source_history.side_effect = None
                T.hc.side_effect = self.hc

    def test_changed_pane_or_parent_stops_before_signal(self):
        for key in ("pane", "tab_id", "tab"):
            T.location_of.side_effect = [dict(self.location), {**self.location, key: "changed"}]
            with self.assertRaisesRegex(T.Fail, "changed pane or tab"):
                self.run_transfer()
        T.location_of.side_effect = lambda *args: dict(self.location)
        self.current["parent"] = "t8"
        with self.assertRaisesRegex(T.Fail, "parent changed"):
            self.run_transfer()
        self.assertFalse(any(e[0] == "signal" for e in self.events))

    def test_nonleader_process_is_never_signalled(self):
        with patch.object(T.os, "getpgid", return_value=999):
            with self.assertRaisesRegex(T.Fail, "not its group leader"):
                self.run_transfer()
        self.assertFalse(any(e[0] == "signal" for e in self.events))

    def test_missing_foreground_is_not_a_recovered_shell(self):
        with patch.object(T.os, "killpg", side_effect=lambda *args: self.current.update(foreground=None)):
            with self.assertRaisesRegex(T.Fail, "shell recovery failed"):
                self.run_transfer()
        self.assertFalse(any(e[0] == "send" for e in self.events))

    def test_recovery_failure_never_creates_replacement(self):
        with patch.object(T.os, "killpg", side_effect=lambda *args: self.current.update(state="finished")):
            with self.assertRaisesRegex(T.Fail, "shell recovery failed"):
                self.run_transfer()
        self.assertFalse(any(e[0] in ("run", "send", "rm", "kill") for e in self.events))

    def test_failed_start_keeps_same_terminal_and_history(self):
        original = self.hc
        def fail_start(*args, **kwargs):
            if args[0] == "send":
                raise T.Fail("delivery unknown")
            return original(*args, **kwargs)
        T.hc.side_effect = fail_start
        with self.assertRaisesRegex(T.Fail, "delivery unknown"):
            self.run_transfer()
        self.assertEqual(self.current["state"], "live")
        self.assertEqual(self.current["address"], "t1")
        self.assertTrue(list((self.root / ".session/handoffs").glob("*/history.jsonl")))
        T.send_brief.assert_not_called()

    def test_plan_failure_does_not_deliver_prompt(self):
        T.verify_plan.side_effect = T.Fail("plan unavailable")
        with self.assertRaisesRegex(T.Fail, "plan unavailable"):
            self.run_transfer()
        T.send_brief.assert_not_called()

    def test_child_link_change_prevents_success(self):
        T.settle.side_effect = lambda *args: self.records[1].update(parent="t9")
        original = T.child_links
        with patch.object(T, "child_links", side_effect=lambda a: json.loads(json.dumps(original(a)))):
            with self.assertRaisesRegex(T.Fail, "changed parent"):
                self.run_transfer()
        T.send_brief.assert_not_called()

    def test_shell_launch_quotes_folder_and_keeps_worker_rules(self):
        self.src["cwd"] = str(self.root / "repo-1 $(touch bad); 'quoted'")
        self.mock("clone_of", return_value=("task", {"repo": "repo", "path": self.src["cwd"]}))
        self.mock("worker_brief_of", return_value="Task brief with branch issue and local API")
        run = self.run_transfer()
        line = next(e[2] for e in self.events if e[0] == "send")
        self.assertEqual(T.shlex.split(line)[:6], [":", ";", "cd", "--", self.src["cwd"], "&&"])
        prompt = Path(run.data["prompt"]).read_text()
        self.assertIn("codex worker rules", prompt)
        self.assertIn("Task brief with branch issue and local API", prompt)
        self.assertIn("hc send t0", prompt)

    def test_worker_with_missing_parent_does_not_choose_another(self):
        self.src["cwd"] = str(self.root / "repo-1")
        self.src["parent"] = "gone"
        self.mock("clone_of", return_value=("task", {"repo": "repo"}))
        with self.assertRaisesRegex(T.Fail, "no live original parent"):
            self.run_transfer()
        self.assertEqual(self.events, [])

    def fresh_worker(self, rules="You are a worker agent.\nolder codex worker rules\n"):
        self.src["cwd"] = str(self.root / "repo-3")
        self.src["foreground"]["argv"] = ["codex"]
        self.src["labels"]["agent.harness"] = "codex"
        self.src["status"] = {"app": "codex", "state": "idle"}
        self.current = json.loads(json.dumps(self.src))
        self.mock("clone_of", return_value=("task", {"repo": "repo"}))
        T.BRIEFS.mkdir(parents=True)
        self.task = f"Mode: PLAN (task brief). Plan first; the work starts once the plan is approved.\nTask: focus music api\nFolder: {self.src['cwd']}. Orchestrator: t0.\n"
        (T.BRIEFS / "source.md").write_text(rules + self.task)
        T.source_history.return_value = (None, None)

    def test_fresh_idle_worker_starts_target_in_plan_mode_without_prompt(self):
        self.fresh_worker()
        with patch.object(T, "worker_brief_of", side_effect=AssertionError("no worker brief on a fresh start")):
            run = self.run_transfer("claude")
        self.assertEqual(run.data["step"], "done")
        self.assertTrue(run.data["fresh"])
        self.assertIn("started fresh", run.data["message"])
        self.assertTrue(any(e[0] == "signal" for e in self.events))
        self.assertIn(("plan", "t1", "claude"), self.events)
        T.send_brief.assert_not_called()
        self.assertNotIn("prompt", run.data)
        self.assertEqual((T.BRIEFS / "source.md").read_text(), "You are a worker agent.\nclaude worker rules\n" + self.task)
        self.assertEqual(self.current["labels"]["agent.harness"], "claude")
        self.assertTrue(json.loads(Path(run.data["handoff"]).read_text())["fresh"])

    def test_fresh_leaves_other_briefs_of_that_name_with_a_warning(self):
        for case in ("not a spawn brief", "other folder"):
            with self.subTest(case=case):
                shutil.rmtree(T.BRIEFS, ignore_errors=True)
                self.fresh_worker()
                path = T.BRIEFS / "source.md"
                if case == "not a spawn brief":
                    path.write_text("Mode: PLAN. A brief the Orchestrator kept\n")
                else:
                    path.write_text(path.read_text().replace("repo-3", "repo-2"))
                before = path.read_text()
                self.events = []
                run = self.run_transfer("claude")
                self.assertEqual(run.data["step"], "done")
                self.assertEqual(path.read_text(), before)
                self.assertIn("not this terminal's idle brief", run.data["message"])

    def test_fresh_busy_source_is_refused(self):
        self.fresh_worker()
        self.src["status"]["state"] = "working"
        with self.assertRaisesRegex(T.Fail, "no saved session yet and is working"):
            self.run_transfer("claude")
        self.assertEqual(self.events, [])

    def test_fresh_extra_context_is_kept_with_a_warning(self):
        self.fresh_worker()
        extra = self.root / "notes.md"
        extra.write_text("pending question")
        run = self.run_transfer("claude", extra=str(extra))
        facts = json.loads(Path(run.data["handoff"]).read_text())
        self.assertEqual(Path(facts["extra_context"]).read_text(), "pending question")
        self.assertIn("no prompt is sent", run.data["message"])

    def test_fresh_source_that_starts_a_session_is_not_signalled(self):
        self.fresh_worker()
        T.source_history.side_effect = [(None, None), ("sid", self.history)]
        with self.assertRaisesRegex(T.Fail, "changed before shutdown"):
            self.run_transfer("claude")
        self.assertFalse(any(e[0] == "signal" for e in self.events))
        self.assertIn("older codex worker rules", (T.BRIEFS / "source.md").read_text())

    def test_fresh_dry_run_does_not_write_or_touch_terminals(self):
        self.fresh_worker()
        self.run_transfer("claude", dry=True)
        self.assertFalse((self.root / ".session/handoffs").exists())
        self.assertEqual(self.events, [])
        self.assertIn("older codex worker rules", (T.BRIEFS / "source.md").read_text())

    def test_fresh_orchestrator_has_no_brief_file(self):
        self.src["status"]["state"] = "idle"
        self.current = json.loads(json.dumps(self.src))
        T.source_history.return_value = (None, None)
        run = self.run_transfer("codex")
        self.assertIn("no prompt sent", run.data["message"])
        T.send_brief.assert_not_called()

    def test_fresh_record_cannot_be_finished(self):
        (T.OUT / "t1.json").write_text(json.dumps({"step": "failed", "failed_step": "plan", "to": "claude", "fresh": True}))
        with self.assertRaisesRegex(T.Fail, "fresh handoff"):
            T.finish_record(self.src)

    def test_fresh_start_failure_is_finished_from_the_shell_without_a_prompt(self):
        (T.OUT / "t1.json").write_text(json.dumps({"step": "failed", "failed_step": "start", "to": "codex",
                                                   "fresh": True, **self.location}))
        self.current["foreground"] = {"pid": 124, "argv": ["/bin/zsh", "-l"]}
        self.current["status"] = None
        run = self.run_finish()
        self.assertEqual(run.data["step"], "done")
        self.assertIn("no prompt sent", run.data["message"])
        self.assertTrue(run.data["fresh"])
        kinds = [e[0] for e in self.events]
        self.assertIn("send", kinds)
        self.assertIn("plan", kinds)
        self.assertNotIn("brief", kinds)


    def replacement(self, old, new, started=10):
        bundle = T.HANDOFFS / old
        bundle.mkdir(parents=True, exist_ok=True)
        metadata = {"source": {"address": old, "cwd": str(self.root), "created_ms": 1},
                    "captured_at": started + 0.1, "children": [dict(self.src)],
                    "tab_id": "tb1", "space_id": "sp1"}
        path = bundle / "metadata.json"
        path.write_text(json.dumps(metadata))
        record = {"address": old, "new_address": new, "step": "done", "mode": "orchestrator",
                  "handoff": str(path), "started": started, "updated": started + 2,
                  "tab_id": "tb1", "space_id": "sp1"}
        (T.OUT / f"{old}.json").write_text(json.dumps(record))
        return record, metadata, path

    def orphan(self):
        self.src["cwd"] = str(self.root / "repo-1")
        self.current = json.loads(json.dumps(self.src))
        self.records = [r for r in self.records if r["address"] != "t0"]
        self.successor = {"address": "t3", "state": "live", "created_ms": 11000,
                          "cwd": str(self.root), "foreground": {"pid": 333, "argv": ["codex"]}}
        T.get.side_effect = lambda term, **kwargs: self.current if term == "t1" else (
            self.successor if term == "t3" else None)
        self.mock("clone_of", return_value=("task", {"repo": "repo"}))
        self.mock("worker_brief_of", return_value="Task brief")
        return self.replacement("t0", "t3")

    def test_recorded_successor_restores_reports_without_reparenting(self):
        self.orphan()
        run = self.run_transfer()
        self.assertEqual(run.data["report"], "t3")
        self.assertEqual(self.current["parent"], "t0")
        self.assertEqual(run.data["original_parent"], "t0")
        facts = json.loads(Path(run.data["handoff"]).read_text())
        self.assertEqual(facts["parent_resolution"]["evidence"][0]["source"], "t0")
        self.assertIn("hc send t3", Path(run.data["prompt"]).read_text())
        self.assertIn("not repaired", run.data["message"])
        self.assertFalse(any(e[0] in ("run", "kill", "rm") for e in self.events))

    def test_successor_dry_run_is_read_only(self):
        self.orphan()
        before = {str(p): p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        run = self.run_transfer(dry=True)
        self.assertEqual(run.data["report"], "t3")
        self.assertEqual(self.events, [])
        self.assertEqual(before, {str(p): p.read_bytes() for p in self.root.rglob("*") if p.is_file()})

    def test_successor_chain_requires_matching_creation_identity(self):
        self.orphan()
        self.replacement("t0", "t2")
        _, metadata, path = self.replacement("t2", "t3", started=20)
        metadata["source"]["created_ms"] = 11000
        path.write_text(json.dumps(metadata))
        self.successor["created_ms"] = 21000
        self.assertEqual(len(T.resolve_report(self.src)[1]["evidence"]), 2)
        metadata["source"]["created_ms"] = 15000
        path.write_text(json.dumps(metadata))
        with self.assertRaisesRegex(T.Fail, "conflicting terminal identity"):
            self.run_transfer()
        self.assertEqual(self.events, [])

    def test_invalid_successor_evidence_never_stops_worker(self):
        for case in ("missing", "malformed", "incomplete", "wrong_source", "wrong_child", "cycle",
                     "wrong_tab", "wrong_cwd", "shell", "wrong_age", "metadata_source", "timestamps"):
            with self.subTest(case=case):
                record, metadata, path = self.orphan()
                if case == "incomplete": record["step"] = "failed"
                if case == "wrong_source": record["address"] = "t9"
                if case == "wrong_child": metadata["children"] = []
                if case == "cycle": record["new_address"] = "t0"
                if case == "wrong_tab": record["tab_id"] = metadata["tab_id"] = "tb9"
                if case == "wrong_cwd": self.successor["cwd"] = str(self.root / "repo-9")
                if case == "shell": self.successor["foreground"]["argv"] = ["zsh"]
                if case == "wrong_age": self.successor["created_ms"] = 1
                if case == "metadata_source": metadata["source"]["address"] = "t9"
                if case == "timestamps": record["started"] = "bad"
                path.write_text(json.dumps(metadata))
                record_path = T.OUT / "t0.json"
                record_path.write_text(json.dumps(record))
                if case == "missing": record_path.unlink()
                if case == "malformed": record_path.write_text("{")
                with self.assertRaises(T.Fail) as error:
                    self.run_transfer()
                self.assertEqual(error.exception.code, "parent_resolution_failed")
                self.assertEqual(self.events, [])

    def test_successor_chain_is_bounded(self):
        self.orphan()
        for n in range(32):
            old = "t0" if n == 0 else f"tx{n}"
            _, metadata, path = self.replacement(old, f"tx{n+1}", started=10 + n * 10)
            if n:
                metadata["source"]["created_ms"] = (1 + n * 10) * 1000
                path.write_text(json.dumps(metadata))
        with self.assertRaisesRegex(T.Fail, "exceeds 32"):
            self.run_transfer()
        self.assertEqual(self.events, [])

    def test_successor_changes_before_shutdown_or_prompt_stop_transfer(self):
        for phase in ("shutdown", "prompt"):
            with self.subTest(phase=phase):
                self.orphan()
                self.events = []
                if phase == "shutdown":
                    T.worker_brief_of.side_effect = lambda *args: self.successor.update(created_ms=11500) or "Task brief"
                else:
                    T.worker_brief_of.side_effect = None
                    T.verify_plan.side_effect = lambda *args: self.successor["foreground"].update(pid=444)
                with self.assertRaisesRegex(T.Fail, "successor changed"):
                    self.run_transfer()
                self.assertFalse(any(e[0] == "brief" for e in self.events))
                self.assertEqual(any(e[0] == "signal" for e in self.events), phase == "prompt")

    def test_unavailable_successor_query_is_not_a_missing_parent(self):
        self.orphan()
        T.get.side_effect = T.Fail("query unavailable", "terminal_query_failed")
        with self.assertRaises(T.Fail) as error:
            self.run_transfer()
        self.assertEqual(error.exception.code, "terminal_query_failed")
        self.assertEqual(self.events, [])


class HistoryTests(unittest.TestCase):
    def test_claude_identity_lookup_skips_mode_scan_and_default_still_reads_it(self):
        sid = "00000000-0000-0000-0000-000000000001"
        foreground = {"pid": 1, "cwd": "/repo", "argv": ["claude", "--resume", sid]}
        with patch.object(T.S, "proc_info", return_value=(1, {})), \
                patch.object(T.S, "read_json", return_value={}), \
                patch.object(T.S, "claude_transcript", return_value="/history.jsonl"), \
                patch.object(T.S, "last_match", return_value="plan") as scan:
            identity = T.S.claude_session(foreground, include_mode=False)
            self.assertEqual(identity["session"], sid)
            self.assertEqual(identity["transcript"], "/history.jsonl")
            self.assertIsNone(identity["mode"])
            scan.assert_not_called()
            self.assertEqual(T.S.claude_session(foreground)["mode"], "plan")
            scan.assert_called_once()

    def test_large_history_and_partial_final_record_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            raw = (b'{"type":"tool_result","text":"' + b'x' * 9000 + b'"}\n') * 250 + b'{"partial":'
            source, target = root / "source", root / "target"
            source.write_bytes(raw)
            T.copy_history(source, target)
            self.assertEqual(target.read_bytes(), raw)

    def test_ambiguous_daemon_session_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            db_dir = Path(directory) / ".codex"
            db_dir.mkdir()
            db = sqlite3.connect(db_dir / "state_1.sqlite")
            db.execute("create table threads (id text, source text, archived integer, cwd text, name text, title text, updated_at integer default 2000)")
            db.executemany("insert into threads (id, source, archived, cwd, name, title) values (?, 'cli', 0, '/repo', 'same', 'same')", [("one",), ("two",)])
            db.commit()
            db.close()
            with patch.object(T.S, "HOME", directory), patch.object(T, "codex_process_session", return_value=None), \
                    patch.object(T.S, "proc_info", return_value=(1000, {})):
                with self.assertRaisesRegex(T.Fail, "ambiguous"):
                    T.source_history({"foreground": {"pid": 1, "cwd": "/repo"}, "cwd": "/repo", "title": "same | repo"}, "codex")

    def test_codex_without_a_thread_since_its_start_is_fresh(self):
        with tempfile.TemporaryDirectory() as directory:
            db_dir = Path(directory) / ".codex"
            db_dir.mkdir()
            db = sqlite3.connect(db_dir / "state_1.sqlite")
            db.execute("create table threads (id text, source text, archived integer, cwd text, name text, title text, updated_at integer)")
            db.executemany("insert into threads values (?, ?, 0, '/repo', 'other name', 'other title', ?)",
                           [("old", "cli", 500), ("other", "cli", 2000), ("guard", '{"subagent":{}}', 2000)])
            db.execute("update threads set title = 'resumed thread' where id = 'old'")
            db.execute("update threads set cwd = '/elsewhere' where id = 'other'")
            db.commit()
            db.close()
            source = {"foreground": {"pid": 1, "cwd": "/repo"}, "cwd": "/repo", "title": "repo"}
            with patch.object(T.S, "HOME", directory), patch.object(T, "codex_process_session", return_value=None), \
                    patch.object(T.S, "proc_info", return_value=(1000, {})):
                self.assertEqual(T.source_history(source, "codex"), (None, None))
            with patch.object(T.S, "HOME", directory), patch.object(T, "codex_process_session", return_value=None), \
                    patch.object(T.S, "proc_info", return_value=(400, {})):
                with self.assertRaisesRegex(T.Fail, "ambiguous"):
                    T.source_history(source, "codex")
            history = Path(directory) / "old.jsonl"
            history.write_text('{"type":"session_meta"}\n')
            with patch.object(T.S, "HOME", directory), patch.object(T, "codex_process_session", return_value=None), \
                    patch.object(T.S, "proc_info", return_value=(1000, {})), \
                    patch.object(T.S, "codex_transcript", return_value=str(history)):
                self.assertEqual(T.source_history(dict(source, title="resumed thread"), "codex"), ("old", history))

    def test_claude_without_history_file_is_fresh_unless_unsaved(self):
        missing = "/nonexistent/history.jsonl"
        with patch.object(T.S, "claude_session", return_value={"session": "one", "transcript": missing, "unsaved": False}):
            self.assertEqual(T.source_history({"foreground": {"pid": 1}}, "claude"), (None, None))
        with patch.object(T.S, "claude_session", return_value={"session": "one", "transcript": missing, "unsaved": True}):
            with self.assertRaisesRegex(T.Fail, "no persisted raw history"):
                T.source_history({"foreground": {"pid": 1}}, "claude")
        with patch.object(T.S, "claude_session", return_value={"session": None, "transcript": None, "unsaved": False}):
            with self.assertRaisesRegex(T.Fail, "no persisted raw history"):
                T.source_history({"foreground": {"pid": 1}}, "claude")

    def test_codex_process_selects_root_instead_of_last_subagent(self):
        root = "00000000-0000-0000-0000-000000000001"
        child = "00000000-0000-0000-0000-000000000002"
        opened = f"n/rollout-2026-{root}.jsonl\nn/rollout-2026-{child}.jsonl\n"
        with patch.object(T.S, "sh", return_value=(0, opened, "")), \
                patch.object(T.S, "codex_parent", side_effect=lambda sid: root):
            self.assertEqual(T.codex_process_session({"pid": 123}), root)

    def test_codex_process_rejects_multiple_roots(self):
        ids = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"]
        opened = "\n".join(f"n/rollout-2026-{sid}.jsonl" for sid in ids)
        with patch.object(T.S, "sh", return_value=(0, opened, "")), \
                patch.object(T.S, "codex_parent", side_effect=lambda sid: sid):
            with self.assertRaisesRegex(T.Fail, "multiple root"):
                T.codex_process_session({"pid": 123})

    def test_codex_daemon_title_ignores_activity_spinner(self):
        with tempfile.TemporaryDirectory() as directory:
            db_dir = Path(directory) / ".codex"
            db_dir.mkdir()
            history = Path(directory) / "history.jsonl"
            history.write_text('{"type":"session_meta"}\n')
            db = sqlite3.connect(db_dir / "state_1.sqlite")
            db.execute("create table threads (id text, source text, archived integer, cwd text, name text, title text, updated_at integer default 2000)")
            db.execute("insert into threads (id, source, archived, cwd, name, title) values ('one', 'cli', 0, '/repo', 'same', 'original prompt')")
            db.commit()
            db.close()
            with patch.object(T.S, "HOME", directory), patch.object(T, "codex_process_session", return_value=None), \
                    patch.object(T.S, "proc_info", return_value=(1000, {})), \
                    patch.object(T.S, "codex_transcript", return_value=str(history)):
                self.assertEqual(T.source_history({"foreground": {"pid": 1, "cwd": "/repo"}, "cwd": "/repo",
                                                   "title": "⠏ same | repo"}, "codex"), ("one", history))

    def test_claude_uses_process_session_and_rejects_empty_history(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "history.jsonl"
            source.touch()
            with patch.object(T.S, "claude_session", return_value={"session": "one", "transcript": str(source)}):
                with self.assertRaisesRegex(T.Fail, "empty"):
                    T.source_history({"foreground": {"pid": 1}}, "claude")
                source.write_text('{"type":"user"}\n')
                self.assertEqual(T.source_history({"foreground": {"pid": 1}}, "claude"), ("one", source))

    def test_codex_plan_popup_is_not_confirmation(self):
        with patch.object(T, "hc", return_value=Mock(stdout="switch to Plan mode\nPlan mode unavailable")), patch.object(T.time, "sleep"):
            with self.assertRaisesRegex(T.Fail, "could not be verified"):
                T.verify_plan("new", "codex")

    def test_plan_footer_prevents_toggle(self):
        for harness, footer in (("claude", "plan mode on (shift+tab to cycle)"), ("codex", "Plan mode (⇧tab to cycle)"),
                                ("codex", "  ← for agents              Plan mode · ⚠ 4 warnings · f2 to view")):
            with patch.object(T, "hc", return_value=Mock(stdout=footer)) as hc:
                T.verify_plan("new", harness)
                self.assertEqual(hc.call_count, 1)

    def test_template_command_starts_claude_in_plan_mode(self):
        with patch.object(T, "template_text", return_value="---\ncommand: herdr-claude --permission-mode auto\n---\n"):
            self.assertEqual(T.template_cmd("claude"), ["herdr-claude", "--permission-mode", "plan"])

    def test_no_orchestrator_provider_uses_the_default_launch_commands(self):
        with patch.object(T.integration, "provider", return_value=(127, "", "none")):
            self.assertIsNone(T.template_text("codex"))
            self.assertEqual(T.template_cmd("claude"), ["herdr-claude", "--permission-mode", "plan"])
            self.assertEqual(T.template_cmd("codex"), ["herdr-codex", "--no-daemon", "--approve-for-me"])
            self.assertEqual(T.template_rules("claude"), "")
            with self.assertRaisesRegex(T.Fail, "worker brief"):
                T.worker_brief_of("task", "repo")

    def test_duplicate_lock_leaves_original_status_untouched(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            status = out / "t1.json"
            status.write_text('{"step":"capture"}')
            with (out / "t1.lock").open("a") as lock:
                T.fcntl.flock(lock, T.fcntl.LOCK_EX | T.fcntl.LOCK_NB)
                with patch.object(T, "OUT", out), patch.object(T, "get", return_value={"address": "t1", "state": "live"}), \
                        patch.object(T.sys, "argv", ["transfer.py", "--terminal", "t1"]):
                    with self.assertRaisesRegex(SystemExit, "already running"):
                        T.main()
            self.assertEqual(status.read_text(), '{"step":"capture"}')


class FailureTests(unittest.TestCase):
    def test_get_distinguishes_missing_terminal_from_query_failure(self):
        for kind in ("not_found", "unavailable"):
            result = subprocess.CompletedProcess([], 3, "", json.dumps({"error": {"kind": kind}}))
            with patch.object(T, "hc", return_value=result):
                if kind == "not_found":
                    self.assertIsNone(T.get("t1"))
                else:
                    with self.assertRaises(T.Fail) as error:
                        T.get("t1")
                    self.assertEqual(error.exception.code, "terminal_query_failed")

    def test_harness_accepts_get_and_list_records(self):
        cases = [({"status": {"app": "claude-code", "state": "done"}}, "claude"),
                 ({"agent": "claude-code", "status": "done"}, "claude"),
                 ({"agent": "codex", "status": "working"}, "codex"),
                 ({"agent": "zsh"}, None), ({"agent": "zsh", "status": "idle"}, None),
                 ({"labels": {"agent.harness": "codex"}, "status": "idle"}, "codex")]
        for record, expected in cases:
            with self.subTest(record=record):
                self.assertEqual(T.harness_of(record), expected)

    def test_unexpected_preflight_failure_is_persisted_and_lock_released(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            def discover(*args):
                self.assertEqual(json.loads((output / "t1.json").read_text())["step"], "preflight")
                raise AttributeError("bad metadata")
            with patch.object(T, "OUT", output), patch.object(T, "get", return_value={"address": "t1", "state": "live"}), \
                    patch.object(T, "transfer", side_effect=discover), \
                    patch.object(T.sys, "argv", ["transfer.py", "--terminal", "t1"]), \
                    contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(SystemExit, "AttributeError: bad metadata"):
                    T.main()
            failure = json.loads((output / "t1.json").read_text())
            self.assertEqual(failure["step"], "failed")
            self.assertEqual(failure["failed_step"], "preflight")
            self.assertEqual(failure["error_code"], "unexpected_error")
            with (output / "t1.lock").open("a") as lock:
                T.fcntl.flock(lock, T.fcntl.LOCK_EX | T.fcntl.LOCK_NB)

    def test_changed_target_never_receives_the_continuation(self):
        shell = {"foreground": {"pid": 124, "argv": ["zsh"]}}
        with patch.object(T, "get", return_value=shell), patch.object(T, "hc") as send:
            with self.assertRaisesRegex(T.Fail, "target changed before continuation"):
                T.send_brief("t1", "private continuation", ("codex", 125))
            send.assert_not_called()

    def test_settle_waits_for_cli_update_dialog_to_clear(self):
        screens = iter(["Update available", "Starting", "Ask Codex"])
        keys = []
        def harness(*args, **kwargs):
            if args[0] == "keys":
                keys.append(args[2:])
            return subprocess.CompletedProcess(args, 0, next(screens) if args[0] == "read" else "", "")
        with patch.object(T, "hc", side_effect=harness), patch.object(T.time, "sleep"):
            T.settle("t1", "codex")
        self.assertEqual(keys, [("2",)])

    def test_failed_child_probe_keeps_shell_busy(self):
        with patch.object(T.S, "sh", return_value=(1, "", "timeout")):
            self.assertTrue(T.has_children(124, 1))

    def test_startup_rejection_retries_only_until_success(self):
        idle = {"state": "live", "turn": 1, "status": {"state": "idle"}}
        working = {"state": "live", "turn": 2, "status": {"state": "working"}}
        rejected = self.rejected()
        accepted = subprocess.CompletedProcess([], 0, "", "")
        with patch.object(T, "get", side_effect=[idle, idle, working]), \
                patch.object(T, "hc", side_effect=[rejected, accepted]) as send, patch.object(T.time, "sleep"):
            T.send_brief("target", "saved prompt")
        self.assertEqual(send.call_count, 2)
        self.assertTrue(all(call.args == ("send", "target", "saved prompt") for call in send.call_args_list))

    def rejected(self, kind="unavailable", message="target is still starting: its output has not settled", hint="nothing was typed; check hc read target, then retry"):
        return subprocess.CompletedProcess([], 1, json.dumps({"error": {"kind": kind, "message": message, "hint": hint}}), "")

    def test_blocked_and_uncertain_failures_are_not_retried(self):
        for result in (self.rejected(kind="blocked", message="permission needed"),
                       self.rejected(hint="delivery unknown"),
                       subprocess.CompletedProcess([], 1, "unknown error", "")):
            with self.subTest(result=result.stdout), patch.object(T, "get", return_value={"turn": 1}), \
                    patch.object(T, "hc", return_value=result) as send:
                with self.assertRaises(T.Fail):
                    T.send_brief("target", "private prompt body")
                self.assertEqual(send.call_count, 1)

    def test_startup_wait_is_bounded(self):
        clock = [0]
        idle = {"state": "live", "turn": 1, "status": {"state": "idle"}}
        with patch.object(T, "get", return_value=idle), patch.object(T, "hc", return_value=self.rejected()) as send, \
                patch.object(T.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(T.time, "sleep", side_effect=lambda seconds: clock.__setitem__(0, clock[0] + seconds)):
            with self.assertRaisesRegex(T.Fail, "after 60 seconds"):
                T.send_brief("target", "saved prompt")
        self.assertEqual(clock[0], 60)
        self.assertEqual(send.call_count, 30)

    def test_startup_retry_stops_if_agent_is_working(self):
        idle = {"state": "live", "turn": 1, "status": {"state": "idle"}}
        with patch.object(T, "get", side_effect=[idle, {**idle, "turn": 2, "status": {"state": "working"}}]), \
                patch.object(T, "hc", return_value=self.rejected()) as send:
            with self.assertRaisesRegex(T.Fail, "changed state"):
                T.send_brief("target", "saved prompt")
        self.assertEqual(send.call_count, 1)

    def test_idle_startup_counter_change_does_not_block_confirmed_unsent_retry(self):
        starting = {"state": "live", "turn": 0, "status": {"state": "idle"}}
        idle = {**starting, "turn": 1}
        working = {**idle, "turn": 2, "status": {"state": "working"}}
        with patch.object(T, "get", side_effect=[starting, idle, working]), \
                patch.object(T, "hc", side_effect=[self.rejected(), subprocess.CompletedProcess([], 0, "", "")]) as send, \
                patch.object(T.time, "sleep"):
            T.send_brief("target", "saved prompt")
        self.assertEqual(send.call_count, 2)

    def test_command_errors_and_timeouts_do_not_echo_prompt(self):
        with patch.object(T.subprocess, "run", return_value=self.rejected()):
            with self.assertRaises(T.Fail) as error:
                T.hc("send", "target", "private prompt body", check=True)
            self.assertNotIn("private prompt body", str(error.exception))
            self.assertIn("hc send target:", str(error.exception))
        with patch.object(T.subprocess, "run", side_effect=subprocess.TimeoutExpired(["hc", "send", "target", "private prompt body"], 1)):
            with self.assertRaises(T.Fail) as error:
                T.hc("send", "target", "private prompt body")
            self.assertNotIn("private prompt body", str(error.exception))
            self.assertIn("delivery is unknown", str(error.exception))


if __name__ == "__main__":
    unittest.main()
