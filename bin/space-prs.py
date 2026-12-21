#!/usr/bin/env python3
"""The PRs of a space's branches (SPACE PRS, the space row menu of hover-summary.js), read-only.

  space-prs.py --branches '[{"repo": "<owner/repo>", "branch": "<branch>"}, ...]' [--accounts '{"<owner>": "<gh login>"}']

ONE `gh pr list --state all` per GitHub repo, as the gh account `--accounts` names for its owner (shared
pr-flow.accounts), else the active account, else each other logged-in account in turn (`gh auth status` read once,
only after a failed read; one token per account). The whole run stops trying after BUDGET seconds.
Prints {"prs": [...], "failed": [...]}: prs = [{repo, branch, state, number, url, title}] for the given
branches, OPEN and MERGED PRs only (a CLOSED one does not count); failed = ["owner/repo", ...] whose read failed (the
caller keeps their last PRs). The script never fails on one.
"""
import argparse
import concurrent.futures
import json
import os
import subprocess
import threading
import time

LIMIT = 100  # newest PRs per repo; an older branch PR falls out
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
    if not login:
        return None
    code, token = run(["gh", "auth", "token", "--user", login])
    return dict(os.environ, GH_TOKEN=token.strip()) if code == 0 and token.strip() else None


def repo_prs(slug, accounts, known_logins, env_of=as_account):
    owner = slug.split("/")[0]
    args = ["gh", "pr", "list", "-R", slug, "--state", "all", "--limit", str(LIMIT), "--json", "number,state,headRefName,url,title"]

    def candidates():  # lazy: the logged-in accounts are read only once the reads before them failed
        yield accounts.get(owner)
        yield None  # the active account
        yield from (login for login, active in known_logins() if not active)

    tried = set()
    for login in candidates():
        if login in tried:
            continue
        tried.add(login)
        env = env_of(login) if login else None
        if login and env is None:
            continue
        code, out = run(args, env)
        if code == 0:
            try:
                return json.loads(out)
            except ValueError:
                return None
    return None


def space_prs(branches, accounts):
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
        found = dict(zip(wanted, pool.map(lambda s: repo_prs(s, accounts, known_logins, env_of), wanted)))
    for slug, prs in found.items():
        if not isinstance(prs, list):
            failed.append(slug)
            continue
        for pr in prs:
            if isinstance(pr, dict) and pr.get("headRefName") in wanted[slug] and pr.get("state") in ("OPEN", "MERGED"):
                out.append({"repo": slug, "branch": pr["headRefName"], "state": pr["state"], "number": pr.get("number"), "url": pr.get("url"),
                            "title": pr.get("title")})
    return {"prs": out, "failed": failed}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--branches", required=True)
    parser.add_argument("--accounts", default="{}")
    a = parser.parse_args()
    try:
        branches = json.loads(a.branches)
        accounts = {str(k).lower(): v for k, v in (json.loads(a.accounts) or {}).items()}
    except (ValueError, AttributeError):
        branches, accounts = [], {}
    listed = lambda v: [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []
    print(json.dumps(space_prs(listed(branches), accounts)))


if __name__ == "__main__":
    main()
