#!/usr/bin/env bash
# Herdr app icon (Dock, Finder, Cmd+Tab): sets app-icon/herdr.png (1024 px, the Herdr goat
# recolored like favicons/herdr.png) as the custom Finder icon of Herdr.app. It does not touch the
# signed bundle contents (the icon goes in the bundle's "Icon\r" file). Herdr installs updates when
# it quits; that replaces the bundle and drops the icon: setup-check.sh --fix sets it again.
#   app-icon.sh            set it (no-op when already set), then refresh the Dock
#   app-icon.sh --force    set it again even when set
#   app-icon.sh --check    exit 0 when set, 1 when not
#   app-icon.sh --reset    remove it (back to Herdr's own icon)
set -euo pipefail
source "$(dirname "$0")/_lib.sh"
APP="$(herdr_app_bundle)"
PNG="$HERDR_DIR/app-icon/herdr.png"
STAMP="$APP/Icon"$'\r'
[ -n "$APP" ] && [ -d "$APP" ] || { echo "no Herdr.app found (set HERDR_APP_BUNDLE)"; exit 1; }
case "${1:-}" in
  --check) [ -f "$STAMP" ]; exit ;;
  --reset) osascript -l JavaScript -e "ObjC.import('AppKit'); \$.NSWorkspace.sharedWorkspace.setIconForFileOptions(\$(), '$APP', 0)" >/dev/null
           killall Dock 2>/dev/null || true; echo "app icon reset"; exit ;;
esac
if [ -f "$STAMP" ] && [ "${1:-}" != "--force" ]; then echo "app icon already set"; exit 0; fi
ok=$(osascript -l JavaScript -e "ObjC.import('AppKit'); \$.NSWorkspace.sharedWorkspace.setIconForFileOptions(\$.NSImage.alloc.initWithContentsOfFile('$PNG'), '$APP', 0)")
[ "$ok" = "true" ] || { echo "app icon not set ($ok)"; exit 1; }
touch "$APP"; killall Dock 2>/dev/null || true
echo "app icon set on $APP"
