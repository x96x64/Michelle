# Tools

## Annotations

Each tool has a title and sets all four annotations explicitly. In the tables, RO means `readOnlyHint`, D
`destructiveHint`, I `idempotentHint` and OW `openWorldHint`. File tools require absolute paths and expand `~`. Michelle
does not restrict paths by default, because the only user is the owner of the Mac, but every call is recorded in the audit log. The optional `paths.allowedRoots` setting described below restricts the file tools.

## Disabling Tools

The `tools.disabled` array in `config.json` lists tools that the server does not register at all, so that `tools/list`
does not show them and a call by name fails as an unknown tool. For example, `{"tools": {"disabled": ["run_osascript",
"kill_process"]}}` removes both tools. Names that match no tool are ignored, and the server logs them once at startup.
A value of the wrong type is ignored as a whole, and the server starts with every tool enabled.

## Restricting File Paths

The `paths.allowedRoots` array in `config.json` lists directories, for example `{"paths": {"allowedRoots": ["~/Projects"]}}`.
When it is empty (the default) nothing is restricted. When it is set, `read_file`, `write_file`, `edit_file`,
`list_directory`, `move_path`, `copy_path`, `trash_path`, `search_files`, `download_file`, `upload_file` and `stat_path`
reject every path outside the roots, and so do the `cwd` arguments of `run_command`, `start_job` and `claude_run`. The
check expands `~` and relative segments and resolves symbolic links with `realpath` before it compares paths; for a
target that does not exist yet, it resolves the nearest existing ancestor and follows a dangling link. A symbolic link
inside a root that points outside it is therefore rejected, even for `trash_path` and `stat_path`.

This setting is not a sandbox. `run_command`, `start_job`, `claude_run` and `run_osascript` run arbitrary programs, and
they can read and write any path that the account can reach, whatever their `cwd` is. To get a real boundary, also list
them, and the other tools that can start programs, in `tools.disabled`. Treat `paths.allowedRoots` as protection against
mistakes in file operations, not against a hostile client.

## Rate Limiting

The `limits.toolCallsPerMinute` number in `config.json` limits how many tool calls one OAuth access token may make in
any 60-second window. The default 0 turns the limit off. A call beyond the limit is not run; it returns a tool error
that says the rate limit was exceeded, and the audit log records it as an error. The counters are kept in memory, so a
restart of the server resets them, and a new access token obtained by a refresh starts with an empty counter. A value
that is not a non-negative integer is ignored, and the limit stays off.

## Files

| Tool | Purpose | RO | D | I | OW |
| ---- | ------- | -- | - | - | -- |
| `read_file` | Read text, optionally a range of lines | true | false | true | false |
| `stat_path` | Report the type, size, octal mode, timestamps and symlink target of a path; `follow_symlinks` describes the target instead | true | false | true | false |
| `write_file` | Write a file; replacing an existing file needs `overwrite: true` | false | true | true | false |
| `edit_file` | Replace a unique string | false | true | false | false |
| `list_directory` | List a directory with limits on depth and count | true | false | true | false |
| `move_path` | Move or rename | false | true | false | false |
| `copy_path` | Copy | false | false | false | false |
| `trash_path` | Move to the Trash through Finder; nothing is deleted permanently | false | true | false | false |
| `search_files` | Search names and contents, using `rg` when it is installed | true | false | true | false |
| `download_file` | Return a binary file as base64 (up to 10 MiB) | true | false | true | false |
| `upload_file` | Write a base64 binary (up to 10 MiB) | false | true | true | false |

## Commands and Jobs

| Tool | Purpose |
| ---- | ------- |
| `run_command` | Run a command synchronously with `/bin/zsh -lc` (60 seconds by default, 600 at most, output capped at 256 KiB). |
| `start_job`, `get_job_output`, `stop_job`, `list_jobs` | Run commands in the background and read their output. `start_job` accepts `env` (merged over the server environment) and `timeout_sec` (capped at `limits.commandMaxTimeoutSec`); a job that reaches its timeout is terminated like `stop_job` and gets the status `timed_out`. Its stdin is closed unless `stdin=true` is passed, which keeps the pipe open for `send_input`. |
| `send_input` | Write text to the stdin of a running job that was started with `stdin=true`, optionally closing it with `close_stdin=true`. It fails when the job is not running, was started without `stdin=true` or has its stdin closed. It is destructive and open-world, like `start_job`, because it drives an arbitrary process; the audit log stores only the length and hash of the text, and only the names of the `env` variables. |
| `claude_run`, `claude_job_result` | Run `claude -p` asynchronously in a chosen directory and fetch the result. `permission_mode` accepts `manual`, `acceptEdits`, `plan`, `dontAsk` and `auto`; when omitted it is `auto`, because the job runs unattended and a mode that asks for approval would only deny tools. This matches the `--permission-mode auto` of the Remote Control wrapper. |
| `list_processes`, `kill_process` | List processes and stop one (SIGTERM by default). |

## Remote Control

`remote_control_status`, `remote_control_start`, `remote_control_restart` and `remote_control_stop` use `launchctl` to
inspect and control the agent `local.michelle.remote-control`. Only the status tool is read-only, and stopping and
restarting are destructive.

## Mac and Status

`start_chrome` checks for a process named `Google Chrome` with `pgrep -x`. When Chrome is not running, it launches it
and polls for up to 15 seconds. The optional `chrome` object in `config.json` sets `launch` (`"open"` by default, or
`"direct"`), `profileDirectory` (for example `"Profile 1"`) and `appPath` (`/Applications/Google Chrome.app` by
default). With `"open"` the tool runs `/usr/bin/open -a <appPath>` and adds `--args --profile-directory=<dir>` when a
profile is set. With `"direct"` it starts `<appPath>/Contents/MacOS/Google Chrome` detached, in its own process group,
so that Chrome survives a restart of the server. If `"open"` does not produce a Chrome process within the wait, the tool
falls back once to the direct launch and reports it. The `profileDirectory` argument of the tool overrides the
configured profile.

| Tool | Purpose |
| ---- | ------- |
| `take_screenshot` | Capture the screen as PNG with `screencapture`. |
| `get_clipboard`, `set_clipboard` | Read and write the clipboard. |
| `open_target` | Open a URL or an app with `open`. |
| `start_chrome` | Make sure Google Chrome is running (launching it if needed) before Claude in Chrome tools are used. |
| `run_osascript` | Run AppleScript or JXA. |
| `show_notification` | Show a notification. |
| `system_status` | Report the battery, power, sleep prevention, whether Amphetamine is running, the network, Tailscale and Funnel, and disk use. |

`system_status` reads sleep prevention from the `PreventUserIdleSystemSleep` assertions in `pmset -g assertions` and
from `SleepDisabled` in `pmset -g`. When none is active, it adds a warning to `warnings`, because a sleeping Mac cannot
be reached.
