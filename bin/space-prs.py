#!/usr/bin/env python3
"""The PRs of the given branches (SPACE PRS, the space, agent and tab menus of hover-summary.js), read-only.

  space-prs.py --branches '[{"repo": "<owner/repo>", "branch": "<branch>"}, ...]'

ONE `gh pr list --state all` per GitHub repo (its newest PRs; one branch: only that branch's; a branch missing from a full
list: one more for it), as the active gh account, else each other logged-in account in turn
(`gh auth status` read once, only after a failed read; one token per account). The whole run stops trying after BUDGET seconds.
Prints {"prs": [...], "failed": [...]}: prs = [{repo, branch, state, number, url, title}] for the given
branches, OPEN and MERGED PRs only (a CLOSED one does not count); failed = ["owner/repo" or "owner/repo:branch", ...]
whose read failed (the caller keeps their last PRs). The script never fails on one.
"""
import argparse
import concurrent.futures
import json
import os
import subprocess
import threading
import time

LIMIT = 100  # newest PRs per list
TIMEOUT = 30
BUDGET = 75  # the whole run, under the 90 s hover-summary.js gives it, so the repos read in time are still printed
DEADLINE = None  # time.monotonic() end of this run (space_prs)


def run(args, env=None):
    left = TIMEOUT if DEADLINE is None else min(TIMEOUT, DEADLINE - time.monotonic())
    if left <= 0:
        return 1, ""
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=left, env=env)
        return r.returncode, r.stdout
    except (OSError, subprocess.TimeoutExpired):
        return 1, ""


def logins():
    code, out = run(["gh", "auth", "status", "--json", "hosts"])
    try:
        hosts = json.loads(out).get("hosts", {}).get("github.com", []) if code == 0 else []
    except ValueError:
        return []
    return [(a["login"], bool(a.get("active"))) for a in hosts if a.get("state") == "success"]


def as_account(login):
    code, token = run(["gh", "auth", "token", "--user", login])
    return dict(os.environ, GH_TOKEN=token.strip()) if code == 0 and token.strip() else None


def repo_prs(slug, branches, known_logins, env_of=as_account):
    args = ["gh", "pr", "list", "-R", slug, "--state", "all", "--limit", str(LIMIT), "--json", "number,state,headRefName,url,title"]

    def read(env, *more):
        code, out = run([*args, *more], env)
        return json.loads(out) if code == 0 else None

    def of_branches(env):
        if len(branches) == 1:
            prs = read(env, "--head", *branches)
            return None if prs is None else (prs, [])
        prs, unread = read(env), []
        if prs is None:
            return None
        if len(prs) >= LIMIT:
            for branch in sorted(set(branches) - {pr.get("headRefName") for pr in prs}):
                older = read(env, "--head", branch)
                if older is None:
                    unread.append(branch)
                prs += older or []
        return prs, unread

    def candidates():  # lazy: the logged-in accounts are read only once the reads before them failed
        yield None  # the active account
        yield from (login for login, active in known_logins() if not active)

    for login in candidates():
        env = env_of(login) if login else None
        if login and env is None:
            continue
        try:
            found = of_branches(env)
        except ValueError:
            return None
        if found is not None:
            return found
    return None


def space_prs(branches):
    wanted = {}
    for b in branches:
        repo, branch = str(b.get("repo") or "").strip().lower(), b.get("branch")
        if repo.count("/") == 1 and all(repo.split("/")) and isinstance(branch, str) and branch:
            wanted.setdefault(repo, set()).add(branch)
    global DEADLINE
    DEADLINE = time.monotonic() + BUDGET
    lock, cache, envs = threading.Lock(), {}, {}

    def known_logins():
        with lock:
            if "logins" not in cache:
                cache["logins"] = logins()
            return cache["logins"]

    def env_of(login):
        with lock:
            if login not in envs:
                envs[login] = as_account(login)
            return envs[login]

    out, failed = [], []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        found = dict(zip(wanted, pool.map(lambda s: repo_prs(s, wanted[s], known_logins, env_of), wanted)))
    for slug, answer in found.items():
        if answer is None:
            failed.append(slug)
            continue
        prs, unread = answer
        failed += [f"{slug}:{branch}" for branch in unread]
        for pr in prs:
            if isinstance(pr, dict) and pr.get("headRefName") in wanted[slug] and pr.get("state") in ("OPEN", "MERGED"):
                out.append({"repo": slug, "branch": pr["headRefName"], "state": pr["state"], "number": pr.get("number"), "url": pr.get("url"),
                            "title": pr.get("title")})
    return {"prs": out, "failed": failed}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--branches", required=True)
    a = parser.parse_args()
    try:
        branches = json.loads(a.branches)
    except ValueError:
        branches = []
    listed = lambda v: [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []
    print(json.dumps(space_prs(listed(branches))))


if __name__ == "__main__":
    main()
