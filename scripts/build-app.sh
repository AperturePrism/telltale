#!/usr/bin/env bash
# Build DeviceMonitor.app from the SwiftPM executable.
#
#   ./scripts/build-app.sh            release build, signed (ad-hoc)
#   ./scripts/build-app.sh --debug    faster build for iteration
#
# Output: dist/DeviceMonitor.app
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLIENT="$ROOT/client-mac"
DIST="$ROOT/dist"
CONFIG="release"
[[ "${1:-}" == "--debug" ]] && CONFIG="debug"

# SwiftUI macros live in the full Xcode toolchain; CLT alone cannot build this.
export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"

echo "==> building ($CONFIG)"
cd "$CLIENT"
xcrun swift build -c "$CONFIG" --product DeviceMonitor

BIN="$(xcrun swift build -c "$CONFIG" --show-bin-path)/DeviceMonitor"
[[ -x "$BIN" ]] || { echo "binary not found at $BIN" >&2; exit 1; }

APP="$DIST/DeviceMonitor.app"
echo "==> assembling $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/DeviceMonitor"

# MediaRemote bridge. Built from docs/upstream source (BSD-3-Clause) rather than
# extracted from another app's bundle; see Resources/MediaRemoteAdapter/LICENSE.
ADAPTER_SRC="$CLIENT/Resources/MediaRemoteAdapter"
if [[ -d "$ADAPTER_SRC" ]]; then
  mkdir -p "$APP/Contents/Resources/MediaRemoteAdapter"
  cp "$ADAPTER_SRC"/* "$APP/Contents/Resources/MediaRemoteAdapter/"
  echo "    bundled MediaRemoteAdapter"
fi

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>DeviceMonitor</string>
  <key>CFBundleDisplayName</key><string>设备状态</string>
  <key>CFBundleIdentifier</key><string>dev.telltale.mac</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>DeviceMonitor</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSHumanReadableCopyright</key><string>Ed25519-signed presence client</string>
  <key>NSAppleEventsUsageDescription</key>
  <string>读取当前浏览器标签页的域名和终端正在运行的进程名，用于在状态页显示你在做什么。</string>
  <key>NSAccessibilityUsageDescription</key>
  <string>读取终端窗口标题，用于判断正在运行什么程序。</string>
</dict>
</plist>
PLIST

# Signing identity.
#
# This project uses its *own* self-signed certificate, created by
# scripts/make-signing-cert.sh. Do not silently borrow some other app's
# identity: a code signature is an assertion about authorship, and using
# another tool's certificate misrepresents who built the binary.
#
# A stable identity also matters technically: TCC binds Automation and
# Accessibility grants to the signature, so an ad-hoc signature (which changes
# every build) would re-prompt for browser/terminal access on each rebuild.
CERT_NAME="${DEVMON_CERT_NAME:-DeviceMonitor Local Signing}"
IDENTITY="${DEVMON_SIGN_IDENTITY:-}"

if [[ -z "$IDENTITY" ]] && security find-identity -v -p codesigning 2>/dev/null | grep -qF "$CERT_NAME"; then
  IDENTITY="$CERT_NAME"
fi

if [[ -n "$IDENTITY" ]]; then
  echo "==> signing as: $IDENTITY"
  codesign --force --deep --sign "$IDENTITY" --identifier dev.telltale.mac "$APP"
else
  echo
  echo "!! No signing certificate found — falling back to ad-hoc."
  echo "!! Ad-hoc signatures change on every build, so macOS will ask for"
  echo "!! Automation permission again each time you rebuild."
  echo "!!   ./scripts/make-signing-cert.sh      # one-time, then rebuild"
  echo
  codesign --force --deep --sign - --identifier dev.telltale.mac "$APP"
fi
codesign -dv "$APP" 2>&1 | sed 's/^/    /'

echo
echo "built: $APP"
echo "run:   open \"$APP\""
