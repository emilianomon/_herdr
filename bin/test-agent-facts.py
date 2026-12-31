#!/usr/bin/env python3
"""Checks bin/agent_facts.py: process start against the real `ps`, a process's environment, the end of a session file.
Run: python3 -B bin/test-agent-facts.py"""
import datetime
import json
import os
import random
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import agent_facts as A

FLAGS = {"CLAUDE_CODE_CHILD_SESSION": "1", "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE": "1"}


def ps_start(pid):
    out = subprocess.run(["env", "LC_ALL=C", "ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True).stdout
    return datetime.datetime.strptime(" ".join(out.split()), "%a %b %d %H:%M:%S %Y").timestamp()


class Processes(unittest.TestCase):
    def child(self, env, *args):
        env = {**{k: v for k, v in os.environ.items() if k not in FLAGS}, **env}
        p = subprocess.Popen([sys.executable, "-c", "import sys; print(1, flush=True); sys.stdin.read()", *args], env=env,
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        p.stdout.readline()
        return p

    def end(self, p):
        p.communicate(b"")

    def test_start_is_the_one_ps_shows(self):
        before = time.time()
        p = self.child({})
        self.addCleanup(self.end, p)
        self.assertTrue(before <= A.proc_start(p.pid) <= time.time())
        for pid in (os.getpid(), os.getppid(), p.pid):
            with self.subTest(pid=pid):
                self.assertEqual(int(A.proc_start(pid)), ps_start(pid))
                self.assertEqual(A.proc_info(pid)[0], A.proc_start(pid))
                self.assertTrue(A.alive(pid))

    def test_environment_of_a_process(self):
        for env in ({}, {"CLAUDE_CODE_CHILD_SESSION": "1"}, FLAGS, {**FLAGS, "CLAUDE_CODE_CHILD_SESSION": ""}):
            with self.subTest(env=env):
                p = self.child(env, "", "an argument", "")
                self.assertEqual(A.proc_info(p.pid)[1], env)
                self.end(p)

    def test_no_such_process(self):
        p = self.child(FLAGS)
        self.end(p)
        self.assertIsNone(A.proc_start(p.pid))
        self.assertFalse(A.alive(p.pid))
        for pid in (p.pid, None):
            self.assertEqual(A.proc_info(pid), (0, {}))
        self.assertIsNone(A.proc_start(None))


class SessionFiles(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "s.jsonl")

    def write(self, data):
        with open(self.path, "wb") as f:
            f.write(data)

    def test_lines_come_whole_and_newest_first_whatever_the_block_size(self):
        r = random.Random(3)
        for _ in range(300):
            lines = [bytes(r.choice(b"ab ") for _ in range(r.choice((0, 1, 3, 9, 40)))) for _ in range(r.randint(0, 9))]
            self.write(b"\n".join(lines))
            with patch.object(A, "CHUNK", r.choice((1, 2, 5, 16, 64))):
                self.assertEqual(list(A.newest_lines(self.path)), lines[::-1] if b"\n".join(lines) else [])

    def test_only_whole_lines_of_the_last_bytes(self):
        self.write(b"one\ntwo\nthree\nfour\n")
        for limit, kept in ((19, [b"", b"four", b"three", b"two", b"one"]), (18, [b"", b"four", b"three", b"two"]),
                            (12, [b"", b"four", b"three"]), (11, [b"", b"four"]), (3, [b""]), (99, 5)):
            for block in (1, 4, 1000):
                with self.subTest(limit=limit, block=block), patch.object(A, "CHUNK", block):
                    lines = list(A.newest_lines(self.path, limit))
                    self.assertEqual(lines if isinstance(kept, list) else len(lines), kept)

    def test_entries(self):
        rows = [{"n": 1, "text": "x" * 50}, {"n": 2}, {"n": 3, "text": "ação"}]
        self.write(b"\n".join([json.dumps(row, ensure_ascii=False).encode() for row in rows]
                              + [b"[1]", b"not json", b'{"n": 4, "text": "\xff"}', b'{"n": 5']))
        self.assertEqual(list(A.newest_entries(self.path)), [{"n": 4, "text": "\ufffd"}, *rows[::-1]])
        with patch.object(A, "TAIL", 80):
            self.assertEqual([d["n"] for d in A.newest_entries(self.path)], [4, 3, 2])

    def test_a_text_with_a_rare_line_break_is_one_entry(self):
        self.write('{"n": 1}\n{"n": 2, "text": "a\u2028b\u2029c\x85d"}\n'.encode())
        self.assertEqual([d["n"] for d in A.newest_entries(self.path)], [2, 1])

    def test_no_file(self):
        self.assertEqual(list(A.newest_entries(self.path)), [])


if __name__ == "__main__":
    unittest.main()
