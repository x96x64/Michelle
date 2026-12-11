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
