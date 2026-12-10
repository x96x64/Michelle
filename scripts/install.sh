#!/bin/bash
# Installs Michelle for the current user. Every step that writes outside the repository asks first.
# Nothing here runs automatically; run it yourself: scripts/install.sh
# Optional: TETHER_SSID='<hotspot name>' scripts/install.sh also offers the hotspot fallback agent
# (local.michelle.tether). Without TETHER_SSID that agent is skipped.
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RC_WORKDIR="${RC_WORKDIR:-$(dirname "$REPO")}"
LA="$HOME/Library/LaunchAgents"
SUPPORT="$HOME/Library/Application Support/Michelle"
LOGS="$HOME/Library/Logs/Michelle"

ask() { local a; read -r -p "$1 [y/N] " a; [[ "$a" == [yY]* ]]; }

# Escapes a value for use as the replacement text of a sed command that uses '#' as the delimiter.
sed_escape() { printf '%s' "$1" | sed -e 's/[\\#&]/\\&/g'; }

# Escapes a value for use as text in an XML property list.
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

render() { # render <template> <dest>
  sed -e "s#__APP__#$(sed_escape "$HOME/Applications/Michelle.app")#g" \
    -e "s#__SERVER_WORKDIR__#$(sed_escape "$REPO")#g" \
    -e "s#__RC_SCRIPT__#$(sed_escape "$REPO/scripts/claude-remote-control")#g" \
    -e "s#__TETHER_SCRIPT__#$(sed_escape "$REPO/scripts/michelle-tether-fallback")#g" \
    -e "s#__TETHER_SSID__#$(sed_escape "$(xml_escape "${TETHER_SSID:-}")")#g" \
    -e "s#__HOME__#$(sed_escape "$HOME")#g" -e "s#__RC_WORKDIR__#$(sed_escape "$RC_WORKDIR")#g" "$1" > "$2"
  plutil -lint "$2" >/dev/null
}

echo "Repository: $REPO"
echo "Remote Control working directory: $RC_WORKDIR (override with RC_WORKDIR=...)"
echo "Signing identity: ${SIGN_IDENTITY:--} (override with SIGN_IDENTITY='Michelle Code Signing')"

echo "Building (inside the repository)..."
(cd "$REPO" && npm install && npm run build)
"$REPO/scripts/build-app.sh" "${SIGN_IDENTITY:--}"

if ask "Copy build/Michelle.app to ~/Applications/Michelle.app?"; then
  mkdir -p "$HOME/Applications"
  rm -rf "$HOME/Applications/Michelle.app"
  cp -R "$REPO/build/Michelle.app" "$HOME/Applications/Michelle.app"
fi

if ask "Create $SUPPORT and $LOGS?"; then
  mkdir -p "$SUPPORT" "$LOGS"
  chmod 700 "$SUPPORT" "$LOGS"
fi

if ask "Link ~/.local/bin/michelle to the CLI?"; then
  mkdir -p "$HOME/.local/bin"
  ln -sf "$REPO/dist/src/cli.js" "$HOME/.local/bin/michelle"
fi

if ask "Write $LA/local.michelle.server.plist (does not start it)?"; then
  mkdir -p "$LA"
  render "$REPO/launchd/local.michelle.server.plist" "$LA/local.michelle.server.plist"
fi

if ask "Write $LA/local.michelle.remote-control.plist (does not start it)?"; then
  mkdir -p "$LA"
  render "$REPO/launchd/local.michelle.remote-control.plist" "$LA/local.michelle.remote-control.plist"
fi

if [ -n "${TETHER_SSID:-}" ] && ask "Write $LA/local.michelle.tether.plist for TETHER_SSID (does not start it)?"; then
  mkdir -p "$LA"
  render "$REPO/launchd/local.michelle.tether.plist" "$LA/local.michelle.tether.plist"
fi

if ask "Start the server agent now (launchctl bootstrap gui/$(id -u))?"; then
  launchctl bootout "gui/$(id -u)/local.michelle.server" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$LA/local.michelle.server.plist"
fi
if ask "Start the Remote Control agent now? (accept the one-time trust prompt in Terminal first)"; then
  launchctl bootout "gui/$(id -u)/local.michelle.remote-control" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$LA/local.michelle.remote-control.plist"
fi
if [ -f "$LA/local.michelle.tether.plist" ] && ask "Start the hotspot fallback agent now?"; then
  launchctl bootout "gui/$(id -u)/local.michelle.tether" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$LA/local.michelle.tether.plist"
fi

cat <<MSG
Next: run 'michelle passphrase set', then see README.md (Tailscale, permissions, registering the connector).
MSG
