#!/usr/bin/env python3
"""Favicon collection for the space avatars (Herdr mods herdr-spaces / herdr-picker / tab-switcher / herdr-questions).

  favicon-collect.py [<folder> ...]

For each folder: find its workspace repo and the repo's project key (repo name without clone number and
role words, letters and digits only: acme-web-3 -> acme, acme-core-service -> acme; role words: the integration
contract's roleWords, bin/integration.py). When the collection (its faviconsDir) has no favicon for that project
yet, look for one in the repo, then in the sibling repos of the same project (frontends first), and add it as
<faviconsDir>/<key>.<ext>.
Then copy the collection to <app home>/mods/herdr-spaces/favicons/ and print the map
{"<key>": "mods/herdr-spaces/favicons/<file>"} (JSON). It lives under mods/ because Herdr reloads an
image() file live only there (Herdr guide: "Saving an asset under mods/ updates every mod showing it").
Herdr's own icon (favicons/herdr.png, key "herdr") is always in the map. Without folders it only copies and prints.
"""
import json, os, re, shutil, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import integration  # noqa: E402

WORKSPACE = integration.WORKSPACE
COLLECTION = integration.VALUES["faviconsDir"]
# Herdr's own icon (key "herdr": the Herdr repo and its clones), part of the platform, not of a workspace's collection.
OWN = os.path.join(integration.HERDR_DIR, "favicons", "herdr.png")
APP_HOME = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")
TARGET_REL = "mods/herdr-spaces/favicons"
TARGET = os.path.join(APP_HOME, *TARGET_REL.split("/"))
OLD_TARGET = os.path.join(APP_HOME, "favicons")  # the old install folder; removed by sync()
EXTS = (".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico")
# Longest first, so a compound word ("core-service") goes before its parts.
ROLES = tuple(sorted(integration.VALUES["roleWords"], key=len, reverse=True))


def flat(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


def project_key(repo):
    name = re.sub(r"-\d+$", "", repo.lower())
    changed = True
    while changed:
        changed = False
        for r in ROLES:
            if name.endswith("-" + r) and len(name) > len(r) + 1:
                name, changed = name[: -len(r) - 1], True
    return flat(name)


def repo_of(folder):
    rel = os.path.relpath(os.path.abspath(folder), WORKSPACE)
    if rel.startswith("..") or rel == ".":
        return None
    parts = rel.split(os.sep)
    return parts[0]


def collection():
    out = {}
    for f in sorted(os.listdir(COLLECTION)) if os.path.isdir(COLLECTION) else []:
        k, ext = os.path.splitext(f)
        if ext.lower() in EXTS and k:
            out[k] = f
    return out


def find_icon(repo_dir):
    """The repo's favicon file, or None."""
    names = []
    for page in ("index.html", "src/app.html", "public/index.html", "src/index.html"):
        p = os.path.join(repo_dir, page)
        if os.path.isfile(p):
            html = open(p, encoding="utf-8", errors="ignore").read()
            for tag in re.findall(r"<link\b[^>]*>", html, re.I):
                if re.search(r"rel=[\"'][^\"']*icon[^\"']*[\"']", tag, re.I) and "apple-touch" not in tag.lower():
                    m = re.search(r"href=[\"']([^\"']+)[\"']", tag, re.I)
                    if m and not m.group(1).startswith(("http:", "https:", "data:")):
                        href = re.sub(r"^%sveltekit\.assets%/", "", m.group(1)).split("?")[0].lstrip("./")
                        names += [os.path.join(d, href) for d in ("public", "static", "", "src")]
    names += [os.path.join(d, f"favicon{e}") for d in ("public", "static") for e in (".svg", ".png", ".ico")]
    names += ["src/app/icon.svg", "src/app/icon.png", "app/icon.svg", "app/icon.png", "src/app/favicon.ico",
              "app/favicon.ico", "favicon.ico"]
    for n in names:
        p = os.path.join(repo_dir, n)
        if os.path.isfile(p) and os.path.splitext(p)[1].lower() in EXTS and os.path.getsize(p) > 0:
            return p
    return None


def add(key, src):
    os.makedirs(COLLECTION, exist_ok=True)
    ext = os.path.splitext(src)[1].lower()
    for f in os.listdir(COLLECTION):
        if os.path.splitext(f)[0] == key:
            os.remove(os.path.join(COLLECTION, f))
    if ext == ".ico":  # Herdr's image loader: PNG is safe, ICO is not
        dst = os.path.join(COLLECTION, key + ".png")
        if subprocess.run(["sips", "-s", "format", "png", src, "--out", dst], capture_output=True).returncode:
            return False
    else:
        shutil.copyfile(src, os.path.join(COLLECTION, key + ext))
    print(f"favicon {key}: {src}", file=sys.stderr)
    return True


def collect(folder):
    repo = repo_of(folder)
    if not repo or repo.startswith(("_", ".")):
        return
    have = collection()
    if any(flat(repo).startswith(k) for k in have):
        return
    key = project_key(repo)
    if not key:
        return
    siblings = [r for r in sorted(os.listdir(WORKSPACE))
                if r != repo and not r.startswith((".", "_")) and os.path.isdir(os.path.join(WORKSPACE, r))
                and project_key(r) == key]
    front = lambda r: 0 if os.path.isfile(os.path.join(WORKSPACE, r, "index.html")) or os.path.isfile(os.path.join(WORKSPACE, r, "src/app.html")) else 1
    for r in [repo] + sorted(siblings, key=lambda r: (front(r), r)):
        icon = find_icon(os.path.join(WORKSPACE, r))
        if icon and add(key, icon):
            return


def sync():
    os.makedirs(TARGET, exist_ok=True)
    have = collection()
    sources = {f: os.path.join(COLLECTION, f) for f in have.values()}
    if "herdr" not in have and os.path.isfile(OWN):
        have["herdr"] = os.path.basename(OWN)
        sources[have["herdr"]] = OWN
    for f, src in sources.items():
        dst = os.path.join(TARGET, f)
        if not os.path.isfile(dst) or open(src, "rb").read() != open(dst, "rb").read():
            shutil.copyfile(src, dst)
    for f in os.listdir(TARGET):
        if f not in have.values():
            os.remove(os.path.join(TARGET, f))
    if os.path.isdir(OLD_TARGET):
        shutil.rmtree(OLD_TARGET, ignore_errors=True)
    return {k: f"{TARGET_REL}/{f}" for k, f in have.items()}


for folder in sys.argv[1:]:
    collect(folder)
print(json.dumps(sync()))
