#!/usr/bin/env python3
"""AGNOSTIC REPO guard: lists lines of this repo that hold a value of one environment.

  check-agnostic.py              every tracked file (git ls-files)
  check-agnostic.py --staged     only the lines a commit adds (git diff --cached); the pre-commit hook runs it
  check-agnostic.py --count      one line: the number of hits (setup-check.sh)

A hit is one of:
  - a generic pattern: a home path (/Users/<name>/, /home/<name>/; "me" and placeholders pass), a folder of the
    home (~/<folder>/, $HOME/<folder>/; hidden folders, Library, the bare Downloads, Desktop, Documents and
    Applications and placeholders pass; a folder inside one of those four counts), an email address (example.com /
    .org / .net, the reserved .test / .invalid / .example / .localhost names, github.com SSH and noreply addresses
    pass), `gh auth token --user <literal login>`, an app bundle path
    (/Applications/<name>.app: find apps by bundle id);
  - a term of this machine, found at run time and never written to the repo: $USER, the git user email, the gh
    logins, the names of the sibling folders of this repo and of the Settings workspace (numbered copies counted as
    their repo; the Orchestrator folder included), the project keys and icons of the workflow values
    (bin/integration.py); the product's own name (herdr, and this repo's folder name) never counts;
  - a line of the optional git-ignored <HERDR_STATE>/agnostic.local.txt (one term a line, # comments).

Exit 0: no hit. Exit 1: hits, one `path:line: term` line each. Exit 2: not a git repo.
"""
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.realpath(__file__))
REPO = os.path.dirname(HERE)
sys.path.insert(0, HERE)

GENERIC = [
    re.compile(r"/(?:Users|home)/(?!me/|<|\$|\{|USER|user/|you/|x/)[A-Za-z0-9._-]+/"),
    re.compile(r"[A-Za-z0-9._%+-]+@(?!(?:[A-Za-z0-9-]+\.)*(?:example\.(?:com|org|net)|github\.com|anthropic\.com)\b)"
               r"[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?!(?:test|invalid|example|localhost)\b)[A-Za-z]{2,}\b"),
    re.compile(r"gh auth token --user (?!<|\$|\{)[A-Za-z0-9-]+"),
    re.compile(r"/Applications/(?!<)[^/\"'\n]+\.app"),
    # A folder of one user's home (~/<folder>/..., $HOME too): hidden folders, the bare standard macOS folders and
    # placeholders pass.
    re.compile(r"(?:~|\$HOME|\$\{HOME\})/"
               r"(?:(?:Documents|Desktop|Downloads|Applications)/(?!\.|<|\$|\{)[A-Za-z0-9_-][A-Za-z0-9._-]+/"
               r"|(?!\.|<|\$|\{|(?:Library|Downloads|Desktop|Documents|Applications)/)[A-Za-z0-9_-][A-Za-z0-9._-]+/)"),
]
MIN_TERM = 3  # shorter terms match too much text by chance
PRODUCT = "herdr"  # the product's own name (also this repo's folder name) is never a machine value


def run(args, cwd=None, timeout=10):
    try:
        r = subprocess.run(args, cwd=cwd or REPO, capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout + r.stderr
    except (OSError, subprocess.TimeoutExpired):
        return 1, ""


def gh_logins():
    code, out = run(["gh", "auth", "status"], timeout=8)
    return re.findall(r"account (\S+)", out) if out else []


def sibling_repos(workspace):
    names = set()
    try:
        entries = os.listdir(workspace)
    except OSError:
        return names
    for name in entries:
        if name.startswith(".") or not os.path.isdir(os.path.join(workspace, name)):
            continue
        names.add(re.sub(r"-\d+$", "", name))
    names.discard(re.sub(r"-\d+$", "", os.path.basename(REPO)))
    return names


def workflow_terms(values):
    terms = set()
    for k, v in (values.get("projectIcons") or {}).items():
        terms.add(str(k))
        terms.add(str(v))
    return terms


def local_terms(state):
    try:
        with open(os.path.join(state, "agnostic.local.txt")) as f:
            return {line.strip() for line in f if line.strip() and not line.lstrip().startswith("#")}
    except OSError:
        return set()


def machine_terms():
    try:
        import integration
        values, workspaces, state = integration.VALUES, {os.path.dirname(REPO), integration.WORKSPACE}, integration.HERDR_STATE
    except Exception:
        values, workspaces, state = {}, {os.path.dirname(REPO)}, REPO
    terms = {os.environ.get("USER", "")}
    code, email = run(["git", "config", "user.email"])
    if code == 0:
        terms.add(email.strip())
    terms |= set(gh_logins()) | workflow_terms(values) | local_terms(state)
    for workspace in filter(None, workspaces):
        terms |= sibling_repos(workspace)
    own = {PRODUCT, re.sub(r"-\d+$", "", os.path.basename(REPO)).lstrip("_").lower()}
    return sorted((t for t in terms if len(t) >= MIN_TERM and t.lstrip("_").lower() not in own), key=len, reverse=True)


def term_pattern(terms):
    if not terms:
        return None
    return re.compile(r"(?<![A-Za-z0-9_])(?:" + "|".join(re.escape(t) for t in terms) + r")(?![A-Za-z_])",  # digits may follow: "[acme3]", "acme-web-2"
                      re.IGNORECASE)


def scan_line(text, pattern):
    for g in GENERIC:
        m = g.search(text)
        if m:
            return m.group(0)
    if pattern:
        m = pattern.search(text)
        if m:
            return m.group(0)
    return None


def tracked_lines():
    code, out = run(["git", "ls-files", "-z"])
    if code != 0:
        raise SystemExit(2)
    for path in filter(None, out.split("\0")):
        full = os.path.join(REPO, path)
        try:
            with open(full, "rb") as f:
                data = f.read()
        except OSError:
            continue
        if b"\0" in data[:8000]:
            continue
        for n, line in enumerate(data.decode("utf-8", "replace").splitlines(), 1):
            yield path, n, line


def staged_lines():
    # Fixed prefixes and no external diff or textconv, whatever the user's git settings (mnemonicPrefix, noprefix,
    # diff.external); quotePath off, so a path with spaces or non-ASCII letters keeps its plain form.
    code, out = run(["git", "-c", "core.quotePath=false", "diff", "--cached", "--no-ext-diff", "--no-textconv",
                     "--src-prefix=a/", "--dst-prefix=b/", "-U0", "--no-color", "--diff-filter=ACMRT"])
    if code != 0:
        raise SystemExit(2)
    path, n, left = None, 0, 0
    for line in out.splitlines():
        if left > 0:  # inside a hunk: a line that starts with "+++" is content here, never a header
            if line.startswith("+"):
                if path:
                    yield path, n, line[1:]
                n += 1
                left -= 1
            continue
        if line.startswith("+++ "):
            name = unquote(line[4:].rstrip("\t"))  # git ends a header path that holds a space with a tab
            path = name[2:] if name.startswith("b/") else None
        elif line.startswith("@@"):
            m = re.search(r"\+(\d+)(?:,(\d+))?", line)
            n = int(m.group(1)) if m else 0
            left = int(m.group(2)) if m and m.group(2) is not None else 1


def unquote(name):
    """A path as git writes it in a header: plain, or C-quoted ("b/d d/\\303\\251.txt")."""
    if not (len(name) >= 2 and name[0] == '"' and name[-1] == '"'):
        return name
    raw = name[1:-1].encode("latin-1", "backslashreplace").decode("unicode_escape").encode("latin-1")
    return raw.decode("utf-8", "replace")


def hits(lines, terms):
    pattern = term_pattern(terms)
    for path, n, text in lines:
        found = scan_line(text, pattern)
        if found:
            yield path, n, found


def main(argv):
    staged = "--staged" in argv
    found = list(hits(staged_lines() if staged else tracked_lines(), machine_terms()))
    if "--count" in argv:
        print(len(found))
        return 0
    for path, n, term in found:
        print(f"{path}:{n}: {term}")
    if found and staged:
        print(f"check-agnostic: {len(found)} line(s) hold a value of this environment (AGENTS.md, AGNOSTIC REPO); "
              "move the value to the Orchestrator home or a *.local.* file, or use a neutral example", file=sys.stderr)
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
