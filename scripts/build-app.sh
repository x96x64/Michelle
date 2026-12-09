#!/bin/bash
# Builds build/Michelle.app (ad-hoc signed). Usage: scripts/build-app.sh [signing-identity]
# Environment: NODE_BIN overrides the node path recorded in the bundle.
# Does not copy anything outside the repository.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IDENTITY="${1:--}"
APP="$REPO/build/Michelle.app"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
[ -x "$NODE_BIN" ] || { echo "node not found; set NODE_BIN" >&2; exit 1; }

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$REPO/build/ModuleCache"
swiftc -O -module-cache-path "$REPO/build/ModuleCache" \
  -o "$APP/Contents/MacOS/Michelle" "$REPO/launcher/Sources/Michelle/main.swift"
cp "$REPO/launcher/Info.plist" "$APP/Contents/Info.plist"
cp -X "$REPO/launcher/Resources/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
cat > "$APP/Contents/Resources/launcher.json" <<JSON
{
  "nodePath": "$NODE_BIN",
  "serverEntry": "$REPO/dist/src/main.js"
}
JSON
codesign --force --sign "$IDENTITY" --identifier local.michelle "$APP"
codesign --verify --strict "$APP"
echo "Built $APP (signing identity: $IDENTITY)"
