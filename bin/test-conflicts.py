#!/usr/bin/env python3
"""bin/conflicts.py (CONFLICT WARNINGS): who changed a file, the three cases, what is no case. Run: python3 -B bin/test-conflicts.py"""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import conflicts as C  # noqa: E402
import owners  # noqa: E402

GIT = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull, "GIT_AUTHOR_NAME": "a", "GIT_AUTHOR_EMAIL": "a@b",
       "GIT_COMMITTER_NAME": "a", "GIT_COMMITTER_EMAIL": "a@b"}
T0 = 1_800_000_000


def git(folder, *args, at=T0):
    subprocess.run(["git", "-C", str(folder), *args], check=True, capture_output=True,
                   env={**GIT, "GIT_AUTHOR_DATE": f"{at} +0000", "GIT_COMMITTER_DATE": f"{at} +0000"})


def stamp(at):
    return datetime.fromtimestamp(at, timezone.utc).isoformat().replace("+00:00", "Z")


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(os.path.realpath(tmp.name))
        self.origin = self.root / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(self.origin)], check=True, env=GIT)
        self.rows, self.spaces, self.records, self.cache, self.ids = [], {}, {}, {}, 0
        for p in (patch.object(C, "transcripts", lambda a: ("s-" + a, [str(self.records[a])]) if a in self.records else (None, [])),
                  patch.dict(C.integration.VALUES, protectedBranches=["main"], integrationBranches=["staging"]),
                  patch.object(C.integration, "in_orchestrator_home", lambda p: p == str(self.root / "orc"))):
            p.start()
            self.addCleanup(p.stop)

    def clone(self, name, branch="main", **files):
        folder = self.root / name
        subprocess.run(["git", "clone", "-q", str(self.origin), str(folder)], check=True, env=GIT, capture_output=True)
        if not (self.root / "seeded").exists():
            for f in ("a.txt", "b.txt"):
                (folder / f).write_text("one\n")
            git(folder, "add", ".")
            git(folder, "commit", "-qm", "seed")
            git(folder, "push", "-q", "origin", "HEAD:main")
            (self.root / "seeded").touch()
        if branch != "main":
            git(folder, "checkout", "-qb", branch)
        return folder

    def agent(self, address, orchestrator, folder):
        """An agent of `orchestrator`, both in a space of their own, with an empty session record."""
        for a, cwd in ((orchestrator, self.root / "orc"), (address, folder)):
            if a not in [r["address"] for r in self.rows]:
                self.rows.append({"address": a, "parent": None, "cwd": str(cwd), "agent": "claude-code", "name": f"n{a}", "status": "idle", "turn": 1, "state": "live"})
        self.spaces.setdefault(orchestrator, [orchestrator]).append(address)
        self.records[address] = self.root / f"{address}.jsonl"
        self.records[address].touch()
        return address

    def add(self, address, *records):
        with open(self.records[address], "a") as f:
            for r in records:
                f.write(json.dumps(r) + "\n")

    def call(self, address, tool, given, begun, ended, failed=False):
        self.ids += 1
        self.add(address, {"timestamp": stamp(begun), "message": {"content": [{"type": "tool_use", "id": f"c{self.ids}", "name": tool, "input": given}]}},
                 {"timestamp": stamp(ended), "message": {"content": [{"type": "tool_result", "tool_use_id": f"c{self.ids}", "is_error": failed}]}})

    def edit(self, address, path, at=T0 + 100, **more):
        self.write(path, at, f"{address} {at}\n")
        self.call(address, "Edit", {"file_path": str(path)}, at - 1, at + 1, **more)

    def shell(self, address, path, at=T0 + 100, command=None):
        self.write(path, at, f"{address} {at}\n")
        self.call(address, "Bash", {"command": command or f"sed -i s/a/b/ {path.name}"}, at - 5, at + 5)

    def write(self, path, at=T0 + 100, text="two\n"):
        path.write_text(text)
        os.utime(path, (at, at))

    def find(self):
        spaces = [{"id": "s" + o, "name": o, "machine": None, "tabs": [{"id": "t" + o, "terminals": [{"terminal": a} for a in members]}]}
                  for o, members in self.spaces.items()]
        return C.find(owners.Owners(self.rows, lambda: spaces), self.cache)

    def cases(self):
        return [(c["kind"], c["files"], [a["address"] for a in c["agents"]]) for c in self.find()[0]]


class OneFolder(Base):
    def setUp(self):
        super().setUp()
        self.folder = self.clone("repo")
        self.agent("w1", "o1", self.folder)
        self.agent("w2", "o2", self.folder)
        self.a, self.b = self.folder / "a.txt", self.folder / "b.txt"

    def test_two_agents_that_edited_one_file(self):
        self.edit("w1", self.a)
        self.edit("w1", self.b)
        self.assertEqual(self.cases(), [])
        self.edit("w2", self.a, T0 + 200)
        [case] = self.find()[0]
        self.assertEqual((case["kind"], case["repo"], case["branch"], case["files"], case["folders"]), ("files", "origin", "main", ["a.txt"], [str(self.folder)]))
        self.assertEqual([(a["address"], a["orchestrator"], a["space"]) for a in case["agents"]], [("w1", "o1", "o1"), ("w2", "o2", "o2")])
        self.assertEqual(C.describe(case), "origin (main): a.txt changed by w1 nw1 (o1) and w2 nw2 (o2)")

    def test_agents_of_one_orchestrator_are_no_case_and_share_nothing(self):
        self.rows, self.spaces = [], {}
        self.agent("w1", "o1", self.folder)
        self.agent("w3", "o1", self.folder)
        self.edit("w1", self.a)
        self.edit("w3", self.a, T0 + 200)
        self.assertEqual(self.find(), ([], False))

    def test_an_edit_older_than_the_last_commit_does_not_count(self):
        self.edit("w1", self.a)
        git(self.folder, "commit", "-qam", "x", at=T0 + 150)
        self.edit("w2", self.a, T0 + 200)
        self.assertEqual(self.cases(), [])
        self.edit("w1", self.a, T0 + 300)
        self.assertEqual(len(self.cases()), 1)

    def test_a_failed_edit_and_an_unchanged_file_do_not_count(self):
        self.edit("w1", self.a)
        self.edit("w2", self.a, T0 + 200, failed=True)
        self.assertEqual(self.cases(), [])
        self.edit("w2", self.a, T0 + 300)
        git(self.folder, "checkout", "--", "a.txt")
        self.assertEqual(self.cases(), [])

    def test_a_shell_command_counts_when_the_file_was_written_while_it_ran(self):
        self.shell("w1", self.a)
        self.assertEqual(self.cases(), [])
        self.shell("w2", self.a, T0 + 200)
        self.assertEqual(self.cases(), [("files", ["a.txt"], ["w1", "w2"])], "the first look kept w1's write")

    def test_a_file_with_no_clear_author_is_no_case(self):
        self.edit("w1", self.a)
        self.shell("w2", self.a, T0 + 200, command="make all")
        self.assertEqual(self.cases(), [], "the command does not name the file")
        self.shell("w1", self.b, T0 + 300)
        self.call("w2", "Bash", {"command": "cat b.txt"}, T0 + 298, T0 + 303)
        self.assertEqual(self.cases(), [], "two commands name it at that moment")

    def test_a_shell_command_beside_another_agents_edit_is_not_the_author(self):
        self.edit("w1", self.a)
        self.call("w2", "Bash", {"command": "cat a.txt"}, T0 + 95, T0 + 105)
        self.assertEqual(self.cases(), [])

    def test_a_long_command_that_only_names_the_file_is_not_the_author_in_a_later_look(self):
        self.edit("w1", self.a)
        self.assertEqual(self.cases(), [])
        self.call("w2", "Bash", {"command": "pytest a.txt"}, T0 + 50, T0 + 400)
        self.assertEqual(self.cases(), [])

    def test_a_partner_that_ends_and_another_one_later(self):
        self.edit("w1", self.a)
        self.find()
        rows, self.rows = self.rows, [r for r in self.rows if r["address"] != "w2"]
        self.find()
        self.rows = rows
        self.agent("w3", "o3", self.folder)
        self.edit("w3", self.a, T0 + 200)
        self.assertEqual(self.cases(), [("files", ["a.txt"], ["w1", "w3"])])

    def test_a_git_that_fails_once_loses_no_edit(self):
        self.edit("w1", self.a)
        with patch.object(C, "uncommitted", return_value=None):
            self.assertEqual(self.cases(), [])
        self.edit("w2", self.a, T0 + 200)
        self.assertEqual(self.cases(), [("files", ["a.txt"], ["w1", "w2"])])

    def test_an_older_record_read_later_does_not_replace_a_newer_edit(self):
        sub = self.root / "sub.jsonl"
        self.records["sub"] = sub
        with patch.object(C, "transcripts", lambda a: ("s-" + a, [str(self.records[a])] + ([str(sub)] if a == "w1" else []))
                          if a in self.records else (None, [])):
            self.edit("sub", self.a)
            git(self.folder, "commit", "-qam", "x", at=T0 + 150)
            self.edit("w1", self.a, T0 + 200)
            self.edit("w2", self.a, T0 + 300)
            self.assertEqual(self.cases(), [("files", ["a.txt"], ["w1", "w2"])])

    def test_the_permanent_orchestrator_is_nobodys_orchestrator(self):
        self.spaces["o2"].remove("o2")
        next(r for r in self.rows if r["address"] == "w2")["parent"] = "o2"
        self.edit("w1", self.a)
        self.edit("w2", self.a, T0 + 200)
        self.assertEqual(self.cases(), [("files", ["a.txt"], ["w1", "w2"])])
        next(r for r in self.rows if r["address"] == "o2")["name"] = owners.OVERSEER
        self.assertEqual(self.find(), ([], False))

    def test_a_codex_record(self):
        self.edit("w1", self.a)
        self.write(self.a, T0 + 200, "codex\n")
        self.add("w2", {"timestamp": stamp(T0 + 198), "type": "response_item", "payload": {"type": "custom_tool_call", "call_id": "x", "name": "exec", "input": "apply_patch a.txt"}})
        self.assertEqual(self.cases(), [], "it still runs")
        self.add("w2", {"timestamp": stamp(T0 + 202), "type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "x", "output": "ok"}})
        self.assertEqual(self.cases(), [("files", ["a.txt"], ["w1", "w2"])])

    def test_a_line_still_being_written_and_a_broken_one(self):
        self.edit("w1", self.a)
        with open(self.records["w2"], "a") as f:
            f.write('{"tool_use broken\n[1, "tool_use"]\n{"timestamp": "' + stamp(T0 + 199) + '", "message": {"content": [{"type": "tool_use", "id": "z", "name": "Edit",')
        self.assertEqual(self.cases(), [])
        self.write(self.a, T0 + 200, "z\n")
        with open(self.records["w2"], "a") as f:
            f.write(' "input": {"file_path": ' + json.dumps(str(self.a)) + "}}]}}\n")
        self.add("w2", {"timestamp": stamp(T0 + 201), "message": {"content": [{"type": "tool_result", "tool_use_id": "z"}]}})
        self.assertEqual(self.cases(), [("files", ["a.txt"], ["w1", "w2"])])

    def test_the_cache_forgets_files_and_folders_that_are_no_longer_changed(self):
        self.edit("w1", self.a)
        self.find()
        self.assertEqual(self.cache[str(self.folder)]["edits"], {"a.txt": {"s-w1": T0 + 101}})
        git(self.folder, "checkout", "--", "a.txt")
        self.edit("w1", self.b)
        self.find()
        self.assertEqual(list(self.cache[str(self.folder)]["edits"]), ["b.txt"])
        self.rows = [r for r in self.rows if r["address"] != "w2"]
        self.assertEqual(self.find(), ([], False))
        self.assertEqual(self.cache, {})


class Clones(Base):
    def two(self, one="feature/x", two="feature/y"):
        x, y = self.clone("repo-1", one), self.clone("repo-2", two)
        self.agent("w1", "o1", x)
        self.agent("w2", "o2", y)
        return x, y

    def test_the_same_file_changed_in_two_clones(self):
        x, y = self.two()
        self.write(x / "a.txt")
        self.write(y / "b.txt")
        self.assertEqual(self.find(), ([], True))
        self.write(y / "a.txt", text="three\n")
        [case] = self.find()[0]
        self.assertEqual((case["kind"], case["branch"], case["files"]), ("clones", None, ["a.txt"]))
        self.assertEqual(C.describe(case), "origin: a.txt changed in repo-1 (o1) and repo-2 (o2)")

    def test_the_same_content_is_no_case(self):
        x, y = self.two()
        self.write(x / "a.txt")
        self.write(y / "a.txt")
        self.assertEqual(self.cases(), [])

    def test_commits_count_until_a_shared_branch_has_them(self):
        x, y = self.two()
        self.write(x / "a.txt")
        git(x, "commit", "-qam", "x")
        git(x, "push", "-q", "origin", "HEAD:feature/x")
        self.write(y / "a.txt", text="three\n")
        self.assertEqual([c[0] for c in self.cases()], ["clones"], "pushed to its own branch only")
        git(x, "push", "-q", "origin", "HEAD:hotfix/x")
        self.assertEqual([c[0] for c in self.cases()], ["clones"], "and to a second branch of the task")
        git(x, "push", "-q", "origin", "HEAD:main")
        self.assertEqual(self.cases(), [])

    def test_on_an_integration_branch_only_unpushed_commits_count(self):
        x, y = self.two("staging", "feature/y")
        self.write(x / "a.txt")
        git(x, "commit", "-qam", "x")
        self.write(y / "a.txt", text="three\n")
        self.assertEqual([c[0] for c in self.cases()], ["clones"])
        git(x, "push", "-q", "origin", "HEAD:staging")
        self.assertEqual(self.cases(), [])

    def test_a_commit_the_other_clone_has_too_is_no_change_of_one_side(self):
        x, y = self.two()
        self.write(x / "a.txt")
        git(x, "commit", "-qam", "x")
        git(x, "push", "-q", "origin", "HEAD:long/lived")
        git(y, "fetch", "-q")
        git(y, "merge", "-q", "--ff-only", "origin/long/lived")
        self.write(y / "a.txt", text="three\n")
        self.assertEqual(self.cases(), [], "only the second clone changed it since")
        git(y, "commit", "-qam", "y")
        self.assertEqual(self.cases(), [])
        self.write(x / "a.txt", text="four\n")
        self.assertEqual([c[0] for c in self.cases()], ["clones"])

    def test_one_branch_in_two_clones_needs_changes_in_one(self):
        x, y = self.two("feature/x", "feature/x")
        self.assertEqual(self.cases(), [])
        self.write(x / "a.txt")
        [case] = self.find()[0]
        self.assertEqual((case["kind"], case["branch"], case["files"]), ("branch", "feature/x", []))
        self.assertEqual(C.describe(case), "origin: branch feature/x is checked out in repo-1 (o1) and repo-2 (o2)")

    def test_a_file_name_with_a_newline_or_other_bytes_breaks_nothing(self):
        x, y = self.two()
        for folder, text in ((x, "1"), (y, "2")):
            self.write(folder / "n\new é.txt", text=text)
        [case] = self.find()[0]
        self.assertEqual(case["files"], ["n\new é.txt"])
        json.dumps(case)

    def test_another_repo_and_a_folder_outside_git_are_left_out(self):
        x = self.clone("repo-1")
        other = self.root / "other"
        subprocess.run(["git", "init", "-q", str(other)], check=True, env=GIT)
        (self.root / "plain").mkdir()
        self.agent("w1", "o1", x)
        self.agent("w2", "o2", other)
        self.agent("w3", "o3", self.root / "plain")
        self.assertEqual(self.find(), ([], False))


class Repo(Base):
    def test_a_users_log_showSignature_adds_nothing_to_the_log_it_reads(self):
        with patch.object(C, "git", return_value="") as run:
            C.commits("/r", "HEAD")
        self.assertIn("--no-show-signature", run.call_args[0])

    def test_ssh_and_https_urls_of_one_repo_share_the_key_and_no_secret_is_named(self):
        keys = set()
        for i, url in enumerate(("git@host.example:team/repo.git", "https://user:secret@host.example/team/repo", "ssh://git@host.example/team/repo.git")):
            folder = self.root / f"r{i}"
            subprocess.run(["git", "init", "-q", str(folder)], check=True, env=GIT)
            git(folder, "remote", "add", "origin", url)
            _, key, name = C.place(str(folder))
            keys.add(key)
            self.assertEqual(name, "repo")
        self.assertEqual(keys, {"host.example/team/repo"})


if __name__ == "__main__":
    unittest.main()
