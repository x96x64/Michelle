# Files and Paths

## Repository

| Path | Content |
| ---- | ------- |
| `src/server.ts` | HTTP server and routing. |
| `src/oauth/` | Metadata, client registration, client metadata documents, authorization, tokens, lockout, passphrase and redirect checks. |
| `src/mcp/` | MCP transport and tool registration with the MCP TypeScript SDK. |
| `src/tools/` | The tool implementations. |
| `src/audit.ts`, `src/db.ts`, `src/config.ts`, `src/paths.ts` | Audit log, SQLite database (`node:sqlite`), configuration and locations. |
| `src/cli.ts` | The `michelle` command. |
| `static/authorize.css` | Style of the sign-in page. |
| `launcher/` | Sources, `Info.plist` and the icon of `Michelle.app`. |
| `launchd/` | Templates of the LaunchAgent plists (server, Remote Control and the optional hotspot fallback). |
| `scripts/` | `claude-remote-control`, `michelle-tether-fallback`, `build-app.sh`, `build-pkg.sh`, `michelle-setup`, `install.sh`, `uninstall.sh`, `release-notes.mjs` and `check_commit_identities.sh`. |
| `installer/` | Welcome and conclusion pages of the installer package. |
| `test/` | `node:test` suites, run by `npm test`. |

## Outside the Repository

`scripts/install.sh` asks before each step that writes outside the repository.

| Path | Content |
| ---- | ------- |
| `~/Applications/Michelle.app` | The launcher app, with bundle identifier `local.michelle`, which receives the privacy grants. |
| `~/Library/LaunchAgents/local.michelle.server.plist` | The server agent (`RunAtLoad`, `KeepAlive`, `ProcessType` Interactive, output to `~/Library/Logs/Michelle/`). |
| `~/Library/LaunchAgents/local.michelle.remote-control.plist` | The Remote Control agent, with `WorkingDirectory` and `PATH` and `HOME` in its environment. |
| `~/Library/LaunchAgents/local.michelle.tether.plist` | The optional hotspot fallback agent, written only when `TETHER_SSID` is set. It sets `HOME` and `TETHER_SSID` and writes `tether.log`. |
| `~/Library/Application Support/Michelle/config.json` | Port, public URL, allowed origins, limits, the `chrome` launch settings and the `tools` and `paths` restrictions. |
| `~/Library/Application Support/Michelle/michelle.db` | SQLite database with clients, token hashes, the passphrase hash and failure records, with mode 0600. |
| `~/Library/Logs/Michelle/` | `server.log`, `audit.log`, `remote-control.log`, `launcher.log`, `remote-control-wrapper.log` and `tether.log`. |
| `~/.local/bin/michelle` | Symbolic link to the command. |
| Tailscale configuration | The Funnel setting made with `tailscale funnel`, stored by `tailscaled`. |
| Keychain | A self-signed code-signing certificate, only if you create one. |

The plists in `launchd/` are templates. The installer replaces `__APP__`, `__SERVER_WORKDIR__`, `__RC_SCRIPT__`,
`__HOME__`, `__RC_WORKDIR__`, `__TETHER_SCRIPT__` and `__TETHER_SSID__` and writes the result, so the repository path is written into the plist and no link under `~/.local/share` is needed. The working
directory of Remote Control defaults to the parent directory of the repository, because Claude Code does not remember
trust for a home directory; set `RC_WORKDIR=/path` to choose another. Setting `MICHELLE_HOME=/some/dir` keeps all data
and logs under that directory, which is meant for development.

## Installer Package

`scripts/build-pkg.sh` builds `build/release/Michelle-<version>.pkg`, which installs `/Applications/Michelle.app`. The
bundle holds the universal launcher and, under `Contents/Resources`, the compiled server (`app/dist/src`,
`app/static`, `app/package.json` and the production `app/node_modules`), `claude-remote-control`, the launchd
templates in `launchd/`, and `bin/michelle-setup`. It contains no `launcher.json` and no path of the build machine.
`michelle-setup` fills the templates with the app location (`__APP__`), the home folder as the server working
directory, and the bundled `claude-remote-control` as the Remote Control program.
