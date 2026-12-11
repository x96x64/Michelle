import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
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
    /** Tool calls allowed per minute for each access token; 0 disables the limit. */
    toolCallsPerMinute: number;
  };
  /** Shell used by run_command and start_job. */
  shell: string[];
  /** How start_chrome launches Google Chrome. */
  chrome: ChromeConfig;
  /** Tool restrictions. */
  tools: ToolsConfig;
  /** Guard for the path arguments of file and working-directory parameters. */
  paths: PathsConfig;
}

export const DEFAULT_CHROME_APP = "/Applications/Google Chrome.app";

export const chromeConfigSchema = z
  .object({
    launch: z.enum(["open", "direct"]).default("open"),
    profileDirectory: z.string().min(1).optional(),
    appPath: z.string().min(1).default(DEFAULT_CHROME_APP),
  })
  .strict();

export type ChromeConfig = z.infer<typeof chromeConfigSchema>;

export const toolsConfigSchema = z
  .object({
    /** Names of tools that are not registered at all. */
    disabled: z.array(z.string().min(1)).default([]),
  })
  .strict();

export type ToolsConfig = z.infer<typeof toolsConfigSchema>;

export const pathsConfigSchema = z
  .object({
    /** Directories that file tools may use; empty means unrestricted. */
    allowedRoots: z
      .array(z.string().refine((p) => p === "~" || p.startsWith("~/") || p.startsWith("/"), "must be absolute or start with ~"))
      .default([]),
  })
  .strict();

export type PathsConfig = z.infer<typeof pathsConfigSchema>;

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
      toolCallsPerMinute: 0,
    },
    shell: ["/bin/zsh", "-lc"],
    chrome: { launch: "open", appPath: DEFAULT_CHROME_APP },
    tools: { disabled: [] },
    paths: { allowedRoots: [] },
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
  // An invalid rate limit keeps the default (no limit) instead of an unusable value.
  if (!Number.isInteger(cfg.limits.toolCallsPerMinute) || cfg.limits.toolCallsPerMinute < 0) {
    cfg.limits.toolCallsPerMinute = 0;
  }
  if (Array.isArray(raw.shell) && raw.shell.every((x: unknown) => typeof x === "string")) cfg.shell = raw.shell;
  if (raw.chrome !== undefined) {
    const parsed = chromeConfigSchema.safeParse(raw.chrome);
    // An invalid value keeps the defaults, like the other keys; the server must still start.
    if (parsed.success) cfg.chrome = parsed.data;
  }
  if (raw.tools !== undefined) {
    const parsed = toolsConfigSchema.safeParse(raw.tools);
    if (parsed.success) cfg.tools = parsed.data;
  }
  if (raw.paths !== undefined) {
    const parsed = pathsConfigSchema.safeParse(raw.paths);
    if (parsed.success) cfg.paths = parsed.data;
  }
  return cfg;
}

/** Base URL used as issuer and resource origin. */
export function effectiveBaseUrl(cfg: Config, actualPort?: number): string {
  if (cfg.publicUrl) return cfg.publicUrl;
  return `http://127.0.0.1:${actualPort ?? cfg.port}`;
}
