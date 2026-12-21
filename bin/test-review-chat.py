#!/usr/bin/env python3
"""Checks of bin/review-chat.py (REVIEW CHAT). Run: python3 -B bin/test-review-chat.py"""
import importlib.util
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

HERDR = "/w/orchestrator"  # the Settings Orchestrator folder of these checks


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
            patch.object(R, "task_of", lambda name: {"slug": "mobile-layout"} if name == "[acme3] mobile layout" else None),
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


class OrchestratorTests(Base):
    def find(self, space, prefer=None):
        spaces = ls(self.root)["spaces"]
        return R.orchestrator_of(R.space_of(space, spaces), spaces, R.live_rows(), prefer)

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
        self.assertEqual(argv[argv.index("--permission-mode") + 1], "default")
        self.assertIn("--strict-mcp-config", argv)  # no MCP servers (browser and others)
        self.assertFalse([t for t in tools if t.startswith("Bash(git")])  # git only through `review-chat.py git`
        ctx = json.loads(Path(self.root, "spT", "context.json").read_text())
        self.assertEqual((ctx["orchestrator"], ctx["task"]), ("tOrc", "mobile-layout"))

    def test_plain_space_name_outside_a_prefixed_space(self):
        seen = {}
        with patch.object(R.S, "sh", side_effect=lambda argv, timeout=30: seen.setdefault("argv", argv) and (0, '{"address":"tN"}', "")):
            R.ensure("spN")
        self.assertEqual(seen["argv"][seen["argv"].index("--name") + 1], "notes-review-chat")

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


class ContextTests(Base):
    def test_shown_branch_diff_since_base(self):
        repo = os.path.join(self.tmp.name, "repo")
        os.makedirs(repo)
        run = lambda *a: subprocess.run(["git", "-C", repo, *a], capture_output=True, check=True, text=True)
        run("init", "-q")
        run("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "base")
        base = run("rev-parse", "HEAD").stdout.strip()
        Path(repo, "a.txt").write_text("hello\n")
        run("add", "a.txt")
        run("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "add")
        os.makedirs(os.path.join(self.root, "spT"))
        R.write_json(os.path.join(self.root, "spT", "context.json"),
                     {"shown": {"root": repo, "file": "a.txt", "mode": "branch", "base": base}})
        out = R.context("spT")
        self.assertIn("+hello", out)
        R.write_json(os.path.join(self.root, "spT", "context.json"),
                     {"shown": {"root": repo, "file": "../etc/passwd", "mode": "uncommitted"}})
        self.assertIn("No file shown", R.context("spT"))


if __name__ == "__main__":
    unittest.main()
