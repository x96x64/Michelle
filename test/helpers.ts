import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Michelle, createMichelle, type MichelleOptions } from "../src/server.js";
import type { Deps } from "../src/context.js";
import type { ExecResult } from "../src/platform.js";
import { realExec } from "../src/platform.js";
import { setPassphrase } from "../src/oauth/passphrase.js";
import { defaultConfig } from "../src/config.js";
import { resolveDirs } from "../src/paths.js";

export const PASSPHRASE = "correct horse battery";
export const REDIRECT = "http://localhost:6274/callback";

export interface Call {
  file: string;
  args: string[];
  input?: string;
}

export class FakeMac {
  calls: Call[] = [];
  spawned: Array<{ file: string; args: string[] }> = [];
  clipboard = "initial clipboard";
  killed: Array<{ pid: number; signal: string }> = [];
  /** Output for `pmset -g assertions`. */
  assertions = "Assertion status system-wide:\n   PreventUserIdleSystemSleep     0\n   PreventSystemSleep             0\n";
  pmsetSettings = " SleepDisabled\t\t0\n";
  launchctlLoaded = true;
  launchctlRunning = true;
  tailscaleExists = false;
  rgOutput = "";
  /** Whether the fake "Google Chrome" process exists. */
  chromeRunning = false;
  /** Run when /usr/bin/open is called with -a (a fake app launch). */
  onOpenApp?: () => void;

  exec = async (file: string, args: string[], opts: { input?: string } = {}): Promise<ExecResult> => {
    const ok = (stdout = ""): ExecResult => ({ code: 0, signal: null, stdout, stderr: "" });
    // Read-only search tools may really run against temp directories.
    if (file === "/usr/bin/grep" || file === "/usr/bin/find") return realExec(file, args, opts);
    this.calls.push({ file, args, input: opts.input });
    switch (file) {
      case "/usr/sbin/screencapture":
        fs.writeFileSync(args[args.length - 1], Buffer.from("89504e470d0a1a0a", "hex"));
        return ok();
      case "/usr/bin/pbpaste":
        return ok(this.clipboard);
      case "/usr/bin/pbcopy":
        this.clipboard = opts.input ?? "";
        return ok();
      case "/usr/bin/pmset":
        if (args.join(" ") === "-g assertions") return ok(this.assertions);
        if (args.join(" ") === "-g batt") return ok("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t87%; charging; 0:30 remaining present: true\n");
        return ok(this.pmsetSettings);
      case "/fake/bin/rg":
        return ok(this.rgOutput);
      case "/usr/bin/open":
        if (args[0] === "-a") this.onOpenApp?.();
        return ok();
      case "/usr/bin/pgrep":
        if (args.join(" ") === "-x Google Chrome") {
          return this.chromeRunning ? ok("501\n") : { code: 1, signal: null, stdout: "", stderr: "" };
        }
        return { code: 1, signal: null, stdout: "", stderr: "" };
      case "/bin/launchctl":
        if (args[0] === "print") {
          if (!this.launchctlLoaded) return { code: 113, signal: null, stdout: "", stderr: "not found" };
          return ok(`local.michelle.remote-control = {\n\tstate = ${this.launchctlRunning ? "running" : "waiting"}\n\tpid = ${this.launchctlRunning ? 4242 : 0}\n}\n`);
        }
        return ok();
      case "/bin/ps":
        return ok("    1     0 root       0.0  0.1 10-00:00:01 /sbin/launchd\n  777   1 me         1.5  2.0       05:00 /usr/bin/something --flag\n");
      default:
        return ok();
    }
  };

  callsTo(file: string): Call[] {
    return this.calls.filter((c) => c.file === file);
  }
}

export interface TestEnv {
  m: Michelle;
  mac: FakeMac;
  base: string;
  home: string;
  clock: { t: number };
  cleanup: () => Promise<void>;
  fetched: string[];
}

export async function startTestServer(extra: Partial<MichelleOptions> & { cimd?: Record<string, unknown>; trustForwardedFor?: boolean; setPass?: boolean } = {}): Promise<TestEnv> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "michelle-test-"));
  const env = { MICHELLE_HOME: home } as NodeJS.ProcessEnv;
  const dirs = resolveDirs(env);
  const mac = new FakeMac();
  const clock = { t: Date.now() };
  const fetched: string[] = [];
  const config = defaultConfig();
  config.port = 0;
  config.trustForwardedFor = extra.trustForwardedFor ?? false;
  config.shell = ["/bin/zsh", "-lc"];
  const deps: Partial<Deps> = {
    spawnDetached: (file, args) => void mac.spawned.push({ file, args }),
    sleep: async () => undefined,
    exec: mac.exec,
    kill: (pid, signal) => void mac.killed.push({ pid, signal }),
    tailscaleExists: () => mac.tailscaleExists,
    ...extra.deps,
  };
  const { cimd: _c, trustForwardedFor: _t, setPass: _s, ...extraRest } = extra;
  const m = createMichelle({
    dirs,
    config,
    now: () => clock.t,
    log: () => undefined,
    fetchMetadata: async (url) => {
      fetched.push(url);
      const doc = extra.cimd?.[url];
      if (!doc) throw new Error("not found");
      return doc;
    },
    ...extraRest,
    deps,
  });
  const { baseUrl } = await m.listen();
  if (extra.setPass !== false) await setPassphrase(m.ctx.db, PASSPHRASE, 2 ** 10);
  return {
    m,
    mac,
    base: baseUrl,
    home,
    clock,
    fetched,
    cleanup: async () => {
      await m.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

export const b64url = (b: Buffer) => b.toString("base64url");
export function pkce() {
  const verifier = b64url(crypto.randomBytes(32));
  return { verifier, challenge: b64url(crypto.createHash("sha256").update(verifier).digest()) };
}

export async function register(base: string, redirect = REDIRECT, name = "Test Client"): Promise<string> {
  const r = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  });
  if (r.status !== 201) throw new Error(`register failed: ${r.status} ${await r.text()}`);
  return ((await r.json()) as any).client_id;
}

export interface AuthResult {
  status: number;
  location?: string;
  code?: string;
  html?: string;
  headers: Headers;
}

/** Performs GET authorize then POST with the passphrase. */
export async function authorize(
  env: { base: string },
  clientId: string,
  opts: { challenge: string; passphrase?: string; redirect?: string; resource?: string | null; method?: string; state?: string; origin?: string | null } ,
): Promise<AuthResult> {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: opts.redirect ?? REDIRECT,
    code_challenge: opts.challenge,
    code_challenge_method: opts.method ?? "S256",
    scope: "michelle",
    state: opts.state ?? "st8",
  });
  if (opts.resource !== null) q.set("resource", opts.resource ?? `${env.base}/mcp`);
  const get = await fetch(`${env.base}/oauth/authorize?${q}`, { redirect: "manual" });
  const html = await get.text();
  if (get.status !== 200) return { status: get.status, location: get.headers.get("location") ?? undefined, html, headers: get.headers };
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
  const cookie = get.headers.get("set-cookie")!.split(";")[0];
  const body = new URLSearchParams({ csrf, passphrase: opts.passphrase ?? PASSPHRASE, decision: "approve" });
  for (const k of ["client_id", "redirect_uri", "code_challenge", "resource", "scope", "state"]) {
    const m = new RegExp(`name="${k}" value="([^"]*)"`).exec(html);
    if (m) body.set(k, m[1].replace(/&amp;/g, "&"));
  }
  const post = await fetch(`${env.base}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookie,
      ...(opts.origin === null ? {} : { Origin: opts.origin ?? new URL(env.base).origin }),
    },
    body,
  });
  const location = post.headers.get("location") ?? undefined;
  return { status: post.status, location, code: location ? new URL(location).searchParams.get("code") ?? undefined : undefined, html: await post.text(), headers: post.headers };
}

export async function tokenRequest(base: string, params: Record<string, string>): Promise<{ status: number; body: any; headers: Headers }> {
  const r = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  return { status: r.status, body: await r.json(), headers: r.headers };
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  clientId: string;
}

export async function fullLogin(env: { base: string }, name = "Test Client"): Promise<Tokens> {
  const clientId = await register(env.base, REDIRECT, name);
  const { verifier, challenge } = pkce();
  const a = await authorize(env, clientId, { challenge });
  if (!a.code) throw new Error(`authorize failed: ${a.status} ${a.html?.slice(0, 200)}`);
  const t = await tokenRequest(env.base, {
    grant_type: "authorization_code",
    code: a.code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: REDIRECT,
    resource: `${env.base}/mcp`,
  });
  if (t.status !== 200) throw new Error(`token failed: ${JSON.stringify(t.body)}`);
  return { access_token: t.body.access_token, refresh_token: t.body.refresh_token, clientId };
}

export class McpClient {
  sessionId?: string;
  private id = 1;
  constructor(private base: string, private token: string, private protocolVersion = "2025-11-25") {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${this.token}`,
    };
    if (this.sessionId) {
      h["Mcp-Session-Id"] = this.sessionId;
      h["MCP-Protocol-Version"] = this.protocolVersion;
    }
    return h;
  }

  async initialize(): Promise<any> {
    const r = await fetch(`${this.base}/mcp`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.id++,
        method: "initialize",
        params: { protocolVersion: this.protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }),
    });
    if (r.status !== 200) throw new Error(`initialize: ${r.status} ${await r.text()}`);
    this.sessionId = r.headers.get("mcp-session-id") ?? undefined;
    const body = (await r.json()) as any;
    await fetch(`${this.base}/mcp`, { method: "POST", headers: this.headers(), body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    return body;
  }

  async rpc(method: string, params?: unknown): Promise<any> {
    const r = await fetch(`${this.base}/mcp`, { method: "POST", headers: this.headers(), body: JSON.stringify({ jsonrpc: "2.0", id: this.id++, method, params }) });
    return r.json();
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const r = await this.rpc("tools/call", { name, arguments: args });
    if (r.error) throw new Error(`rpc error: ${JSON.stringify(r.error)}`);
    return r.result;
  }

  async callText(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const r = await this.call(name, args);
    return r.content[0].text;
  }
}

export async function connectMcp(env: TestEnv, version = "2025-11-25"): Promise<{ mcp: McpClient; tokens: Tokens }> {
  const tokens = await fullLogin(env);
  const mcp = new McpClient(env.base, tokens.access_token, version);
  await mcp.initialize();
  return { mcp, tokens };
}
