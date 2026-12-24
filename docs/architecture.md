# Architecture

## Overview

Michelle has two independent parts that share one repository. The first keeps Claude Code Remote Control running on the
Mac, and the second is a remote MCP server that exposes tools to claude.ai, the Claude apps, ChatGPT, Gemini, Grok
Build and other MCP clients. Each part runs as its own LaunchAgent, so one can stop while the other keeps working, and
the server can inspect and restart Remote Control through `launchctl`.

```text
Claude app or claude.ai --HTTPS--> Tailscale Funnel (https://<machine>.<tailnet>.ts.net)
ChatGPT, Gemini, Grok Build ------HTTPS--^         |
Claude Code on another machine --HTTPS--^         |
                                                  v http://127.0.0.1:47821
                              Michelle.app (Swift launcher, the target of TCC grants)
                                 +- node: MCP server and OAuth authorization server
                                      +- file, shell, Mac and status tools
                                      +- claude -p jobs
                                      +- launchctl control of Remote Control

launchd --> local.michelle.remote-control --> claude-remote-control --> /usr/bin/script --> claude remote-control
        +-> local.michelle.server ----------> Michelle.app/Contents/MacOS/Michelle
```

## Remote Control

The LaunchAgent `local.michelle.remote-control` starts at login (`RunAtLoad`) and is restarted whenever it exits
(`KeepAlive`, without a `SuccessfulExit` condition, because Remote Control ends normally after a long network outage).
`ThrottleInterval` is 30 seconds. The agent runs `scripts/claude-remote-control`, which resolves the `claude`
executable, so that it keeps working when nvm switches the Node.js version, and then runs `claude remote-control --name
"Michelle" --spawn same-dir --capacity 4 --permission-mode auto --chrome`. The `--chrome` option turns on Claude in
Chrome for the sessions that Remote Control starts; without it, those sessions start with Claude in Chrome off.

Before it starts Remote Control, the wrapper waits until `api.anthropic.com` resolves and checks again every 5 seconds.
Without the network Remote Control exits at once, so launchd would otherwise restart it every 30 seconds until the
network returned. The wrapper also runs Remote Control under `caffeinate -i -s`, which keeps the Mac from idle sleep
while it runs, and from system sleep on AC power, so that the sessions do not depend on another app, such as the Claude
app, holding a sleep assertion. A MacBook on battery power still sleeps when its lid is closed.

Remote Control refuses to start without a terminal, so the wrapper gives it a pseudo-terminal with `/usr/bin/script -q
/dev/null`. The standard input of a launchd job is `/dev/null`, and `script` forwards its end of file into the
pseudo-terminal, which would make Remote Control exit with status 0 right after it reports that it is ready. The wrapper
therefore feeds `script` from a pipe that never ends. Run from a terminal, the wrapper does not use `script`. If
`claude` cannot be found, the wrapper writes the reason to its log and to standard error, shows a notification at most
once an hour and exits with status 78.

The wrapper logs a line with a UTC time to `remote-control-wrapper.log` just before each start, because
`remote-control.log` has no timestamps. When a terminal session of `claude remote-control` or `claude --remote-control`
already serves the working directory, Remote Control prints "This folder is already served by a terminal `claude
remote-control` on this device" and exits with status 69. This is expected: launchd starts it again every 30 seconds,
and it runs as soon as the terminal session ends. Use another working directory (`RC_WORKDIR`) to run both at once.

The first start needs a one-time consent and a workspace trust answer, which you give by running `claude remote-control`
once in Terminal. Remote Control needs a claude.ai subscription login; API keys and long-lived tokens do not work.

## Hotspot Fallback

The optional LaunchAgent `local.michelle.tether` runs `scripts/michelle-tether-fallback`. It checks every 15 seconds
whether `api.anthropic.com` answers. After three failed checks in a row (about 45 seconds, `FAILS_NEEDED` times
`INTERVAL` in the script), it joins the Personal Hotspot of an iPhone with `networksetup -setairportnetwork`. While it
is on a hotspot that it joined, it tries every 15 minutes to return to an ordinary Wi-Fi network by switching Wi-Fi off
and on, and it rejoins the hotspot if that leaves the Mac offline. The agent is specific to a phone hotspot, so the
installers write it only when `TETHER_SSID` names the hotspot (`TETHER_SSID='<hotspot name>' scripts/install.sh`). The
hotspot must already be a known network, because macOS joins it with the password in the keychain. The script logs its
actions to `~/Library/Logs/Michelle/tether.log`; `TETHER_DRY_RUN=1` logs them without taking them.

## Remote MCP Server

The server is a Node.js 24 process written in TypeScript. It uses the MCP TypeScript SDK, `zod` and the built-in
`node:sqlite`. It listens on `127.0.0.1` only (port 47821 by default) and relies on Tailscale Funnel for TLS and public
reachability. It serves the Streamable HTTP transport with a single POST endpoint at `/mcp`. For the newer protocol
version it answers GET and DELETE with 405, and it keeps session support for clients of older versions. Every tool sets
`readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` explicitly, because the protocol defaults are
unfavorable (destructive and open-world).

The same process also acts as the OAuth authorization server, described in [OAuth and Passphrase](oauth.md). The tools
are listed in [Tools](tools.md), the files that the project and its installation write are in [Files and
Paths](files-and-paths.md), and the privacy permissions are in [Permissions](permissions.md).

## Launcher

`Michelle.app` is a small Swift program in `launcher/`. launchd starts it, and it starts Node.js as a child process and
relays signals. macOS evaluates privacy permissions for the responsible process, so a grant made to `Michelle.app`
covers the server and its children, and no permission has to be given to `node` or to a script interpreter. The launcher
resolves the Node.js binary and the server entry in this order: the environment variables `MICHELLE_NODE` and
`MICHELLE_SERVER_ENTRY`, the file `~/Library/Application Support/Michelle/launcher.json`, the `launcher.json` inside
the app bundle (written by `scripts/build-app.sh`), and finally defaults. The default entry is the server embedded in
the bundle, and the default Node.js binary is found by searching the usual install locations (Homebrew, Volta, nvm,
fnm, asdf, mise, then a login shell). A discovered binary must be version 24 or later. If no usable binary or entry is
found, for example after a Node.js update that removed a recorded path, the launcher logs the reason, shows a
notification at most once an hour and exits with status 78.

## Administration

The `michelle` command is local only. It opens the database directly and has no network interface. It sets the
passphrase, revokes tokens, lists and removes clients, clears a lockout, reports the status of the server, Remote
Control and Funnel, and performs an emergency stop (`michelle stop`, which boots out the server agent and resets Funnel,
and `--all` also stops Remote Control). `michelle start` reverses the stop.
