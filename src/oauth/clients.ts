import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import type { Db } from "../db.js";
import { isPrivateIp, randomToken } from "../util.js";
import { isAllowedRedirectUri } from "./redirect.js";

export interface ClientRecord {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  source: "dcr" | "cimd";
  created_at: number;
}

export type MetadataFetcher = (url: string) => Promise<unknown>;

export const CIMD_MAX_BYTES = 64 * 1024;
export const CIMD_TIMEOUT_MS = 5000;
const MAX_DCR_CLIENTS = 200;

export class OAuthError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

function toRecord(row: any): ClientRecord {
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris) };
}

export function isCimdClientId(id: string): boolean {
  return /^https:\/\//i.test(id);
}

/**
 * Default CIMD fetcher: HTTPS only, 64 KiB cap, 5 s timeout, no redirects,
 * and connections to private addresses are refused at DNS-lookup time.
 */
export const defaultMetadataFetcher: MetadataFetcher = (rawUrl) =>
  new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return reject(new Error("invalid URL"));
    }
    if (url.protocol !== "https:") return reject(new Error("CIMD URL must be https"));
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && isPrivateIp(host)) return reject(new Error("private address refused"));
    const lookup: any = (hostname: string, opts: any, cb: any) => {
      dns.lookup(hostname, { ...opts, all: true }, (err, addrs: any) => {
        if (err) return cb(err);
        const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: 4 }];
        if (list.length === 0 || list.some((a: any) => isPrivateIp(a.address))) return cb(new Error("private address refused"));
        if (opts && opts.all) return cb(null, list);
        cb(null, list[0].address, list[0].family);
      });
    };
    const req = https.request(url, { method: "GET", lookup, headers: { Accept: "application/json" }, timeout: CIMD_TIMEOUT_MS }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`unexpected status ${res.statusCode}`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > CIMD_MAX_BYTES) {
          req.destroy(new Error("metadata document too large"));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new Error("metadata is not valid JSON"));
        }
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    setTimeout(() => req.destroy(new Error("timeout")), CIMD_TIMEOUT_MS).unref();
    req.end();
  });

export class ClientRegistry {
  constructor(
    private db: Db,
    private fetcher: MetadataFetcher = defaultMetadataFetcher,
    private now: () => number = Date.now,
  ) {}

  get(clientId: string): ClientRecord | undefined {
    const row = this.db.prepare("SELECT * FROM clients WHERE client_id = ?").get(clientId);
    return row ? toRecord(row) : undefined;
  }

  list(): ClientRecord[] {
    return this.db.prepare("SELECT * FROM clients ORDER BY created_at").all().map(toRecord);
  }

  /** Removes the client and every token and code that belongs to it. */
  remove(clientId: string): boolean {
    this.db.prepare("DELETE FROM tokens WHERE client_id = ?").run(clientId);
    this.db.prepare("DELETE FROM codes WHERE client_id = ?").run(clientId);
    this.db.prepare("DELETE FROM client_locks WHERE client_id = ?").run(clientId);
    return Number(this.db.prepare("DELETE FROM clients WHERE client_id = ?").run(clientId).changes) > 0;
  }

  private checkRedirects(uris: unknown): string[] {
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a non-empty array");
    }
    for (const u of uris) {
      if (!isAllowedRedirectUri(u)) throw new OAuthError("invalid_redirect_uri", `redirect_uri not allowed: ${String(u).slice(0, 100)}`);
    }
    return uris as string[];
  }

  /** RFC 7591 dynamic client registration. */
  register(body: any): ClientRecord & Record<string, unknown> {
    if (!body || typeof body !== "object") throw new OAuthError("invalid_client_metadata", "JSON object expected");
    const redirects = this.checkRedirects(body.redirect_uris);
    const method = body.token_endpoint_auth_method ?? "none";
    if (method !== "none") throw new OAuthError("invalid_client_metadata", "only token_endpoint_auth_method=none is supported");
    const grants: unknown = body.grant_types ?? ["authorization_code", "refresh_token"];
    if (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
      throw new OAuthError("invalid_client_metadata", "unsupported grant_types");
    }
    const n = (this.db.prepare("SELECT COUNT(*) AS n FROM clients WHERE source = 'dcr'").get() as { n: number }).n;
    if (n >= MAX_DCR_CLIENTS) throw new OAuthError("temporarily_unavailable", "too many registered clients", 429);
    const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "Unnamed client";
    const rec: ClientRecord = { client_id: randomToken().slice(0, 32), client_name: name, redirect_uris: redirects, source: "dcr", created_at: this.now() };
    this.db
      .prepare("INSERT INTO clients (client_id, client_name, redirect_uris, source, created_at) VALUES (?,?,?,?,?)")
      .run(rec.client_id, rec.client_name, JSON.stringify(rec.redirect_uris), rec.source, rec.created_at);
    return {
      ...rec,
      client_id_issued_at: Math.floor(rec.created_at / 1000),
      token_endpoint_auth_method: "none",
      grant_types: grants,
      response_types: ["code"],
    };
  }

  /** Resolves a client_id (DCR record or CIMD URL). Throws OAuthError when unusable. */
  async resolve(clientId: string): Promise<ClientRecord> {
    if (!clientId) throw new OAuthError("invalid_client", "missing client_id");
    if (!isCimdClientId(clientId)) {
      const rec = this.get(clientId);
      if (!rec) throw new OAuthError("invalid_client", "unknown client_id");
      return rec;
    }
    let url: URL;
    try {
      url = new URL(clientId);
    } catch {
      throw new OAuthError("invalid_client", "invalid client_id URL");
    }
    if (url.hash || url.username || url.password || url.pathname === "/" || clientId.length > 2048) {
      throw new OAuthError("invalid_client", "client_id URL must have a path and no fragment or credentials");
    }
    let doc: any;
    try {
      doc = await this.fetcher(clientId);
    } catch (e: any) {
      throw new OAuthError("invalid_client", `cannot fetch client metadata: ${e.message}`);
    }
    if (!doc || typeof doc !== "object" || doc.client_id !== clientId) {
      throw new OAuthError("invalid_client", "client metadata client_id does not match the URL");
    }
    if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== "none") {
      throw new OAuthError("invalid_client", "only public clients are supported");
    }
    const redirects = this.checkRedirects(doc.redirect_uris);
    const name = typeof doc.client_name === "string" && doc.client_name.trim() ? doc.client_name.trim().slice(0, 100) : url.hostname;
    const rec: ClientRecord = { client_id: clientId, client_name: name, redirect_uris: redirects, source: "cimd", created_at: this.now() };
    this.db
      .prepare(
        "INSERT INTO clients (client_id, client_name, redirect_uris, source, created_at) VALUES (?,?,?,?,?) " +
          "ON CONFLICT(client_id) DO UPDATE SET client_name = excluded.client_name, redirect_uris = excluded.redirect_uris",
      )
      .run(rec.client_id, rec.client_name, JSON.stringify(rec.redirect_uris), rec.source, rec.created_at);
    return rec;
  }
}
