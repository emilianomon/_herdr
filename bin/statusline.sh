#!/bin/bash
# Claude Code status line wrapper (_herdr). Set as `statusLine.command` in ~/.claude/settings.json by
# bin/install.sh, which keeps the command that was there before in
# ~/.config/herdr-app/data/agent-effort/next-statusline and this script runs it with the same input.
# It records the session's LIVE effort level (`effort.level`, follows /effort and /model) per Claude
# process in ~/.config/herdr-app/data/agent-effort/live/<claude pid>.json, for bin/agent-effort.py
# (effort badge on the Spaces list terminal rows). Claude runs this very often, so Python writes the record
# only when it changed; else the record just gets a new file time, which its readers use as the time of the last
# refresh (bin/agent-effort.py, bin/session.py).
DATA="$HOME/.config/herdr-app/data/agent-effort"
input=$(cat)

# The Claude process: the nearest ancestor whose command is `claude`, and its start time.
p=$PPID started=""
for _ in 1 2 3 4; do
  [ -z "$p" ] || [ "$p" -le 1 ] && break
  read -r parent day month date time year args <<< "$(LC_ALL=C ps -o ppid= -o lstart= -o args= -p "$p" 2>/dev/null)"
  case "$args" in claude|claude\ *|*/claude|*/claude\ *) started="$day $month $date $time $year"; break ;; esac
  p=$parent
done

# The value of the first `"key":"value"` of the input. It fails for a value with an escape or a missing one.
field() { [[ $input =~ $1\"([^\"\\]+)\" ]] && value=${BASH_REMATCH[1]}; }

# Whether record $1 holds this input and this process already: the text the Python below writes, key by key in its
# order. Anything not read plainly here counts as changed.
recorded() {
  local known
  [ -n "$started" ] && [ -f "$1" ] || return 1
  field '"session_id":' && known="{\"session_id\": \"$value\"" || return 1
  field '"cwd":' && known="$known, \"cwd\": \"$value\"" || return 1
  field '"transcript_path":' && known="$known, \"transcript\": \"$value\"" || return 1
  field '"model":\{"id":' && known="$known, \"model\": \"$value\"" || return 1
  field '"effort":\{"level":' && known="$known, \"effort\": \"$value\"" || return 1
  [ "$(<"$1")" = "$known, \"started\": \"$started\"}" ]
}

if [ -n "$p" ] && [ "$p" -gt 1 ]; then
  live="$DATA/live/$p.json"
  if recorded "$live"; then
    touch -c "$live"
  else
    mkdir -p "$DATA/live"
    printf '%s' "$input" | python3 -c '
import json, sys
d = json.load(sys.stdin)
json.dump({"session_id": d.get("session_id"), "cwd": d.get("cwd"), "transcript": d.get("transcript_path"),
           "model": (d.get("model") or {}).get("id"), "effort": (d.get("effort") or {}).get("level"),
           "started": sys.argv[1]}, sys.stdout)' "$started" > "$live.tmp" 2>/dev/null && mv "$live.tmp" "$live"
  fi
fi

# The previous command, never this script again (by any path, e.g. a symlinked folder): a chain back
# to it recursed with no end (seen once: thousands of statusline.sh processes).
[ -n "$HERDR_STATUSLINE" ] && exit 0
next=$(cat "$DATA/next-statusline" 2>/dev/null)
first=${next%% *}
[ -n "$next" ] && [ "${first/#\~/$HOME}" -ef "$0" ] && next=""
[ -n "$next" ] && printf '%s' "$input" | HERDR_STATUSLINE=1 bash -c "$next"
exit 0
