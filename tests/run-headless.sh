#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
tmp=$(mktemp -d -t apptray-test.XXXXXX)
echo "Diagnostics in $tmp"
uuid=apptray@apptray
ext="$tmp/data/gnome-shell/extensions/$uuid"
mkdir -p "$ext" "$tmp/runtime"
cp -r dist/. "$ext/"
mkdir -p "$tmp/data/applications"
printf "[Desktop Entry]\nType=Application\nName=1Password\nExec=true\nIcon=folder\n" >"$tmp/data/applications/com.onepassword.OnePassword.desktop"
printf "[Desktop Entry]\nType=Application\nName=Backup\nExec=gjs -m $tmp/window.js\nIcon=folder\n" >"$tmp/data/applications/org.example.Backup.desktop"
cp tests/window.js "$tmp/"
cp tests/integration.js "$ext/"
echo "import './integration.js';" >>"$ext/extension.js"

# Start the bus after isolating XDG paths, so dconf also uses private settings.
env -u WAYLAND_DISPLAY -u DISPLAY -u DBUS_SESSION_BUS_ADDRESS \
  XDG_RUNTIME_DIR="$tmp/runtime" XDG_CONFIG_HOME="$tmp/config" XDG_DATA_HOME="$tmp/data" \
  LC_ALL=C.UTF-8 LANGUAGE=C XDG_CACHE_HOME="$tmp/cache" APPTRAY_TMP="$tmp" \
  timeout 100 dbus-run-session bash -eu -c '
    gsettings set org.gnome.shell enabled-extensions "[\"apptray@apptray\"]"
    gsettings set org.gnome.shell welcome-dialog-last-shown-version 999
    gsettings set org.gnome.desktop.interface color-scheme "${APPTRAY_COLOR_SCHEME:-prefer-dark}"
    dbus-update-activation-environment WAYLAND_DISPLAY=apptray-test
    gnome-shell --headless --wayland --no-x11 --virtual-monitor 1280x800 --wayland-display=apptray-test &
    pid=$!
    trap "kill $pid 2>/dev/null || true; wait $pid || true" EXIT
    for i in {1..90}; do
      grep -qE "APPTRAY DONE|JS ERROR|GNOME Shell-CRITICAL" "$APPTRAY_TMP/log" && break
      kill -0 "$pid" || break
      sleep 1
    done
  ' >"$tmp/log" 2>&1 || { tail -80 "$tmp/log"; exit 1; }
if grep -E 'JS ERROR|JS WARNING|GNOME Shell-CRITICAL|Gjs-CRITICAL|St-CRITICAL|Clutter-CRITICAL' "$tmp/log" ||
    ! grep 'APPTRAY DONE' "$tmp/log"; then
  tail -45 "$tmp/log"
  exit 1
fi
