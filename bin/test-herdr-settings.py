#!/usr/bin/env python3
"""Tests of bin/herdr-settings.py (the mods Settings, tab Orchestrator). Each case runs the script with its own app
home and state folder, and a fake Orchestrator provider. Run: python3 -B bin/test-herdr-settings.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
SCRIPT = os.path.join(HERE, "herdr-settings.py")


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self.tmp.name)
        self.app = os.path.join(self.root, "app")
        self.orc = os.path.join(self.root, "orc")
        os.makedirs(os.path.join(self.root, "state"))
        os.makedirs(os.path.join(self.orc, "bin"))
        self.env = {**os.environ, "HERDR_APP_HOME": self.app, "HERDR_STATE": os.path.join(self.root, "state")}
        self.dir = os.path.join(self.app, "data", "herdr-settings")

    def tearDown(self):
        self.tmp.cleanup()

    def provider(self, body):
        path = os.path.join(self.orc, "bin", "herdr-provider")
        with open(path, "w") as f:
            f.write("#!/bin/sh\n" + body + "\n")
        os.chmod(path, 0o755)

    def run_(self, *args):
        return subprocess.run([sys.executable, "-B", SCRIPT, *args], env=self.env, capture_output=True, text=True)

    def status(self):
        return json.loads(self.run_("status").stdout)

    def cache(self):
        with open(os.path.join(self.dir, "workflow.json")) as f:
            return json.load(f)

    def test_nothing_set(self):
        self.assertEqual(self.run_("get", "orchestrator-folder").stdout, "\n")
        self.assertEqual(self.status(), {"folder": "", "exists": False, "provider": False, "workflow": False, "error": ""})

    def test_set_a_missing_folder_is_refused(self):
        r = self.run_("set", "orchestrator-folder", os.path.join(self.root, "nope"))
        self.assertEqual(r.returncode, 1)
        self.assertFalse(os.path.exists(os.path.join(self.dir, "settings.json")))

    def test_set_caches_the_workflow_answer(self):
        self.provider('[ "$1" = workflow ] && echo \'{"integrationBranches": ["release"]}\'')
        r = self.run_("set", "orchestrator-folder", self.orc)
        self.assertEqual((r.returncode, r.stdout.strip(), r.stderr), (0, self.orc, ""))
        self.assertEqual(self.cache()["values"], {"integrationBranches": ["release"]})
        self.assertEqual(self.status(), {"folder": self.orc, "exists": True, "provider": True, "workflow": True, "error": ""})
        values = json.loads(self.run_("json").stdout)
        self.assertEqual((values["orchestratorDir"], values["integrationBranches"]), (self.orc, ["release"]))

    def test_folder_without_provider_or_with_a_failing_one(self):
        r = self.run_("set", "orchestrator-folder", self.orc)
        self.assertEqual(r.returncode, 0)
        self.assertIn("no bin/herdr-provider", r.stderr)
        self.assertFalse(self.status()["provider"])
        self.provider('echo "broken" >&2; exit 4')
        self.assertIn("broken", self.run_("refresh").stderr)
        self.assertEqual(self.status()["error"], "broken")
        self.provider("echo '[1]'")
        self.run_("refresh")
        self.assertEqual(self.status()["error"], "workflow answer is not an object")

    def test_json_is_what_integration_py_prints(self):
        integration = [sys.executable, "-B", os.path.join(HERE, "integration.py"), "json"]
        self.provider("echo '{\"integrationBranches\": [\"caf\\u00e9\"]}'")
        for folder in ("", self.orc):
            if folder:
                self.run_("set", "orchestrator-folder", folder)
            r, want = self.run_("json"), subprocess.run(integration, env=self.env, capture_output=True, text=True)
            self.assertEqual((r.returncode, r.stdout, r.stderr), (0, want.stdout, ""))
            self.assertEqual(json.loads(r.stdout)["orchestratorDir"], folder)

    def test_clear_turns_it_off(self):
        self.provider("echo '{}'")
        self.run_("set", "orchestrator-folder", self.orc)
        self.assertEqual(self.run_("clear", "orchestrator-folder").returncode, 0)
        self.assertEqual(self.status()["folder"], "")
        self.assertFalse(os.path.exists(os.path.join(self.dir, "workflow.json")))
        self.assertEqual(json.loads(self.run_("json").stdout)["orchestratorSpaces"], [])

    def test_unknown_command(self):
        self.assertEqual(self.run_("set", "colour", "red").returncode, 2)


if __name__ == "__main__":
    unittest.main()
