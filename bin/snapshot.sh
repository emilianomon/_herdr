#!/usr/bin/env bash
# Save the Herdr session to <HERDR_STATE>/.session/latest.json (spaces, tabs, agents + sessions, app terminals, shells,
# hidden helper terminals). See bin/session.py.
#   snapshot.sh [--reason auto|shutdown|manual] [--print] [--starting]
# The tab-namer mod runs it at app start (--starting: once the window is ready) and every 30 s
# (--reason auto); a caller that closes everything runs it first (--reason shutdown).
exec python3 "$(dirname "$0")/session.py" snapshot "$@"
