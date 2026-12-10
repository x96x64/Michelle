#!/bin/bash
# Removes what scripts/install.sh created. Every step asks first. Data and logs are kept unless you agree.
set -uo pipefail
LA="$HOME/Library/LaunchAgents"
ask() { local a; read -r -p "$1 [y/N] " a; [[ "$a" == [yY]* ]]; }

if ask "Reset the Tailscale Funnel (tailscale funnel reset)?"; then
  t=/usr/local/bin/tailscale
  if [ -x "$t" ]; then "$t" funnel reset; else TAILSCALE_BE_CLI=1 /Applications/Tailscale.app/Contents/MacOS/Tailscale funnel reset; fi
fi
for label in local.michelle.server local.michelle.remote-control local.michelle.tether; do
  [ "$label" = local.michelle.tether ] && [ ! -f "$LA/$label.plist" ] && continue
  if ask "Stop and remove the $label agent?"; then
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null
    rm -f "$LA/$label.plist"
  fi
done
if ask "Remove ~/.local/bin/michelle?"; then rm -f "$HOME/.local/bin/michelle"; fi
if ask "Remove ~/Applications/Michelle.app (also drop its privacy grants in System Settings)?"; then rm -rf "$HOME/Applications/Michelle.app"; fi
if ask "Delete ~/Library/Application Support/Michelle (database, passphrase hash, config)?"; then rm -rf "$HOME/Library/Application Support/Michelle"; fi
if ask "Delete ~/Library/Logs/Michelle (including the audit log)?"; then rm -rf "$HOME/Library/Logs/Michelle"; fi
echo "Done. The repository itself was not touched."
