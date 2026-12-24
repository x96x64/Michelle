# Michelle

[![CI](https://github.com/x96x64/Michelle/actions/workflows/ci.yml/badge.svg)](https://github.com/x96x64/Michelle/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/x96x64/Michelle)](https://github.com/x96x64/Michelle/releases/latest)
[![Platform](https://img.shields.io/badge/platform-macOS-blue)](https://github.com/x96x64/Michelle#requirements)
[![License](https://img.shields.io/github/license/x96x64/Michelle)](https://github.com/x96x64/Michelle/blob/main/LICENSE)

## Overview

Michelle makes a Mac reachable from your phone in two ways.

- **Remote Control**: a LaunchAgent keeps `claude remote-control` running, so you can start Claude Code sessions on the Mac from the Claude app.
- **Remote MCP server**: a small HTTP server exposes tools (files, shell, jobs, screenshots, clipboard, system status and more) to claude.ai, the Claude apps, Claude Duet, ChatGPT, Gemini and Grok Build. It is published with Tailscale Funnel and protected by OAuth 2.1 with a passphrase you set on the Mac.

Everything runs as your user. Treat the passphrase like a login to your Mac.

## Features

- A Streamable HTTP MCP endpoint at `/mcp`, with explicit annotations on every tool.
- OAuth 2.1 with PKCE (S256), Dynamic Client Registration and Client ID Metadata Documents, a fixed redirect URI allow list, and hashed opaque tokens with refresh rotation.
- A passphrase sign-in page with lockout after repeated failures, and a JSON Lines audit log with redaction.
- Tools for files, shell commands, background jobs, `claude -p` runs, Remote Control, screenshots, the clipboard, AppleScript, notifications, starting Chrome for Claude in Chrome, system status and processes.
- The `michelle` command for the passphrase, tokens, clients, unlocking and an emergency stop.
- A launcher app, `Michelle.app`, so that macOS privacy permissions are granted to one named program.

The design is described in [Architecture](https://github.com/x96x64/Michelle/blob/main/docs/architecture.md), [OAuth and Passphrase](https://github.com/x96x64/Michelle/blob/main/docs/oauth.md), [Tools](https://github.com/x96x64/Michelle/blob/main/docs/tools.md), [Files and Paths](https://github.com/x96x64/Michelle/blob/main/docs/files-and-paths.md), [Tailscale Funnel](https://github.com/x96x64/Michelle/blob/main/docs/tailscale-funnel.md) and [Permissions](https://github.com/x96x64/Michelle/blob/main/docs/permissions.md).

## Requirements

- macOS 13 or later, on Apple Silicon or Intel.
- Node.js 24 or later, installed separately (for example with Homebrew, nvm or Volta). The installer package does not include it.
- To build from source: the Xcode command line tools (for `swiftc`) and npm.
- Claude Code installed, signed in, and trusted once in Terminal.
- Tailscale (standalone variant) with Funnel enabled.
- Amphetamine, optionally with Power Protect, to keep the Mac awake.

## Installation

### Keeping the Mac Awake

A sleeping Mac cannot be reached. Use Amphetamine:

1. Start Amphetamine and enable "Start at login".
2. Optional, for closed-lid use: install Power Protect from https://github.com/x74353/Amphetamine-Power-Protect (it adds a sudoers rule that allows only `pmset -a disablesleep 1` and `0`), then allow Closed-Display Mode in Amphetamine.
3. Start an indefinite session and verify:

```bash
pmset -g assertions
pmset -g | grep SleepDisabled
```

You want an Amphetamine assertion (for example `PreventUserIdleSystemSleep 1`) or `SleepDisabled 1`. The `system_status` tool warns when neither is present.

### Installing Tailscale

1. Download the standalone package from https://pkgs.tailscale.com/stable/#macos and install it. Allow the system extension if macOS asks.
2. Sign in.
3. Settings, CLI integration, Install Now (this installs `/usr/local/bin/tailscale`).
4. In the admin console, enable MagicDNS and HTTPS certificates, and grant the `funnel` attribute in the policy file `nodeAttrs`.
5. Optional: rename the machine (Machines, Edit machine name) and turn off auto-generation from the OS hostname. The public URL is `https://<machine>.<tailnet>.ts.net` and is visible to the whole internet.

Then publish the server port (default 47821):

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:47821
tailscale funnel status
```

DNS can take up to 10 minutes to appear. Put the URL in `~/Library/Application Support/Michelle/config.json` as `publicUrl`, for example `{"publicUrl": "https://<machine>.<tailnet>.ts.net"}`. Without it the server uses `http://127.0.0.1:<port>`.

### Installing Michelle

#### From the Installer Package

Download `Michelle-<version>.pkg` from the [Releases](https://github.com/x96x64/Michelle/releases) page and open it. The package installs `Michelle.app` into `/Applications` and changes nothing in your home folder.

The package is neither signed with a Developer ID nor notarized, so Gatekeeper blocks the first launch. Open System Settings, Privacy & Security, scroll to the message about the package and choose Open Anyway. Alternatively, remove the quarantine attribute before opening it:

```bash
xattr -d com.apple.quarantine ~/Downloads/Michelle-<version>.pkg
```

Then run the per-user setup. It asks before each step: creating the data and log directories, linking `~/.local/bin/michelle`, writing the two LaunchAgent plists and starting them. The Remote Control working directory defaults to your home folder; set `RC_WORKDIR=/path` to change it. Set `TETHER_SSID` to the name of your iPhone hotspot to also install the optional hotspot fallback agent `local.michelle.tether`, which joins that hotspot when the Mac has been offline for about 45 seconds; without it the agent is skipped.

```bash
/Applications/Michelle.app/Contents/Resources/bin/michelle-setup
```

Then set the passphrase (at least 12 characters; input is hidden):

```bash
michelle passphrase set
```

The launcher looks for Node.js 24 or later in this order: the environment variables `MICHELLE_NODE` and `MICHELLE_SERVER_ENTRY`, then `~/Library/Application Support/Michelle/launcher.json`, then the built-in search. The search checks `/opt/homebrew/bin/node`, `/usr/local/bin/node`, `~/.volta/bin/node`, the newest version under `~/.nvm/versions/node`, the fnm, asdf and mise shims, and finally `command -v node` in a login shell. To choose a binary yourself, create the file with the keys `nodePath` and `serverEntry`, both optional:

```json
{ "nodePath": "/path/to/node" }
```

The app is signed ad hoc, so macOS ties the privacy grants (Full Disk Access, Screen Recording, Accessibility, Automation) to this exact build. After each update, remove the old `Michelle` entries in System Settings, Privacy & Security and grant them again.

To uninstall, run the setup command with `--uninstall`, which asks before each step, then delete `/Applications/Michelle.app` and remove its grants in System Settings.

```bash
/Applications/Michelle.app/Contents/Resources/bin/michelle-setup --uninstall
```

#### From Source

```bash
git clone https://github.com/x96x64/Michelle.git && cd Michelle
scripts/install.sh
```

The script resolves the repository location from its own path, builds the project and the launcher app, and asks before every step that writes outside the repository: copying `Michelle.app` to `~/Applications`, creating the data and log directories, linking `~/.local/bin/michelle`, writing the two LaunchAgent plists, and starting them. The plists in `launchd/` are templates; `__APP__`, `__SERVER_WORKDIR__`, `__RC_SCRIPT__`, `__HOME__`, `__RC_WORKDIR__`, `__TETHER_SCRIPT__` and `__TETHER_SSID__` are replaced when they are installed. The Remote Control working directory defaults to the parent of the repository; set `RC_WORKDIR=/path` to change it. The optional agent `local.michelle.tether` (`scripts/michelle-tether-fallback`) is written only when `TETHER_SSID` names your iPhone hotspot, for example `TETHER_SSID='<hotspot name>' scripts/install.sh`; it joins that hotspot when the Mac has been offline for about 45 seconds (see [docs/architecture.md](https://github.com/x96x64/Michelle/blob/main/docs/architecture.md)).

Then set the passphrase (at least 12 characters; input is hidden):

```bash
michelle passphrase set
```


To uninstall, run `scripts/uninstall.sh`. Each step asks first: Funnel reset, the agents (including the hotspot fallback agent, if installed), the CLI link, the app, and optionally the data and logs. Also remove the app from the System Settings privacy lists and delete the connector in claude.ai.

## Configuration

Configuration lives in `~/Library/Application Support/Michelle/config.json` (port, `publicUrl`, `trustForwardedFor`, limits, `chrome`, `tools.disabled`, `paths.allowedRoots`, `limits.toolCallsPerMinute`). For development, set `MICHELLE_HOME=/some/dir` to keep all data and logs under that directory instead.

### Using Michelle from claude.ai, Claude Code, and Claude Duet

In claude.ai, open Settings, Connectors, Add custom connector, name it `Michelle`, enter `https://<machine>.<tailnet>.ts.net/mcp` as the URL and approve the sign-in page by typing your passphrase. The Claude apps and Claude Duet use the connectors of your Claude account, so they can call Michelle after this step without further setup. In Claude Code, add the server with the following command, then run `/mcp` inside Claude Code and sign in on the same page.

```bash
claude mcp add --transport http michelle https://<machine>.<tailnet>.ts.net/mcp
```

[Claude Duet](https://claude.com/product/claude-duet) works from the Duet app on iOS or Android and from Duet on the web, including on the Mac itself. Duet runs on a virtual machine in Anthropic's cloud and cannot see the files on your Mac by itself; it reaches the Mac only through Michelle, so the Mac must be awake and online when Duet calls a tool. Duet can act on its own initiative, without a message from you, and it can use every Michelle tool, including `run_command` and the file tools. Its calls appear in `~/Library/Logs/Michelle/audit.log` under the same client name as calls from claude.ai. To end the connection, disconnect the connector on claude.ai or revoke the tokens with `michelle passphrase set --revoke-tokens`, which withdraws the access of claude.ai and the Claude apps as well.

### Using Michelle from ChatGPT and Codex

In ChatGPT, open Settings, Apps, Advanced settings, turn on Developer mode, create an app, name it `Michelle`, enter `https://<machine>.<tailnet>.ts.net/mcp` as the URL, choose OAuth for the authentication and approve the sign-in page by typing your passphrase. In Codex, add the server to its MCP configuration with the same URL and sign in on the same page, because Michelle accepts the callbacks that OpenAI documents for ChatGPT and Codex.

ChatGPT calls Michelle from OpenAI's servers, so it needs the public Funnel URL, as claude.ai does. Whether ChatGPT offers write tools such as `run_command` depends on your plan and on the settings of your workspace, and it may ask you to confirm an action first; keep that confirmation on, because the tools can change anything your user account can. To end the connection, find the client with `michelle clients list` and remove it with `michelle clients remove`.

### Using Michelle from Gemini, Antigravity, and the Gemini CLI

In the Gemini web app at gemini.google.com, open Settings, Connected Apps, choose Add a custom app under Custom apps, enter `https://<machine>.<tailnet>.ts.net/mcp` as the URL and approve the sign-in page by typing your passphrase. In Antigravity and the Gemini CLI, add the server to the MCP configuration as a remote server with the same URL and sign in on the same page, because Michelle accepts their callbacks.

Gemini offers custom apps only in English, only in the Gemini web and mobile apps, and only with chat history turned on, and its help pages limit them to adult accounts in the United States, so the option may be missing for your account. Google's guide for connected apps asks for refresh tokens that are not rotated, so Michelle keeps the refresh token of a Gemini client and restarts its 30 days on every use. To end the connection, remove the app in Gemini, or find the client with `michelle clients list` and remove it with `michelle clients remove`.

### Using Michelle from Grok Build

In the Grok Build desktop app, create or edit `~/.cursor/mcp.json` so that it contains the server below, then open the MCP settings, start the sign-in for `michelle` and approve the sign-in page by typing your passphrase. The Grok Build terminal UI reads the same file, and `grok mcp add --transport http michelle https://<machine>.<tailnet>.ts.net/mcp` writes it as well.

```json
{
  "mcpServers": {
    "michelle": {
      "url": "https://<machine>.<tailnet>.ts.net/mcp"
    }
  }
}
```

The desktop app registers `http://localhost:8787/callback` together with `https://www.cursor.com/agents/mcp/oauth/callback`, and Michelle accepts both. Hosted Cloud Agents do not read `~/.cursor/mcp.json`; add the same URL in the Grok Build web app. Grok Build Remote Control is a separate feature of the terminal UI (`/remote`) and is not started or managed by Michelle. To end the connection, find the client with `michelle clients list` and remove it with `michelle clients remove`.

### Limiting What Other Clients Can Do

Every client that signs in with your passphrase can call every registered tool, whichever service it comes from, and each call is written to `~/Library/Logs/Michelle/audit.log` under the name that the client registered. The key `tools.disabled` of `config.json` removes tools for all clients at once, so it cannot give one client fewer tools than another. The tools `claude_run`, `claude_job_result`, `remote_control_start`, `remote_control_stop`, `remote_control_restart`, `remote_control_status` and `start_chrome` are made for Claude, and you can list them there when you use Michelle only from other services. Revoke a single client with `michelle clients remove`, or all of them with `michelle tokens revoke-all`.

### Using Remote Control from Your Phone

Before the first launchd start, run `claude remote-control` once in Terminal and accept the trust prompt. After that the agent `local.michelle.remote-control` keeps a session named "Michelle" available (`--spawn same-dir --capacity 4 --chrome`), and its sessions can use Claude in Chrome when the extension is installed and signed in. Open the Claude app on your phone and pick the Michelle environment. Check or restart it from the connector with the `remote_control_status`, `remote_control_restart` tools, or `launchctl print gui/$(id -u)/local.michelle.remote-control`. Logs: `~/Library/Logs/Michelle/remote-control.log`.

### Granting Permissions

macOS grants privacy permissions to the program that launchd starts, which is `~/Applications/Michelle.app`. In System Settings, Privacy & Security:

- Full Disk Access: add `~/Applications/Michelle.app`.
- Screen & System Audio Recording: allow it on the first `take_screenshot`, or add the app.
- Accessibility: add it if you use `run_osascript` to drive the UI.
- Automation: approve each target app (Finder, System Events, ...) the first time, while you are at the Mac.

The app is signed ad hoc, so each rebuild invalidates these grants. To keep them across rebuilds, create a self-signed code-signing certificate in Keychain Access and build with `scripts/build-app.sh "<certificate name>"`. Whether Remote Control inherits grants when started through `script` has to be verified on your Mac.

### Emergency Stop

```bash
michelle stop          # boots out the server agent and resets Funnel
michelle stop --all    # also stops Remote Control
michelle tokens revoke-all
michelle start [--all]
```

`michelle clients remove <client_id>` removes one client and its tokens. The audit log is `~/Library/Logs/Michelle/audit.log`.

## Troubleshooting

`michelle status` is the first command to run. It reports the status of the server, Remote Control and Funnel. The causes below are the ones seen most often.

- **The session does not appear in the app**: run `launchctl print gui/$(id -u)/local.michelle.remote-control` and read `remote-control.log`. Confirm that `claude` is trusted in Terminal and that it can be found (`scripts/claude-remote-control` looks at PATH, then `~/.nvm/versions/node/*/bin`).
- **Authentication expired**: access tokens last 30 minutes and refresh tokens 30 days. If the refresh fails or the passphrase was changed with `--revoke-tokens`, reconnect the connector. After repeated wrong passphrases the sign-in is locked; run `michelle unlock` on the Mac.
- **The server does not start after updating Node (nvm etc.)**: `scripts/build-app.sh` records the output of `command -v node` (or `NODE_BIN`) as `nodePath` in the app's `launcher.json`, and `scripts/install.sh` runs it. After a Node update that path no longer exists. The installer package does not have this problem, because the launcher searches for Node.js again on every start; if the search fails, set `nodePath` in `~/Library/Application Support/Michelle/launcher.json`. The launcher then writes the reason to `~/Library/Logs/Michelle/launcher.log` and stderr, shows a notification (at most once an hour) and exits with status 78. Rebuild with `scripts/build-app.sh "Michelle Code Signing"` and copy `build/Michelle.app` to `~/Applications/Michelle.app`.
- **Remote Control after updating Node (nvm etc.)**: check the Remote Control side too, because global npm packages such as `claude` are not carried over to a new nvm version. `scripts/claude-remote-control` looks for `claude` on PATH, then in the newest `~/.nvm/versions/node/*/bin`. If it finds none, it writes the reason to `~/Library/Logs/Michelle/remote-control-wrapper.log` and stderr (`remote-control.log`), shows a notification (at most once an hour) and exits with status 78; launchd retries every 30 seconds. Reinstall Claude Code for the new Node (`npm install -g @anthropic-ai/claude-code`), run `claude remote-control` once in Terminal if it asks for consent again, then restart it with `launchctl kickstart -k gui/$(id -u)/local.michelle.remote-control` and confirm the session appears in the app.
- **Remote Control keeps restarting with status 69**: `remote-control.log` contains "This folder is already served by a terminal `claude remote-control` on this device". A terminal session of `claude remote-control` or `claude --remote-control` is serving the same working directory, so Claude Code exits with status 69 and launchd retries every 30 seconds until that session ends. This is expected and needs no action; end the terminal session or set `RC_WORKDIR` to another directory to run both. `remote-control.log` has no timestamps, so match its entries to the "starting Remote Control" lines with UTC times in `remote-control-wrapper.log`.
- **The Mac does not respond**: it is probably asleep. Check Amphetamine and `pmset -g assertions`, then `michelle status` and `tailscale funnel status`.

## Development and Contributing

Issues and pull requests are welcome, and [CONTRIBUTING.md](https://github.com/x96x64/Michelle/blob/main/CONTRIBUTING.md) describes the setup, the tests, the commit conventions and the release procedure. [AGENTS.md](https://github.com/x96x64/Michelle/blob/main/AGENTS.md) records the conventions that AI coding agents and people follow when changing the code, including how to work without disturbing a running server. Please follow the [Code of Conduct](https://github.com/x96x64/Michelle/blob/main/CODE_OF_CONDUCT.md).

```bash
npm ci
npm test
```

The tests replace `launchctl`, `pmset`, `osascript` and the other macOS tools with fakes, so they need neither Tailscale, Claude Code nor any permission grant. Open a bug report at <https://github.com/x96x64/Michelle/issues> with the version, your macOS and Node.js versions and the relevant log lines, and remove passphrases, tokens and anything else you cannot share.

## Versioning and Changelog

Releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The version in `package.json` is the version of the latest release, and each release is an annotated `vX.Y.Z` tag on `main`. Pushing a tag runs the release workflow, which tests the code, builds the installer package and publishes it on the [Releases](https://github.com/x96x64/Michelle/releases) page. Only the latest release receives fixes, and every notable change is listed in the [changelog](https://github.com/x96x64/Michelle/blob/main/CHANGELOG.md), which follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

## Security

Report vulnerabilities privately through a GitHub security advisory, as described in [SECURITY.md](https://github.com/x96x64/Michelle/blob/main/SECURITY.md), and not in a public issue. Michelle lets a signed-in client read and write files and run commands as your user, so the passphrase and the public URL deserve the same care as a login to your Mac.

## License

Michelle is licensed under the [MIT License](https://github.com/x96x64/Michelle/blob/main/LICENSE). Contributions are accepted under the same license, as described in [CONTRIBUTING.md](https://github.com/x96x64/Michelle/blob/main/CONTRIBUTING.md). Claude, Tailscale, Amphetamine and macOS belong to their respective owners and are not covered by this license.
