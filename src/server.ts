import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { AuditLog, type AuditOptions } from "./audit.js";
import { type Config, effectiveBaseUrl, loadConfig } from "./config.js";
import type { AppCtx, Deps } from "./context.js";
import { openDb } from "./db.js";
import { createMcpServer, unknownDisabledTools } from "./mcp/server.js";
import { ClientRegistry, type MetadataFetcher, OAuthError, defaultMetadataFetcher } from "./oauth/clients.js";
import {
  PAGE_HEADERS,
  authorizationServerMetadata,
  handleAuthorize,
  handleRegister,
  handleRevoke,
  handleToken,
  protectedResourceMetadata,
  serveCss,
} from "./oauth/http.js";
import { Lockout } from "./oauth/lockout.js";
import { TokenStore } from "./oauth/tokens.js";
import { type Dirs, resolveDirs } from "./paths.js";
import { findExecutable, realExec, realSpawn, realSpawnDetached, resolveClaude } from "./platform.js";
import { RateLimiter } from "./ratelimit.js";
import { JobManager } from "./tools/jobs.js";
import { HttpError, SERVER_VERSION, readBody, sendJson } from "./util.js";

const MAX_MCP_BODY = 16 * 1024 * 1024;
const SESSION_IDLE_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 100;

export function defaultDeps(): Deps {
  return {
    exec: realExec,
    spawnClaude: realSpawn,
    resolveClaude: () => resolveClaude(),
    findExecutable: (n) => findExecutable(n),
    kill: (pid, sig) => process.kill(pid, sig),
    tailscaleExists: (p) => fs.existsSync(p),
    spawnDetached: realSpawnDetached,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

export interface MichelleOptions {
  dirs?: Dirs;
  config?: Config;
  deps?: Partial<Deps>;
  fetchMetadata?: MetadataFetcher;
  audit?: AuditOptions;
  now?: () => number;
  log?: (msg: string) => void;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  clientId: string;
  lastSeen: number;
}

export interface Michelle {
  ctx: AppCtx;
  http: http.Server;
  listen(): Promise<{ port: number; baseUrl: string }>;
  close(): Promise<void>;
}

export function createMichelle(opts: MichelleOptions = {}): Michelle {
  const dirs = opts.dirs ?? resolveDirs();
  const config = opts.config ?? loadConfig(dirs);
  const db = openDb(dirs);
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((m: string) => console.log(`[${new Date().toISOString()}] ${m}`));
  let base = effectiveBaseUrl(config);
  let localOrigin = `http://127.0.0.1:${config.port}`;
  const deps: Deps = { ...defaultDeps(), ...opts.deps };
  const ctx: AppCtx = {
    dirs,
    config,
    db,
    deps,
    registry: new ClientRegistry(db, opts.fetchMetadata ?? defaultMetadataFetcher, now),
    tokens: new TokenStore(db, now),
    lockout: new Lockout(db, now),
    audit: new AuditLog(path.join(dirs.logs, "audit.log"), opts.audit),
    jobs: new JobManager(),
    rateLimiter: new RateLimiter(now),
    baseUrl: () => base,
    resource: () => `${base}/mcp`,
    log,
  };
  const unknownDisabled = unknownDisabledTools(ctx);
  if (unknownDisabled.length > 0) {
    log(`Michelle ignores unknown names in tools.disabled: ${unknownDisabled.map((n) => JSON.stringify(n.slice(0, 100))).join(", ")}`);
  }
  const sessions = new Map<string, Session>();

  const allowedOrigin = (origin: string): boolean => {
    if (origin === "https://claude.ai" || origin === "https://claude.com") return true;
    if (origin === new URL(base).origin) return true;
    if (config.allowedOrigins.includes(origin)) return true;
    return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin);
  };

  /** The sign-in form posts back to Michelle itself, so only Michelle's own origins may submit it. */
  const issuerOrigins = (): Set<string> => {
    const s = new Set([localOrigin]);
    if (config.publicUrl) s.add(new URL(config.publicUrl).origin);
    return s;
  };

  const wwwAuth = (invalid: boolean): string =>
    `Bearer ${invalid ? 'error="invalid_token", ' : ""}resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="michelle"`;

  function unauthorized(res: http.ServerResponse, invalid: boolean): void {
    sendJson(res, 401, { error: "unauthorized", error_description: "Bearer token required" }, { "WWW-Authenticate": wwwAuth(invalid) });
  }

  async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const authz = req.headers.authorization ?? "";
    const m = /^Bearer\s+(\S+)$/i.exec(authz);
    if (!m) return unauthorized(res, false);
    const auth = ctx.tokens.verifyAccess(m[1], ctx.resource());
    if (!auth) return unauthorized(res, true);
    // The MCP transport passes this to the tool handlers, which key the rate limit on the token.
    (req as http.IncomingMessage & { auth?: AuthInfo }).auth = { token: m[1], clientId: auth.clientId, scopes: [] };

    if (req.method !== "POST" && req.method !== "DELETE") {
      return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST, DELETE" });
    }
    const sid = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;

    if (req.method === "DELETE") {
      const s = sessionId ? sessions.get(sessionId) : undefined;
      if (!s || s.clientId !== auth.clientId) return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
      await s.transport.handleRequest(req, res);
      return;
    }

    const raw = await readBody(req, MAX_MCP_BODY);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
    }

    if (sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      if (s.clientId !== auth.clientId) return sendJson(res, 403, { jsonrpc: "2.0", error: { code: -32002, message: "Session belongs to another client" }, id: null });
      s.lastSeen = now();
      await s.transport.handleRequest(req, res, body);
      return;
    }
    if (!isInitializeRequest(body)) {
      return sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "Missing Mcp-Session-Id; send initialize first" }, id: null });
    }
    if (sessions.size >= MAX_SESSIONS) sweep(true);
    const client = ctx.registry.get(auth.clientId);
    const label = `${client?.client_name ?? "unknown"} (client_id ${auth.clientId.slice(0, 8)}…)`;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, clientId: auth.clientId, lastSeen: now() });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    const mcp = createMcpServer(ctx, label);
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  function sweep(force = false): void {
    const cutoff = now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) {
      if (s.lastSeen < cutoff || (force && sessions.size >= MAX_SESSIONS)) {
        sessions.delete(id);
        void s.transport.close().catch(() => undefined);
      }
    }
  }
  const sweeper = setInterval(() => sweep(), 5 * 60 * 1000);
  sweeper.unref();

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://placeholder");
    const p = url.pathname;
    const method = req.method ?? "GET";
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Strict-Transport-Security", "max-age=31536000");

    const origin = req.headers.origin;
    if (p === "/oauth/authorize" && method === "POST" && (typeof origin !== "string" || !issuerOrigins().has(origin))) {
      log(`Michelle rejected sign-in form POST: Origin ${JSON.stringify(typeof origin === "string" ? origin.slice(0, 200) : null)}`);
      return sendJson(res, 403, { error: "forbidden", error_description: "Origin not allowed" });
    }
    if (origin !== undefined) {
      if (typeof origin !== "string" || !allowedOrigin(origin)) {
        log(`Michelle rejected ${method} ${p.slice(0, 100)}: Origin ${JSON.stringify(String(origin).slice(0, 200))}`);
        return sendJson(res, 403, { error: "forbidden", error_description: "Origin not allowed" });
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
    }
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID",
        "Access-Control-Max-Age": "600",
      });
      return void res.end();
    }

    if (p === "/healthz") {
      // Unauthenticated on purpose, so that it reveals only that the server answers and its version.
      if (method !== "GET" && method !== "HEAD") {
        return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD", "Cache-Control": "no-store" });
      }
      return sendJson(res, 200, { status: "ok", version: SERVER_VERSION }, { "Cache-Control": "no-store" });
    }
    if (p === "/mcp") return handleMcp(req, res);
    if ((p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") && method === "GET") {
      return sendJson(res, 200, protectedResourceMetadata(ctx), { "Cache-Control": "no-store" });
    }
    if (p === "/.well-known/oauth-authorization-server" && method === "GET") {
      return sendJson(res, 200, authorizationServerMetadata(ctx), { "Cache-Control": "no-store" });
    }
    if (p === "/oauth/register" && method === "POST") return handleRegister(ctx, req, res);
    if (p === "/oauth/authorize" && (method === "GET" || method === "POST")) return handleAuthorize(ctx, req, res, url);
    if (p === "/oauth/token" && method === "POST") return handleToken(ctx, req, res);
    if (p === "/oauth/revoke" && method === "POST") return handleRevoke(ctx, req, res);
    if (p === "/static/authorize.css" && method === "GET") return serveCss(res);
    sendJson(res, 404, { error: "not_found" }, { "Cache-Control": "no-store" });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (e instanceof HttpError) return sendJson(res, e.status, { error: "invalid_request", error_description: e.message });
      if (e instanceof OAuthError) return sendJson(res, e.status, { error: e.code, error_description: e.message });
      log(`Michelle request error: ${(e as Error).stack ?? e}`);
      sendJson(res, 500, { error: "server_error" });
    });
  });
  server.requestTimeout = 5 * 60 * 1000;

  return {
    ctx,
    http: server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          const port = (server.address() as AddressInfo).port;
          base = effectiveBaseUrl(config, port);
          localOrigin = `http://127.0.0.1:${port}`;
          resolve({ port, baseUrl: base });
        });
      }),
    close: async () => {
      clearInterval(sweeper);
      ctx.jobs.stopAll();
      for (const s of sessions.values()) void s.transport.close().catch(() => undefined);
      sessions.clear();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      db.close();
    },
  };
}

export { PAGE_HEADERS };
