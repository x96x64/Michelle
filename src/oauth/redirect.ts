const FIXED = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://antigravity.google/oauth-callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
]);

/** ChatGPT uses a callback-specific URI when the authorization server does not return `iss`. */
const CHATGPT_CALLBACK = /^https:\/\/chatgpt\.com\/connector\/oauth\/(?!\.+$)[A-Za-z0-9._~-]{1,128}$/;

/** The Gemini connected apps platform sends the user back through Google's redirect relay. */
const GOOGLE_RELAY =
  /^https:\/\/oauth-redirect(-sandbox|-test)?\.googleusercontent\.com\/[ra]\/(?!\.+$)[A-Za-z0-9._~-]{1,256}$/;

/** The callback paths of Claude Code, Codex, the Gemini CLI and Grok Build on the loopback interface. */
const LOOPBACK_PATHS = new Set(["/callback", "/oauth/callback"]);

/** True for the redirect URIs of the Gemini connected apps platform. */
export function isGoogleRedirectUri(uri: unknown): boolean {
  return typeof uri === "string" && GOOGLE_RELAY.test(uri);
}

/** Exact-match allowlist; loopback callbacks may use any port. */
export function isAllowedRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2048) return false;
  if (FIXED.has(uri) || CHATGPT_CALLBACK.test(uri) || GOOGLE_RELAY.test(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== "http:") return false;
  if (u.hostname !== "localhost" && u.hostname !== "127.0.0.1") return false;
  if (u.username || u.password || u.search || u.hash) return false;
  if (!LOOPBACK_PATHS.has(u.pathname)) return false;
  // Require canonical form so that no odd variants slip through.
  const port = u.port ? `:${u.port}` : "";
  return uri === `http://${u.hostname}${port}${u.pathname}`;
}
