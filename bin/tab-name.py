#!/usr/bin/env python3
"""Name the tab of one terminal once: lowercase, at most three words, an optional "[<prefix>] " in front.

  tab-name.py --terminal <t> [--prefix <word>] --title "<text>"
  tab-name.py --terminal <t> [--prefix <word>] --from-prompt     the title of the terminal's first prompt

For callers that name their own tabs (an Orchestrator naming its workers' tabs with their app role, e.g. "[api] login
form"). The tab-namer mod names unnamed agent tabs by itself with the plain title (no prefix).
Refused (exit 1, nothing renamed): a remote or unknown terminal, an empty title, or a title another agent tab of the
same space already has (AGENTS.md, Naming: the words after the prefix count, app tabs "[<x>] app" do not).
Prints the name given.
"""
import argparse
import importlib.util
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import session  # noqa: E402

FILLER = {"the", "a", "an", "to", "for", "of", "and", "in", "on", "with", "from", "into", "at", "by"}
AGENT_APPS = {"claude-code", "claude", "codex"}


def three_words(text):
    words = re.sub(r"[^a-z0-9 _./-]+", " ", (text or "").lower()).split()
    kept = [w for w in words if w not in FILLER] or words
    return " ".join(kept[:3])


def prefix_word(text):
    word = re.sub(r"[^a-z0-9-]+", "-", (text or "").lower()).strip("-")
    return word


def title_of(name):
    return re.sub(r"^\[[^\]]*\]\s*", "", (name or "").lower()).strip()


def tab_name(title, prefix=""):
    t = three_words(title)
    if not t:
        return ""
    p = prefix_word(prefix)
    return f"[{p}] {t}" if p else t


def locate(ls, terminal):
    """(space, tab) holding the terminal, or (None, None)."""
    for space in ls.get("spaces", []):
        for tab in space.get("tabs", []):
            if any(x.get("terminal") == terminal for x in tab.get("terminals", [])):
                return space, tab
    return None, None


def taken(space, tab_id, name):
    """True when another tab of the space holds a live agent and has the title of `name`."""
    want = title_of(name)
    for tab in space.get("tabs", []):
        if tab.get("id") == tab_id or title_of(tab.get("name")) != want:
            continue
        if any((x.get("app") or "") in AGENT_APPS for x in tab.get("terminals", [])):
            return True
    return False


def prompt_title(terminal):
    spec = importlib.util.spec_from_file_location("prompt_title", os.path.join(os.path.dirname(__file__), "prompt-title.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    record = mod.collect([terminal]).get(terminal) or {}
    if not record.get("title") and record.get("prompt"):
        return mod.first_words(record["prompt"])
    return record.get("title") or ""


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--terminal", required=True)
    ap.add_argument("--prefix", default="")
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument("--title")
    group.add_argument("--from-prompt", action="store_true")
    a = ap.parse_args(argv)
    if "/" in a.terminal:
        print("error: a remote terminal's tab is not named here", file=sys.stderr)
        return 1
    ls = session.herdr_ls()
    if not ls:
        print("error: herdr-app ls did not answer", file=sys.stderr)
        return 1
    space, tab = locate(ls, a.terminal)
    if not tab:
        print(f"error: no tab shows terminal {a.terminal}", file=sys.stderr)
        return 1
    name = tab_name(prompt_title(a.terminal) if a.from_prompt else a.title, a.prefix)
    if not name:
        print("error: no title (no first prompt yet, or an empty --title)", file=sys.stderr)
        return 1
    if taken(space, tab["id"], name):
        print(f"error: another agent tab of {space.get('name')} is titled {title_of(name)!r}", file=sys.stderr)
        return 1
    if tab.get("name") != name:
        session.do("tab.rename", id=tab["id"], name=name)
    print(name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
