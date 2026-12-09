const FIXED = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);

/** Exact-match allowlist; loopback callbacks may use any port. */
export function isAllowedRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2048) return false;
  if (FIXED.has(uri)) return true;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== "http:") return false;
  if (u.hostname !== "localhost" && u.hostname !== "127.0.0.1") return false;
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.pathname !== "/callback") return false;
  // Require canonical form so that no odd variants slip through.
  const port = u.port ? `:${u.port}` : "";
  return uri === `http://${u.hostname}${port}/callback`;
}
