import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { AppCtx } from "../context.js";
import { RC_LABEL, domain, launchAgentPath, launchdStatus, LAUNCHCTL } from "../platform.js";
import { fail, json, text } from "./helpers.js";
import type { ToolDef } from "./registry.js";

/** Process name, wait limit and poll interval for start_chrome. */
export const CHROME_PROCESS = "Google Chrome";
export const CHROME_WAIT_MS = 15_000;
export const CHROME_POLL_MS = 500;

export function macTools(ctx: AppCtx): ToolDef[] {
  const exec = ctx.deps.exec;
  const ann = (ro: boolean, d: boolean, i: boolean, ow: boolean) => ({ readOnlyHint: ro, destructiveHint: d, idempotentHint: i, openWorldHint: ow });
  const target = `${domain()}/${RC_LABEL}`;

  async function rcStart() {
    const st = await launchdStatus(exec, RC_LABEL);
    if (!st.loaded) {
      const b = await exec(LAUNCHCTL, ["bootstrap", domain(), launchAgentPath(RC_LABEL)]);
      if (b.code !== 0) return fail(`launchctl bootstrap failed: ${(b.stderr || b.stdout).trim()}`);
    } else if (st.running) {
      return json({ ...st, note: "already running" });
    }
    const k = await exec(LAUNCHCTL, ["kickstart", target]);
    if (k.code !== 0) return fail(`launchctl kickstart failed: ${(k.stderr || k.stdout).trim()}`);
    return json(await launchdStatus(exec, RC_LABEL));
  }

  async function chromeRunning(): Promise<boolean> {
    const r = await exec("/usr/bin/pgrep", ["-x", CHROME_PROCESS]);
    return r.code === 0;
  }

  async function waitForChrome(): Promise<boolean> {
    for (let waited = 0; waited < CHROME_WAIT_MS; waited += CHROME_POLL_MS) {
      if (await chromeRunning()) return true;
      await ctx.deps.sleep(CHROME_POLL_MS);
    }
    return chromeRunning();
  }

  return [
    {
      name: "start_chrome",
      title: "Start Chrome",
      description:
        "Make sure Google Chrome is running, launching it and waiting for it if necessary. Call this before using " +
        "Claude in Chrome tools. profileDirectory (for example \"Profile 1\") overrides the configured profile.",
      inputSchema: { profileDirectory: z.string().min(1).optional() },
      annotations: ann(false, false, true, false),
      async handler(a: { profileDirectory?: string }) {
        const started = Date.now();
        const elapsed = () => Date.now() - started;
        if (await chromeRunning()) {
          return json({ running: true, started: false, alreadyRunning: true, elapsedMs: elapsed() });
        }
        const cfg = ctx.config.chrome;
        const profile = a.profileDirectory ?? cfg.profileDirectory;
        if (profile && (profile.startsWith("-") || profile.includes("/") || profile.includes("..") || profile.includes("\0"))) {
          return fail("profileDirectory must not start with '-' or contain '/', '..' or NUL");
        }
        const profileArgs = profile ? [`--profile-directory=${profile}`] : [];
        const direct = () => ctx.deps.spawnDetached(`${cfg.appPath}/Contents/MacOS/Google Chrome`, profileArgs);
        let method: "open" | "direct" = cfg.launch;
        let fallback = false;
        if (cfg.launch === "direct") {
          direct();
        } else {
          const r = await exec("/usr/bin/open", ["-a", cfg.appPath, ...(profile ? ["--args", ...profileArgs] : [])]);
          if (r.code !== 0) ctx.log(`start_chrome: open exited with ${r.code}`);
        }
        let up = await waitForChrome();
        if (!up && cfg.launch === "open") {
          direct();
          method = "direct";
          fallback = true;
          up = await waitForChrome();
        }
        const out = json({ running: up, started: up, alreadyRunning: false, method, fallback, elapsedMs: elapsed() });
        if (!up) out.isError = true;
        return out;
      },
    },
    {
      name: "remote_control_status",
      title: "Remote Control status",
      description: "Show launchd status of the Remote Control agent (local.michelle.remote-control).",
      inputSchema: {},
      annotations: ann(true, false, true, false),
      async handler() {
        return json({ label: RC_LABEL, ...(await launchdStatus(exec, RC_LABEL)) });
      },
    },
    {
      name: "remote_control_start",
      title: "Start Remote Control",
      description: "Load (if needed) and start the Remote Control agent.",
      inputSchema: {},
      annotations: ann(false, false, true, false),
      handler: rcStart,
    },
    {
      name: "remote_control_restart",
      title: "Restart Remote Control",
      description: "Restart the Remote Control agent (launchctl kickstart -k).",
      inputSchema: {},
      annotations: ann(false, true, false, false),
      async handler() {
        const st = await launchdStatus(exec, RC_LABEL);
        if (!st.loaded) return rcStart();
        const k = await exec(LAUNCHCTL, ["kickstart", "-k", target]);
        if (k.code !== 0) return fail(`launchctl kickstart failed: ${(k.stderr || k.stdout).trim()}`);
        return json(await launchdStatus(exec, RC_LABEL));
      },
    },
    {
      name: "remote_control_stop",
      title: "Stop Remote Control",
      description: "Unload the Remote Control agent (launchctl bootout). Use remote_control_start to bring it back.",
      inputSchema: {},
      annotations: ann(false, true, false, false),
      async handler() {
        const r = await exec(LAUNCHCTL, ["bootout", target]);
        if (r.code !== 0) return fail(`launchctl bootout failed: ${(r.stderr || r.stdout).trim()}`);
        return text("Remote Control stopped");
      },
    },
    {
      name: "take_screenshot",
      title: "Take screenshot",
      description: "Capture the main display as a PNG image.",
      inputSchema: {},
      annotations: ann(true, false, false, false),
      async handler() {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), "michelle-shot-"));
        const file = path.join(dir, "screen.png");
        try {
          const r = await exec("/usr/sbin/screencapture", ["-x", "-t", "png", file], { timeoutMs: 20_000 });
          if (r.code !== 0) return fail(`screencapture failed: ${(r.stderr || r.stdout).trim()}`);
          const data = await fs.readFile(file);
          return { content: [{ type: "image", data: data.toString("base64"), mimeType: "image/png" }] };
        } catch (e: any) {
          return fail(`Screenshot failed (is Screen Recording permitted?): ${e.message}`);
        } finally {
          await fs.rm(dir, { recursive: true, force: true });
        }
      },
    },
    {
      name: "get_clipboard",
      title: "Get clipboard",
      description: "Read the text clipboard.",
      inputSchema: {},
      annotations: ann(true, false, true, false),
      async handler() {
        const r = await exec("/usr/bin/pbpaste", []);
        if (r.code !== 0) return fail(`pbpaste failed: ${r.stderr.trim()}`);
        return text(r.stdout);
      },
    },
    {
      name: "set_clipboard",
      title: "Set clipboard",
      description: "Replace the text clipboard.",
      inputSchema: { text: z.string() },
      annotations: ann(false, false, true, false),
      async handler(a: { text: string }) {
        const r = await exec("/usr/bin/pbcopy", [], { input: a.text });
        if (r.code !== 0) return fail(`pbcopy failed: ${r.stderr.trim()}`);
        return text(`Clipboard set (${a.text.length} characters)`);
      },
    },
    {
      name: "open_target",
      title: "Open URL or app",
      description: "Open a URL, file or application with the macOS `open` command. Optionally name an app with app.",
      inputSchema: { target: z.string().min(1), app: z.string().optional() },
      annotations: ann(false, false, false, true),
      async handler(a: { target: string; app?: string }) {
        if (a.target.startsWith("-") || a.app?.startsWith("-")) return fail("Arguments must not start with '-'");
        const args = a.app ? ["-a", a.app, a.target] : [a.target];
        const r = await exec("/usr/bin/open", args);
        if (r.code !== 0) return fail(`open failed: ${(r.stderr || r.stdout).trim()}`);
        return text(`Opened ${a.target}`);
      },
    },
    {
      name: "run_osascript",
      title: "Run AppleScript or JXA",
      description: "Run an AppleScript (default) or JavaScript for Automation script and return its output.",
      inputSchema: { script: z.string().min(1), language: z.enum(["AppleScript", "JavaScript"]).optional(), timeout: z.number().int().min(1).max(300).optional() },
      annotations: ann(false, true, false, true),
      async handler(a: { script: string; language?: string; timeout?: number }) {
        const r = await exec("/usr/bin/osascript", ["-l", a.language ?? "AppleScript", "-"], { input: a.script, timeoutMs: (a.timeout ?? 60) * 1000 });
        const payload = { exit_code: r.code, stdout: r.stdout, stderr: r.stderr };
        const out = json(payload);
        if (r.code !== 0) out.isError = true;
        return out;
      },
    },
    {
      name: "show_notification",
      title: "Show notification",
      description: "Display a macOS notification.",
      inputSchema: { message: z.string().min(1).max(1000), title: z.string().max(200).optional(), subtitle: z.string().max(200).optional() },
      annotations: ann(false, false, false, false),
      async handler(a: { message: string; title?: string; subtitle?: string }) {
        // Values are passed as argv so they are never interpolated into the script.
        const script = [
          "on run argv",
          "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)",
          "end run",
        ];
        const args = script.flatMap((l) => ["-e", l]);
        const r = await exec("/usr/bin/osascript", [...args, "--", a.message, a.title ?? "Michelle", a.subtitle ?? ""]);
        if (r.code !== 0) return fail(`osascript failed: ${r.stderr.trim()}`);
        return text("Notification shown");
      },
    },
  ];
}
