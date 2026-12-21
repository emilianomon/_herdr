#!/usr/bin/env python3
"""Tests of bin/integration.py (INTEGRATION CONTRACT): what Herdr derives from the Settings Orchestrator folder.
Each case runs the script in a child process with its own app home and state folder. Run: python3 -B bin/test-integration.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.realpath(__file__))
SCRIPT = os.path.join(HERE, "integration.py")


class IntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.realpath(self.tmp.name)
        self.app = os.path.join(self.root, "app")
        self.state = os.path.join(self.root, "state")
        self.orc = os.path.join(self.root, "work", "my-orc")
        os.makedirs(os.path.join(self.app, "data", "herdr-settings"))
        os.makedirs(self.state)
        os.makedirs(os.path.join(self.orc, "bin"))

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, name, data):
        path = os.path.join(self.app, "data", "herdr-settings", name)
        with open(path, "w") as f:
            json.dump(data, f)

    def values(self):
        env = {**os.environ, "HERDR_APP_HOME": self.app, "HERDR_STATE": self.state}
        out = subprocess.run([sys.executable, "-B", SCRIPT, "json"], env=env, capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    def test_no_folder_turns_every_orchestrator_value_off(self):
        v = self.values()
        self.assertEqual((v["orchestratorDir"], v["providerBin"], v["orchestratorSpaces"], v["orchestratorHomes"]),
                         ("", "", [], []))
        self.assertEqual(v["protectedBranches"], ["main", "master"])
        self.assertEqual((v["integrationBranches"], v["projectIcons"], v["appSpacePrefixes"]), ([], {}, []))
        self.assertEqual(v["herdrState"], self.state)

    def test_folder_gives_space_provider_and_workspace(self):
        self.write("settings.json", {"orchestratorFolder": self.orc})
        v = self.values()
        self.assertEqual(v["orchestratorDir"], self.orc)
        self.assertEqual(v["orchestratorSpaces"], ["my-orc"])
        self.assertEqual(v["providerBin"], os.path.join(self.orc, "bin", "herdr-provider"))
        self.assertEqual(v["workspace"], os.path.dirname(self.orc))
        self.assertEqual(v["orchestratorHomes"], [self.orc])

    def test_cached_workflow_of_the_same_folder_is_used(self):
        self.write("settings.json", {"orchestratorFolder": self.orc})
        self.write("workflow.json", {"folder": self.orc, "values": {
            "integrationBranches": ["release"], "orchestratorSpaces": ["Orchestrator"], "faviconsDir": "favicons",
            "reportDir": ".session/reports",
            "orchestratorHomes": ["../old-orc"], "appSpacePrefixes": ["_apps-", 3], "projectIcons": {"ac": "acme", "x": 1},
            "protectedBranches": "main"}})
        v = self.values()
        self.assertEqual(v["integrationBranches"], ["release"])
        self.assertEqual(v["orchestratorSpaces"], ["my-orc", "orchestrator"])
        self.assertEqual(v["faviconsDir"], os.path.join(self.orc, "favicons"))
        self.assertEqual(v["reportDir"], os.path.join(self.orc, ".session", "reports"))
        self.assertEqual(v["orchestratorHomes"], [self.orc, os.path.join(self.root, "work", "old-orc")])
        self.assertEqual(v["appSpacePrefixes"], ["_apps-"])
        self.assertEqual(v["projectIcons"], {"ac": "acme"})
        self.assertEqual(v["protectedBranches"], ["main", "master"])

    def test_cache_of_another_folder_is_ignored(self):
        self.write("settings.json", {"orchestratorFolder": self.orc})
        self.write("workflow.json", {"folder": "/elsewhere", "values": {"integrationBranches": ["release"]}})
        self.assertEqual(self.values()["integrationBranches"], [])

    def test_older_registration_is_read_only_while_no_setting_exists(self):
        with open(os.path.join(self.state, "integration.local.json"), "w") as f:
            json.dump({"orchestratorDir": self.orc}, f)
        self.assertEqual(self.values()["orchestratorDir"], self.orc)
        self.write("settings.json", {"orchestratorFolder": ""})
        self.assertEqual(self.values()["orchestratorDir"], "")


class ProviderTests(unittest.TestCase):
    def test_provider_json(self):
        sys.path.insert(0, HERE)
        import integration
        with tempfile.TemporaryDirectory() as d:
            bin_ = os.path.join(d, "herdr-provider")
            with open(bin_, "w") as f:
                f.write('#!/bin/sh\n[ "$1" = ok ] && echo \'{"a": 1}\' && exit 0\n[ "$1" = text ] && echo hi && exit 0\nexit 3\n')
            os.chmod(bin_, 0o755)
            self.assertEqual(integration.provider(["ok"], path=bin_)[0], 0)
            orig = integration.PROVIDER
            try:
                integration.PROVIDER = bin_
                self.assertEqual(integration.provider_json(["ok"]), {"a": 1})
                self.assertEqual(integration.provider_json(["text"], "bad"), "bad")
                self.assertEqual(integration.provider_json(["fail"], "bad"), "bad")
                integration.PROVIDER = ""
                self.assertEqual(integration.provider(["ok"])[0], 127)
                self.assertEqual(integration.provider_json(["ok"], "none"), "none")
            finally:
                integration.PROVIDER = orig

    def test_in_orchestrator_home(self):
        sys.path.insert(0, HERE)
        import integration
        orig = integration.ORC_HOMES
        try:
            integration.ORC_HOMES = ("/w/orc",)
            self.assertTrue(integration.in_orchestrator_home("/w/orc"))
            self.assertTrue(integration.in_orchestrator_home("/w/orc/bin"))
            self.assertFalse(integration.in_orchestrator_home("/w/orc-2"))
            self.assertFalse(integration.in_orchestrator_home(""))
        finally:
            integration.ORC_HOMES = orig


if __name__ == "__main__":
    unittest.main()
