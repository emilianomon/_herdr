#!/usr/bin/env python3
"""bin/tab-namer-install.sh into an app folder of its own, and the layout, key and window rows of bin/setup-check.sh on the result.
Run: python3 bin/test-install.py"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

BIN = Path(__file__).resolve().parent
MODS = sorted(p.parent.name for p in BIN.parent.glob("herdr-mods/*/mod.json"))
REMOVED = ("browser-tabs", "herdr-files", "herdr-board", "herdr-changes", "herdr-agents")
CHECK = (BIN / "setup-check.sh").read_text()
ROWS = CHECK[CHECK.index("ok()"):CHECK.index("    # PERMANENT ORCHESTRATOR")] + "  fi\n}\ncheck\n"
HERDR_APP = """#!/bin/sh
echo "$*" >> "$CALLS"
[ "$1" != status ] || echo "$STATUS"
[ "$1 ${2##*/}" != "check $BROKEN" ]
"""


def shipped_layout():
    spec = importlib.util.spec_from_file_location("layout_tests", BIN / "test-herdr-layout.py")
    tests = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tests)
    return json.dumps(tests.sheet_layout())


class Install(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.tmp, cls.installed = Path(tmp.name), Path(tmp.name, "app folder")
        for folder in (*(f"mods/{mod}" for mod in (*REMOVED, "my-own")), "data/git-graph/prompt", "data/herdr-settings"):
            (cls.installed / folder).mkdir(parents=True)
        (cls.installed / "data/herdr-settings/workflow.json").write_text("{}")
        (cls.installed / "layouts").mkdir()
        (cls.installed / "layouts/main.json").write_text(shipped_layout())
        (cls.tmp / "tools").mkdir()
        (cls.tmp / "tools/python3").symlink_to(sys.executable)
        (cls.tmp / "tools/herdr-app").write_text(HERDR_APP)
        (cls.tmp / "tools/herdr-app").chmod(0o755)
        cls.first, cls.calls = cls.install(cls.installed)

    @classmethod
    def install(cls, app, status='{"errors": []}', broken=""):
        calls = cls.tmp / "calls"
        calls.write_text("")
        r = subprocess.run(["bash", str(BIN / "tab-namer-install.sh")], capture_output=True, text=True, env={
            "PATH": f"{cls.tmp / 'tools'}{os.pathsep}{os.defpath}", "HOME": str(cls.tmp), "HERDR_APP_HOME": str(app), "HERDR_STATE": str(cls.tmp),
            "CALLS": str(calls), "STATUS": status, "BROKEN": broken, "PYTHONDONTWRITEBYTECODE": "1"})
        return r, calls.read_text().replace(str(app), "<app>").splitlines()

    def copy(self):
        app = self.tmp / self.id()
        shutil.copytree(self.installed, app)
        return app

    def rows(self, app, status=""):
        script = f'HERDR_DIR="$1" APP_HOME="$2" HOME="$2" HC=true HERDR_APP="$3" CALLS=/dev/null STATUS="$4"; export CALLS STATUS\n{ROWS}'
        r = subprocess.run(["bash", "-uo", "pipefail", "-c", script, "-", str(BIN.parent), str(app), str(self.tmp / "tools/herdr-app"), status],
                           capture_output=True, text=True)
        self.assertEqual(r.stderr, "")
        lines = r.stdout.splitlines()
        return lines[next(i for i, line in enumerate(lines) if "responsive" in line and "mod " not in line):]

    def test_the_layout_shows_and_every_mod_is_checked(self):
        self.assertEqual((self.first.returncode, self.first.stderr), (0, ""))
        self.assertEqual(self.calls[:3], ["status", "do layout.switch --name herdr", "status"])
        self.assertEqual(sorted(self.calls[3:]), [f"check <app>/mods/{mod}" for mod in MODS])
        self.assertEqual(sorted(p.name for p in (self.installed / "mods").iterdir()), sorted([*MODS, "my-own"]))
        self.assertFalse((self.installed / "data/git-graph/prompt").exists())
        self.assertFalse((self.installed / "data/herdr-settings/workflow.json").exists())

    def test_a_mod_in_error_loads_again_and_a_failed_check_stops(self):
        app = self.copy()
        for mod in REMOVED:
            shutil.copytree(app / "mods/mem-guard", app / "mods" / mod)
        for mod in (*MODS, *REMOVED):
            os.utime(app / "mods" / mod / "main.js", (1, 1))
        broken = ["layout: x", *(f"mod {mod}: broken" for mod in ("herdr-tabs", "my-own", "herdr-board", "herdr-files"))]
        r, calls = self.install(app, json.dumps({"errors": broken}), "herdr-spaces")
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(calls[-1], "check <app>/mods/herdr-spaces")
        self.assertEqual([line for line in r.stdout.splitlines() if line.endswith("loaded again")], ["mod herdr-tabs in error: loaded again"])
        self.assertEqual([p.parent.name for p in sorted(app.glob("mods/*/main.js")) if p.stat().st_mtime != 1], ["herdr-tabs"])
        self.assertEqual([mod for mod in REMOVED if (app / "mods" / mod).exists()], ["herdr-changes", "herdr-agents"])

    def test_an_install_that_stops_keeps_a_waiting_prompt_and_your_keys(self):
        app = self.copy()
        (app / "mods/herdr-board").mkdir()
        (app / "data/git-graph/prompt").mkdir()
        (app / "data/git-graph/prompt/t1.unsent").write_text("x")
        (app / "keys.json").write_text("{")
        r, calls = self.install(app)
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual((calls, (app / "keys.json").read_text()), ([], "{"))
        self.assertTrue((app / "data/git-graph/prompt/t1.unsent").exists())
        self.assertFalse((app / "mods/herdr-board").exists())

    def test_a_failed_copy_still_refreshes_the_workflow_values(self):
        app = self.copy()
        (app / "data/herdr-settings/workflow.json").write_text("{}")
        (app / "mods/herdr-tabs/main.js").unlink()
        (app / "mods/herdr-tabs/main.js").mkdir()
        r, calls = self.install(app)
        self.assertIn("❌ mod files: ", r.stderr)
        self.assertEqual((r.returncode, calls), (1, []))
        self.assertFalse((app / "data/herdr-settings/workflow.json").exists())

    def test_an_install_passes_every_row(self):
        rows = self.rows(self.installed, '{"layout": "herdr", "errors": []}')
        self.assertEqual([row for row in rows if not row.startswith("✅ ")], [])
        self.assertEqual(rows[-2:], ["✅ window on layout herdr", "✅ no mod errors"])

    def test_an_empty_folder_fails_every_row(self):
        empty = self.rows(self.tmp / "nothing")
        self.assertEqual([row for row in empty if not row.startswith("❌ ")],
                         ["✅ layout herdr: no Browser panel block (removed)", "✅ no browser-tabs mod left", "✅ no herdr-board mod left",
                          "✅ layout herdr: no Git panel"])
        self.assertEqual(len(self.rows(self.installed)), len(empty))

    def test_what_an_older_install_left_is_named(self):
        app = self.copy()
        tree = json.loads((app / "layouts/herdr.json").read_text())
        tree["children"] += [{"id": "changes"}, {"id": "files"}, {"id": "graph"}, {"id": "browser", "content": {"mod": "browser-tabs"}}]
        (app / "layouts/herdr.json").write_text(json.dumps(tree, indent=2))
        for mod in ("browser-tabs", "herdr-board"):
            (app / "mods" / mod).mkdir()
        self.assertEqual([row for row in self.rows(app, '{"layout": "main", "errors": ["x", "y"]}') if not row.startswith("✅ ")],
                         ["❌ obsolete Diff layout block", "❌ obsolete Files panel (layout block or herdr-files mod)",
                          "❌ layout herdr: an old Browser panel block is left (bin/install.sh drops it)",
                          "❌ mod browser-tabs left (removed; bin/install.sh deletes it)",
                          "❌ mod herdr-board left (the Board, removed; bin/install.sh deletes it)", "❌ layout herdr: old Git panel block",
                          "❌ window on layout 'main', not herdr", "❌ 2 mod error(s) in herdr-app status"])

    def test_a_row_for_two_keys_needs_both(self):
        for keys in (("cmd-1", "ctrl-tab"), ("cmd-9", "ctrl-shift-tab")):
            app = self.copy()
            bound = json.loads((app / "keys.json").read_text())
            for key in keys:
                del bound["global"][key]
            (app / "keys.json").write_text(json.dumps(bound, indent=2))
            self.assertEqual([row for row in self.rows(app) if not row.startswith("✅ ")],
                             ["❌ cmd-1..9 not bound to herdr-tabs.tab-1..9", "❌ ctrl-tab / ctrl-shift-tab not bound to the tab switcher"])
            shutil.rmtree(app)


if __name__ == "__main__":
    unittest.main()
