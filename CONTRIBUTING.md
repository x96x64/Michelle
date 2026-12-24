# Contributing

Thank you for helping with Michelle. This guide describes how to set up the project, what a change must contain and how
releases are made. Please read the [Code of Conduct](CODE_OF_CONDUCT.md) first. The conventions in this guide and in
[AGENTS.md](AGENTS.md) keep the repository consistent; they are deliberately flexible, and a pull request may propose a
better conventional form of any of them.

## Development Setup

Michelle needs macOS on Apple Silicon, Node.js 24 or later with npm, and the Xcode command line tools for the Swift
launcher. The server uses the macOS tools `launchctl`, `pmset`, `osascript` and `screencapture`, so it cannot be run on
other operating systems. The automated tests replace those tools with fakes, but they still use `/bin/zsh`.

```sh
git clone https://github.com/x96x64/Michelle.git
cd Michelle
npm ci
npm test
```

Use a separate clone or a Git worktree for development, and set `MICHELLE_HOME=/some/dir` when you start a test server,
so that your real configuration, database and logs are not touched. Do not stop, restart or rebuild an installation that
is serving requests while you work.

## Tests and Style

```sh
npm test
bash -n scripts/*.sh scripts/claude-remote-control
```

`npm test` compiles the TypeScript with `tsc` and runs the `node:test` suites one at a time. The tests need neither the
network, Tailscale, Claude Code nor any macOS permission. Add or update tests for every change, and run the whole suite
before you open a pull request. The `.editorconfig` file sets the indentation: four spaces by default and two spaces for
TypeScript, shell, YAML, JSON, JavaScript, CSS and TOML files. Lines are at most 120 characters in new and changed code;
do not rewrap existing code only to meet the limit.

## Commit Messages

Commits follow [Conventional Commits 1.0](https://www.conventionalcommits.org/en/v1.0.0/): `type(scope): subject`. The
types are `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore` and `revert`. Write the
subject in the imperative mood, in lowercase, without a final period, in at most 72 characters. When a change is not
trivial, wrap the body at 72 characters and explain why. Mark a breaking change with `!` after the type. Examples:

```text
feat(tools): add a tool that lists open ports
fix(oauth): reject a redirect_uri with a userinfo part
docs: describe the Funnel setup
ci: pin the checkout action
feat(cli)!: rename the unlock command
```

CI checks the messages of every pull request with commitlint. Commit under your own name. Only the maintainer's own
work done with Claude is committed with `Claude <noreply@anthropic.com>` as both the author and the committer, and work
done with Grok is committed with `Grok <noreply@x.ai>` in the same way, so that the maintainer never appears in the
contributor list; `AGENTS.md` describes that rule and the rules for merging.

## Branches and Pull Requests

1. Create a branch from `main`, for example `feat/open-ports`.
2. Keep each commit to one logical change.
3. Update `README.md`, `docs/` and the section Unreleased of `CHANGELOG.md` with every change of behavior.
4. Open a pull request against `main`. CI must pass (build, tests, commitlint and the Attribution check) before it is
   merged.

## Reporting Problems

Open an issue at <https://github.com/x96x64/Michelle/issues> with the commit or version you run, the macOS and Node.js
versions, what you did and the relevant lines of the logs in `~/Library/Logs/Michelle/`. Logs can contain file paths and
command lines, so remove what you cannot share, and never post a passphrase, a token or the contents of `config.json`.
Report vulnerabilities as described in [SECURITY.md](SECURITY.md), not in an issue.

## Changelog and Release Notes

- The release notes of a version are its `CHANGELOG.md` section, verbatim, followed by a blank line and the line
  `**Full Changelog**: <compare URL>`, taken from the link reference of that version.
- Record every user-visible change in its category (Added, Changed, Deprecated, Removed, Fixed, Security) in concise,
  general language, and for a breaking change say what to do to migrate.
- Once a version is released (tagged), its `CHANGELOG.md` section and its GitHub release notes are never edited again,
  except for whitespace and line-break changes that leave every word unchanged. Put a correction into the notes of a
  later version.

## Documentation

Write documentation in clear, formal English with ASCII quotes, and give titles and headings MLA headline-style title
case, keeping the literal capitalization of commands, options, file names and code identifiers. Every section of the
README, of this guide, of `SECURITY.md` and of the pages in `docs/` has at least three lines of text at desktop width,
which is about 300 characters of prose. Do not put user names, absolute home paths, machine names or tailnet names into
documentation or examples; use `~` and placeholders instead.

## Releases

Maintainers move the Unreleased entries of the changelog under the new version, set the version in `package.json` and
`package-lock.json`, commit with `chore(release): X.Y.Z`, create the annotated tag `vX.Y.Z` and push the tag, and then
publish a GitHub Release whose notes are described above. Pushing the tag starts the workflow
`.github/workflows/release.yml`, which runs the tests, builds the installer package with `scripts/build-pkg.sh`, and
creates the GitHub Release with the package attached. Michelle is not published to npm; users install the package or
build from a clone of the repository.

## License

Contributions are accepted under the [MIT License](https://github.com/x96x64/Michelle/blob/main/LICENSE) that covers the
project. By opening a pull request, you agree that your contribution is licensed under it.
