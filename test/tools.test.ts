import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { connectMcp, startTestServer, type McpClient, type TestEnv } from "./helpers.js";

const EXPECTED_TOOLS = [
  "read_file", "write_file", "edit_file", "list_directory", "move_path", "copy_path", "trash_path", "download_file", "upload_file", "search_files", "stat_path",
  "run_command", "start_job", "send_input", "get_job_output", "stop_job", "list_jobs", "claude_run", "claude_job_result",
  "remote_control_status", "remote_control_start", "remote_control_restart", "remote_control_stop",
  "take_screenshot", "get_clipboard", "set_clipboard", "open_target", "start_chrome",
  "run_osascript", "show_notification",
  "system_status", "list_processes", "kill_process",
];

/** A fake `claude -p` child process. */
function fakeChild(output: string, code = 0) {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const chunks: Buffer[] = [];
  child.stdin = new PassThrough();
  child.stdin.on("data", (d: Buffer) => chunks.push(d));
  child.stdinData = () => Buffer.concat(chunks).toString();
  child.pid = 999999;
  child.kill = () => true;
  setTimeout(() => {
    child.stdout.write(output);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", code, null);
  }, 30);
  return child;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const parse = (t: string) => JSON.parse(t);

describe("MCP protocol and annotations", () => {
  let env: TestEnv;
  before(async () => void (env = await startTestServer()));
  after(() => env.cleanup());

  for (const v of ["2025-06-18", "2025-11-25"]) {
    it(`initializes with protocol ${v} and a session id`, async () => {
      const { mcp } = await connectMcp(env, v);
      assert.ok(mcp.sessionId);
      const list = await mcp.rpc("tools/list");
      assert.equal(list.result.tools.length, EXPECTED_TOOLS.length);
    });
  }

  it("lists all tools, each with all four explicit annotations", async () => {
    const { mcp } = await connectMcp(env);
    const tools = (await mcp.rpc("tools/list")).result.tools;
    assert.deepEqual(tools.map((t: any) => t.name).sort(), [...EXPECTED_TOOLS].sort());
    for (const t of tools) {
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
        assert.equal(typeof t.annotations?.[k], "boolean", `${t.name}.${k}`);
      }
      assert.ok(t.description?.length > 10, t.name);
    }
    const byName = Object.fromEntries(tools.map((t: any) => [t.name, t.annotations]));
    assert.equal(byName.read_file.readOnlyHint, true);
    assert.equal(byName.trash_path.destructiveHint, true);
    assert.equal(byName.kill_process.destructiveHint, true);
    assert.equal(byName.run_command.openWorldHint, true);
  });

  it("rejects requests without a session, with an unknown session, and from another client", async () => {
    const { mcp } = await connectMcp(env);
    const other = await connectMcp(env);
    const raw = (token: string, sid?: string) =>
      fetch(`${env.base}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}`, ...(sid ? { "Mcp-Session-Id": sid } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    assert.equal((await raw(other.tokens.access_token)).status, 400);
    assert.equal((await raw(other.tokens.access_token, "nonexistent")).status, 404);
    const cross = await raw(other.tokens.access_token, mcp.sessionId!);
    assert.ok([403, 404].includes(cross.status));
    const get = await fetch(`${env.base}/mcp`, { headers: { Authorization: `Bearer ${other.tokens.access_token}`, Accept: "text/event-stream" } });
    assert.equal(get.status, 405);
  });
});

describe("file tools (real, in a temp directory)", () => {
  let env: TestEnv;
  let mcp: McpClient;
  let dir: string;
  before(async () => {
    env = await startTestServer();
    mcp = (await connectMcp(env)).mcp;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "michelle-files-"));
  });
  after(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await env.cleanup();
  });

  it("stat_path describes files, directories and symlinks, and reports a missing path as an error", async () => {
    const f = path.join(dir, "stat.txt");
    fs.writeFileSync(f, "hello");
    fs.chmodSync(f, 0o640);
    const r = parse(await mcp.callText("stat_path", { path: f }));
    assert.equal(r.type, "file");
    assert.equal(r.size, 5);
    assert.equal(r.mode, "0640");
    for (const k of ["mtime", "ctime", "birthtime"]) assert.equal(new Date(r[k]).toISOString(), r[k]);
    assert.equal(parse(await mcp.callText("stat_path", { path: dir })).type, "directory");
    const link = path.join(dir, "stat-link");
    fs.symlinkSync(f, link);
    const l = parse(await mcp.callText("stat_path", { path: link }));
    assert.equal(l.type, "symlink");
    assert.equal(l.link_target, f);
    const followed = parse(await mcp.callText("stat_path", { path: link, follow_symlinks: true }));
    assert.equal(followed.type, "file");
    assert.equal(followed.link_target, undefined);
    const miss = await mcp.call("stat_path", { path: path.join(dir, "missing") });
    assert.equal(miss.isError, true);
    assert.match(miss.content[0].text, /ENOENT/);
  });

  it("write_file, read_file with line range, edit_file", async () => {
    const f = path.join(dir, "a.txt");
    await mcp.callText("write_file", { path: f, content: "one\ntwo\nthree\nfour\n" });
    assert.equal(fs.readFileSync(f, "utf8"), "one\ntwo\nthree\nfour\n");
    const exists = await mcp.call("write_file", { path: f, content: "x" });
    assert.equal(exists.isError, true);
    assert.equal(fs.readFileSync(f, "utf8"), "one\ntwo\nthree\nfour\n");
    await mcp.callText("write_file", { path: f, content: "one\ntwo\nthree\nfour\n", overwrite: true });
    const part = await mcp.callText("read_file", { path: f, start_line: 2, line_count: 2 });
    assert.match(part, /two/);
    assert.match(part, /three/);
    assert.ok(!/four/.test(part));
    await mcp.callText("edit_file", { path: f, old_string: "two", new_string: "2" });
    assert.match(fs.readFileSync(f, "utf8"), /\n2\n/);
    const miss = await mcp.call("edit_file", { path: f, old_string: "absent", new_string: "x" });
    assert.equal(miss.isError, true);
    await mcp.callText("write_file", { path: path.join(dir, "dup.txt"), content: "a a a" });
    const amb = await mcp.call("edit_file", { path: path.join(dir, "dup.txt"), old_string: "a", new_string: "b" });
    assert.equal(amb.isError, true);
    await mcp.callText("edit_file", { path: path.join(dir, "dup.txt"), old_string: "a", new_string: "b", replace_all: true });
    assert.equal(fs.readFileSync(path.join(dir, "dup.txt"), "utf8"), "b b b");
  });

  it("list_directory, move_path, copy_path", async () => {
    fs.mkdirSync(path.join(dir, "sub/deep"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sub/deep/f.txt"), "f");
    const listing = await mcp.callText("list_directory", { path: dir, depth: 2 });
    assert.match(listing, /sub/);
    assert.match(listing, /deep/);
    await mcp.callText("copy_path", { source: path.join(dir, "sub"), destination: path.join(dir, "sub2") });
    assert.ok(fs.existsSync(path.join(dir, "sub2/deep/f.txt")));
    await mcp.callText("move_path", { source: path.join(dir, "sub2"), destination: path.join(dir, "sub3") });
    assert.ok(!fs.existsSync(path.join(dir, "sub2")));
    assert.ok(fs.existsSync(path.join(dir, "sub3/deep/f.txt")));
    const clash = await mcp.call("move_path", { source: path.join(dir, "sub3"), destination: path.join(dir, "sub") });
    assert.equal(clash.isError, true);
  });

  it("move_path overwrite=true replaces a non-empty directory and refuses nested paths", async () => {
    const src = path.join(dir, "mv-src");
    const dst = path.join(dir, "mv-dst");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "new.txt"), "new");
    fs.mkdirSync(path.join(dst, "inner"), { recursive: true });
    fs.writeFileSync(path.join(dst, "inner/old.txt"), "old");
    await mcp.callText("move_path", { source: src, destination: dst, overwrite: true });
    assert.ok(!fs.existsSync(src));
    assert.equal(fs.readFileSync(path.join(dst, "new.txt"), "utf8"), "new");
    assert.ok(!fs.existsSync(path.join(dst, "inner")));
    fs.mkdirSync(path.join(dst, "child"));
    for (const [source, destination] of [[dst, dst], [dst, path.join(dst, "child")], [path.join(dst, "child"), dst]]) {
      const r = await mcp.call("move_path", { source, destination, overwrite: true });
      assert.equal(r.isError, true);
    }
    assert.ok(fs.existsSync(path.join(dst, "new.txt")));
  });

  it("download_file and upload_file round-trip binary data", async () => {
    const data = Buffer.from([0, 1, 2, 250, 251, 252]);
    const f = path.join(dir, "bin.dat");
    await mcp.callText("upload_file", { path: f, content_base64: data.toString("base64") });
    assert.deepEqual(fs.readFileSync(f), data);
    const dl = await mcp.callText("download_file", { path: f });
    assert.ok(dl.includes(data.toString("base64")));
    const again = await mcp.call("upload_file", { path: f, content_base64: "AA==" });
    assert.equal(again.isError, true);
  });

  it("trash_path calls /usr/bin/trash through the injected exec", async () => {
    const f = path.join(dir, "gone.txt");
    fs.writeFileSync(f, "x");
    await mcp.callText("trash_path", { path: f });
    const calls = env.mac.callsTo("/usr/bin/trash");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, [f]);
  });

  it("search_files falls back to grep and find when rg is absent", async () => {
    fs.writeFileSync(path.join(dir, "needle.txt"), "hay\nfind the NEEDLE here\n");
    fs.writeFileSync(path.join(dir, "other.md"), "NEEDLE too\n");
    const g = parse(await mcp.callText("search_files", { path: dir, query: "NEEDLE" }));
    assert.equal(g.tool, "grep");
    assert.equal(g.results.length, 2);
    const gi = parse(await mcp.callText("search_files", { path: dir, query: "NEEDLE", name_glob: "*.md" }));
    assert.equal(gi.results.length, 1);
    const f = parse(await mcp.callText("search_files", { path: dir, name_glob: "needle*" }));
    assert.equal(f.tool, "find");
    assert.equal(f.results.length, 1);
    const none = await mcp.call("search_files", { path: dir });
    assert.equal(none.isError, true);
  });

  it("search_files uses rg when findExecutable finds one", async () => {
    const e2 = await startTestServer({ deps: { findExecutable: (n: string) => (n === "rg" ? "/fake/bin/rg" : undefined) } });
    try {
      const { mcp: m2 } = await connectMcp(e2);
      e2.mac.rgOutput = "/x/a.txt:1:hit\n";
      const r = parse(await m2.callText("search_files", { path: dir, query: "hit" }));
      assert.equal(r.tool, "rg");
      assert.deepEqual(r.results, ["/x/a.txt:1:hit"]);
      assert.equal(e2.mac.callsTo("/fake/bin/rg").length, 1);
    } finally {
      await e2.cleanup();
    }
  });
});

describe("shell and job tools (real shell, temp dir)", () => {
  let env: TestEnv;
  let mcp: McpClient;
  let spawned: Array<{ file: string; args: string[]; cwd?: string; child: any }>;
  before(async () => {
    spawned = [];
    env = await startTestServer({
      deps: {
        resolveClaude: () => "/fake/claude",
        spawnClaude: (file: string, args: string[], opts: { cwd?: string }) => {
          const child = fakeChild("claude says hi\n");
          spawned.push({ file, args, cwd: opts.cwd, child });
          return child;
        },
      },
    });
    mcp = (await connectMcp(env)).mcp;
  });
  after(() => env.cleanup());

  it("run_command returns output, exit code and honours cwd", async () => {
    const tmp = fs.realpathSync(os.tmpdir());
    const r = parse(await mcp.callText("run_command", { command: "echo out; echo err 1>&2; pwd", cwd: tmp }));
    assert.equal(r.exit_code, 0);
    assert.match(r.stdout, /out/);
    assert.ok(r.stdout.includes(tmp));
    assert.match(r.stderr, /err/);
    const bad = await mcp.call("run_command", { command: "exit 3" });
    assert.equal(bad.isError, true);
    assert.equal(parse(bad.content[0].text).exit_code, 3);
  });

  it("run_command times out", async () => {
    const r = await mcp.call("run_command", { command: "sleep 5", timeout: 1 });
    assert.equal(r.isError, true);
    assert.equal(parse(r.content[0].text).timed_out, true);
  });

  it("run_command caps and marks truncated output", async () => {
    const r = parse(await mcp.callText("run_command", { command: "head -c 400000 /dev/zero | tr '\\0' 'a'" }));
    assert.equal(r.truncated, true);
    assert.ok(r.stdout.length < 300_000);
  });

  it("run_command stops at the byte cap without splitting a multi-byte character", async () => {
    const cap = env.m.ctx.config.limits.outputBytes;
    // Each line is 3 bytes and the cap is 1 mod 3, so the cap falls inside the first byte of a two-byte character.
    assert.equal(cap % 3, 1);
    const r = parse(await mcp.callText("run_command", { command: `yes 'é' | head -c ${cap * 2}` }));
    assert.equal(r.truncated, true);
    assert.equal(Buffer.byteLength(r.stdout), cap - 1);
    assert.ok(!r.stdout.includes("\ufffd"));
  });

  it("start_job, get_job_output, list_jobs, stop_job", async () => {
    const j = parse(await mcp.callText("start_job", { command: "echo started; sleep 30" }));
    assert.ok(j.job_id);
    await sleep(500);
    const out = parse(await mcp.callText("get_job_output", { job_id: j.job_id }));
    assert.match(out.output, /started/);
    assert.equal(out.status, "running");
    const list = parse(await mcp.callText("list_jobs"));
    assert.ok(list.some((x: any) => x.job_id === j.job_id));
    await mcp.callText("stop_job", { job_id: j.job_id });
    await sleep(500);
    const after = parse(await mcp.callText("get_job_output", { job_id: j.job_id }));
    assert.notEqual(after.status, "running");
    const unknown = await mcp.call("get_job_output", { job_id: "nope" });
    assert.equal(unknown.isError, true);
  });

  it("start_job merges env over the server environment", async () => {
    const j = parse(await mcp.callText("start_job", { command: "echo \"$MICHELLE_TEST_VAR:$HOME\"", env: { MICHELLE_TEST_VAR: "hello" } }));
    await sleep(600);
    const out = parse(await mcp.callText("get_job_output", { job_id: j.job_id }));
    assert.match(out.output, /^hello:\/.+/m);
  });

  it("send_input feeds a running job and close_stdin ends it", async () => {
    const j = parse(await mcp.callText("start_job", { command: "cat", stdin: true }));
    assert.equal(j.stdin_open, true);
    assert.match(await mcp.callText("send_input", { job_id: j.job_id, text: "first\n" }), /Sent 6/);
    await sleep(500);
    assert.match(parse(await mcp.callText("get_job_output", { job_id: j.job_id })).output, /first/);
    await mcp.callText("send_input", { job_id: j.job_id, text: "second\n", close_stdin: true });
    await sleep(600);
    const out = parse(await mcp.callText("get_job_output", { job_id: j.job_id }));
    assert.match(out.output, /second/);
    assert.equal(out.status, "exited");
    const again = await mcp.call("send_input", { job_id: j.job_id, text: "late" });
    assert.equal(again.isError, true);
    assert.match(again.content[0].text, /not running/);
    const unknown = await mcp.call("send_input", { job_id: "nope", text: "x" });
    assert.equal(unknown.isError, true);
  });

  it("send_input fails once stdin is closed while the job still runs", async () => {
    const j = parse(await mcp.callText("start_job", { command: "exec 0<&-; sleep 30", stdin: true }));
    await mcp.callText("send_input", { job_id: j.job_id, text: "", close_stdin: true });
    const r = await mcp.call("send_input", { job_id: j.job_id, text: "x" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /stdin is closed/);
    await mcp.callText("stop_job", { job_id: j.job_id, force: true });
  });

  it("without stdin=true, start_job closes stdin as before and send_input is refused", async () => {
    const j = parse(await mcp.callText("start_job", { command: "cat; echo end" }));
    assert.equal(j.stdin_open, false);
    await sleep(600);
    const out = parse(await mcp.callText("get_job_output", { job_id: j.job_id }));
    assert.equal(out.status, "exited");
    assert.match(out.output, /end/);
    const long = parse(await mcp.callText("start_job", { command: "sleep 30" }));
    const r = await mcp.call("send_input", { job_id: long.job_id, text: "x" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /without stdin=true/);
    await mcp.callText("stop_job", { job_id: long.job_id });
  });

  it("start_job terminates a job at timeout_sec and records that it timed out", async () => {
    const j = parse(await mcp.callText("start_job", { command: "sleep 30", timeout_sec: 1 }));
    assert.equal(j.timeout_sec, 1);
    await sleep(1800);
    const out = parse(await mcp.callText("get_job_output", { job_id: j.job_id }));
    assert.equal(out.status, "timed_out");
  });

  it("start_job bounds timeout_sec by the configured maximum", async () => {
    const max = env.m.ctx.config.limits.commandMaxTimeoutSec;
    const j = parse(await mcp.callText("start_job", { command: "sleep 30", timeout_sec: max + 1000 }));
    assert.equal(j.timeout_sec, max);
    await mcp.callText("stop_job", { job_id: j.job_id });
  });

  it("a finished job reports its exit code", async () => {
    const j = parse(await mcp.callText("start_job", { command: "echo done; exit 4" }));
    await sleep(600);
    const out = parse(await mcp.callText("get_job_output", { job_id: j.job_id }));
    assert.equal(out.exit_code, 4);
    assert.match(out.output, /done/);
  });

  it("claude_run passes --permission-mode auto when permission_mode is omitted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "michelle-claude-"));
    try {
      const before = spawned.length;
      parse(await mcp.callText("claude_run", { prompt: "hi", cwd: dir }));
      await sleep(300);
      const args = spawned[before].args;
      assert.equal(args[args.indexOf("--permission-mode") + 1], "auto");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("claude_run passes explicit permission modes through and rejects unknown ones", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "michelle-claude-"));
    try {
      for (const mode of ["manual", "acceptEdits", "plan", "dontAsk", "auto"]) {
        const before = spawned.length;
        parse(await mcp.callText("claude_run", { prompt: "hi", cwd: dir, permission_mode: mode }));
        await sleep(300);
        const args = spawned[before].args;
        assert.equal(args[args.indexOf("--permission-mode") + 1], mode);
      }
      const before = spawned.length;
      const bad = await mcp.call("claude_run", { prompt: "hi", cwd: dir, permission_mode: "--bad" });
      assert.ok(JSON.stringify(bad).includes("permission_mode"), "invalid permission_mode is rejected");
      await sleep(100);
      assert.equal(spawned.length, before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("claude_run starts a mocked claude job and claude_job_result returns its output", async () => {
    spawned.length = 0;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "michelle-claude-"));
    try {
      const j = parse(await mcp.callText("claude_run", { prompt: "--dangerous prompt", cwd: dir, model: "sonnet", permission_mode: "plan", max_turns: 3 }));
      assert.ok(j.job_id);
      await sleep(300);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].file, "/fake/claude");
      assert.equal(spawned[0].cwd, dir);
      assert.equal(spawned[0].args[0], "-p");
      assert.ok(!spawned[0].args.includes("--dangerous prompt"), "prompt is not passed in argv");
      assert.ok(spawned[0].args.join(" ").includes("--model sonnet"));
      assert.ok(spawned[0].args.join(" ").includes("--permission-mode plan"));
      assert.ok(spawned[0].args.join(" ").includes("--max-turns 3"));
      assert.equal(spawned[0].child.stdinData(), "--dangerous prompt");
      const res = parse(await mcp.callText("claude_job_result", { job_id: j.job_id }));
      assert.equal(res.status, "exited");
      assert.match(res.output, /claude says hi/);
      const shellJob = parse(await mcp.callText("start_job", { command: "true" }));
      const wrong = await mcp.call("claude_job_result", { job_id: shellJob.job_id });
      assert.equal(wrong.isError, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("claude_run reports a missing claude binary and rejects bad model names", async () => {
    const e2 = await startTestServer({ deps: { resolveClaude: () => undefined } });
    try {
      const { mcp: m2 } = await connectMcp(e2);
      const r = await m2.call("claude_run", { prompt: "hi", cwd: os.tmpdir() });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /not found/);
      const bad = await mcp.rpc("tools/call", { name: "claude_run", arguments: { prompt: "hi", cwd: os.tmpdir(), model: "a b; rm" } });
      assert.ok(bad.error || bad.result?.isError);
      const dash = await mcp.rpc("tools/call", { name: "claude_run", arguments: { prompt: "hi", cwd: os.tmpdir(), model: "--dangerous" } });
      assert.ok(dash.error || dash.result?.isError);
    } finally {
      await e2.cleanup();
    }
  });
});

describe("Mac tools (all side effects mocked)", () => {
  let env: TestEnv;
  let mcp: McpClient;
  before(async () => {
    env = await startTestServer();
    mcp = (await connectMcp(env)).mcp;
  });
  after(() => env.cleanup());

  it("screenshot returns an image and does not leave the file behind", async () => {
    const r = await mcp.call("take_screenshot");
    assert.equal(r.content[0].type, "image");
    assert.equal(r.content[0].mimeType, "image/png");
    const c = env.mac.callsTo("/usr/sbin/screencapture")[0];
    assert.ok(c.args.includes("-x"));
    assert.ok(!fs.existsSync(c.args[c.args.length - 1]));
  });

  it("get_clipboard and set_clipboard use pbpaste and pbcopy", async () => {
    assert.equal(await mcp.callText("get_clipboard"), "initial clipboard");
    await mcp.callText("set_clipboard", { text: "new value" });
    assert.equal(env.mac.clipboard, "new value");
    assert.equal(env.mac.callsTo("/usr/bin/pbcopy")[0].input, "new value");
  });

  it("open_target, run_osascript and show_notification go through exec", async () => {
    await mcp.callText("open_target", { target: "https://example.com", app: "Safari" });
    const open = env.mac.callsTo("/usr/bin/open")[0];
    assert.deepEqual(open.args.slice(-1), ["https://example.com"]);
    assert.ok(open.args.includes("-a"));
    await mcp.callText("run_osascript", { script: 'return "hi"', language: "JavaScript" });
    const osa = env.mac.callsTo("/usr/bin/osascript")[0];
    assert.deepEqual(osa.args.slice(0, 2), ["-l", "JavaScript"]);
    assert.equal(osa.input, 'return "hi"');
    await mcp.callText("show_notification", { message: 'say "quoted" \\ text', title: "T" });
    const n = env.mac.callsTo("/usr/bin/osascript").at(-1)!;
    assert.ok(n.args.includes('say "quoted" \\ text'), "message is passed as an argv value, not interpolated");
    assert.ok(!(n.input ?? "").includes("quoted"));
  });

  it("remote_control_* use launchctl with gui/<uid> and the fixed label", async () => {
    const dom = `gui/${process.getuid!()}`;
    const st = parse(await mcp.callText("remote_control_status"));
    assert.equal(st.loaded, true);
    assert.equal(st.running, true);
    assert.deepEqual(env.mac.callsTo("/bin/launchctl")[0].args, ["print", `${dom}/local.michelle.remote-control`]);
    env.mac.calls.length = 0;
    await mcp.call("remote_control_restart");
    assert.ok(env.mac.callsTo("/bin/launchctl").some((c) => c.args.join(" ") === `kickstart -k ${dom}/local.michelle.remote-control`));
    env.mac.calls.length = 0;
    await mcp.call("remote_control_stop");
    assert.ok(env.mac.callsTo("/bin/launchctl").some((c) => c.args.join(" ") === `bootout ${dom}/local.michelle.remote-control`));
    env.mac.calls.length = 0;
    env.mac.launchctlLoaded = false;
    await mcp.call("remote_control_start");
    const lc = env.mac.callsTo("/bin/launchctl").map((c) => c.args[0]);
    assert.ok(lc.includes("bootstrap") || lc.includes("enable") || lc.includes("kickstart"), lc.join(","));
    env.mac.launchctlLoaded = true;
    for (const c of env.mac.callsTo("/bin/launchctl")) assert.ok(c.args.every((a) => !/^gui\/\d+$/.test(a) || a === dom));
  });

  it("system_status warns when nothing prevents sleep, and not when an assertion exists", async () => {
    let s = parse(await mcp.callText("system_status"));
    assert.ok(s.warnings.some((w: string) => /sleep/i.test(w)));
    assert.equal(s.battery.percent, 87);
    env.mac.assertions = "Assertion status system-wide:\n   PreventUserIdleSystemSleep     1\n";
    s = parse(await mcp.callText("system_status"));
    assert.ok(!s.warnings.some((w: string) => /sleep/i.test(w)));
    env.mac.assertions = "   PreventUserIdleSystemSleep     0\n";
    env.mac.pmsetSettings = " SleepDisabled\t\t1\n";
    s = parse(await mcp.callText("system_status"));
    assert.ok(!s.warnings.some((w: string) => /sleep/i.test(w)));
    env.mac.pmsetSettings = " SleepDisabled\t\t0\n";
  });

  it("list_processes parses ps and kill_process uses the injected kill", async () => {
    const l = parse(await mcp.callText("list_processes", { filter: "something" }));
    assert.ok(JSON.stringify(l).includes("/usr/bin/something"));
    await mcp.callText("kill_process", { pid: 777, signal: "SIGTERM" });
    assert.deepEqual(env.mac.killed, [{ pid: 777, signal: "SIGTERM" }]);
    const bad = await mcp.rpc("tools/call", { name: "kill_process", arguments: { pid: 1 } });
    assert.ok(bad.error || bad.result?.isError);
    assert.equal(env.mac.killed.length, 1);
  });
});
