#!/usr/bin/env python3
"""bin/tab-namer-install.sh into an app folder of its own, and the layout, key and window rows of bin/setup-check.sh on the result.
Run: python3 -B bin/test-install.py"""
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
        for folder in ("mods/my-own", "data/herdr-settings"):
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
        self.assertFalse((self.installed / "data/herdr-settings/workflow.json").exists())

    def test_a_mod_in_error_loads_again_and_a_failed_check_stops(self):
        app = self.copy()
        for mod in MODS:
            os.utime(app / "mods" / mod / "main.js", (1, 1))
        broken = ["layout: x", "mod herdr-tabs: broken", "mod my-own: broken"]
        r, calls = self.install(app, json.dumps({"errors": broken}), "herdr-spaces")
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(calls[-1], "check <app>/mods/herdr-spaces")
        self.assertEqual([line for line in r.stdout.splitlines() if line.endswith("loaded again")], ["mod herdr-tabs in error: loaded again"])
        self.assertEqual([p.parent.name for p in sorted(app.glob("mods/*/main.js")) if p.stat().st_mtime != 1], ["herdr-tabs"])

    def test_an_install_that_stops_keeps_your_keys(self):
        app = self.copy()
        (app / "mods/pr-flow").mkdir()
        (app / "data/pr-flow").mkdir()
        (app / "data/pr-flow/store-1.json").write_text("{}")
        (app / "data/pr-flow.paused").write_text("")
        (app / "keys.json").write_text("{")
        r, calls = self.install(app)
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual((calls, (app / "keys.json").read_text()), ([], "{"))
        self.assertEqual([*app.glob("mods/pr-flow"), *app.glob("data/pr-flow*")], [])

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

    def test_an_empty_folder_fails_every_row_but_those_of_the_removed_panel(self):
        empty = self.rows(self.tmp / "nothing")
        self.assertEqual([row for row in empty if not row.startswith("❌ ")], ["✅ layout herdr: no PR panel block", "✅ no pr-flow mod left"])
        self.assertEqual(len(self.rows(self.installed)), len(empty))

    def test_a_shipped_panel_left_in_the_layout_is_named(self):
        app = self.copy()
        tree = json.loads((app / "layouts/herdr.json").read_text())
        tree["children"] += [{"id": "changes"}, {"id": "files"}, {"id": "pr", "content": {"mod": "pr-flow"}}]
        (app / "layouts/herdr.json").write_text(json.dumps(tree, indent=2))
        (app / "mods/pr-flow").mkdir()
        self.assertEqual([row for row in self.rows(app, '{"layout": "main", "errors": ["x", "y"]}') if not row.startswith("✅ ")],
                         ["❌ obsolete Diff layout block", "❌ obsolete Files layout block",
                          "❌ layout herdr: an old PR panel block is left (bin/install.sh drops it)",
                          "❌ mod pr-flow left (the PR panel, removed; bin/install.sh deletes it)",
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
