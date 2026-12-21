#!/usr/bin/env python3
"""ACCOUNT FEATURES: the automatic subscription features, each OFF until the user turns it on (Settings dialog, tab
Subscriptions). A missing key, file or harness counts as off.

  features.py json                              every switch of every harness, as JSON
  features.py get <harness> <feature>           prints on or off (exit 0 / 1)
  features.py set <harness> <feature> on|off    saves one switch

Features (FEATURES): enabled (subscription rotation), resume (auto resume), resetCredits (read and show the free
limit resets), ccSwitch (Claude: offer the import from CC Switch), approveMoves (Claude: pre-approve the session moves
between stored accounts and answer Claude Code's account-move dialogs). Manual account management (add, use, sign in,
rename, remove) needs none of them.

File: ~/.config/herdr-app/data/t3-limits/rotation/config.json (Herdr's own app data, never a repo), shared with
bin/account-rotate.py: {"claude": {"enabled": true, ...}, "codex": {...}}.
"""
import json
import os
import sys
from pathlib import Path

# The same home-based path as account-rotate.py, claude-account.py and the t3-limits mod (no HERDR_APP_HOME there).
CONFIG = Path.home() / ".config/herdr-app/data/t3-limits/rotation/config.json"
HARNESSES = ("claude", "codex")
FEATURES = {
    "claude": ("enabled", "resume", "resetCredits", "ccSwitch", "approveMoves"),
    "codex": ("enabled", "resume", "resetCredits"),
}


def load(path=None):
    try:
        data = json.loads(Path(path or CONFIG).read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def on(harness, feature, path=None):
    """True only when the switch is saved as on."""
    return (load(path).get(harness) or {}).get(feature) is True


def save(harness, feature, value, path=None):
    if harness not in FEATURES or feature not in FEATURES[harness]:
        raise ValueError(f"unknown feature: {harness} {feature}")
    target = Path(path or CONFIG)
    data = load(target)
    data.setdefault(harness, {})[feature] = bool(value)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, indent=1) + "\n")
    os.replace(tmp, target)
    return data


def as_json(path=None):
    data = load(path)
    return {h: {f: (data.get(h) or {}).get(f) is True for f in FEATURES[h]} for h in HARNESSES}


def main(argv):
    args = argv[1:]
    if args[:1] == ["json"]:
        print(json.dumps(as_json()))
        return 0
    if len(args) == 3 and args[0] == "get" and args[1] in FEATURES and args[2] in FEATURES[args[1]]:
        state = on(args[1], args[2])
        print("on" if state else "off")
        return 0 if state else 1
    if len(args) == 4 and args[0] == "set" and args[3] in ("on", "off"):
        try:
            save(args[1], args[2], args[3] == "on")
        except ValueError as e:
            print(f"error: {e}", file=sys.stderr)
            return 2
        print(json.dumps({"ok": True, "harness": args[1], "feature": args[2], "on": args[3] == "on"}))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
