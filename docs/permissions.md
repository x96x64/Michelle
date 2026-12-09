# Permissions

## Where Grants Go

A process that launchd starts does not inherit the privacy permissions of Terminal, `claude` or Claude.app. macOS
evaluates the responsible process, which for a launchd job is the program that launchd starts. Michelle therefore starts
the server through `~/Applications/Michelle.app`, a small launcher that runs Node.js as a child and relays signals. The
child inherits the responsibility of the launcher, so the grants belong to one named app, and neither `node` nor a
script interpreter receives any permission.

## Grants

Open System Settings, Privacy & Security, and set the following for `~/Applications/Michelle.app`.

- Full Disk Access: add the app with the plus button and turn it on. Without it, tools cannot read protected locations
  such as `~/Library/Mail`.
- Screen & System Audio Recording: allow it when `take_screenshot` first asks, or add the app.
- Accessibility: add the app if you use `run_osascript` to drive the user interface.
- Automation: approve each target app (Finder, System Events and others) the first time it is used. The prompt can only
  be answered at the Mac, so trigger each one once during installation.

You can check the Full Disk Access grant by running `ls ~/Library/Mail` through `run_command`.

## Code Signing

The installer package is signed ad hoc as well, so the grants must be repeated after every update of the app.

The app is signed ad hoc by default, and every rebuild changes the signature and invalidates the grants. A self-signed
code-signing certificate created in Keychain Access keeps them across rebuilds. Pass its name to the build script, for
example `scripts/build-app.sh "Michelle Code Signing"`. The Script Editor icon of the app is Apple's artwork; see the
Icon section of the README.

## Remote Control

Remote Control runs `claude` through `/usr/bin/script`, and whether it inherits the grants of `Michelle.app` in that
arrangement has to be verified on each Mac. If it does not, the alternative is to start Remote Control through the
launcher binary as well. Reading the Keychain login of Claude Code from a launchd job should also be tested after
installation.
