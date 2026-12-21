#!/usr/bin/env bash
# Bring the Herdr session back from <HERDR_STATE>/.session/latest.json. See bin/session.py.
#   restore.sh [--dry-run] [--from <file>] [--only "<space>"] [--no-apps | --apps-only] [--no-chrome]
#   --no-apps (spaces, agents, shells, Chrome) and --apps-only (apps: the provider's `restore-apps`): two halves that may run at once
#   restore.sh --auto   app start (tab-namer): only when latest.json marks agents or apps lost; log .session/restore-auto.log
# Apps in the order the Orchestrator provider gives (`restore-apps`; none without one), then every space / tab in its saved order with its
# agents resumed (same session, last permission mode), shells, pinned tabs, debug Chrome tabs, the focused tab.
# Skips what is already running. Check afterwards: python3 bin/session.py diff
exec python3 "$(dirname "$0")/session.py" restore "$@"
