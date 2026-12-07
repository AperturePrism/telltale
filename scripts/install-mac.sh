#!/usr/bin/env bash
# Install DeviceMonitor for the current user: copy the .app to ~/Applications
# and launch it. Login-at-startup is a switch *in the app* (SMAppService),
# which is the only reliable mechanism on macOS 13+.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_SRC="$ROOT/dist/DeviceMonitor.app"
APP_DST="$HOME/Applications/DeviceMonitor.app"

[[ -d "$APP_SRC" ]] || { echo "run ./scripts/build-app.sh first" >&2; exit 1; }

echo "==> stopping any running copy"
# Poll rather than sleep a fixed second: a copy over a live binary silently
# produces a stale install, which then looks like "my change did nothing".
for _ in $(seq 1 20); do
  pgrep -f "DeviceMonitor.app/Contents/MacOS/DeviceMonitor" >/dev/null || break
  pkill -f "DeviceMonitor.app/Contents/MacOS/DeviceMonitor" 2>/dev/null || true
  sleep 0.25
done
pkill -9 -f "DeviceMonitor.app/Contents/MacOS/DeviceMonitor" 2>/dev/null || true
sleep 0.5

echo "==> installing to $APP_DST"
mkdir -p "$HOME/Applications"
rm -rf "$APP_DST"
cp -R "$APP_SRC" "$APP_DST"
xattr -dr com.apple.quarantine "$APP_DST" 2>/dev/null || true

# Verify the copy actually landed. A partial copy or a locked destination would
# otherwise leave the previous binary in place and quietly run old code.
echo "==> verifying"
if ! cmp -s "$APP_SRC/Contents/MacOS/DeviceMonitor" "$APP_DST/Contents/MacOS/DeviceMonitor"; then
  echo "!! copy mismatch — installed binary differs from the freshly built one" >&2
  echo "   src: $(shasum -a 256 "$APP_SRC/Contents/MacOS/DeviceMonitor" | cut -c1-16)" >&2
  echo "   dst: $(shasum -a 256 "$APP_DST/Contents/MacOS/DeviceMonitor" | cut -c1-16)" >&2
  exit 1
fi
if ! codesign --verify --deep --strict "$APP_DST" 2>/dev/null; then
  echo "!! signature invalid after install" >&2
  exit 1
fi
echo "    ok — $(shasum -a 256 "$APP_DST/Contents/MacOS/DeviceMonitor" | cut -c1-16)…"

echo "==> launching"
open "$APP_DST"

# Confirm the launched process is the binary we just installed.
for _ in $(seq 1 20); do
  pid="$(pgrep -f "DeviceMonitor.app/Contents/MacOS/DeviceMonitor" | head -1 || true)"
  [[ -n "$pid" ]] && break
  sleep 0.25
done
echo "    running as pid ${pid:-<none>}"

cat <<'NOTE'

Installed. Look for the icon in the menu bar (top-right).

  • Click it to open the popover: pairing, live state, manual status, quit
  • "登录时启动" in the popover registers the login item via SMAppService
  • The Ed25519 signing key lives at
      ~/Library/Application Support/dev.telltale.mac/device-key  (0600)
    It is not in the Keychain, so there is no password prompt on launch.

Verify registration:
  sfltool dumpbtm | grep -A2 dev.telltale.mac

Uninstall:
  pkill -f "DeviceMonitor.app/Contents/MacOS/DeviceMonitor"
  rm -rf ~/Applications/DeviceMonitor.app
  rm -rf ~/Library/Application\ Support/dev.telltale.mac
  defaults delete dev.telltale.mac 2>/dev/null
NOTE
