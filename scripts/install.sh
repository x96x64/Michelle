#!/bin/bash
# Installs Michelle for the current user. Every step that writes outside the repository asks first.
# Nothing here runs automatically; run it yourself: scripts/install.sh
set -euo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RC_WORKDIR="${RC_WORKDIR:-$(dirname "$REPO")}"
LA="$HOME/Library/LaunchAgents"
SUPPORT="$HOME/Library/Application Support/Michelle"
LOGS="$HOME/Library/Logs/Michelle"

ask() { local a; read -r -p "$1 [y/N] " a; [[ "$a" == [yY]* ]]; }

render() { # render <template> <dest>
  sed -e "s#__APP__#$HOME/Applications/Michelle.app#g" \
    -e "s#__SERVER_WORKDIR__#$REPO#g" \
    -e "s#__RC_SCRIPT__#$REPO/scripts/claude-remote-control#g" \
    -e "s#__HOME__#$HOME#g" -e "s#__RC_WORKDIR__#$RC_WORKDIR#g" "$1" > "$2"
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

if ask "Start the server agent now (launchctl bootstrap gui/$(id -u))?"; then
  launchctl bootstrap "gui/$(id -u)" "$LA/local.michelle.server.plist"
fi
if ask "Start the Remote Control agent now? (accept the one-time trust prompt in Terminal first)"; then
  launchctl bootstrap "gui/$(id -u)" "$LA/local.michelle.remote-control.plist"
fi

cat <<MSG
Next: run 'michelle passphrase set', then see README.md (Tailscale, permissions, registering the connector).
MSG
