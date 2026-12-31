#!/usr/bin/env python3
"""Checks of bin/review-chat.py (REVIEW CHAT). Run: python3 -B bin/test-review-chat.py"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("review_chat", Path(__file__).with_name("review-chat.py"))
R = importlib.util.module_from_spec(spec)
spec.loader.exec_module(R)
R.S.HC = R.S.HERDR_APP = "/nonexistent"

HERDR = "/w/orchestrator"  # the Settings Orchestrator folder of these checks
TASK_OF = R.task_of


def ls(chat_root):
    return {"spaces": [
        {"id": "spT", "name": "[acme3] mobile layout", "machine": None, "tabs": [
            {"id": "tb1", "name": "mobile layout", "terminals": [{"terminal": "tOrc"}]},
            {"id": "tb2", "name": "[portal] layout", "terminals": [{"terminal": "tW"}]}]},
        {"id": "spN", "name": "notes", "machine": None, "tabs": [{"id": "tb3", "name": "shell", "terminals": [{"terminal": "tS"}]}]},
        {"id": "spH", "name": "_herdr", "machine": None, "tabs": [
            {"id": "tb4", "name": "other work", "terminals": [{"terminal": "tO2"}]},
            {"id": "tb5", "name": "away task", "terminals": [{"terminal": "tO3"}]}]},
        {"id": "spA", "name": "[zeta2] away task", "machine": None, "tabs": [
            {"id": "tb6", "name": "[core] api", "terminals": [{"terminal": "tW2"}]}]},
        {"id": "spR", "name": "remote", "machine": "box", "tabs": []},
    ]}


def live(chat_root, extra=()):
    rows = [
        {"address": "tOrc", "agent": "claude-code", "cwd": HERDR, "state": "live"},
        {"address": "tW", "agent": "claude-code", "cwd": "/w/acme-web-3", "parent": "tOrc", "state": "live"},
        {"address": "tS", "agent": "zsh", "cwd": "/w/notes", "state": "live"},
        {"address": "tO2", "agent": "claude-code", "cwd": HERDR, "state": "live"},
        {"address": "tO3", "agent": "codex", "cwd": HERDR, "state": "live"},
        {"address": "tW2", "agent": "claude-code", "cwd": "/w/acme-api-2", "parent": "tO3", "state": "live"},
        *extra,
    ]
    return rows


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = os.path.join(self.tmp.name, ".review-chat")
        self.root = root
        self.patches = [
            patch.object(R, "CHAT_ROOT", root),
            patch.object(R, "REPORTS", os.path.join(self.tmp.name, "reports")),
            patch.object(R, "queue_root", lambda: os.path.join(self.tmp.name, "queue")),
            patch.object(R, "task_of", lambda name: "mobile-layout" if name == "[acme3] mobile layout" else None),
            patch.object(R.S, "herdr_ls", lambda: ls(root)),
            patch.object(R.integration, "in_orchestrator_home", lambda p: (p or "").rstrip("/") == HERDR),
            patch.object(R.integration, "ORCHESTRATOR_DIR", HERDR),
        ]
        for p in self.patches:
            p.start()
        self.rows = live(root)
        patch.object(R.S, "hc_live", lambda: list(self.rows)).start()
        self.addCleanup(patch.stopall)
        self.calls = []

    def tearDown(self):
        self.tmp.cleanup()


RUN_FAILURES = [((1, "said on stdout", "boom\n"), "^boom$"), ((1, " said on stdout ", ""), "^said on stdout$"), ((1, "", ""), "^hc run failed$"),
                ((0, "{}", ""), "^hc run returned no terminal address$"), ((0, "no json", ""), "^hc run ")]


class NewOrchestratorTests(Base):
    TAB = {"id": "tab7", "terminals": [{"terminal": "tOther"}, {"terminal": "tNew"}]}

    def start(self, answer, tabs=(TAB,)):
        calls = []

        def sh(argv, timeout=30):
            calls.append((argv, timeout))
            return answer if argv[1] == "run" else (0, "", "")
        with patch.object(R.S, "sh", side_effect=sh), patch.object(R.time, "sleep"), \
             patch.object(R, "spaces", return_value=[{"tabs": None}, {"tabs": [{"id": "tab1"}, *tabs]}]):
            return R.start_orchestrator("spN", {"name": "notes"}, "/r/report.md", "Fix the Login page"), calls

    def test_starts_in_the_orchestrator_folder_with_the_report_and_names_its_tab_once(self):
        for reply in ({"address": "tNew"}, {"terminal": "tNew"}):
            addr, calls = self.start((0, json.dumps(reply), ""))
            self.assertEqual(addr, "tNew")
            argv, timeout = calls[0]
            self.assertEqual(argv[:-1], [R.S.HC, "run", "--json", "--bg", "--no-parent", "--no-notify", "--cwd", HERDR,
                                         "--label", "herdr.space=spN", "--label", "agent.harness=claude",
                                         "--", os.path.join(R.S.HERDR_DIR, "bin", "herdr-claude"), "--permission-mode", "auto"])
            self.assertIn('the space "notes"', argv[-1])
            self.assertIn("are in /r/report.md:", argv[-1])
            self.assertEqual(timeout, 25)
            self.assertEqual(calls[1:], [([R.S.HERDR_APP, "do", "tab.rename", "--id", "tab7", "--name", "fix the login"], 15)])

    def test_a_tab_that_never_shows_up_is_left_unnamed(self):
        addr, calls = self.start((0, '{"address": "tNew"}', ""), tabs=())
        self.assertEqual((addr, len(calls)), ("tNew", 1))

    def test_a_start_that_fails_names_the_reason(self):
        for answer, text in RUN_FAILURES:
            with self.assertRaisesRegex(R.Fail, text):
                self.start(answer)
        with patch.object(R.integration, "ORCHESTRATOR_DIR", None), patch.object(R.S, "sh") as sh:
            with self.assertRaisesRegex(R.Fail, "^no Orchestrator folder set"):
                R.start_orchestrator("spN", {"name": "notes"}, "/r/report.md", "")
            sh.assert_not_called()


class OrchestratorTests(Base):
    def find(self, space, prefer=None):
        return R.orchestrator_of(R.space_of(space), R.live_rows(), prefer)

    def test_own_tab(self):
        self.assertEqual(self.find("spT"), "tOrc")

    def test_by_parent_of_its_terminals(self):
        self.assertEqual(self.find("spA"), "tO3")

    def test_none_in_a_plain_space(self):
        self.assertIsNone(self.find("spN"))

    def test_prefer_wins_when_an_orchestrator(self):
        self.assertEqual(self.find("spH", "tO3"), "tO3")
        self.assertEqual(self.find("spH", "tS"), "tO2")  # a shell is no Orchestrator

    def test_chat_is_never_an_orchestrator(self):
        self.assertFalse(R.is_orchestrator({"cwd": HERDR, "agent": "claude-code", "labels": {"review.chat": "spT"}}))


class EnsureTests(Base):
    def test_reuses_the_live_chat(self):
        self.rows.append({"address": "tC", "agent": "claude-code", "cwd": os.path.join(self.root, "spT"), "state": "live"})
        with patch.object(R.S, "sh", side_effect=AssertionError("no hc run")):
            self.assertEqual(R.ensure("spT"), {"terminal": "tC", "started": False})

    def test_starts_one_hidden_with_its_label_and_folder(self):
        seen = {}

        def sh(argv, timeout=30):
            seen["argv"] = argv
            return 0, json.dumps({"address": "tNew"}), ""
        with patch.object(R.S, "sh", side_effect=sh), patch.object(R, "git", return_value=(1, "", "")):
            self.assertEqual(R.ensure("spT"), {"terminal": "tNew", "started": True})
        argv = seen["argv"]
        self.assertIn("review.chat=spT", argv)
        self.assertNotIn("herdr.space=spT", " ".join(argv))  # no herdr.space: Herdr keeps it out of every space
        self.assertEqual(argv[argv.index("--cwd") + 1], os.path.join(self.root, "spT"))
        self.assertEqual(argv[argv.index("--name") + 1], "acme3-review-chat")
        self.assertIn("--no-parent", argv)
        tools = argv[argv.index("--allowedTools") + 1: argv.index("--disallowedTools")]
        self.assertIn("Read", tools)
        self.assertNotIn("Edit", tools)
        self.assertEqual(argv[argv.index("--disallowedTools") + 1:], ["Edit", "Write", "NotebookEdit"])
        self.assertEqual([argv[i + 1] for i, a in enumerate(argv) if a == "--permission-mode"], ["auto"])
        self.assertIn("--strict-mcp-config", argv)  # no MCP servers (browser and others)
        self.assertFalse([t for t in tools if t.startswith("Bash(git")])  # git only through `review-chat.py git`
        ctx = json.loads(Path(self.root, "spT", "context.json").read_text())
        self.assertEqual((ctx["orchestrator"], ctx["task"]), ("tOrc", "mobile-layout"))

    def test_plain_space_name_outside_a_prefixed_space(self):
        seen = {}
        with patch.object(R.S, "sh", side_effect=lambda argv, timeout=30: seen.setdefault("argv", argv) and (0, '{"address":"tN"}', "")):
            R.ensure("spN")
        self.assertEqual(seen["argv"][seen["argv"].index("--name") + 1], "notes-review-chat")

    def test_a_start_that_fails_names_the_reason(self):
        for answer, text in RUN_FAILURES:
            with patch.object(R.S, "sh", return_value=answer), patch.object(R, "git", return_value=(1, "", "")):
                with self.assertRaisesRegex(R.Fail, text):
                    R.ensure("spT")

    def test_no_start_never_runs_hc(self):
        with patch.object(R.S, "sh", side_effect=AssertionError("no hc run")):
            with self.assertRaises(R.NoChat):
                R.ensure("spT", start=False)
        self.rows.append({"address": "tC", "agent": "claude-code", "cwd": os.path.join(self.root, "spT"), "state": "live"})
        self.assertEqual(R.ensure("spT", start=False)["terminal"], "tC")

    def test_a_start_that_waited_finds_the_first_ones_chat(self):
        # ensure.lock: a second ensure that waited looks again before it starts one
        self.rows.append({"address": "tC", "agent": "claude-code", "cwd": os.path.join(self.root, "spT"), "state": "live"})
        with patch.object(R.S, "sh", side_effect=AssertionError("no second hc run")):
            self.assertEqual(R.start_chat("spT", None), {"terminal": "tC", "started": False})

    def test_refuses_remote_and_bad_ids(self):
        with self.assertRaises(R.Fail):
            R.ensure("spR")
        with self.assertRaises(R.Fail):
            R.ensure("../x")
        with self.assertRaises(R.Fail):
            R.ensure("spGone")


class PruneTests(Base):
    def test_ends_only_chats_whose_space_is_gone(self):
        self.rows += [{"address": "tC1", "agent": "claude-code", "cwd": os.path.join(self.root, "spT"), "state": "live"},
                      {"address": "tC2", "agent": "claude-code", "cwd": os.path.join(self.root, "spGone"), "state": "live"}]
        ended = []
        for sid in ("spT", "spGone"):
            os.makedirs(os.path.join(self.root, sid))
        with patch.object(R, "end", side_effect=ended.append):
            self.assertEqual(R.prune(), ["tC2"])
            self.assertFalse(os.path.isdir(os.path.join(self.root, "spGone")))  # its folder goes with it
            self.assertTrue(os.path.isdir(os.path.join(self.root, "spT")))
            self.assertEqual(R.close("spT"), ["tC1"])
        self.assertEqual(ended, ["tC2", "tC1"])
        self.assertFalse(os.path.isdir(os.path.join(self.root, "spT")))

    def test_no_chat_no_space_read(self):
        with patch.object(R.S, "herdr_ls", side_effect=AssertionError("no read")):
            self.assertEqual(R.prune(), [])


class SendTests(Base):
    def setUp(self):
        super().setUp()
        os.makedirs(os.path.join(self.root, "spT"))
        os.makedirs(os.path.join(self.root, "spN"))

    def test_line_is_short_and_names_the_report(self):
        sent = []
        with patch.object(R, "try_send", side_effect=lambda addr, msg, g=None: sent.append((addr, msg)) or "send"):
            out = R.send("spT", "rename the helper " * 40, "we agreed on fooBar")
        self.assertEqual(out["action"], "sent")
        addr, line = sent[0]
        self.assertEqual(addr, "tOrc")
        self.assertLessEqual(len(line), R.LINE_MAX)
        self.assertTrue(line.startswith("Review chat ([acme3] mobile layout): rename the helper"))
        self.assertTrue(line.endswith(out["report"]))
        body = Path(out["report"]).read_text()
        self.assertIn("we agreed on fooBar", body)
        self.assertIn("rename the helper", body)

    def test_no_orchestrator_needs_the_users_yes(self):
        with patch.object(R, "try_send", side_effect=AssertionError("no send")):
            out = R.send("spN", "do it")
        self.assertEqual(out["action"], "none")
        self.assertFalse(os.path.isdir(R.REPORTS))

    def test_start_makes_one_with_the_report(self):
        with patch.object(R, "start_orchestrator", return_value="tNew") as start:
            out = R.send("spN", "do it", start=True, title="Rename The Helper Now")
        self.assertEqual(out["action"], "started")
        self.assertEqual(start.call_args.args[2], out["report"])

    def test_the_providers_task_is_named_in_the_brief_the_context_and_the_report(self):
        for info, task in (({"task": "mobile-layout"}, "mobile-layout"), ({"task": ""}, None), ({"task": 7}, None), ({}, None), ([], None)):
            with self.subTest(info=info), patch.object(R, "task_of", TASK_OF), patch.object(R, "try_send", return_value="send"), \
                    patch.object(R.integration, "provider_json", return_value=info) as asked, patch.object(R, "git", return_value=(1, "", "")), \
                    patch.object(R.S, "sh", return_value=(0, '{"address": "tNew"}', "")) as sh:
                Path(self.root, "spT", "context.json").unlink(missing_ok=True)
                R.ensure("spT")
                report = Path(R.send("spT", "do it")["report"]).read_text()
                self.assertEqual([c.args[0] for c in asked.call_args_list], [["space-info", "--space", "[acme3] mobile layout"]] * 2)
                argv = sh.call_args.args[0]
                self.assertIn('the Review chat of the Herdr space "[acme3] mobile layout"' + (f" (task {task})." if task else "."),
                              argv[argv.index("--append-system-prompt") + 1])
                self.assertEqual(json.loads(Path(self.root, "spT", "context.json").read_text())["task"], task)
                self.assertIn("\nSpace: [acme3] mobile layout (spT)" + (f" · Task: {task}" if task else "") + "\n", report)

    def test_queues_behind_pending_lines(self):
        os.makedirs(R.queue_dir("tOrc"))
        Path(R.queue_dir("tOrc"), "1.txt").write_text("earlier")
        with patch.object(R, "try_send", side_effect=AssertionError("in order")), \
                patch.object(subprocess, "Popen") as popen:
            out = R.send("spT", "later")
        self.assertEqual(out["action"], "queued")
        self.assertEqual(len(os.listdir(R.queue_dir("tOrc"))), 2)
        popen.assert_called_once()

    def test_two_sends_two_report_files(self):
        with patch.object(R, "try_send", return_value="send"):
            a = R.send("spT", "first")["report"]
            b = R.send("spT", "second")["report"]
        self.assertNotEqual(a, b)
        self.assertIn("first", Path(a).read_text())
        self.assertIn("second", Path(b).read_text())

    def test_a_reply_with_a_dialogs_words_is_no_dialog(self):
        rule = "─" * 40
        for screen, is_open in ((f"⏺ How do you want to edit it?\n{rule}\n❯ \n{rule}\n  auto mode on", False),
                                (f"⏺ Do you want to go on?\n{rule} name ──\n❯ half a msg\n{rule}", False),
                                (f"{rule}\n❯ earlier\n{rule}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No", True),
                                (f" Would you like to proceed?\n{rule}\n ❯ 1. Yes\n   2. No", True), ("⏺ Done.\n❯ ", False)):
            with patch.object(R.S, "sh", return_value=(0, screen, "")):
                self.assertEqual(R.dialog_open("t1"), is_open, screen)

    def test_a_draft_in_the_orchestrator_waits(self):
        g = {"state": "live", "status": {"state": "idle", "app": "claude"}, "foreground": {"argv": ["claude"]}}
        with patch.object(R, "dialog_open", return_value=False), patch.object(R.S, "typed_draft", return_value="half a msg"), \
                patch.object(R.S, "send_submitted", side_effect=AssertionError("never typed into a draft")):
            self.assertIsNone(R.try_send("tOrc", "line", g))
        with patch.object(R, "dialog_open", return_value=False), patch.object(R.S, "typed_draft", return_value=""), \
                patch.object(R.S, "send_submitted", return_value=(0, "")):
            self.assertEqual(R.try_send("tOrc", "line", g), "send")

    def test_text_file_keeps_the_words(self):
        f = Path(self.tmp.name, "t.txt")
        f.write_text('rename `foo` to "$bar"')
        self.assertEqual(R.read_arg(None, str(f)), 'rename `foo` to "$bar"')
        self.assertEqual(R.read_arg("plain", None), "plain")

    def test_deliver_gives_up_on_a_removed_orchestrator(self):
        os.makedirs(R.queue_dir("tGone"))
        Path(R.queue_dir("tGone"), "1.txt").write_text("line")
        with patch.object(R.S, "hc_get", return_value=None), patch.object(R.time, "sleep"), patch.object(R, "alert"):
            self.assertEqual(R.deliver("tGone"), 1)
        self.assertEqual(os.listdir(R.queue_dir("tGone")).count("1.unsent"), 1)

    def test_deliver_waits_while_hc_does_not_answer(self):
        os.makedirs(R.queue_dir("tBack"))
        Path(R.queue_dir("tBack"), "1.txt").write_text("line")
        live = {"state": "live", "status": {"state": "idle"}}
        with patch.object(R.S, "hc_get", side_effect=[None] * 4 + [live]), patch.object(R.S, "hc_live", return_value=None), \
                patch.object(R, "try_send", return_value=True) as sent, patch.object(R.time, "sleep"), patch.object(R, "alert"):
            self.assertEqual(R.deliver("tBack"), 0)
        self.assertEqual(sent.call_count, 1)
        self.assertEqual([f for f in os.listdir(R.queue_dir("tBack")) if f.endswith((".txt", ".unsent"))], [])

    def test_split_context(self):
        mark = R.CONTEXT_MARK
        self.assertEqual(R.split_context(f"do `x`\n{mark}\nfile `a.js` line 3\n", ""), ("do `x`", "file `a.js` line 3"))
        self.assertEqual(R.split_context("plain\n", "given"), ("plain\n", "given"))
        self.assertEqual(R.split_context(f"do it\n{mark}\nmore", "given"), ("do it", "given\n\nmore"))
        self.assertEqual(R.split_context(f"  do it\n  {mark}  \r\n  more\n", ""), ("  do it", "more"))
        self.assertEqual(R.split_context(f"{mark}\nonly context", ""), ("", "only context"))

    def test_plan(self):
        self.assertEqual(R.plan_for("idle", "codex"), "send")
        self.assertEqual(R.plan_for("working", "claude"), "queue")
        self.assertEqual(R.plan_for("working", "codex"), "wait")
        self.assertEqual(R.plan_for("blocked", "claude"), "wait")
        self.assertEqual(R.plan_for("idle", "claude", dialog=True), "wait")

    def test_own_space_from_the_chat_folder(self):
        here = os.getcwd()
        try:
            os.chdir(os.path.join(self.root, "spT"))
            self.assertEqual(R.own_space(), "spT")
            os.chdir(self.tmp.name)
            with self.assertRaises(R.Fail):
                R.own_space()
        finally:
            os.chdir(here)

    def test_tab_title(self):
        self.assertEqual(R.tab_title("Rename The Helper Now!"), "rename the helper")
        self.assertEqual(R.tab_title(""), "review request")


class GitTests(Base):
    def test_read_verbs_only(self):
        argv = R.git_read(self.tmp.name, "diff", ["HEAD", "--", "a.txt"])
        self.assertEqual(argv[:3], ["git", "-C", self.tmp.name])
        self.assertIn("--no-ext-diff", argv)
        for verb in ("commit", "push", "checkout", "stash", "-c"):
            with self.assertRaises(R.Fail):
                R.git_read(self.tmp.name, verb, [])
        for bad in ("--output=x", "--output", "--ext-diff", "--textconv"):
            with self.assertRaises(R.Fail):
                R.git_read(self.tmp.name, "diff", [bad])
        with self.assertRaises(R.Fail):
            R.git_read(os.path.join(self.tmp.name, "none"), "log", [])


class CommitNoteTests(Base):
    SHA1, SHA2 = "a" * 40, "b" * 40
    RUN = "https://github.com/acme/web/actions/runs/123456789"

    def note(self, **extra):
        return {"root": "/w/acme-web-3", "commits": [{"sha": self.SHA1, "branch": "feature/x", "subject": "✨ feature: add a  thing"}],
                "pushed": True, "run": self.RUN, "recut": None, **extra}

    def test_line_names_space_folder_branch_sha_subject_and_run(self):
        line = R.note_line("[acme3] mobile layout", self.note())
        self.assertEqual(line, f'Herdr note (not the user): Review commit in space "[acme3] mobile layout": /w/acme-web-3 · '
                               f'feature/x {self.SHA1} "✨ feature: add a thing" · pushed · Actions {self.RUN}')

    def test_failed_push_and_no_run(self):
        self.assertTrue(R.note_line("s", self.note(pushed=False)).endswith(" · push failed after the commit"))
        self.assertTrue(R.note_line("s", self.note(run=None)).endswith(" · pushed"))  # no run URL (another host, no gh): no Actions part

    def test_recut_shows_both_commits_and_its_target(self):
        commits = [{"sha": self.SHA1, "branch": "feature/x", "subject": "a"}, {"sha": self.SHA2, "branch": "feature/x-v2", "subject": "b"}]
        line = R.note_line("s", self.note(commits=commits, recut={"from": "feature/x", "target": "release"}))
        self.assertIn(f'feature/x-v2 {self.SHA2} "b" + feature/x {self.SHA1} (not pushed)', line)  # pushed first
        self.assertIn("pushed (GH013 recut from origin/release) · Actions", line)
        failed = R.note_line("s", self.note(commits=commits, pushed=False, recut={"from": "feature/x", "target": "release"}))
        self.assertNotIn("(not pushed)", failed)  # the result already says the push failed

    def test_the_result_and_run_stay_whole(self):
        run = "https://github.com/acme-org/acme-web-name/actions/runs/12345678901"
        for sha in ("a" * 40, "c" * 64):
            old, new = sha, sha.replace(sha[0], "d")
            commits = [{"sha": old, "branch": "feature/mobile-layout", "subject": "✨ feature: add the mobile layout"},
                       {"sha": new, "branch": "feature/mobile-layout-v2", "subject": "✨ feature: add the mobile layout"}]
            line = R.note_line("[acme3] mobile layout", self.note(root="/w/acme-web-name-3", commits=commits, run=run,
                                                                  recut={"from": "feature/mobile-layout", "target": "release"}))
            self.assertLessEqual(len(line), R.LINE_MAX)
            self.assertTrue(line.endswith(f" · pushed (GH013 recut from origin/release) · Actions {run}"), line)
            self.assertIn(f"feature/mobile-layout-v2 {new}", line)  # the pushed recut commit stays whole
            self.assertNotIn(old[:12], line.replace(f"{old} (not pushed)", ""))  # the old branch's SHA only whole, with its mark
        old, new = "1" * 40, "2" * 40
        branch = "feature/" + "-".join(["proj", "1234", "checkout", "mobile", "layout", "redesign"])
        commits = [{"sha": old, "branch": branch, "subject": "a"}, {"sha": new, "branch": branch + "-v2", "subject": "b"}]
        long = R.note_line("[abc3] checkout mobile layout", self.note(root="/w/acme-platform-web-app-3", commits=commits,
                                                                      run=run, recut={"from": branch, "target": "release"}))
        self.assertLessEqual(len(long), R.LINE_MAX)
        self.assertIn(new, long)  # the space name, folder and branch get shorter before the pushed SHA is touched
        self.assertTrue(long.endswith(f" · pushed (GH013 recut from origin/release) · Actions {run}"), long)
        huge = R.note_line("x" * 400, self.note())
        self.assertLessEqual(len(huge), R.LINE_MAX)
        self.assertTrue(huge.endswith(f" · pushed · Actions {self.RUN}"))
        self.assertIn("…", huge)

    def test_long_parts_fit_the_line(self):
        long = self.note(root="/w/" + "deep/" * 30 + "acme-web-3", commits=[
            {"sha": self.SHA1, "branch": "feature/" + "x" * 40, "subject": "✨ feature: " + "word " * 40},
            {"sha": self.SHA2, "branch": "feature/" + "x" * 40 + "-v2", "subject": "✨ feature: " + "word " * 40}])
        line = R.note_line("[acme3] mobile layout", long)
        self.assertLessEqual(len(line), R.LINE_MAX)
        self.assertIn(": acme-web-3 · ", line)  # the folder name once the path does not fit
        self.assertIn(self.SHA1, line)
        short = R.note_line("s", self.note(commits=[{"sha": self.SHA1, "branch": "b", "subject": "word " * 80}]))
        self.assertLessEqual(len(short), R.LINE_MAX)
        self.assertIn("…", short)
        self.assertTrue(short.endswith(self.RUN))

    def test_sends_to_the_spaces_orchestrator(self):
        sent = []
        with patch.object(R, "try_send", side_effect=lambda addr, msg, g=None: sent.append((addr, msg)) or "send"):
            out = R.commit_note("spT", self.note())
        self.assertEqual(out, {"action": "sent", "terminal": "tOrc"})
        self.assertTrue(sent[0][1].startswith('Herdr note (not the user): Review commit in space "[acme3] mobile layout"'))

    def test_queues_while_it_cannot_take_it(self):
        with patch.object(R, "try_send", return_value=None), patch.object(subprocess, "Popen") as popen:
            out = R.commit_note("spT", self.note())
        self.assertEqual(out["action"], "queued")
        queued = [f for f in os.listdir(R.queue_dir("tOrc")) if f.endswith(".txt")]
        self.assertEqual(len(queued), 1)
        self.assertTrue(Path(R.queue_dir("tOrc"), queued[0]).read_text().startswith("Herdr note (not the user): "))
        popen.assert_called_once()

    def test_nothing_without_an_orchestrator_a_commit_or_a_local_space(self):
        with patch.object(R, "try_send", side_effect=AssertionError("no send")), patch.object(subprocess, "Popen", side_effect=AssertionError("no queue")):
            self.assertEqual(R.commit_note("spN", self.note())["action"], "none")
            self.assertEqual(R.commit_note("spT", self.note(commits=[{"sha": "abc", "branch": "b"}]))["action"], "none")
            self.assertEqual(R.commit_note("spR", self.note())["action"], "none")
            self.assertEqual(R.commit_note("spGone", self.note())["action"], "none")

    def test_cli(self):
        with patch.object(R, "commit_note", return_value={"action": "none"}) as note, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(R.main(["commit-note", "--space", "spT", "--json", json.dumps(self.note())]), 0)
        self.assertEqual(note.call_args.args[1]["root"], "/w/acme-web-3")
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(R.main(["commit-note", "--space", "spT", "--json", "{"]), 1)


class ContextTests(Base):
    def repo(self):
        repo, env = os.path.join(self.tmp.name, "repo"), {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}
        os.makedirs(repo)
        run = lambda *a: subprocess.run(["git", "-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", *a], capture_output=True, check=True, text=True, env=env)
        run("init", "-q")
        return repo, run

    def test_shown_branch_diff_since_base(self):
        repo, run = self.repo()
        run("commit", "-q", "--allow-empty", "-m", "base")
        base = run("rev-parse", "HEAD").stdout.strip()
        Path(repo, "a.txt").write_text("hello\n")
        run("add", "a.txt")
        run("commit", "-q", "-m", "add")
        os.makedirs(os.path.join(self.root, "spT"))
        R.write_json(os.path.join(self.root, "spT", "context.json"),
                     {"shown": {"root": repo, "file": "a.txt", "mode": "branch", "base": base}})
        out = R.context("spT")
        self.assertIn("+hello", out)
        R.write_json(os.path.join(self.root, "spT", "context.json"),
                     {"shown": {"root": repo, "file": "../etc/passwd", "mode": "uncommitted"}})
        self.assertIn("No file shown", R.context("spT"))

    def test_the_shown_diff_compares_with_head_unless_a_branch_names_its_base(self):
        repo, run = self.repo()
        for text in ("one", "two"):
            Path(repo, "a.txt").write_text(f"{text}\n")
            run("add", "a.txt")
            run("commit", "-q", "-m", text)
        base = run("rev-parse", "HEAD~1").stdout.strip()
        Path(repo, "a.txt").write_text("three\n")
        Path(repo, "new.txt").write_text("whole\nfile\n")
        shown = lambda **more: R.shown_diff({"shown": {"root": repo, "file": "a.txt", **more}})
        self.assertIn("-one\n+three", shown(mode="branch", base=base))
        for more in ({"mode": "uncommitted", "base": base}, {"mode": "branch"}, {"mode": "branch", "base": None},
                     {"mode": "branch", "base": "--output=x"}, {"mode": "branch", "base": base[:12]}, {"base": base}):
            self.assertIn("-two\n+three", shown(**more), more)
        self.assertEqual(shown(file="new.txt", mode="uncommitted"), "new file new.txt\n+whole\n+file")
        self.assertEqual(shown(file="none.txt", mode="branch", base=base), "")
        self.assertIsNone(shown(file="/a.txt"))
        self.assertFalse(Path(repo, "x").exists())


if __name__ == "__main__":
    unittest.main()
