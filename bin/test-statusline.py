#!/usr/bin/env python3
"""Tests of statusline.sh in a temporary HOME, below a stand-in for the `claude` process."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("statusline.sh")
# Runs the status line once per input line, as Claude does, and ends each output with a line "end".
CLAUDE = f"""#!/bin/bash
while IFS= read -r input; do printf '%s' "$input" | "{SCRIPT}"; echo; echo end; done
"""
INPUT = {"session_id": "s1", "transcript_path": "/t/s1.jsonl", "cwd": "/w/repo", "session_name": 'a "cwd":"/x" name',
         "model": {"id": "claude-x-1", "display_name": "X"}, "workspace": {"current_dir": "/w/repo"}, "effort": {"level": "high"}}


class StatuslineTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.data = self.home / ".config/herdr-app/data/agent-effort"
        self.data.mkdir(parents=True)
        self.start()

    def start(self, **env):
        claude = self.home / "claude"
        claude.write_text(CLAUDE)
        claude.chmod(0o755)
        self.claude = subprocess.Popen([claude], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                       env={**os.environ, "HOME": str(self.home), "HERDR_STATUSLINE": "", **env})
        self.addCleanup(self.stop, self.claude)
        self.record = self.data / f"live/{self.claude.pid}.json"

    def stop(self, claude):
        claude.stdin.close()
        claude.wait()
        claude.stdout.close()

    def status(self, **changes):
        """One status line: (its output, the record). `self.written`: the record is a new file, not the one there before."""
        before = self.record.stat().st_ino if self.record.exists() else None
        self.claude.stdin.write(json.dumps({**INPUT, **changes}, separators=(",", ":"), ensure_ascii=False) + "\n")
        self.claude.stdin.flush()
        output = ""
        while not output.endswith("\nend\n"):
            output += self.claude.stdout.readline()
        self.written = self.record.stat().st_ino != before
        return output[:-len("\nend\n")], json.loads(self.record.read_text())

    def test_an_unchanged_record_only_gets_a_new_file_time(self):
        first = self.status()[1]
        self.assertEqual({key: first[key] for key in ("session_id", "cwd", "transcript", "model", "effort")},
                         {"session_id": "s1", "cwd": "/w/repo", "transcript": "/t/s1.jsonl", "model": "claude-x-1", "effort": "high"})
        os.utime(self.record, (1000, 1000))
        self.assertEqual(self.status()[1], first)
        self.assertFalse(self.written)
        self.assertGreater(self.record.stat().st_mtime, 1000)

    def test_every_changed_field_is_written(self):
        for changes, key, value in (({"session_id": "s2"}, "session_id", "s2"), ({"cwd": "/w/other"}, "cwd", "/w/other"),
                                    ({"transcript_path": "/t/2"}, "transcript", "/t/2"), ({"model": {"id": "m2"}}, "model", "m2"),
                                    ({"effort": {"level": "max"}}, "effort", "max"), ({"effort": None}, "effort", None)):
            with self.subTest(key=key, value=value):
                self.status()
                self.assertEqual(self.status(**changes)[1][key], value)
                self.assertTrue(self.written)

    def test_a_record_of_an_earlier_process_or_version_is_written_again(self):
        first = self.status()[1]
        for started in ("Thu Nov 12 21:45:21 2026", None):
            old = {**first, "started": started}
            if not started:
                del old["started"]
            self.record.write_text(json.dumps(old))
            self.assertEqual(self.status()[1], first)
            self.assertTrue(self.written)
        self.record.write_text(json.dumps(first)[:40])
        self.assertEqual(self.status()[1]["effort"], "high")

    def test_values_the_shell_does_not_read_are_always_written(self):
        for cwd in ('/w/a "b"', "/w/a\\b", "/w/ação", ""):
            with self.subTest(cwd=cwd):
                for _ in range(2):
                    self.assertEqual(self.status(cwd=cwd)[1]["cwd"], cwd)
                    self.assertTrue(self.written)

    def test_the_previous_command_gets_the_same_input_but_never_this_script(self):
        (self.data / "next-statusline").write_text("cat")
        for _ in range(2):  # a written and an unchanged record
            self.assertEqual(json.loads(self.status()[0]), INPUT)
        link = self.home / "link.sh"
        link.symlink_to(SCRIPT)
        for command in (str(SCRIPT), "~/link.sh"):
            (self.data / "next-statusline").write_text(command)
            self.assertEqual(self.status()[0], "")
        (self.data / "next-statusline").write_text("cat")
        self.start(HERDR_STATUSLINE="1")
        self.assertEqual(self.status()[0], "")


if __name__ == "__main__":
    unittest.main()
