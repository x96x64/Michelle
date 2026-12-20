import type { Db } from "../db.js";
import { randomToken, sha256Hex } from "../util.js";

export const ACCESS_TTL_MS = 30 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CODE_TTL_MS = 60 * 1000;
export const PRUNE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
export const SCOPE = "michelle";

export interface IssuedTokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface AuthInfo {
  clientId: string;
  familyId: string;
  scope: string;
}

export class TokenStore {
  private lastPrune = 0;

  constructor(private db: Db, private now: () => number = Date.now) {}

  /**
   * Deletes rows that can no longer be used: anything expired for a week, and used or revoked rows once they
   * have expired. Rows that are still within their lifetime stay, because reuse detection depends on them.
   */
  prune(): void {
    const now = this.now();
    if (now - this.lastPrune < PRUNE_INTERVAL_MS) return;
    this.lastPrune = now;
    this.db.prepare("DELETE FROM codes WHERE expires_at < ? OR (used = 1 AND expires_at < ?)").run(now - PRUNE_GRACE_MS, now);
    this.db
      .prepare("DELETE FROM tokens WHERE expires_at < ? OR ((used = 1 OR revoked = 1) AND expires_at < ?)")
      .run(now - PRUNE_GRACE_MS, now);
  }

  createCode(p: { clientId: string; redirectUri: string; codeChallenge: string; resource: string; scope: string }): string {
    this.prune();
    const code = randomToken();
    this.db
      .prepare("INSERT INTO codes (hash, client_id, redirect_uri, code_challenge, resource, scope, family_id, expires_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(sha256Hex(code), p.clientId, p.redirectUri, p.codeChallenge, p.resource, p.scope, randomToken(), this.now() + CODE_TTL_MS);
    return code;
  }

  /** Marks the code used and returns it. Reuse revokes the family issued from the code. */
  consumeCode(code: string):
    | { ok: true; clientId: string; redirectUri: string; codeChallenge: string; resource: string; scope: string; familyId: string }
    | { ok: false } {
    const h = sha256Hex(code);
    const row = this.db.prepare("SELECT * FROM codes WHERE hash = ?").get(h) as any;
    if (!row) return { ok: false };
    if (row.used) {
      this.revokeFamily(row.family_id);
      return { ok: false };
    }
    const res = this.db.prepare("UPDATE codes SET used = 1 WHERE hash = ? AND used = 0").run(h);
    if (res.changes !== 1) return { ok: false };
    if (row.expires_at < this.now()) return { ok: false };
    return {
      ok: true,
      clientId: row.client_id,
      redirectUri: row.redirect_uri,
      codeChallenge: row.code_challenge,
      resource: row.resource,
      scope: row.scope,
      familyId: row.family_id,
    };
  }

  /** Issues an access token and a refresh token, or only an access token when `keepRefreshToken` is given. */
  issue(p: {
    clientId: string;
    familyId: string;
    resource: string;
    scope: string;
    keepRefreshToken?: string;
  }): IssuedTokens {
    const access = randomToken();
    const refresh = p.keepRefreshToken ?? randomToken();
    const now = this.now();
    const ins = this.db.prepare("INSERT INTO tokens (hash, kind, client_id, family_id, resource, scope, expires_at) VALUES (?,?,?,?,?,?,?)");
    ins.run(sha256Hex(access), "access", p.clientId, p.familyId, p.resource, p.scope, now + ACCESS_TTL_MS);
    if (!p.keepRefreshToken) {
      ins.run(sha256Hex(refresh), "refresh", p.clientId, p.familyId, p.resource, p.scope, now + REFRESH_TTL_MS);
    }
    this.db.prepare("DELETE FROM tokens WHERE expires_at < ? AND kind = 'access'").run(now - 86_400_000);
    this.prune();
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: p.scope };
  }

  /**
   * Rotates a refresh token. Reuse of a used token revokes the entire family. With `keep`, the refresh token is
   * not rotated: it stays valid, its lifetime restarts, and only a new access token is issued.
   */
  rotate(
    refreshToken: string,
    clientId: string,
    resource: string,
    keep = false,
  ): { ok: true; tokens: IssuedTokens } | { ok: false } {
    const h = sha256Hex(refreshToken);
    const row = this.db.prepare("SELECT * FROM tokens WHERE hash = ? AND kind = 'refresh'").get(h) as any;
    if (!row || row.client_id !== clientId) return { ok: false };
    if (row.used || row.revoked) {
      this.revokeFamily(row.family_id);
      return { ok: false };
    }
    if (row.expires_at < this.now() || row.resource !== resource) return { ok: false };
    if (keep) {
      this.db.prepare("UPDATE tokens SET expires_at = ? WHERE hash = ?").run(this.now() + REFRESH_TTL_MS, h);
      const { family_id: familyId, scope } = row;
      return { ok: true, tokens: this.issue({ clientId, familyId, resource, scope, keepRefreshToken: refreshToken }) };
    }
    const res = this.db.prepare("UPDATE tokens SET used = 1 WHERE hash = ? AND used = 0").run(h);
    if (res.changes !== 1) return { ok: false };
    return { ok: true, tokens: this.issue({ clientId, familyId: row.family_id, resource: row.resource, scope: row.scope }) };
  }

  /** Validates an access token against the expected audience. */
  verifyAccess(token: string, resource: string): AuthInfo | null {
    const row = this.db.prepare("SELECT * FROM tokens WHERE hash = ? AND kind = 'access'").get(sha256Hex(token)) as any;
    if (!row || row.revoked || row.expires_at < this.now() || row.resource !== resource) return null;
    return { clientId: row.client_id, familyId: row.family_id, scope: row.scope };
  }

  revokeFamily(familyId: string): void {
    this.db.prepare("UPDATE tokens SET revoked = 1 WHERE family_id = ?").run(familyId);
  }

  /** RFC 7009: revoking a refresh token revokes its family; an access token only itself. */
  revoke(token: string, clientId?: string): void {
    const row = this.db.prepare("SELECT * FROM tokens WHERE hash = ?").get(sha256Hex(token)) as any;
    if (!row) return;
    if (clientId && row.client_id !== clientId) return;
    if (row.kind === "refresh") this.revokeFamily(row.family_id);
    else this.db.prepare("UPDATE tokens SET revoked = 1 WHERE hash = ?").run(row.hash);
  }

  revokeAll(): number {
    return Number(this.db.prepare("UPDATE tokens SET revoked = 1 WHERE revoked = 0").run().changes);
  }
}
