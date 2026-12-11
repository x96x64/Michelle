import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { AuditLog, sanitizeArgs } from "../src/audit.js";
import { type CliIO, runCli } from "../src/cli.js";
import { truncate } from "../src/tools/helpers.js";
import { hasPassphrase, checkPassphrase, setPassphrase } from "../src/oauth/passphrase.js";
import { findExecutable, resolveClaude } from "../src/platform.js";
import { resolveDirs } from "../src/paths.js";
import { openDb } from "../src/db.js";
import { parseBattery, parseSleepInfo } from "../src/tools/system.js";
import { FakeMac, McpClient, PASSPHRASE, connectMcp, fullLogin, startTestServer } from "./helpers.js";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

describe("paths", () => {
  it("MICHELLE_HOME overrides production paths", () => {
    const d = resolveDirs({ MICHELLE_HOME: "/x/y" } as any);
    assert.equal(d.support, "/x/y/support");
    assert.equal(d.logs, "/x/y/logs");
    const prod = resolveDirs({} as any);
    assert.equal(prod.support, path.join(os.homedir(), "Library", "Application Support", "Michelle"));
    assert.equal(prod.logs, path.join(os.homedir(), "Library", "Logs", "Michelle"));
  });
});

describe("audit log", () => {
  it("writes JSON lines, masks secrets, truncates long strings, hashes content", () => {
    const dir = tmp("michelle-audit-");
    try {
      const log = new AuditLog(path.join(dir, "audit.log"));
      log.write({
        client: "c",
        tool: "write_file",
        args: { path: "/a", content: "secret body", password: "p", nested: { api_key: "k", ok: "v" }, note: "Authorization: Bearer abc.def-123 and sk-abcdef123456", long: "x".repeat(500) },
        result: "ok",
        durationMs: 5,
      });
      const line = fs.readFileSync(path.join(dir, "audit.log"), "utf8").trim();
      const e = JSON.parse(line);
      assert.equal(e.tool, "write_file");
      assert.deepEqual(Object.keys(e.args.content).sort(), ["length", "sha256"]);
      assert.equal(e.args.content.length, 11);
      assert.equal(e.args.password, "[REDIRECTED]".replace("REDIRECTED", "REDACTED"));
      assert.equal(e.args.nested.api_key, "[REDACTED]");
      assert.equal(e.args.nested.ok, "v");
      assert.ok(!line.includes("abc.def-123"));
      assert.ok(!line.includes("sk-abcdef123456"));
      assert.ok(!line.includes("secret body"));
      assert.ok(e.args.long.length < 300);
      assert.match(e.args.long, /500 chars/);
      assert.deepEqual(Object.keys(sanitizeArgs("upload_file", { content_base64: "QUJD" }) as any), ["content_base64"]);
      assert.equal((sanitizeArgs("upload_file", { content_base64: "QUJD" }) as any).content_base64.length, 4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs only the keys of start_job env and the length and hash of send_input text", () => {
    const a = sanitizeArgs("start_job", { command: "env", env: { DB_URL: "postgres://u:hunter2@h/db", PLAIN: "visible" } }) as any;
    assert.deepEqual(a.env, { keys: ["DB_URL", "PLAIN"] });
    assert.ok(!JSON.stringify(a).includes("hunter2"));
    assert.ok(!JSON.stringify(a).includes("visible"));
    const b = sanitizeArgs("send_input", { job_id: "j", text: "typed secret\n" }) as any;
    assert.deepEqual(Object.keys(b.text).sort(), ["length", "sha256"]);
    assert.equal(b.text.length, 13);
    assert.ok(!JSON.stringify(b).includes("typed secret"));
  });

  it("rotates at the size limit and keeps 5 generations", () => {
    const dir = tmp("michelle-audit-");
    try {
      const f = path.join(dir, "audit.log");
      const log = new AuditLog(f, { maxBytes: 500, generations: 5 });
      for (let i = 0; i < 60; i++) log.write({ client: "c", tool: "t", args: { i }, result: "ok", durationMs: 1 });
      const files = fs.readdirSync(dir).sort();
      assert.deepEqual(files, ["audit.log", "audit.log.1", "audit.log.2", "audit.log.3", "audit.log.4", "audit.log.5"]);
      for (const n of files) assert.ok(fs.statSync(path.join(dir, n)).size <= 600, n);
      // Newest data is in the live file, and no entry is split across files.
      const last = fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(last.at(-1).args.i, 59);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the server audits every tool call, including errors, without leaking tokens", async () => {
    const env = await startTestServer();
    try {
      const { mcp, tokens } = await connectMcp(env);
      await mcp.call("read_file", { path: "/nonexistent/file" });
      await mcp.call("get_clipboard");
      const lines = fs.readFileSync(path.join(env.m.ctx.dirs.logs, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(lines.length >= 2);
      assert.ok(lines.some((l) => l.tool === "read_file" && l.result === "error"));
      assert.ok(lines.some((l) => l.tool === "get_clipboard" && l.result === "ok"));
      const raw = JSON.stringify(lines);
      assert.ok(!raw.includes(tokens.access_token));
    } finally {
      await env.cleanup();
    }
  });
});

function cliIO(home: string, mac = new FakeMac(), extra: Partial<CliIO> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    out: (s) => void out.push(s),
    err: (s) => void err.push(s),
    readSecret: async () => PASSPHRASE,
    confirm: async () => true,
    interactive: false,
    exec: mac.exec,
    dirs: resolveDirs({ MICHELLE_HOME: home } as any),
    tailscaleExists: () => false,
    scryptN: 2 ** 10,
    ...extra,
  };
  return { io, out, err, mac };
}

describe("CLI", () => {
  let env: Awaited<ReturnType<typeof startTestServer>>;
  before(async () => void (env = await startTestServer()));
  after(() => env.cleanup());

  it("passphrase set stores a verifiable hash and --revoke-tokens revokes", async () => {
    const t = await fullLogin(env);
    const call = () => fetch(`${env.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${t.access_token}` }, body: "{}" });
    assert.notEqual((await call()).status, 401);
    const { io, out } = cliIO(env.home, undefined, { readSecret: async () => "a brand new passphrase" });
    assert.equal(await runCli(["passphrase", "set", "--keep-tokens"], io), 0);
    assert.notEqual((await call()).status, 401);
    assert.equal(await runCli(["passphrase", "set", "--revoke-tokens"], io), 0);
    assert.equal((await call()).status, 401);
    assert.match(out.join(""), /Passphrase saved/);
    const db = openDb(io.dirs);
    try {
      assert.equal(await checkPassphrase(db, "a brand new passphrase"), true);
      assert.equal(await checkPassphrase(db, PASSPHRASE), false);
      await setPassphrase(db, PASSPHRASE, 2 ** 10);
    } finally {
      db.close();
    }
  });

  it("tokens revoke-all invalidates access and refresh tokens", async () => {
    const t = await fullLogin(env);
    const { io, out } = cliIO(env.home);
    assert.equal(await runCli(["tokens", "revoke-all"], io), 0);
    assert.match(out.join(""), /Revoked \d+ token/);
    const r = await fetch(`${env.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${t.access_token}` }, body: "{}" });
    assert.equal(r.status, 401);
    const rf = await fetch(`${env.base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId, resource: `${env.base}/mcp` }),
    });
    assert.equal(rf.status, 400);
  });

  it("clients list and clients remove revoke that client's tokens only", async () => {
    const a = await fullLogin(env, "Client A");
    const b = await fullLogin(env, "Client B");
    const { io, out, err } = cliIO(env.home);
    assert.equal(await runCli(["clients", "list"], io), 0);
    assert.match(out.join(""), /Client A/);
    assert.match(out.join(""), new RegExp(b.clientId));
    assert.equal(await runCli(["clients", "remove", a.clientId], io), 0);
    const probe = (tok: string) => fetch(`${env.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tok}` }, body: "{}" });
    assert.equal((await probe(a.access_token)).status, 401);
    assert.notEqual((await probe(b.access_token)).status, 401);
    assert.equal(await runCli(["clients", "remove", a.clientId], io), 1);
    assert.match(err.join(""), /No such client/);
  });

  it("unlock clears the global lock", async () => {
    for (let i = 0; i < 10; i++) env.m.ctx.lockout.recordFailure("x" + i, undefined);
    assert.equal(env.m.ctx.lockout.isGloballyLocked(), true);
    const { io } = cliIO(env.home);
    assert.equal(await runCli(["unlock"], io), 0);
    assert.equal(env.m.ctx.lockout.isGloballyLocked(), false);
  });

  it("status reports state through mocked launchctl and tailscale", async () => {
    const { io, out, mac } = cliIO(env.home);
    assert.equal(await runCli(["status"], io), 0);
    const s = out.join("");
    assert.match(s, /Server:/);
    assert.match(s, /Remote Control:/);
    assert.match(s, /Funnel:/);
    assert.match(s, /Passphrase:\s+set/);
    assert.ok(mac.callsTo("/bin/launchctl").length >= 2);
  });

  it("stop and start run the expected mocked commands", async () => {
    const dom = `gui/${process.getuid!()}`;
    const a = cliIO(env.home, undefined, { tailscaleExists: () => true });
    a.mac.tailscaleExists = true;
    assert.equal(await runCli(["stop"], a.io), 0);
    let cmds = a.mac.calls.map((c) => `${path.basename(c.file)} ${c.args.join(" ")}`);
    assert.ok(cmds.some((c) => c.startsWith("launchctl bootout") && c.includes(`${dom}/local.michelle.server`)), cmds.join("\n"));
    assert.ok(cmds.some((c) => /funnel/.test(c)), cmds.join("\n"));
    assert.ok(!cmds.some((c) => c.includes("remote-control")), "plain stop leaves Remote Control alone");
    const b = cliIO(env.home, undefined, { tailscaleExists: () => true });
    assert.equal(await runCli(["stop", "--all"], b.io), 0);
    cmds = b.mac.calls.map((c) => `${path.basename(c.file)} ${c.args.join(" ")}`);
    assert.ok(cmds.some((c) => c.includes("bootout") && c.includes("local.michelle.remote-control")));
    const c = cliIO(env.home, undefined, { tailscaleExists: () => true });
    assert.equal(await runCli(["start", "--all"], c.io), 0);
    cmds = c.mac.calls.map((x) => `${path.basename(x.file)} ${x.args.join(" ")}`);
    assert.ok(cmds.some((x) => x.startsWith("launchctl bootstrap") && x.includes("local.michelle.server.plist")));
    assert.ok(cmds.some((x) => x.startsWith("launchctl bootstrap") && x.includes("local.michelle.remote-control.plist")));
  });

  it("unknown commands print usage and fail", async () => {
    const { io, err } = cliIO(env.home);
    assert.equal(await runCli(["bogus"], io), 2);
    assert.match(err.join(""), /Usage/);
  });
});

describe("CLI subprocess", () => {
  it("passphrase set reads the passphrase from stdin and honours MICHELLE_HOME", () => {
    const home = tmp("michelle-cli-");
    try {
      const cli = path.resolve(import.meta.dirname, "..", "src", "cli.js");
      const r = spawnSync(process.execPath, [cli, "passphrase", "set"], { input: "subprocess passphrase\n", env: { ...process.env, MICHELLE_HOME: home }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(path.join(home, "support", "michelle.db")));
      const db = openDb(resolveDirs({ MICHELLE_HOME: home } as any));
      assert.equal(hasPassphrase(db), true);
      const row = db.prepare("SELECT value FROM meta WHERE key = 'passphrase_hash'").get() as { value: string } | undefined;
      assert.ok(row?.value.startsWith("scrypt$"));
      assert.ok(!row!.value.includes("subprocess passphrase"));
      db.close();
      assert.equal((fs.statSync(path.join(home, "support", "michelle.db")).mode & 0o777), 0o600);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("platform helpers", () => {
  it("resolveClaude prefers PATH, then the newest nvm version", () => {
    const home = tmp("michelle-home-");
    const binDir = tmp("michelle-bin-");
    try {
      for (const v of ["v20.1.0", "v24.19.0", "v9.0.0"]) {
        fs.mkdirSync(path.join(home, ".nvm/versions/node", v, "bin"), { recursive: true });
        fs.writeFileSync(path.join(home, ".nvm/versions/node", v, "bin/claude"), "#!/bin/sh\n", { mode: 0o755 });
      }
      assert.equal(resolveClaude({ envPath: "/nonexistent", home }), path.join(home, ".nvm/versions/node/v24.19.0/bin/claude"));
      fs.writeFileSync(path.join(binDir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
      assert.equal(resolveClaude({ envPath: binDir, home }), path.join(binDir, "claude"));
      assert.equal(resolveClaude({ envPath: "/nonexistent", home: path.join(home, "none") }), undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("findExecutable ignores non-executable files and missing names", () => {
    const d = tmp("michelle-bin-");
    try {
      fs.writeFileSync(path.join(d, "tool"), "x", { mode: 0o644 });
      assert.equal(findExecutable("tool", d), undefined);
      fs.chmodSync(path.join(d, "tool"), 0o755);
      assert.equal(findExecutable("tool", d), path.join(d, "tool"));
      assert.equal(findExecutable("nothing-here", d), undefined);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("parseSleepInfo detects assertions, SleepDisabled and Amphetamine", () => {
    const none = parseSleepInfo("   PreventUserIdleSystemSleep     0\n   PreventSystemSleep             0\n", " SleepDisabled\t\t0\n");
    assert.equal(none.anyActive, false);
    assert.equal(parseSleepInfo("   PreventUserIdleSystemSleep     1\n", "").preventIdleSleep, true);
    assert.equal(parseSleepInfo("", " SleepDisabled\t\t1\n").anyActive, true);
    const amph = parseSleepInfo("   pid 123(Amphetamine): [0x1] 00:10:00 NoIdleSleepAssertion named: \"x\"\n", "");
    assert.equal(amph.amphetamineAssertion, true);
    assert.equal(amph.anyActive, true);
  });

  it("parseBattery parses pmset output", () => {
    assert.deepEqual(parseBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t55%; discharging; 3:00 remaining\n"), { source: "Battery Power", percent: 55, state: "discharging" });
    assert.equal(parseBattery("Now drawing from 'AC Power'\n").percent, undefined);
  });
});

describe("truncate", () => {
  it("returns short strings unchanged", () => {
    assert.deepEqual(truncate("abc", 3), { text: "abc", truncated: false });
  });

  it("cuts at a character boundary without a replacement character", () => {
    assert.deepEqual(truncate("a\u00e9b", 2), { text: "a", truncated: true });
    assert.deepEqual(truncate("a\u00e9b", 3), { text: "a\u00e9", truncated: true });
    assert.deepEqual(truncate("\u{1f600}\u{1f600}", 7), { text: "\u{1f600}", truncated: true });
    assert.deepEqual(truncate("\u3042\u3044", 5), { text: "\u3042", truncated: true });
  });
});

describe("health check", () => {
  it("GET /healthz returns only the status and the package version without authentication", async () => {
    const env = await startTestServer();
    try {
      const r = await fetch(`${env.base}/healthz`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type") ?? "", /application\/json/);
      const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
      assert.deepEqual(await r.json(), { status: "ok", version: pkg.version });
      const query = await fetch(`${env.base}/healthz?x=1`);
      assert.equal(query.status, 200);
      const head = await fetch(`${env.base}/healthz`, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-type"), r.headers.get("content-type"));
      assert.equal(head.headers.get("cache-control"), "no-store");
      assert.equal(await head.text(), "");
      const init = await new McpClient(env.base, (await fullLogin(env)).access_token).initialize();
      assert.equal(init.result.serverInfo.version, pkg.version);
    } finally {
      await env.cleanup();
    }
  });

  it("answers other methods with 405 and rejects a foreign Origin", async () => {
    const env = await startTestServer();
    try {
      for (const method of ["POST", "PUT", "DELETE"]) {
        const r = await fetch(`${env.base}/healthz`, { method });
        assert.equal(r.status, 405, method);
        assert.equal(r.headers.get("allow"), "GET, HEAD");
      }
      const foreign = await fetch(`${env.base}/healthz`, { headers: { Origin: "https://evil.example" } });
      assert.equal(foreign.status, 403);
    } finally {
      await env.cleanup();
    }
  });
});
