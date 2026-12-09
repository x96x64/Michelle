import { type ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  input?: string;
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

/** Runs a program to completion without a shell. Never rejects for non-zero exits. */
export type Exec = (file: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

export type SpawnFn = (file: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }) => ChildProcess;

export const realExec: Exec = (file, args, opts = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs ?? 30_000, maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024, encoding: "utf8" },
      (err: any, stdout, stderr) => {
        if (err && typeof err.code === "string") {
          // spawn failure such as ENOENT
          return resolve({ code: 127, signal: null, stdout: "", stderr: err.message });
        }
        resolve({ code: err ? (err.code ?? null) : 0, signal: err?.signal ?? null, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });

export const realSpawn: SpawnFn = (file, args, opts) =>
  spawn(file, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], detached: true });

/** Start a program that must outlive the server: own process group, no stdio, unreferenced. */
export function realSpawnDetached(file: string, args: string[]): void {
  const child = spawn(file, args, { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

export const LAUNCHCTL = "/bin/launchctl";
export const RC_LABEL = "local.michelle.remote-control";
export const SERVER_LABEL = "local.michelle.server";

export const uid = (): number => (typeof process.getuid === "function" ? process.getuid() : 501);
export const domain = (): string => `gui/${uid()}`;

export function launchAgentPath(label: string): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
}

/** Finds an executable file (not a shell function) on PATH. */
export function findExecutable(name: string, envPath: string = process.env.PATH ?? ""): string | undefined {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile()) {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      }
    } catch {
      /* not here */
    }
  }
  return undefined;
}

function cmpVersionDesc(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
  return 0;
}

/** Resolves the claude binary from PATH, then ~/.nvm/versions/node/* /bin/claude (newest first). */
export function resolveClaude(opts: { envPath?: string; home?: string } = {}): string | undefined {
  const fromPath = findExecutable("claude", opts.envPath);
  if (fromPath) return fromPath;
  const nvm = path.join(opts.home ?? os.homedir(), ".nvm", "versions", "node");
  let versions: string[] = [];
  try {
    versions = fs.readdirSync(nvm).sort(cmpVersionDesc);
  } catch {
    return undefined;
  }
  for (const v of versions) {
    const p = path.join(nvm, v, "bin", "claude");
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return undefined;
}

/** Tailscale CLI invocation: prefers /usr/local/bin/tailscale, else the app binary with TAILSCALE_BE_CLI=1. */
export function tailscaleCommand(exists: (p: string) => boolean = fs.existsSync): { file: string; env?: NodeJS.ProcessEnv } | undefined {
  if (exists("/usr/local/bin/tailscale")) return { file: "/usr/local/bin/tailscale" };
  const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  if (exists(app)) return { file: app, env: { ...process.env, TAILSCALE_BE_CLI: "1" } };
  return undefined;
}

export async function runTailscale(exec: Exec, args: string[], exists?: (p: string) => boolean): Promise<ExecResult> {
  const t = tailscaleCommand(exists);
  if (!t) return { code: 127, signal: null, stdout: "", stderr: "Tailscale CLI not found" };
  return exec(t.file, args, { env: t.env, timeoutMs: 15_000 });
}

export interface LaunchdState {
  loaded: boolean;
  running: boolean;
  pid?: number;
  state?: string;
  lastExitStatus?: string;
}

export function parseLaunchctlPrint(r: ExecResult): LaunchdState {
  if (r.code !== 0) return { loaded: false, running: false };
  const state = r.stdout.match(/^\s*state = (\S+)/m)?.[1];
  const pid = r.stdout.match(/^\s*pid = (\d+)/m)?.[1];
  const last = r.stdout.match(/^\s*last exit (?:code|status) = (.+)$/m)?.[1];
  return { loaded: true, running: state === "running" || pid !== undefined, pid: pid ? Number(pid) : undefined, state, lastExitStatus: last };
}

export async function launchdStatus(exec: Exec, label: string): Promise<LaunchdState> {
  return parseLaunchctlPrint(await exec(LAUNCHCTL, ["print", `${domain()}/${label}`], { timeoutMs: 10_000 }));
}
