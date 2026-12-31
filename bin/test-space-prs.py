#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("space_prs", Path(__file__).with_name("space-prs.py"))
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)


class SpacePrs(unittest.TestCase):
    def test_one_call_per_repo_open_and_merged_of_the_given_branches_only(self):
        calls = []

        def run(args, env=None):
            calls.append((args, env))
            if args[:3] == ["gh", "pr", "list"]:
                return 0, json.dumps([
                    {"number": 1, "state": "OPEN", "headRefName": "feature/a", "url": "u1"},
                    {"number": 2, "state": "CLOSED", "headRefName": "feature/b", "url": "u2"},
                    {"number": 3, "state": "MERGED", "headRefName": "feature/b", "url": "u3"},
                    {"number": 4, "state": "OPEN", "headRefName": "other", "url": "u4"}])
            return 1, ""

        with patch.object(S, "run", side_effect=run):
            out = S.space_prs([{"repo": "Owner/Repo", "branch": "feature/a"}, {"repo": "owner/repo", "branch": "feature/b"},
                               {"repo": "not-a-repo", "branch": "x"}, {"repo": "owner/repo"}])
        self.assertEqual([p["number"] for p in out["prs"]], [1, 3])
        self.assertEqual({p["repo"] for p in out["prs"]}, {"owner/repo"})
        self.assertEqual(out["prs"][1]["state"], "MERGED")
        self.assertEqual(out["failed"], [])
        gh = [c for c in calls if c[0][:3] == ["gh", "pr", "list"]]
        self.assertEqual(len(gh), 1)
        self.assertFalse([c for c in calls if c[0][:3] == ["gh", "auth", "status"]], "no account list while the reads succeed")
        self.assertEqual(gh[0][0][4], "owner/repo")
        self.assertIsNone(gh[0][1], "the active account")

    def test_one_branch_reads_only_its_prs_and_a_full_list_reads_the_missing_branch(self):
        for wanted, full, heads in ((["a"], True, ["a"]), (["a", "b"], True, [None, "b"]), (["a", "b"], False, [None])):
            asked = []

            def run(args, env=None):
                head = args[args.index("--head") + 1] if "--head" in args else None
                asked.append(head)
                newest = [{"number": 900 - n, "state": "MERGED", "headRefName": "a" if n == 0 else "other"} for n in range(S.LIMIT if full else 3)]
                return 0, json.dumps([{"number": 1, "state": "OPEN", "headRefName": head}] if head else newest)

            with patch.object(S, "run", side_effect=run):
                out = S.space_prs([{"repo": "owner/repo", "branch": b} for b in wanted])
            self.assertEqual(asked, heads)
            self.assertEqual("b" in [p["branch"] for p in out["prs"]], "b" in heads)

    def test_a_failed_read_of_one_missing_branch_keeps_the_rest(self):
        def run(args, env=None):
            head = args[args.index("--head") + 1] if "--head" in args else None
            if head == "bad":
                return 1, ""
            return 0, json.dumps([{"number": 1, "state": "OPEN", "headRefName": head or "a"}] * (1 if head else S.LIMIT))

        with patch.object(S, "run", side_effect=run):
            out = S.space_prs([{"repo": "owner/repo", "branch": b} for b in ("a", "old", "bad")])
        self.assertEqual({p["branch"] for p in out["prs"]}, {"a", "old"})
        self.assertEqual(out["failed"], ["owner/repo:bad"])

    def test_a_failed_repo_is_listed_and_brings_no_pr(self):
        with patch.object(S, "run", return_value=(1, "")):
            out = S.space_prs([{"repo": "owner/repo", "branch": "feature/a"}])
        self.assertEqual(out, {"prs": [], "failed": ["owner/repo"]})

    def test_failing_accounts_fall_back_and_the_read_fails_with_none(self):
        def run(args, env=None):
            if args[:3] == ["gh", "auth", "token"]:
                return 1, ""
            if args[:3] == ["gh", "auth", "status"]:
                return 0, json.dumps({"hosts": {"github.com": [{"login": "x", "state": "success", "active": True}]}})
            return 1, ""

        with patch.object(S, "run", side_effect=run):
            self.assertIsNone(S.repo_prs("owner/repo", {"a"}, lambda: [("x", True), ("y", False)]))

    def test_fallback_reads_the_accounts_once_skips_the_active_one_and_reuses_tokens(self):
        calls = []

        def run(args, env=None):
            calls.append((args, env))
            if args[:3] == ["gh", "auth", "status"]:
                return 0, json.dumps({"hosts": {"github.com": [{"login": "active", "state": "success", "active": True},
                                                               {"login": "other", "state": "success"}]}})
            if args[:3] == ["gh", "auth", "token"]:
                return 0, f"tok-{args[-1]}\n"
            if args[:3] == ["gh", "pr", "list"] and env and env.get("GH_TOKEN") == "tok-other":
                return 0, json.dumps([{"number": 5, "state": "MERGED", "headRefName": "b", "url": "u5"}])
            return 1, ""

        with patch.object(S, "run", side_effect=run):
            out = S.space_prs([{"repo": "owner/one", "branch": "b"}, {"repo": "owner/two", "branch": "b"}])
        self.assertEqual(sorted(p["repo"] for p in out["prs"]), ["owner/one", "owner/two"])
        kinds = [" ".join(c[0][:3]) for c in calls]
        self.assertEqual(kinds.count("gh auth status"), 1)
        self.assertEqual(kinds.count("gh auth token"), 1, "one token for the other account, none for the active one")
        self.assertEqual(kinds.count("gh pr list"), 4, "the active account once, then the other, per repo")

    def test_no_read_starts_after_the_run_budget(self):
        with patch.object(S, "DEADLINE", 0), patch.object(S.subprocess, "run") as sub:
            self.assertEqual(S.run(["gh", "pr", "list"]), (1, ""))
        sub.assert_not_called()


if __name__ == "__main__":
    unittest.main()
