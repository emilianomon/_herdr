#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/_lib.sh"
APP_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
DIR="$APP_HOME/data/herdr-notify"
SWIFT="$HERDR_DIR/bin/notify-icon.swift"
CROWN="$HERDR_DIR/herdr-mods/crown.svg"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
REV=3
NOTIFIERS=(
  "Herdr Notify.app|dev.herdr.alert.r$REV.agent"
  "Herdr Notify Orchestrator.app|dev.herdr.alert.r$REV.orc"
)

src_app() {
  local bin
  bin=$(command -v terminal-notifier 2>/dev/null) || return 1
  sed -n 's|^exec "\(.*\.app\)/Contents/MacOS/terminal-notifier".*|\1|p' "$bin" | head -1
}

herdr_icns() {
  local app icon
  app=$(herdr_app_bundle)
  [ -n "$app" ] || return 1
  icon=$(defaults read "$app/Contents/Info" CFBundleIconFile 2>/dev/null) || return 1
  icon="$app/Contents/Resources/${icon%.icns}.icns"
  [ -f "$icon" ] && echo "$icon"
}

hash16() { shasum -a 256 "$1" | cut -c1-16; }

crowned() { [[ $1 == *Orchestrator* ]]; }

stamp() {
  local extra=-
  crowned "$2" && extra="$(hash16 "$CROWN")$(hash16 "$SWIFT")"
  printf '%s %s %s %s %s\n' "$1" "$2" "$(hash16 "$ICNS")" "$extra" "$(hash16 "$0")"
}

current() {
  local file="$DIR/$2/Contents/Resources/herdr-notify.stamp"
  [ -x "$DIR/$2/Contents/MacOS/terminal-notifier" ] && [ -f "$file" ] && [ "$(cat "$file")" = "$(stamp "$SRC" "$1")" ]
}

build() {
  local entry=$1 name id tmp app iconset pl
  IFS='|' read -r name id <<< "$entry"
  tmp=$(mktemp -d "$TMP/build.XXXX")
  app="$tmp/$name"
  cp -R "$SRC" "$app"
  rm -f "$app/Contents/Resources/"*.icns
  if crowned "$name"; then
    swift "$SWIFT" "$ICNS" "$CROWN" "$tmp/icon.png" 2>/dev/null || { echo "notify-icon.swift failed (needs Xcode Command Line Tools)"; exit 1; }
    iconset="$tmp/herdr.iconset"
    mkdir "$iconset"
    for s in 16 32 128 256 512; do
      sips -z $s $s "$tmp/icon.png" --out "$iconset/icon_${s}x${s}.png" >/dev/null
      sips -z $((s * 2)) $((s * 2)) "$tmp/icon.png" --out "$iconset/icon_${s}x${s}@2x.png" >/dev/null
    done
    iconutil -c icns "$iconset" -o "$app/Contents/Resources/Herdr.icns"
  else
    cp "$ICNS" "$app/Contents/Resources/Herdr.icns"
  fi
  pl="$app/Contents/Info.plist"
  plutil -replace CFBundleIdentifier -string "$id" "$pl"
  plutil -replace CFBundleName -string "Herdr" "$pl"
  plutil -replace CFBundleDisplayName -string "Herdr" "$pl"
  plutil -replace CFBundleIconFile -string "Herdr" "$pl"
  stamp "$SRC" "$entry" > "$app/Contents/Resources/herdr-notify.stamp"
  codesign --force --deep --sign - "$app" >/dev/null 2>&1
  xattr -dr com.apple.quarantine "$app" 2>/dev/null || true
  [ -d "$DIR/$name" ] && { "$LSREGISTER" -u "$DIR/$name" >/dev/null 2>&1 || true; }
  rm -rf "${DIR:?}/$name"
  mv "$app" "$DIR/$name"
  "$LSREGISTER" -f "$DIR/$name" >/dev/null 2>&1 || true
  echo "$name installed"
}

ICNS=$(herdr_icns || true)
[ -n "$ICNS" ] || { echo "Herdr.app icon not found"; exit 1; }

if [ "${1:-}" = "--check" ]; then
  SRC=$(src_app || true)
  [ -n "$SRC" ] || { echo "terminal-notifier missing"; exit 1; }
  for entry in "${NOTIFIERS[@]}"; do
    current "$entry" "${entry%%|*}" || { echo "${entry%%|*} missing or out of date"; exit 1; }
  done
  exit 0
fi

if ! command -v terminal-notifier >/dev/null 2>&1; then
  command -v brew >/dev/null 2>&1 || { echo "terminal-notifier missing and no brew"; exit 1; }
  brew install terminal-notifier >/dev/null
fi
SRC=$(src_app)
[ -d "$SRC" ] || { echo "terminal-notifier.app not found"; exit 1; }
mkdir -p "$DIR"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
for entry in "${NOTIFIERS[@]}"; do
  if [ "${1:-}" != "--force" ] && current "$entry" "${entry%%|*}"; then
    echo "${entry%%|*} up to date"
  else
    build "$entry"
  fi
done
for old in "$DIR"/*.app; do
  [ -d "$old" ] || continue
  name=$(basename "$old") found=
  for entry in "${NOTIFIERS[@]}"; do [ "${entry%%|*}" = "$name" ] && found=1; done
  [ -n "$found" ] && continue
  "$LSREGISTER" -u "$old" >/dev/null 2>&1 || true
  rm -rf "$old"
  echo "$name removed"
done
