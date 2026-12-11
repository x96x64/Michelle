import type { AuditLog } from "./audit.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { ClientRegistry } from "./oauth/clients.js";
import type { Lockout } from "./oauth/lockout.js";
import type { TokenStore } from "./oauth/tokens.js";
import type { RateLimiter } from "./ratelimit.js";
import type { Dirs } from "./paths.js";
import type { Exec, SpawnFn } from "./platform.js";
import type { JobManager } from "./tools/jobs.js";

/** Everything with side effects on the Mac goes through these injectable functions. */
export interface Deps {
  exec: Exec;
  spawnClaude: SpawnFn;
  resolveClaude: () => string | undefined;
  findExecutable: (name: string) => string | undefined;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  tailscaleExists: (p: string) => boolean;
  /** Start a program detached from the server, with its own process group and no stdio. */
  spawnDetached: (file: string, args: string[]) => void;
  sleep: (ms: number) => Promise<void>;
}

export interface AppCtx {
  dirs: Dirs;
  config: Config;
  db: Db;
  deps: Deps;
  registry: ClientRegistry;
  tokens: TokenStore;
  lockout: Lockout;
  audit: AuditLog;
  jobs: JobManager;
  rateLimiter: RateLimiter;
  /** Public base URL (issuer). */
  baseUrl: () => string;
  /** Canonical resource identifier, https://<host>/mcp. */
  resource: () => string;
  log: (msg: string) => void;
}
