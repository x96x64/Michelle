import { type Db, deleteMeta, getMeta, setMeta } from "../db.js";

const MIN = 60_000;
export const WINDOW_MS = 15 * MIN;
export const DAY_MS = 24 * 60 * MIN;
export const CLIENT_MAX = 5;
export const IP_MAX = 5;
export const GLOBAL_15M_MAX = 10;
export const GLOBAL_24H_MAX = 20;

export type LockReason = "global" | "client" | "ip" | null;

export class Lockout {
  constructor(private db: Db, private now: () => number = Date.now) {}

  check(clientId: string, ip?: string): LockReason {
    const now = this.now();
    if (getMeta(this.db, "global_lock")) return "global";
    const row = this.db.prepare("SELECT until FROM client_locks WHERE client_id = ?").get(clientId) as { until: number } | undefined;
    if (row && row.until > now) return "client";
    if (ip && this.count("ip", ip, now - WINDOW_MS) >= IP_MAX) return "ip";
    return null;
  }

  private count(col: "ip" | "client_id", val: string, since: number): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM failures WHERE ${col} = ? AND at > ?`).get(val, since) as { n: number };
    return r.n;
  }

  /** Records a failed passphrase attempt and applies lock rules. */
  recordFailure(clientId: string, ip?: string): void {
    const now = this.now();
    this.db.prepare("INSERT INTO failures (at, client_id, ip) VALUES (?, ?, ?)").run(now, clientId, ip ?? null);
    if (this.count("client_id", clientId, now - WINDOW_MS) >= CLIENT_MAX) {
      this.db.prepare("INSERT INTO client_locks (client_id, until) VALUES (?, ?) ON CONFLICT(client_id) DO UPDATE SET until = excluded.until").run(
        clientId,
        now + WINDOW_MS,
      );
      // Reset this client's counter; rows stay for the global and per-IP counters.
      this.db.prepare("UPDATE failures SET client_id = NULL WHERE client_id = ?").run(clientId);
    }
    const g15 = (this.db.prepare("SELECT COUNT(*) AS n FROM failures WHERE at > ?").get(now - WINDOW_MS) as { n: number }).n;
    const g24 = (this.db.prepare("SELECT COUNT(*) AS n FROM failures WHERE at > ?").get(now - DAY_MS) as { n: number }).n;
    if (g15 >= GLOBAL_15M_MAX || g24 >= GLOBAL_24H_MAX) setMeta(this.db, "global_lock", String(now));
    this.db.prepare("DELETE FROM failures WHERE at < ?").run(now - DAY_MS);
  }

  isGloballyLocked(): boolean {
    return getMeta(this.db, "global_lock") !== undefined;
  }

  /** Clears all locks and failure history (michelle unlock). */
  unlock(): void {
    deleteMeta(this.db, "global_lock");
    this.db.exec("DELETE FROM client_locks; DELETE FROM failures;");
  }
}
