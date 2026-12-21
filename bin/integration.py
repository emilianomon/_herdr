#!/usr/bin/env python3
"""INTEGRATION CONTRACT: the one link from these Herdr mods to an Orchestrator folder.

The user sets the Orchestrator folder in the mods Settings dialog (tab Orchestrator) or with
`bin/herdr-settings.py set orchestrator-folder <dir>`. It is kept in Herdr's own app data:

  <HERDR_APP_HOME>/data/herdr-settings/settings.json   {"orchestratorFolder": "<dir>"}
  <HERDR_APP_HOME>/data/herdr-settings/workflow.json   the cached answer of `<provider> workflow`

From that folder Herdr derives:
  orchestratorDir     a terminal whose folder is inside it is an Orchestrator
  orchestratorSpaces  the Orchestrator space: the folder's name (lowercase), plus the provider's orchestratorSpaces
  providerBin         <orchestratorDir>/bin/herdr-provider: `<providerBin> <verb> ...` (README, Orchestrator provider)
and the workflow values below, each with a generic default when no folder is set or the provider leaves it out:
  protectedBranches    branches with no PR (space PRs, hover cards, Handoff)
  integrationBranches  PR base before the default branch (PR panel, Review); [] = the default branch
  promptFreeMcp        MCP servers whose tools run without a prompt in Codex (herdr-codex)
  faviconsDir          a favicon collection (bin/favicon-collect.py); default <HERDR_STATE>/favicons.local
  projectIcons         {"<space tag word>": "<favicon key>"}: favicon of a "[<word><N>] ..." space
  roleWords            words dropped from a repo name to get its project key (favicons)
  appSpacePrefixes     space name prefixes of app spaces: "<prefix><word>" gets the favicon of <word>
  orchestratorHomes    more folders that count as Orchestrator folders
  workspace            the folder that holds the project repos (default: the parent of orchestratorDir)
  reportDir            where the Review chat writes the requests it sends an Orchestrator (default:
                       <HERDR_STATE>/.session/review-chat)

Herdr never opens an Orchestrator file by name: everything else goes through the provider verbs.
No folder set: every Orchestrator feature is off and every mod still works.

HERDR_STATE: the folder where runtime state lives (.session, jobs.local.json): this checkout, or the main checkout
for a numbered copy of it (<name>-<N>). Env HERDR_STATE overrides.

Usage: integration.py json | shell | get <key>
"""
import json
import os
import re
import shlex
import subprocess
import sys

HERDR_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
APP_HOME = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")
SETTINGS_DIR = os.path.join(APP_HOME, "data", "herdr-settings")
SETTINGS_FILE = os.path.join(SETTINGS_DIR, "settings.json")
WORKFLOW_FILE = os.path.join(SETTINGS_DIR, "workflow.json")
PROVIDER_PATH = os.path.join("bin", "herdr-provider")


def _state_dir():
    env = os.environ.get("HERDR_STATE")
    if env:
        return os.path.realpath(env)
    m = re.fullmatch(r"(.+)-\d+", os.path.basename(HERDR_DIR))
    if m:
        main = os.path.join(os.path.dirname(HERDR_DIR), m.group(1))
        if os.path.isfile(os.path.join(main, "bin", "integration.py")):
            return main
    return HERDR_DIR


HERDR_STATE = _state_dir()
SESSION_DIR = os.path.join(HERDR_STATE, ".session")
# Written by older Orchestrator installs; read only as the folder's value until Settings holds one.
OLD_REGISTRATION = os.path.join(HERDR_STATE, "integration.local.json")

WORKFLOW_DEFAULTS = {
    "protectedBranches": ["main", "master"],
    "integrationBranches": [],
    "promptFreeMcp": ["chrome-devtools"],
    "faviconsDir": "",
    "projectIcons": {},
    "roleWords": ["webapp", "website", "frontend", "backend", "service", "server", "portal", "platform", "core",
                  "cli", "api", "web", "app"],
    "orchestratorSpaces": [],
    "appSpacePrefixes": [],
    "orchestratorHomes": [],
    "workspace": "",
    "reportDir": "",
}


def read_json(path, default=None):
    if not path:
        return default
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _real(path):
    return os.path.realpath(os.path.expanduser(path)) if isinstance(path, str) and path.strip() else ""


def settings():
    """The saved settings ({} when none)."""
    data = read_json(SETTINGS_FILE, {})
    return data if isinstance(data, dict) else {}


def orchestrator_folder():
    """The Orchestrator folder of the settings ("" when none is set), else of an older registration file."""
    data = settings()
    if "orchestratorFolder" in data:
        return _real(data.get("orchestratorFolder"))
    old = read_json(OLD_REGISTRATION, {})
    return _real(old.get("orchestratorDir")) if isinstance(old, dict) else ""


def clean_workflow(data, home):
    """WORKFLOW_DEFAULTS, each replaced by the value of the same type in data; paths made absolute (relative ones from
    the Orchestrator folder)."""
    data = data if isinstance(data, dict) else {}
    out = {}
    for key, default in WORKFLOW_DEFAULTS.items():
        v = data.get(key)
        if isinstance(default, dict):
            out[key] = ({str(a): str(b) for a, b in v.items() if isinstance(a, str) and isinstance(b, str)}
                        if isinstance(v, dict) else dict(default))
        elif isinstance(default, list):
            out[key] = [x for x in v if isinstance(x, str) and x] if isinstance(v, list) else list(default)
        else:
            out[key] = v if isinstance(v, str) else default
    for key in ("faviconsDir", "workspace", "reportDir"):
        p = os.path.expanduser(out[key]) if out[key] else ""
        if p and not os.path.isabs(p):
            p = os.path.join(home, p) if home else ""
        out[key] = os.path.normpath(p) if p else ""
    out["faviconsDir"] = out["faviconsDir"] or os.path.join(HERDR_STATE, "favicons.local")
    out["orchestratorHomes"] = [_real(p if os.path.isabs(os.path.expanduser(p)) or not home else os.path.join(home, p))
                                for p in out["orchestratorHomes"]]
    out["orchestratorSpaces"] = [s.lower() for s in out["orchestratorSpaces"]]
    return out


def load():
    home = orchestrator_folder()
    provider = os.path.join(home, PROVIDER_PATH) if home else ""
    cached = read_json(WORKFLOW_FILE, {}) if home else {}
    cached = cached if isinstance(cached, dict) and cached.get("folder") == home else {}
    values = clean_workflow(cached.get("values"), home)
    spaces = ([os.path.basename(home).lower()] if home else []) + values["orchestratorSpaces"]
    values.update({
        "orchestratorDir": home,
        "orchestratorSpaces": list(dict.fromkeys(spaces)),
        "providerBin": provider,
        "workspace": values["workspace"] or (os.path.dirname(home) if home else os.path.dirname(HERDR_DIR)),
    })
    return values


VALUES = load()
ORCHESTRATOR_DIR = VALUES["orchestratorDir"]
ORC_HOMES = tuple(dict.fromkeys(p for p in [ORCHESTRATOR_DIR, *VALUES["orchestratorHomes"]] if p))
ORC_SPACES = tuple(VALUES["orchestratorSpaces"])
PROVIDER = VALUES["providerBin"]
WORKSPACE = VALUES["workspace"]


def in_orchestrator_home(path):
    """True when a folder is an Orchestrator folder or inside one."""
    if not path:
        return False
    real = os.path.realpath(path)
    return any(real == h or real.startswith(h + os.sep) for h in ORC_HOMES)


def has_provider(path=None):
    path = PROVIDER if path is None else path
    return bool(path) and os.access(path, os.X_OK)


def provider(args, timeout=None, input=None, env=None, path=None):
    """Run `<providerBin> <args>`; (code, stdout, stderr). No provider: (127, "", reason)."""
    path = PROVIDER if path is None else path
    if not has_provider(path):
        return 127, "", "no Orchestrator provider (Settings > Orchestrator)"
    try:
        r = subprocess.run([path, *args], capture_output=True, text=True, timeout=timeout, input=input, env=env)
    except subprocess.TimeoutExpired:
        return 124, "", f"provider {args[0] if args else ''} timed out"
    except OSError as e:
        return 126, "", str(e)
    return r.returncode, r.stdout, r.stderr


def provider_json(args, default=None, timeout=20, input=None):
    """The JSON a provider verb prints, or default (no provider, a failed verb, not JSON)."""
    code, out, _ = provider(args, timeout=timeout, input=input)
    if code != 0:
        return default
    try:
        return json.loads(out)
    except ValueError:
        return default


def as_json():
    return {"herdrDir": HERDR_DIR, "herdrState": HERDR_STATE, "appHome": APP_HOME, **VALUES,
            "orchestratorHomes": list(ORC_HOMES)}


def as_shell():
    """Shell assignments for bin/_lib.sh."""
    pairs = {"HERDR_STATE": HERDR_STATE, "ORCHESTRATOR_DIR": ORCHESTRATOR_DIR}
    return "".join(f"{k}={shlex.quote(v)}\n" for k, v in pairs.items())


def main(argv):
    if argv[:1] == ["json"]:
        print(json.dumps(as_json(), indent=2))
    elif argv[:1] == ["shell"]:
        sys.stdout.write(as_shell())
    elif argv[:1] == ["get"] and len(argv) == 2:
        data = as_json()
        if argv[1] not in data:
            print(f"unknown key {argv[1]}", file=sys.stderr)
            return 2
        v = data[argv[1]]
        print(json.dumps(v) if isinstance(v, (list, dict)) else v)
    else:
        print(__doc__.strip().splitlines()[-1], file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
