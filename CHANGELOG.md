# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.1] - 2026-12-24

### Added

- The redirect URI allow list now accepts the callbacks of ChatGPT and Codex, of the Gemini app, of Antigravity and of the Gemini CLI (`/oauth/callback` on the loopback addresses), so that Michelle can be added as a custom MCP app in ChatGPT and Gemini and used from the command-line clients. The list is documented in `docs/oauth.md`.

- The README describes how to add Michelle to ChatGPT, Codex, Gemini, Antigravity and the Gemini CLI, and how to limit the tools that other clients can call.

- The redirect URI allow list now accepts `https://www.cursor.com/agents/mcp/oauth/callback`, which the Grok Build desktop app registers together with its loopback callback, so that Grok Build can sign in. The list is documented in `docs/oauth.md`.

- The README describes how to add Michelle to Grok Build.

### Changed

- Refresh tokens of Gemini clients, which are the clients whose redirect URIs all belong to Google, are no longer rotated, because Google asks authorization servers to return the same refresh token. Each refresh restarts the 30 days of the token, and every other client still gets a new refresh token with reuse detection.

- The messages at the end of `scripts/install.sh`, `michelle-setup` and the installer package now refer to connecting clients, because the README section on registering the connector is now titled by the clients it covers.

## [0.2.0] - 2026-12-11

### Added

- `GET /healthz` answers without authentication with `{"status":"ok","version":"<version>"}` and nothing else, so that monitors can check that the server is running. HEAD returns the same headers without a body, and other methods get status 405. The version that the server reports to MCP clients now comes from `package.json` too.

- The `limits.toolCallsPerMinute` key of `config.json` limits the tool calls of each OAuth access token to the given number in any 60-second window, and a call beyond it returns a tool error. The default 0 turns the limit off, and the counters are kept in memory.

- The `paths.allowedRoots` key of `config.json` restricts the file tools, and the `cwd` of `run_command`, `start_job` and `claude_run`, to the listed directories. Paths are resolved with `realpath`, so that `..` segments and symbolic links cannot leave a root. It is not a sandbox, because shell, job, Claude Code and AppleScript tools can still reach any path, and the documentation explains how to disable them as well.

- The `tools.disabled` key of `config.json` lists tools that are not registered at all, so that clients do not see them. Unknown names are ignored and logged once at startup, and an invalid value keeps every tool enabled.

- The `start_job` tool accepts `env` variables, which are merged over the server environment, and `timeout_sec`, which is capped at `limits.commandMaxTimeoutSec` and terminates the job like `stop_job`; the job then has the status `timed_out`. With `stdin=true` it keeps the stdin of the job open, and the new `send_input` tool writes text to it and can close it; without the option stdin is closed as before. The audit log keeps only the names of the `env` variables and the length and hash of the input text.

- The `stat_path` tool reports the type, size, octal mode, modification, change and birth times of a path, and the target of a symbolic link, without reading the file. With `follow_symlinks=true` it describes the link target instead of the link.

- The `start_chrome` tool starts Google Chrome when it is not running and waits until it appears, so that clients can use Claude in Chrome. It is configured with the optional `chrome` key of `config.json` (`launch`, `profileDirectory`, `appPath`), and the server instructions tell clients to call it first.

- The README describes how to use Michelle from Claude Duet, which calls Michelle's tools through the connector of the Claude account without further setup.

- The optional LaunchAgent `local.michelle.tether` and `scripts/michelle-tether-fallback` join an iPhone Personal Hotspot when the Mac has been offline for about 45 seconds. `scripts/install.sh` and `michelle-setup` write the agent only when `TETHER_SSID` is set.

### Fixed

- `scripts/claude-remote-control` now logs a UTC start line to `remote-control-wrapper.log`, and the documentation explains the exit status 69 that Claude Code returns while a terminal session serves the same folder.

- Passphrase checks on the sign-in page now run one at a time, so that concurrent requests can no longer exceed the lockout limits by passing the check before earlier failures are recorded.

- `move_path` with `overwrite=true` now replaces an existing non-empty directory, and refuses to run when the source and the destination are the same path or one contains the other.

- `run_command` now keeps at most the configured number of bytes of each output stream, where it counted characters per chunk and could exceed the limit, and it no longer ends the output with a broken multi-byte character.

- Truncated tool output no longer ends with a replacement character when the limit falls inside a multi-byte character.

- `claude_run` now rejects model names that start with `-`, so that a model value cannot be read as a command-line option.

- `start_chrome` now rejects a `profileDirectory` that contains `/`, `..` or a NUL character, in addition to one that starts with `-`.

- Client metadata fetches now also refuse private IPv4 addresses written as IPv4-compatible IPv6 (`::127.0.0.1`, `::7f00:1`), as hexadecimal IPv4-mapped IPv6 (`::ffff:7f00:1`) and as 6to4 addresses (`2002::/16`).

- Authorization codes and tokens that have expired are now deleted from the database, so that it no longer grows without limit. Rows that refresh token reuse detection still needs are kept until they expire.

- `scripts/install.sh` and `michelle-setup` now handle paths that contain `#`, `&` or `\` when they write the LaunchAgent files, and they boot out an agent that is already loaded before they start it again, instead of stopping with an error.

### Changed

- Remote Control now starts with `--chrome`, so that its sessions can use Claude in Chrome, which Remote Control otherwise leaves off.
- The Remote Control wrapper now waits until `api.anthropic.com` resolves before it starts Remote Control, so that after a network outage Remote Control starts within 5 seconds of the network returning instead of failing and being restarted by launchd every 30 seconds.
- The Remote Control wrapper now runs Remote Control under `caffeinate -i -s`, so that the Mac does not idle sleep while Remote Control runs, even when the Claude app, which otherwise held the sleep assertion, has quit.
- Remote Control now starts new sessions in auto mode (`--permission-mode auto`) instead of the default mode, so that they ask for approval less often while the maintainer is away from the Mac.
- `claude_run` now accepts `permission_mode` `auto` and passes `--permission-mode auto` when the argument is omitted, like the Remote Control wrapper, so that jobs started from a phone are not stopped by approval requests nobody can answer. The other modes still work when passed explicitly.
- `claude_run` now accepts `permission_mode` `manual` in place of `default`, because current Claude Code calls the mode that asks for approval `manual`.

## [0.1.0] - 2026-12-09

### Added

- A remote MCP server for macOS, written in TypeScript for Node.js 24, that serves the Streamable HTTP transport on `/mcp` and answers legacy clients with sessions. It listens on `127.0.0.1:47821` by default and is meant to be published with Tailscale Funnel.
- OAuth 2.1 authorization with PKCE (S256 only), Dynamic Client Registration and Client ID Metadata Documents, a fixed allow list of redirect URIs, resource indicators checked on both the authorization and the token request, opaque tokens stored only as SHA-256 hashes, refresh token rotation with reuse detection, and token revocation.
- A passphrase sign-in page with CSRF tokens, a strict Content Security Policy, Origin checks and lockout after repeated failures. The passphrase is stored as a scrypt hash and is set on the Mac with `michelle passphrase set`.
- Tools for files (`read_file`, `write_file`, `edit_file`, `list_directory`, `move_path`, `copy_path`, `trash_path`, `search_files`, `download_file`, `upload_file`), shell commands and background jobs, `claude -p` runs, Remote Control management, screenshots, the clipboard, `open_target`, `run_osascript`, notifications, `system_status` (including a warning when nothing keeps the Mac awake) and process listing, each with explicit annotations.
- A JSON Lines audit log with argument truncation, redaction of secrets and size-based rotation.
- The `michelle` command with `status`, `passphrase set`, `tokens revoke-all`, `clients list`, `clients remove`, `unlock`, `stop` and `start`.
- The LaunchAgent `local.michelle.remote-control`, which keeps `claude remote-control` running through a pseudo-terminal wrapper that finds `claude` under nvm, and the LaunchAgent `local.michelle.server`.
- The launcher app `Michelle.app`, which starts the server so that macOS privacy permissions are granted to one named program, and `scripts/build-app.sh`, `scripts/install.sh` and `scripts/uninstall.sh`.
- A macOS installer package with a universal `Michelle.app` that embeds the server, a per-user setup command (`michelle-setup`, with `--uninstall`) and a release workflow that attaches the package to the GitHub Release.
- Discovery of Node.js 24 or later by the launcher, and overrides through `MICHELLE_NODE`, `MICHELLE_SERVER_ENTRY` and `~/Library/Application Support/Michelle/launcher.json`.
- Documentation in `README.md` and `docs/`, and the automated tests run by `npm test`.

[Unreleased]: https://github.com/x96x64/Michelle/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/x96x64/Michelle/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/x96x64/Michelle/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/x96x64/Michelle/releases/tag/v0.1.0
