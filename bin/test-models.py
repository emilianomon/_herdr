#!/usr/bin/env python3
import contextlib
import io
import json
import os
import re
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch

import models as M

VALUES = {"model": "gpt-6.2-astra", "model_reasoning_effort": "high"}


class AliasTests(unittest.TestCase):
    def test_aliases_and_specific_ids(self):
        for alias in ("opus", "Sonnet", "haiku[1m]", "best", "default", "opusplan", "fable"):
            self.assertTrue(M.is_alias(alias), alias)
        for model in ("claude-opus-5-5", "claude-haiku-5-5", "gpt-6.2-astra", None):
            self.assertFalse(M.is_alias(model), model)


class RoleTests(unittest.TestCase):
    def test_agents_use_priority_slots_and_routines_use_cheap_pair(self):
        data = M.load()
        self.assertEqual(M.default_for("claude"), data["p1Model"])
        self.assertEqual(M.default_for("codex"), data["p2Model"])
        self.assertIsNone(M.default_for("grok"))
        self.assertEqual(M.harness_args("grok"), [])
        self.assertEqual(M.cheap_args(), ["--model", data["cheapModel"]["model"], "--effort", data["cheapModel"]["effort"]])
        self.assertNotEqual(data["cheapFallbackModel"]["model"], M.default_for("codex")["model"])

    def test_cheap_args_leave_effort_out_when_unset(self):
        data = M.load()
        del data["cheapModel"]["effort"]
        with patch.object(M, "load", return_value=data):
            self.assertEqual(M.cheap_args(), ["--model", data["cheapModel"]["model"]])

    def test_cheap_fallback_is_required_and_rejects_aliases(self):
        data = M.load()
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder, "models.json")
            del data["cheapFallbackModel"]
            path.write_text(json.dumps(data))
            with patch.object(M, "FILE", str(path)):
                with self.assertRaisesRegex(ValueError, "cheapFallbackModel needs"):
                    M.load()
                data["cheapFallbackModel"] = {"harness": "codex", "model": "default"}
                path.write_text(json.dumps(data))
                with self.assertRaisesRegex(ValueError, "cheapFallbackModel.*alias"):
                    M.load()


class CodexConfigTests(unittest.TestCase):
    def keys(self, text):
        return [(key, value) for _, key, value in M.codex_top_level(text)]

    def test_replaces_top_level_keys_only(self):
        text = '# c\nmodel = "x"\nfoo = 1\n[a]\nmodel = "keep"\n'
        self.assertEqual(M.codex_set(text, VALUES), 'model_reasoning_effort = "high"\n# c\nmodel = "gpt-6.2-astra"\nfoo = 1\n[a]\nmodel = "keep"\n')

    def test_other_forms_of_the_same_value_match(self):
        for text in ("model = 'gpt-6.2-astra'\n", 'model="gpt-6.2-astra" # pin\n', '"model" = "gpt-6.2-astra"\r\n', '﻿model = "gpt-6.2-astra"\n'):
            self.assertEqual(self.keys(text), [("model", "gpt-6.2-astra")], repr(text))

    def test_quoted_key_and_crlf_are_replaced_in_place(self):
        self.assertEqual(M.codex_set('"model" = "old"\r\nx = 1\r\n', {"model": "new"}), 'model = "new"\r\nx = 1\r\n')

    def test_nested_array_and_multiline_string_are_skipped(self):
        text = 'notify = [\n  ["a"],\n]\ninstructions = """\nmodel = keep\n"""\nmodel = "old"\n[t]\n'
        self.assertEqual(self.keys(text), [("notify", None), ("instructions", None), ("model", "old")])
        self.assertIn("model = keep\n", M.codex_set(text, {"model": "new"}))


# Keys another tool writes (an Orchestrator's settings script): models.py sync-user never adds, changes or drops them.
ORC_KEYS = {"permissions": {"allow": ["mcp__acme-mcp", "Edit(//x/.session/reports/**)"]},
            "hooks": {"PermissionRequest": [{"matcher": "^mcp__acme-mcp__.*$", "hooks": [{"type": "command", "command": "x"}]}]}}


PLAN_OFF = {"cc-plugin-plan@builtin": False}
SUGGEST_OFF = {"promptSuggestionEnabled": False}


class SyncTests(unittest.TestCase):
    def test_plan_plugin_off(self):
        claude = {"harness": "claude", "model": "claude-opus-5-5"}
        data = {"p1Model": claude, "p2Model": claude}
        with tempfile.TemporaryDirectory() as folder:
            settings = Path(folder, "settings.json")
            base = {"model": "claude-opus-5-5", **ORC_KEYS, **SUGGEST_OFF}
            with patch.object(M, "CLAUDE_SETTINGS", str(settings)), patch.object(M, "CODEX_CONFIG", str(Path(folder, "none.toml"))), \
                    patch.object(M, "load", return_value=data):
                settings.write_text(json.dumps({**base, "enabledPlugins": {"x@y": False, "cc-plugin-plan@builtin": True}}))
                self.assertEqual([ok for ok, _ in M.sync_user(check=True)], [True, False, True])
                self.assertEqual(json.loads(settings.read_text())["enabledPlugins"]["cc-plugin-plan@builtin"], True)
                self.assertEqual([ok for ok, _ in M.sync_user()], [True] * 3)
                self.assertEqual(json.loads(settings.read_text()), {**base, "enabledPlugins": {"x@y": False, **PLAN_OFF}})
                settings.write_text(json.dumps({**base, "enabledPlugins": ["cc-plugin-plan@builtin"]}))
                rows = M.sync_user()
                self.assertEqual([ok for ok, _ in rows], [True, False, True])
                self.assertIn("not an object", rows[1][1])
                self.assertEqual(json.loads(settings.read_text())["enabledPlugins"], ["cc-plugin-plan@builtin"])
            self.assertFalse(Path(folder, "none.toml").exists())

    def test_writes_once_and_keeps_file_mode(self):
        data = {"p1Model": {"harness": "claude", "model": "claude-opus-5-5"}, "p2Model": {"harness": "codex", "model": "gpt-6.2-astra", "effort": "high"}}
        with tempfile.TemporaryDirectory() as folder:
            settings, config = Path(folder, "settings.json"), Path(folder, "config.toml")
            settings.write_text('{"other": 1}')
            config.write_text('model = "old"\n[t]\nk = 1\n')
            os.chmod(config, 0o600)
            with patch.object(M, "CLAUDE_SETTINGS", str(settings)), patch.object(M, "CODEX_CONFIG", str(config)), \
                    patch.object(M, "load", return_value=data):
                self.assertEqual([ok for ok, _ in M.sync_user(check=True)], [False] * 4)
                self.assertEqual([ok for ok, _ in M.sync_user()], [True] * 4)
                self.assertEqual([ok for ok, _ in M.sync_user(check=True)], [True] * 4)
            self.assertEqual(json.loads(settings.read_text()), {"other": 1, "model": "claude-opus-5-5", "enabledPlugins": PLAN_OFF, **SUGGEST_OFF})
            self.assertEqual(config.read_text(), 'model_reasoning_effort = "high"\nmodel = "gpt-6.2-astra"\n[t]\nk = 1\n')
            self.assertEqual(stat.S_IMODE(config.stat().st_mode), 0o600)

    def test_claude_auto_compact_window(self):
        claude = {"harness": "claude", "model": "claude-opus-5-5"}
        data = {"p1Model": claude, "p2Model": claude, "claudeAutoCompactWindow": 300000}
        with tempfile.TemporaryDirectory() as folder:
            settings = Path(folder, "settings.json")
            settings.write_text(json.dumps({"model": "claude-opus-5-5", "autoCompactEnabled": False, "other": 1,
                                            "modelSettings": {"claude-opus-5-5": {"effortLevel": "xhigh", "autoCompactWindow": "auto"}},
                                            "permissions": ORC_KEYS["permissions"]}))
            with patch.object(M, "CLAUDE_SETTINGS", str(settings)), patch.object(M, "CODEX_CONFIG", str(Path(folder, "none.toml"))), \
                    patch.object(M, "load", return_value=data):
                self.assertEqual([ok for ok, _ in M.sync_user(check=True)], [True, False, False, False])
                self.assertEqual([ok for ok, _ in M.sync_user()], [True] * 4)
                self.assertEqual([ok for ok, _ in M.sync_user(check=True)], [True] * 4)
                self.assertEqual(json.loads(settings.read_text()), {
                    "model": "claude-opus-5-5", "autoCompactEnabled": True, "autoCompactWindow": 300000, "other": 1,
                    "enabledPlugins": PLAN_OFF, **SUGGEST_OFF,
                    "modelSettings": {"claude-opus-5-5": {"effortLevel": "xhigh"}}, "permissions": ORC_KEYS["permissions"]})
                for bad in (99999, "300k", True):
                    with patch.object(M, "load", return_value={**data, "claudeAutoCompactWindow": bad}):
                        self.assertEqual([ok for ok, _ in M.sync_user()], [True, False, True, True], bad)
            self.assertFalse(Path(folder, "none.toml").exists())

    def test_claude_effort(self):
        claude = {"harness": "claude", "model": "claude-opus-5-5", "effort": "high"}
        data = {"p1Model": claude, "p2Model": claude, "cheapModel": {"harness": "claude", "model": "claude-haiku-6"},
                "cheapFallbackModel": {"harness": "codex", "model": "gpt-6-luna"}}
        with tempfile.TemporaryDirectory() as folder:
            settings = Path(folder, "settings.json")
            settings.write_text(json.dumps({"model": "claude-opus-5-5", "effortLevel": "medium", "other": 1,
                                            "modelSettings": {"claude-opus-5-5": {"effortLevel": "xhigh"}, "claude-haiku-5-5": {}},
                                            **ORC_KEYS}))
            with patch.object(M, "CLAUDE_SETTINGS", str(settings)), patch.object(M, "CODEX_CONFIG", str(Path(folder, "none.toml"))), \
                    patch.object(M, "load", return_value=data):
                self.assertEqual([ok for ok, _ in M.sync_user(check=True)], [True, False, False, False])
                self.assertEqual([ok for ok, _ in M.sync_user()], [True] * 4)
                self.assertEqual([ok for ok, _ in M.sync_user(check=True)], [True] * 4)
            self.assertEqual(json.loads(settings.read_text()), {
                "model": "claude-opus-5-5", "effortLevel": "high", "other": 1, "enabledPlugins": PLAN_OFF, **SUGGEST_OFF,
                "modelSettings": {"claude-opus-5-5": {"effortLevel": "high"}, "claude-haiku-5-5": {"effortLevel": "high"},
                                  "claude-haiku-6": {"effortLevel": "high"}}, **ORC_KEYS})

    def test_codex_args_approve_mcp_tools_only_when_the_server_exists(self):
        acme = ["-c", 'mcp_servers.acme-mcp.default_tools_approval_mode="approve"']
        chrome = ["-c", 'mcp_servers.chrome-devtools.default_tools_approval_mode="approve"']
        data = {"p1Model": {"harness": "codex", "model": "gpt-6.2-sol"}}
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder, "config.toml")
            with patch.object(M, "CODEX_CONFIG", str(config)), patch.object(M, "load", return_value=data), \
                    patch.object(M, "PROMPT_FREE_MCP", ("acme-mcp", "chrome-devtools")):
                self.assertEqual(M.harness_args("codex"), ["-m", "gpt-6.2-sol"])
                config.write_text('# >>> acme-mcp >>>\n[mcp_servers.acme-mcp] # x\nurl = "https://x"\n# <<< acme-mcp <<<\n')
                self.assertEqual(M.harness_args("codex"), ["-m", "gpt-6.2-sol"] + acme)
                self.assertEqual(M.harness_args("codex", ["-p", "fast"]), acme)
                self.assertEqual(M.harness_args("codex", ["-m", "x"] + acme), [])
                config.write_text(config.read_text() + '[mcp_servers.chrome-devtools]\ncommand = "npx"\n')
                self.assertEqual(M.harness_args("codex"), ["-m", "gpt-6.2-sol"] + acme + chrome)
                self.assertEqual(M.harness_args("codex", ["-m", "x"] + chrome), acme)
                config.write_text('[mcp_servers.acme-mcp-other]\nurl = "y"\n[mcp_servers.chrome-devtools-x]\n')
                self.assertEqual(M.harness_args("codex"), ["-m", "gpt-6.2-sol"])
            with patch.object(M, "CODEX_CONFIG", str(config)), patch.object(M, "load", return_value={"p1Model": {"harness": "claude", "model": "claude-opus-5-5"}}):
                config.write_text('[mcp_servers.chrome-devtools]\n')
                self.assertEqual(M.harness_args("claude"), ["--model", "claude-opus-5-5"])

class SyncAgentsTests(unittest.TestCase):
    def test_writes_reviewer_models_once_and_checks_them(self):
        data = {"claudeReviewModel": {"harness": "claude", "model": "claude-sonnet-5-5", "effort": "high"},
                "codexReviewModel": {"harness": "codex", "model": "gpt-6.2-sol", "effort": "high"},
                "p1Model": {"harness": "claude", "model": "claude-opus-5-5"}, "p2Model": {"harness": "codex", "model": "gpt-6.2-astra"}}
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, ".claude/agents").mkdir(parents=True)
            Path(folder, ".codex/agents").mkdir(parents=True)
            claude = Path(folder, ".claude/agents/bug-finder.md")
            codex = Path(folder, ".codex/agents/bug-finder.toml")
            claude.write_text("---\nname: bug-finder\nmodel: inherit\n---\n\nmodel: body stays\n")
            codex.write_text('name = "bug-finder"\ndeveloper_instructions = """\nmodel = "keep"\n"""\n')
            with patch.object(M, "FILE", str(Path(folder, "models.json"))), patch.object(M, "load", return_value=data):
                self.assertEqual([ok for ok, _ in M.sync_agents(check=True)], [False, False])
                self.assertEqual([ok for ok, _ in M.sync_agents()], [True, True])
                self.assertEqual([ok for ok, _ in M.sync_agents(check=True)], [True, True])
            self.assertEqual(claude.read_text(), "---\nname: bug-finder\nmodel: claude-sonnet-5-5\neffort: high\n---\n\nmodel: body stays\n")
            self.assertEqual(codex.read_text(), 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\nname = "bug-finder"\n'
                             'developer_instructions = """\nmodel = "keep"\n"""\n')

    def test_impartiality_check_takes_its_own_claude_slot(self):
        data = {"claudeReviewModel": {"harness": "claude", "model": "claude-opus-5-5", "effort": "high"},
                "codexReviewModel": {"harness": "codex", "model": "gpt-6.2-sol", "effort": "high"},
                "claudeImpartialityModel": {"harness": "claude", "model": "claude-sonnet-5-6", "effort": "medium"}}
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, ".claude/agents").mkdir(parents=True)
            Path(folder, ".codex/agents").mkdir(parents=True)
            files = {name: Path(folder, name) for name in (".claude/agents/bug-finder.md", ".claude/agents/impartiality-check.md",
                                                           ".codex/agents/bug-finder.toml", ".codex/agents/impartiality-check.toml")}
            for name, path in files.items():
                path.write_text("---\nname: x\n---\n\nbody\n" if name.endswith(".md") else 'name = "x"\n')
            with patch.object(M, "FILE", str(Path(folder, "models.json"))), patch.object(M, "load", return_value=data):
                self.assertEqual([ok for ok, _ in M.sync_agents(check=True)], [False, False, False])
                rows = M.sync_agents()
                self.assertEqual([label for _, label in rows], ["claude reviewer roles claude-opus-5-5 high",
                                                                "claude impartiality-check claude-sonnet-5-6 medium",
                                                                "codex reviewer roles gpt-6.2-sol high"])
                self.assertEqual([ok for ok, _ in M.sync_agents(check=True)], [True, True, True])
            self.assertIn("model: claude-opus-5-5\neffort: high\n", files[".claude/agents/bug-finder.md"].read_text())
            self.assertIn("model: claude-sonnet-5-6\neffort: medium\n", files[".claude/agents/impartiality-check.md"].read_text())
            for name in (".codex/agents/bug-finder.toml", ".codex/agents/impartiality-check.toml"):
                self.assertTrue(files[name].read_text().startswith('model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\n'))

    def test_empty_role_folders_still_report_each_harness(self):
        data = {"claudeReviewModel": {"harness": "claude", "model": "claude-opus-5-5", "effort": "high"},
                "codexReviewModel": {"harness": "codex", "model": "gpt-6.2-sol", "effort": "high"},
                "claudeImpartialityModel": {"harness": "claude", "model": "claude-sonnet-5-6", "effort": "high"}}
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, ".claude/agents").mkdir(parents=True)
            Path(folder, ".codex/agents").mkdir(parents=True)
            with patch.object(M, "load", return_value=data):
                self.assertEqual(M.sync_agents(check=True, root=folder), [(True, "claude reviewer roles claude-opus-5-5 high"),
                                                                          (True, "codex reviewer roles gpt-6.2-sol high")])

    def test_role_without_frontmatter_is_refused(self):
        with self.assertRaises(ValueError):
            M.claude_role_set("no frontmatter\n", "m", "high")


class SyncCommandTests(unittest.TestCase):
    def sync(self, *argv, rows=((True, "one"), (True, "two")), error=None):
        calls, out = [], io.StringIO()

        def recorder(name):
            def run(check=False, root=None):
                calls.append((name, check, root))
                if error:
                    raise error
                return list(rows)
            return run
        with patch.object(M, "sync_user", recorder("user")), patch.object(M, "sync_agents", recorder("agents")), \
                contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as end:
            M.main(list(argv))
        return calls, out.getvalue(), end.exception.code

    def test_each_command_runs_its_sync_once_and_prints_the_rows(self):
        for argv, call in ((["sync-user"], ("user", False, None)), (["sync-user", "--check"], ("user", True, None)),
                           (["sync-agents"], ("agents", False, None)), (["sync-agents", "--check"], ("agents", True, None)),
                           (["sync-agents", "--dir", "/home"], ("agents", False, "/home")),
                           (["sync-agents", "--check", "--dir", "home"], ("agents", True, os.path.abspath("home")))):
            self.assertEqual(self.sync(*argv), ([call], "✅ one\n✅ two\n", 0))
            self.assertEqual(self.sync(*argv, rows=((True, "one"), (False, "two")))[1:], ("✅ one\n❌ two\n", 1))

    def test_a_failed_sync_is_one_row(self):
        for argv, what in ((["sync-user"], "user CLI default models"), (["sync-agents"], "reviewer roles"), (["sync-agents", "--dir", "/x"], "reviewer roles")):
            self.assertEqual(self.sync(*argv, error=ValueError("no slot"))[1:], (f"❌ {what}: no slot\n", 1))

    def test_other_arguments_print_the_usage(self):
        for argv in (["sync-user", "--dir", "/x"], ["sync-agents", "--dir"], ["sync-agents", "--dir", "/x", "--check"], ["sync-agents", "x", "--dir", "/x"], ["sync-agents", "/x"], ["sync"], []):
            self.assertEqual(self.sync(*argv), ([], "", M.__doc__), argv)


class HarnessTests(unittest.TestCase):
    def test_no_usage_table(self):
        """NO AUTO HARNESS SWITCH: models.py no longer picks a harness from usage."""
        for name in ("choose", "over_limit", "readings", "peak", "USAGE_AT", "ROUTING_THRESHOLDS"):
            self.assertFalse(hasattr(M, name), name)

    def test_js_harness_list_matches(self):
        js = Path(__file__).resolve().parent.parent.joinpath("herdr-mods/terminal-icon.js").read_text()
        rows = re.findall(r'^  (\w+): \{ label: "([^"]+)", launcher: "([^"]+)", apps: \[([^\]]*)\] \},$', js, re.M)
        self.assertEqual({key: {"label": label, "launcher": launcher, "apps": tuple(re.findall(r'"([^"]+)"', apps))}
                          for key, label, launcher, apps in rows}, M.HARNESSES)

    def test_harness_names(self):
        self.assertEqual([M.harness_of_app(n) for n in ("claude-code", "Claude Code", "codex", "grok", "zsh", None)],
                         ["claude", "claude", "codex", None, None, None])


if __name__ == "__main__":
    unittest.main()
