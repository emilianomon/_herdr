#!/usr/bin/env bash
# Install these Herdr mods and their agent defaults for the current user. Safe to run again.
#  2b. Agent launchers herdr-claude / herdr-codex -> ~/.local/bin
#  2c. Reviewer roles: models.py sync-agents writes the reviewer model of models.json into .claude/agents/*.md and
#      .codex/agents/*.toml
#  3c. Claude Code UserPromptSubmit hook bin/prompt-title.py (tab title fallback for tab-namer)
#  3d. Claude Code status line wrapper bin/statusline.sh (live effort level for the Spaces terminal row badge;
#      runs the status line command that was set before)
#  4. Herdr mod tab-namer + layout "herdr" (bin/tab-namer-install.sh)
#  5. Herdr.app Dock icon: app-icon/herdr.png (bin/app-icon.sh)
#  6. No OS background jobs: LaunchAgents of older installs removed
#  7. The pre-commit guard of this repo (bin/check-agnostic.py)
#  8. The workflow values of the Settings Orchestrator folder, when one is set (bin/herdr-settings.py refresh)
set -euo pipefail
source "$(dirname "$0")/_lib.sh"

# 2b. Agent launchers (templates call them by name; ~/.local/bin is on hc's PATH).
mkdir -p "$HOME/.local/bin"
for w in herdr-claude herdr-codex; do
  ln -sfn "$HERDR_DIR/bin/$w" "$HOME/.local/bin/$w"
  echo "linked ~/.local/bin/$w"
done

# 2c. Reviewer roles: the reviewer model of each harness (models.json).
python3 "$HERDR_DIR/bin/models.py" sync-agents || echo "models: reviewer roles not synced"

# 3c. Claude hook: the first prompt of a session in a Herdr terminal -> a tab title (bin/prompt-title.py).
python3 - "$HERDR_DIR/bin/prompt-title.py" <<'PY'
import json, os, sys
cmd = sys.argv[1]
path = os.path.expanduser("~/.claude/settings.json")
try:
    with open(path) as f:
        data = json.load(f)
except FileNotFoundError:
    data = {}
groups = data.setdefault("hooks", {}).setdefault("UserPromptSubmit", [])
# The same script through another path (e.g. a symlinked folder) would run the hook twice on every prompt.
def same_script(command):
    try:
        return command != cmd and os.path.samefile(command, cmd)
    except (OSError, TypeError):
        return False
# Keep the first entry of this script (by this path); drop the others, and only groups emptied by that.
dropped, seen = 0, False
for g in list(groups):
    hooks = g.get("hooks") if isinstance(g, dict) else None
    if not isinstance(hooks, list):
        continue
    kept = []
    for h in hooks:
        command = h.get("command") if isinstance(h, dict) else None
        if same_script(command) or (command == cmd and seen):
            continue
        seen = seen or command == cmd
        kept.append(h)
    if len(kept) != len(hooks):
        dropped += len(hooks) - len(kept)
        g["hooks"] = kept
        if not kept:
            groups.remove(g)
if dropped:
    print(f"claude: removed {dropped} duplicate prompt-title hook(s)")
present = seen
if not present:
    groups.append({"hooks": [{"type": "command", "command": cmd, "timeout": 5}]})
    print("claude: prompt-title hook added (UserPromptSubmit)")
if present and not dropped:
    print("claude: prompt-title hook already set")
else:
    tmp = path + ".herdr.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)
PY

# 3d. Claude status line: bin/statusline.sh records each session's live effort, then runs the old command.
python3 - "$HERDR_DIR/bin/statusline.sh" <<'PY'
import json, os, sys
cmd = sys.argv[1]
path = os.path.expanduser("~/.claude/settings.json")
nxt = os.path.expanduser("~/.config/herdr-app/data/agent-effort/next-statusline")
try:
    with open(path) as f:
        data = json.load(f)
except FileNotFoundError:
    data = {}
old = data.get("statusLine") or {}
# The wrapper by any path (e.g. a symlinked folder) is not an old command: it would call itself.
def same(c):
    parts = (c or "").split()
    try:
        return bool(parts) and os.path.samefile(os.path.expanduser(parts[0]), cmd)
    except OSError:
        return False
if old.get("command") == cmd or same(old.get("command")):
    print("claude: status line wrapper already set")
else:
    os.makedirs(os.path.dirname(nxt), exist_ok=True)
    with open(nxt, "w") as f:
        f.write(old.get("command") or "")
    data["statusLine"] = {**old, "type": "command", "command": cmd}
    tmp = path + ".herdr.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)
    print(f"claude: status line wrapper set (runs the old one: {old.get('command') or 'none'})")
PY

python3 "$HERDR_DIR/bin/models.py" sync-user || echo "models: user CLI defaults not synced"
# ACCOUNT MOVES PRE-APPROVED: a Claude session follows a rotation to another stored account without a dialog; only
# while its switch is on (ACCOUNT FEATURES, off by default: Settings > Subscriptions).
if python3 "$HERDR_DIR/bin/features.py" get claude approveMoves >/dev/null; then
  python3 "$HERDR_DIR/bin/claude-account.py" approve-moves >/dev/null || echo "claude: account moves not approved; run bin/claude-account.py approve-moves"
fi

# 4. Herdr mod tab-namer: names number-only tabs after their agent's task.
"$HERDR_DIR/bin/tab-namer-install.sh" || echo "tab-namer: install failed; run bin/tab-namer-install.sh with the Herdr window open"

# 5. Herdr.app Dock icon (a Herdr update drops it).
"$HERDR_DIR/bin/app-icon.sh" || echo "app icon: not set; run bin/app-icon.sh"

"$HERDR_DIR/bin/notifier-install.sh" || echo "notifier: not installed; run bin/notifier-install.sh"

# 6. NO OS BACKGROUND JOBS (AGENTS.md): the rotation and job ticks run inside the app (t3-limits, herdr-jobs); the
# LaunchAgents of older installs (com.herdr.account-rotate, com.herdr.jobs) are removed.
python3 "$HERDR_DIR/bin/account-rotate.py" uninstall >/dev/null || echo "account rotation: legacy LaunchAgent not removed; run bin/account-rotate.py uninstall"
python3 "$HERDR_DIR/bin/jobs.py" uninstall >/dev/null || echo "jobs: legacy LaunchAgent not removed; run bin/jobs.py uninstall"

# 7. AGNOSTIC REPO guard: the pre-commit hook (.githooks/pre-commit, bin/check-agnostic.py --staged). It is turned on
# once the tracked files hold no value of this environment (or when it is on already), so it never blocks the
# commit that makes the repo clean.
if [ "$(git -C "$HERDR_DIR" config core.hooksPath)" != ".githooks" ]; then
  if python3 "$HERDR_DIR/bin/check-agnostic.py" >/dev/null; then
    git -C "$HERDR_DIR" config core.hooksPath .githooks && echo "agnostic guard: pre-commit hook on"
  else
    echo "agnostic guard: off until bin/check-agnostic.py passes"
  fi
fi

# 8. The Settings Orchestrator folder's workflow values (nothing to do while no folder is set).
python3 "$HERDR_DIR/bin/herdr-settings.py" refresh >/dev/null || echo "settings: workflow values not refreshed; run bin/herdr-settings.py refresh"

echo "done."
