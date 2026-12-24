# OAuth and Passphrase

## Endpoints

The server is both the resource server and the authorization server. Requests without a valid token receive 401 with
`WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp",
scope="michelle"`.

| Path | Method | Purpose |
| ---- | ------ | ------- |
| `/healthz` | GET, HEAD | Health check without authentication. GET returns `{"status":"ok","version":"<version>"}` and nothing else, and HEAD returns the same headers without a body; other methods get 405. |
| `/mcp` | POST | The MCP endpoint. A Bearer token is required. |
| `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` | GET | Protected Resource Metadata (RFC 9728). |
| `/.well-known/oauth-authorization-server` | GET | Authorization Server Metadata (RFC 8414), advertising S256, `authorization_code` and `refresh_token`, no client authentication and Client ID Metadata Document support. |
| `/oauth/register` | POST | Dynamic Client Registration (RFC 7591). The redirect URIs are checked at registration. |
| `/oauth/authorize` | GET, POST | The sign-in page, where you type the passphrase. |
| `/oauth/token` | POST | Code exchange and refresh. |
| `/oauth/revoke` | POST | Token revocation (RFC 7009). |
| `/static/authorize.css` | GET | The style sheet of the sign-in page, a separate file because the Content Security Policy allows only `'self'` styles. |

## Tokens and Grants

- PKCE with S256 is required. The `plain` method and a missing challenge are rejected.
- The `resource` parameter is required on the authorization request and on the token request, and it must equal
  `https://<host>/mcp` exactly, otherwise the server answers `invalid_target`. A token keeps its audience, which the MCP
  endpoint checks.
- Tokens are opaque 256-bit random values, and the database stores only their SHA-256 hashes. JWTs are not used, so that
  revocation takes effect immediately.
- An access token lasts 30 minutes and a refresh token 30 days. Each refresh issues a new refresh token and invalidates
  the old one. When an invalidated refresh token is used again, the whole token family is revoked.
- Gemini is the exception. Google's guide for connected apps asks authorization servers not to rotate refresh tokens, so
  for a client whose redirect URIs all belong to Google, a refresh returns the same refresh token and restarts its 30
  days. Reuse detection does not apply to these clients. Revocation, `michelle clients remove` and `michelle tokens
  revoke-all` withdraw their tokens like those of any other client.
- An authorization code lasts 60 seconds and can be used once.
- There is a single scope, `michelle`.
- Redirect URIs must match one of the following. The comparison is exact, and only the port of the loopback addresses
  may vary.
  - Claude: `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`.
  - ChatGPT and Codex: `https://chatgpt.com/connector_platform_oauth_redirect`, which ChatGPT uses because the server
    returns `iss`, and `https://chatgpt.com/connector/oauth/<id>`, its callback-specific form.
  - The Gemini app: `https://oauth-redirect.googleusercontent.com/r/<id>` and `/a/<id>`, and the same paths on
    `oauth-redirect-sandbox.googleusercontent.com` and `oauth-redirect-test.googleusercontent.com`, which are the six
    redirect URIs that Google lists for connected apps.
  - Antigravity: `https://antigravity.google/oauth-callback`.
  - Grok Build: `https://www.cursor.com/agents/mcp/oauth/callback`. The desktop app registers this URI together with
    `http://localhost:8787/callback`, which the loopback rule below already accepts.
  - Command-line clients: `http://localhost:<port>/callback`, `http://127.0.0.1:<port>/callback` and the same two hosts
    with the path `/oauth/callback`, which the Gemini CLI uses.
- For a Client ID Metadata Document, the server fetches the document from the `client_id` URL (HTTPS only, at most 64
  KiB, a 5 second timeout, and no connection to private addresses), requires that its `client_id` matches, and applies
  the same redirect URI allow list.

## Passphrase and Lockout

The passphrase has at least 12 characters and is set on the Mac with `michelle passphrase set`, which reads it without
echo. It is stored as a scrypt hash (N=2^17, r=8, p=1, 16-byte salt) and compared in constant time.

A client (by `client_id`) that fails five times in 15 minutes is locked for 15 minutes. Ten failures in 15 minutes, or
twenty in 24 hours, lock the whole sign-in page until `michelle unlock` is run on the Mac. A per-address limit of five
failures in 15 minutes applies only when `trustForwardedFor` is `true` in the configuration, and then `X-Forwarded-For`
is trusted only for connections from 127.0.0.1. The default is `false`. The sign-in form carries a CSRF token and shows
the client name, the host of the redirect URI and the requested scope.

## Browser Protections

The sign-in page sends `Content-Security-Policy: default-src 'none'; style-src 'self'; form-action 'self' <origin of the
redirect_uri>; frame-ancestors 'none'`, together with `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`,
`Cache-Control: no-store`, `Cross-Origin-Opener-Policy: same-origin` and a restrictive `Permissions-Policy`. The
`form-action` list is built for each request, because Chromium-based browsers apply it to the redirect that follows the
form POST. The origin of the validated redirect URI is added, and for the claude.ai and claude.com callbacks both
origins are added. `Strict-Transport-Security` is also sent, and token responses are `no-store`.

A request with an `Origin` header is accepted only from `https://claude.ai`, `https://claude.com`, the configured public
origin, `http://localhost:<port>` or `http://127.0.0.1:<port>`; other origins get 403, and a request without `Origin` is
allowed. The sign-in form POST is stricter: its `Origin` must be Michelle's own origin (`http://127.0.0.1:<port>` or the
public URL), and a missing or `null` origin is refused, with the received value written to `server.log`.

## Audit Log

Each tool call is written to `~/Library/Logs/Michelle/audit.log` as one JSON line with the time, the client, the tool,
the arguments, the result and the duration. Arguments are cut at 200 characters, the content of `write_file` and
`upload_file` is reduced to its length and hash, and values under keys such as `password`, `token`, `secret` and
`api_key`, and patterns such as `Bearer ...` and `sk-...`, are replaced with `[REDACTED]`. The server rotates the file
at 10 MiB and keeps five generations.
