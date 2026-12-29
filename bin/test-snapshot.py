#!/usr/bin/env python3
"""bin/snapshot.sh, started from any folder, saves and prints what `session.py snapshot` does; hc and herdr-app are
stand-ins. Run: python3 -B bin/test-snapshot.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

BIN = os.path.dirname(os.path.realpath(__file__))
SPACES = [{"id": "s1", "name": "work", "folder": "/w", "active": True, "tabs": [
    {"id": "b1", "name": "build", "active": True, "terminals": [{"terminal": "t1"}, {"terminal": "t2"}]}]}]
TERMINALS = [{"address": a, "state": "live", "created_ms": 1, "pid": 0, "cwd": "/w", "labels": {}, "name": name,
              "status": {"state": "idle"}, "foreground": {"argv": ["zsh"], "pid": 0, "cwd": "/w"}}
             for a, name in (("t1", None), ("t2", None), ("t3", "chrome-debug"))]


class Snapshot(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = os.path.realpath(folder.name)
        self.stand = os.path.join(self.root, "stand in")
        os.makedirs(self.stand)
        self.write("herdr-app", '[ "$1" = ls ] && cat "$0.json"')
        self.write("herdr-app.json", json.dumps({"spaces": SPACES}))
        self.write("hc", 'case "$1" in ls) cat "$0.json" ;; get) cat "$0-$2.json" ;; *) exit 1 ;; esac')
        self.write("hc.json", json.dumps({"terminals": TERMINALS}))
        for t in TERMINALS:
            self.write(f"hc-{t['address']}.json", json.dumps(t))
        os.symlink(sys.executable, os.path.join(self.stand, "python3"))
        os.symlink(BIN, os.path.join(self.stand, "bin"))
        for name in ("json.py", "session.py"):
            with open(os.path.join(self.root, name), "w") as f:
                f.write("raise SystemExit('a file of the current folder was loaded')\n")

    def write(self, name, text):
        path = os.path.join(self.stand, name)
        with open(path, "w") as f:
            f.write(text if name.endswith(".json") else f"#!/bin/sh\n{text}\n")
        os.chmod(path, 0o755)

    def run_it(self, state, *command, cwd=None):
        env = {k: v for k, v in os.environ.items() if k != "HC_TERMINAL_ID"}
        env.update(HOME=self.root, HERDR_APP_HOME=os.path.join(self.root, "app"), HERDR_STATE=os.path.join(self.root, state),
                   HERDR_APP_REAL=os.path.join(self.stand, "herdr-app"), PATH=f"{self.stand}:{env['PATH']}",
                   CHROME_DEBUG_PORT="1", PYTHONDONTWRITEBYTECODE="1")
        r = subprocess.run(command, env=env, cwd=cwd or self.root, capture_output=True, text=True)
        return r.returncode, r.stdout.replace(self.root, ""), r.stderr

    def saved(self, state, name="latest.json"):
        with open(os.path.join(self.root, state, ".session", name)) as f:
            return dict(json.load(f), taken_at="")

    def test_every_way_to_start_it(self):
        line = "saved: /{}/.session/latest.json (1 spaces, 2 terminals)\n"
        by_hand = self.run_it("hand", sys.executable, os.path.join(BIN, "session.py"), "snapshot", "--reason", "auto")
        self.assertEqual(by_hand, (0, line.format("hand"), ""))
        self.assertEqual(self.saved("hand")["hidden"], [{"name": "chrome-debug", "address": "t3"}])
        for state, script, cwd in (("full", os.path.join(BIN, "snapshot.sh"), "/"), ("here", "./snapshot.sh", BIN),
                                   ("near", "bin/snapshot.sh", os.path.dirname(BIN)),
                                   ("link", os.path.join(self.stand, "bin", "snapshot.sh"), None)):
            with self.subTest(state):
                self.assertEqual(self.run_it(state, script, "--reason", "auto", cwd=cwd), (0, line.format(state), ""))
                self.assertEqual(self.saved(state), self.saved("hand"))

    def test_options_and_exit_codes(self):
        script = os.path.join(BIN, "snapshot.sh")
        code, out, err = self.run_it("s", script, "--print")
        self.assertEqual((code, json.loads(out)["reason"], err), (0, "manual", ""))
        self.assertFalse(os.path.exists(os.path.join(self.root, "s")), "--print saves nothing")
        self.assertEqual(self.run_it("s", script, "--reason", "later"), (2, "", "--reason must be auto, shutdown or manual\n"))
        self.assertEqual(self.run_it("s", script, "--reason", "auto")[0], 0)
        self.assertEqual(self.run_it("s", script, "--reason", "auto"), (0, "unchanged\n", ""))
        code, out, _ = self.run_it("s", script, "--reason", "shutdown")
        self.assertEqual((code, self.saved("s", os.path.basename(out.split(" (")[0]))["reason"]), (0, "shutdown"))
        os.remove(os.path.join(self.stand, "herdr-app.json"))
        for reason, code in (("auto", 0), ("shutdown", 1)):
            self.assertEqual(self.run_it("s", script, "--reason", reason),
                             (code, "", "skip: herdr-app ls failed (is the Herdr window open?)\n"))


if __name__ == "__main__":
    unittest.main()
