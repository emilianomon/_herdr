#!/bin/bash
# Claude Code status line wrapper (_herdr). Set as `statusLine.command` in ~/.claude/settings.json by
# bin/install.sh, which keeps the command that was there before in
# ~/.config/herdr-app/data/agent-effort/next-statusline and this script runs it with the same input.
# It records the session's LIVE effort level (`effort.level`, follows /effort and /model) per Claude
# process in ~/.config/herdr-app/data/agent-effort/live/<claude pid>.json, for bin/agent-effort.py
# (effort badge on the Spaces list terminal rows).
DATA="$HOME/.config/herdr-app/data/agent-effort"
input=$(cat)

# The Claude process: the nearest ancestor whose command is `claude`.
p=$PPID
for _ in 1 2 3 4; do
  [ -z "$p" ] || [ "$p" -le 1 ] && break
  case "$(ps -o args= -p "$p" 2>/dev/null)" in claude|claude\ *|*/claude|*/claude\ *) break ;; esac
  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
done
if [ -n "$p" ] && [ "$p" -gt 1 ]; then
  mkdir -p "$DATA/live"
  printf '%s' "$input" | python3 -c '
import json, sys, time
d = json.load(sys.stdin)
json.dump({"session_id": d.get("session_id"), "cwd": d.get("cwd"), "transcript": d.get("transcript_path"),
           "model": (d.get("model") or {}).get("id"), "effort": (d.get("effort") or {}).get("level"),
           "at": time.time()}, sys.stdout)' > "$DATA/live/$p.json.tmp" 2>/dev/null && mv "$DATA/live/$p.json.tmp" "$DATA/live/$p.json"
fi

# The previous command, never this script again (by any path, e.g. a symlinked folder): a chain back
# to it recursed with no end (seen once: thousands of statusline.sh processes).
[ -n "$HERDR_STATUSLINE" ] && exit 0
next=$(cat "$DATA/next-statusline" 2>/dev/null)
first=${next%% *}
[ -n "$next" ] && [ "${first/#\~/$HOME}" -ef "$0" ] && next=""
[ -n "$next" ] && printf '%s' "$input" | HERDR_STATUSLINE=1 bash -c "$next"
exit 0
