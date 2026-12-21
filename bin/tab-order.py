#!/usr/bin/env python3
"""Put tabs of one space in a given order, right after its pinned tabs (the tab-namer mod keeps pinned tabs first).

  tab-order.py --space <space id or exact name> --order <tab id>,<tab id>,...

Tabs not listed keep their order after the listed ones; unknown ids and pinned tabs in the list are skipped. Run it
again whenever the order should change: nothing keeps it afterward but the user. Prints the moves made.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import session  # noqa: E402

PINS_KEY = "herdr-tabs.pinned"


def pinned_ids():
    shared = session.read_json(os.path.join(session.APP_HOME, "shared.json")) or {}
    pins = shared.get(PINS_KEY)
    return set(pins) if isinstance(pins, dict) else set()


def wanted(tab_ids, order, pinned):
    """The full order: pinned tabs (as they are), the listed ones, then the rest as they are."""
    head = [t for t in tab_ids if t in pinned]
    listed = [t for t in dict.fromkeys(order) if t in tab_ids and t not in pinned]
    rest = [t for t in tab_ids if t not in pinned and t not in listed]
    return head + listed + rest


def moves(tab_ids, target):
    """The tab.move calls [{id, index}] (1-based) that turn tab_ids into target."""
    now = list(tab_ids)
    out = []
    for i, tid in enumerate(target):
        if now[i] == tid:
            continue
        now.remove(tid)
        now.insert(i, tid)
        out.append({"id": tid, "index": i + 1})
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--space", required=True)
    ap.add_argument("--order", required=True)
    a = ap.parse_args(argv)
    ls = session.herdr_ls()
    if not ls:
        print("error: herdr-app ls did not answer", file=sys.stderr)
        return 1
    space = next((s for s in ls["spaces"] if a.space in (s.get("id"), s.get("name"))), None)
    if not space:
        print(f"error: no space {a.space}", file=sys.stderr)
        return 1
    ids = [t["id"] for t in space.get("tabs", [])]
    plan = moves(ids, wanted(ids, [x.strip() for x in a.order.split(",") if x.strip()], pinned_ids()))
    for m in plan:
        session.do("tab.move", **m)
    print(json.dumps(plan))
    return 0


if __name__ == "__main__":
    sys.exit(main())
