import os from "node:os";
import path from "node:path";

export interface Dirs {
  /** Directory holding config.json and michelle.db. */
  support: string;
  /** Directory holding server.log, audit.log and remote-control.log. */
  logs: string;
}

/**
 * Resolves runtime directories. When MICHELLE_HOME is set, everything lives under it
 * (used by tests); otherwise the production macOS locations are used.
 */
export function resolveDirs(env: NodeJS.ProcessEnv = process.env): Dirs {
  const override = env.MICHELLE_HOME;
  if (override) {
    return { support: path.join(override, "support"), logs: path.join(override, "logs") };
  }
  const home = os.homedir();
  return {
    support: path.join(home, "Library", "Application Support", "Michelle"),
    logs: path.join(home, "Library", "Logs", "Michelle"),
  };
}
