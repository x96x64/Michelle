import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { defaultConfig, loadConfig } from "../src/config.js";
import { resolveDirs } from "../src/paths.js";
import { connectMcp, startTestServer, type McpClient, type TestEnv } from "./helpers.js";

const APP = "/Applications/Google Chrome.app";

describe("start_chrome (all side effects mocked)", () => {
  let env: TestEnv;
  let mcp: McpClient;
  before(async () => {
    env = await startTestServer();
    mcp = (await connectMcp(env)).mcp;
  });
  after(() => env.cleanup());
  beforeEach(() => {
    env.mac.calls.length = 0;
    env.mac.spawned.length = 0;
    env.mac.chromeRunning = false;
    env.mac.onOpenApp = undefined;
    env.m.ctx.config.chrome = defaultConfig().chrome;
  });

  /** Make the fake detached spawn start Chrome, as a real launch would. */
  function spawnStartsChrome(): () => void {
    const orig = env.m.ctx.deps.spawnDetached;
    env.m.ctx.deps.spawnDetached = (file, args) => {
      orig(file, args);
      env.mac.chromeRunning = true;
    };
    return () => void (env.m.ctx.deps.spawnDetached = orig);
  }

  it("reports that Chrome was already running and launches nothing", async () => {
    env.mac.chromeRunning = true;
    const r = JSON.parse(await mcp.callText("start_chrome"));
    assert.equal(r.alreadyRunning, true);
    assert.equal(r.started, false);
    assert.equal(env.mac.callsTo("/usr/bin/open").length, 0);
    assert.equal(env.mac.spawned.length, 0);
  });

  it("starts Chrome with open and passes the profile after --args", async () => {
    env.mac.onOpenApp = () => void (env.mac.chromeRunning = true);
    const r = JSON.parse(await mcp.callText("start_chrome", { profileDirectory: "Profile 18" }));
    assert.equal(r.running, true);
    assert.equal(r.method, "open");
    assert.equal(r.fallback, false);
    assert.deepEqual(env.mac.callsTo("/usr/bin/open")[0].args, ["-a", APP, "--args", "--profile-directory=Profile 18"]);
    assert.equal(env.mac.spawned.length, 0);
  });

  it("rejects unsafe profile directory names without launching", async () => {
    for (const bad of ["-x", "../Other", "a/b", "a..b", "a\0b"]) {
      const r = await mcp.call("start_chrome", { profileDirectory: bad });
      assert.equal(r.isError, true, JSON.stringify(bad));
    }
    assert.equal(env.mac.callsTo("/usr/bin/open").length, 0);
    assert.equal(env.mac.spawned.length, 0);
  });

  it("falls back to a direct launch when open does not start Chrome", async () => {
    env.m.ctx.config.chrome = { launch: "open", profileDirectory: "Default", appPath: APP };
    const restore = spawnStartsChrome();
    try {
      const r = JSON.parse(await mcp.callText("start_chrome"));
      assert.equal(r.running, true);
      assert.equal(r.method, "direct");
      assert.equal(r.fallback, true);
      assert.deepEqual(env.mac.callsTo("/usr/bin/open")[0].args, ["-a", APP, "--args", "--profile-directory=Default"]);
      const chrome = `${APP}/Contents/MacOS/Google Chrome`;
      assert.deepEqual(env.mac.spawned, [{ file: chrome, args: ["--profile-directory=Default"] }]);
    } finally {
      restore();
    }
  });

  it("uses the direct launch when configured and does not call open", async () => {
    env.m.ctx.config.chrome = { launch: "direct", appPath: "/Opt/Chrome.app" };
    const restore = spawnStartsChrome();
    try {
      const r = JSON.parse(await mcp.callText("start_chrome"));
      assert.equal(r.method, "direct");
      assert.equal(r.fallback, false);
      assert.equal(env.mac.callsTo("/usr/bin/open").length, 0);
      assert.deepEqual(env.mac.spawned, [{ file: "/Opt/Chrome.app/Contents/MacOS/Google Chrome", args: [] }]);
    } finally {
      restore();
    }
  });

  it("reports an error when Chrome never appears", async () => {
    const r = await mcp.call("start_chrome");
    assert.equal(r.isError, true);
    assert.equal(env.mac.spawned.length, 1);
  });
});

describe("chrome configuration", () => {
  function load(content: unknown) {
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

  it("defaults to open with the standard app path", () => {
    assert.deepEqual(load({}).chrome, { launch: "open", appPath: APP });
  });

  it("accepts valid settings", () => {
    const c = load({ chrome: { launch: "direct", profileDirectory: "Profile 18" } });
    assert.deepEqual(c.chrome, { launch: "direct", profileDirectory: "Profile 18", appPath: APP });
  });

  it("keeps the defaults for invalid settings", () => {
    for (const chrome of [{ launch: "shell" }, { appPath: "" }, { extra: 1 }, "open"]) {
      assert.deepEqual(load({ chrome }).chrome, { launch: "open", appPath: APP });
    }
  });
});
