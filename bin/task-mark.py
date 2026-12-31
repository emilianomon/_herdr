#!/usr/bin/env python3
"""Set or list the task mark of an Orchestrator's terminal (TASK MARKS, AGENTS.md; spec: herdr-dev references/sidebar.md).

  task-mark.py set (ready|done|none) [--terminal T]   mark T, or clear its mark with `none`
  task-mark.py list [--json]                          print each marked live terminal

ready = its task's work is reported done and waits for review or merge; done = it closed its task. The Spaces list shows
the mark where `needs you` shows. T = a terminal address or hc name, the caller's own terminal when left out. One mark
per terminal: a new one replaces the old one.
The mark is two hc labels on the terminal (herdr.mark, herdr.mark-at = when it was set, ms), so it follows the terminal
and ends with it. tab-namer (dropReady) takes `ready` off when an agent of that Orchestrator starts working; `done` stays
until a new `set`.
Exit 0: done (`none` with no mark too). Exit 1: not done, the reason on stderr. Exit 2: wrong arguments.
ready and done are refused for a terminal with no agent, a worker (its hc parent is a live agent, unless it is in the
Orchestrator folder) and a Review chat.
"""
import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import owners  # noqa: E402
import session as S  # noqa: E402


class MarkError(Exception):
    pass


def live_rows():
    rows = S.hc_live()
    if rows is None:
        raise MarkError("hc ls did not answer")
    return {r.get("address"): r for r in rows}


def find_terminal(term):
    """The address of a live terminal of this computer, given by address or hc name."""
    if not term:
        raise MarkError("no --terminal, and the caller runs in no hc terminal")
    g = S.hc_get(term) or {}
    addr = g.get("address") or ""
    if "/" in term or "/" in addr:
        raise MarkError("marks are for terminals of this computer")
    if not S.ADDRESS.match(addr) or g.get("state") != "live":
        raise MarkError(f"no live terminal {term!r}")
    return addr


def check_target(addr):
    """Raises MarkError unless the terminal can speak for a task: an agent that is no worker and no Review chat."""
    live = live_rows()
    row = live.get(addr) or {}
    if not owners.is_agent(row):
        raise MarkError(f"{addr} runs no agent")
    if owners.is_review_chat(row):
        raise MarkError(f"{addr} is a Review chat")
    parent = live.get(row.get("parent"))
    if owners.is_agent(parent) and not owners.is_orchestrator(row):
        raise MarkError(f"{addr} is a worker of {parent['address']}: mark its Orchestrator")


def set_mark(term, mark):
    addr = find_terminal(term)
    if mark != "none":
        check_target(addr)
    values = ("", "") if mark == "none" else (mark, int(time.time() * 1000))
    code, out, err = S.sh([S.HC, "label", addr, f"{S.MARK}={values[0]}", f"{S.MARK_AT}={values[1]}"])
    if code != 0:
        raise MarkError(f"hc label failed: {(err or out).strip()[-300:]}")
    return addr


def marked():
    """The marked live terminals, `ready` ones first (hc ls gives no labels, but can filter by one)."""
    out = []
    for mark in S.MARKS:
        d = S.jcall([S.HC, "ls", "--label", f"{S.MARK}={mark}", "--json"])
        if not isinstance(d, dict) or not isinstance(d.get("terminals"), list):
            raise MarkError("hc ls --label did not answer")
        for row in d["terminals"]:
            if row.get("state") != "live":
                continue
            at = ((S.hc_get(row["address"]) or {}).get("labels") or {}).get(S.MARK_AT) or ""
            out.append({"mark": mark, "terminal": row["address"], "name": row.get("name") or "",
                        "where": owners.place(row), "at": int(at) if at.isdigit() else None})
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    st = sub.add_parser("set")
    st.add_argument("mark", choices=[*S.MARKS, "none"])
    st.add_argument("--terminal", default=os.environ.get("HC_TERMINAL_ID"))
    ls = sub.add_parser("list")
    ls.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    try:
        if args.cmd == "set":
            print(f"set: {set_mark(args.terminal, args.mark)} -> {args.mark}")
            return 0
        rows = marked()
        if args.json:
            print(json.dumps(rows))
            return 0
        for r in rows:
            at = time.strftime("%Y-%m-%d %H:%M", time.localtime(r["at"] / 1000)) if r["at"] else "-"
            print(f"{r['mark']:<5} {r['terminal']:<6} {r['name'] or '-'}  {r['where'] or '-'}  {at}")
        return 0
    except MarkError as e:
        print(f"task-mark: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
