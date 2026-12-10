#!/bin/bash
# Builds build/release/Michelle-<version>.pkg: a universal, ad-hoc signed Michelle.app with the server embedded.
# Usage: scripts/build-pkg.sh
# The package is neither Developer-ID-signed nor notarized, and it contains nothing specific to this machine:
# no node path, no repository path, no self-signed certificate. All work happens under build/.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD="$REPO/build"
VERSION="$(node -p "require('$REPO/package.json').version")"
MIN_OS="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$REPO/launcher/Info.plist")"
ROOT="$BUILD/pkg/root"
APP="$ROOT/Michelle.app"
RES="$APP/Contents/Resources"
STAGE="$BUILD/pkg/stage"
OUT="$BUILD/release"
PKG="$OUT/Michelle-$VERSION.pkg"

export COPYFILE_DISABLE=1
rm -rf "$BUILD/pkg" "$OUT"
mkdir -p "$APP/Contents/MacOS" "$RES/app" "$RES/bin" "$RES/launchd" "$STAGE" "$OUT" "$BUILD/ModuleCache"

echo "Compiling the server..."
(cd "$REPO" && npm run build >/dev/null)

echo "Building the universal launcher..."
for arch in arm64 x86_64; do
  swiftc -O -target "$arch-apple-macos$MIN_OS" -module-cache-path "$BUILD/ModuleCache" \
    -o "$BUILD/pkg/Michelle.$arch" "$REPO/launcher/Sources/Michelle/main.swift"
done
lipo -create "$BUILD/pkg/Michelle.arm64" "$BUILD/pkg/Michelle.x86_64" -output "$APP/Contents/MacOS/Michelle"
rm -f "$BUILD/pkg/Michelle.arm64" "$BUILD/pkg/Michelle.x86_64"
cp "$REPO/launcher/Info.plist" "$APP/Contents/Info.plist"
cp -X "$REPO/launcher/Resources/AppIcon.icns" "$RES/AppIcon.icns"

echo "Staging the production dependencies..."
cp "$REPO/package.json" "$REPO/package-lock.json" "$STAGE/"
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier \
  --cache "$BUILD/npm-cache" >/dev/null 2>&1)
if find "$STAGE/node_modules" -name '*.node' -o -name binding.gyp | grep -q .; then
  echo "A production dependency contains native code; the package would not be universal." >&2
  exit 1
fi
rm -rf "$STAGE/node_modules/.bin" "$STAGE/node_modules/.package-lock.json"

echo "Assembling the app..."
mkdir -p "$RES/app/dist"
cp -R "$REPO/dist/src" "$RES/app/dist/src"
find "$RES/app/dist" \( -name '*.map' -o -name '*.d.ts' \) -delete
cp -R "$REPO/static" "$RES/app/static"
cp "$REPO/package.json" "$RES/app/package.json"
cp -R "$STAGE/node_modules" "$RES/app/node_modules"
chmod +x "$RES/app/dist/src/cli.js"
cp -X "$REPO/scripts/claude-remote-control" "$RES/claude-remote-control"
cp -X "$REPO/scripts/michelle-tether-fallback" "$RES/michelle-tether-fallback"
cp -X "$REPO/scripts/michelle-setup" "$RES/bin/michelle-setup"
cp -X "$REPO"/launchd/*.plist "$RES/launchd/"
chmod +x "$RES/claude-remote-control" "$RES/michelle-tether-fallback" "$RES/bin/michelle-setup"
find "$APP" -name .DS_Store -delete

echo "Signing (ad hoc)..."
codesign --force --sign - --identifier local.michelle --timestamp=none "$APP/Contents/MacOS/Michelle"
codesign --force --sign - --identifier local.michelle --timestamp=none "$APP"
codesign --verify --strict "$APP"

echo "Building the package..."
PLIST="$BUILD/pkg/component.plist"
cat > "$PLIST" <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<array>
	<dict>
		<key>RootRelativeBundlePath</key>
		<string>Michelle.app</string>
		<key>BundleIsRelocatable</key>
		<false/>
		<key>BundleIsVersionChecked</key>
		<true/>
		<key>BundleOverwriteAction</key>
		<string>upgrade</string>
		<key>BundleHasStrictIdentifier</key>
		<true/>
	</dict>
</array>
</plist>
XML
pkgbuild --root "$ROOT" --install-location /Applications --component-plist "$PLIST" \
  --identifier local.michelle.pkg --version "$VERSION" --ownership recommended \
  "$BUILD/pkg/Michelle-component.pkg" \
  >/dev/null

RESOURCES="$BUILD/pkg/resources"
mkdir -p "$RESOURCES"
cp "$REPO/installer/welcome.html" "$REPO/installer/conclusion.html" "$RESOURCES/"
cp "$REPO/LICENSE" "$RESOURCES/LICENSE"
cat > "$BUILD/pkg/distribution.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
	<title>Michelle $VERSION</title>
	<welcome file="welcome.html"/>
	<license file="LICENSE"/>
	<conclusion file="conclusion.html"/>
	<options customize="never" require-scripts="false" hostArchitectures="arm64,x86_64"/>
	<volume-check>
		<allowed-os-versions>
			<os-version min="$MIN_OS"/>
		</allowed-os-versions>
	</volume-check>
	<domains enable_anywhere="false" enable_currentUserHome="false" enable_localSystem="true"/>
	<pkg-ref id="local.michelle.pkg"/>
	<choices-outline>
		<line choice="default">
			<line choice="local.michelle.pkg"/>
		</line>
	</choices-outline>
	<choice id="default"/>
	<choice id="local.michelle.pkg" visible="false">
		<pkg-ref id="local.michelle.pkg"/>
	</choice>
	<pkg-ref id="local.michelle.pkg" version="$VERSION" onConclusion="none">Michelle-component.pkg</pkg-ref>
</installer-gui-script>
XML
productbuild --distribution "$BUILD/pkg/distribution.xml" --resources "$RESOURCES" \
  --package-path "$BUILD/pkg" "$PKG" >/dev/null

echo "Built $PKG"
shasum -a 256 "$PKG"
