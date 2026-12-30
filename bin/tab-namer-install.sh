#!/usr/bin/env bash
# Install the Herdr mods of herdr-mods/ and the layout that runs them. Safe to run again.
#  1. Copy the mods into <app home>/mods/<name>, each with the shared files it needs (bin/mod-files.py), the favicon
#     collection into herdr-spaces (bin/favicon-collect.py), and the older notes, one per space, into the one note
#     (bin/space-note.py migrate).
#  2. Write the personal layout "herdr" from the shipped "main" (bin/herdr-layout.py): a mod runs only while a layout holds
#     it, and shipped layouts can't take new blocks. Rebuilt on every run, so Herdr updates to "main" carry over.
#  3. Bind the keys of these mods in keys.json (references/keys-picker.md): each only when it is free or still holds the
#     shipped command or an older one of ours.
#  4. Switch the window to "herdr" and check the mods.
set -euo pipefail
source "$(dirname "$0")/_lib.sh"

APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
python3 "$HERDR_DIR/bin/herdr-settings.py" refresh || echo "settings: workflow values not refreshed; run bin/herdr-settings.py refresh"
python3 "$HERDR_DIR/bin/mod-files.py" install "$APP_HOME"
rm -rf "$APP_HOME"/mods/{browser-tabs,herdr-files,herdr-board}  # the Browser panel, the Files panel and the Board (removed)
rm -f "$HERDR_STATE/.session/board-cache.json"  # the PR and summary cache of the Board (removed; SPACE PRS: .session/space-prs.json)
# The queue of the Review's Prompt (replaced by the REVIEW CHAT): removed when no prompt waits in it (a .txt or .unsent left there is kept and listed).
if [ -d "$APP_HOME/data/git-graph/prompt" ]; then
  if find "$APP_HOME/data/git-graph/prompt" -type f \( -name '*.txt' -o -name '*.unsent' \) | grep -q .; then
    echo "kept $APP_HOME/data/git-graph/prompt: unsent prompts of the removed Review Prompt"
  else
    rm -rf "$APP_HOME/data/git-graph/prompt"
  fi
fi
rm -rf "$APP_HOME/data/git-graph/explain"  # the answer cache of the Git diff dialog's Explain (removed)
python3 "$HERDR_DIR/bin/favicon-collect.py" >/dev/null && echo "favicons copied to $APP_HOME/mods/herdr-spaces/favicons"

python3 "$HERDR_DIR/bin/space-note.py" migrate || echo "warning: the old space notes were not moved into the note; they stay in $APP_HOME/data/space-notes"

python3 "$HERDR_DIR/bin/herdr-layout.py" "$APP_HOME/layouts/main.json" "$APP_HOME/layouts/herdr.json"

python3 - "$APP_HOME/keys.json" <<'PY'
import json, os, sys
p = sys.argv[1]
keys = json.load(open(p)) if os.path.exists(p) else {}
g = keys.setdefault("global", {})
# PANEL KEYS: the first commands of the Review, the Questions and the Feedbacks went through tab-namer, which gets none while the sidebar is hidden.
MOVED = {"tab-namer.review": "herdr-tabs.toggle-review", "tab-namer.questions": "herdr-tabs.toggle-questions",
         "tab-namer.feedbacks": "herdr-tabs.toggle-feedbacks"}
for key, action in g.items():
    if isinstance(action, str) and action in MOVED:
        g[key] = MOVED[action]
        print(f"key {key}: {action} -> {g[key]}")
# A key, its command, and the shipped and older commands it replaces: any other binding is the user's own and stays.
KEYS = (
    ("cmd-shift-o", "tab-namer.orc-tab"), ("cmd-shift-n", "tab-namer.next-notice"), ("cmd-shift-w", "tab-namer.close-pane", "pane.close"),
    ("cmd-shift-m", "tab-namer.freeze-mark"), ("cmd-shift-r", "herdr-tabs.toggle-review"), ("cmd-shift-e", "herdr-tabs.toggle-questions"),
    ("cmd-shift-f", "herdr-tabs.toggle-feedbacks", "tab-namer.file-search"), ("cmd-shift-g", "herdr-tabs.toggle-overseer"),
    ("cmd-shift-t", "tab-namer.reopen-closed", "tab-namer.agent-tab", "tab-namer.claude-tab"),
    ("cmd-shift-p", "herdr-tabs.palette", "app.palette", "tab-namer.palette"), ("cmd-p", "mod.open:herdr-picker", "mod.open:picker"),
    ("cmd-/", "mod.open:herdr-help", "app.help"), ("cmd-shift-/", "mod.open:herdr-help", "app.help"),
    ("cmd-w", "tab-namer.close-tab", "tab.close"),
    ("ctrl-tab", "tab-namer.last-tab", "tab.next"), ("ctrl-shift-tab", "tab-namer.prev-tab", "tab.prev"),
    ("cmd-alt-up", "herdr-spaces.prev", "pane.go:up", "agent.prev", "herdr-agents.prev"),
    ("cmd-alt-down", "herdr-spaces.next", "pane.go:down", "agent.next", "herdr-agents.next"),
    ("cmd-alt-left", "herdr-tabs.prev", "pane.go:left", "tab.prev"), ("cmd-alt-right", "herdr-tabs.next", "pane.go:right", "tab.next"),
    *((f"cmd-ctrl-{way}", f"pane.go:{way}") for way in ("up", "down", "left", "right")),
    *((f"cmd-{n}", f"herdr-tabs.tab-{n}", f"tab.select:{n}", "herdr-tabs.board" if n == 1 else f"herdr-tabs.tab-{n - 1}") for n in range(1, 10)),
    ("cmd-b", "herdr-responsive.toggle-sidebar", "layout.toggle:sidebar", "herdr-tabs.board", "tab-namer.toggle-sidebar"),
)
for key, action, *older in KEYS:
    if g.get(key) in (None, action, *older):
        g[key] = action
        print(f"key {key} -> {action}")
    else:
        print(f"warning: {key} already bound to {g[key]}; not changed")
# The older keys of the Questions and the Review: dropped once the new key holds the command (another binding stays).
for old, key, action in (("cmd-j", "cmd-shift-e", "herdr-tabs.toggle-questions"),
                         ("cmd-e", "cmd-shift-e", "herdr-tabs.toggle-questions"),
                         ("cmd-r", "cmd-shift-r", "herdr-tabs.toggle-review")):
    if g.get(old) == action and g.get(key) == action:
        del g[old]
        print(f"key {old} unbound (moved to {key})")
json.dump(keys, open(p, "w"), indent=2)
PY

if herdr-app status >/dev/null 2>&1; then
  herdr-app do layout.switch --name herdr >/dev/null && echo "window switched to layout herdr"
  herdr-app status | python3 -c 'import json, re, sys; print("\n".join(sorted({m[1] for e in json.load(sys.stdin).get("errors") or [] if (m := re.match(r"mod ([\w.-]+): ", str(e)))})))' \
    | while read -r mod; do if [ -f "$APP_HOME/mods/$mod/main.js" ]; then touch -c "$APP_HOME/mods/$mod/main.js"; echo "mod $mod in error: loaded again"; fi; done
else
  echo "Herdr window not running: open it, then run this script again (or pick layout herdr)"
fi
for mod in "$HERDR_DIR"/herdr-mods/*/mod.json; do herdr-app check "$APP_HOME/mods/$(basename "$(dirname "$mod")")"; done
rm -rf "$APP_HOME"/mods/{herdr-changes,herdr-agents}  # the Diff panel and the Orchestrators list (removed)
