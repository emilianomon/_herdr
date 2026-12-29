#!/usr/bin/env python3
"""Checks of bin/tab-name.py and bin/tab-order.py. Run: python3 -B bin/test-tab-name.py"""
import contextlib
import importlib.util
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


N = load("tab_name", "tab-name.py")
O = load("tab_order", "tab-order.py")


def ls():
    return {"spaces": [
        {"id": "sp1", "name": "[acme1] login", "tabs": [
            {"id": "tbO", "name": "login", "terminals": [{"terminal": "orc", "app": "claude-code"}]},
            {"id": "tbA", "name": "acme-web-1", "terminals": [{"terminal": "w1", "app": "claude-code"}]},
            {"id": "tbB", "name": "[api] login form", "terminals": [{"terminal": "w2", "app": "codex"}]},
            {"id": "tbC", "name": "[web] app", "terminals": [{"terminal": "app1", "app": None}]},
            {"id": "tbD", "name": "[web] old form", "terminals": [{"terminal": "sh", "app": None}]},
        ]},
    ]}


def run(mod, argv, data):
    calls, out, err = [], io.StringIO(), io.StringIO()
    with patch.object(mod.session, "herdr_ls", return_value=data), \
            patch.object(mod.session, "do", side_effect=lambda c, **a: calls.append((c, a)) or {}), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = mod.main(argv)
    return code, calls, out.getvalue().strip(), err.getvalue().strip()


class TabNameTests(unittest.TestCase):
    def test_name_shape(self):
        self.assertEqual(N.tab_name("Fix the Login Form for mobile", "API"), "[api] fix login form")
        self.assertEqual(N.tab_name("the of", ""), "the of")
        self.assertEqual(N.tab_name("!!!", "x"), "")
        self.assertEqual(N.tab_name("review hooks", "[web] "), "[web] review hooks")

    def test_renames_once_with_the_prefix(self):
        code, calls, out, _ = run(N, ["--terminal", "w1", "--prefix", "web", "--title", "Signup page layout fixes"], ls())
        self.assertEqual(code, 0)
        self.assertEqual(out, "[web] signup page layout")
        self.assertEqual(calls, [("tab.rename", {"id": "tbA", "name": "[web] signup page layout"})])

    def test_same_name_renames_nothing(self):
        code, calls, out, _ = run(N, ["--terminal", "w2", "--prefix", "api", "--title", "login form"], ls())
        self.assertEqual((code, calls, out), (0, [], "[api] login form"))

    def test_a_title_another_agent_tab_holds_is_refused_whatever_its_prefix(self):
        code, calls, _, err = run(N, ["--terminal", "w1", "--prefix", "web", "--title", "login form"], ls())
        self.assertEqual((code, calls), (1, []))
        self.assertIn("login form", err)
        code, calls, _, _ = run(N, ["--terminal", "w1", "--title", "login"], ls())
        self.assertEqual((code, calls), (1, []))

    def test_app_and_shell_tabs_do_not_hold_a_title(self):
        for title in ("app", "old form"):
            code, calls, _, _ = run(N, ["--terminal", "w1", "--prefix", "web", "--title", title], ls())
            self.assertEqual(code, 0)
            self.assertEqual(len(calls), 1)

    def test_refusals(self):
        self.assertEqual(run(N, ["--terminal", "box/w1", "--title", "x"], ls())[0], 1)
        self.assertEqual(run(N, ["--terminal", "nope", "--title", "x"], ls())[0], 1)
        self.assertEqual(run(N, ["--terminal", "w1", "--title", "  "], ls())[0], 1)
        self.assertEqual(run(N, ["--terminal", "w1", "--title", "x"], None)[0], 1)

    def test_from_prompt_takes_the_prompt_title(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(N, "__file__", str(Path(folder, "tab-name.py"))):
            Path(folder, "prompt-title.py").write_text(
                "def collect(terms):\n    return {t: {'title': 'Add retry to uploads', 'prompt': 'p'} for t in terms if t == 'w1'}\n")
            code, calls, out, _ = run(N, ["--terminal", "w1", "--from-prompt"], ls())
            self.assertEqual((code, out, calls[0][1]["id"]), (0, "add retry uploads", "tbA"))
            code, calls, _, err = run(N, ["--terminal", "w2", "--from-prompt"], ls())
            self.assertEqual((code, calls, err), (1, [], "error: no title (no first prompt yet, or an empty --title)"))


class TabOrderTests(unittest.TestCase):
    def test_wanted_keeps_pins_first_then_the_list_then_the_rest(self):
        ids = ["a", "b", "c", "d", "e"]
        self.assertEqual(O.wanted(ids, ["d", "x", "d", "b"], {"c"}), ["c", "d", "b", "a", "e"])
        self.assertEqual(O.wanted(ids, ["c"], {"c"}), ["c", "a", "b", "d", "e"])

    def test_moves_reach_the_target(self):
        ids = ["a", "b", "c", "d", "e"]
        for target in (["c", "d", "b", "a", "e"], ["e", "d", "c", "b", "a"], list(ids)):
            now = list(ids)
            for m in O.moves(ids, target):
                now.remove(m["id"])
                now.insert(m["index"] - 1, m["id"])
            self.assertEqual(now, target)
        self.assertEqual(O.moves(ids, list(ids)), [])

    def test_main_moves_the_tabs_of_the_space_by_name(self):
        with patch.object(O, "pinned_ids", return_value={"tbO"}):
            code, calls, out, _ = run(O, ["--space", "[acme1] login", "--order", "tbB,tbA"], ls())
        self.assertEqual(code, 0)
        self.assertEqual(calls, [("tab.move", {"id": "tbB", "index": 2})])
        self.assertIn('"tbB"', out)

    def test_unknown_space(self):
        with patch.object(O, "pinned_ids", return_value=set()):
            self.assertEqual(run(O, ["--space", "nope", "--order", "a"], ls())[0], 1)


if __name__ == "__main__":
    unittest.main()
