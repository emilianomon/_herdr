# Shared helpers for the Herdr mod scripts. Source it; do not run it.

HERDR_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# INTEGRATION CONTRACT (bin/integration.py): HERDR_STATE (runtime state), ORCHESTRATOR_DIR (the Settings Orchestrator
# folder; empty: none set).
eval "$(python3 "$HERDR_DIR/bin/integration.py" shell)"
HC="${HC:-$(command -v hc || echo "$HOME/.local/bin/hc")}"
# HERDR_APP = bin/shim/herdr-app: a space / tab / pane these scripts open never takes the user's focus
# (bin/focus-guard.py). HERDR_APP_REAL = Herdr's own herdr-app (exported: the shim and focus-guard.py use it).
if [ -z "${HERDR_APP_REAL:-}" ]; then
  HERDR_APP_REAL="$HOME/.local/bin/herdr-app"
  [ -x "$HERDR_APP_REAL" ] || HERDR_APP_REAL="$(PATH="${PATH//$HERDR_DIR\/bin\/shim:/}" command -v herdr-app || echo herdr-app)"
fi
export HERDR_APP_REAL
HERDR_APP="${HERDR_APP:-$HERDR_DIR/bin/shim/herdr-app}"

die() { echo "error: $*" >&2; exit 1; }

put() {
  local dir="${*: -1}" f
  for f in "${@:1:$#-1}"; do
    cmp -s "$f" "$dir/${f##*/}" || cp "$f" "$dir/" || return
  done
}

# Print the Herdr.app bundle path: $HERDR_APP_BUNDLE, else the app Spotlight finds by its bundle id; nothing when none.
herdr_app_bundle() {
  if [ -n "${HERDR_APP_BUNDLE:-}" ]; then echo "$HERDR_APP_BUNDLE"; return; fi
  mdfind "kMDItemCFBundleIdentifier == 'dev.herdr.app'" 2>/dev/null | grep '\.app$' | head -1
}

# A Claude session's env must not reach hc: a new hc holder takes the env of the call that starts it, and every
# terminal it makes later inherits it (claude there saves no transcript; see bin/env-guard.zsh). HC_* stays.
unset CLAUDECODE CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_SESSION_ID CLAUDE_CODE_SESSION_ATTENDED \
  CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_EXECPATH \
  CLAUDE_CODE_SSE_PORT CLAUDE_PID CLAUDE_EFFORT AI_AGENT
[ "${GIT_EDITOR:-}" = true ] && unset GIT_EDITOR
[ "${COREPACK_ENABLE_AUTO_PIN:-}" = 0 ] && unset COREPACK_ENABLE_AUTO_PIN

# Print the id of the space with this exact name, or nothing.
space_id() {
  "$HERDR_APP" ls 2>/dev/null | python3 -c '
import json, sys
name = sys.argv[1]
for s in json.load(sys.stdin).get("spaces", []):
    if s.get("name") == name:
        print(s["id"]); break
' "$1"
}

# Print the id of the tab with this exact name inside space id $1, or nothing.
tab_id() {
  "$HERDR_APP" ls 2>/dev/null | python3 -c '
import json, sys
sid, name = sys.argv[1], sys.argv[2]
for s in json.load(sys.stdin).get("spaces", []):
    if s["id"] == sid:
        for t in s.get("tabs", []):
            if t.get("name") == name:
                print(t["id"]); break
' "$1" "$2"
}

# Print the id of the tab that shows terminal $1 (address like t7), or nothing.
tab_of_terminal() {
  "$HERDR_APP" ls 2>/dev/null | python3 -c '
import json, sys
addr = sys.argv[1]
for s in json.load(sys.stdin).get("spaces", []):
    for t in s.get("tabs", []):
        if any(x.get("terminal") == addr for x in t.get("terminals", [])):
            print(t["id"]); sys.exit()
' "$1"
}

# Herdr space and tab names are always lowercase.
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# Name of the throwaway shell tab a new space opens with (closed once a real tab exists).
PLACEHOLDER_TAB="_new"

# Make sure a space named $1 exists (folder $2); print its id.
# A new space opens with one shell tab named $PLACEHOLDER_TAB; drop it with drop_placeholder_tab.
ensure_space() {
  local id; id="$(space_id "$1")"
  if [ -z "$id" ]; then
    "$HERDR_APP" do space.new --name "$1" --folder "$2" --tab "$PLACEHOLDER_TAB" >/dev/null || die "could not create space $1"
    for _ in 1 2 3 4 5 6 7 8 9 10; do id="$(space_id "$1")"; [ -n "$id" ] && break; sleep 0.3; done
  fi
  [ -n "$id" ] || die "space $1 not found after creating it"
  echo "$id"
}

# ARRANGE LOCK: scripts that start terminals in parallel (bin/session.py restore and the Orchestrator's own scripts that
# source this file) change the window one at a time: new space or tab, hc run into a tab, place, move, rename or close
# a tab. Waits (ready text, URLs, placeholder shells) stay outside it. A mkdir lock with the owner's pid, shared
# with ArrangeLock in bin/session.py; taken over when that pid is gone, after 5 min, or after 1 min without a pid;
# after 2 min of waiting the script goes on without it. Nested calls in one script count depth. Call it at the
# top level of a script, never inside $(...). Placeholder tabs dropped while it is held wait for the release.
ARRANGE_LOCK="$HERDR_STATE/.session/arrange.lock"
ARRANGE_DEPTH=0 ARRANGE_OWNED="" ARRANGE_DROPS=""
arrange_stale() {
  local owner; owner="$(cat "$ARRANGE_LOCK/pid" 2>/dev/null || true)"
  if [ -z "$owner" ]; then [ -n "$(find "$ARRANGE_LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; return; fi
  ! kill -0 "$owner" 2>/dev/null || [ -n "$(find "$ARRANGE_LOCK" -maxdepth 0 -mmin +5 2>/dev/null)" ]
}
arrange_lock() {
  ARRANGE_DEPTH=$((ARRANGE_DEPTH + 1))
  [ "$ARRANGE_DEPTH" -eq 1 ] || return 0
  mkdir -p "$HERDR_STATE/.session"
  local end=$((SECONDS + 120))
  until mkdir "$ARRANGE_LOCK" 2>/dev/null; do
    if [ -d "$ARRANGE_LOCK" ] && arrange_stale; then rm -rf "$ARRANGE_LOCK"; continue; fi
    if [ "$SECONDS" -ge "$end" ]; then
      echo "⚠️ arrange lock $ARRANGE_LOCK held for 2 min (pid $(cat "$ARRANGE_LOCK/pid" 2>/dev/null || echo ?)): going on without it" >&2
      return 0
    fi
    sleep 0.2
  done
  echo "$$" > "$ARRANGE_LOCK/pid"
  ARRANGE_OWNED=1
  [ -n "$(trap -p EXIT)" ] || trap arrange_release EXIT  # a script's own EXIT trap stays; a dead pid frees the lock
}
arrange_unlock() {
  [ "$ARRANGE_DEPTH" -gt 0 ] || return 0
  ARRANGE_DEPTH=$((ARRANGE_DEPTH - 1))
  [ "$ARRANGE_DEPTH" -eq 0 ] || return 0
  [ -z "$ARRANGE_OWNED" ] || rm -rf "$ARRANGE_LOCK"
  ARRANGE_OWNED=""
  local d="$ARRANGE_DROPS" s; ARRANGE_DROPS=""
  for s in $d; do drop_placeholder_tab "$s"; done
}
arrange_release() { [ -z "$ARRANGE_OWNED" ] || rm -rf "$ARRANGE_LOCK"; ARRANGE_OWNED="" ARRANGE_DEPTH=0; }

# Close the placeholder shell tab of space id $1, when it holds only unnamed shells and another tab exists.
# Its shell may be running a shell start hook (~/.zshrc) in the space folder; a hard close kills it mid-run
# and can leave the files it writes half done. So each shell gets ` exit` (run at its prompt, after the hook); the tab
# closes once they end, and stays when a shell is still live after about 60 s. Under the ARRANGE LOCK it only
# notes the space: arrange_unlock drops it, so the wait never holds the lock.
drop_placeholder_tab() {
  local ptid terms t alive=""
  if [ "$ARRANGE_DEPTH" -gt 0 ]; then
    case " $ARRANGE_DROPS " in *" $1 "*) ;; *) ARRANGE_DROPS="$ARRANGE_DROPS $1" ;; esac
    return 0
  fi
  read -r ptid terms <<< "$("$HERDR_APP" ls 2>/dev/null | python3 -c '
import json, sys
sid, ph = sys.argv[1], sys.argv[2]
for s in json.load(sys.stdin).get("spaces", []):
    if s["id"] != sid or len(s.get("tabs", [])) < 2: continue
    for t in s["tabs"]:
        ts = t.get("terminals", [])
        if t.get("name") == ph and all(not x.get("name") and not x.get("app") for x in ts):
            print(t["id"], " ".join(x["terminal"] for x in ts if x.get("terminal"))); break
' "$1" "$PLACEHOLDER_TAB")"
  [ -n "$ptid" ] || return 0
  for t in $terms; do "$HC" keys "$t" space e x i t enter >/dev/null 2>&1 || true; done
  for t in $terms; do
    for _ in $(seq 200); do
      [ -n "$(live_terminal "$t")" ] || continue 2
      sleep 0.3
    done
    alive=1
  done
  [ -z "$alive" ] || return 0
  arrange_lock
  [ "$(tab_id "$1" "$PLACEHOLDER_TAB")" = "$ptid" ] && "$HERDR_APP" do tab.close --id "$ptid" --confirmed true >/dev/null || true
  arrange_unlock
}

# After `hc run` with only a herdr.space label (Herdr made a new tab for terminal $1 in space id $2):
# name that tab $3 and drop the space's placeholder shell tab.
place_new_terminal() {
  local addr="$1" sid="$2" tab="$3" tid=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do tid="$(tab_of_terminal "$addr")"; [ -n "$tid" ] && break; sleep 0.3; done
  [ -n "$tid" ] && "$HERDR_APP" do tab.rename --id "$tid" --name "$tab" >/dev/null
  drop_placeholder_tab "$sid"
}

# Show terminal $1 (address) alone in a tab named $2 of its space: an app's own tab.
# Alone in its tab already: only the name. Else it moves to a new tab (it keeps running) and the user's focus
# goes back, unless the user went somewhere else meanwhile (bin/focus-guard.py restore --if-tab).
own_tab() {
  local addr="$1" tab="$2" info tid alone anchor name new="" focus_before
  info="$("$HERDR_APP" ls 2>/dev/null | python3 -c '
import json, sys
addr = sys.argv[1]
for s in json.load(sys.stdin).get("spaces", []):
    for t in s.get("tabs", []):
        ts = [x.get("terminal") for x in t.get("terminals", [])]
        if addr in ts:
            others = [x for x in ts if x != addr]
            print(t["id"], "alone" if not others else "shared", others[0] if others else "-", t.get("name") or "")
            sys.exit()
' "$addr")"
  [ -n "$info" ] || return 1
  read -r tid alone anchor name <<< "$info"
  if [ "$alone" = alone ]; then
    [ "$name" = "$tab" ] || "$HERDR_APP" do tab.rename --id "$tid" --name "$tab" >/dev/null
    return 0
  fi
  focus_before="$(python3 "$HERDR_DIR/bin/focus-guard.py" save "$HERDR_APP_REAL")"
  new="$(move_to_own_tab "$addr" "$anchor" "$tab")" || true
  python3 "$HERDR_DIR/bin/focus-guard.py" restore "$HERDR_APP_REAL" "$focus_before" --if-tab "$tid,${new:-$tid}" || true
  [ -n "$new" ]
}

# Move running terminal $1 (address) to a new tab named $3 next to terminal $2 (the anchor, in the target space):
# park it, focus the anchor, keep it as a tab. It keeps running. Prints the new tab id; fails when no new tab
# showed (the terminal is then shown again where Herdr puts it, never left parked). Moves the focus: callers
# save and restore it (bin/focus-guard.py). Used by own_tab.
move_to_own_tab() {
  local addr="$1" anchor="$2" tab="$3" tid new=""
  tid="$(tab_of_terminal "$addr")"
  "$HERDR_APP_REAL" do terminal.park --terminal "$addr" >/dev/null
  "$HERDR_APP_REAL" do pane.focus --terminal "$anchor" >/dev/null
  "$HERDR_APP_REAL" do terminal.keep --terminal "$addr" --place tab >/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do new="$(tab_of_terminal "$addr")"; [ -n "$new" ] && [ "$new" != "$tid" ] && break; new=""; sleep 0.3; done
  if [ -n "$new" ]; then "$HERDR_APP" do tab.rename --id "$new" --name "$tab" >/dev/null; echo "$new"; return 0; fi
  [ -n "$(tab_of_terminal "$addr")" ] || "$HERDR_APP_REAL" do terminal.keep --terminal "$addr" >/dev/null || true  # never left parked
  return 1
}

# Is a live terminal with this hc name running? Prints its address.
live_terminal() {
  "$HC" get "$1" --json 2>/dev/null | python3 -c '
import json, sys
try: d = json.load(sys.stdin)
except Exception: sys.exit()
t = d.get("terminal", d)
if t.get("state") == "live": print(t.get("address", ""))
'
}

# Pull the terminal address out of an `hc run --json` result.
address_from_run() {
  python3 -c '
import json, sys
d = json.load(sys.stdin)
def find(o):
    if isinstance(o, dict):
        if isinstance(o.get("address"), str): return o["address"]
        for v in o.values():
            r = find(v)
            if r: return r
    elif isinstance(o, list):
        for v in o:
            r = find(v)
            if r: return r
print(find(d) or "")
'
}
