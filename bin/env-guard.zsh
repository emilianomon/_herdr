# _herdr env guard. Sourced by ~/.zshenv (bin/install.sh adds the line) and by bin/herdr-claude / herdr-codex.
#
# Problem: Claude Code gives the commands it runs its session env (CLAUDECODE,
# CLAUDE_CODE_CHILD_SESSION=1, CLAUDE_CODE_SESSION_ID, CLAUDE_PID, CLAUDE_EFFORT, GIT_EDITOR=true, ...).
# When an hc holder (the process that owns Herdr's terminals) is started from inside a Claude session, e.g.
# `hc update` or the first `hc run` after a core restart, every terminal it makes later inherits that env.
# A `claude` started there runs as a "child session": it saves NO transcript, so it can never be resumed,
# and it takes the dead session's effort; `git commit` without -m stops silently (GIT_EDITOR=true).
#
# Fix: drop that env in every zsh whose CLAUDE_PID is not one of its ancestors (a Claude's own Bash tool
# keeps it: there the Claude is the parent). `_herdr_env_guard force` drops it always (agent launchers).
_herdr_env_guard() {
  emulate -L zsh
  [[ -n ${CLAUDE_PID-} || ${1-} == force ]] || return 0
  if [[ ${1-} != force ]]; then
    [[ $PPID == $CLAUDE_PID ]] && return 0
    local p=$PPID i
    for i in 1 2 3 4 5 6 7 8; do
      p=${$(ps -o ppid= -p $p 2>/dev/null)// /}
      [[ -z $p || $p -le 1 ]] && break
      [[ $p == $CLAUDE_PID ]] && return 0
    done
  fi
  unset CLAUDECODE CLAUDE_CODE_CHILD_SESSION CLAUDE_CODE_SESSION_ID CLAUDE_CODE_SESSION_ATTENDED \
    CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_EXECPATH \
    CLAUDE_CODE_SSE_PORT CLAUDE_PID CLAUDE_EFFORT AI_AGENT HC_BUNDLE_ONLY HC_INSTALL_DIR HC_VERSION
  [[ ${GIT_EDITOR-} == true ]] && unset GIT_EDITOR
  [[ ${COREPACK_ENABLE_AUTO_PIN-} == 0 ]] && unset COREPACK_ENABLE_AUTO_PIN
  return 0
}
_herdr_env_guard
