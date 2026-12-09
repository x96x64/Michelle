# Security Policy

## Supported Versions

Security fixes are made in the latest minor version only. Older versions are not patched; update by pulling the latest
release tag, running `npm ci`, and rebuilding and reinstalling `Michelle.app` with `scripts/install.sh`.

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |
| < 0.1   | No        |

## Reporting a Vulnerability

Do not open a public issue for a vulnerability. Report it privately through GitHub:
<https://github.com/x96x64/Michelle/security/advisories/new>.

Include the version or commit, the steps to reproduce the problem and its effect. You can expect an answer within a few
days. A fix is released together with a security advisory that credits the reporter, unless the reporter asks not to be
named.

## Scope

Michelle gives a remote client the ability to read and write files, run commands and operate the Mac as the installing
user, so the sign-in is the security boundary. It consists of OAuth 2.1 with PKCE (S256 only), a passphrase stored as a
scrypt hash, SHA-256 hashes of the tokens in a local SQLite database, lockout after failed attempts, Origin checks, and
an audit log with redaction. Reports about a bypass of any of these, about unsafe handling of redirect URIs or client
metadata documents (including requests to private addresses), about leaks of secrets into logs, and about the
installation scripts or the launcher are in scope. The tools themselves are meant to run commands and to access any file
the user can access, so that behavior alone is not a vulnerability. Problems in Tailscale, Claude, macOS or other
third-party software are out of scope; report them to their publishers.
