import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import type { AppCtx } from "../context.js";
import { HttpError, Mutex, randomToken, readBody, safeEqual, sendJson, sha256B64Url } from "../util.js";
import { OAuthError } from "./clients.js";
import { hasPassphrase, checkPassphrase } from "./passphrase.js";
import { isAllowedRedirectUri, isGoogleRedirectUri } from "./redirect.js";
import { SCOPE } from "./tokens.js";

const passphraseGate = new Mutex();

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

export const PAGE_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000",
};

const CLAUDE_ORIGINS = ["https://claude.ai", "https://claude.com"];

/**
 * CSP for the sign-in form. Chromium applies form-action to the redirect that follows the form
 * POST, so the redirect_uri's origin (already validated) must be allowed alongside 'self'.
 * claude.ai and claude.com may redirect to each other, so either one allows both.
 */
export function signInFormCsp(redirectUri: string): string {
  const origin = new URL(redirectUri).origin;
  const targets = CLAUDE_ORIGINS.includes(origin) ? CLAUDE_ORIGINS : [origin];
  return `default-src 'none'; style-src 'self'; form-action 'self' ${targets.join(" ")}; frame-ancestors 'none'`;
}

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function oauthError(res: ServerResponse, status: number, error: string, description: string): void {
  sendJson(res, status, { error, error_description: description }, NO_STORE);
}

// ---- metadata ---------------------------------------------------------------

export function protectedResourceMetadata(ctx: AppCtx) {
  return {
    resource: ctx.resource(),
    authorization_servers: [ctx.baseUrl()],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Michelle",
  };
}

export function authorizationServerMetadata(ctx: AppCtx) {
  const b = ctx.baseUrl();
  return {
    issuer: b,
    authorization_endpoint: `${b}/oauth/authorize`,
    token_endpoint: `${b}/oauth/token`,
    registration_endpoint: `${b}/oauth/register`,
    revocation_endpoint: `${b}/oauth/revoke`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

// ---- DCR --------------------------------------------------------------------

export async function handleRegister(ctx: AppCtx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8"));
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return oauthError(res, 400, "invalid_client_metadata", "Body must be JSON");
  }
  try {
    const rec = ctx.registry.register(body);
    sendJson(res, 201, rec, NO_STORE);
  } catch (e) {
    if (e instanceof OAuthError) return oauthError(res, e.status, e.code, e.message);
    throw e;
  }
}

// ---- authorize --------------------------------------------------------------

interface AuthParams {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  scope: string;
  state: string;
}

function parseForm(raw: string): URLSearchParams {
  return new URLSearchParams(raw);
}

function clientIp(ctx: AppCtx, req: IncomingMessage): string | undefined {
  if (!ctx.config.trustForwardedFor) return undefined;
  const remote = req.socket.remoteAddress ?? "";
  if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") return undefined;
  const xff = req.headers["x-forwarded-for"];
  const v = Array.isArray(xff) ? xff.join(",") : xff;
  if (!v) return undefined;
  const parts = v.split(",").map((s) => s.trim()).filter(Boolean);
  // The right-most entry is the one added by our single trusted proxy.
  return parts[parts.length - 1];
}

function redirectWithError(ctx: AppCtx, res: ServerResponse, redirectUri: string, state: string, error: string, description: string): void {
  const u = new URL(redirectUri);
  u.searchParams.set("error", error);
  u.searchParams.set("error_description", description);
  if (state) u.searchParams.set("state", state);
  u.searchParams.set("iss", ctx.baseUrl());
  res.writeHead(302, { Location: u.toString(), ...PAGE_HEADERS });
  res.end();
}

function renderPage(res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>Michelle</title><link rel="stylesheet" href="/static/authorize.css"></head><body><main>${body}</main></body></html>`;
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(html), ...PAGE_HEADERS, ...extra });
  res.end(html);
}

function errorPage(res: ServerResponse, status: number, message: string): void {
  renderPage(res, status, `<h1>Michelle</h1><p class="error">${esc(message)}</p>`);
}

/**
 * Validates client and redirect_uri (errors must not redirect), then the rest of the request
 * (errors redirect back to the client). Returns params or null when a response was sent.
 */
async function validateAuthRequest(ctx: AppCtx, q: URLSearchParams, res: ServerResponse) {
  const clientId = q.get("client_id") ?? "";
  const redirectUri = q.get("redirect_uri") ?? "";
  let client;
  try {
    client = await ctx.registry.resolve(clientId);
  } catch (e) {
    if (e instanceof OAuthError) {
      errorPage(res, 400, `Invalid client: ${e.message}`);
      return null;
    }
    throw e;
  }
  if (!isAllowedRedirectUri(redirectUri) || !client.redirect_uris.includes(redirectUri)) {
    errorPage(res, 400, "The redirect_uri is not allowed for this client.");
    return null;
  }
  const state = q.get("state") ?? "";
  const fail = (error: string, d: string) => {
    redirectWithError(ctx, res, redirectUri, state, error, d);
    return null;
  };
  if (q.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
  const challenge = q.get("code_challenge");
  if (!challenge) return fail("invalid_request", "code_challenge is required");
  if (q.get("code_challenge_method") !== "S256") return fail("invalid_request", "code_challenge_method must be S256");
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request", "invalid code_challenge");
  const resource = q.get("resource");
  if (!resource) return fail("invalid_target", "resource is required");
  if (resource !== ctx.resource()) return fail("invalid_target", "resource does not match this server");
  const scope = q.get("scope") || SCOPE;
  if (scope.split(" ").some((s) => s !== SCOPE)) return fail("invalid_scope", "only the michelle scope is supported");
  const params: AuthParams = { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, resource, scope: SCOPE, state };
  return { params, client };
}

function renderForm(ctx: AppCtx, res: ServerResponse, p: AuthParams, clientName: string, csrf: string, message?: string, status = 200): void {
  const host = new URL(p.redirect_uri).host;
  const hidden = (["client_id", "redirect_uri", "code_challenge", "resource", "scope", "state"] as const)
    .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`)
    .join("");
  const secure = ctx.baseUrl().startsWith("https:") ? "; Secure" : "";
  const body =
    `<h1>Michelle</h1>` +
    `<p><strong>${esc(clientName)}</strong> wants to access this Mac.</p>` +
    `<dl><dt>Redirect host</dt><dd>${esc(host)}</dd><dt>Scope</dt><dd>${esc(p.scope)}</dd></dl>` +
    (message ? `<p class="error">${esc(message)}</p>` : "") +
    `<form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="csrf" value="${esc(csrf)}">` +
    `<label for="passphrase">Passphrase</label>` +
    `<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" autofocus required>` +
    `<div class="buttons"><button type="submit" name="decision" value="approve">Approve</button>` +
    `<button type="submit" name="decision" value="deny" formnovalidate class="secondary">Deny</button></div></form>`;
  renderPage(res, status, body, {
    "Content-Security-Policy": signInFormCsp(p.redirect_uri),
    "Set-Cookie": `michelle_csrf=${csrf}; HttpOnly; SameSite=Strict; Path=/oauth/authorize; Max-Age=900${secure}`,
  });
}

function cookie(req: IncomingMessage, name: string): string {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

export async function handleAuthorize(ctx: AppCtx, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (req.method === "GET") {
    const v = await validateAuthRequest(ctx, url.searchParams, res);
    if (!v) return;
    if (!hasPassphrase(ctx.db)) return errorPage(res, 503, "No passphrase is set. Run `michelle passphrase set` on the Mac first.");
    return renderForm(ctx, res, v.params, v.client.client_name, randomToken());
  }
  // POST
  const form = parseForm((await readBody(req, 16 * 1024)).toString("utf8"));
  const csrf = form.get("csrf") ?? "";
  const cookieCsrf = cookie(req, "michelle_csrf");
  if (!csrf || !cookieCsrf || !safeEqual(csrf, cookieCsrf)) return errorPage(res, 403, "Invalid or missing CSRF token. Reload the page and try again.");
  // The form carries only the validated parameters; these two were checked on GET and are fixed.
  form.set("response_type", "code");
  form.set("code_challenge_method", "S256");
  const v = await validateAuthRequest(ctx, form, res);
  if (!v) return;
  const { params, client } = v;
  if (form.get("decision") === "deny") {
    return redirectWithError(ctx, res, params.redirect_uri, params.state, "access_denied", "The request was denied");
  }
  if (!hasPassphrase(ctx.db)) return errorPage(res, 503, "No passphrase is set. Run `michelle passphrase set` on the Mac first.");
  const ip = clientIp(ctx, req);
  const pass = form.get("passphrase") ?? "";
  // Serialize attempts so that each one sees the failures recorded by the previous ones.
  const outcome = await passphraseGate.run(async () => {
    const lock = ctx.lockout.check(client.client_id, ip);
    if (lock) return lock;
    if (!pass || pass.length > 1024 || !(await checkPassphrase(ctx.db, pass))) {
      ctx.lockout.recordFailure(client.client_id, ip);
      return "failed" as const;
    }
    return "ok" as const;
  });
  if (outcome === "failed") {
    ctx.log(`Authorization failed for client ${client.client_id.slice(0, 8)}`);
    return renderForm(ctx, res, params, client.client_name, csrf, "Incorrect passphrase.", 401);
  }
  if (outcome !== "ok") {
    const msg =
      outcome === "global"
        ? "Sign-in is locked after repeated failures. Run `michelle unlock` on the Mac."
        : "Too many failed attempts. Try again in 15 minutes.";
    return renderForm(ctx, res, params, client.client_name, csrf, msg, 429);
  }
  const code = ctx.tokens.createCode({
    clientId: client.client_id,
    redirectUri: params.redirect_uri,
    codeChallenge: params.code_challenge,
    resource: params.resource,
    scope: params.scope,
  });
  const u = new URL(params.redirect_uri);
  u.searchParams.set("code", code);
  if (params.state) u.searchParams.set("state", params.state);
  u.searchParams.set("iss", ctx.baseUrl());
  ctx.log(`Michelle authorized client ${client.client_id.slice(0, 8)} (${client.client_name})`);
  res.writeHead(302, { Location: u.toString(), ...PAGE_HEADERS });
  res.end();
}

// ---- token / revoke ---------------------------------------------------------

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return parseForm((await readBody(req, 16 * 1024)).toString("utf8"));
}

export async function handleToken(ctx: AppCtx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const f = await readForm(req);
  const grant = f.get("grant_type");
  const clientId = f.get("client_id") ?? "";
  const resource = f.get("resource");
  if (!resource) return oauthError(res, 400, "invalid_target", "resource is required");
  if (resource !== ctx.resource()) return oauthError(res, 400, "invalid_target", "resource does not match this server");
  if (!clientId) return oauthError(res, 400, "invalid_client", "client_id is required");

  if (grant === "authorization_code") {
    const code = f.get("code") ?? "";
    const verifier = f.get("code_verifier") ?? "";
    const redirectUri = f.get("redirect_uri") ?? "";
    if (!code) return oauthError(res, 400, "invalid_request", "code is required");
    if (!verifier) return oauthError(res, 400, "invalid_request", "code_verifier is required");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError(res, 400, "invalid_grant", "invalid code_verifier");
    const c = ctx.tokens.consumeCode(code);
    if (!c.ok) return oauthError(res, 400, "invalid_grant", "Invalid, expired or already used authorization code");
    if (c.clientId !== clientId || c.redirectUri !== redirectUri || c.resource !== resource) {
      return oauthError(res, 400, "invalid_grant", "Code does not match client, redirect_uri or resource");
    }
    if (!safeEqual(sha256B64Url(verifier), c.codeChallenge)) return oauthError(res, 400, "invalid_grant", "PKCE verification failed");
    const tokens = ctx.tokens.issue({ clientId, familyId: c.familyId, resource, scope: c.scope });
    return sendJson(res, 200, tokens, NO_STORE);
  }
  if (grant === "refresh_token") {
    const rt = f.get("refresh_token") ?? "";
    if (!rt) return oauthError(res, 400, "invalid_request", "refresh_token is required");
    // Google's guide for connected apps asks for refresh tokens that are not rotated, so Gemini clients keep theirs.
    const keep = ctx.registry.get(clientId)?.redirect_uris.every(isGoogleRedirectUri) ?? false;
    const r = ctx.tokens.rotate(rt, clientId, resource, keep);
    if (!r.ok) return oauthError(res, 400, "invalid_grant", "Invalid, expired or revoked refresh token");
    return sendJson(res, 200, r.tokens, NO_STORE);
  }
  return oauthError(res, 400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

export async function handleRevoke(ctx: AppCtx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const f = await readForm(req);
  const token = f.get("token");
  if (token) ctx.tokens.revoke(token, f.get("client_id") ?? undefined);
  res.writeHead(200, { "Content-Length": "0", ...NO_STORE });
  res.end();
}

export function serveCss(res: ServerResponse): void {
  const css = fs.readFileSync(new URL("../../../static/authorize.css", import.meta.url));
  res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", "Content-Length": css.length, ...PAGE_HEADERS, "Cache-Control": "public, max-age=3600" });
  res.end(css);
}
