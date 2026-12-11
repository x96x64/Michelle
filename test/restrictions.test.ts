import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { type Config, defaultConfig, loadConfig } from "../src/config.js";
import { resolveDirs } from "../src/paths.js";
import { connectMcp, startTestServer, type TestEnv } from "./helpers.js";

function loadFrom(content: unknown) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "michelle-cfg-"));
  try {
    const dirs = resolveDirs({ MICHELLE_HOME: home } as NodeJS.ProcessEnv);
    fs.mkdirSync(dirs.support, { recursive: true });
    fs.writeFileSync(path.join(dirs.support, "config.json"), JSON.stringify(content));
    return loadConfig(dirs);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function testConfig(patch: (c: Config) => void): Config {
  const c = defaultConfig();
  c.port = 0;
  patch(c);
  return c;
}

describe("tools.disabled", () => {
  const envs: TestEnv[] = [];
  after(async () => {
    for (const e of envs) await e.cleanup();
  });

  it("defaults to an empty list and keeps the defaults for invalid values", () => {
    assert.deepEqual(loadFrom({}).tools, { disabled: [] });
    for (const tools of [{ disabled: "run_command" }, { disabled: [1] }, { extra: true }, "none"]) {
      assert.deepEqual(loadFrom({ tools }).tools, { disabled: [] });
    }
    assert.deepEqual(loadFrom({ tools: { disabled: ["run_osascript"] } }).tools, { disabled: ["run_osascript"] });
  });

  it("does not register disabled tools, and logs unknown names once at startup", async () => {
    const logs: string[] = [];
    const env = await startTestServer({
      config: testConfig((c) => void (c.tools.disabled = ["run_command", "run_osascript", "no_such_tool"])),
      log: (m) => void logs.push(m),
    });
    envs.push(env);
    const { mcp } = await connectMcp(env);
    const names = (await mcp.rpc("tools/list")).result.tools.map((t: any) => t.name);
    assert.ok(!names.includes("run_command"));
    assert.ok(!names.includes("run_osascript"));
    assert.ok(names.includes("start_job"));
    const r = await mcp.rpc("tools/call", { name: "run_command", arguments: { command: "true" } });
    assert.ok(r.error || r.result?.isError);
    const unknown = logs.filter((l) => l.includes("tools.disabled"));
    assert.equal(unknown.length, 1);
    assert.match(unknown[0], /no_such_tool/);
    assert.ok(!unknown[0].includes("run_command"));
  });
});

describe("paths.allowedRoots", () => {
  const envs: TestEnv[] = [];
  const bases: string[] = [];
  let base: string;
  let root: string;
  let outside: string;
  const setup = async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "michelle-roots-")));
    bases.push(base);
    root = path.join(base, "root");
    outside = path.join(base, "outside");
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, "in.txt"), "inside");
    fs.writeFileSync(path.join(outside, "out.txt"), "outside");
    fs.symlinkSync(outside, path.join(root, "escape"));
    fs.symlinkSync(path.join(outside, "new.txt"), path.join(root, "dangling"));
    const env = await startTestServer({ config: testConfig((c) => void (c.paths.allowedRoots = [root])) });
    envs.push(env);
    return (await connectMcp(env)).mcp;
  };
  after(async () => {
    for (const e of envs) await e.cleanup();
    for (const b of bases) fs.rmSync(b, { recursive: true, force: true });
  });

  it("defaults to unrestricted and keeps the defaults for invalid values", () => {
    assert.deepEqual(loadFrom({}).paths, { allowedRoots: [] });
    for (const paths of [{ allowedRoots: "/tmp" }, { allowedRoots: ["relative"] }, { allowedRoots: [1] }, { x: 1 }]) {
      assert.deepEqual(loadFrom({ paths }).paths, { allowedRoots: [] });
    }
    assert.deepEqual(loadFrom({ paths: { allowedRoots: ["~/work", "/tmp"] } }).paths.allowedRoots, ["~/work", "/tmp"]);
  });

  it("allows paths inside a root, including targets that do not exist yet", async () => {
    const mcp = await setup();
    assert.equal(await mcp.callText("read_file", { path: path.join(root, "in.txt") }), "inside");
    await mcp.callText("write_file", { path: path.join(root, "deep", "new", "f.txt"), content: "x" });
    assert.equal((await mcp.call("stat_path", { path: path.join(root, "missing") })).isError, true);
    assert.equal(parseStat(await mcp.callText("stat_path", { path: root })), "directory");
  });

  it("rejects paths outside the roots, with .. segments, and through symbolic links", async () => {
    const mcp = await setup();
    const denied = async (tool: string, args: Record<string, unknown>) => {
      const r = await mcp.call(tool, args);
      assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)}`);
      assert.match(r.content[0].text, /outside the allowed roots/);
    };
    const out = path.join(outside, "out.txt");
    await denied("read_file", { path: out });
    await denied("read_file", { path: path.join(root, "..", "outside", "out.txt") });
    await denied("read_file", { path: path.join(root, "escape", "out.txt") });
    await denied("write_file", { path: path.join(root, "escape", "w.txt"), content: "x" });
    await denied("write_file", { path: path.join(root, "dangling"), content: "x" });
    await denied("write_file", { path: path.join(outside, "new", "w.txt"), content: "x" });
    await denied("edit_file", { path: out, old_string: "a", new_string: "b" });
    await denied("list_directory", { path: outside });
    await denied("stat_path", { path: out });
    await denied("search_files", { path: outside, name_glob: "*.txt" });
    await denied("download_file", { path: out });
    await denied("upload_file", { path: path.join(outside, "u.bin"), content_base64: "QUJD" });
    await denied("trash_path", { path: out });
    await denied("copy_path", { source: path.join(root, "in.txt"), destination: path.join(outside, "c.txt") });
    await denied("copy_path", { source: out, destination: path.join(root, "c.txt") });
    await denied("move_path", { source: path.join(root, "in.txt"), destination: path.join(outside, "m.txt") });
    await denied("run_command", { command: "pwd", cwd: outside });
    await denied("start_job", { command: "pwd", cwd: outside });
    await denied("claude_run", { prompt: "hi", cwd: outside });
    assert.ok(!fs.existsSync(path.join(outside, "new.txt")));
    assert.ok(!fs.existsSync(path.join(outside, "w.txt")));
    const ok = JSON.parse(await mcp.callText("run_command", { command: "pwd", cwd: root }));
    assert.equal(ok.exit_code, 0);
  });

  it("does not treat a sibling with the same prefix as inside the root", async () => {
    const mcp = await setup();
    const sibling = `${root}-sibling`;
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, "s.txt"), "s");
    const r = await mcp.call("read_file", { path: path.join(sibling, "s.txt") });
    assert.equal(r.isError, true);
  });
});

function parseStat(t: string): string {
  return JSON.parse(t).type;
}

describe("limits.toolCallsPerMinute", () => {
  it("is 0 by default and keeps the default for invalid values", () => {
    assert.equal(loadFrom({}).limits.toolCallsPerMinute, 0);
    for (const v of [-1, 1.5, "10", null]) assert.equal(loadFrom({ limits: { toolCallsPerMinute: v } }).limits.toolCallsPerMinute, 0);
    assert.equal(loadFrom({ limits: { toolCallsPerMinute: 30 } }).limits.toolCallsPerMinute, 30);
  });

  it("limits calls per access token in a sliding one-minute window", async () => {
    const env = await startTestServer({ config: testConfig((c) => void (c.limits.toolCallsPerMinute = 3)) });
    try {
      const a = (await connectMcp(env)).mcp;
      const b = (await connectMcp(env)).mcp;
      for (let i = 0; i < 3; i++) assert.notEqual((await a.call("list_jobs")).isError, true);
      const limited = await a.call("list_jobs");
      assert.equal(limited.isError, true);
      assert.match(limited.content[0].text, /Rate limit exceeded/);
      // Another token has its own budget.
      assert.notEqual((await b.call("list_jobs")).isError, true);
      env.clock.t += 61_000;
      assert.notEqual((await a.call("list_jobs")).isError, true);
    } finally {
      await env.cleanup();
    }
  });

  it("does not limit calls when the value is 0", async () => {
    const env = await startTestServer();
    try {
      const { mcp } = await connectMcp(env);
      for (let i = 0; i < 20; i++) assert.notEqual((await mcp.call("list_jobs")).isError, true);
    } finally {
      await env.cleanup();
    }
  });
});
