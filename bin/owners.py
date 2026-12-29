#!/usr/bin/env python3
"""QUESTION OWNERS (herdr-dev skill, references/panels.md): the agent that relays an agent's questions to the user.

hc has no command to change a parent, so a worker whose Orchestrator was lost keeps naming the dead one. The owner is
worked out here instead, first match:
  1. an agent in the Orchestrator folder: none, it is an Orchestrator;
  2. its hc parent, while that is live and runs an agent;
  3. an agent that leads others (live hc children and no parent, or live child agents): none;
  4. the live Orchestrator of its space: its own tab there, else the one most workers there report to;
  5. the permanent Orchestrator (bin/overseer.py), while it runs;
  6. none: its questions show in the Questions panel.
No Orchestrator folder set: steps 4 and 5 are off. The same rule for the mods: herdr-mods/terminal-icon.js questionOwners.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import integration  # noqa: E402
import models  # noqa: E402

OVERSEER = "herdr-overseer"  # the hc name of the permanent Orchestrator
CHAT_LABEL = "review.chat"  # bin/review-chat.py: a Review chat is never an Orchestrator
CHAT_FOLDER = ".review-chat"


def harness_of(row):
    return models.harness_of_app(str(row.get("agent") or "").removeprefix("herdr-"))


def is_agent(row):
    """A Claude or Codex row, also while its launcher (bin/herdr-*) still starts."""
    return bool(row) and bool(harness_of(row))


def is_review_chat(row):
    """By its label (hc get) or its folder (hc ls gives no labels): <workspace>/.review-chat/<space>."""
    return CHAT_LABEL in (row.get("labels") or {}) or os.path.basename(os.path.dirname(row.get("cwd") or "")) == CHAT_FOLDER


def is_orchestrator(row):
    """A live agent in the Orchestrator folder (INTEGRATION CONTRACT)."""
    return is_agent(row) and integration.in_orchestrator_home(row.get("cwd")) and not is_review_chat(row)


def place(row):
    """"<space> / <tab>" of a live terminal; the permanent Orchestrator has neither: the app calls it the Overseer."""
    return "overseer / overseer" if row.get("name") == OVERSEER else row.get("where") or ""


def space_terminals(sp):
    return [t["terminal"] for tab in sp.get("tabs") or [] for t in tab.get("terminals") or [] if t.get("terminal")]


def orchestrator_of(terminals, live, leads=is_orchestrator):
    """The Orchestrator of the space that holds `terminals` (live: address -> hc ls row): the first one with a tab
    there, else the one most of them name as hc parent. `leads(row)`: what counts as an Orchestrator."""
    own = next((a for a in terminals if leads(live.get(a))), None)
    if own:
        return own
    votes = {}
    for a in terminals:
        parent = (live.get(a) or {}).get("parent")
        if parent and leads(live.get(parent)):
            votes[parent] = votes.get(parent, 0) + 1
    return max(votes, key=votes.get) if votes else None


class Owners:
    """The owners of one `hc ls` read. rows: its live terminals; spaces(): `herdr-app ls` spaces or None, asked once
    and only when an agent's space is needed."""

    def __init__(self, rows, spaces):
        self.live = {r["address"]: r for r in rows if r.get("address")}
        self.children = {}
        for r in self.live.values():
            if r.get("parent"):
                self.children.setdefault(r["parent"], []).append(r)
        self._read = spaces
        self._spaces = None
        self._found = {}

    def leads(self, addr):
        """An Orchestrator: by its folder, or by its live children (step 3: agents only, narrower than ORCHESTRATOR BY CHILDREN)."""
        row = self.live.get(addr)
        if is_orchestrator(row):
            return True
        if not is_agent(row) or is_agent(self.live.get(row.get("parent"))):
            return False
        kids = self.children.get(addr) or []
        return any(is_agent(k) for k in kids) or (bool(kids) and not row.get("parent"))

    def _leads_agents(self, row):
        return bool(row) and self.leads(row["address"]) and any(is_agent(k) for k in self.children.get(row["address"]) or [])

    def spaces(self):
        """[(id, name, [terminal])] of the local spaces; from the rows' `where` when the window does not answer."""
        if self._spaces is None:
            read = self._read()
            if read is None:
                named = {}
                for r in self.live.values():
                    name = where_space(r)
                    if name:
                        named.setdefault(name, []).append(r["address"])
                self._spaces = [(name, name, terminals) for name, terminals in named.items()]
            else:
                self._spaces = [(s.get("id"), s.get("name") or "", space_terminals(s)) for s in read if not s.get("machine")]
        return self._spaces

    def space_of(self, addr):
        found = next((s for s in self.spaces() if addr in s[2]), None)
        if found:
            return found
        name = where_space(self.live.get(addr) or {})  # in no tab (parked): the only space with its `where` name
        hits = [s for s in self.spaces() if name and s[1] == name]
        return hits[0] if len(hits) == 1 else None

    def of_space(self, space):
        """The live Orchestrator of one of spaces(), else None. One in the Orchestrator folder comes first."""
        if space[0] not in self._found:
            self._found[space[0]] = None if space[1].lower() in integration.ORC_SPACES else (
                orchestrator_of(space[2], self.live) or orchestrator_of(space[2], self.live, self._leads_agents))
        return self._found[space[0]]

    def owner(self, addr):
        row = self.live.get(addr)
        if not is_agent(row) or is_orchestrator(row):
            return None
        if is_agent(self.live.get(row.get("parent"))):
            return row["parent"]
        if self.leads(addr) or not integration.ORCHESTRATOR_DIR or is_review_chat(row):
            return None
        space = self.space_of(addr)
        found = self.of_space(space) if space else None
        return found or next((a for a, r in self.live.items() if r.get("name") == OVERSEER and is_orchestrator(r)), None)


def where_space(row):
    return str(row.get("where") or "").split(" / ")[0]
