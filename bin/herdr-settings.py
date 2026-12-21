#!/usr/bin/env python3
"""The mods settings (Settings dialog, tab Orchestrator): the Orchestrator folder and the cached workflow values.

  herdr-settings.py get orchestrator-folder        the folder ("" when none is set)
  herdr-settings.py set orchestrator-folder <dir>  save it (an existing folder), then refresh
  herdr-settings.py clear orchestrator-folder      no Orchestrator: its features go off
  herdr-settings.py refresh                        ask `<folder>/bin/herdr-provider workflow` again and cache it
  herdr-settings.py status                         JSON: folder, exists, provider, workflow (the dialog's status line)
  herdr-settings.py json                           JSON of every value the mods read (bin/integration.py json)

Files: <HERDR_APP_HOME>/data/herdr-settings/settings.json and workflow.json (Herdr's own app data, never a repo).
"""
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import integration  # noqa: E402

KEY = "orchestrator-folder"
VERBS_TIMEOUT = 20


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def save_folder(folder):
    data = integration.settings()
    data["orchestratorFolder"] = folder
    write_json(integration.SETTINGS_FILE, data)


def provider_path(folder):
    return os.path.join(folder, integration.PROVIDER_PATH) if folder else ""


def ask_workflow(folder):
    """(values, error): the provider's `workflow` answer, or ({}, why)."""
    path = provider_path(folder)
    if not integration.has_provider(path):
        return {}, "no bin/herdr-provider in the folder"
    code, out, err = integration.provider(["workflow"], timeout=VERBS_TIMEOUT, path=path)
    if code != 0:
        return {}, (err.strip().splitlines() or [f"exit {code}"])[-1]
    try:
        data = json.loads(out)
    except ValueError:
        return {}, "workflow answer is not JSON"
    return (data, "") if isinstance(data, dict) else ({}, "workflow answer is not an object")


def refresh(folder=None):
    folder = integration.orchestrator_folder() if folder is None else folder
    if not folder:
        try:
            os.remove(integration.WORKFLOW_FILE)
        except FileNotFoundError:
            pass
        return ""
    values, error = ask_workflow(folder)
    write_json(integration.WORKFLOW_FILE, {"folder": folder, "values": values, "error": error, "at": int(time.time())})
    return error


def status():
    folder = integration.orchestrator_folder()
    cached = integration.read_json(integration.WORKFLOW_FILE, {})
    cached = cached if isinstance(cached, dict) and cached.get("folder") == folder else {}
    return {
        "folder": folder,
        "exists": bool(folder) and os.path.isdir(folder),
        "provider": integration.has_provider(provider_path(folder)),
        "workflow": bool(cached.get("values")),
        "error": cached.get("error", ""),
    }


def main(argv):
    if argv == ["get", KEY]:
        print(integration.orchestrator_folder())
    elif len(argv) == 3 and argv[:2] == ["set", KEY]:
        folder = os.path.realpath(os.path.expanduser(argv[2]))
        if not os.path.isdir(folder):
            print(f"error: no folder {folder}", file=sys.stderr)
            return 1
        save_folder(folder)
        error = refresh(folder)
        print(folder)
        if error:
            print(f"warning: {error}", file=sys.stderr)
    elif argv == ["clear", KEY]:
        save_folder("")
        refresh("")
    elif argv == ["refresh"]:
        error = refresh()
        if error:
            print(f"warning: {error}", file=sys.stderr)
    elif argv == ["status"]:
        print(json.dumps(status()))
    elif argv == ["json"]:
        return subprocess.call([sys.executable, os.path.join(os.path.dirname(__file__), "integration.py"), "json"])
    else:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
