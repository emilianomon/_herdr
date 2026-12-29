#!/usr/bin/env bash
# Install the Herdr mods of herdr-mods/ and the layout that runs them. Safe to run again.
#  1. Copy the mods into <app home>/mods/<name> (Herdr does not load a symlinked mod folder). Each mod that imports
#     them gets a generated config.js (this repo's path and its state folder) and herdr-mods/settings.js (the Settings
#     Orchestrator folder and its workflow values, read live); the two copy loops below list those mods. tab-namer (names unnamed tabs from their first prompt, autosaves the
#     session every 30 s via bin/snapshot.sh) and app-link (pane header with the app link the Orchestrator provider gives),
#     herdr-settings (the mods Settings dialog, tab Orchestrator; herdr-mods/settings-frame.js, its frame, goes into
#     herdr-settings, t3-limits, herdr-chrome and herdr-picker),
#     herdr-picker (clone of the shipped Cmd+P picker with an Actions group), herdr-spaces (clone of the
#     shipped Spaces list; the shipped agents list is removed from the layout). herdr-spaces,
#     herdr-picker, tab-switcher, herdr-questions and herdr-tabs (once, before the tab strip) show a space's project favicon on its avatar: each gets herdr-mods/space-icon.js
#     and a generated config.js; bin/favicon-collect.py copies the collection (the workflow faviconsDir, favicons/)
#     to <app home>/mods/herdr-spaces/favicons. herdr-spaces also gets
#     herdr-mods/hover-summary.js: a hover card on each space / terminal row with a Haiku summary (herdr-menu: its row actions; herdr-questions: the summary on its cards)
#     (bin/space-summary.py), and herdr-mods/agent-rows.js (its terminal rows, status marks and badges; herdr-tabs gets it too, for the agent name badge and its hover cards' badges) and herdr-mods/uncommitted.js (uncommitted file counts). herdr-tabs (clone of the shipped tab bar with pinned tabs): it, tab-namer,
#     herdr-spaces (tab and space pins), app-link (pane header X, closePane), herdr-picker (Ctrl+D) and herdr-menu (clone of
#     the shipped context menu, the layout's terminal_menu: its Close items are recorded for Cmd+Shift+T) get
#     herdr-mods/tab-pins.js (every UI close: CLOSED TERMINALS, bin/closed.py). herdr-spaces, herdr-tabs, app-link, herdr-picker, tab-switcher, pr-flow,
#     git-graph, herdr-chrome, herdr-questions and space-notes get herdr-mods/spinner.js + spin-ring.svg and the frames spin/0..7.svg (the "working" spinner:
#     a small view per spinner that shows the next of 8 frames, 4 a second). tab-namer, herdr-picker and pr-flow get herdr-mods/default-agent.js
#     (the Claude / Codex default agent, the one last selected in Cmd+P; Cmd+Shift+O is p1Model's harness, never chosen from usage;
#     herdr-mods/models.js -> tab-namer, git-graph, pr-flow). herdr-mods/terminal-icon.js (icons, crown and the one harness list,
#     HARNESSES) goes to every mod that shows or starts an agent. t3-limits (usage limits per agent subscription,
#     from github.com/dogebonker/herdr-t3-code; its config.js gives bin/agent-costs.py) sits in the sidebar lists column under Spaces and Notifications. pr-flow (open PRs of
#     the agents' branches, CI, review, merge, Actions after merge; from github.com/jjangsky/herdr-pr-flow)
#     is the "pr" child of the side panel stack, opened by the PR button in herdr-tabs. git-graph (from
#     github.com/rabeeh-ta/herdr-git-graph, icons in its icons/; its graph panel removed) opens only
#     as an overlay: the Review dialog (a space row's Review, Cmd+Shift+R) and its Prompt.
#     quiet-toast (the layout's "toast": every Herdr toast and notify() closes at once). herdr-notices (the
#     Notifications list above Usage; tab-namer adds, drops and prunes its shared list): it, tab-namer, herdr-questions and space-notes get herdr-mods/notices.js.
#     herdr-new-menu (clone of the shipped tab bar "+" menu with an Orchestrator row while an Orchestrator folder is set;
#     herdr-tabs opens it).
#     herdr-help (clone of the shipped Keybinds sheet: every key by a plain name, grouped; Cmd+/ and Cmd+P "See shortcuts").
#     herdr-chrome (clone of the shipped workspace-chrome sidebar header with the resume-limited button left of search,
#     RESUME LIMITED BUTTON; gets config.js and the spinner).
#     herdr-responsive (RESPONSIVE MODES: a 1 px sidebar controller that turns the window width into wide / tablet / phone and
#     runs the layout commands; herdr-mods/responsive.js, the modes, the sidebar toggle and fit(), goes to every mod that adapts).
#     space-notes (SPACE NOTES: one Markdown note, the "notes" child of the side panel stack opened by the Notes button left
#     of Questions, beside the PERMANENT ORCHESTRATOR's terminal; its 1 px controller copy keeps that one running; gets
#     config.js, settings.js, terminal-icon.js, notes-view.js, code-editor.js and syntax.js). Notes of the older one per
#     space are moved into it once (bin/space-note.py migrate). The permanent Orchestrator's suggestions are cards above the
#     note (OVERSEER SUGGESTIONS, bin/suggestions.py), read by the controller copy.
#     herdr-feedbacks (ORCHESTRATOR FEEDBACKS: the warnings Orchestrators post, bin/feedbacks.py; the "feedbacks" child of the
#     side panel stack opened by the Feedbacks button right of Questions, only with an Orchestrator folder): it gets
#     config.js, the shared files it imports, and herdr-mods/feedbacks.js, which herdr-tabs (the reader of the cards) gets too.
#  2. Write the personal layout "herdr" = the shipped "main" layout + a 1px block that hosts the mod
#     (a mod runs only while a layout holds it; shipped layouts can't take new blocks), with the
#     blocks spaces / tabs / brand (Herdr 0.1.19+ "sheet" main: sheet-side spaces / sheet-tabs / sidebar-top) pointed at
#     herdr-spaces / herdr-tabs / herdr-chrome, terminal_menu herdr-menu, the options only the sheet mods read dropped, and no agents
#     block and no files block (the Files panel is removed; the old herdr-files mod folder is deleted);
#     the main stack holds "task-view" (herdr-tabs adds the Orchestrator alias view to it; option "set" patches of main go to
#     task-view, else Herdr rejects the whole layout).
#     Rebuilt from the current "main" on every run, so Herdr updates to "main" carry over.
#  3. Bind cmd-shift-t to "tab-namer.reopen-closed" (reopen the most recently closed terminals; replaces the old
#     default-agent tab "tab-namer.agent-tab" / "tab-namer.claude-tab"), cmd-shift-o to "tab-namer.orc-tab" (new Orchestrator in the Settings Orchestrator folder; nothing while none is set),
#     cmd-shift-n to "tab-namer.next-notice" (the top Notifications
#     item, as a click) and cmd-shift-m to "tab-namer.freeze-mark" (a "mark" line in data/lag/lag.log, right after a
#     typing freeze), cmd-shift-r to "herdr-tabs.toggle-review", cmd-shift-e to "herdr-tabs.toggle-questions", cmd-shift-f to "herdr-tabs.toggle-feedbacks" and cmd-shift-g to "herdr-tabs.toggle-overseer" (the shown space's Review / the Questions / the Feedbacks / the Overseer in their view: PANEL VIEWS; herdr-tabs, so they work with the sidebar hidden; a key that holds the older tab-namer.review / questions / feedbacks moves to them; the older cmd-r, cmd-e and cmd-j are dropped) in keys.json, each only when
#     that key is still free; cmd-shift-p to "herdr-tabs.palette" (the open Review dialog's Push, else the Actions
#     picker: herdr-picker in actions mode) when it still holds app.palette or is free; cmd-shift-f also when it still holds
#     the removed Files panel search ("tab-namer.file-search");
#     point cmd-p at "mod.open:herdr-picker" when it still opens the shipped picker (or is free);
#     point cmd-/ and cmd-shift-/ at "mod.open:herdr-help" when they still open the shipped sheet "app.help" (or are free);
#     point cmd-w at "tab-namer.close-tab" (focused pane only; a pinned group's last pane asks first) when it is still "tab.close" (or free);
#     point cmd-shift-w at "tab-namer.close-pane" (a space's last pane closes it with no core ask) when it is still "pane.close" (or free);
#     ctrl-tab -> "tab-namer.last-tab" (tab switcher: quick tap = last active tab, hold = list; mod tab-switcher)
#     when it is still the shipped "tab.next" (or free); ctrl-shift-tab -> "tab-namer.prev-tab" (back a row in the
#     open switcher, else tab.prev) when it is still the shipped "tab.prev" (or free);
#     cmd-alt-up/down -> herdr-spaces.prev/next (rows of the Spaces list), cmd-alt-left/right -> herdr-tabs.prev/next (strip items; when still the shipped
#     pane.go or free), and pane.go moves to cmd-ctrl-arrows (when free).
#     cmd-1..9 -> herdr-tabs.tab-1..9 (the strip item at that place), each when it still holds the shipped tab.select:<n>,
#     an earlier value of ours or is free; cmd-b -> herdr-responsive.toggle-sidebar (the mods' sidebar toggle) when it
#     still holds the shipped layout.toggle:sidebar, an earlier value of ours (herdr-tabs.board,
#     tab-namer.toggle-sidebar) or is free.
#  4. Switch the window to "herdr" and check the mod.
set -euo pipefail
source "$(dirname "$0")/_lib.sh"

APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
for mod in tab-namer app-link herdr-picker herdr-spaces herdr-tabs herdr-menu herdr-new-menu t3-limits pr-flow git-graph tab-switcher herdr-jobs quiet-toast herdr-notices herdr-help herdr-chrome space-notes herdr-responsive herdr-questions herdr-feedbacks herdr-settings mem-guard; do
  src="$HERDR_DIR/herdr-mods/$mod"
  dst="$APP_HOME/mods/$mod"
  [ -L "$dst" ] && rm "$dst"
  mkdir -p "$dst"
  put "$src"/mod.json "$dst"/  # first: a new folder docks by its mod.json place
  put "$src"/*.js "$dst"/
  for a in "$src"/*.svg "$src"/*.png; do [ -e "$a" ] && put "$a" "$dst"/; done
  if [ -d "$src/icons" ]; then mkdir -p "$dst/icons"; put "$src"/icons/* "$dst/icons/"; fi  # git-graph keeps its icons there
  echo "mod copied to $dst"
done
rm -rf "$APP_HOME/mods/browser-tabs"  # the Browser panel (added and removed)
rm -rf "$APP_HOME/mods/herdr-files"  # the Files panel (removed)
rm -rf "$APP_HOME/mods/herdr-board"  # the Board (removed)
rm -f "$HERDR_STATE/.session/board-cache.json"  # its PR and summary cache (SPACE PRS: .session/space-prs.json)
rm -f "$APP_HOME/mods/git-graph/explain.js"  # the Git diff dialog's Explain (removed)
rm -f "$APP_HOME/mods/git-graph/prompt.js"  # the Review's Prompt (replaced by the REVIEW CHAT)
# Its queue: removed when no prompt waits in it (a .txt or .unsent left there is kept and listed).
if [ -d "$APP_HOME/data/git-graph/prompt" ]; then
  if find "$APP_HOME/data/git-graph/prompt" -type f \( -name '*.txt' -o -name '*.unsent' \) | grep -q .; then
    echo "kept $APP_HOME/data/git-graph/prompt: unsent prompts of the removed Review Prompt"
  else
    rm -rf "$APP_HOME/data/git-graph/prompt"
  fi
fi
# The Git panel (removed): its graph, menus, actions, update check, settings, Manygit and their icons; the
# Review header's Fetch icon (Fetch is a footer button).
for f in graph menu act dialog execute update repos lanes; do rm -f "$APP_HOME/mods/git-graph/$f.js"; done
for f in back branch check cherry cloud commit copy folder merge plus push rebase refresh rename reset revert settings stash tag trash fetch; do
  rm -f "$APP_HOME/mods/git-graph/icons/$f.svg"
done
rm -rf "$APP_HOME/data/git-graph/explain"  # its answer cache
rm -f "$APP_HOME/mods/t3-limits/accounts.js"  # t3-limits saved accounts (removed)
rm -f "$APP_HOME/mods/t3-limits/account-menu.js"  # t3-limits overlay account menu (now drawn in the card)
for mod in herdr-picker herdr-spaces tab-switcher; do rm -f "$APP_HOME/mods/$mod/square-terminal.svg"; done  # _proxies glyph (removed)
# config.js: HERDR_DIR (this code) and HERDR_STATE (runtime state). The Orchestrator values are not written here: the
# mods read them live through herdr-mods/settings.js (INTEGRATION CONTRACT, bin/integration.py).
python3 "$HERDR_DIR/bin/herdr-settings.py" refresh || true
config="$(python3 - "$HERDR_DIR" <<'PY'
import json, os, subprocess, sys
herdr = sys.argv[1]
v = json.loads(subprocess.run([sys.executable, os.path.join(herdr, "bin", "integration.py"), "json"],
                              capture_output=True, text=True, check=True).stdout)
print(f"export const HERDR_DIR = {json.dumps(herdr)};")
print(f"export const HERDR_STATE = {json.dumps(v['herdrState'])};")
PY
)"
for mod in app-link herdr-picker herdr-spaces herdr-tabs herdr-menu tab-namer t3-limits tab-switcher git-graph pr-flow herdr-jobs herdr-notices herdr-chrome space-notes herdr-new-menu herdr-questions herdr-feedbacks herdr-settings; do
  printf '%s\n' "$config" | cmp -s - "$APP_HOME/mods/$mod/config.js" || printf '%s\n' "$config" > "$APP_HOME/mods/$mod/config.js"
done
for mod in app-link herdr-picker herdr-spaces herdr-tabs herdr-menu tab-namer tab-switcher git-graph pr-flow herdr-jobs herdr-notices herdr-new-menu herdr-questions herdr-settings space-notes; do
  put "$HERDR_DIR/herdr-mods/settings.js" "$APP_HOME/mods/$mod/"  # INTEGRATION CONTRACT: the Orchestrator folder
done
for mod in herdr-settings t3-limits herdr-chrome herdr-picker; do put "$HERDR_DIR/herdr-mods/settings-frame.js" "$APP_HOME/mods/$mod/"; done  # SETTINGS DIALOG
for mod in herdr-picker herdr-spaces tab-switcher herdr-questions herdr-tabs; do put "$HERDR_DIR/herdr-mods/space-icon.js" "$APP_HOME/mods/$mod/"; done
for mod in herdr-spaces herdr-tabs herdr-menu herdr-questions; do put "$HERDR_DIR/herdr-mods/hover-summary.js" "$APP_HOME/mods/$mod/"; done
for mod in herdr-tabs herdr-menu git-graph; do put "$HERDR_DIR/herdr-mods/review-chat.js" "$APP_HOME/mods/$mod/"; done  # REVIEW CHAT
put "$HERDR_DIR/herdr-mods/crown.svg" "$APP_HOME/mods/herdr-tabs/"
rm -f "$APP_HOME/mods/herdr-tabs/notion.svg"  # the Notion menu icon (removed with the task registry links)
# The Orchestrator space avatar (space-icon.js): under mods/ so Herdr reloads it live; image() does not tint, so a gold copy.
put "$HERDR_DIR/herdr-mods/orchestrator-space.svg" "$APP_HOME/mods/herdr-spaces/"
for mod in app-link herdr-spaces herdr-tabs herdr-menu tab-switcher tab-namer herdr-notices herdr-picker pr-flow git-graph herdr-jobs herdr-new-menu herdr-questions space-notes; do put "$HERDR_DIR/herdr-mods/terminal-icon.js" "$APP_HOME/mods/$mod/"; done
for mod in herdr-tabs space-notes; do put "$HERDR_DIR/herdr-mods/notes-view.js" "$APP_HOME/mods/$mod/"; done  # NOTES VIEW
rm -f "$APP_HOME/mods/space-notes/store.js"  # the notes index (one note: removed)
for mod in herdr-spaces; do put "$HERDR_DIR/herdr-mods/fade-scrollbar.js" "$APP_HOME/mods/$mod/"; done
for mod in herdr-spaces herdr-tabs; do put "$HERDR_DIR/herdr-mods/agent-rows.js" "$APP_HOME/mods/$mod/"; done  # terminal rows, badges (herdr-tabs: agent name badge, hover card badges)
for mod in herdr-spaces herdr-tabs; do put "$HERDR_DIR/herdr-mods/follow-scroll.js" "$APP_HOME/mods/$mod/"; done
put "$HERDR_DIR/herdr-mods/uncommitted.js" "$APP_HOME/mods/herdr-spaces/"  # uncommitted counts (UNCOMMITTED COUNT, SPACE GIT BADGE)
rm -f "$APP_HOME/mods/herdr-tabs/uncommitted.js"  # herdr-tabs' Git button badge (removed with the Git panel)
for mod in herdr-spaces t3-limits herdr-notices; do put "$HERDR_DIR/herdr-mods/fold-section.js" "$APP_HOME/mods/$mod/"; done
for mod in herdr-responsive herdr-chrome herdr-spaces herdr-tabs herdr-notices t3-limits app-link git-graph pr-flow herdr-jobs space-notes herdr-picker herdr-help tab-switcher herdr-menu herdr-new-menu tab-namer herdr-questions herdr-settings; do put "$HERDR_DIR/herdr-mods/responsive.js" "$APP_HOME/mods/$mod/"; done  # RESPONSIVE MODES (window modes, sidebar toggle, fit)
for mod in pr-flow; do put "$HERDR_DIR/herdr-mods/fuzzy.js" "$APP_HOME/mods/$mod/"; done
for mod in herdr-tabs tab-namer herdr-spaces app-link herdr-menu herdr-picker herdr-questions; do put "$HERDR_DIR/herdr-mods/tab-pins.js" "$APP_HOME/mods/$mod/"; done
for mod in tab-namer herdr-notices herdr-questions space-notes; do put "$HERDR_DIR/herdr-mods/notices.js" "$APP_HOME/mods/$mod/"; done  # Notifications list
for mod in herdr-questions herdr-tabs; do put "$HERDR_DIR/herdr-mods/questions.js" "$APP_HOME/mods/$mod/"; done  # QUESTIONS FEED
for mod in herdr-feedbacks herdr-tabs; do put "$HERDR_DIR/herdr-mods/feedbacks.js" "$APP_HOME/mods/$mod/"; done  # ORCHESTRATOR FEEDBACKS
for f in settings.js terminal-icon.js space-icon.js responsive.js tab-pins.js notices.js questions.js spinner.js spin-ring.svg; do put "$HERDR_DIR/herdr-mods/$f" "$APP_HOME/mods/herdr-feedbacks/"; done
rm -f "$APP_HOME/mods/tab-namer/questions.js" "$APP_HOME/mods/herdr-picker/questions.js"  # PANEL VIEWS: Cmd+Shift+E goes through herdr-tabs
for mod in tab-namer herdr-picker pr-flow; do put "$HERDR_DIR/herdr-mods/default-agent.js" "$APP_HOME/mods/$mod/"; done
rm -f "$APP_HOME/mods/git-graph/default-agent.js"  # the Review's Prompt used it (removed)
for mod in tab-namer git-graph pr-flow; do put "$HERDR_DIR/herdr-mods/models.js" "$APP_HOME/mods/$mod/"; done  # models.json reader
for mod in app-link herdr-spaces herdr-tabs herdr-menu herdr-questions; do put "$HERDR_DIR/herdr-mods/git-head.js" "$APP_HOME/mods/$mod/"; done
for mod in git-graph pr-flow mem-guard; do put "$HERDR_DIR/herdr-mods/git-operation.js" "$APP_HOME/mods/$mod/"; done
for mod in git-graph pr-flow; do put "$HERDR_DIR/herdr-mods/open-vscode.js" "$APP_HOME/mods/$mod/"; rm -f "$APP_HOME/mods/$mod/open-cursor.js"; done  # Open in VS Code (open-cursor.js: its old name)
for mod in git-graph pr-flow herdr-picker; do put "$HERDR_DIR/herdr-mods/vscode.svg" "$APP_HOME/mods/$mod/"; done  # VS Code icon
for mod in git-graph space-notes; do put "$HERDR_DIR/herdr-mods/code-editor.js" "$APP_HOME/mods/$mod/"; done  # file editor + save
for mod in git-graph pr-flow space-notes; do put "$HERDR_DIR/herdr-mods/syntax.js" "$APP_HOME/mods/$mod/"; done  # syntax colors
for mod in git-graph pr-flow; do put "$HERDR_DIR/herdr-mods/diff-view.js" "$APP_HOME/mods/$mod/"; done  # shared diff view
for mod in herdr-spaces herdr-tabs app-link herdr-picker tab-switcher pr-flow git-graph herdr-chrome herdr-questions space-notes; do put "$HERDR_DIR/herdr-mods/spinner.js" "$HERDR_DIR/herdr-mods/spin-ring.svg" "$APP_HOME/mods/$mod/"; done
# spinner frames: the ring with its arc turned 360/8 degrees a frame (spinner.js STEPS); frames of an older, longer set are removed
python3 - "$APP_HOME/mods" herdr-spaces herdr-tabs app-link herdr-picker tab-switcher pr-flow git-graph herdr-chrome herdr-questions herdr-feedbacks space-notes <<'PY'
import os, sys
FRAMES = 8
base, mods = sys.argv[1], sys.argv[2:]
svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" '
       'stroke="currentColor" stroke-width="3.2" stroke-linecap="round">'
       '<circle cx="12" cy="12" r="9.4" stroke-opacity="0.24"/>'
       '<path d="M12 2.6a9.4 9.4 0 0 1 9.4 9.4" transform="rotate({deg:g} 12 12)"/></svg>\n')
for mod in mods:
    d = os.path.join(base, mod, "spin")
    os.makedirs(d, exist_ok=True)
    for i in range(FRAMES):
        f = os.path.join(d, f"{i}.svg")
        body = svg.format(deg=i * 360 / FRAMES)
        if not os.path.exists(f) or open(f).read() != body:
            open(f, "w").write(body)
    for name in os.listdir(d):
        stem, ext = os.path.splitext(name)
        if ext == ".svg" and stem.isdigit() and int(stem) >= FRAMES:
            os.remove(os.path.join(d, name))
PY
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
for key, action, old in (("cmd-shift-o", "tab-namer.orc-tab", None),
                         ("cmd-shift-n", "tab-namer.next-notice", None),
                         ("cmd-shift-w", "tab-namer.close-pane", "pane.close"),
                         ("cmd-shift-m", "tab-namer.freeze-mark", None),
                         ("cmd-shift-r", "herdr-tabs.toggle-review", None),
                         ("cmd-shift-e", "herdr-tabs.toggle-questions", None),
                         ("cmd-shift-f", "herdr-tabs.toggle-feedbacks", "tab-namer.file-search"),  # the removed Files panel's search
                         ("cmd-shift-g", "herdr-tabs.toggle-overseer", None)):
    if g.get(key) in (None, action, old):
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
# Cmd+Shift+T: reopen the most recently closed terminals (CLOSED TERMINALS), in place of the old
# default-agent tab ("tab-namer.agent-tab" / "tab-namer.claude-tab").
if g.get("cmd-shift-t") in (None, "tab-namer.reopen-closed", "tab-namer.agent-tab", "tab-namer.claude-tab"):
    g["cmd-shift-t"] = "tab-namer.reopen-closed"
    print("key cmd-shift-t -> tab-namer.reopen-closed")
else:
    print(f"warning: cmd-shift-t already bound to {g['cmd-shift-t']}; not changed")
# Cmd+Shift+P: the open Review dialog's Push, else the Actions picker (herdr-tabs.palette opens herdr-picker in actions
# mode; Herdr's app.palette is its last action; herdr-tabs, not the sidebar's tab-namer, so it works with the sidebar hidden).
if g.get("cmd-shift-p") in (None, "app.palette", "tab-namer.palette", "herdr-tabs.palette"):
    g["cmd-shift-p"] = "herdr-tabs.palette"
    print("key cmd-shift-p -> herdr-tabs.palette")
else:
    print(f"warning: cmd-shift-p already bound to {g['cmd-shift-p']}; not changed")
if g.get("cmd-p") in (None, "mod.open:picker", "mod.open:herdr-picker"):
    g["cmd-p"] = "mod.open:herdr-picker"
    print("key cmd-p -> mod.open:herdr-picker")
else:
    print(f"warning: cmd-p already bound to {g['cmd-p']}; not changed")
# Cmd+/ and Cmd+Shift+/: the herdr-help shortcuts sheet (also Cmd+P "See shortcuts"), in place of the shipped app.help.
for key in ("cmd-/", "cmd-shift-/"):
    if g.get(key) in (None, "app.help", "mod.open:herdr-help"):
        g[key] = "mod.open:herdr-help"
        print(f"key {key} -> mod.open:herdr-help")
    else:
        print(f"warning: {key} already bound to {g[key]}; not changed")
if g.get("cmd-w") in (None, "tab.close", "tab-namer.close-tab"):
    g["cmd-w"] = "tab-namer.close-tab"
    print("key cmd-w -> tab-namer.close-tab")
else:
    print(f"warning: cmd-w already bound to {g['cmd-w']}; not changed")
# Ctrl+Tab: tab switcher (tab-namer opens tab-switcher), in place of the shipped tab.next; Ctrl+Shift+Tab moves
# back in the open switcher (else tab.prev), in place of the shipped tab.prev.
for key, action, shipped in (("ctrl-tab", "tab-namer.last-tab", "tab.next"), ("ctrl-shift-tab", "tab-namer.prev-tab", "tab.prev")):
    if g.get(key) in (None, shipped, action):
        g[key] = action
        print(f"key {key} -> {action}")
    else:
        print(f"warning: {key} already bound to {g[key]}; not changed")
# Keyboard navigation: cmd-alt up/down = rows of the Spaces list as shown (herdr-spaces handles them), left/right = tabs of the space;
# pane focus (shipped on cmd-alt arrows) moves to cmd-ctrl arrows.
NAV = (
    ("cmd-alt-up", "herdr-spaces.prev", ("pane.go:up", "agent.prev", "herdr-agents.prev")),
    ("cmd-alt-down", "herdr-spaces.next", ("pane.go:down", "agent.next", "herdr-agents.next")),
    ("cmd-alt-left", "herdr-tabs.prev", ("pane.go:left", "tab.prev")), ("cmd-alt-right", "herdr-tabs.next", ("pane.go:right", "tab.next")),
    ("cmd-ctrl-up", "pane.go:up", ()), ("cmd-ctrl-down", "pane.go:down", ()),
    ("cmd-ctrl-left", "pane.go:left", ()), ("cmd-ctrl-right", "pane.go:right", ()),
)
for key, action, shipped in NAV:
    if g.get(key) in (None, action, *shipped):
        g[key] = action
        print(f"key {key} -> {action}")
    else:
        print(f"warning: {key} already bound to {g[key]}; not changed")
# Cmd+1..9 = the strip item at that place (herdr-tabs.tab-1..9), each when it still holds the shipped tab.select:<n>, an
# earlier layout of ours (cmd-1 herdr-tabs.board, cmd-<n> herdr-tabs.tab-<n-1>) or is free.
for n in range(1, 10):
    key, action = f"cmd-{n}", f"herdr-tabs.tab-{n}"
    earlier = "herdr-tabs.board" if n == 1 else f"herdr-tabs.tab-{n - 1}"
    if g.get(key) in (None, f"tab.select:{n}", earlier, action):
        g[key] = action
        print(f"key {key} -> {action}")
    else:
        print(f"warning: {key} already bound to {g[key]}; not changed")
# Cmd+B = the mods' sidebar toggle (herdr-responsive.toggle-sidebar, CMD+B in references/responsive.md): from the
# shipped layout.toggle:sidebar, herdr-tabs.board of the removed Board or tab-namer.toggle-sidebar (its
# first home, which a hidden sidebar cut off).
if g.get("cmd-b") in (None, "herdr-tabs.board", "layout.toggle:sidebar", "tab-namer.toggle-sidebar"):
    g["cmd-b"] = "herdr-responsive.toggle-sidebar"
    print("key cmd-b -> herdr-responsive.toggle-sidebar")
elif g["cmd-b"] != "herdr-responsive.toggle-sidebar":
    print(f"warning: cmd-b already bound to {g['cmd-b']}; not changed")
json.dump(keys, open(p, "w"), indent=2)
PY

if herdr-app status >/dev/null 2>&1; then
  herdr-app do layout.switch --name herdr >/dev/null && echo "window switched to layout herdr"
  herdr-app status | python3 -c 'import json, re, sys; print("\n".join(sorted({m[1] for e in json.load(sys.stdin).get("errors") or [] if (m := re.match(r"mod ([\w.-]+): ", str(e)))})))' \
    | while read -r mod; do if [ -f "$APP_HOME/mods/$mod/main.js" ]; then touch -c "$APP_HOME/mods/$mod/main.js"; echo "mod $mod in error: loaded again"; fi; done
else
  echo "Herdr window not running: open it, then run this script again (or pick layout herdr)"
fi
herdr-app check "$APP_HOME/mods/tab-namer"
herdr-app check "$APP_HOME/mods/app-link"
herdr-app check "$APP_HOME/mods/quiet-toast"
herdr-app check "$APP_HOME/mods/herdr-notices"
herdr-app check "$APP_HOME/mods/herdr-picker"
herdr-app check "$APP_HOME/mods/herdr-spaces"
herdr-app check "$APP_HOME/mods/herdr-tabs"
herdr-app check "$APP_HOME/mods/herdr-menu"
herdr-app check "$APP_HOME/mods/herdr-new-menu"
herdr-app check "$APP_HOME/mods/t3-limits"
herdr-app check "$APP_HOME/mods/pr-flow"
herdr-app check "$APP_HOME/mods/git-graph"
herdr-app check "$APP_HOME/mods/tab-switcher"

herdr-app check "$APP_HOME/mods/herdr-jobs"
herdr-app check "$APP_HOME/mods/herdr-help"
herdr-app check "$APP_HOME/mods/herdr-chrome"
herdr-app check "$APP_HOME/mods/space-notes"
herdr-app check "$APP_HOME/mods/herdr-responsive"
herdr-app check "$APP_HOME/mods/herdr-questions"
herdr-app check "$APP_HOME/mods/herdr-feedbacks"
herdr-app check "$APP_HOME/mods/herdr-settings"
herdr-app check "$APP_HOME/mods/mem-guard"

if [ -d "$APP_HOME/mods/herdr-changes" ]; then rm -r "$APP_HOME/mods/herdr-changes"; fi
if [ -d "$APP_HOME/mods/herdr-agents" ]; then rm -r "$APP_HOME/mods/herdr-agents"; fi  # the Orchestrators list (removed)
