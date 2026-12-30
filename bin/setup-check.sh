#!/usr/bin/env bash
# Check that Herdr is set up with these mods for the current user. Safe to run any time.
#   setup-check.sh         report only (exit 1 when something is missing)
#   setup-check.sh --fix   run bin/install.sh when something is missing, then check again
set -uo pipefail
source "$(dirname "$0")/_lib.sh"

APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
fails=0
ok()  { echo "✅ $1"; }
bad() { echo "❌ $1"; fails=$((fails+1)); }
warn() { echo "⚠️ $1"; }  # reported, not fixed by install.sh, not counted
in_layout() { grep -q "$1" "$APP_HOME/layouts/herdr.json" 2>/dev/null; }
bound() { grep -q "\"$1\": \"$2\"" "$APP_HOME/keys.json" 2>/dev/null; }
rows() {
  local out row code=0 before=$fails
  out="$(PYTHONIOENCODING=utf-8 python3 "$HERDR_DIR/bin/$1" "${@:2}" 2>&1)" || code=$?
  while IFS= read -r row; do case "$row" in "✅ "*) ok "${row#✅ }" ;; "❌ "*) bad "${row#❌ }" ;; esac; done <<< "$out"
  [ "$code" = 0 ] || [ "$fails" != "$before" ] || bad "$1 failed: ${out##*$'\n'}"
}

check() {
  fails=0
  [ -x "$HC" ] && ok "hc" || bad "hc missing (install Herdr)"
  [ -x "$HERDR_APP" ] && ok "herdr-app" || bad "herdr-app missing (install Herdr)"

  local status=""
  status="$("$HERDR_APP" status 2>/dev/null)" && ok "Herdr window running" || bad "Herdr window not running (open it)"

  for w in herdr-claude herdr-codex; do
    [ "$(readlink "$HOME/.local/bin/$w" 2>/dev/null)" = "$HERDR_DIR/bin/$w" ] && ok "launcher $w" || bad "launcher $w"
  done

  rows mod-files.py check "$APP_HOME"
  [ "$(grep -o '"mod": "herdr-responsive"' "$APP_HOME/layouts/herdr.json" 2>/dev/null | wc -l)" -ge 2 ] && ok "layout herdr: responsive controllers (RESPONSIVE MODES)" || bad "layout herdr: responsive-controller blocks missing"
  if in_layout '"id": "changes"'; then bad "obsolete Diff layout block"; fi
  if in_layout '"id": "files"' || [ -e "$APP_HOME/mods/herdr-files" ]; then bad "obsolete Files panel (layout block or herdr-files mod)"; fi
  local fav_ok=1
  for f in "$HERDR_DIR"/favicons/*; do [ -e "$f" ] || continue; cmp -s "$f" "$APP_HOME/mods/herdr-spaces/favicons/$(basename "$f")" || fav_ok=0; done
  [ "$fav_ok" = 1 ] && ok "favicons copied" || bad "favicons not copied to $APP_HOME/mods/herdr-spaces/favicons"
  [ -f "$APP_HOME/layouts/herdr.json" ] && ok "layout herdr file" || bad "layout herdr file"
  in_layout '"mod": "t3-limits"' && ok "layout herdr: t3-limits in sidebar" || bad "layout herdr: no t3-limits block"
  in_layout '"mod": "pr-flow"' && ok "layout herdr: pr-flow in side panel" || bad "layout herdr: no pr-flow block"
  in_layout '"mod": "browser-tabs"' && bad "layout herdr: an old Browser panel block is left (bin/install.sh drops it)" || ok "layout herdr: no Browser panel block (removed)"
  [ -e "$APP_HOME/mods/browser-tabs" ] && bad "mod browser-tabs left (removed; bin/install.sh deletes it)" || ok "no browser-tabs mod left"
  [ -e "$APP_HOME/mods/herdr-board" ] && bad "mod herdr-board left (the Board, removed; bin/install.sh deletes it)" || ok "no herdr-board mod left"
  in_layout '"mod": "herdr-notices"' && ok "layout herdr: Notifications list in sidebar" || bad "layout herdr: no herdr-notices block"
  in_layout '"mod": "mem-guard"' && ok "layout herdr: mem-guard (MOD MEMORY GUARD)" || bad "layout herdr: mem-guard block missing"
  in_layout '"toast": "quiet-toast"' && ok "layout herdr: no in-app toasts (quiet-toast)" || bad "layout herdr: toast is not quiet-toast"
  for node in jobs job-controller; do
    in_layout "\"id\": \"$node\"" && ok "layout herdr: $node" || bad "layout herdr: $node missing"
  done
  in_layout '"id": "graph"' && bad "layout herdr: old Git panel block" || ok "layout herdr: no Git panel"
  for node in review questions feedbacks; do  # PANEL VIEWS: the contained Review, Questions and Feedbacks
    in_layout "\"id\": \"$node\"" && ok "layout herdr: $node panel" || bad "layout herdr: $node panel missing"
  done
  in_layout '"mod": "herdr-chrome"' && ok "layout herdr: sidebar header herdr-chrome (resume-limited button)" || bad "layout herdr: sidebar header not herdr-chrome"
  in_layout '"mod": "herdr-tabs"' && ok "layout herdr: tab bar herdr-tabs" || bad "layout herdr: tab bar not herdr-tabs"
  in_layout '"mod": "herdr-spaces"' && ok "layout herdr: Spaces list herdr-spaces" || bad "layout herdr: Spaces list not herdr-spaces"
  bound cmd-w tab-namer.close-tab && ok "cmd-w -> tab-namer.close-tab" || bad "cmd-w not bound to tab-namer.close-tab"
  bound cmd-shift-w tab-namer.close-pane && ok "cmd-shift-w -> tab-namer.close-pane" || bad "cmd-shift-w not bound to tab-namer.close-pane"
  bound cmd-shift-n tab-namer.next-notice && ok "cmd-shift-n -> tab-namer.next-notice" || bad "cmd-shift-n not bound to tab-namer.next-notice"
  bound cmd-shift-g herdr-tabs.toggle-overseer && ok "cmd-shift-g -> herdr-tabs.toggle-overseer" \
    || { grep -q '"cmd-shift-g": "' "$APP_HOME/keys.json" 2>/dev/null && warn "cmd-shift-g holds another command of yours: no key opens the Overseer"; } || bad "cmd-shift-g not bound to herdr-tabs.toggle-overseer"
  # PANEL KEYS (keys-picker.md): the older tab-namer commands are not a binding of the user's own; --fix moves them.
  for panel in "e questions tab-namer.questions" "r review tab-namer.review" "f feedbacks tab-namer.(feedbacks|file-search)"; do
    read -r key item old <<<"cmd-shift-$panel"
    if grep -q "\"$key\": \"herdr-tabs.toggle-$item\"" "$APP_HOME/keys.json" 2>/dev/null; then ok "$key -> herdr-tabs.toggle-$item"
    elif grep "\"$key\": " "$APP_HOME/keys.json" 2>/dev/null | grep -qvE "\"$old\""; then warn "$key holds another command of yours: it does not open the $item panel"
    else bad "$key not bound to herdr-tabs.toggle-$item"; fi
  done
  bound cmd-1 herdr-tabs.tab-1 && bound cmd-9 herdr-tabs.tab-9 \
    && ok "cmd-1..9 -> strip" || bad "cmd-1..9 not bound to herdr-tabs.tab-1..9"
  bound cmd-b herdr-responsive.toggle-sidebar && ok "cmd-b -> herdr-responsive.toggle-sidebar" || bad "cmd-b not bound to herdr-responsive.toggle-sidebar"
  bound cmd-p mod.open:herdr-picker && ok "cmd-p -> herdr-picker" || bad "cmd-p not bound to herdr-picker"
  bound cmd-/ mod.open:herdr-help && ok "cmd-/ -> herdr-help" || bad "cmd-/ not bound to herdr-help"
  bound ctrl-tab tab-namer.last-tab && bound ctrl-shift-tab tab-namer.prev-tab \
    && ok "ctrl-tab / ctrl-shift-tab -> tab switcher" || bad "ctrl-tab / ctrl-shift-tab not bound to the tab switcher"

  if [ -n "$status" ]; then
    local layout errors
    read -r errors layout <<<"$(printf '%s' "$status" | python3 -c 'import json,sys; s = json.load(sys.stdin); print(len(s.get("errors") or []), s.get("layout",""))')"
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

  rows models.py sync-user --check
  rows models.py sync-agents --check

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
