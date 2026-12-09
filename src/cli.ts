#!/usr/bin/env node
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { ClientRegistry } from "./oauth/clients.js";
import { Lockout } from "./oauth/lockout.js";
import { hasPassphrase, setPassphrase } from "./oauth/passphrase.js";
import { TokenStore } from "./oauth/tokens.js";
import { type Dirs, resolveDirs } from "./paths.js";
import { type Exec, LAUNCHCTL, RC_LABEL, SERVER_LABEL, domain, launchAgentPath, launchdStatus, realExec, runTailscale } from "./platform.js";

export interface CliIO {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Reads a secret without echo (or one line from a pipe). */
  readSecret: (prompt: string) => Promise<string>;
  confirm: (prompt: string, defaultYes: boolean) => Promise<boolean>;
  interactive: boolean;
  exec: Exec;
  dirs: Dirs;
  tailscaleExists?: (p: string) => boolean;
  /** Fast scrypt cost for tests only. */
  scryptN?: number;
}

const USAGE = `Usage: michelle <command>

  status                         Show server, Remote Control and Funnel status
  passphrase set [--revoke-tokens|--keep-tokens]
                                 Set or change the sign-in passphrase
  tokens revoke-all              Revoke every token
  clients list                   List registered clients
  clients remove <client_id>     Remove a client and revoke its tokens
  unlock                         Clear lockouts
  stop [--all]                   Emergency stop (server and Funnel; --all adds Remote Control)
  start [--all]                  Resume after an emergency stop
`;

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  try {
    switch (cmd) {
      case "status":
        return await status(io);
      case "passphrase":
        if (sub !== "set") break;
        return await passphraseSet(io, flags);
      case "tokens": {
        if (sub !== "revoke-all") break;
        const db = openDb(io.dirs);
        try {
          const n = new TokenStore(db).revokeAll();
          io.out(`Revoked ${n} token(s).\n`);
        } finally {
          db.close();
        }
        return 0;
      }
      case "clients":
        return clients(io, sub, rest);
      case "unlock": {
        const db = openDb(io.dirs);
        try {
          new Lockout(db).unlock();
        } finally {
          db.close();
        }
        io.out("Lockouts cleared.\n");
        return 0;
      }
      case "stop":
        return await stop(io, flags.has("--all") || sub === "--all");
      case "start":
        return await start(io, flags.has("--all") || sub === "--all");
      case "help":
      case "--help":
      case "-h":
        io.out(USAGE);
        return 0;
    }
  } catch (e: any) {
    io.err(`michelle: ${e.message}\n`);
    return 1;
  }
  io.err(USAGE);
  return 2;
}

async function status(io: CliIO): Promise<number> {
  const cfg = loadConfig(io.dirs);
  const srv = await launchdStatus(io.exec, SERVER_LABEL);
  const rc = await launchdStatus(io.exec, RC_LABEL);
  const fmt = (s: typeof srv) => (!s.loaded ? "not loaded" : s.running ? `running (pid ${s.pid ?? "?"})` : `loaded, not running (${s.state ?? "unknown"})`);
  let http = "unreachable";
  try {
    const r = await fetch(`http://${cfg.host}:${cfg.port}/.well-known/oauth-protected-resource`, { signal: AbortSignal.timeout(3000) });
    http = `HTTP ${r.status}`;
  } catch {
    /* keep unreachable */
  }
  const funnel = await runTailscale(io.exec, ["funnel", "status"], io.tailscaleExists);
  io.out(`Server:         ${fmt(srv)}; ${cfg.host}:${cfg.port} ${http}\n`);
  io.out(`Remote Control: ${fmt(rc)}\n`);
  io.out(`Funnel:         ${funnel.code === 0 ? funnel.stdout.trim() || "not serving" : `unavailable (${funnel.stderr.trim().split("\n")[0]})`}\n`);
  const db = openDb(io.dirs);
  try {
    io.out(`Passphrase:     ${hasPassphrase(db) ? "set" : "NOT SET (run: michelle passphrase set)"}\n`);
    io.out(`Locked out:     ${new Lockout(db).isGloballyLocked() ? "yes (run: michelle unlock)" : "no"}\n`);
  } finally {
    db.close();
  }
  return 0;
}

async function passphraseSet(io: CliIO, flags: Set<string>): Promise<number> {
  const db = openDb(io.dirs);
  try {
    const existed = hasPassphrase(db);
    let pass = await io.readSecret("New passphrase (min 12 characters): ");
    if (io.interactive) {
      const again = await io.readSecret("Repeat passphrase: ");
      if (again !== pass) throw new Error("Passphrases do not match");
    }
    await setPassphrase(db, pass, io.scryptN);
    pass = "";
    io.out("Passphrase saved.\n");
    if (existed) {
      let revoke: boolean;
      if (flags.has("--revoke-tokens")) revoke = true;
      else if (flags.has("--keep-tokens")) revoke = false;
      else if (io.interactive) revoke = await io.confirm("Revoke all existing tokens too?", true);
      else revoke = true;
      if (revoke) io.out(`Revoked ${new TokenStore(db).revokeAll()} token(s).\n`);
    }
    return 0;
  } finally {
    db.close();
  }
}

function clients(io: CliIO, sub: string | undefined, rest: string[]): number {
  const db = openDb(io.dirs);
  try {
    const reg = new ClientRegistry(db);
    if (sub === "list") {
      const list = reg.list();
      if (list.length === 0) io.out("No clients.\n");
      for (const c of list) io.out(`${c.client_id}\t${c.source}\t${c.client_name}\t${new Date(c.created_at).toISOString()}\n`);
      return 0;
    }
    if (sub === "remove" && rest[0]) {
      if (!reg.remove(rest[0])) {
        io.err(`No such client: ${rest[0]}\n`);
        return 1;
      }
      io.out(`Removed client ${rest[0]} and revoked its tokens.\n`);
      return 0;
    }
    io.err(USAGE);
    return 2;
  } finally {
    db.close();
  }
}

async function stop(io: CliIO, all: boolean): Promise<number> {
  let code = 0;
  const run = async (label: string, file: string, args: string[]) => {
    const r = file === "tailscale" ? await runTailscale(io.exec, args, io.tailscaleExists) : await io.exec(file, args);
    io.out(`${label}: ${r.code === 0 ? "ok" : `failed (${(r.stderr || r.stdout).trim().split("\n")[0]})`}\n`);
    if (r.code !== 0) code = 1;
  };
  await run("Stopping Michelle server", LAUNCHCTL, ["bootout", `${domain()}/${SERVER_LABEL}`]);
  await run("Resetting Funnel", "tailscale", ["funnel", "reset"]);
  if (all) await run("Stopping Remote Control", LAUNCHCTL, ["bootout", `${domain()}/${RC_LABEL}`]);
  return code;
}

async function start(io: CliIO, all: boolean): Promise<number> {
  const cfg = loadConfig(io.dirs);
  let code = 0;
  const run = async (label: string, r: Promise<{ code: number | null; stdout: string; stderr: string }>) => {
    const x = await r;
    io.out(`${label}: ${x.code === 0 ? "ok" : `failed (${(x.stderr || x.stdout).trim().split("\n")[0]})`}\n`);
    if (x.code !== 0) code = 1;
  };
  await run("Starting Michelle server", io.exec(LAUNCHCTL, ["bootstrap", domain(), launchAgentPath(SERVER_LABEL)]));
  if (all) await run("Starting Remote Control", io.exec(LAUNCHCTL, ["bootstrap", domain(), launchAgentPath(RC_LABEL)]));
  await run("Enabling Funnel", runTailscale(io.exec, ["funnel", "--bg", "--https=443", `http://127.0.0.1:${cfg.port}`], io.tailscaleExists));
  return code;
}

// ---- real terminal I/O ------------------------------------------------------

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let buf = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          return resolve(buf);
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stderr.write("\n");
          return reject(new Error("Cancelled"));
        }
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function readLineFromPipe(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").split("\n")[0].replace(/\r$/, "");
}

function realConfirm(prompt: string, defaultYes: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    process.stderr.write(`${prompt} ${defaultYes ? "[Y/n]" : "[y/N]"} `);
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    process.stdin.once("data", (d: string) => {
      process.stdin.pause();
      const a = d.trim().toLowerCase();
      resolve(a === "" ? defaultYes : a.startsWith("y"));
    });
  });
}

export function realIO(): CliIO {
  const interactive = Boolean(process.stdin.isTTY);
  return {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    readSecret: (p) => (interactive ? readHidden(p) : readLineFromPipe()),
    confirm: realConfirm,
    interactive,
    exec: realExec,
    dirs: resolveDirs(),
  };
}

const entry = process.argv[1] ? fs.realpathSync(process.argv[1]) : "";
if (import.meta.url === pathToFileURL(entry).href) {
  runCli(process.argv.slice(2), realIO()).then((c) => process.exit(c));
}
