#!/usr/bin/env python3
"""bin/owners.py (QUESTION OWNERS): who an agent's questions go through."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))
import owners as O  # noqa: E402

ORC = "/w/orchestrator"
OTHER = "/w/other"  # outside the Orchestrator folder


def row(addr, parent=None, cwd="/w/repo", agent="claude-code", where="[acme1] task / tab"):
    return {"address": addr, "parent": parent, "cwd": cwd, "agent": agent, "where": where, "state": "live"}


def space(sid, name, *terminals, machine=None):
    return {"id": sid, "name": name, "machine": machine,
            "tabs": [{"id": f"{sid}-{t}", "terminals": [{"terminal": t}]} for t in terminals]}


class Base(unittest.TestCase):
    home = ORC

    def setUp(self):
        for p in (patch.object(O.integration, "ORCHESTRATOR_DIR", self.home),
                  patch.object(O.integration, "ORC_SPACES", ("orchestrator",)),
                  patch.object(O.integration, "in_orchestrator_home",
                               lambda p: bool(self.home) and (p or "").startswith(self.home))):
            p.start()
            self.addCleanup(p.stop)

    def owner(self, addr, rows, *spaces):
        return O.Owners(rows, lambda: list(spaces) or None).owner(addr)


class DeadParent(Base):
    def test_the_orchestrator_of_the_space_takes_over(self):
        rows = [row("w", "gone"), row("o", cwd=ORC), row("x", cwd=ORC, where="[acme2] other / tab")]
        self.assertEqual(self.owner("w", rows, space("s1", "[acme1] task", "w", "o"), space("s2", "[acme2] other", "x")), "o")

    def test_the_orchestrator_most_workers_report_to_when_none_has_a_tab_there(self):
        rows = [row("w", "gone"), row("a", "o1"), row("b", "o1"), row("c", "o2"),
                row("o1", cwd=ORC, where="orchestrator / a"), row("o2", cwd=ORC, where="orchestrator / b")]
        self.assertEqual(self.owner("w", rows, space("s1", "[acme1] task", "w", "c", "a", "b"),
                                    space("s0", "orchestrator", "o1", "o2")), "o1")

    def test_no_orchestrator_no_owner(self):
        rows = [row("w", "gone"), row("x", cwd=ORC, where="[acme2] other / tab")]
        self.assertIsNone(self.owner("w", rows, space("s1", "[acme1] task", "w"), space("s2", "[acme2] other", "x")))

    def test_a_worker_with_its_own_child_agents_is_an_orchestrator_by_children(self):
        rows = [row("w", "gone"), row("k", "w"), row("o", cwd=ORC)]
        self.assertIsNone(self.owner("w", rows, space("s1", "[acme1] task", "w", "k", "o")))
        self.assertEqual(self.owner("k", rows, space("s1", "[acme1] task", "w", "k", "o")), "w")

    def test_a_parent_that_is_no_agent_is_no_owner(self):
        rows = [row("sh", agent="zsh"), row("w", "sh"), row("o", cwd=ORC)]
        self.assertEqual(self.owner("w", rows, space("s1", "[acme1] task", "sh", "w", "o")), "o")

    def test_window_does_not_answer_the_space_comes_from_where(self):
        rows = [row("w", "gone"), row("o", cwd=ORC), row("x", cwd=ORC, where="[acme2] other / tab")]
        self.assertEqual(self.owner("w", rows), "o")
        self.assertIsNone(self.owner("w", [dict(rows[0], where=None), rows[1]]))

    def test_a_terminal_in_no_tab_uses_its_where(self):
        rows = [row("w", "gone"), row("o", cwd=ORC)]
        self.assertEqual(self.owner("w", rows, space("s1", "[acme1] task", "o")), "o")


class OrchestratorByChildren(Base):
    def test_it_leads_its_workers_from_another_folder(self):
        rows = [row("old", cwd=OTHER), row("w", "old"), row("lost", "gone")]
        spaces = [space("s1", "[acme1] task", "old", "w", "lost")]
        self.assertIsNone(self.owner("old", rows, *spaces))
        self.assertTrue(O.Owners(rows, lambda: spaces).leads("old"))
        self.assertEqual(self.owner("w", rows, *spaces), "old")
        self.assertEqual(self.owner("lost", rows, *spaces), "old")

    def test_it_still_leads_with_only_an_app_left(self):
        rows = [row("old", cwd=OTHER), row("app", "old", agent="node"), row("o", cwd=ORC)]
        self.assertIsNone(self.owner("old", rows, space("s1", "[acme1] task", "old", "app", "o")))

    def test_an_agent_with_only_an_app_never_takes_over_others(self):
        rows = [row("a", cwd=OTHER), row("app", "a", agent="node"), row("b", cwd=OTHER)]
        self.assertIsNone(self.owner("b", rows, space("s1", "[acme1] task", "a", "app", "b")))


class Others(Base):
    def test_a_live_parent_owns_and_an_orchestrator_has_no_owner(self):
        rows = [row("o", cwd=ORC), row("w", "o"), row("o2", "o", cwd=ORC)]
        spaces = [space("s1", "[acme1] task", "o", "w", "o2")]
        self.assertEqual(self.owner("w", rows, *spaces), "o")
        self.assertIsNone(self.owner("o2", rows, *spaces))

    def test_the_window_is_not_asked_when_no_agent_needs_its_space(self):
        rows = [row("o", cwd=ORC), row("w", "o")]
        o = O.Owners(rows, lambda: self.fail("asked"))
        self.assertEqual((o.owner("o"), o.owner("w")), (None, "o"))

    def test_a_shell_whose_agent_ended_is_no_agent(self):
        shell = dict(agent="zsh")
        sp = space("s1", "[acme1] task", "w", "x", "o")
        self.assertEqual(self.owner("w", [row("w", "x"), row("x", **shell), row("o", cwd=ORC)], sp), "o")
        self.assertEqual(self.owner("w", [row("w", "gone"), row("x", "w", **shell), row("o", cwd=ORC)], sp), "o")

    def test_a_remote_space_gives_no_owner(self):
        rows = [row("w", "gone", where=""), row("o", cwd=ORC)]
        self.assertIsNone(self.owner("w", rows, space("s1", "[acme1] task", "w", "o", machine="box")))

    def test_an_orchestrator_space_gives_no_owner(self):
        rows = [row("t", cwd=OTHER, where="orchestrator / t"), row("o", cwd=ORC, where="orchestrator / o")]
        self.assertIsNone(self.owner("t", rows, space("s0", "orchestrator", "t", "o")))


class PermanentOrchestrator(Base):
    overseer = dict(row("p", cwd=ORC, where=None), name=O.OVERSEER)

    def test_it_owns_the_agents_nobody_else_owns(self):
        rows = [self.overseer, row("w", "gone"), row("mine", cwd=OTHER)]
        spaces = [space("s1", "[acme1] task", "w"), space("s2", "notes", "mine")]
        self.assertEqual([self.owner(a, rows, *spaces) for a in ("w", "mine", "p")], ["p", "p", None])

    def test_the_orchestrator_of_the_space_comes_first(self):
        rows = [self.overseer, row("w", "gone"), row("o", cwd=ORC)]
        self.assertEqual(self.owner("w", rows, space("s1", "[acme1] task", "w", "o")), "o")

    def test_a_terminal_with_its_name_but_no_agent_owns_nothing(self):
        rows = [dict(self.overseer, agent="zsh"), row("w", "gone")]
        self.assertIsNone(self.owner("w", rows, space("s1", "[acme1] task", "w")))

    def test_a_review_chat_stays_with_the_user(self):
        rows = [self.overseer, row("c", cwd=f"/w/{O.CHAT_FOLDER}/s1", where=None)]
        self.assertIsNone(self.owner("c", rows, space("s1", "[acme1] task")))


class NoFolder(Base):
    home = ""

    def test_the_permanent_orchestrator_owns_nothing(self):
        rows = [dict(row("p", cwd=ORC), name=O.OVERSEER), row("lost", "gone")]
        self.assertIsNone(self.owner("lost", rows, space("s1", "[acme1] task", "lost")))

    def test_only_a_live_parent_owns(self):
        rows = [row("p"), row("w", "p"), row("lost", "gone")]
        spaces = [space("s1", "[acme1] task", "p", "w", "lost")]
        self.assertEqual(self.owner("w", rows, *spaces), "p")
        self.assertIsNone(self.owner("lost", rows, *spaces))
        self.assertIsNone(self.owner("p", rows, *spaces))


if __name__ == "__main__":
    unittest.main()
