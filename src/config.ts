import fs from "node:fs";
import path from "node:path";
import type { Dirs } from "./paths.js";

export interface Config {
  host: string;
  port: number;
  /** Public base URL (issuer and resource origin). Empty means derive from the listening port. */
  publicUrl: string;
  /** Extra allowed Origin values. */
  allowedOrigins: string[];
  trustForwardedFor: boolean;
  limits: {
    commandDefaultTimeoutSec: number;
    commandMaxTimeoutSec: number;
    outputBytes: number;
    transferBytes: number;
  };
  /** Shell used by run_command and start_job. */
  shell: string[];
}

export const DEFAULT_PORT = 47821;

export function defaultConfig(): Config {
  return {
    host: "127.0.0.1",
    port: DEFAULT_PORT,
    publicUrl: "",
    allowedOrigins: [],
    trustForwardedFor: false,
    limits: {
      commandDefaultTimeoutSec: 60,
      commandMaxTimeoutSec: 600,
      outputBytes: 256 * 1024,
      transferBytes: 10 * 1024 * 1024,
    },
    shell: ["/bin/zsh", "-lc"],
  };
}

export function configPath(dirs: Dirs): string {
  return path.join(dirs.support, "config.json");
}

export function loadConfig(dirs: Dirs): Config {
  const cfg = defaultConfig();
  let raw: Record<string, any> = {};
  try {
    raw = JSON.parse(fs.readFileSync(configPath(dirs), "utf8"));
  } catch (e: any) {
    if (e.code !== "ENOENT") throw new Error(`Cannot read config.json: ${e.message}`);
  }
  if (typeof raw.host === "string") cfg.host = raw.host;
  if (Number.isInteger(raw.port)) cfg.port = raw.port;
  if (typeof raw.publicUrl === "string") cfg.publicUrl = raw.publicUrl.replace(/\/+$/, "");
  if (Array.isArray(raw.allowedOrigins)) cfg.allowedOrigins = raw.allowedOrigins.filter((x: unknown) => typeof x === "string");
  if (typeof raw.trustForwardedFor === "boolean") cfg.trustForwardedFor = raw.trustForwardedFor;
  if (raw.limits && typeof raw.limits === "object") Object.assign(cfg.limits, raw.limits);
  if (Array.isArray(raw.shell) && raw.shell.every((x: unknown) => typeof x === "string")) cfg.shell = raw.shell;
  return cfg;
}

/** Base URL used as issuer and resource origin. */
export function effectiveBaseUrl(cfg: Config, actualPort?: number): string {
  if (cfg.publicUrl) return cfg.publicUrl;
  return `http://127.0.0.1:${actualPort ?? cfg.port}`;
}
