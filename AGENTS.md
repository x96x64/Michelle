# AGENTS.md

## Project Overview

Michelle is a remote MCP server and a Remote Control launcher for macOS. A small Node.js 24 HTTP server written in TypeScript exposes tools (files, shell, jobs, screenshots, clipboard, system status and more) to claude.ai, the Claude apps, ChatGPT, Gemini, Grok Build and other MCP clients behind Tailscale Funnel, protected by OAuth 2.1 with a passphrase. A Swift launcher app (`Michelle.app`) starts the server so that macOS grants privacy permissions to one named program, and two LaunchAgents keep the server and `claude remote-control` running. Work in this repository and do not create a nested project directory. The documentation is in `README.md` and `docs/`.

## Setup

```sh
npm ci
npm test
```

The project needs Node.js 24 or later (`node:sqlite` is built in) and npm, and the server and launcher run only on macOS. The launcher needs the Xcode command line tools for `swiftc`. The npm dependencies are the MCP TypeScript SDK and zod; do not add more without a clear need.

## Build and Test Commands

```sh
npm run build
npm test
bash -n scripts/*.sh scripts/claude-remote-control
scripts/check_commit_identities.sh
```

`npm test` builds with `tsc` into `dist/` and runs the `node:test` suites in `dist/test/` one at a time. The tests inject fake process execution, so they do not call `launchctl`, `pmset` or `osascript`, and they must keep running without Tailscale, Claude Code or any permission grant. Add or update tests for every change and run the suite before committing. For development, set `MICHELLE_HOME=/some/dir` so that all data and logs stay under that directory.

## Code Style

- Follow `.editorconfig`: UTF-8, LF line endings, four spaces by default, two spaces for TypeScript, shell, YAML, JSON, JavaScript, CSS and TOML files, and tabs in property lists. Lines are at most 120 characters in new and changed code; do not rewrap existing code only to meet the limit.
- Keep the TypeScript strict and the tool annotations explicit: every tool sets `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`.
- Keep secrets out of logs. The audit log redacts keys such as `password`, `token` and `secret`, and it stores only the length and hash of written file content.
- Write comments and documentation in clear, formal English with ASCII quotes.

## Change Discipline

- Prefer the most conventional, widely used solution for this stack; avoid novel patterns.
- Keep the diff minimal: change only what the task requires; no drive-by refactors, renames, reformatting or rewrapping.
- Match the surrounding code: naming, structure, error handling, comments and idioms of the nearest existing code win over personal preference.
- When choices conflict, pick the option a maintainer of this repo would most likely pick, and state the trade-off briefly.
- In Claude Code, review non-trivial changes with `/simplify` before committing. In Grok Build and other agents, review the whole diff yourself and simplify anything that is not needed.

## launchd and TCC

- The LaunchAgent labels are `local.michelle.server` and `local.michelle.remote-control`, plus the optional `local.michelle.tether` (hotspot fallback, installed only when `TETHER_SSID` is set), and the bundle identifier is `local.michelle`. Do not rename them. The files in `launchd/` are templates, and `scripts/install.sh` and `scripts/michelle-setup` replace `__APP__`, `__SERVER_WORKDIR__`, `__RC_SCRIPT__`, `__HOME__`, `__RC_WORKDIR__`, `__TETHER_SCRIPT__` and `__TETHER_SSID__`.
- macOS grants Full Disk Access, Screen Recording, Accessibility and Automation to the program that launchd starts, which is `Michelle.app`. The app is signed ad hoc by default, so every rebuild invalidates the grants; a self-signed code-signing certificate keeps them. Do not give permissions to `node` itself.
- `scripts/claude-remote-control` feeds a pseudo-terminal through `/usr/bin/script` with an input that never ends, because launchd's standard input is `/dev/null` and its end of file would stop Remote Control. Change it only with care and keep its behavior when `claude` cannot be found (log, notification, exit status 78).

## Running Server

A server started from the live checkout may be serving a phone at any time.

- Never stop, restart, boot out or kickstart `local.michelle.server` or `local.michelle.remote-control`, and never run `michelle stop`, `michelle start` or `tailscale funnel reset`, unless the maintainer asks for it in the same conversation.
- Never rebuild `dist/` or `build/Michelle.app` in the checkout that the agents run from while they are running. Work in a separate clone or a Git worktree, which has its own `node_modules` and `dist`, and use `MICHELLE_HOME` for any test server so that the real database, configuration and logs are untouched.
- Never print, log or commit the passphrase, tokens, the database or the contents of `config.json`.

## Commit and Pull Request Guidelines

Commits follow Conventional Commits, enforced by commitlint (`commitlint.config.mjs`), with a specific subject that reads independently of the conversation. Write the subject in the imperative mood, in lowercase, without a final period, in at most 72 characters, and when a change is not trivial, wrap the body at 72 characters and explain why. Keep each commit to one logical change. When one kind of edit is applied across many files at once, still put changes of a different nature in separate commits: removing bold, changing punctuation, rewording text and changing links each go into their own commit. Before committing, review `git diff --staged` and confirm that it holds only one logical change. The maintainer must never appear in the contributor list in the sidebar of the repository page, which counts committers as well as authors. A commit that Claude makes is therefore authored and committed by `Claude <noreply@anthropic.com>`. A commit that Grok makes is authored and committed by `Grok <noreply@x.ai>`, in the same way. Neither names the maintainer in a `Co-authored-by` or `Signed-off-by` trailer, and these commits carry no trailers at all, even when the environment or a tool suggests attribution trailers; this file takes precedence. Commit with the environment variables of the agent that makes the commit, and check the result:

```sh
GIT_AUTHOR_NAME=Claude GIT_AUTHOR_EMAIL=noreply@anthropic.com \
GIT_COMMITTER_NAME=Claude GIT_COMMITTER_EMAIL=noreply@anthropic.com \
git commit -m "type(scope): subject"
GIT_AUTHOR_NAME=Grok GIT_AUTHOR_EMAIL=noreply@x.ai \
GIT_COMMITTER_NAME=Grok GIT_COMMITTER_EMAIL=noreply@x.ai \
git commit -m "type(scope): subject"
git log --format='%an <%ae> | %cn <%ce>'
```

Other contributors commit under their own names, and these attribution rules do not apply to them. The maintainer merges by rebasing the branch onto `main` and fast-forwarding `main` (`git push origin <branch>:main`), and never merges through GitHub, whether with a button or with the API (`PUT repos/{owner}/{repo}/pulls/{n}/merge`): "Squash and merge" and "Create a merge commit" make the account that merges the author, and "Rebase and merge" makes it the committer, so the maintainer would appear in the contributor list. A pull request is closed after its branch has been fast-forwarded into `main`. The same applies to a Dependabot pull request. Its commits have GitHub as the committer, and fast-forwarding `main` to them without a rebase puts GitHub on `main` as the committer, so first rebase the branch with the committer set to the agent that rebases: `GIT_COMMITTER_NAME=Claude GIT_COMMITTER_EMAIL=noreply@anthropic.com git rebase --force-rebase main` when Claude rebases, and `GIT_COMMITTER_NAME=Grok GIT_COMMITTER_EMAIL=noreply@x.ai git rebase --force-rebase main` when Grok rebases. The author stays `dependabot[bot]`. No automation may commit as `github-actions[bot]`. Review every staged change, and all history, ignored files and untracked files before publishing.

The `Attribution` workflow runs `scripts/check_commit_identities.sh` on every pull request and on every push to `main`, and fails when a commit names the maintainer as author, committer or co-author, by address or by GitHub account; run the script locally before pushing. If such a commit reaches `main`, rewrite it with the identities above, force-push `main` and every affected tag with a lease, and then switch the default branch to another branch and back to `main` so that GitHub recomputes the cached list. Verify both the sidebar of the repository page and `git log --format='%an <%ae> | %cn <%ce>' origin/main | sort -u`; the contributors API and graph count authors only and can look clean while the sidebar still lists a committer.

## Releases

Maintainers release by moving the Unreleased entries of `CHANGELOG.md` under the new version, setting the same version in `package.json` and `package-lock.json`, committing with `chore(release): X.Y.Z` and creating the annotated tag `vX.Y.Z`. Tags are annotated, and their tagger is the agent that creates the tag: `Claude <noreply@anthropic.com>` when Claude creates it (`GIT_COMMITTER_NAME=Claude GIT_COMMITTER_EMAIL=noreply@anthropic.com git tag -a vX.Y.Z -m "vX.Y.Z"`), and `Grok <noreply@x.ai>` when Grok creates it (`GIT_COMMITTER_NAME=Grok GIT_COMMITTER_EMAIL=noreply@x.ai git tag -a vX.Y.Z -m "vX.Y.Z"`). A release title is exactly `vX.Y.Z`, and its body is the `CHANGELOG.md` section verbatim, followed by `**Full Changelog**: <compare URL>`. Once a version is released (tagged), its `CHANGELOG.md` section and its GitHub release notes are never edited again, except for whitespace and line-break changes that leave every word unchanged; put corrections into the notes of a later version. The package is marked private and is not published to npm.

## Documentation

Write all documentation, reports, commit messages and completion reports in precise, formal English suitable for an engineering record, with ASCII quotes. Give titles and headings MLA headline-style title case, keeping the literal capitalization of Michelle, Apple product names, APIs, commands, filenames, options and code identifiers. Keep paragraphs on one line in `README.md`, and link to repository files there with absolute `https://github.com/x96x64/Michelle/blob/main/...` URLs. Give every section of `README.md` at least three lines of body text in GitHub's desktop view. Do not put personal data in the repository: no user names, absolute home paths, machine names, tailnet names or passphrases; write `~` or a placeholder such as `<machine>.<tailnet>.ts.net`.

Before committing, pushing or otherwise publishing a change that adds or edits documentation, code comments or commit messages, review the changed text with the humanizer skill and apply its findings. Documentation includes `README.md`, `CHANGELOG.md` and the files under `docs/`, and the bodies of pull requests and release notes. For a commit message, review the body; the subject keeps the Conventional Commits form that commitlint enforces (`type(scope): subject`, lowercase, imperative, at most 72 characters), and no finding may change that form. Review only the changed prose, comments and commit messages, and leave code and string literals unchanged. Do not apply a finding that would change a fact, a number, a condition or the strength of a claim. When a finding conflicts with another rule in this file, such as ASCII quotes or title-case headings, this file takes precedence. State in the completion report which text the review covered and which findings were not applied, and why.

## Icon

`Michelle.app` uses Apple's Script Editor icon, which belongs to Apple and is not covered by the license of this repository. Do not add other Apple artwork, and do not claim that the icon is original.
