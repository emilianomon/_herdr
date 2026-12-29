#!/usr/bin/env bash
# Check that Herdr is set up with these mods for the current user. Safe to run any time.
#   setup-check.sh         report only (exit 1 when something is missing)
#   setup-check.sh --fix   run bin/install.sh when something is missing, then check again
# Checks: hc / herdr-app, the Herdr window,
# the herdr-claude / herdr-codex launchers, the mods tab-namer + app-link + herdr-picker + herdr-spaces + herdr-tabs + herdr-new-menu + t3-limits + pr-flow + git-graph + tab-switcher + quiet-toast + herdr-notices + herdr-help + herdr-chrome + space-notes + herdr-questions + herdr-feedbacks + herdr-settings + mem-guard (copies up to date; notices.js in tab-namer + herdr-notices + herdr-questions + herdr-feedbacks + space-notes, git-graph icons/ too),
# space-icon.js + config.js in the favicon mods, tab-pins.js in herdr-tabs + tab-namer + herdr-spaces + app-link, default-agent.js in tab-namer + herdr-picker + pr-flow, terminal-icon.js (the harness list) in every mod that reads it, open-vscode.js in git-graph + pr-flow, vscode.svg in git-graph + pr-flow + herdr-picker, syntax.js in git-graph + pr-flow, diff-view.js in git-graph + pr-flow, the favicon collection copied,
# the Herdr.app Dock icon (bin/app-icon.sh), the agent notifiers, no legacy LaunchAgents (NO OS BACKGROUND JOBS), tab-namer config.js (session autosave), the env guard (warning only)
# and a clean hc holder env (warning only), cmd-p -> herdr-picker, cmd-/ -> herdr-help, ctrl-tab / ctrl-shift-tab -> tab switcher, cmd-w -> tab-namer.close-tab, cmd-shift-w -> tab-namer.close-pane, cmd-shift-n -> tab-namer.next-notice, cmd-shift-g -> herdr-tabs.toggle-overseer, cmd-shift-e / r / f -> herdr-tabs.toggle-questions / review / feedbacks, cmd-b -> herdr-responsive.toggle-sidebar, cmd-1..9 -> the strip (herdr-tabs), layout "herdr" (tab bar herdr-tabs) active with no mod errors, the Claude prompt-title hook, the Claude status line wrapper, the user CLI default models and the reviewer models of the role files (models.json);
# and the Settings Orchestrator folder (when one is set: the folder and its provider exist; a warning only).
set -uo pipefail
source "$(dirname "$0")/_lib.sh"

APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
fails=0
ok()  { echo "✅ $1"; }
bad() { echo "❌ $1"; fails=$((fails+1)); }
warn() { echo "⚠️ $1"; }  # reported, not fixed by install.sh, not counted

check() {
  fails=0
  [ -x "$HC" ] && ok "hc" || bad "hc missing (install Herdr)"
  [ -x "$HERDR_APP" ] && ok "herdr-app" || bad "herdr-app missing (install Herdr)"

  local status=""
  status="$("$HERDR_APP" status 2>/dev/null)" && ok "Herdr window running" || bad "Herdr window not running (open it)"

  for w in herdr-claude herdr-codex; do
    [ "$(readlink "$HOME/.local/bin/$w" 2>/dev/null)" = "$HERDR_DIR/bin/$w" ] && ok "launcher $w" || bad "launcher $w"
  done

  for mod in tab-namer app-link herdr-picker herdr-spaces herdr-tabs herdr-menu herdr-new-menu t3-limits pr-flow git-graph tab-switcher herdr-jobs quiet-toast herdr-notices herdr-help herdr-chrome space-notes herdr-responsive herdr-questions herdr-feedbacks herdr-settings mem-guard; do
    local same=1
    for f in "$HERDR_DIR/herdr-mods/$mod"/*.js "$HERDR_DIR/herdr-mods/$mod/mod.json" "$HERDR_DIR/herdr-mods/$mod"/*.svg "$HERDR_DIR/herdr-mods/$mod"/*.png "$HERDR_DIR/herdr-mods/$mod"/icons/*; do
      [ -e "$f" ] || continue
      cmp -s "$f" "$APP_HOME/mods/$mod/${f#"$HERDR_DIR/herdr-mods/$mod/"}" || same=0
    done
    [ "$same" = 1 ] && ok "mod $mod (up to date)" || bad "mod $mod missing or outdated"
  done
  # RESPONSIVE MODES: the window modes helper in every mod that adapts to the window, and the controller block.
  local resp=1
  for mod in herdr-responsive herdr-chrome herdr-spaces herdr-tabs herdr-notices t3-limits app-link git-graph pr-flow herdr-jobs space-notes herdr-picker herdr-help tab-switcher herdr-menu herdr-new-menu tab-namer herdr-questions herdr-settings; do
    cmp -s "$HERDR_DIR/herdr-mods/responsive.js" "$APP_HOME/mods/$mod/responsive.js" || resp=0
  done
  [ "$resp" = 1 ] && ok "responsive.js in every adapting mod" || bad "responsive.js missing or outdated in a mod"
  local sett=1
  for mod in app-link herdr-picker herdr-spaces herdr-tabs herdr-menu tab-namer tab-switcher git-graph pr-flow herdr-jobs herdr-notices herdr-new-menu herdr-questions herdr-settings; do
    cmp -s "$HERDR_DIR/herdr-mods/settings.js" "$APP_HOME/mods/$mod/settings.js" || sett=0
  done
  [ "$sett" = 1 ] && ok "settings.js in every mod that reads the Settings" || bad "settings.js missing or outdated in a mod"
  local frame=1
  for mod in herdr-settings t3-limits herdr-chrome herdr-picker; do
    cmp -s "$HERDR_DIR/herdr-mods/settings-frame.js" "$APP_HOME/mods/$mod/settings-frame.js" || frame=0
  done
  [ "$frame" = 1 ] && ok "settings-frame.js in every mod that opens the Settings (SETTINGS DIALOG)" || bad "settings-frame.js missing or outdated in a mod"
  [ "$(grep -o '"mod": "herdr-responsive"' "$APP_HOME/layouts/herdr.json" 2>/dev/null | wc -l)" -ge 2 ] && ok "layout herdr: responsive controllers (RESPONSIVE MODES)" || bad "layout herdr: responsive-controller blocks missing"
  for mod in tab-namer herdr-notices herdr-questions; do
    cmp -s "$HERDR_DIR/herdr-mods/notices.js" "$APP_HOME/mods/$mod/notices.js" && ok "$mod notices.js" || bad "$mod notices.js missing or outdated"
  done
  # QUESTIONS FEED: the feed's helpers (herdr-tabs opens it and counts the Questions badge: PANEL VIEWS).
  for mod in herdr-questions herdr-tabs; do
    cmp -s "$HERDR_DIR/herdr-mods/questions.js" "$APP_HOME/mods/$mod/questions.js" && ok "$mod questions.js" || bad "$mod questions.js missing or outdated"
  done
  for f in config.js terminal-icon.js tab-pins.js responsive.js; do
    [ -f "$APP_HOME/mods/herdr-questions/$f" ] || bad "herdr-questions $f missing"
  done
  # ORCHESTRATOR FEEDBACKS: the panel's shared files, and the reader in the tab bar.
  local feed=1
  for f in feedbacks.js settings.js terminal-icon.js space-icon.js responsive.js tab-pins.js notices.js questions.js spinner.js; do
    cmp -s "$HERDR_DIR/herdr-mods/$f" "$APP_HOME/mods/herdr-feedbacks/$f" || feed=0
  done
  [ -f "$APP_HOME/mods/herdr-feedbacks/config.js" ] && cmp -s "$HERDR_DIR/herdr-mods/feedbacks.js" "$APP_HOME/mods/herdr-tabs/feedbacks.js" || feed=0
  [ "$feed" = 1 ] && ok "herdr-feedbacks shared files + herdr-tabs feedbacks.js" || bad "herdr-feedbacks: a shared file is missing or outdated (also herdr-tabs feedbacks.js)"
  for mod in app-link herdr-spaces herdr-tabs herdr-menu tab-switcher tab-namer herdr-notices herdr-picker pr-flow git-graph herdr-jobs; do
    cmp -s "$HERDR_DIR/herdr-mods/terminal-icon.js" "$APP_HOME/mods/$mod/terminal-icon.js" && ok "$mod terminal-icon.js" || bad "$mod terminal-icon.js missing or outdated"
  done
  cmp -s "$HERDR_DIR/herdr-mods/crown.svg" "$APP_HOME/mods/herdr-tabs/crown.svg" && ok "crown.svg" || bad "crown.svg missing or outdated"
  cmp -s "$HERDR_DIR/herdr-mods/orchestrator-space.svg" "$APP_HOME/mods/herdr-spaces/orchestrator-space.svg" && ok "orchestrator-space.svg" || bad "orchestrator-space.svg missing or outdated"
  for mod in pr-flow; do
    cmp -s "$HERDR_DIR/herdr-mods/fuzzy.js" "$APP_HOME/mods/$mod/fuzzy.js" && ok "$mod fuzzy.js" || bad "$mod fuzzy.js missing or outdated"
  done
  [ -f "$APP_HOME/mods/app-link/config.js" ] && ok "app-link config.js" || bad "app-link config.js"
  [ -f "$APP_HOME/mods/tab-namer/config.js" ] && ok "tab-namer config.js (session autosave)" || bad "tab-namer config.js missing (no session autosave)"
  [ -f "$APP_HOME/mods/herdr-spaces/config.js" ] && cmp -s "$HERDR_DIR/herdr-mods/agent-rows.js" "$APP_HOME/mods/herdr-spaces/agent-rows.js" \
    && ok "herdr-spaces config.js + agent-rows.js (agent badges)" || bad "herdr-spaces config.js or agent-rows.js missing or outdated (no agent badges)"
  cmp -s "$HERDR_DIR/herdr-mods/agent-rows.js" "$APP_HOME/mods/herdr-tabs/agent-rows.js" \
    && ok "herdr-tabs agent-rows.js (agent name badge, hover card badges)" || bad "herdr-tabs agent-rows.js missing or outdated (no tab bar)"
  [ -f "$APP_HOME/mods/herdr-notices/config.js" ] && cmp -s "$HERDR_DIR/herdr-mods/fold-section.js" "$APP_HOME/mods/herdr-notices/fold-section.js" \
    && ok "herdr-notices config.js + fold-section.js" || bad "herdr-notices config.js or fold-section.js missing or outdated"
  for mod in herdr-picker herdr-spaces tab-switcher herdr-questions herdr-tabs; do
    cmp -s "$HERDR_DIR/herdr-mods/space-icon.js" "$APP_HOME/mods/$mod/space-icon.js" && [ -f "$APP_HOME/mods/$mod/config.js" ] \
      && ok "$mod space-icon.js + config.js" || bad "$mod space-icon.js / config.js missing or outdated"
  done
  [ -f "$APP_HOME/mods/herdr-menu/config.js" ] && ok "herdr-menu config.js (recorded closes)" || bad "herdr-menu config.js missing"
  [ -f "$APP_HOME/mods/space-notes/config.js" ] && cmp -s "$HERDR_DIR/herdr-mods/code-editor.js" "$APP_HOME/mods/space-notes/code-editor.js" \
    && cmp -s "$HERDR_DIR/herdr-mods/syntax.js" "$APP_HOME/mods/space-notes/syntax.js" \
    && ok "space-notes config.js + code-editor.js + syntax.js" || bad "space-notes config.js, code-editor.js or syntax.js missing or outdated"
  for f in notes-view.js terminal-icon.js settings.js notices.js spinner.js spin-ring.svg; do
    cmp -s "$HERDR_DIR/herdr-mods/$f" "$APP_HOME/mods/space-notes/$f" && ok "space-notes $f" || bad "space-notes $f missing or outdated"
  done
  [ -f "$APP_HOME/mods/space-notes/spin/0.svg" ] && ok "space-notes spinner frames" || bad "space-notes spinner frames missing"
  cmp -s "$HERDR_DIR/herdr-mods/notes-view.js" "$APP_HOME/mods/herdr-tabs/notes-view.js" && ok "herdr-tabs notes-view.js" || bad "herdr-tabs notes-view.js missing or outdated (no tab bar)"
  for mod in herdr-tabs tab-namer herdr-spaces app-link herdr-menu herdr-picker; do
    cmp -s "$HERDR_DIR/herdr-mods/tab-pins.js" "$APP_HOME/mods/$mod/tab-pins.js" && ok "$mod tab-pins.js" || bad "$mod tab-pins.js missing or outdated"
  done
  for mod in tab-namer herdr-picker pr-flow; do
    cmp -s "$HERDR_DIR/herdr-mods/default-agent.js" "$APP_HOME/mods/$mod/default-agent.js" && ok "$mod default-agent.js" || bad "$mod default-agent.js missing or outdated"
  done
  for mod in git-graph pr-flow mem-guard; do
    cmp -s "$HERDR_DIR/herdr-mods/git-operation.js" "$APP_HOME/mods/$mod/git-operation.js" && ok "$mod git-operation.js" || bad "$mod git-operation.js missing or outdated"
  done
  cmp -s "$HERDR_DIR/herdr-mods/models.js" "$APP_HOME/mods/git-graph/models.js" && ok "git-graph models.js" || bad "git-graph models.js missing or outdated"
  [ -f "$APP_HOME/mods/git-graph/config.js" ] && ok "git-graph config.js" || bad "git-graph config.js missing"
  if grep -q '"id": "changes"' "$APP_HOME/layouts/herdr.json" 2>/dev/null; then bad "obsolete Diff layout block"; fi
  if grep -q '"id": "files"' "$APP_HOME/layouts/herdr.json" 2>/dev/null || [ -e "$APP_HOME/mods/herdr-files" ]; then bad "obsolete Files panel (layout block or herdr-files mod)"; fi
  for mod in git-graph pr-flow herdr-picker; do
    cmp -s "$HERDR_DIR/herdr-mods/vscode.svg" "$APP_HOME/mods/$mod/vscode.svg" && ok "$mod vscode.svg" || bad "$mod vscode.svg missing or outdated"
  done
  for mod in git-graph pr-flow; do
    cmp -s "$HERDR_DIR/herdr-mods/open-vscode.js" "$APP_HOME/mods/$mod/open-vscode.js" && ok "$mod open-vscode.js" || bad "$mod open-vscode.js missing or outdated"
  done
  for mod in git-graph; do
    cmp -s "$HERDR_DIR/herdr-mods/code-editor.js" "$APP_HOME/mods/$mod/code-editor.js" && ok "$mod code-editor.js" || bad "$mod code-editor.js missing or outdated"
  done
  for mod in git-graph pr-flow; do
    cmp -s "$HERDR_DIR/herdr-mods/syntax.js" "$APP_HOME/mods/$mod/syntax.js" && ok "$mod syntax.js" || bad "$mod syntax.js missing or outdated"
  done
  for mod in git-graph pr-flow; do
    cmp -s "$HERDR_DIR/herdr-mods/diff-view.js" "$APP_HOME/mods/$mod/diff-view.js" && ok "$mod diff-view.js" || bad "$mod diff-view.js missing or outdated"
  done
  local fav_ok=1
  for f in "$HERDR_DIR"/favicons/*; do [ -e "$f" ] || continue; cmp -s "$f" "$APP_HOME/mods/herdr-spaces/favicons/$(basename "$f")" || fav_ok=0; done
  [ "$fav_ok" = 1 ] && ok "favicons copied" || bad "favicons not copied to $APP_HOME/mods/herdr-spaces/favicons"
  [ -f "$APP_HOME/layouts/herdr.json" ] && ok "layout herdr file" || bad "layout herdr file"
  grep -q '"mod": "t3-limits"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: t3-limits in sidebar" || bad "layout herdr: no t3-limits block"
  grep -q '"mod": "pr-flow"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: pr-flow in side panel" || bad "layout herdr: no pr-flow block"
  grep -q '"mod": "browser-tabs"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && bad "layout herdr: an old Browser panel block is left (bin/install.sh drops it)" || ok "layout herdr: no Browser panel block (removed)"
  [ -e "$APP_HOME/mods/browser-tabs" ] && bad "mod browser-tabs left (removed; bin/install.sh deletes it)" || ok "no browser-tabs mod left"
  [ -e "$APP_HOME/mods/herdr-board" ] && bad "mod herdr-board left (the Board, removed; bin/install.sh deletes it)" || ok "no herdr-board mod left"
  grep -q '"mod": "herdr-notices"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: Notifications list in sidebar" || bad "layout herdr: no herdr-notices block"
  grep -q '"mod": "mem-guard"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: mem-guard (MOD MEMORY GUARD)" || bad "layout herdr: mem-guard block missing"
  grep -q '"toast": "quiet-toast"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: no in-app toasts (quiet-toast)" || bad "layout herdr: toast is not quiet-toast"
  [ -f "$APP_HOME/mods/herdr-jobs/config.js" ] && ok "jobs config.js" || bad "jobs config.js missing"
  for node in jobs job-controller; do
    grep -q "\"id\": \"$node\"" "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: $node" || bad "layout herdr: $node missing"
  done
  [ -f "$APP_HOME/mods/git-graph/review.js" ] && ok "git-graph mod (Review dialog)" || bad "git-graph mod missing"
  grep -q '"id": "graph"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && bad "layout herdr: old Git panel block" || ok "layout herdr: no Git panel"
  for node in review questions feedbacks; do  # PANEL VIEWS: the contained Review, Questions and Feedbacks
    grep -q "\"id\": \"$node\"" "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: $node panel" || bad "layout herdr: $node panel missing"
  done
  grep -q '"mod": "herdr-chrome"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: sidebar header herdr-chrome (resume-limited button)" || bad "layout herdr: sidebar header not herdr-chrome"
  [ -f "$APP_HOME/mods/herdr-chrome/config.js" ] && ok "herdr-chrome config.js" || bad "herdr-chrome config.js missing"
  grep -q '"mod": "herdr-tabs"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: tab bar herdr-tabs" || bad "layout herdr: tab bar not herdr-tabs"
  grep -q '"mod": "herdr-spaces"' "$APP_HOME/layouts/herdr.json" 2>/dev/null && ok "layout herdr: Spaces list herdr-spaces" || bad "layout herdr: Spaces list not herdr-spaces"
  grep -q '"cmd-w": "tab-namer.close-tab"' "$APP_HOME/keys.json" 2>/dev/null && ok "cmd-w -> tab-namer.close-tab" || bad "cmd-w not bound to tab-namer.close-tab"
  grep -q '"cmd-shift-w": "tab-namer.close-pane"' "$APP_HOME/keys.json" 2>/dev/null && ok "cmd-shift-w -> tab-namer.close-pane" || bad "cmd-shift-w not bound to tab-namer.close-pane"
  grep -q '"cmd-shift-n": "tab-namer.next-notice"' "$APP_HOME/keys.json" 2>/dev/null && ok "cmd-shift-n -> tab-namer.next-notice" || bad "cmd-shift-n not bound to tab-namer.next-notice"
  grep -q '"cmd-shift-g": "herdr-tabs.toggle-overseer"' "$APP_HOME/keys.json" 2>/dev/null && ok "cmd-shift-g -> herdr-tabs.toggle-overseer" \
    || { grep -q '"cmd-shift-g": "' "$APP_HOME/keys.json" 2>/dev/null && warn "cmd-shift-g holds another command of yours: no key opens the Overseer"; } || bad "cmd-shift-g not bound to herdr-tabs.toggle-overseer"
  # PANEL KEYS (keys-picker.md): the older tab-namer commands are not a binding of the user's own; --fix moves them.
  for panel in "e questions tab-namer.questions" "r review tab-namer.review" "f feedbacks tab-namer.(feedbacks|file-search)"; do
    read -r key item old <<<"cmd-shift-$panel"
    if grep -q "\"$key\": \"herdr-tabs.toggle-$item\"" "$APP_HOME/keys.json" 2>/dev/null; then ok "$key -> herdr-tabs.toggle-$item"
    elif grep "\"$key\": " "$APP_HOME/keys.json" 2>/dev/null | grep -qvE "\"$old\""; then warn "$key holds another command of yours: it does not open the $item panel"
    else bad "$key not bound to herdr-tabs.toggle-$item"; fi
  done
  grep -q '"cmd-1": "herdr-tabs.tab-1"' "$APP_HOME/keys.json" 2>/dev/null && grep -q '"cmd-9": "herdr-tabs.tab-9"' "$APP_HOME/keys.json" 2>/dev/null \
    && ok "cmd-1..9 -> strip" || bad "cmd-1..9 not bound to herdr-tabs.tab-1..9"
  grep -q '"cmd-b": "herdr-responsive.toggle-sidebar"' "$APP_HOME/keys.json" 2>/dev/null && ok "cmd-b -> herdr-responsive.toggle-sidebar" || bad "cmd-b not bound to herdr-responsive.toggle-sidebar"
  grep -q '"cmd-p": "mod.open:herdr-picker"' "$APP_HOME/keys.json" 2>/dev/null && ok "cmd-p -> herdr-picker" || bad "cmd-p not bound to herdr-picker"
  grep -q '"cmd-/": "mod.open:herdr-help"' "$APP_HOME/keys.json" 2>/dev/null && ok "cmd-/ -> herdr-help" || bad "cmd-/ not bound to herdr-help"
  grep -q '"ctrl-tab": "tab-namer.last-tab"' "$APP_HOME/keys.json" 2>/dev/null && grep -q '"ctrl-shift-tab": "tab-namer.prev-tab"' "$APP_HOME/keys.json" \
    && ok "ctrl-tab / ctrl-shift-tab -> tab switcher" || bad "ctrl-tab / ctrl-shift-tab not bound to the tab switcher"

  if [ -n "$status" ]; then
    local layout errors
    layout="$(printf '%s' "$status" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("layout",""))')"
    errors="$(printf '%s' "$status" | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("errors") or []))')"
    [ "$layout" = "herdr" ] && ok "window on layout herdr" || bad "window on layout '$layout', not herdr"
    [ "$errors" = "0" ] && ok "no mod errors" || bad "$errors mod error(s) in herdr-app status"
    # PERMANENT ORCHESTRATOR: its terminal has its place beside the note (the controller puts it back within seconds of an install).
    local beside
    beside="$(HERDR_DIR="$HERDR_DIR" APP_HOME="$APP_HOME" python3 - <<'PY'
import json, os, subprocess, sys, time
def placed(node, address):
    return (node.get("id") == "notes-overseer" and (node.get("content") or {}).get("terminal") == address) \
        or any(placed(c, address) for c in node.get("children") or [])
try:
    for wait in (0, 3, 5):
        time.sleep(wait)
        r = subprocess.run([sys.executable, os.path.join(os.environ["HERDR_DIR"], "bin", "overseer.py"), "status", "--json"],
                           capture_output=True, text=True, check=True)
        address = json.loads(r.stdout).get("address")
        if not address:
            print("none"); break
        with open(os.path.join(os.environ["APP_HOME"], "layouts", "herdr.json")) as f:
            if placed(json.load(f), address):
                print("ok"); break
    else:
        print("missing")
except Exception as e:
    print(f"not read: {type(e).__name__}")
PY
)"
    case "$beside" in
      ok) ok "permanent Orchestrator beside the note" ;;
      none) ;;
      *) bad "permanent Orchestrator has no place in the Overseer panel ($beside)" ;;
    esac
  fi

  grep -qF "\"$HERDR_DIR/bin/prompt-title.py\"" "$HOME/.claude/settings.json" 2>/dev/null && ok "claude hook prompt-title (tab titles)" || bad "claude hook prompt-title missing"
  [ "$(grep -c 'prompt-title.py"' "$HOME/.claude/settings.json" 2>/dev/null)" -le 1 ] && ok "claude hook prompt-title once" || bad "claude hook prompt-title set more than once (runs twice per prompt)"

  # The wrapper by any path (a symlinked folder too): same file, not same text.
  sl=$(python3 -c 'import json,os,sys; print(((json.load(open(os.path.expanduser("~/.claude/settings.json"))).get("statusLine") or {}).get("command") or "").split(" ")[0])' 2>/dev/null)
  [ -n "$sl" ] && [ "${sl/#\~/$HOME}" -ef "$HERDR_DIR/bin/statusline.sh" ] && ok "claude status line wrapper (effort badges)" || bad "claude status line wrapper missing"

  while IFS= read -r row; do
    case "$row" in "✅ "*) ok "${row#✅ }" ;; "❌ "*) bad "${row#❌ }" ;; esac
  done < <({ python3 "$HERDR_DIR/bin/models.py" sync-user --check; python3 "$HERDR_DIR/bin/models.py" sync-agents --check; } 2>&1)

  # Session restore (bin/env-guard.zsh): a Claude that inherits a Claude session's env saves no transcript.
  grep -qF "# _herdr env guard" "$HOME/.zshenv" 2>/dev/null && ok "env guard in ~/.zshenv" \
    || warn "env guard not in ~/.zshenv: claude started outside herdr-claude can inherit a session env and save no transcript (add: [ -r \"$HERDR_DIR/bin/env-guard.zsh\" ] && source \"$HERDR_DIR/bin/env-guard.zsh\"  # _herdr env guard)"
  if "$HC" exec /usr/bin/env 2>/dev/null | grep -q '^CLAUDE_CODE_CHILD_SESSION='; then
    warn "the hc holder carries a Claude session env (it was started from inside Claude): new terminals inherit it; agents are safe only through herdr-claude / herdr-codex or the env guard"
  else
    ok "hc holder env clean"
  fi

  "$HERDR_DIR/bin/app-icon.sh" --check 2>/dev/null && ok "Herdr.app icon (app-icon/herdr.png)" || bad "Herdr.app icon not set (bin/app-icon.sh)"
  "$HERDR_DIR/bin/notifier-install.sh" --check >/dev/null 2>&1 && ok "agent notifiers (Herdr Notify apps)" || bad "agent notifiers missing or out of date (bin/notifier-install.sh)"
  if ! python3 "$HERDR_DIR/bin/features.py" get claude approveMoves >/dev/null; then
    ok "claude account moves: off (ACCOUNT FEATURES; Settings > Subscriptions)"
  elif python3 "$HERDR_DIR/bin/claude-account.py" approve-moves --check >/dev/null 2>&1; then
    ok "claude account moves pre-approved (approvedAccountMoves)"
  else
    bad "claude account moves not pre-approved: rotated sessions stop on 'belongs to another account' (bin/claude-account.py approve-moves)"
  fi
  local legacy="" label
  for label in com.herdr.account-rotate com.herdr.jobs; do
    { [ -e "$HOME/Library/LaunchAgents/$label.plist" ] || launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; } && legacy="$legacy $label"
  done
  [ -z "$legacy" ] && ok "no OS background jobs (rotation and jobs tick inside the app)" \
    || bad "legacy LaunchAgent(s):$legacy (bin/install.sh removes them)"

  # AGNOSTIC REPO: tracked lines that hold a value of this environment (a warning; the pre-commit hook refuses new ones).
  local agnostic
  agnostic=$(python3 "$HERDR_DIR/bin/check-agnostic.py" --count 2>/dev/null)
  [ "$agnostic" = "0" ] && ok "repo holds no value of this environment" \
    || warn "repo: ${agnostic:-?} line(s) hold a value of this environment (python3 bin/check-agnostic.py)"
  [ "$(git -C "$HERDR_DIR" config core.hooksPath)" = ".githooks" ] && ok "agnostic pre-commit hook on" \
    || warn "agnostic pre-commit hook off (bin/install.sh turns it on once bin/check-agnostic.py passes)"

  # The Settings Orchestrator folder: optional; when set, the folder and its provider are there.
  local orc
  orc=$(python3 "$HERDR_DIR/bin/herdr-settings.py" status 2>/dev/null)
  case "$orc" in
    *'"folder": ""'*) ok "no Orchestrator folder set (Orchestrator features off)" ;;
    *'"exists": true'*'"provider": true'*) ok "Orchestrator folder and provider found" ;;
    *) warn "Orchestrator folder or its provider missing (Settings > Orchestrator; bin/herdr-settings.py status)" ;;
  esac
}

check
if [ "$fails" -gt 0 ] && [ "${1:-}" = "--fix" ]; then
  echo "--- $fails problem(s): running bin/install.sh"
  "$HERDR_DIR/bin/install.sh"
  echo "--- check again"
  check
fi
if [ "$fails" -gt 0 ]; then
  echo "setup: $fails problem(s)"
  exit 1
fi
echo "setup ok"
