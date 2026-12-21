#!/usr/bin/env python3
"""Set or read the priority of a Herdr space (SPACE PRIORITIES, AGENTS.md; spec: herdr-dev references/sidebar.md).

  space-priority.py set   --space S (1|2|3|4|5|none)   ask tab-namer to set (or clear) the priority of S
  space-priority.py list                               print each open space with its priority

S = a space id or its exact name. A script cannot write shared.json (the app keeps it in memory), so `set` leaves one
request file per space in <app home>/data/tab-namer/space-priority/<space id> (content `1` ... `5` or `none`);
tab-namer (adoptSpacePriorities) applies it as the right-click menu does (setSpacePriority) within ~3 s and removes
the file. `set` waits for that (up to 15 s, --no-wait to skip) and exits 1 when it did not happen.
Local spaces only. Exit 1 with the error on stderr.
"""
import argparse
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import session as S  # noqa: E402

KEY = "herdr-spaces.priority"
VALID_ID = re.compile(r"^[A-Za-z0-9_-]+$")


class PriorityError(Exception):
    pass


def requests_dir():
    return os.path.join(S.APP_HOME, "data", "tab-namer", "space-priority")


def stored():
    """The shared priority map as saved on disk ({space id: {name, p}})."""
    try:
        with open(os.path.join(S.APP_HOME, "shared.json"), encoding="utf-8") as f:
            value = json.load(f).get(KEY)
    except (OSError, ValueError, AttributeError):
        return {}
    return value if isinstance(value, dict) else {}


def priority_of(space, saved, open_ids):
    """The priority the Spaces list shows: by id, else by the name of an entry whose space is not open."""
    e = saved.get(space["id"])
    if isinstance(e, dict) and e.get("p") in range(1, 6):
        return e["p"]
    for sid, e in saved.items():
        if sid not in open_ids and isinstance(e, dict) and e.get("name") == space.get("name") and e.get("p") in range(1, 6):
            return e["p"]
    return None


def find_space(spaces, space):
    hits = [s for s in spaces if s.get("id") == space] or [s for s in spaces if s.get("name") == space]
    if not hits:
        raise PriorityError(f"no space with id or name {space!r}")
    if len(hits) > 1:
        raise PriorityError(f"{len(hits)} spaces are named {space!r}: pass the space id")
    found = hits[0]
    if found.get("machine"):
        raise PriorityError("priorities are for local spaces")
    if not VALID_ID.match(str(found.get("id") or "")):
        raise PriorityError(f"space {found.get('name')!r} has no usable id")
    return found


def parse_priority(value):
    v = str(value).strip().lower()
    v = v[1:] if v.startswith("p") else v
    if v in ("none", "no", "0"):
        return None
    if v in ("1", "2", "3", "4", "5"):
        return int(v)
    raise PriorityError(f"priority must be 1 to 5 or none, not {value!r}")


def request(space_id, p):
    folder = requests_dir()
    os.makedirs(folder, exist_ok=True)
    tmp = os.path.join(folder, f".tmp{os.getpid()}-{space_id}")
    with open(tmp, "w") as f:
        f.write(f"{p if p else 'none'}\n")
    os.replace(tmp, os.path.join(folder, space_id))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    st = sub.add_parser("set")
    st.add_argument("--space", required=True)
    st.add_argument("priority")
    st.add_argument("--no-wait", action="store_true")
    sub.add_parser("list")
    args = ap.parse_args(argv)
    try:
        ls = S.herdr_ls()
        if ls is None:
            raise PriorityError("herdr-app ls did not answer")
        every = ls.get("spaces") or []
        spaces = [s for s in every if not s.get("machine")]
        open_ids = {s.get("id") for s in spaces}
        if args.cmd == "list":
            saved = stored()
            for s in spaces:
                p = priority_of(s, saved, open_ids)
                print(f"{('P' + str(p)) if p else '-':<3} {s.get('name')}  ({s.get('id')})")
            return 0
        p = parse_priority(args.priority)
        local = [x for x in spaces if args.space in (x.get("id"), x.get("name"))]
        space = find_space(spaces if local else every, args.space)  # a local space wins over a remote one of that name
        request(space["id"], p)
        label = f"P{p}" if p else "no priority"
        if args.no_wait:
            print(f"requested: {space.get('name')} -> {label}")
            return 0
        path = os.path.join(requests_dir(), space["id"])
        deadline = time.time() + 15
        while time.time() < deadline:
            if not os.path.exists(path) and priority_of(space, stored(), open_ids) == p:
                print(f"set: {space.get('name')} -> {label}")
                return 0
            time.sleep(0.5)
        if os.path.exists(path):
            raise PriorityError(f"tab-namer did not apply {label} to {space.get('name')!r} within 15 s "
                                f"(request kept: {path}); is the Herdr window open?")
        raise PriorityError(f"the priority of {space.get('name')!r} is not {label}: another change came in meanwhile")
    except PriorityError as e:
        print(f"space-priority: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
