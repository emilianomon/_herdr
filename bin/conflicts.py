#!/usr/bin/env python3
"""CONFLICT WARNINGS (herdr-dev skill, references/system.md): agents of different Orchestrators that change the same
files, or work on the same branch, on this machine. Read-only.

  conflicts.py [--json]     every open case now

A case is one of:
  files    agents in one folder changed the same file: it has uncommitted changes and the session record of each of
           them shows an edit since the file's last commit
  clones   the same file is changed, with other content, in two folders of one repo: uncommitted, or in commits that no
           shared branch of the remote holds (its default, protected and integration branches) and the other folder lacks
  branch   one branch is checked out in two folders of one repo and at least one of them has changes
JSON: [{kind, repo, branch, folders, files, agents: [{address, name, orchestrator, space, folder}]}] (branch: null when
the folders are on different ones).

Who changed a file: an edit tool names it. A shell command that names the file counts when the file was last written
while it ran and no other agent's edit fits that moment; so of several shell writes only the last one before a look is
seen, and a file with no clear author is no case. bin/overseer.py looks every few minutes and keeps what it saw
(`cache`), then tells the permanent Orchestrator, which warns the Orchestrators.
"""
import argparse
import bisect
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import glob
import itertools
import json
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import integration  # noqa: E402
import owners  # noqa: E402
import session as S  # noqa: E402

CACHE = os.path.join(S.SESSION_DIR, "overseer", "edits.json")
EDIT_TOOLS = ("Edit", "Write", "MultiEdit", "NotebookEdit")
SHELL_TOOLS = ("Bash",)
MARKS = (b'"tool_use', b'"tool_result"', b'"custom_tool_call', b'"function_call')


def git(folder, *args):
    """stdout of a read-only git command, None when it fails. Takes no lock: agents work in the folder."""
    try:
        p = subprocess.run(["git", "-C", folder, *args], capture_output=True, timeout=20,
                           env={**S.CLEAN_ENV, "GIT_OPTIONAL_LOCKS": "0"})
    except (OSError, subprocess.SubprocessError):
        return None
    return p.stdout.decode("utf-8", "replace") if p.returncode == 0 else None


def names(out):
    return {n for n in (out or "").split("\0") if n}


# ---------------------------------------------------------------- folders

def place(cwd):
    """(top folder, repo key, repo name) of a folder, None outside git. Clones and worktrees of one repo share the key."""
    out = (git(cwd, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir") or "").splitlines()
    if len(out) != 2:
        return None
    url = (git(cwd, "config", "--get", "remote.origin.url") or "").strip()
    key = re.sub(r"^[a-z+]+://|^[^@/]+@|\.git/?$", "", re.sub(r"^([a-z+]+://)[^@/]+@", r"\1", url)).replace(":", "/").lower() or out[1]
    return out[0], key, re.sub(r"\.git$", "", os.path.basename(url.rstrip("/"))) or os.path.basename(out[0])


def shared_branches():
    return {"HEAD", "main", "master", *integration.VALUES["protectedBranches"], *integration.VALUES["integrationBranches"]}


def commits(folder, *args):
    """[(hash, commit time, its files)] of `git log`, newest first."""
    out, found = git(folder, "log", "--no-show-signature", "--no-renames", "--name-only", "--format=%x01%H %ct", "-z", *args), []
    for part in (out or "").split("\0"):
        part = part.lstrip("\n")
        if part.startswith("\x01"):
            head, _, part = part[1:].partition("\n")
            found.append((*head.split(), []))
            part = part.lstrip("\n")
        if part and found:
            found[-1][2].append(part)
    return found


def uncommitted(folder):
    out = git(folder, "status", "--porcelain", "--no-renames", "-uall", "-z")
    return None if out is None else {e[3:] for e in names(out)}


def changes(folder):
    """{branch, dirty, own}: its uncommitted files, and {file: its last commit} of the commits no shared branch has."""
    dirty, own = uncommitted(folder) or set(), {}
    branch = (git(folder, "branch", "--show-current") or "").strip()
    refs = (git(folder, "for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin") or "").split()
    if refs:
        shared = [f"refs/remotes/origin/{b}" for b in refs if b in shared_branches()]
        others = shared or ([f"--exclude=origin/{glob.escape(branch)}"] if branch else []) + ["--remotes=origin"]
        for commit, _, files in commits(folder, "--no-merges", "HEAD", "--not", *others):
            for f in files:
                own.setdefault(f, commit)
    return {"branch": branch, "dirty": dirty, "own": own}


def missing(folder, hashes):
    """Those of `hashes` that are not in the history of the folder's HEAD."""
    if not hashes:
        return set()
    known = set((git(folder, "rev-list", "--no-walk", "--ignore-missing", *hashes) or "").split())
    return hashes - known | hashes & set((git(folder, "rev-list", *known, "--not", "HEAD") or "").split() if known else ())


def theirs(state, other, files):
    """The files a folder changed in a way the other folder lacks."""
    lacks = missing(other, {state["own"][f] for f in files if f in state["own"]})
    return {f for f in files if f in state["dirty"] or state["own"].get(f) in lacks}


def same(a, b):
    """True when both files hold the same (or neither exists)."""
    try:
        if os.path.getsize(a) != os.path.getsize(b):
            return False
        with open(a, "rb") as f, open(b, "rb") as g:
            return f.read() == g.read()
    except OSError:
        return os.path.isfile(a) == os.path.isfile(b)


# ---------------------------------------------------------------- who changed a file

def moment(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def calls(record):
    """The calls and results of one transcript line: ("call", id, tool, text), ("end", id, failed)."""
    content = (record.get("message") or {}).get("content") if isinstance(record.get("message"), dict) else None
    for b in content if isinstance(content, list) else []:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "tool_use" and b.get("name") in EDIT_TOOLS + SHELL_TOOLS:
            given = b.get("input") if isinstance(b.get("input"), dict) else {}
            edits = b["name"] in EDIT_TOOLS
            yield "call", b.get("id"), edits, str((given.get("file_path") or given.get("notebook_path")) if edits else given.get("command"))
        elif b.get("type") == "tool_result":
            yield "end", b.get("tool_use_id"), bool(b.get("is_error"))
    p = record.get("payload")
    if record.get("type") == "response_item" and isinstance(p, dict):  # Codex: its shell and patch calls are one kind
        if p.get("type") in ("custom_tool_call", "function_call"):
            yield "call", p.get("call_id"), False, str(p.get("input") or p.get("arguments") or "")
        elif p.get("type") in ("custom_tool_call_output", "function_call_output"):
            yield "end", p.get("call_id"), False


def finished(path, start):
    """([(from, to, edits, text)] of the calls that ended after byte `start`, where the next read starts: the first call
    that still runs, else the end)."""
    done, running = [], {}
    try:
        with open(path, "rb") as f:
            if start > os.fstat(f.fileno()).st_size:
                start = 0
            f.seek(start)
            at = start
            for line in f:
                if not line.endswith(b"\n"):
                    break  # still being written
                here, at = at, at + len(line)
                if not any(m in line for m in MARKS):
                    continue
                try:
                    record = json.loads(line)
                    when = moment(record["timestamp"])
                except (ValueError, KeyError, TypeError, AttributeError):
                    continue
                for what, key, *rest in calls(record):
                    if what == "call":
                        running[key] = (here, when, *rest)
                    elif key in running:
                        _, begun, edits, text = running.pop(key)
                        if not (edits and rest[0]):
                            done.append((begun, when, edits, text))
    except OSError:
        return [], start
    return done, min([r[0] for r in running.values()], default=at)


def transcripts(address):
    """(session id, its transcript and those of its sub-agents)."""
    g = S.hc_get(address)
    e = S.classify(g, None, {}, None, None) if g else {}
    path = S.transcript_of(e.get("kind"), e.get("session"), e.get("session_cwd") or e.get("cwd"))
    return (e["session"], [path, *glob.glob(os.path.join(glob.escape(os.path.splitext(path)[0]), "subagents", "*.jsonl"))]) if path else (None, [])


def authors(folder, agents, cache):
    """{file: {address}} of the uncommitted files; `cache` keeps what was seen: {folder: {read: {path: byte}, edits: {file: {session: time}}}}."""
    kept = cache.setdefault(folder, {"read": {}, "edits": {}})
    before, read, seen = kept["read"], {}, kept["edits"]
    who, shells, tools = {}, [], []
    for address in agents:
        sid, paths = transcripts(address)
        if not sid:
            continue
        who[sid] = address
        for path in paths:
            done, read[path] = finished(path, before.get(path, 0))
            for begun, ended, edits, text in done:
                (tools if edits else shells).append((begun, ended, sid, text))
    dirty = uncommitted(folder)  # after the records: an edit read there is in it
    if dirty is None:
        return {}  # the same records are read again
    kept["read"] = read
    for gone in [f for f in seen if f not in dirty]:
        del seen[gone]
    base = folder + os.sep

    def changed(name, sid, when):
        by = seen.setdefault(name, {})
        by[sid] = max(when, by.get(sid, 0))

    for begun, ended, sid, text in tools:
        name = os.path.relpath(os.path.realpath(text), folder) if os.path.realpath(text).startswith(base) else None
        if name in dirty:
            changed(name, sid, ended)
    if shells:
        written = []
        for name in dirty:
            try:
                written.append((os.stat(base + name).st_mtime, name))
            except OSError:
                continue
        written.sort()
        fits = {}
        for begun, ended, sid, text in shells:
            for i in range(bisect.bisect_left(written, (begun, "")), len(written)):
                when, name = written[i]
                if when > ended:
                    break
                if os.path.basename(name) in text:
                    fits.setdefault((name, when), set()).add(sid)
        for (name, when), sids in fits.items():
            sid = next(iter(sids))
            if len(sids) == 1 and all(t < when for s, t in seen.get(name, {}).items() if s != sid):  # else the write is that edit
                changed(name, sid, when)
    several = {f: {who[s]: t for s, t in by.items() if s in who} for f, by in seen.items()}
    return since_commit(folder, {f: by for f, by in several.items() if len(by) > 1})


def since_commit(folder, several):
    """Drops the edits made before the file's last commit."""
    if not several:
        return {}
    oldest = min(t for by in several.values() for t in by.values())
    last = {}
    for _, when, files in commits(folder, f"--since={int(oldest)}", "HEAD"):
        for f in files:
            last[f] = max(last.get(f, 0), int(when))
    return {f: {a for a, t in by.items() if t > last.get(f, 0)} for f, by in several.items()}


# ---------------------------------------------------------------- cases

def lead(own, address):
    """The Orchestrator an agent works for: itself, the one of its space (a restore changes the hc parent), else its
    topmost owner. None for one that only the permanent Orchestrator owns."""
    row = own.live[address]
    if owners.is_orchestrator(row):
        return None if row.get("name") == owners.OVERSEER else address
    space = own.space_of(address)
    found = own.of_space(space) if space else None
    if found and own.live[found].get("name") != owners.OVERSEER:
        return found
    above, found = own.owner(address), address
    while above and own.live[above].get("name") != owners.OVERSEER:
        above, found = own.owner(above), above
    return found if found != address or own.leads(address) else None


def find(own, cache):
    """(cases, whether agents of different Orchestrators share a repo). own: owners.Owners of the live terminals."""
    leads = {a: lead(own, a) for a, r in own.live.items() if owners.is_agent(r) and not owners.is_review_chat(r)}
    leads = {a: o for a, o in leads.items() if o}
    with ThreadPoolExecutor(8) as pool:
        cwds = sorted({own.live[a].get("cwd") for a in leads if own.live[a].get("cwd")})
        places = {c: p for c, p in zip(cwds, pool.map(place, cwds)) if p}
        repos, title = {}, {}
        for a in sorted(leads):
            at = places.get(own.live[a].get("cwd"))
            if at:
                repos.setdefault(at[1], {}).setdefault(at[0], []).append(a)
                title[at[1]] = at[2]
        repos = {k: folders for k, folders in repos.items() if len({leads[a] for agents in folders.values() for a in agents}) > 1}
        tops = [f for folders in repos.values() for f in folders]
        state = dict(zip(tops, pool.map(changes, tops)))
    for folder in [f for f in cache if f not in state]:
        del cache[folder]

    def case(kind, key, folders, branch, files, agents):
        return {"kind": kind, "repo": title[key], "branch": branch or None, "folders": folders, "files": sorted(files), "agents": [
            {"address": a, "name": own.live[a].get("name") or "", "orchestrator": leads[a], "space": (own.space_of(a) or ("", ""))[1],
             "folder": places[own.live[a]["cwd"]][0]} for a in agents]}

    cases = []
    for key, folders in repos.items():
        for folder, agents in folders.items():
            if len({leads[a] for a in agents}) < 2:
                continue
            groups = {}
            for file, by in authors(folder, agents, cache).items():
                if len({leads[a] for a in by}) > 1:
                    groups.setdefault(tuple(sorted(by)), []).append(file)
            cases += [case("files", key, [folder], state[folder]["branch"], files, by) for by, files in groups.items()]
        for a, b in itertools.combinations(sorted(folders), 2):
            agents, x, y = folders[a] + folders[b], state[a], state[b]
            if len({leads[i] for i in agents}) < 2:
                continue
            both = {f for f in (x["dirty"] | set(x["own"])) & (y["dirty"] | set(y["own"])) if not same(os.path.join(a, f), os.path.join(b, f))}
            both = theirs(y, a, theirs(x, b, both))
            branch = x["branch"] if x["branch"] == y["branch"] else None
            if both:
                cases.append(case("clones", key, [a, b], branch, both, agents))
            if branch and any(s["dirty"] or s["own"] for s in (x, y)):
                cases.append(case("branch", key, [a, b], branch, [], agents))
    return cases, bool(repos)


def who(agent):
    return f"{agent['address']} {agent['name']}".strip() + ("" if agent["orchestrator"] == agent["address"] else f" ({agent['orchestrator']})")


def sides(case):
    """The two or more sides of a case, as a line names them."""
    if case["kind"] == "files":
        return [who(a) for a in case["agents"]]
    return [f"{os.path.basename(f)} ({', '.join(sorted({a['orchestrator'] for a in case['agents'] if a['folder'] == f}))})" for f in case["folders"]]


def describe(case, files=None):
    """One case in words; `files`: the ones to name (default all)."""
    files, parts = case["files"] if files is None else files, sides(case)
    both = f"{', '.join(parts[:-1])} and {parts[-1]}"
    if case["kind"] == "branch":
        return f"{case['repo']}: branch {case['branch']} is checked out in {both}"
    more = len(files) - 1
    what = files[0] + (f" and {more} more file{'s' if more > 1 else ''}" if more else "")
    return f"{case['repo']}{' (' + case['branch'] + ')' if case['branch'] else ''}: {what} changed {'by' if case['kind'] == 'files' else 'in'} {both}"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Agents of different Orchestrators on the same files or branch, read-only.")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    rows, ls = S.hc_live(), S.herdr_ls()
    if rows is None or ls is None:
        print("conflicts: Herdr does not answer", file=sys.stderr)
        return 1
    cases, _ = find(owners.Owners(rows, lambda: ls["spaces"]), S.read_json(CACHE) or {})
    if a.json:
        print(json.dumps(cases))
        return 0
    for c in cases:
        print(describe(c))
        for f in c["files"]:
            print(f"  {f}")
    if not cases:
        print("no conflicts")
    return 0


if __name__ == "__main__":
    sys.exit(main())
